import { useMemo, useState } from "react"
import { Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { type UserChange, emailProblem, nextEmail } from "@/lib/user-admin"

// The editors behind User Admin's "Landing page", "Groups" and "Rights" buttons: each builds one UserChange, which
// the page then confirms (with the users it will touch) and runs.
//  - Landing page: Aprimo doesn't list landing pages, so the ids in use (and how many users have each) are offered,
//    or type an id.
//  - Groups: add to / remove from the tenant's groups (several at once).
//  - Rights: grant or revoke functions (names from GET /api/domain-rights). A grant needs a domain id: Aprimo doesn't
//    list domains either, so the ids in use on loaded users are offered, or type one. A revoke with no domain
//    removes the function in every domain.

export type EditorKind = "landing" | "groups" | "rights" | "email"

/** Where landing page names come from: one of Aprimo's lookup lists (system types), found by name or chosen. */
export interface LandingInfo {
  loading: boolean
  /** Every lookup list on the tenant, for choosing when none is named like a landing page. */
  types: string[]
  type: string | null
  labels: Map<number, string>
  error: string | null
  /** The names are Aprimo's standard ones, not read from the tenant. */
  builtin?: boolean
}

export interface EditorData {
  groups: Map<number, string>
  functions: Map<number, string>
  /** Landing page id → users that have it. */
  landing: Map<number, number>
  /** Domain id → users with a right in it. */
  domains: Map<number, number>
}

const num = (s: string) => (s.trim() !== "" && /^\d+$/.test(s.trim()) ? Number(s.trim()) : null)

function Pick({ items, picked, toggle, placeholder }: { items: Array<[number, string]>; picked: Set<number>; toggle: (id: number) => void; placeholder: string }) {
  const [q, setQ] = useState("")
  const shown = useMemo(() => items.filter(([id, name]) => !q.trim() || name.toLowerCase().includes(q.trim().toLowerCase()) || String(id) === q.trim()).slice(0, 100), [items, q])
  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative">
        <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input className="pl-8" placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="max-h-56 overflow-y-auto divide-y divide-border rounded-md border border-border">
        {shown.map(([id, name]) => (
          <label key={id} className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-muted/60">
            <input type="checkbox" checked={picked.has(id)} onChange={() => toggle(id)} />
            <span className="min-w-0 flex-1 truncate">{name}</span>
            <span className="text-[11px] text-muted-foreground font-mono">{id}</span>
          </label>
        ))}
        {!shown.length && <div className="px-3 py-4 text-xs text-muted-foreground">Nothing matches.</div>}
      </div>
      <p className="text-[11px] text-muted-foreground">{picked.size.toLocaleString()} ticked</p>
    </div>
  )
}

export function UserEditor({ kind, data, landing, onPickType, userCount, emails, onClose, onSubmit }: { kind: EditorKind | null; data: EditorData; landing: LandingInfo; onPickType: (name: string) => void; userCount: number; /** The ticked users' current emails (a few are previewed). */ emails: string[]; onClose: () => void; onSubmit: (c: UserChange) => void }) {
  const [mode, setMode] = useState<"add" | "remove">("add")
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [page, setPage] = useState("")
  const [domain, setDomain] = useState("")
  const [emailMode, setEmailMode] = useState<"replace" | "set">("replace")
  const [find, setFind] = useState("")
  const [withText, setWithText] = useState("")
  const [value, setValue] = useState("")
  const toggle = (id: number) => setPicked((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })

  const groupItems = useMemo(() => Array.from(data.groups.entries()).sort((a, b) => a[1].localeCompare(b[1])), [data.groups])
  const fnItems = useMemo(() => Array.from(data.functions.entries()).sort((a, b) => a[1].localeCompare(b[1])), [data.functions])
  // Pages in use, plus any the lookup list has that no user has yet; named when the lookup found their labels.
  const landingItems = useMemo(() => {
    const ids = new Set<number>([...data.landing.keys(), ...landing.labels.keys()])
    return Array.from(ids).map((id) => ({ id, label: landing.labels.get(id) ?? "", users: data.landing.get(id) ?? 0 })).sort((a, b) => b.users - a.users || a.id - b.id)
  }, [data.landing, landing.labels])
  const domainItems = useMemo(() => Array.from(data.domains.entries()).sort((a, b) => b[1] - a[1]), [data.domains])
  const domainId = num(domain)

  function reset() { setMode("add"); setPicked(new Set()); setPage(""); setDomain(""); setEmailMode("replace"); setFind(""); setWithText(""); setValue("") }
  function close() { reset(); onClose() }

  const pageId = num(page)
  const emailChange: Extract<UserChange, { kind: "email" }> = emailMode === "set" ? { kind: "email", mode: "set", value } : { kind: "email", mode: "replace", find, with: withText }
  const emailPreview = emails.slice(0, 4).map((e) => { const n = nextEmail(e, emailChange); return { from: e, to: n, problem: n ? emailProblem(n) : null } })
  const emailReady = emailMode === "set" ? userCount === 1 && !emailProblem(value) : find.trim() !== "" && emails.some((e) => { const n = nextEmail(e, emailChange); return n != null && !emailProblem(n) })
  const ready = kind === "email" ? emailReady : kind === "landing" ? pageId != null : kind === "groups" ? picked.size > 0 : kind === "rights" ? picked.size > 0 && (mode === "remove" || domainId != null) : false

  function submit() {
    const ids = Array.from(picked)
    const change: UserChange | null =
      kind === "email" ? emailChange
        : kind === "landing" && pageId != null ? { kind: "landingPage", page: pageId }
        : kind === "groups" ? { kind: "groups", add: mode === "add" ? ids : [], remove: mode === "remove" ? ids : [] }
          : kind === "rights" ? { kind: "rights", add: mode === "add" ? ids.map((functionId) => ({ functionId, domainId: domainId! })) : [], remove: mode === "remove" ? ids.map((functionId) => ({ functionId, domainId })) : [] }
            : null
    if (change) { reset(); onSubmit(change) }
  }

  return (
    <Dialog open={!!kind} onOpenChange={(o) => !o && close()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{kind === "email" ? "Change emails" : kind === "landing" ? "Set the landing page" : kind === "groups" ? "Change groups" : "Change rights"} for {userCount.toLocaleString()} user{userCount === 1 ? "" : "s"}</DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-3 text-sm">
              {(kind === "groups" || kind === "rights") && (
                <div className="inline-flex rounded-md border border-border p-0.5 text-xs" role="tablist">
                  {([["add", kind === "groups" ? "Add to groups" : "Grant rights"], ["remove", kind === "groups" ? "Remove from groups" : "Revoke rights"]] as const).map(([k, l]) => (
                    <button key={k} role="tab" aria-selected={mode === k} onClick={() => setMode(k)} className={`rounded px-3 py-1 transition-colors ${mode === k ? "bg-primary !text-white" : "text-foreground hover:bg-muted"}`}>{l}</button>
                  ))}
                </div>
              )}

              {kind === "email" && (
                <div className="flex flex-col gap-2">
                  <div className="inline-flex self-start rounded-md border border-border p-0.5 text-xs" role="tablist">
                    {([["replace", "Replace text"], ["set", "Set one address"]] as const).map(([k, l]) => (
                      <button key={k} role="tab" aria-selected={emailMode === k} onClick={() => setEmailMode(k)} className={`rounded px-3 py-1 transition-colors ${emailMode === k ? "bg-primary !text-white" : "text-foreground hover:bg-muted"}`}>{l}</button>
                    ))}
                  </div>
                  {emailMode === "replace" ? (
                    <>
                      <p className="text-xs text-muted-foreground">Replaces every occurrence of the text inside each user&apos;s email (case doesn&apos;t matter), for example <span className="font-mono">@old.com</span> with <span className="font-mono">@new.com</span>. Users whose email doesn&apos;t contain it are skipped.</p>
                      <div className="flex items-center gap-2">
                        <Input placeholder="Find, e.g. @old.com" value={find} onChange={(e) => setFind(e.target.value)} />
                        <span className="text-muted-foreground">→</span>
                        <Input placeholder="Replace with, e.g. @new.com" value={withText} onChange={(e) => setWithText(e.target.value)} />
                      </div>
                    </>
                  ) : (
                    <>
                      <p className="text-xs text-muted-foreground">Sets one exact address. Emails are normally unique, so this is only for a single ticked user{userCount === 1 ? "" : ` (you have ${userCount.toLocaleString()} ticked)`}.</p>
                      <Input placeholder="name@example.com" value={value} onChange={(e) => setValue(e.target.value)} disabled={userCount !== 1} />
                      {value.trim() !== "" && emailProblem(value) && <p className="text-xs text-destructive">That is {emailProblem(value)}.</p>}
                    </>
                  )}
                  {(emailMode === "replace" ? find.trim() !== "" : value.trim() !== "") && (
                    <div className="rounded-md border border-border divide-y divide-border text-xs">
                      {emailPreview.map((p, i) => (
                        <div key={i} className="px-3 py-1.5 flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate font-mono">{p.from}</span>
                          <span className="text-muted-foreground">→</span>
                          <span className={`min-w-0 flex-1 truncate font-mono ${p.problem ? "text-destructive" : p.to ? "" : "text-muted-foreground"}`}>{p.to ? p.to : "unchanged"}{p.problem ? ` (${p.problem})` : ""}</span>
                        </div>
                      ))}
                      {emails.length > emailPreview.length && <div className="px-3 py-1.5 text-muted-foreground">…and {(emails.length - emailPreview.length).toLocaleString()} more ticked</div>}
                    </div>
                  )}
                </div>
              )}

              {kind === "landing" && (
                <div className="flex flex-col gap-2">
                  <p className="text-xs text-muted-foreground">{landing.loading ? "Looking up the landing page names in Aprimo…" : landing.builtin ? "Aprimo's own landing pages (the names on a user's record); the tenant's list couldn't be read. Choose one, or type an id." : landing.labels.size ? <>Names from Aprimo&apos;s <span className="font-mono">{landing.type}</span> list. Choose one, or type an id.</> : "Aprimo's landing page names weren't found, so these are the ids already set on users. Choose one, or type an id."}</p>
                  {!landing.loading && (!landing.labels.size || landing.builtin) && landing.types.length > 0 && (
                    <div className="flex flex-col gap-1">
                      <label className="text-xs text-muted-foreground">{landing.builtin ? "Or read the names from one of Aprimo's lists" : "Which Aprimo list holds the landing pages?"} ({landing.types.length} lists)</label>
                      <select className="h-8 rounded-md border border-border bg-background px-2 text-sm" value={landing.type ?? ""} onChange={(e) => e.target.value && onPickType(e.target.value)}>
                        <option value="">Choose a list…</option>
                        {landing.types.map((t) => <option key={t} value={t}>{t}</option>)}
                      </select>
                      {landing.error && <p className="text-[11px] text-destructive">{landing.error}</p>}
                    </div>
                  )}
                  {landingItems.length > 0 && (
                    <div className="max-h-48 overflow-y-auto divide-y divide-border rounded-md border border-border">
                      {landingItems.map((p) => (
                        <label key={p.id} className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-muted/60">
                          <input type="radio" name="landing" checked={pageId === p.id} onChange={() => setPage(String(p.id))} />
                          <span className="flex-1 truncate">{p.label || `Landing page ${p.id}`} <span className="text-[11px] text-muted-foreground font-mono">{p.id}</span></span>
                          <span className="text-[11px] text-muted-foreground">{p.users.toLocaleString()} user{p.users === 1 ? "" : "s"}</span>
                        </label>
                      ))}
                    </div>
                  )}
                  <Input placeholder="Landing page id" value={page} onChange={(e) => setPage(e.target.value)} inputMode="numeric" />
                </div>
              )}

              {kind === "groups" && <Pick items={groupItems} picked={picked} toggle={toggle} placeholder={`Search ${groupItems.length.toLocaleString()} groups…`} />}

              {kind === "rights" && (
                <>
                  {fnItems.length
                    ? <Pick items={fnItems} picked={picked} toggle={toggle} placeholder={`Search ${fnItems.length.toLocaleString()} rights…`} />
                    : <p className="text-xs text-destructive">Couldn&apos;t list the rights from Aprimo (reading them needs the Security Administration right).</p>}
                  <div className="flex flex-col gap-1">
                    <label className="text-xs text-muted-foreground">{mode === "add" ? "Domain id (required)" : "Domain id (leave empty to revoke in every domain)"}</label>
                    <Input list="user-admin-domains" placeholder="Domain id" value={domain} onChange={(e) => setDomain(e.target.value)} inputMode="numeric" />
                    <datalist id="user-admin-domains">{domainItems.map(([id, n]) => <option key={id} value={id}>{`${n} user${n === 1 ? "" : "s"} have rights in it`}</option>)}</datalist>
                    <p className="text-[11px] text-muted-foreground">Aprimo doesn&apos;t list domains; the ids already in use on users are offered.{domainItems.length === 0 ? " None were readable in the user list: look the id up in Aprimo (a user who has the right) and type it." : ""}</p>
                  </div>
                </>
              )}
            </div>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={close}>Cancel</Button>
          <Button onClick={submit} disabled={!ready} className="disabled:opacity-100 disabled:bg-primary/40 disabled:!text-white">Continue</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
