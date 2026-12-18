import { useEffect, useMemo, useRef, useState } from "react"
import { Loader2, RefreshCw, Download, UserX, UserCheck, KeyRound, Square, Search, AlertCircle, CheckCircle2, ChevronDown, ChevronUp, RotateCcw, Home, Users, ShieldCheck, Clock, Mail, ExternalLink } from "lucide-react"
import { toast } from "sonner"
import { useAprimo } from "@/aprimo"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Progress } from "@/components/ui/progress"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { downloadText } from "@/lib/rendition-cleanup"
import { StepMarker, stepCardClass, type StepState } from "@/rendition-cleanup"
import { type AdminUser, type UserChange, type UserType, USER_TYPE_ORDER, USER_TYPE_LABEL, userTypeOf, userTypeName, loadUsers, loadGroups, loadRightFunctions, loadSystemTypeNames, loadSystemTypeLabels, STANDARD_LANDING, myUserId, runUserChange, describeChange, inverse, daysSince, usersCsv, nextEmail, emailProblem } from "@/lib/user-admin"
import { UserEditor, type EditorKind, type LandingInfo } from "@/user-admin-editor"

// User Admin: Aprimo users as Marketing Operations keeps them (lib/user-admin.ts).
//  1. Users: every user, read once, filtered here: active or not, last login older than N days (or never), user type
//     (application, portal, review, ad hoc), group, text. Export the filtered users to CSV. Nothing is changed.
//  2. Act on the ticked users: deactivate / reactivate, reset the PIN, make passwords expire (or not), set the
//     landing page, add or remove groups, grant or revoke rights. One request per user, two at a time, each result
//     logged; groups and rights are checked by reading the user back, and their first user goes alone as a probe so
//     a refusal stops the run early. Your own account is never included; the extension's Read-only mode blocks it.
//     A finished status, password-expiry, group or rights change can be undone with one click.

type Status = "active" | "inactive" | "all"
type LoginFilter = "any" | "older" | "never"
const PREVIEW_ROWS = 50
const MAX_SHOWN = 1000
const PARALLEL = 2

const fullName = (u: AdminUser) => [u.firstName, u.lastName].filter(Boolean).join(" ") || u.loginId
/** The user's own page in Aprimo (Administration › Users): https://ps1.aprimo.com/MarketingOps/#/management/Users?PageID=2012&ID=35912&Mode=2 */
const userPageUrl = (site: string, id: number) => `https://${site}.aprimo.com/MarketingOps/#/management/Users?PageID=2012&ID=${id}&Mode=2`
const readOnly = () => !!(window as unknown as { armBridge?: { readOnly?: () => boolean } }).armBridge?.readOnly?.()
const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "")

interface Run { change: UserChange; label: string; users: AdminUser[]; done: number; failed: Map<number, string>; ok: Set<number>; unchanged: Set<number>; detail: Map<number, string>; running: boolean; stopped?: boolean; aborted?: string }

export function UserAdminPage() {
  const { client, isConnected, connection } = useAprimo()
  const env = connection?.environment ?? "aprimo"

  const [users, setUsers] = useState<AdminUser[] | null>(null)
  const [groupNames, setGroupNames] = useState<Map<number, string>>(new Map())
  const [me, setMe] = useState<number | null>(null)
  const [functions, setFunctions] = useState<Map<number, string>>(new Map())
  const [editor, setEditor] = useState<EditorKind | null>(null)
  const [rawUser, setRawUser] = useState<AdminUser | null>(null)
  const [landing, setLanding] = useState<LandingInfo & { loaded: boolean }>({ loading: false, loaded: false, types: [], type: null, labels: new Map(), error: null })
  const LANDING_KEY = `user-admin.landing-type:${env}`
  const [loading, setLoading] = useState<{ n: number; total: number | null } | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const stopLoad = useRef(false)

  const [status, setStatus] = useState<Status>("active")
  const [login, setLogin] = useState<LoginFilter>("older")
  const [days, setDays] = useState("90")
  const [types, setTypes] = useState<Set<UserType>>(new Set())
  const [group, setGroup] = useState("")
  const [text, setText] = useState("")
  const [showAll, setShowAll] = useState(false)
  const [selected, setSelected] = useState<Set<number>>(new Set())

  const [confirm, setConfirm] = useState<UserChange | null>(null)
  const [run, setRun] = useState<Run | null>(null)
  const stopRun = useRef(false)

  async function load() {
    if (!client) return
    setLoadError(null)
    setLoading({ n: 0, total: null })
    stopLoad.current = false
    try {
      const [res, groups, mine, fns] = await Promise.all([
        loadUsers(client, (n, total) => setLoading({ n, total }), () => stopLoad.current),
        loadGroups(client),
        myUserId(client),
        loadRightFunctions(client),
      ])
      setUsers(res.users)
      setGroupNames(groups)
      setFunctions(fns)
      setMe(mine)
      setSelected(new Set())
      if (res.stopped) toast.info(`Stopped after ${res.users.length.toLocaleString()} users`)
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(null)
    }
  }

  // Reading users changes nothing, so load them as soon as the site is connected.
  useEffect(() => { if (isConnected && client && !users && !loading) load() }, [isConnected, client]) // eslint-disable-line react-hooks/exhaustive-deps

  const nDays = Math.max(0, Math.floor(Number(days) || 0))
  const matches = useMemo(() => {
    if (!users) return []
    const q = text.trim().toLowerCase()
    const g = group ? Number(group) : null
    return users.filter((u) => {
      if (status !== "all" && u.active !== (status === "active")) return false
      if (login === "never" && u.lastLogin) return false
      if (login === "older") { const d = daysSince(u.lastLogin); if (d != null && d < nDays) return false }
      if (types.size && !types.has(userTypeOf(u))) return false
      if (g != null && !u.groups.includes(g)) return false
      if (q && ![fullName(u), u.loginId, u.email, u.company].some((s) => s.toLowerCase().includes(q))) return false
      return true
    })
  }, [users, status, login, nDays, types, group, text])
  const shown = matches.slice(0, showAll ? MAX_SHOWN : PREVIEW_ROWS)
  const selectable = (u: AdminUser) => u.id !== me
  const selectedUsers = useMemo(() => (users ?? []).filter((u) => selected.has(u.id) && selectable(u)), [users, selected, me]) // eslint-disable-line react-hooks/exhaustive-deps
  const selectedOutside = selectedUsers.filter((u) => !matches.includes(u)).length
  const allMatchingSelected = matches.filter(selectable).length > 0 && matches.filter(selectable).every((u) => selected.has(u.id))

  const filterLabel = () => [
    status === "all" ? "all users" : `${status} users`,
    login === "older" ? `no login in ${nDays} days (or never)` : login === "never" ? "never logged in" : "",
    types.size ? Array.from(types).map((t) => USER_TYPE_LABEL[t]).join("/") : "",
    group ? `group ${groupNames.get(Number(group)) ?? group}` : "",
    text.trim() ? `"${text.trim()}"` : "",
  ].filter(Boolean).join(" · ")

  function toggle(id: number) {
    setSelected((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next })
  }
  function selectAllMatching(on: boolean) {
    setSelected((prev) => { const next = new Set(prev); for (const u of matches) if (selectable(u)) { if (on) next.add(u.id); else next.delete(u.id) } return next })
  }

  function exportCsv(list: AdminUser[], what: string, results?: Map<number, string>) {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")
    downloadText(usersCsv(list, groupNames, `${env} · ${what}`, results), `users-${env}-${stamp}.csv`)
  }

  const names = { groups: groupNames, functions, landing: landing.labels }

  /** Looks up the landing page names the first time the editor opens: a lookup list named like "landing", or the one chosen before. */
  async function openLandingEditor() {
    setEditor("landing")
    if (landing.loaded || landing.loading || !client) return
    setLanding((l) => ({ ...l, loading: true, error: null }))
    try {
      const types = await loadSystemTypeNames(client)
      let saved: string | null = null
      try { saved = localStorage.getItem(LANDING_KEY) } catch { /* private window */ }
      const guess = (saved && types.includes(saved) ? saved : null) ?? types.find((t) => /landing/i.test(t)) ?? null
      const labels = guess ? await loadSystemTypeLabels(client, guess).catch(() => new Map<number, string>()) : new Map<number, string>()
      const builtin = !labels.size
      setLanding({ loading: false, loaded: true, types, type: guess, labels: builtin ? new Map(STANDARD_LANDING) : labels, builtin, error: guess && builtin ? `${guess} had no readable names` : null })
    } catch (e) {
      setLanding({ loading: false, loaded: true, types: [], type: null, labels: new Map(STANDARD_LANDING), builtin: true, error: e instanceof Error ? e.message : String(e) })
    }
  }
  async function pickLandingType(name: string) {
    if (!client) return
    setLanding((l) => ({ ...l, loading: true, type: name, error: null }))
    try {
      const labels = await loadSystemTypeLabels(client, name)
      try { localStorage.setItem(LANDING_KEY, name) } catch { /* private window */ }
      setLanding((l) => ({ ...l, loading: false, labels: labels.size ? labels : new Map(STANDARD_LANDING), builtin: !labels.size, error: labels.size ? null : `${name} had no readable names` }))
    } catch (e) {
      setLanding((l) => ({ ...l, loading: false, labels: new Map(STANDARD_LANDING), builtin: true, error: e instanceof Error ? e.message : String(e) }))
    }
  }

  /** Whether a change would do anything to this user, judged from the list (groups and rights are re-checked fresh). */
  function needsChange(u: AdminUser, c: UserChange): boolean {
    switch (c.kind) {
      case "active": return u.active !== c.active
      case "passwordExpires": return u.passwordExpires !== c.on
      case "landingPage": return u.landingPage !== c.page
      case "email": { const n = nextEmail(u.email, c); return n != null && !emailProblem(n) }
      default: return true
    }
  }

  async function start(change: UserChange, list: AdminUser[]) {
    setConfirm(null)
    if (!client || !list.length) return
    if (readOnly()) { toast.error("Read-only mode is on (Settings): turn it off to change users."); return }
    stopRun.current = false
    const label = describeChange(change, names)
    const state: Run = { change, label, users: list, done: 0, failed: new Map(), ok: new Set(), unchanged: new Set(), detail: new Map(), running: true }
    const publish = () => setRun({ ...state, failed: new Map(state.failed), ok: new Set(state.ok), unchanged: new Set(state.unchanged) })
    publish()
    async function one(u: AdminUser, probe = false) {
      const o = await runUserChange(client!, u, change, probe)
      if (o.detail) state.detail.set(u.id, o.detail)
      if (o.error) state.failed.set(u.id, o.error)
      else if (o.unchanged) state.unchanged.add(u.id)
      else state.ok.add(u.id)
      state.done++
      publish()
      return !o.error
    }
    let next = 0
    // Every change but a PIN reset: the first user goes alone and is read back, so a refusal, a write that doesn't stick
    // or a change to anything else on their record stops the run at one user.
    if (change.kind !== "resetpin") {
      const good = await one(list[next++], true)
      if (!good) { state.aborted = `Stopped after the first user: ${state.failed.get(list[0].id)}`; next = list.length }
    }
    async function worker() {
      while (next < list.length && !stopRun.current) await one(list[next++])
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, Math.max(1, list.length - next)) }, worker))
    const final = { ...state, running: false, stopped: stopRun.current, failed: new Map(state.failed), ok: new Set(state.ok), unchanged: new Set(state.unchanged) }
    setRun(final)
    // Show the new state without reading everyone again.
    setUsers((prev) => prev?.map((u) => {
      if (!final.ok.has(u.id)) return u
      switch (change.kind) {
        case "active": return { ...u, active: change.active }
        case "resetpin": return { ...u, pinReset: true }
        case "passwordExpires": return { ...u, passwordExpires: change.on }
        case "landingPage": return { ...u, landingPage: change.page }
        case "groups": return { ...u, groups: Array.from(new Set([...u.groups, ...change.add])).filter((g) => !change.remove.includes(g)) }
        default: return { ...u, rights: null }
      }
    }) ?? prev)
    toast[final.failed.size ? "warning" : "success"](`${label}: ${final.ok.size.toLocaleString()} done${final.unchanged.size ? `, ${final.unchanged.size.toLocaleString()} already as wanted` : ""}${final.failed.size ? `, ${final.failed.size.toLocaleString()} failed` : ""}${final.stopped ? " (stopped)" : ""}`)
  }

  const editorData = useMemo(() => {
    const landing = new Map<number, number>()
    const domains = new Map<number, number>()
    for (const u of users ?? []) {
      if (u.landingPage != null) landing.set(u.landingPage, (landing.get(u.landingPage) ?? 0) + 1)
      for (const d of new Set((u.rights ?? []).map((r) => r.domainId))) domains.set(d, (domains.get(d) ?? 0) + 1)
    }
    return { groups: groupNames, functions, landing, domains }
  }, [users, groupNames, functions])

  /** The user types present, with how many users have each (the known ones in Aprimo's order, then any others). */
  const userTypes = useMemo(() => {
    const counts = new Map<UserType, number>()
    for (const u of users ?? []) { const t = userTypeOf(u); counts.set(t, (counts.get(t) ?? 0) + 1) }
    return USER_TYPE_ORDER.filter((t) => counts.has(t)).map((t) => [t, counts.get(t)!] as [UserType, number])
  }, [users])

  const step1: StepState = users ? "done" : "active"
  const step2: StepState = !selectedUsers.length && !run ? "locked" : run && !run.running ? "done" : "active"
  const busy = !!loading || !!run?.running

  return (
    <div className="bg-background flex flex-col">
      <main className="flex-1 w-full px-6 py-6">
        <p className="text-muted-foreground mb-8 max-w-3xl">
          Aprimo users as Marketing Operations keeps them, with their last login. Filter them (for example, active users who haven&apos;t logged in for 90 days), export the list, then deactivate, reactivate or reset the PIN of the users you tick. Changes need the Security Administration right in Aprimo and run as you.
        </p>

        {/* Step 1: users */}
        <Card className={`mb-6 ${stepCardClass(step1)}`}>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
            <CardTitle className="text-lg flex items-center gap-2"><StepMarker n={1} state={step1} /> Users {users && <span className="text-muted-foreground text-sm font-normal">{matches.length.toLocaleString()} of {users.length.toLocaleString()} match</span>}</CardTitle>
            <div className="flex items-center gap-2">
              {users && <Button variant="outline" size="sm" onClick={() => exportCsv(matches, filterLabel())} disabled={!matches.length || busy}><Download className="w-4 h-4" /> Export {matches.length.toLocaleString()} to CSV</Button>}
              <Button variant="ghost" size="sm" onClick={load} disabled={busy || !client}>{loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />} {users ? "Reload" : "Load users"}</Button>
            </div>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {loading && (
              <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums max-w-xl">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Reading users · {loading.n.toLocaleString()}{loading.total ? ` / ${loading.total.toLocaleString()}` : ""}
                <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => { stopLoad.current = true }}><Square className="w-3.5 h-3.5" /> Stop</Button>
              </div>
            )}
            {loading?.total ? <Progress value={(loading.n / loading.total) * 100} className="h-1 max-w-xl" /> : null}
            {loadError && <p className="text-sm text-destructive flex items-start gap-1.5"><AlertCircle className="w-4 h-4 mt-0.5 shrink-0" /> {loadError}</p>}

            {users && (
              <>
                <div className="flex flex-col gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-muted-foreground w-16">Status</span>
                    {([["active", "Active"], ["inactive", "Inactive"], ["all", "All"]] as const).map(([k, l]) => (
                      <button key={k} onClick={() => setStatus(k)} className={`rounded-full border px-2.5 py-1 transition-colors ${status === k ? "bg-primary text-primary-foreground border-primary" : "bg-card border-border hover:bg-muted"}`}>{l}</button>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-muted-foreground w-16">Last login</span>
                    {([["any", "Any"], ["older", "Not in the last"], ["never", "Never"]] as const).map(([k, l]) => (
                      <button key={k} onClick={() => setLogin(k)} className={`rounded-full border px-2.5 py-1 transition-colors ${login === k ? "bg-primary text-primary-foreground border-primary" : "bg-card border-border hover:bg-muted"}`}>{l}</button>
                    ))}
                    {login === "older" && <><Input className="h-7 w-16 text-xs tabular-nums" value={days} onChange={(e) => setDays(e.target.value)} inputMode="numeric" /> days <span className="text-muted-foreground">(never logged in counts too)</span></>}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-muted-foreground w-16" title="Aprimo's User Type, from the application, portal and review flags on the record (the API's own userType field is always 1). Click a user's name to see the whole record.">User type</span>
                    {userTypes.map(([t, n]) => (
                      <button key={t} onClick={() => setTypes((prev) => { const next = new Set(prev); if (next.has(t)) next.delete(t); else next.add(t); return next })} className={`rounded-full border px-2.5 py-1 transition-colors ${types.has(t) ? "bg-primary text-primary-foreground border-primary" : "bg-card border-border hover:bg-muted"}`}>{USER_TYPE_LABEL[t]} <span className="opacity-70">{n.toLocaleString()}</span></button>
                    ))}
                    {types.size > 0 && <button className="text-muted-foreground hover:underline" onClick={() => setTypes(new Set())}>any type</button>}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-muted-foreground w-16">Group</span>
                    <select className="h-7 rounded-md border border-border bg-background px-2 text-xs max-w-xs" value={group} onChange={(e) => setGroup(e.target.value)}>
                      <option value="">Any group</option>
                      {Array.from(groupNames.entries()).sort((a, b) => a[1].localeCompare(b[1])).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                    </select>
                    <div className="relative">
                      <Search className="absolute left-2 top-1.5 h-4 w-4 text-muted-foreground" />
                      <Input className="h-7 pl-7 text-xs w-64" placeholder="Name, login, email or company" value={text} onChange={(e) => setText(e.target.value)} />
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input type="checkbox" checked={allMatchingSelected} onChange={(e) => selectAllMatching(e.target.checked)} disabled={busy || !matches.length} />
                    Select all {matches.filter(selectable).length.toLocaleString()} matching
                  </label>
                  <span className="text-muted-foreground">{selectedUsers.length.toLocaleString()} selected{selectedOutside ? ` (${selectedOutside.toLocaleString()} not in this filter)` : ""}</span>
                  {selected.size > 0 && <button className="text-muted-foreground hover:underline" onClick={() => setSelected(new Set())} disabled={busy}>clear selection</button>}
                </div>

                <div className="rounded-md border border-border overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-8" />
                        <TableHead>User</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Last login</TableHead>
                        <TableHead>User type</TableHead>
                        <TableHead>Groups</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {shown.map((u) => {
                        const d = daysSince(u.lastLogin)
                        const gs = u.groups.map((g) => groupNames.get(g) ?? `#${g}`)
                        return (
                          <TableRow key={u.id} className={selected.has(u.id) ? "bg-primary/5" : ""}>
                            <TableCell><input type="checkbox" checked={selected.has(u.id)} onChange={() => toggle(u.id)} disabled={busy || !selectable(u)} title={selectable(u) ? undefined : "Your own account can't be changed here"} /></TableCell>
                            <TableCell className="min-w-0">
                              <div className="text-sm truncate max-w-xs"><button className="hover:underline underline-offset-2 text-left" title="Show the record as Aprimo returned it" onClick={() => setRawUser(u)}>{fullName(u)}</button><a href={userPageUrl(env, u.id)} target="_blank" rel="noreferrer" className="ml-1.5 inline-flex align-middle text-muted-foreground hover:text-foreground" title="Open this user in Aprimo" aria-label={`Open ${fullName(u)} in Aprimo`}><ExternalLink className="w-3.5 h-3.5" /></a>{u.id === me && <Badge variant="outline" className="ml-1.5 text-[10px]">you</Badge>}</div>
                              <div className="text-[11px] text-muted-foreground truncate max-w-xs">{u.loginId}{u.email && u.email !== u.loginId ? ` · ${u.email}` : ""}</div>
                            </TableCell>
                            <TableCell>
                              <Badge variant={u.active ? "outline" : "secondary"} className="text-[10px]">{u.active ? "Active" : "Inactive"}</Badge>
                              {u.pinReset && <Badge variant="outline" className="ml-1 text-[10px] text-amber-700 border-amber-500/60">PIN reset</Badge>}
                            </TableCell>
                            <TableCell className="text-xs whitespace-nowrap">{u.lastLogin ? <>{fmtDate(u.lastLogin)}<span className="block text-[11px] text-muted-foreground">{d === 0 ? "today" : `${d!.toLocaleString()} day${d === 1 ? "" : "s"} ago`}</span></> : <span className="text-muted-foreground">never</span>}</TableCell>
                            <TableCell className="text-xs">{userTypeName(u)}</TableCell>
                            <TableCell className="text-xs text-muted-foreground max-w-[16rem] truncate" title={gs.join(", ")}>{gs.slice(0, 2).join(", ")}{gs.length > 2 ? ` +${gs.length - 2}` : ""}</TableCell>
                          </TableRow>
                        )
                      })}
                      {!matches.length && <TableRow><TableCell colSpan={6} className="text-center text-xs text-muted-foreground py-6">No user matches these filters.</TableCell></TableRow>}
                    </TableBody>
                  </Table>
                </div>
                {matches.length > PREVIEW_ROWS && (
                  <button className="self-start inline-flex items-center gap-1 text-xs font-medium hover:underline underline-offset-2" onClick={() => setShowAll((v) => !v)}>
                    {showAll ? <><ChevronUp className="w-3.5 h-3.5" /> Show fewer</> : <><ChevronDown className="w-3.5 h-3.5" /> Show {Math.min(matches.length, MAX_SHOWN).toLocaleString()} of {matches.length.toLocaleString()}</>}
                    <span className="text-muted-foreground font-normal">{showAll && matches.length > MAX_SHOWN ? ` · the first ${MAX_SHOWN.toLocaleString()} are shown; the export and selection cover all` : !showAll ? ` · showing ${PREVIEW_ROWS}` : ""}</span>
                  </button>
                )}
              </>
            )}
          </CardContent>
        </Card>

        {/* Step 2: act on the selected users */}
        <Card className={`mb-6 ${stepCardClass(step2)}`} aria-disabled={step2 === "locked"}>
          <CardHeader><CardTitle className="text-lg flex items-center gap-2"><StepMarker n={2} state={step2} /> Change the selected users{step2 === "locked" && <span className="text-xs font-normal text-muted-foreground">Tick some users first</span>}</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground max-w-3xl">One request per user, a couple at a time; every result is logged. Your own account is never included. Passwords can&apos;t be set through Aprimo&apos;s API: a PIN reset makes the user set a new credential.</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => setConfirm({ kind: "active", active: false })} disabled={busy || !selectedUsers.some((u) => u.active)}><UserX className="w-4 h-4" /> Deactivate {selectedUsers.filter((u) => u.active).length.toLocaleString()}</Button>
              <Button variant="outline" onClick={() => setConfirm({ kind: "active", active: true })} disabled={busy || !selectedUsers.some((u) => !u.active)}><UserCheck className="w-4 h-4" /> Reactivate {selectedUsers.filter((u) => !u.active).length.toLocaleString()}</Button>
              <Button variant="outline" onClick={() => setConfirm({ kind: "resetpin" })} disabled={busy || !selectedUsers.length}><KeyRound className="w-4 h-4" /> Reset PIN for {selectedUsers.length.toLocaleString()}</Button>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => setConfirm({ kind: "passwordExpires", on: true })} disabled={busy || !selectedUsers.some((u) => !u.passwordExpires)}><Clock className="w-4 h-4" /> Passwords expire ({selectedUsers.filter((u) => !u.passwordExpires).length.toLocaleString()})</Button>
              <Button variant="outline" onClick={() => setConfirm({ kind: "passwordExpires", on: false })} disabled={busy || !selectedUsers.some((u) => u.passwordExpires)}><Clock className="w-4 h-4" /> Passwords don&apos;t expire ({selectedUsers.filter((u) => u.passwordExpires).length.toLocaleString()})</Button>
              <Button variant="outline" onClick={openLandingEditor} disabled={busy || !selectedUsers.length}><Home className="w-4 h-4" /> Landing page…</Button>
              <Button variant="outline" onClick={() => setEditor("email")} disabled={busy || !selectedUsers.length}><Mail className="w-4 h-4" /> Email…</Button>
              <Button variant="outline" onClick={() => setEditor("groups")} disabled={busy || !selectedUsers.length}><Users className="w-4 h-4" /> Groups…</Button>
              <Button variant="outline" onClick={() => setEditor("rights")} disabled={busy || !selectedUsers.length}><ShieldCheck className="w-4 h-4" /> Rights…</Button>
            </div>

            {run && (
              <div className={`flex flex-col gap-2 rounded-lg border px-4 py-3 text-xs max-w-3xl ${run.running ? "border-amber-500/50 bg-amber-500/10" : run.failed.size ? "border-amber-500/50 bg-amber-500/10" : "border-border"}`}>
                <div className="font-medium flex items-center gap-1.5">
                  {run.running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : run.failed.size ? <AlertCircle className="w-3.5 h-3.5 text-amber-600" /> : <CheckCircle2 className="w-3.5 h-3.5 text-green-600" />}
                  {run.label}: {run.running ? "working" : run.aborted ? "stopped" : run.stopped ? "stopped" : "finished"} on <span className="font-mono">{env}</span>
                </div>
                <Progress value={(run.done / Math.max(1, run.users.length)) * 100} className="h-1.5" />
                <div className="tabular-nums"><strong>{run.ok.size.toLocaleString()}</strong> done of {run.users.length.toLocaleString()}{run.unchanged.size > 0 && <span className="text-muted-foreground"> · {run.unchanged.size.toLocaleString()} already as wanted</span>}{run.failed.size > 0 && <span className="text-destructive"> · {run.failed.size.toLocaleString()} failed</span>}</div>
                {run.aborted && <p className="text-destructive">{run.aborted}. Nothing else was changed.</p>}
                {run.failed.size > 0 && (
                  <details className="text-destructive">
                    <summary className="cursor-pointer">Failures</summary>
                    <ul className="mt-1 list-disc pl-4">{run.users.filter((u) => run.failed.has(u.id)).slice(0, 50).map((u) => <li key={u.id}>{fullName(u)} ({u.loginId}): {run.failed.get(u.id)}</li>)}</ul>
                  </details>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  {run.running && <Button size="sm" variant="outline" onClick={() => { stopRun.current = true }}><Square className="w-4 h-4" /> Stop</Button>}
                  {!run.running && <Button size="sm" variant="outline" onClick={() => exportCsv(run.users, `${run.label} results`, new Map(run.users.map((u) => [u.id, run.ok.has(u.id) ? (run.detail.get(u.id) ? `done: ${run.detail.get(u.id)}` : "done") : run.unchanged.has(u.id) ? "already as wanted" : run.failed.get(u.id) ?? "not run"])))}><Download className="w-4 h-4" /> Export results</Button>}
                  {!run.running && run.ok.size > 0 && inverse(run.change) && (
                    <Button size="sm" variant="ghost" onClick={() => start(inverse(run.change)!, run.users.filter((u) => run.ok.has(u.id)))}><RotateCcw className="w-4 h-4" /> Undo for these {run.ok.size.toLocaleString()}</Button>
                  )}
                  {!run.running && <Button size="sm" variant="ghost" onClick={() => setRun(null)}>Clear</Button>}
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Dialog open={!!rawUser} onOpenChange={(o) => !o && setRawUser(null)}>
          <DialogContent className="max-w-2xl">
            {rawUser && (
              <>
                <DialogHeader>
                  <DialogTitle>{fullName(rawUser)}: the record as Aprimo returned it</DialogTitle>
                  <DialogDescription asChild>
                    <div className="space-y-2 text-xs">
                      <p>This is what the Marketing Operations API gave for this user in the list. Compare it with the same user in Aprimo (for example, User Type on their record) to see which field matches what Aprimo shows.</p>
                      <p>Shown as <strong>{userTypeName(rawUser)}</strong> here, from <span className="font-mono">applicationUser = {String(rawUser.applicationUser)}, portalUser = {String(rawUser.portalUser)}, reviewUser = {String(rawUser.reviewUser)}</span> (Full: all three; Contributor: portal and review; Consumer: portal only). The API&apos;s own <span className="font-mono">userType</span> is always 1.</p>
                    </div>
                  </DialogDescription>
                </DialogHeader>
                <pre className="max-h-96 overflow-auto rounded-md border border-border bg-muted/40 p-3 text-[11px] leading-snug">{JSON.stringify(Object.fromEntries(Object.entries(rawUser.raw).filter(([k]) => !/^(_links|_embedded)$/.test(k))), null, 2)}</pre>
                <DialogFooter>
                  <Button variant="outline" asChild><a href={userPageUrl(env, rawUser.id)} target="_blank" rel="noreferrer"><ExternalLink className="w-4 h-4" /> Open in Aprimo</a></Button>
                  <Button variant="outline" onClick={() => navigator.clipboard.writeText(JSON.stringify(rawUser.raw, null, 2)).then(() => toast.success("Record copied"))}>Copy</Button>
                  <Button onClick={() => setRawUser(null)}>Close</Button>
                </DialogFooter>
              </>
            )}
          </DialogContent>
        </Dialog>

        <UserEditor kind={editor} data={editorData} landing={landing} onPickType={pickLandingType} userCount={selectedUsers.length} emails={selectedUsers.map((u) => u.email)} onClose={() => setEditor(null)} onSubmit={(c) => { setEditor(null); setConfirm(c) }} />

        <Dialog open={!!confirm} onOpenChange={(o) => !o && setConfirm(null)}>
          <DialogContent>
            {confirm && (() => {
              const list = selectedUsers.filter((u) => needsChange(u, confirm))
              const label = describeChange(confirm, names)
              const risky = confirm.kind === "rights" || confirm.kind === "groups" || confirm.kind === "resetpin" || (confirm.kind === "active" && !confirm.active)
              return (
                <>
                  <DialogHeader>
                    <DialogTitle>{label} for {list.length.toLocaleString()} user{list.length === 1 ? "" : "s"} on {env}?</DialogTitle>
                    <DialogDescription asChild>
                      <div className="space-y-2 text-sm">
                        <ul className="list-disc pl-5 text-xs">
                          {list.slice(0, 8).map((u) => confirm.kind === "email"
                            ? <li key={u.id}>{fullName(u)}: <span className="font-mono">{u.email}</span> → <span className="font-mono">{nextEmail(u.email, confirm)}</span></li>
                            : <li key={u.id}>{fullName(u)} <span className="text-muted-foreground">({u.loginId}{u.lastLogin ? `, last login ${fmtDate(u.lastLogin)}` : ", never logged in"})</span></li>)}
                          {list.length > 8 && <li className="text-muted-foreground">…and {(list.length - 8).toLocaleString()} more</li>}
                        </ul>
                        {confirm.kind === "active" && !confirm.active && <p className="text-amber-700 dark:text-amber-400">Deactivated users can&apos;t sign in to Aprimo. Their content, assignments and history stay; you can reactivate them here afterwards.</p>}
                        {confirm.kind === "active" && confirm.active && <p>Reactivated users can sign in again with their existing credentials.</p>}
                        {confirm.kind === "resetpin" && <p className="text-amber-700 dark:text-amber-400">This invalidates each user&apos;s current credential: they have to set a new one before they can sign in again. It can&apos;t be undone.</p>}
                        {confirm.kind === "passwordExpires" && <p>{confirm.on ? "Each user's password will expire on Aprimo's usual schedule." : "Each user's password will stop expiring."}</p>}
                        {confirm.kind === "email" && (() => {
                          // Emails are normally unique: count addresses that would collide with another user or each other.
                          const changing = new Set(list.map((u) => u.id))
                          const seen = new Set<string>()
                          let clashes = 0
                          for (const u of list) {
                            const n = (nextEmail(u.email, confirm) ?? "").toLowerCase()
                            const other = (users ?? []).some((x) => !changing.has(x.id) && x.email.toLowerCase() === n)
                            if (other || seen.has(n)) clashes++
                            seen.add(n)
                          }
                          return (
                            <>
                              <p>Only the email changes (not the login id). It&apos;s where Aprimo sends this user&apos;s notifications. The previous address isn&apos;t kept here: the results export lists old → new, but there&apos;s no Undo.</p>
                              {clashes > 0 && <p className="text-amber-700 dark:text-amber-400">{clashes.toLocaleString()} of these addresses are already used by another user or repeat inside this run. Aprimo may refuse them; refused ones are listed as failures.</p>}
                            </>
                          )
                        })()}
                        {confirm.kind === "landingPage" && <p>Each user lands on page {landing.labels.get(confirm.page) ? `"${landing.labels.get(confirm.page)}" (${confirm.page})` : confirm.page} after they sign in. The previous page isn&apos;t kept, so this can&apos;t be undone from here.</p>}
                        {confirm.kind === "groups" && <p className="text-amber-700 dark:text-amber-400">Group membership decides what these users can see and do. Each user is read first, the group list is changed and written back, then read again to check it stuck; the first user goes alone and the run stops if that check fails.</p>}
                        {confirm.kind === "rights" && <p className="text-amber-700 dark:text-amber-400">Rights decide what these users can do in Aprimo. Each user is read first, the change is made to their directly granted rights (rights from groups are untouched) and read back to check it; the first user goes alone and the run stops if that check fails.</p>}
                        {confirm.kind !== "resetpin" && confirm.kind !== "groups" && confirm.kind !== "rights" && <p className="text-xs text-muted-foreground">The first user is changed alone and their record read before and after; the run stops if anything other than this changed.</p>}
                        {selected.has(me ?? -1) && <p className="text-xs text-muted-foreground">Your own account is left out.</p>}
                        {!list.length && <p className="text-xs text-muted-foreground">Every ticked user is already as wanted.</p>}
                      </div>
                    </DialogDescription>
                  </DialogHeader>
                  <DialogFooter>
                    <Button variant="outline" onClick={() => setConfirm(null)}>Cancel</Button>
                    <Button variant={risky ? "destructive" : "default"} disabled={!list.length} onClick={() => start(confirm, list)}>Yes, apply to {list.length.toLocaleString()}</Button>
                  </DialogFooter>
                </>
              )
            })()}
          </DialogContent>
        </Dialog>
      </main>
    </div>
  )
}
