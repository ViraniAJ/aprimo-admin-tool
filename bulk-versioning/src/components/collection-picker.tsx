import { useMemo, useState } from "react"
import { Loader2, Search, ChevronDown, ChevronUp } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import type { CollectionInfo } from "@/lib/rendition-cleanup"
import { RefreshButton } from "@/components/refresh-button"

// Picks a collection from the tenant's list: one search box that matches the name, the description or the id (with
// or without hyphens), the first FIRST_ROWS shown with Show all / Show fewer. A full id that isn't in the list (not
// listed, or the list hasn't loaded) can still be used: `lookup` reads it and says why it can't be used, if it can't.

const FIRST_ROWS = 10
const MAX_ROWS = 200
const hex = (s: string) => s.replace(/[-{}\s]/g, "").toLowerCase()
const FULL_ID = /^[0-9a-f]{32}$/

export function CollectionPicker({ collections, staticOnly, disabled, onPick, lookup, error, onRefresh }: {
  collections: CollectionInfo[] | null
  /** Only static collections (a target for adding records). */
  staticOnly?: boolean
  disabled?: boolean
  onPick: (c: { id: string; name: string; type: string }) => void
  /** Reads a collection by id when a full id is typed that isn't in the list; throws a message when it can't be used. */
  lookup?: (id: string) => Promise<{ id: string; name: string; type: string }>
  /** Shown under the list (e.g. from the parent's own checks). */
  error?: string | null
  /** Reads the tenant's collections again; returns how many are new. */
  onRefresh?: () => Promise<number>
}) {
  const [query, setQuery] = useState("")
  const [expanded, setExpanded] = useState(false)
  const [looking, setLooking] = useState(false)
  const [lookupError, setLookupError] = useState<string | null>(null)

  const pool = useMemo(() => (collections ?? []).filter((c) => !staticOnly || c.type === "Static"), [collections, staticOnly])
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return pool
    const qid = hex(q)
    const idLike = qid.length >= 4 && /^[0-9a-f]+$/.test(qid)
    return pool.filter((c) => c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q) || (idLike && hex(c.id).includes(qid)))
  }, [pool, query])
  const shown = matches.slice(0, expanded ? MAX_ROWS : FIRST_ROWS)
  const typedId = FULL_ID.test(hex(query.trim())) ? hex(query.trim()) : null
  const offerLookup = !!(lookup && typedId && !matches.some((c) => hex(c.id) === typedId))

  async function useTyped() {
    if (!lookup || !typedId) return
    setLookupError(null)
    setLooking(true)
    try {
      onPick(await lookup(typedId))
    } catch (e) {
      setLookupError(e instanceof Error ? e.message : String(e))
    } finally {
      setLooking(false)
    }
  }

  const kind = staticOnly ? "static collections" : "collections"
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1">
        <div className="relative flex-1">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            className="pl-8"
            placeholder={collections ? `Search ${pool.length.toLocaleString()} ${kind} by name or id…` : "Loading collections…"}
            value={query}
            onChange={(e) => { setQuery(e.target.value); setLookupError(null) }}
            disabled={disabled}
          />
        </div>
        {onRefresh && <RefreshButton onRefresh={onRefresh} what={{ one: "collection", many: "collections" }} disabled={disabled || !collections} />}
      </div>
      <div className={`${expanded ? "max-h-96" : ""} overflow-y-auto divide-y divide-border rounded-md border border-border`}>
        {!collections && !offerLookup && <div className="text-xs text-muted-foreground px-3 py-4 flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading collections…</div>}
        {offerLookup && (
          <button onClick={useTyped} disabled={disabled || looking} className="w-full text-left px-3 py-2 hover:bg-muted/60 flex items-center gap-2 text-sm">
            {looking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5 text-muted-foreground" />}
            <span className="min-w-0 flex-1">Use collection <span className="font-mono text-xs">{typedId}</span><span className="block text-[11px] text-muted-foreground">Not in the list here; checks that it exists{staticOnly ? " and is static" : ""}</span></span>
          </button>
        )}
        {collections && !offerLookup && matches.length === 0 && <div className="text-xs text-muted-foreground px-3 py-4">No collection matches.</div>}
        {shown.map((c) => (
          <button key={c.id} onClick={() => onPick(c)} disabled={disabled} className="w-full text-left px-3 py-2 hover:bg-muted/60 flex items-center gap-2">
            <span className="min-w-0 flex-1">
              <span className="block text-sm truncate">{c.name}</span>
              {c.description && <span className="block text-[11px] text-muted-foreground truncate">{c.description}</span>}
            </span>
            <Badge variant="outline" className="text-[10px] shrink-0">{c.type}</Badge>
          </button>
        ))}
      </div>
      {matches.length > FIRST_ROWS && (
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <button type="button" onClick={() => setExpanded((v) => !v)} className="inline-flex items-center gap-1 font-medium text-foreground hover:underline underline-offset-2">
            {expanded ? <><ChevronUp className="w-3.5 h-3.5" /> Show fewer</> : <><ChevronDown className="w-3.5 h-3.5" /> Show all {matches.length.toLocaleString()}</>}
          </button>
          {expanded && matches.length > MAX_ROWS && <span>Showing the first {MAX_ROWS}; type to narrow.</span>}
          {!expanded && <span>Showing {FIRST_ROWS} of {matches.length.toLocaleString()}</span>}
        </div>
      )}
      {(lookupError || error) && <p className="text-xs text-destructive">{lookupError ?? error}</p>}
      {staticOnly && <p className="text-[11px] text-muted-foreground">Only static collections can take records. A dynamic collection is defined by a search, and Aprimo search can&apos;t test for additional files.</p>}
    </div>
  )
}
