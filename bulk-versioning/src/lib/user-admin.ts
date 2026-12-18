import type { createClient } from "aprimo-js"

// User Admin: Aprimo users as Marketing Operations (PM) keeps them, through the PM REST API on the main host
// (https://{site}.aprimo.com/api/users…, the Aprimo client's `productivity.users`). The DAM API's users are read-only
// and carry no login date; the PM user record has the active flag, the last successful login and the PIN state.
// - Read: every user, a page at a time (POST /api/users/search; PM search has no match-all, so "userId > 0", and
//   "loginId is not null" if that is refused), and the group names (GET /api/groups).
// - Write, one user per request (PM has no bulk update): PUT /api/users/{id} with only { activeFlag } (a partial
//   update), and POST /api/users/{id}/resetpin. Both need the Security Administration right in Aprimo.
// Passwords can't be set through the API; a PIN reset (the user sets a new credential) is as far as it goes.
// More changes (PUT /api/users/{id}, one field each): passwordExpires, preferredLandingPage, groups (group ids) and
// rights ({functionID, domainID}). Aprimo's docs don't say whether a groups / rights array replaces or merges, so
// the full wanted list is sent (read fresh just before) and read back to check it; function names come from
// GET /api/domain-rights, while group names, landing page ids and domain ids can only be taken from what exists.

type AprimoClient = ReturnType<typeof createClient>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

export interface UserRight { functionId: number; domainId: number }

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
  /** The three flags that make up the User Type (see userTypeOf). The API's own userType field is always 1. */
  applicationUser: boolean
  portalUser: boolean
  reviewUser: boolean
  adHocUser: boolean
  /** The record as Aprimo returned it (for the "raw record" view). */
  raw: Record<string, unknown>
  groups: number[]
  /** The linked DAM user, when there is one. */
  damUserId: string | null
  /** Landing page id after login, when set. */
  landingPage: number | null
  /** Directly granted rights; null when the user list didn't carry them (they're read fresh before a change). */
  rights: UserRight[] | null
}

const toRight = (r: Any): UserRight => ({ functionId: Number(r.functionID ?? r.functionId), domainId: Number(r.domainID ?? r.domainId) })

/**
 * The User Type shown on a user's record in Aprimo (Full, Contributor, Consumer, None). The API's `userType` field
 * is always 1; Aprimo's Postman collection defines the type by the flags: Full = applicationUser + portalUser +
 * reviewUser, Contributor = portalUser + reviewUser (not applicationUser), Consumer = portalUser only. All three off
 * is None; any other mix is "Other".
 */
export type UserType = "full" | "contributor" | "consumer" | "none" | "other"
export const USER_TYPE_LABEL: Record<UserType, string> = { full: "Full", contributor: "Contributor", consumer: "Consumer", none: "None", other: "Other" }
export const USER_TYPE_ORDER: UserType[] = ["full", "contributor", "consumer", "none", "other"]
export function userTypeOf(u: Pick<AdminUser, "applicationUser" | "portalUser" | "reviewUser">): UserType {
  const { applicationUser: a, portalUser: p, reviewUser: r } = u
  if (a && p && r) return "full"
  if (!a && p && r) return "contributor"
  if (!a && p && !r) return "consumer"
  if (!a && !p && !r) return "none"
  return "other"
}
export const userTypeName = (u: AdminUser) => USER_TYPE_LABEL[userTypeOf(u)]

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
    raw: u,
    groups: Array.isArray(u.groups) ? u.groups.map(Number) : [],
    damUserId: u.adamUserId ? String(u.adamUserId) : null,
    landingPage: u.preferredLandingPage != null ? Number(u.preferredLandingPage) : null,
    rights: Array.isArray(u.rights) ? u.rights.map(toRight) : null,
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

export type UserChange =
  | { kind: "active"; active: boolean }
  | { kind: "resetpin" }
  | { kind: "passwordExpires"; on: boolean }
  | { kind: "landingPage"; page: number }
  /** replace: swap text inside each user's email (case-insensitive), e.g. a domain; set: one exact address (one user). */
  | { kind: "email"; mode: "replace"; find: string; with: string }
  | { kind: "email"; mode: "set"; value: string }
  | { kind: "groups"; add: number[]; remove: number[] }
  /** Remove entries match the function and, when domainId isn't null, that domain. */
  | { kind: "rights"; add: UserRight[]; remove: Array<{ functionId: number; domainId: number | null }> }

const EMAIL_SHAPE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/
/** Why an address can't be used, or null when it can. */
export const emailProblem = (e: string): string | null => (!e.trim() ? "empty" : e.length > 254 ? "longer than 254 characters" : EMAIL_SHAPE.test(e) ? null : "not a valid address")

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/** What a user's email becomes under an email change; null when it would stay as it is. */
export function nextEmail(email: string, c: Extract<UserChange, { kind: "email" }>): string | null {
  const next = c.mode === "set" ? c.value.trim() : c.find ? email.replace(new RegExp(escapeRe(c.find), "gi"), () => c.with) : email
  return next === email ? null : next
}

export interface Names { groups: Map<number, string>; functions: Map<number, string>; landing?: Map<number, string> }
const list = (xs: string[]) => (xs.length > 3 ? `${xs.slice(0, 3).join(", ")} and ${xs.length - 3} more` : xs.join(", "))

export function describeChange(c: UserChange, n?: Names): string {
  const g = (id: number) => n?.groups.get(id) ?? `group ${id}`
  const f = (id: number) => n?.functions.get(id) ?? `right ${id}`
  switch (c.kind) {
    case "active": return c.active ? "Reactivate" : "Deactivate"
    case "resetpin": return "Reset PIN"
    case "passwordExpires": return c.on ? "Make passwords expire" : "Make passwords not expire"
    case "landingPage": return `Set the landing page to ${n?.landing?.get(c.page) ?? c.page}`
    case "email": return c.mode === "set" ? `Set the email to ${c.value.trim()}` : `Change emails: "${c.find}" → "${c.with}"`
    case "groups": return [c.add.length ? `Add to ${list(c.add.map(g))}` : "", c.remove.length ? `Remove from ${list(c.remove.map(g))}` : ""].filter(Boolean).join(" · ")
    case "rights": return [c.add.length ? `Grant ${list(c.add.map((r) => `${f(r.functionId)} (domain ${r.domainId})`))}` : "", c.remove.length ? `Revoke ${list(c.remove.map((r) => `${f(r.functionId)}${r.domainId == null ? "" : ` (domain ${r.domainId})`}`))}` : ""].filter(Boolean).join(" · ")
  }
}

/** The change that puts things back, for the users it changed; null when there's no way to undo it. */
export function inverse(c: UserChange): UserChange | null {
  switch (c.kind) {
    case "active": return { kind: "active", active: !c.active }
    case "passwordExpires": return { kind: "passwordExpires", on: !c.on }
    case "groups": return { kind: "groups", add: c.remove, remove: c.add }
    case "rights": return { kind: "rights", add: c.remove.filter((r) => r.domainId != null).map((r) => ({ functionId: r.functionId, domainId: r.domainId! })), remove: c.add }
    default: return null
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Runs one request, retrying rate limits and server errors. Returns the response data, or the error text. */
async function request(fn: () => Promise<Any>): Promise<{ data: Any } | { error: string }> {
  let last = ""
  for (let attempt = 0; attempt < 6; attempt++) {
    let r: Any
    try {
      r = await fn()
    } catch (e) {
      last = e instanceof Error ? e.message : String(e)
      await pause(Math.min(20_000, 1000 * 2 ** attempt))
      continue
    }
    if (r.ok) return { data: r.data }
    last = r.status === 403 ? "Not allowed: this needs the Security Administration right in Aprimo" : errorOf(r, "Refused")
    if (r.status === 429 || r.status >= 500 || !r.status) { await pause(Math.min(20_000, 1000 * 2 ** attempt)); continue }
    return { error: last }
  }
  return { error: last || "Failed" }
}

const sameSet = (a: Array<number | string>, b: Array<number | string>) => a.length === b.length && a.every((x) => b.includes(x))
const rightKey = (r: UserRight) => `${r.functionId}/${r.domainId}`

export interface Outcome { error?: string; unchanged?: boolean; /** What was done, e.g. "old@x.com → new@x.com". */ detail?: string }

/** Record properties that change on their own when a user is saved. */
const SELF_CHANGING = /^(_links|_embedded|modifiedOn|lastModifiedOn|lastModifiedDate)$/
const brief = (v: unknown) => { const t = JSON.stringify(v) ?? "undefined"; return t.length > 40 ? `${t.slice(0, 37)}…` : t }

/**
 * A single-field update, checked: the record is read before and after, and anything that changed besides the
 * intended field is reported. Aprimo's docs show a full record in their Update User example, so a one-field PUT
 * might blank other fields; the first user of a run goes through this and the run stops if it did.
 */
async function guardedPut(client: AprimoClient, user: AdminUser, body: Record<string, unknown>): Promise<Outcome> {
  const read = () => request(() => client.productivity.users.getById(user.id))
  const before = await read()
  const w = await request(() => client.productivity.users.update(user.id, body as never))
  if ("error" in w) return { error: w.error }
  const after = await read()
  if ("error" in before || "error" in after) return {}
  const b = before.data ?? {}
  const a = after.data ?? {}
  const touched = new Set(Object.keys(body))
  const extra = Array.from(new Set([...Object.keys(b), ...Object.keys(a)])).filter((k) => !touched.has(k) && !SELF_CHANGING.test(k) && JSON.stringify(b[k]) !== JSON.stringify(a[k]))
  return extra.length
    ? { error: `Aprimo changed more than was asked: ${extra.slice(0, 6).map((k) => `${k} ${brief(b[k])} → ${brief(a[k])}`).join("; ")}${extra.length > 6 ? ` and ${extra.length - 6} more` : ""}. Check this user's record in Aprimo` }
    : {}
}

/** Applies one change to one user. Groups and rights are read fresh first, merged, written whole and read back. */
export async function runUserChange(client: AprimoClient, user: AdminUser, c: UserChange, probe = false): Promise<Outcome> {
  const put = (body: Record<string, unknown>) => request(() => client.productivity.users.update(user.id, body as never))
  const fresh = () => request(() => client.productivity.users.getById(user.id))
  const done = (x: { data: Any } | { error: string }): Outcome => ("error" in x ? { error: x.error } : {})
  switch (c.kind) {
    case "active": return probe ? guardedPut(client, user, { activeFlag: c.active ? 1 : 0 }) : done(await put({ activeFlag: c.active ? 1 : 0 }))
    case "passwordExpires": return probe ? guardedPut(client, user, { passwordExpires: c.on ? 1 : 0 }) : done(await put({ passwordExpires: c.on ? 1 : 0 }))
    case "landingPage": return probe ? guardedPut(client, user, { preferredLandingPage: c.page }) : done(await put({ preferredLandingPage: c.page }))
    case "email": {
      const next = nextEmail(user.email, c)
      if (next == null) return { unchanged: true }
      const bad = emailProblem(next)
      if (bad) return { error: `${next || "(empty)"} is ${bad}` }
      const o = probe ? await guardedPut(client, user, { email: next }) : done(await put({ email: next }))
      return o.error ? o : { ...o, detail: `${user.email} → ${next}` }
    }
    case "resetpin": return done(await request(() => client.productivity.users.resetPin(user.id)))
    case "groups": {
      const now = await fresh()
      if ("error" in now) return { error: `Couldn't read the user first: ${now.error}` }
      const cur: number[] = Array.isArray(now.data?.groups) ? now.data.groups.map(Number) : []
      const next = Array.from(new Set([...cur, ...c.add])).filter((g) => !c.remove.includes(g))
      if (sameSet(cur, next)) return { unchanged: true }
      const w = await put({ groups: next })
      if ("error" in w) return { error: w.error }
      const after = await fresh()
      const got: number[] = "error" in after ? [] : Array.isArray(after.data?.groups) ? after.data.groups.map(Number) : []
      return sameSet(got, next) ? {} : { error: `Aprimo accepted the update, but the groups afterwards are [${got.join(", ")}], not [${next.join(", ")}]` }
    }
    case "rights": {
      const now = await fresh()
      if ("error" in now) return { error: `Couldn't read the user first: ${now.error}` }
      const cur: UserRight[] = Array.isArray(now.data?.rights) ? now.data.rights.map(toRight) : []
      const gone = (r: UserRight) => c.remove.some((x) => x.functionId === r.functionId && (x.domainId == null || x.domainId === r.domainId))
      const merged = new Map<string, UserRight>()
      for (const r of [...cur, ...c.add]) if (!gone(r) || c.add.some((a) => rightKey(a) === rightKey(r))) merged.set(rightKey(r), r)
      const next = Array.from(merged.values())
      if (sameSet(cur.map(rightKey), next.map(rightKey))) return { unchanged: true }
      const w = await put({ rights: next.map((r) => ({ functionID: r.functionId, domainID: r.domainId })) })
      if ("error" in w) return { error: w.error }
      const after = await fresh()
      const got: string[] = "error" in after ? [] : (Array.isArray(after.data?.rights) ? after.data.rights.map(toRight) : []).map(rightKey)
      return sameSet(got, next.map(rightKey)) ? {} : { error: `Aprimo accepted the update, but the rights afterwards don't match what was sent (${got.length} now, ${next.length} expected)` }
    }
  }
}

const firstArray = (data: Any): Any[] => {
  if (Array.isArray(data)) return data
  const emb = data?._embedded
  const inEmb = emb && Object.values(emb).find(Array.isArray)
  return (inEmb as Any[]) ?? (Object.values(data ?? {}).find(Array.isArray) as Any[]) ?? []
}

/**
 * The landing pages Aprimo's own user screen offers (Preferred Landing Page on a user's record, read on ps3; id 4 isn't
 * offered there). Used for names when the lookup list can't be found or read; a tenant's list is preferred.
 */
export const STANDARD_LANDING: Array<[number, string]> = [[1, "Marketing Operations"], [2, "DAM Central"], [3, "DAM Assets"], [5, "DAM UI"], [6, "Administration"], [7, "Brand Portal"]]

/** The tenant's system-type names (Aprimo's lookup lists), from GET /api/system-types. */
export async function loadSystemTypeNames(client: AprimoClient): Promise<string[]> {
  const r = await client.productivity.systemTypes.get()
  if (!r.ok) throw new Error(errorOf(r, "Couldn't list Aprimo's lookup lists"))
  return firstArray(r.data).map((x: Any) => String(typeof x === "string" ? x : x?.systemTypeName ?? x?.type?.systemTypeName ?? x?.name ?? "")).filter(Boolean).sort((a, b) => a.localeCompare(b))
}

/**
 * Id → label for one system type: its items (GET /api/system-types/{name}) carry a systemTypeId and a resourceId,
 * and the label is that resource (GET /api/resources/{resourceId}), a few at a time.
 */
export async function loadSystemTypeLabels(client: AprimoClient, typeName: string): Promise<Map<number, string>> {
  const r = await client.productivity.systemTypes.getByName(typeName, { limit: 200 } as never)
  if (!r.ok) throw new Error(errorOf(r, `Couldn't read ${typeName}`))
  const items = firstArray(r.data).slice(0, 200)
  const out = new Map<number, string>()
  let next = 0
  async function worker() {
    while (next < items.length) {
      const it = items[next++]
      const id = Number(it.systemTypeId ?? it.id)
      if (!Number.isFinite(id)) continue
      let label = ""
      if (it.resourceId) {
        const res = await client.productivity.resources.getById(String(it.resourceId))
        const d: Any = res.ok ? res.data : null
        label = String(d?.value ?? d?.text ?? d?.name ?? d?.label ?? (typeof d === "string" ? d : "") ?? "")
      }
      out.set(id, label || String(it.name ?? it.resourceId ?? `#${id}`))
    }
  }
  await Promise.all([worker(), worker(), worker()])
  return out
}

/** Function id → name, from GET /api/domain-rights (empty when it can't be read). */
export async function loadRightFunctions(client: AprimoClient): Promise<Map<number, string>> {
  const out = new Map<number, string>()
  try {
    for (let offset = 0; offset < 5_000; offset += PAGE) {
      const r = await client.productivity.domainRights.get({ limit: PAGE, offset } as never)
      if (!r.ok) break
      const emb = (r.data as Any)?._embedded
      const page: Any[] = (emb && Object.values(emb).find(Array.isArray)) as Any[] ?? (r.data as Any)?.items ?? (Array.isArray(r.data) ? (r.data as Any[]) : [])
      for (const d of page) out.set(Number(d.functionID ?? d.functionId), String(d.name ?? d.functionID))
      if (page.length < PAGE) break
    }
  } catch { /* names are a nicety */ }
  return out
}

/** Days since a date, or null for never. */
export const daysSince = (iso: string | null, now = Date.now()) => (iso ? Math.floor((now - Date.parse(iso)) / 86_400_000) : null)

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v)
  return /[",\r\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : "") + s.replace(/"/g, '""')}"` : s
}

export function usersCsv(users: AdminUser[], groupNames: Map<number, string>, meta: string, results?: Map<number, string>): string {
  const header = ["user_id", "login_id", "email", "first_name", "last_name", "company", "active", "last_login", "days_since_login", "pin_reset", "password_expires", "password_set", "landing_page", "user_type", "groups", "dam_user_id", ...(results ? ["result"] : [])]
  const rows = users.map((u) => [
    u.id, u.loginId, u.email, u.firstName, u.lastName, u.company, u.active ? "yes" : "no", u.lastLogin ?? "never", daysSince(u.lastLogin) ?? "",
    u.pinReset ? "yes" : "no", u.passwordExpires ? "yes" : "no", u.passwordSetDate ?? "", u.landingPage ?? "", userTypeName(u),
    u.groups.map((g) => groupNames.get(g) ?? g).join(" | "), u.damUserId ?? "", ...(results ? [results.get(u.id) ?? ""] : []),
  ])
  return [`# User Admin · ${meta} · ${new Date().toISOString()}`, header.join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\r\n") + "\r\n"
}
