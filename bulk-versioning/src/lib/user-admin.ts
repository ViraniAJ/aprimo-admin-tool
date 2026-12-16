import type { createClient } from "aprimo-js"

// User Admin: Aprimo users as Marketing Operations (PM) keeps them, through the PM REST API on the main host
// (https://{site}.aprimo.com/api/users…, the Aprimo client's `productivity.users`). The DAM API's users are read-only
// and carry no login date; the PM user record has the active flag, the last successful login and the PIN state.
// - Read: every user, a page at a time (POST /api/users/search; PM search has no match-all, so "userId > 0", and
//   "loginId is not null" if that is refused), and the group names (GET /api/groups).
// - Write, one user per request (PM has no bulk update): PUT /api/users/{id} with only { activeFlag } (a partial
//   update), and POST /api/users/{id}/resetpin. Both need the Security Administration right in Aprimo.
// Passwords can't be set through the API; a PIN reset (the user sets a new credential) is as far as it goes.

type AprimoClient = ReturnType<typeof createClient>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

export interface AdminUser {
  id: number
  loginId: string
  email: string
  firstName: string
  lastName: string
  company: string
  active: boolean
  /** Last successful login (ISO), or null when the user has never logged in. */
  lastLogin: string | null
  pinReset: boolean
  passwordExpires: boolean
  passwordSetDate: string | null
  applicationUser: boolean
  portalUser: boolean
  reviewUser: boolean
  adHocUser: boolean
  groups: number[]
  /** The linked DAM user, when there is one. */
  damUserId: string | null
}

export type UserKind = "application" | "portal" | "review" | "adhoc"
export const KIND_LABEL: Record<UserKind, string> = { application: "Application", portal: "Portal", review: "Review", adhoc: "Ad hoc" }
export const kindsOf = (u: AdminUser): UserKind[] => [
  ...(u.applicationUser ? ["application" as const] : []), ...(u.portalUser ? ["portal" as const] : []),
  ...(u.reviewUser ? ["review" as const] : []), ...(u.adHocUser ? ["adhoc" as const] : []),
]

const PAGE = 100
const flag = (v: unknown) => v === true || v === 1 || v === "1" || v === "true"

function toUser(u: Any): AdminUser {
  return {
    id: Number(u.userId ?? u.id),
    loginId: String(u.loginId ?? ""),
    email: String(u.email ?? ""),
    firstName: String(u.firstName ?? ""),
    lastName: String(u.lastName ?? ""),
    company: String(u.company ?? ""),
    active: flag(u.activeFlag),
    lastLogin: u.lastLoginDate ? String(u.lastLoginDate) : null,
    pinReset: flag(u.isPinReset),
    passwordExpires: flag(u.passwordExpires),
    passwordSetDate: u.passwordSetDate ? String(u.passwordSetDate) : null,
    applicationUser: flag(u.applicationUser),
    portalUser: flag(u.portalUser),
    reviewUser: flag(u.reviewUser),
    adHocUser: flag(u.adHocUser),
    groups: Array.isArray(u.groups) ? u.groups.map(Number) : [],
    damUserId: u.adamUserId ? String(u.adamUserId) : null,
  }
}

const itemsOf = (data: Any, key: string): Any[] => data?._embedded?.[key] ?? data?._embedded?.[`${key}s`] ?? data?.items ?? (Array.isArray(data) ? data : [])
const errorOf = (r: Any, what: string) => r?.error?.message ? `${what}: ${r.error.message}` : `${what} (HTTP ${r?.status ?? "?"})`

/** Every PM user, a page at a time. */
export async function loadUsers(client: AprimoClient, onProgress?: (n: number, total: number | null) => void, shouldStop?: () => boolean): Promise<{ users: AdminUser[]; total: number | null; stopped: boolean }> {
  const queries = [{ greaterthan: { fieldName: "userId", fieldValue: 0 } }, { isNotNull: { fieldName: "loginId" } }]
  let lastError = ""
  for (const query of queries) {
    const users: AdminUser[] = []
    let total: number | null = null
    let refused = false
    for (let offset = 0; ; offset += PAGE) {
      if (shouldStop?.()) return { users, total, stopped: true }
      const r = await client.productivity.users.search(query as never, { limit: PAGE, offset })
      if (!r.ok) {
        lastError = errorOf(r, "Couldn't read the users")
        // A query the tenant won't take: try the next form, unless some pages already came back.
        if (offset === 0 && r.status === 400) { refused = true; break }
        throw new Error(r.status === 403 ? "Aprimo refused to list users: reading users in Marketing Operations needs the Security Administration right." : lastError)
      }
      const page = itemsOf(r.data, "user")
      total = typeof (r.data as Any)?._total === "number" ? (r.data as Any)._total : total
      users.push(...page.map(toUser))
      onProgress?.(users.length, total)
      if (page.length < PAGE || (total != null && users.length >= total)) return { users, total, stopped: false }
    }
    if (!refused) break
  }
  throw new Error(lastError || "Couldn't read the users")
}

/** Group id → name (empty when groups can't be read; the table then shows ids). */
export async function loadGroups(client: AprimoClient): Promise<Map<number, string>> {
  const out = new Map<number, string>()
  try {
    for (let offset = 0; offset < 20_000; offset += PAGE) {
      const r = await client.productivity.groups.get({ limit: PAGE, offset } as never)
      if (!r.ok) break
      const page = itemsOf(r.data, "group")
      for (const g of page) out.set(Number(g.groupId ?? g.id), String(g.name ?? g.groupId))
      if (page.length < PAGE) break
    }
  } catch { /* names are a nicety */ }
  return out
}

/** The signed-in user's PM id, so bulk actions never include them. */
export async function myUserId(client: AprimoClient): Promise<number | null> {
  try {
    const r = await client.productivity.users.getMe()
    return r.ok ? Number((r.data as Any)?.userId ?? NaN) || null : null
  } catch {
    return null
  }
}

export type UserAction = "deactivate" | "reactivate" | "resetpin"
export const ACTION_LABEL: Record<UserAction, string> = { deactivate: "Deactivate", reactivate: "Reactivate", resetpin: "Reset PIN" }

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Runs one action on one user, retrying rate limits and server errors. Null when it worked. */
export async function runUserAction(client: AprimoClient, user: AdminUser, action: UserAction): Promise<string | null> {
  let last = ""
  for (let attempt = 0; attempt < 6; attempt++) {
    let r: Any
    try {
      r = action === "resetpin"
        ? await client.productivity.users.resetPin(user.id)
        : await client.productivity.users.update(user.id, { activeFlag: action === "deactivate" ? 0 : 1 } as never)
    } catch (e) {
      last = e instanceof Error ? e.message : String(e)
      await pause(Math.min(20_000, 1000 * 2 ** attempt))
      continue
    }
    if (r.ok) return null
    last = r.status === 403 ? "Not allowed: this needs the Security Administration right in Aprimo" : errorOf(r, "Refused")
    if (r.status === 429 || r.status >= 500 || !r.status) { await pause(Math.min(20_000, 1000 * 2 ** attempt)); continue }
    return last
  }
  return last || "Failed"
}

/** Days since a date, or null for never. */
export const daysSince = (iso: string | null, now = Date.now()) => (iso ? Math.floor((now - Date.parse(iso)) / 86_400_000) : null)

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v)
  return /[",\r\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : "") + s.replace(/"/g, '""')}"` : s
}

export function usersCsv(users: AdminUser[], groupNames: Map<number, string>, meta: string, results?: Map<number, string>): string {
  const header = ["user_id", "login_id", "email", "first_name", "last_name", "company", "active", "last_login", "days_since_login", "pin_reset", "password_expires", "password_set", "kinds", "groups", "dam_user_id", ...(results ? ["result"] : [])]
  const rows = users.map((u) => [
    u.id, u.loginId, u.email, u.firstName, u.lastName, u.company, u.active ? "yes" : "no", u.lastLogin ?? "never", daysSince(u.lastLogin) ?? "",
    u.pinReset ? "yes" : "no", u.passwordExpires ? "yes" : "no", u.passwordSetDate ?? "", kindsOf(u).map((k) => KIND_LABEL[k]).join(" | "),
    u.groups.map((g) => groupNames.get(g) ?? g).join(" | "), u.damUserId ?? "", ...(results ? [results.get(u.id) ?? ""] : []),
  ])
  return [`# User Admin · ${meta} · ${new Date().toISOString()}`, header.join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\r\n") + "\r\n"
}
