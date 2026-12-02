import { useEffect, useMemo, useRef, useState } from "react"
import { Loader2, Square, ListChecks } from "lucide-react"
import { toast } from "sonner"
import { useAprimo } from "@/aprimo"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import type { Api } from "@/lib/metadata-export"
import { type CollectionInfo, listCollections, collectionRecordIds, downloadText } from "@/lib/rendition-cleanup"
import { searchRecordIds, lookupCollection } from "@/lib/file-finder"
import { idsFromText } from "@/lib/record-ids"
import { takeFile, type Handoff } from "@/lib/tool-handoff"
import { StepMarker, stepCardClass, type StepState } from "@/rendition-cleanup"
import { useClassificationSource, ClassificationSourcePicker } from "@/components/classification-source"
import { CollectionPicker } from "@/components/collection-picker"
import { countNew } from "@/components/refresh-button"
import { RecordsActions } from "@/records-actions"

// Bulk Record Actions: do something to a list of records, whatever produced the list.
//  1. Records: a CSV of record ids (read a piece at a time, any size, resumable), pasted ids, a collection, a search
//     or a classification.
//  2. The actions (records-actions.tsx, shared with Additional Files): add to static collections in parts of 5,000,
//     tag with a field value or classification, run a maintenance job (preset crops, renditions, public links), or
//     export the ids. Tags and maintenance jobs go to Aprimo as bulk maintenance jobs.
// Additional Files hands its large-find file over here (lib/tool-handoff.ts). Runs saved by the "Use a file of record
// IDs" card that used to be in Additional Files are moved here the first time this page opens.

type Mode = "file" | "paste" | "collection" | "search" | "classification"
/** The most ids gathered from a paste, collection or search; a bigger list belongs in a file. */
const MAX_IDS = 500_000
const nid = (id: string) => id.replace(/[-{}]/g, "").toLowerCase()

export function BulkRecordActionsPage() {
  const { client, isConnected, connection } = useAprimo()
  const environment = connection?.environment ?? ""
  const api: Api = useMemo(() => ({ environment, token: () => window.aprimoAuth.getAccessToken(), rate: 0 }), [environment])
  const env = connection?.environment ?? "aprimo"

  const [mode, setMode] = useState<Mode>("file")
  const [collections, setCollections] = useState<CollectionInfo[] | null>(null)
  const [colError, setColError] = useState<string | null>(null)
  const [collection, setCollection] = useState<{ id: string; name: string; type: string } | null>(null)
  const [expression, setExpression] = useState("")
  const [pasted, setPasted] = useState("")
  const classes = useClassificationSource(client, mode === "classification")
  const [list, setList] = useState<{ ids: string[]; label: string; note?: string } | null>(null)
  const [finding, setFinding] = useState<{ done: number; total: number | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const stopRef = useRef(false)
  const [handoff, setHandoff] = useState<Handoff | null>(null)

  useEffect(() => {
    if (!isConnected || !client) return
    let cancelled = false
    listCollections(client).then((c) => !cancelled && setCollections(c), (e) => !cancelled && setColError(e instanceof Error ? e.message : String(e)))
    return () => { cancelled = true }
  }, [isConnected, client])

  // A file handed over by Additional Files (its large find): use it straight away.
  useEffect(() => {
    if (!environment) return
    takeFile(environment).then((h) => {
      if (!h) return
      setMode("file")
      setHandoff(h)
      toast.info(h.file ? `${h.file.name} from Additional Files is ready below.` : `Choose ${h.where} below to use the records Additional Files found.`)
    })
  }, [environment])

  async function reloadCollections(): Promise<number> {
    if (!client) return 0
    const c = await listCollections(client)
    const n = countNew(collections, c)
    setCollections(c)
    return n
  }

  function switchMode(m: Mode) {
    if (m === mode) return
    setMode(m)
    setList(null)
    setError(null)
  }

  async function findCollection(id: string) {
    if (!client) throw new Error("Not signed in")
    return lookupCollection(client, id)
  }

  const expressionFor = () => (mode === "classification" ? classes.expression : expression.trim())
  const ready = mode === "paste" ? !!pasted.trim() : mode === "collection" ? !!collection : mode === "search" ? !!expression.trim() : mode === "classification" ? classes.ready && !!classes.expression.trim() : false

  /** Gathers the ids for a paste, collection, search or classification. */
  async function gather() {
    if (!client) return
    setError(null)
    setList(null)
    stopRef.current = false
    try {
      if (mode === "paste") {
        const got = idsFromText(pasted)
        if (!got.ids.length) { setError("No record ids in the pasted text."); return }
        setList({ ids: got.ids.map(nid), label: `${got.ids.length.toLocaleString()} pasted record ids`, note: got.duplicates ? `${got.duplicates} duplicates skipped` : undefined })
        return
      }
      setFinding({ done: 0, total: null })
      if (mode === "collection" && collection) {
        const { ids, capped } = await collectionRecordIds(client, collection.id, MAX_IDS)
        if (!ids.length) { setError("This collection has no records, or none you can see."); return }
        setList({ ids: ids.map(nid), label: `collection ${collection.name}`, note: capped ? `stopped at ${MAX_IDS.toLocaleString()}; use a file for more` : undefined })
        return
      }
      const expr = expressionFor()
      const { ids, total, capped } = await searchRecordIds(client, expr, MAX_IDS, (n, t) => setFinding({ done: n, total: t }), () => stopRef.current)
      if (!ids.length) { setError("The search found no records."); return }
      const label = mode === "classification" ? `classification: ${classes.label}` : `search: ${expr}`
      setList({ ids: ids.map(nid), label, note: stopRef.current ? `stopped after ${ids.length.toLocaleString()} of ${(total ?? ids.length).toLocaleString()}` : capped ? `stopped at ${MAX_IDS.toLocaleString()} of ${(total ?? 0).toLocaleString()}; use a file for more` : undefined })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setFinding(null)
    }
  }

  function exportIds() {
    if (!list) return
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")
    const rows = list.ids.map((id) => `${id},https://${env}.dam.aprimo.com/dam/contentitems/${id}`)
    downloadText(`# Bulk Record Actions · ${env} · ${list.label} · ${new Date().toISOString()}\r\nrecord_id,dam_link\r\n${rows.join("\r\n")}\r\n`, `record-ids-${env}-${stamp}.csv`)
  }

  const busy = !!finding
  const step1: StepState = mode === "file" || list ? "done" : "active"
  const tabs: Array<[Mode, string]> = [["file", "File of record IDs"], ["paste", "Paste IDs"], ["collection", "Collection"], ["search", "Search"], ["classification", "Classification"]]

  return (
    <div className="bg-background flex flex-col">
      <main className="flex-1 w-full px-6 py-6">
        <p className="text-muted-foreground mb-8 max-w-3xl">
          Choose records by a file of record IDs, a pasted list, a collection, a search or a classification, then add them to static collections (5,000 each, in parts), tag them so one DAM search finds them again, run a maintenance job on them (preset crops, renditions, public links), or export their IDs. Tags and maintenance jobs run as bulk jobs on Aprimo&apos;s side.
        </p>

        <Card className={`mb-6 ${stepCardClass(step1)}`}>
          <CardHeader><CardTitle className="text-lg flex items-center gap-2"><StepMarker n={1} state={step1} /> Records</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="inline-flex self-start flex-wrap rounded-md border border-border p-0.5 text-xs" role="tablist">
              {tabs.map(([k, l]) => (
                <button key={k} role="tab" aria-selected={mode === k} onClick={() => switchMode(k)} disabled={busy} className={`rounded px-3 py-1 transition-colors ${mode === k ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>{l}</button>
              ))}
            </div>

            {mode === "file" && <p className="text-sm text-muted-foreground max-w-3xl">Choose the file in step 2: a CSV with a Record ID column (the file a large find in Additional Files writes, a Metadata Export, or any list). It&apos;s read a piece at a time, so its size doesn&apos;t matter, and a stopped run resumes where it left off.</p>}
            {mode === "paste" && (
              <textarea value={pasted} onChange={(e) => { setPasted(e.target.value); setList(null) }} disabled={busy} rows={5} placeholder="Paste record ids, one per line (or anywhere in the text)" className="w-full max-w-3xl rounded-md border border-border bg-background px-3 py-2 text-xs font-mono resize-y focus:outline-none focus:ring-2 focus:ring-ring" />
            )}
            {mode === "collection" && (
              <div className="max-w-3xl flex flex-col gap-2">
                {colError && <p className="text-xs text-destructive">{colError}</p>}
                {collection ? (
                  <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
                    <div className="min-w-0 flex-1"><div className="text-sm font-medium truncate">{collection.name}</div><div className="text-xs text-muted-foreground">{collection.type}</div></div>
                    <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => { setCollection(null); setList(null) }} disabled={busy}>Change</Button>
                  </div>
                ) : (
                  <CollectionPicker collections={collections} disabled={busy} onRefresh={reloadCollections} lookup={findCollection} onPick={(c) => { setCollection({ id: c.id, name: c.name, type: c.type }); setList(null) }} />
                )}
              </div>
            )}
            {mode === "search" && (
              <>
                <textarea value={expression} onChange={(e) => { setExpression(e.target.value); setList(null) }} disabled={busy} rows={3} placeholder={`e.g. ContentType = 'Image'\nor FieldName('Brand') = 'Acme' AND Status = 'Released'`} className="w-full max-w-3xl rounded-md border border-border bg-background px-3 py-2 text-xs font-mono resize-y focus:outline-none focus:ring-2 focus:ring-ring" />
                <p className="text-[11px] text-muted-foreground">An Aprimo search expression, as in the DAM&apos;s advanced search.</p>
              </>
            )}
            {mode === "classification" && <div className="max-w-3xl"><ClassificationSourcePicker source={classes} onChange={() => setList(null)} disabled={busy} /></div>}

            {mode !== "file" && (
              <div className="flex flex-wrap items-center gap-3">
                <Button onClick={gather} disabled={!ready || busy || !client}>
                  {finding ? <><Loader2 className="w-4 h-4 animate-spin" /> Finding records…</> : <><ListChecks className="w-4 h-4" /> {mode === "paste" ? "Use these IDs" : "Find the records"}</>}
                </Button>
                {finding && <Button variant="outline" onClick={() => { stopRef.current = true }}><Square className="w-4 h-4" /> Stop</Button>}
                {finding && <span className="text-xs text-muted-foreground tabular-nums">{finding.done.toLocaleString()}{finding.total ? ` / ${finding.total.toLocaleString()}` : ""} records</span>}
                {list && !finding && <span className="text-sm"><strong>{list.ids.length.toLocaleString()}</strong> record{list.ids.length === 1 ? "" : "s"} · {list.label}{list.note && <span className="text-muted-foreground"> · {list.note}</span>}</span>}
              </div>
            )}
            {finding && finding.total ? <Progress value={(finding.done / finding.total) * 100} className="h-1 max-w-xl" /> : null}
            {error && <p className="text-xs text-destructive">{error}</p>}
          </CardContent>
        </Card>

        <RecordsActions
          n={2}
          title={mode === "file" ? "Use a file of record IDs" : list ? `Use these ${list.ids.length.toLocaleString()} records` : "Use these records"}
          intro={mode === "file"
            ? <>Reads the record ids in a CSV a piece at a time and adds them to static collections of up to 5,000, tags them or runs a maintenance job on them. Every run resumes where it stopped; choose the same file again to resume.</>
            : <>Add the records to static collections, tag them so one DAM search finds them again, run a maintenance job on them, or export their IDs. Runs are saved, so a stopped one resumes.</>}
          client={client}
          api={api}
          environment={env}
          collections={collections}
          onCollectionCreated={(c) => setCollections((prev) => (prev ? [...prev.filter((x) => x.id !== c.id), c].sort((a, b) => a.name.localeCompare(b.name)) : prev))}
          onRefreshCollections={reloadCollections}
          input={mode === "file" ? { kind: "file" } : { kind: "ids", ids: list?.ids ?? [], label: list?.label ?? "" }}
          locked={mode !== "file" && !list}
          lockedNote="Choose the records first"
          csv={mode !== "file" ? { count: list?.ids.length ?? 0, onExport: exportIds, note: "One row per record: its id and a link to it in the DAM. Handy to keep, or to use again later as a file of record IDs." } : undefined}
          suggestedTag={`Bulk action · ${new Date().toLocaleDateString("en-CA")}`}
          visible
          jobPrefix="record-actions"
          legacyPrefix="additional-files"
          initialFile={handoff?.file ?? null}
          fileHint={handoff && !handoff.file ? <>Additional Files saved the records it found to <span className="font-mono">{handoff.where}</span>: choose that file.</> : undefined}
        />
      </main>
    </div>
  )
}
