import { useMemo, useState } from "react"
import { Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { UserChange } from "@/lib/user-admin"

// The editors behind User Admin's "Landing page", "Groups" and "Rights" buttons: each builds one UserChange, which
// the page then confirms (with the users it will touch) and runs.
//  - Landing page: Aprimo doesn't list landing pages, so the ids in use (and how many users have each) are offered,
//    or type an id.
//  - Groups: add to / remove from the tenant's groups (several at once).
//  - Rights: grant or revoke functions (names from GET /api/domain-rights). A grant needs a domain id: Aprimo doesn't
//    list domains either, so the ids in use on loaded users are offered, or type one. A revoke with no domain
//    removes the function in every domain.

export type EditorKind = "landing" | "groups" | "rights"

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

export function UserEditor({ kind, data, userCount, onClose, onSubmit }: { kind: EditorKind | null; data: EditorData; userCount: number; onClose: () => void; onSubmit: (c: UserChange) => void }) {
  const [mode, setMode] = useState<"add" | "remove">("add")
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [page, setPage] = useState("")
  const [domain, setDomain] = useState("")
  const toggle = (id: number) => setPicked((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })

  const groupItems = useMemo(() => Array.from(data.groups.entries()).sort((a, b) => a[1].localeCompare(b[1])), [data.groups])
  const fnItems = useMemo(() => Array.from(data.functions.entries()).sort((a, b) => a[1].localeCompare(b[1])), [data.functions])
  const landingItems = useMemo(() => Array.from(data.landing.entries()).sort((a, b) => b[1] - a[1]), [data.landing])
  const domainItems = useMemo(() => Array.from(data.domains.entries()).sort((a, b) => b[1] - a[1]), [data.domains])
  const domainId = num(domain)

  function reset() { setMode("add"); setPicked(new Set()); setPage(""); setDomain("") }
  function close() { reset(); onClose() }

  const pageId = num(page)
  const ready = kind === "landing" ? pageId != null : kind === "groups" ? picked.size > 0 : kind === "rights" ? picked.size > 0 && (mode === "remove" || domainId != null) : false

  function submit() {
    const ids = Array.from(picked)
    const change: UserChange | null =
      kind === "landing" && pageId != null ? { kind: "landingPage", page: pageId }
        : kind === "groups" ? { kind: "groups", add: mode === "add" ? ids : [], remove: mode === "remove" ? ids : [] }
          : kind === "rights" ? { kind: "rights", add: mode === "add" ? ids.map((functionId) => ({ functionId, domainId: domainId! })) : [], remove: mode === "remove" ? ids.map((functionId) => ({ functionId, domainId })) : [] }
            : null
    if (change) { reset(); onSubmit(change) }
  }

  return (
    <Dialog open={!!kind} onOpenChange={(o) => !o && close()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{kind === "landing" ? "Set the landing page" : kind === "groups" ? "Change groups" : "Change rights"} for {userCount.toLocaleString()} user{userCount === 1 ? "" : "s"}</DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-3 text-sm">
              {(kind === "groups" || kind === "rights") && (
                <div className="inline-flex rounded-md border border-border p-0.5 text-xs" role="tablist">
                  {([["add", kind === "groups" ? "Add to groups" : "Grant rights"], ["remove", kind === "groups" ? "Remove from groups" : "Revoke rights"]] as const).map(([k, l]) => (
                    <button key={k} role="tab" aria-selected={mode === k} onClick={() => setMode(k)} className={`rounded px-3 py-1 transition-colors ${mode === k ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>{l}</button>
                  ))}
                </div>
              )}

              {kind === "landing" && (
                <div className="flex flex-col gap-2">
                  <p className="text-xs text-muted-foreground">Aprimo doesn&apos;t list landing pages, so these are the ids already set on users in this environment. Choose one, or type an id.</p>
                  {landingItems.length > 0 && (
                    <div className="max-h-40 overflow-y-auto divide-y divide-border rounded-md border border-border">
                      {landingItems.map(([id, n]) => (
                        <label key={id} className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-muted/60">
                          <input type="radio" name="landing" checked={pageId === id} onChange={() => setPage(String(id))} />
                          <span className="flex-1">Landing page {id}</span>
                          <span className="text-[11px] text-muted-foreground">{n.toLocaleString()} user{n === 1 ? "" : "s"}</span>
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
          <Button onClick={submit} disabled={!ready}>Continue</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
