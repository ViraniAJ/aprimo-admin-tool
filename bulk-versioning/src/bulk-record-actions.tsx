import { useEffect, useMemo, useRef, useState } from "react"
import { Loader2, Square, ListChecks, ExternalLink, FileSpreadsheet, FolderOpen } from "lucide-react"
import { toast } from "sonner"
import { useAprimo } from "@/aprimo"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import { DropZone } from "@/components/ui/drop-zone"
import type { Api } from "@/lib/metadata-export"
import { type CollectionInfo, listCollections, collectionRecordIds, downloadText } from "@/lib/rendition-cleanup"
import { searchRecordIds, lookupCollection } from "@/lib/file-finder"
import { idsFromText, idsFromFile } from "@/lib/record-ids"
import { countIdsInFile } from "@/lib/id-file-reader"
import { jobStore } from "@/lib/job-store"
import { takeFile, type Handoff } from "@/lib/tool-handoff"
import { StepMarker, stepCardClass, type StepState } from "@/rendition-cleanup"
import { useClassificationSource, ClassificationSourcePicker } from "@/components/classification-source"
import { CollectionPicker } from "@/components/collection-picker"
import { countNew } from "@/components/refresh-button"
import { RecordsActions } from "@/records-actions"
import { lookupRecords, LOOKUP_MAX } from "@/lib/record-lookup"

// Bulk Record Actions: do something to a list of records, whatever produced the list.
//  1. Records, chosen as in Additional Files: all records, a search, a classification, a collection, or a file or
//     list (drop a CSV / Excel file, or paste ids). Lists up to LOOKUP_MAX ids are checked against Aprimo first
//     (found records shown, missing ones left out). A CSV bigger than that is read a piece at a time instead (any
//     size; a stopped run resumes when the same file is chosen again here).
//  2. The actions (records-actions.tsx, shared with Additional Files): add to static collections in parts of 5,000,
//     tag with a field value or classification, run a maintenance job (preset crops, renditions, public links), or
//     export the ids. Tags and maintenance jobs go to Aprimo as maintenance jobs of up to 500 records.
// Additional Files hands its large-find file over here (lib/tool-handoff.ts). Runs saved by the "Use a file of record
// IDs" card that used to be in Additional Files are moved here the first time this page opens.

type Mode = "all" | "search" | "classification" | "collection" | "file"
/** The most ids gathered from all records, a collection or a search; a bigger list belongs in a file. */
const MAX_IDS = 500_000
/** Files up to this size are read whole (CSV or Excel); bigger CSVs are read a piece at a time. */
const READ_WHOLE_BYTES = 5 * 1024 * 1024
const nid = (id: string) => id.replace(/[-{}]/g, "").toLowerCase()
const isExcel = (f: File) => /\.(xlsx|xlsm)$/i.test(f.name)
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : n < 1 << 30 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${(n / (1 << 30)).toFixed(2)} GB`)
const FILE_KEYS = ["add", "tag", "maint"]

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
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const classes = useClassificationSource(client, mode === "classification")
  const [list, setList] = useState<{ ids: string[]; label: string; note?: string } | null>(null)
  /** A CSV too big to read whole: step 2 reads it a piece at a time. */
  const [bigFile, setBigFile] = useState<{ file: File; ids: number; invalid: number } | null>(null)
  /** A list checked against Aprimo: a few found records to show, and the ids not found. */
  const [checked, setChecked] = useState<{ sample: Array<{ id: string; title: string; fileName: string }>; missing: string[]; skipped?: boolean } | null>(null)
  const [finding, setFinding] = useState<{ phase: string; done: number; total: number | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const stopRef = useRef(false)
  const [handoff, setHandoff] = useState<Handoff | null>(null)
  /** A run from a big file, saved earlier (here, or by the card that used to be in Additional Files). */
  const [savedFileRun, setSavedFileRun] = useState<{ fileName: string; fileSize: number; finished: boolean } | null>(null)

  useEffect(() => {
    if (!isConnected || !client) return
    let cancelled = false
    listCollections(client).then((c) => !cancelled && setCollections(c), (e) => !cancelled && setColError(e instanceof Error ? e.message : String(e)))
    return () => { cancelled = true }
  }, [isConnected, client])

  useEffect(() => {
    if (!environment) return
    let cancelled = false
    ;(async () => {
      for (const prefix of ["record-actions", "additional-files"]) for (const k of FILE_KEYS) {
        const j = await jobStore.get<Record<string, any>>(`${prefix}.${k}:${environment}`).catch(() => undefined)
        const input = j?.input ?? (j?.fileName ? { kind: "file", fileName: j.fileName, fileSize: j.fileSize } : null)
        if (input?.kind === "file") { if (!cancelled) setSavedFileRun({ fileName: input.fileName, fileSize: input.fileSize, finished: !!j?.finishedAt }); return }
      }
    })()
    return () => { cancelled = true }
  }, [environment])

  // A file handed over by Additional Files (its large find): use it straight away.
  useEffect(() => {
    if (!environment || !client) return
    takeFile(environment).then((h) => {
      if (!h) return
      setMode("file")
      setHandoff(h)
      if (h.file) loadFile(h.file)
      else toast.info(`Choose ${h.where} below to use the records Additional Files found.`)
    })
  }, [environment, client]) // eslint-disable-line react-hooks/exhaustive-deps

  async function reloadCollections(): Promise<number> {
    if (!client) return 0
    const c = await listCollections(client)
    const n = countNew(collections, c)
    setCollections(c)
    return n
  }

  function reset() {
    setList(null)
    setBigFile(null)
    setChecked(null)
    setError(null)
  }

  function switchMode(m: Mode) {
    if (m === mode) return
    setMode(m)
    reset()
  }

  async function findCollection(id: string) {
    if (!client) throw new Error("Not signed in")
    return lookupCollection(client, id)
  }

  /** A list of ids from a file or a paste: checked against Aprimo when it's small enough, then used. */
  async function useIds(raw: string[], label: string, notes: string[]) {
    const ids = Array.from(new Set(raw.map(nid)))
    if (ids.length > LOOKUP_MAX) {
      setChecked({ sample: [], missing: [], skipped: true })
      setList({ ids, label, note: notes.filter(Boolean).join(" · ") || undefined })
      return
    }
    // Look them up, so a typo or a record from another environment shows before anything runs.
    stopRef.current = false
    setFinding({ phase: "Checking the IDs", done: 0, total: ids.length })
    try {
      const { found, stopped } = await lookupRecords(api, ids, (n) => setFinding({ phase: "Checking the IDs", done: n, total: ids.length }), () => stopRef.current)
      if (stopped) { setError("Stopped before every id was checked."); return }
      const ok = ids.filter((id) => found.has(id))
      const missing = ids.filter((id) => !found.has(id))
      setChecked({ sample: ok.slice(0, 10).map((id) => ({ id, ...found.get(id)! })), missing })
      if (!ok.length) { setError(`None of the ${ids.length.toLocaleString()} ids is a record you can see in ${env}.`); return }
      setList({ ids: ok, label: `${label}, checked in ${env}`, note: [missing.length ? `${missing.length.toLocaleString()} not found, left out` : "", ...notes].filter(Boolean).join(" · ") || undefined })
    } finally {
      setFinding(null)
    }
  }

  async function loadFile(file: File | undefined) {
    if (!file) return
    reset()
    try {
      if (isExcel(file) || file.size <= READ_WHOLE_BYTES) {
        setFinding({ phase: "Reading the file", done: 0, total: null })
        const got = await idsFromFile(file)
        setFinding(null)
        if (!got.ids.length) { setError(got.invalidCount ? `No record ids in ${file.name}: ${got.source} holds ${got.invalidCount} values that are not record ids.` : `No record ids found in ${file.name}. Put them in a column headed "Record ID" (or "Id").`); return }
        // A CSV with more ids than can be checked goes to step 2 to be read a piece at a time (resumable).
        if (got.ids.length > LOOKUP_MAX && !isExcel(file)) { setBigFile({ file, ids: got.ids.length, invalid: got.invalidCount }); return }
        await useIds(got.ids, file.name, [`from ${got.source}`, got.duplicates ? `${got.duplicates} duplicates skipped` : "", got.invalidCount ? `${got.invalidCount} values skipped (not a record id)` : ""])
        return
      }
      setFinding({ phase: "Counting the record ids", done: 0, total: null })
      const n = await countIdsInFile(file)
      if (!n.ids) { setError(`No record ids found in ${file.name}.`); return }
      setBigFile({ file, ...n })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setFinding(null)
    }
  }

  async function usePasted() {
    reset()
    const got = idsFromText(pasted)
    if (!got.ids.length) { setError("No record ids in the pasted text."); return }
    await useIds(got.ids, "pasted", [got.duplicates ? `${got.duplicates} duplicates skipped` : ""])
  }

  const ready = mode === "all" ? true : mode === "collection" ? !!collection : mode === "search" ? !!expression.trim() : mode === "classification" ? classes.ready && !!classes.expression.trim() : false

  /** Gathers the ids for all records, a collection, a search or a classification. */
  async function gather() {
    if (!client) return
    reset()
    stopRef.current = false
    try {
      setFinding({ phase: "Finding records", done: 0, total: null })
      if (mode === "collection" && collection) {
        const { ids, capped } = await collectionRecordIds(client, collection.id, MAX_IDS)
        if (!ids.length) { setError("This collection has no records, or none you can see."); return }
        setList({ ids: ids.map(nid), label: `collection ${collection.name}`, note: capped ? `stopped at ${MAX_IDS.toLocaleString()}; use a file for more` : undefined })
        return
      }
      const expr = mode === "all" ? "" : mode === "classification" ? classes.expression : expression.trim()
      const { ids, total, capped } = await searchRecordIds(client, expr, MAX_IDS, (n, t) => setFinding({ phase: "Finding records", done: n, total: t }), () => stopRef.current)
      if (!ids.length) { setError("The search found no records."); return }
      const label = mode === "all" ? "all records" : mode === "classification" ? `classification: ${classes.label}` : `search: ${expr}`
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
  // Step 2 reads a big file a piece at a time; it also shows a saved run from one (Resume once the file is chosen).
  const fileRun = mode === "file" && !list && (!!bigFile || !!savedFileRun)
  const step1: StepState = list || bigFile ? "done" : "active"
  const tabs: Array<[Mode, string]> = [["all", "All records"], ["search", "Search"], ["classification", "Classification"], ["collection", "Collection"], ["file", "File or list"]]

  return (
    <div className="bg-background flex flex-col">
      <main className="flex-1 w-full px-6 py-6">
        <p className="text-muted-foreground mb-8 max-w-3xl">
          Choose records (all of them, a search, a classification, a collection, or a file or list of record IDs), then add them to static collections (5,000 each, in parts), tag them so one DAM search finds them again, or export their IDs. To create crops, tag them, then use Search in Asset Studio and the DAM&apos;s own Create crops with presets. Tags and maintenance jobs run as jobs on Aprimo&apos;s side.
        </p>

        <Card className={`mb-6 ${stepCardClass(step1)}`}>
          <CardHeader><CardTitle className="text-lg flex items-center gap-2"><StepMarker n={1} state={step1} /> Records</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="inline-flex self-start flex-wrap rounded-md border border-border p-0.5 text-xs" role="tablist">
              {tabs.map(([k, l]) => (
                <button key={k} role="tab" aria-selected={mode === k} onClick={() => switchMode(k)} disabled={busy} className={`rounded px-3 py-1 transition-colors ${mode === k ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>{l}</button>
              ))}
            </div>

            {mode === "all" && <p className="text-sm text-muted-foreground max-w-3xl">Every record you can see in <span className="font-mono">{env}</span>, up to {MAX_IDS.toLocaleString()}. Check twice before running anything on all of them.</p>}
            {mode === "search" && (
              <>
                <textarea value={expression} onChange={(e) => { setExpression(e.target.value); reset() }} disabled={busy} rows={3} placeholder={`e.g. ContentType = 'Image'\nor FieldName('Brand') = 'Acme' AND Status = 'Released'`} className="w-full max-w-3xl rounded-md border border-border bg-background px-3 py-2 text-xs font-mono resize-y focus:outline-none focus:ring-2 focus:ring-ring" />
                <p className="text-[11px] text-muted-foreground">An Aprimo search expression, as in the DAM&apos;s advanced search.</p>
              </>
            )}
            {mode === "classification" && <div className="max-w-3xl"><ClassificationSourcePicker source={classes} onChange={reset} disabled={busy} /></div>}
            {mode === "collection" && (
              <div className="max-w-3xl flex flex-col gap-2">
                {colError && <p className="text-xs text-destructive">{colError}</p>}
                {collection ? (
                  <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
                    <div className="min-w-0 flex-1"><div className="text-sm font-medium truncate">{collection.name}</div><div className="text-xs text-muted-foreground">{collection.type}</div></div>
                    <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => { setCollection(null); reset() }} disabled={busy}>Change</Button>
                  </div>
                ) : (
                  <CollectionPicker collections={collections} disabled={busy} onRefresh={reloadCollections} lookup={findCollection} onPick={(c) => { setCollection({ id: c.id, name: c.name, type: c.type }); reset() }} />
                )}
              </div>
            )}
            {mode === "file" && (
              <div className="flex flex-col gap-3 max-w-3xl">
                <input ref={fileInput} type="file" accept=".csv,.tsv,.txt,.xlsx,.xlsm" className="hidden" onChange={(e) => { loadFile(e.target.files?.[0]); e.target.value = "" }} />
                {bigFile ? (
                  <div className="flex items-start gap-2 rounded-md border border-border px-3 py-2">
                    <FileSpreadsheet className="w-4 h-4 mt-0.5 text-muted-foreground shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium truncate">{bigFile.file.name}</div>
                      <div className="text-xs text-muted-foreground">{fmtBytes(bigFile.file.size)} · {bigFile.ids.toLocaleString()} record ids{bigFile.invalid ? `, ${bigFile.invalid.toLocaleString()} other values skipped` : ""} · read a piece at a time in step 2 (too many to check here; any that don&apos;t exist show up as failures in the runs)</div>
                    </div>
                    <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={reset} disabled={busy}>Change</Button>
                  </div>
                ) : (
                  <>
                    <DropZone
                      isDragging={dragging}
                      onDragOver={() => setDragging(true)}
                      onDragLeave={() => setDragging(false)}
                      onDrop={(e) => { setDragging(false); loadFile(e.dataTransfer.files?.[0]) }}
                      onClick={() => !busy && fileInput.current?.click()}
                      className="py-6"
                    >
                      {busy && finding?.phase !== "Checking the IDs" ? <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /> : (
                        <>
                          <FolderOpen className="h-7 w-7 text-muted-foreground mb-2" />
                          <p className="text-sm font-medium">Drop a CSV or Excel file of record ids</p>
                          <p className="text-xs text-muted-foreground mt-1">or click to browse · a column headed &quot;Record ID&quot; or &quot;Id&quot;, or just a column of ids · any size</p>
                        </>
                      )}
                    </DropZone>
                    <div className="flex flex-col gap-1.5">
                      <textarea value={pasted} onChange={(e) => { setPasted(e.target.value); reset() }} disabled={busy} rows={3} placeholder="…or paste record ids, one per line" className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs font-mono resize-y focus:outline-none focus:ring-2 focus:ring-ring" />
                      <Button variant="outline" size="sm" className="self-start" onClick={usePasted} disabled={busy || !pasted.trim() || !client}><ListChecks className="w-4 h-4" /> Use pasted ids</Button>
                    </div>
                  </>
                )}
                {handoff && !handoff.file && !bigFile && !list && <p className="text-xs text-muted-foreground">Additional Files saved the records it found to <span className="font-mono">{handoff.where}</span>: choose that file here.</p>}
                {savedFileRun && !savedFileRun.finished && !bigFile && !list && <p className="text-xs text-amber-700 dark:text-amber-400">A run from <strong>{savedFileRun.fileName}</strong> ({fmtBytes(savedFileRun.fileSize)}) is paused (step 2). Choose that file here to resume it.</p>}
              </div>
            )}

            {mode !== "file" && (
              <div className="flex flex-wrap items-center gap-3">
                <Button onClick={gather} disabled={!ready || busy || !client}>
                  {finding ? <><Loader2 className="w-4 h-4 animate-spin" /> Finding records…</> : <><ListChecks className="w-4 h-4" /> Find the records</>}
                </Button>
                {finding && <Button variant="outline" onClick={() => { stopRef.current = true }}><Square className="w-4 h-4" /> Stop</Button>}
              </div>
            )}
            {finding && (
              <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
                {mode === "file" && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{finding.phase}{finding.total ? ` · ${finding.done.toLocaleString()} / ${finding.total.toLocaleString()}` : finding.done ? ` · ${finding.done.toLocaleString()}` : "…"}</span>
                {mode === "file" && finding.total ? <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => { stopRef.current = true }}><Square className="w-3.5 h-3.5" /> Stop</Button> : null}
              </div>
            )}
            {finding && finding.total ? <Progress value={(finding.done / finding.total) * 100} className="h-1 max-w-xl" /> : null}
            {list && !finding && <p className="text-sm"><strong>{list.ids.length.toLocaleString()}</strong> record{list.ids.length === 1 ? "" : "s"} · {list.label}{list.note && <span className="text-muted-foreground"> · {list.note}</span>}</p>}
            {checked && !finding && (
              <div className="flex flex-col gap-1.5 text-xs max-w-3xl">
                {checked.skipped && <p className="text-muted-foreground">More than {LOOKUP_MAX.toLocaleString()} ids, so they weren&apos;t checked here; any that don&apos;t exist show up as failures in the jobs.</p>}
                {checked.sample.length > 0 && (
                  <div className="rounded-md border border-border divide-y divide-border">
                    {checked.sample.map((r) => (
                      <a key={r.id} href={`https://${env}.dam.aprimo.com/dam/contentitems/${r.id}`} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 px-3 py-1.5 hover:bg-muted/60 group" title="Open the record in the DAM">
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs truncate group-hover:underline underline-offset-2">{r.title || r.fileName || <span className="text-muted-foreground">(no title)</span>}</span>
                          {/* The file name only when it says more than the title (titles are often the file name). */}
                          {r.title && r.fileName && !r.fileName.toLowerCase().startsWith(r.title.toLowerCase().replace(/[._\s]+$/, "")) && <span className="block text-[11px] text-muted-foreground truncate">{r.fileName}</span>}
                          {!r.fileName && <span className="block text-[11px] text-muted-foreground">no master file</span>}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground shrink-0">{r.id}</span>
                        <ExternalLink className="w-3 h-3 text-muted-foreground shrink-0" />
                      </a>
                    ))}
                    {list && list.ids.length > checked.sample.length && <div className="px-3 py-1.5 text-muted-foreground">…and {(list.ids.length - checked.sample.length).toLocaleString()} more found</div>}
                  </div>
                )}
                {checked.missing.length > 0 && (
                  <details className="text-amber-700 dark:text-amber-400">
                    <summary className="cursor-pointer">{checked.missing.length.toLocaleString()} not found in {env} (wrong id, deleted, or not visible to you): left out</summary>
                    <ul className="mt-1 font-mono text-[11px] max-h-40 overflow-y-auto">{checked.missing.slice(0, 500).map((id) => <li key={id}>{id}</li>)}</ul>
                  </details>
                )}
              </div>
            )}
            {error && <p className="text-xs text-destructive">{error}</p>}
          </CardContent>
        </Card>

        <RecordsActions
          n={2}
          title={fileRun ? (bigFile ? `Use these ${bigFile.ids.toLocaleString()} records` : "Use a file of record IDs") : list ? `Use these ${list.ids.length.toLocaleString()} records` : "Use these records"}
          intro={fileRun
            ? <>Reads the record ids from {bigFile ? <strong>{bigFile.file.name}</strong> : "the file chosen above"} a piece at a time and adds them to static collections of up to 5,000, tags them or runs a maintenance job on them. A stopped run resumes when the same file is chosen again above.</>
            : <>Add the records to static collections, tag them so one DAM search finds them again, run a maintenance job on them, or export their IDs. Runs are saved, so a stopped one resumes.</>}
          client={client}
          api={api}
          environment={env}
          collections={collections}
          onCollectionCreated={(c) => setCollections((prev) => (prev ? [...prev.filter((x) => x.id !== c.id), c].sort((a, b) => a.name.localeCompare(b.name)) : prev))}
          onRefreshCollections={reloadCollections}
          input={fileRun ? { kind: "file" } : { kind: "ids", ids: list?.ids ?? [], label: list?.label ?? "" }}
          locked={fileRun ? !bigFile : !list}
          lockedNote="Choose the records first"
          csv={!fileRun ? { count: list?.ids.length ?? 0, onExport: exportIds, note: "One row per record: its id and a link to it in the DAM. Handy to keep, or to use again later as a file of record IDs." } : undefined}
          suggestedTag={`Bulk action · ${new Date().toLocaleDateString("en-CA")}`}
          visible
          jobPrefix="record-actions"
          legacyPrefix="additional-files"
          initialFile={bigFile?.file ?? null}
          hideFilePicker
        />
      </main>
    </div>
  )
}
