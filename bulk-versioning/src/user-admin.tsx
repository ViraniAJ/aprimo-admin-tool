import { useEffect, useMemo, useRef, useState } from "react"
import { Loader2, RefreshCw, Download, UserX, UserCheck, KeyRound, Square, Search, AlertCircle, CheckCircle2, ChevronDown, ChevronUp, RotateCcw } from "lucide-react"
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
import { type AdminUser, type UserKind, type UserAction, KIND_LABEL, ACTION_LABEL, kindsOf, loadUsers, loadGroups, myUserId, runUserAction, daysSince, usersCsv } from "@/lib/user-admin"

// User Admin: Aprimo users as Marketing Operations keeps them (lib/user-admin.ts).
//  1. Users: every user, read once, filtered here: active or not, last login older than N days (or never), kind
//     (application, portal, review, ad hoc), group, text. Export the filtered users to CSV. Nothing is changed.
//  2. Act on the ticked users: deactivate, reactivate, or reset the PIN (the user sets a new credential). One
//     request per user, two at a time, each result logged; your own account is never included; the extension's
//     Read-only mode blocks it. A finished deactivation can be undone with one click.

type Status = "active" | "inactive" | "all"
type LoginFilter = "any" | "older" | "never"
const PREVIEW_ROWS = 50
const MAX_SHOWN = 1000
const PARALLEL = 2

const fullName = (u: AdminUser) => [u.firstName, u.lastName].filter(Boolean).join(" ") || u.loginId
const readOnly = () => !!(window as unknown as { armBridge?: { readOnly?: () => boolean } }).armBridge?.readOnly?.()
const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "")

interface Run { action: UserAction; users: AdminUser[]; done: number; failed: Map<number, string>; ok: Set<number>; running: boolean; stopped?: boolean }

export function UserAdminPage() {
  const { client, isConnected, connection } = useAprimo()
  const env = connection?.environment ?? "aprimo"

  const [users, setUsers] = useState<AdminUser[] | null>(null)
  const [groupNames, setGroupNames] = useState<Map<number, string>>(new Map())
  const [me, setMe] = useState<number | null>(null)
  const [loading, setLoading] = useState<{ n: number; total: number | null } | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const stopLoad = useRef(false)

  const [status, setStatus] = useState<Status>("active")
  const [login, setLogin] = useState<LoginFilter>("older")
  const [days, setDays] = useState("90")
  const [kinds, setKinds] = useState<Set<UserKind>>(new Set())
  const [group, setGroup] = useState("")
  const [text, setText] = useState("")
  const [showAll, setShowAll] = useState(false)
  const [selected, setSelected] = useState<Set<number>>(new Set())

  const [confirm, setConfirm] = useState<UserAction | null>(null)
  const [run, setRun] = useState<Run | null>(null)
  const stopRun = useRef(false)

  async function load() {
    if (!client) return
    setLoadError(null)
    setLoading({ n: 0, total: null })
    stopLoad.current = false
    try {
      const [res, groups, mine] = await Promise.all([
        loadUsers(client, (n, total) => setLoading({ n, total }), () => stopLoad.current),
        loadGroups(client),
        myUserId(client),
      ])
      setUsers(res.users)
      setGroupNames(groups)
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
      if (kinds.size && !kindsOf(u).some((k) => kinds.has(k))) return false
      if (g != null && !u.groups.includes(g)) return false
      if (q && ![fullName(u), u.loginId, u.email, u.company].some((s) => s.toLowerCase().includes(q))) return false
      return true
    })
  }, [users, status, login, nDays, kinds, group, text])
  const shown = matches.slice(0, showAll ? MAX_SHOWN : PREVIEW_ROWS)
  const selectable = (u: AdminUser) => u.id !== me
  const selectedUsers = useMemo(() => (users ?? []).filter((u) => selected.has(u.id) && selectable(u)), [users, selected, me]) // eslint-disable-line react-hooks/exhaustive-deps
  const selectedOutside = selectedUsers.filter((u) => !matches.includes(u)).length
  const allMatchingSelected = matches.filter(selectable).length > 0 && matches.filter(selectable).every((u) => selected.has(u.id))

  const filterLabel = () => [
    status === "all" ? "all users" : `${status} users`,
    login === "older" ? `no login in ${nDays} days (or never)` : login === "never" ? "never logged in" : "",
    kinds.size ? Array.from(kinds).map((k) => KIND_LABEL[k]).join("/") : "",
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

  async function start(action: UserAction, list: AdminUser[]) {
    setConfirm(null)
    if (!client || !list.length) return
    if (readOnly()) { toast.error("Read-only mode is on (Settings): turn it off to change users."); return }
    stopRun.current = false
    const state: Run = { action, users: list, done: 0, failed: new Map(), ok: new Set(), running: true }
    setRun({ ...state })
    let next = 0
    async function worker() {
      while (next < list.length && !stopRun.current) {
        const u = list[next++]
        const err = await runUserAction(client!, u, action)
        if (err) state.failed.set(u.id, err)
        else state.ok.add(u.id)
        state.done++
        setRun({ ...state, failed: new Map(state.failed), ok: new Set(state.ok) })
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, list.length) }, worker))
    const final = { ...state, running: false, stopped: stopRun.current, failed: new Map(state.failed), ok: new Set(state.ok) }
    setRun(final)
    // Show the new state without reading everyone again.
    setUsers((prev) => prev?.map((u) => (!final.ok.has(u.id) ? u : action === "resetpin" ? { ...u, pinReset: true } : { ...u, active: action === "reactivate" })) ?? prev)
    toast[final.failed.size ? "warning" : "success"](`${ACTION_LABEL[action]}: ${final.ok.size.toLocaleString()} done${final.failed.size ? `, ${final.failed.size.toLocaleString()} failed` : ""}${final.stopped ? " (stopped)" : ""}`)
  }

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
                    <span className="text-muted-foreground w-16">Kind</span>
                    {(Object.keys(KIND_LABEL) as UserKind[]).map((k) => (
                      <button key={k} onClick={() => setKinds((prev) => { const n = new Set(prev); if (n.has(k)) n.delete(k); else n.add(k); return n })} className={`rounded-full border px-2.5 py-1 transition-colors ${kinds.has(k) ? "bg-primary text-primary-foreground border-primary" : "bg-card border-border hover:bg-muted"}`}>{KIND_LABEL[k]}</button>
                    ))}
                    {kinds.size > 0 && <button className="text-muted-foreground hover:underline" onClick={() => setKinds(new Set())}>any kind</button>}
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
                        <TableHead>Kind</TableHead>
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
                              <div className="text-sm truncate max-w-xs">{fullName(u)}{u.id === me && <Badge variant="outline" className="ml-1.5 text-[10px]">you</Badge>}</div>
                              <div className="text-[11px] text-muted-foreground truncate max-w-xs">{u.loginId}{u.email && u.email !== u.loginId ? ` · ${u.email}` : ""}</div>
                            </TableCell>
                            <TableCell>
                              <Badge variant={u.active ? "outline" : "secondary"} className="text-[10px]">{u.active ? "Active" : "Inactive"}</Badge>
                              {u.pinReset && <Badge variant="outline" className="ml-1 text-[10px] text-amber-700 border-amber-500/60">PIN reset</Badge>}
                            </TableCell>
                            <TableCell className="text-xs whitespace-nowrap">{u.lastLogin ? <>{fmtDate(u.lastLogin)}<span className="block text-[11px] text-muted-foreground">{d === 0 ? "today" : `${d!.toLocaleString()} day${d === 1 ? "" : "s"} ago`}</span></> : <span className="text-muted-foreground">never</span>}</TableCell>
                            <TableCell className="text-xs">{kindsOf(u).map((k) => KIND_LABEL[k]).join(", ")}</TableCell>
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
              <Button variant="outline" onClick={() => setConfirm("deactivate")} disabled={busy || !selectedUsers.some((u) => u.active)}><UserX className="w-4 h-4" /> Deactivate {selectedUsers.filter((u) => u.active).length.toLocaleString()}</Button>
              <Button variant="outline" onClick={() => setConfirm("reactivate")} disabled={busy || !selectedUsers.some((u) => !u.active)}><UserCheck className="w-4 h-4" /> Reactivate {selectedUsers.filter((u) => !u.active).length.toLocaleString()}</Button>
              <Button variant="outline" onClick={() => setConfirm("resetpin")} disabled={busy || !selectedUsers.length}><KeyRound className="w-4 h-4" /> Reset PIN for {selectedUsers.length.toLocaleString()}</Button>
            </div>

            {run && (
              <div className={`flex flex-col gap-2 rounded-lg border px-4 py-3 text-xs max-w-3xl ${run.running ? "border-amber-500/50 bg-amber-500/10" : run.failed.size ? "border-amber-500/50 bg-amber-500/10" : "border-border"}`}>
                <div className="font-medium flex items-center gap-1.5">
                  {run.running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : run.failed.size ? <AlertCircle className="w-3.5 h-3.5 text-amber-600" /> : <CheckCircle2 className="w-3.5 h-3.5 text-green-600" />}
                  {ACTION_LABEL[run.action]}: {run.running ? "working" : run.stopped ? "stopped" : "finished"} on <span className="font-mono">{env}</span>
                </div>
                <Progress value={(run.done / Math.max(1, run.users.length)) * 100} className="h-1.5" />
                <div className="tabular-nums"><strong>{run.ok.size.toLocaleString()}</strong> done of {run.users.length.toLocaleString()}{run.failed.size > 0 && <span className="text-destructive"> · {run.failed.size.toLocaleString()} failed</span>}</div>
                {run.failed.size > 0 && (
                  <details className="text-destructive">
                    <summary className="cursor-pointer">Failures</summary>
                    <ul className="mt-1 list-disc pl-4">{run.users.filter((u) => run.failed.has(u.id)).slice(0, 50).map((u) => <li key={u.id}>{fullName(u)} ({u.loginId}): {run.failed.get(u.id)}</li>)}</ul>
                  </details>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  {run.running && <Button size="sm" variant="outline" onClick={() => { stopRun.current = true }}><Square className="w-4 h-4" /> Stop</Button>}
                  {!run.running && <Button size="sm" variant="outline" onClick={() => exportCsv(run.users, `${ACTION_LABEL[run.action]} results`, new Map(run.users.map((u) => [u.id, run.ok.has(u.id) ? "done" : run.failed.get(u.id) ?? "not run"])))}><Download className="w-4 h-4" /> Export results</Button>}
                  {!run.running && run.action === "deactivate" && run.ok.size > 0 && (
                    <Button size="sm" variant="ghost" onClick={() => start("reactivate", run.users.filter((u) => run.ok.has(u.id)).map((u) => ({ ...u, active: false })))}><RotateCcw className="w-4 h-4" /> Reactivate these {run.ok.size.toLocaleString()} again</Button>
                  )}
                  {!run.running && <Button size="sm" variant="ghost" onClick={() => setRun(null)}>Clear</Button>}
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Dialog open={!!confirm} onOpenChange={(o) => !o && setConfirm(null)}>
          <DialogContent>
            {confirm && (() => {
              const list = confirm === "deactivate" ? selectedUsers.filter((u) => u.active) : confirm === "reactivate" ? selectedUsers.filter((u) => !u.active) : selectedUsers
              return (
                <>
                  <DialogHeader>
                    <DialogTitle>{ACTION_LABEL[confirm]} {list.length.toLocaleString()} user{list.length === 1 ? "" : "s"} on {env}?</DialogTitle>
                    <DialogDescription asChild>
                      <div className="space-y-2 text-sm">
                        <ul className="list-disc pl-5 text-xs">
                          {list.slice(0, 8).map((u) => <li key={u.id}>{fullName(u)} <span className="text-muted-foreground">({u.loginId}{u.lastLogin ? `, last login ${fmtDate(u.lastLogin)}` : ", never logged in"})</span></li>)}
                          {list.length > 8 && <li className="text-muted-foreground">…and {(list.length - 8).toLocaleString()} more</li>}
                        </ul>
                        {confirm === "deactivate" && <p className="text-amber-700 dark:text-amber-400">Deactivated users can&apos;t sign in to Aprimo. Their content, assignments and history stay; you can reactivate them here afterwards.</p>}
                        {confirm === "reactivate" && <p>Reactivated users can sign in again with their existing credentials.</p>}
                        {confirm === "resetpin" && <p className="text-amber-700 dark:text-amber-400">This invalidates each user&apos;s current credential: they have to set a new one before they can sign in again. It can&apos;t be undone.</p>}
                        {selected.has(me ?? -1) && <p className="text-xs text-muted-foreground">Your own account is left out.</p>}
                      </div>
                    </DialogDescription>
                  </DialogHeader>
                  <DialogFooter>
                    <Button variant="outline" onClick={() => setConfirm(null)}>Cancel</Button>
                    <Button variant={confirm === "reactivate" ? "default" : "destructive"} onClick={() => start(confirm, list)}>Yes, {ACTION_LABEL[confirm].toLowerCase()} {list.length.toLocaleString()}</Button>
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
