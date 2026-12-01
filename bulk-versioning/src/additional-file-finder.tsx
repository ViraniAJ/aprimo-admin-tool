import { useEffect, useMemo, useRef, useState } from "react"
import { Loader2, Search, RefreshCw, Square, CheckCircle2, AlertCircle, ExternalLink, Download, FileSpreadsheet, FolderOpen, FolderPlus, ListPlus, ChevronDown, ChevronRight } from "lucide-react"
import { useAprimo } from "@/aprimo"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Progress } from "@/components/ui/progress"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { toast } from "sonner"
import { DropZone } from "@/components/ui/drop-zone"
import { type IdImport, idsFromFile, idsFromText } from "@/lib/record-ids"
import { type CollectionInfo, listCollections, collectionRecordIds, downloadText } from "@/lib/rendition-cleanup"
import { type FileRule, type Want, type CollectionRef, type SlimRecord, scanSlim, matchRecords, ruleIsEmpty, searchRecordIds, lookupCollection, createStaticCollection, addToCollection, matchesToCsv, collectionUrl } from "@/lib/file-finder"
import { FacetRow, StepMarker, stepCardClass, TYPE_LABEL, type StepState } from "@/rendition-cleanup"
import { useClassificationSource, ClassificationSourcePicker } from "@/components/classification-source"
import type { Api } from "@/lib/metadata-export"
import { type LargeSource, type StoredRule, countSource, collectionSource, readSample, SAMPLE } from "@/lib/large-find"
import { canPickFiles } from "@/lib/browser-files"
import { FindToFileCard, AddFromFileCard } from "@/large-find-cards"

// Additional File Finder: scan records from a collection, a search or a list of ids, find the ones that have (or
// are missing) an additional file of a given kind, such as a particular crop, then export them to CSV or add them
// to a static collection (an existing one, or a new one created here). Nothing is deleted or changed on the
// records themselves; the only write is adding records to the chosen collection, after a confirmation.

type SourceMode = "all" | "search" | "classification" | "collection" | "file"
type Target = "existing" | "new"

/**
 * The most records one scan reads, whatever the source. Each record is kept slim (ids, names, file types and
 * labels), so this many fits in a tab; the limit is a safety net, not an Aprimo limit.
 */
const MAX_RECORDS = 500_000
/** How often the results on screen catch up with the scan. */
const REFRESH_MS = 750
/**
 * Inside Aprimo's frame the chunked find can't pick a folder, so it opens in its own tab. What was chosen here goes
 * with it through localStorage (a file of record ids can't): the new tab applies it, then scans by itself.
 */
const HANDOFF_KEY = "additionalFiles.findHandoff"
interface Handoff { environment: string; mode: SourceMode; expression: string; classificationIds: string[]; collectionId: string | null; rule: StoredRule; chunks: boolean; at: number }

export function AdditionalFileFinderPage() {
  const { client, isConnected, connection } = useAprimo()
  const environment = connection?.environment ?? ""
  const api: Api = useMemo(() => ({ environment, token: () => window.aprimoAuth.getAccessToken(), rate: 0 }), [environment])

  const [collections, setCollections] = useState<CollectionInfo[] | null>(null)
  const [colError, setColError] = useState<string | null>(null)
  const [colQuery, setColQuery] = useState("")
  const [collection, setCollection] = useState<CollectionInfo | null>(null)

  const [mode, setMode] = useState<SourceMode>("all")
  const [expression, setExpression] = useState("")
  const [idList, setIdList] = useState<(IdImport & { name: string }) | null>(null)
  const [idError, setIdError] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [pasted, setPasted] = useState("")
  const fileInput = useRef<HTMLInputElement>(null)

  const [scanning, setScanning] = useState<{ phase: string; done: number; total: number } | null>(null)
  const [scans, setScans] = useState<SlimRecord[] | null>(null)
  const [scanNote, setScanNote] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const stopRef = useRef(false)
  /** "Run in chunks to a file" even below MAX_RECORDS. */
  const [chunks, setChunks] = useState(false)
  /** Set when the last scan chose large mode: the total, and the source a chunked run reads. */
  const [large, setLarge] = useState<{ total: number; source: LargeSource } | null>(null)
  const [findJobActive, setFindJobActive] = useState(false)
  const [handoffApplied, setHandoffApplied] = useState(false)
  const pendingCollection = useRef<string | null>(null)
  const autoScan = useRef(false)

  const [want, setWant] = useState<Want>("has")
  /** The matches table in step 3 can run to 500 rows: collapsed until asked for. */
  const [showMatches, setShowMatches] = useState(false)
  const [types, setTypes] = useState<Set<string>>(new Set(["Crop"]))
  const [labels, setLabels] = useState<Set<string>>(new Set())
  const [text, setText] = useState("")

  const [target, setTarget] = useState<Target>("existing")
  const [targetQuery, setTargetQuery] = useState("")
  const [targetCol, setTargetCol] = useState<CollectionRef | null>(null)
  const [pastedColId, setPastedColId] = useState("")
  const [lookingUp, setLookingUp] = useState(false)
  const [targetError, setTargetError] = useState<string | null>(null)
  const [newName, setNewName] = useState("")
  const [newDescription, setNewDescription] = useState("")
  const [confirm, setConfirm] = useState(false)
  const [adding, setAdding] = useState<{ done: number; total: number } | null>(null)
  const [result, setResult] = useState<{ collection: CollectionRef; added: number; failed: Array<{ ids: string[]; error: string }> } | null>(null)

  useEffect(() => {
    if (!isConnected || !client) return
    let cancelled = false
    listCollections(client)
      .then((c) => !cancelled && setCollections(c))
      .catch((e) => !cancelled && setColError(e instanceof Error ? e.message : String(e)))
    return () => { cancelled = true }
  }, [isConnected, client])

  const classes = useClassificationSource(client, mode === "classification")

  // A handoff from the copy of this tool inside Aprimo's page (see handOff): apply it once, then scan by itself.
  useEffect(() => {
    if (!environment) return
    let h: Handoff | null = null
    try { h = JSON.parse(localStorage.getItem(HANDOFF_KEY) ?? "null"); localStorage.removeItem(HANDOFF_KEY) } catch { h = null }
    if (!h || h.environment !== environment || Date.now() - h.at > 10 * 60_000) return
    setMode(h.mode)
    setExpression(h.expression ?? "")
    classes.setSelected(new Set(h.classificationIds ?? []))
    setWant(h.rule.want)
    setTypes(new Set(h.rule.types))
    setLabels(new Set(h.rule.labels))
    setText(h.rule.text ?? "")
    setChunks(!!h.chunks)
    pendingCollection.current = h.mode === "collection" ? h.collectionId : null
    // A file can't come along, so there is nothing to scan until the user loads it here.
    autoScan.current = h.mode !== "file"
    setHandoffApplied(true)
  }, [environment]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const id = pendingCollection.current
    if (!id || !collections) return
    pendingCollection.current = null
    const c = collections.find((x) => x.id.replace(/-/g, "").toLowerCase() === id.replace(/-/g, "").toLowerCase())
    if (c) setCollection(c)
    else { autoScan.current = false; toast.error("The collection chosen in the other tab isn't in the list here.") }
  }, [collections])

  const filteredCollections = useMemo(() => {
    const q = colQuery.trim().toLowerCase()
    const all = collections ?? []
    return (q ? all.filter((c) => c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q)) : all).slice(0, 50)
  }, [collections, colQuery])

  const staticTargets = useMemo(() => {
    const q = targetQuery.trim().toLowerCase()
    const all = (collections ?? []).filter((c) => c.type === "Static")
    return (q ? all.filter((c) => c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q)) : all).slice(0, 50)
  }, [collections, targetQuery])

  // ── Source ─────────────────────────────────────────────────────────────────
  async function loadIdFile(file: File | undefined) {
    if (!file) return
    setIdError(null)
    setReading(true)
    try {
      const got = await idsFromFile(file)
      if (!got.ids.length) setIdError(got.invalidCount ? `No record ids in ${file.name}: ${got.source} holds ${got.invalidCount} value${got.invalidCount === 1 ? "" : "s"} that are not record ids.` : `No record ids found in ${file.name}. Put them in a column headed "Record ID" (or "Id").`)
      else applyIds({ ...got, name: file.name })
    } catch (e) {
      setIdError(e instanceof Error ? e.message : String(e))
    } finally {
      setReading(false)
    }
  }

  function applyPasted() {
    const got = idsFromText(pasted)
    if (!got.ids.length) { setIdError("No record ids in the pasted text."); return }
    setIdError(null)
    applyIds({ ...got, name: "Pasted list" })
  }

  function applyIds(list: IdImport & { name: string }) {
    // More than MAX_RECORDS ids is fine now: the scan counts them and works in chunks to a file.
    setIdList(list)
    resetScan()
  }

  function resetScan() {
    setScans(null)
    setScanNote(null)
    setResult(null)
    setLarge(null)
  }

  function switchMode(m: SourceMode) {
    if (m === mode) return
    setMode(m)
    setIdError(null)
    resetScan()
  }

  // Never let an empty search stand for "every record": a classification counts as chosen only once the tree has
  // loaded and the ticks make an expression, and an empty search expression is refused.
  const sourceReady = mode === "all" ? true : mode === "classification" ? classes.ready && !!classes.nodes && !!classes.expression.trim() : mode === "collection" ? !!collection : mode === "search" ? !!expression.trim() : !!idList
  const sourceLabel = mode === "all" ? "all records" : mode === "classification" ? `classification: ${classes.label}` : mode === "collection" ? `collection: ${collection?.name ?? ""}` : mode === "search" ? `search: ${expression.trim()}` : `record ids: ${idList?.name ?? ""}`

  // ── Scan ───────────────────────────────────────────────────────────────────
  /**
   * Reads records into `into` batch by batch, showing what has arrived every REFRESH_MS, until done or stopped.
   * Returns whether Stop was pressed.
   */
  async function readInto(into: SlimRecord[], ids: string[], phase: string): Promise<boolean> {
    if (!client) return false
    let last = 0
    const { stopped } = await scanSlim(client, ids, {
      shouldStop: () => stopRef.current,
      onBatch: (recs, done, total) => {
        into.push(...recs)
        const now = Date.now()
        if (now - last >= REFRESH_MS) { last = now; setScans(into.slice()); setScanning({ phase, done, total }) }
      },
    })
    setScans(into.slice())
    return stopped
  }

  /** The records chosen in step 1 as a chunked-read source. */
  async function largeSource(): Promise<LargeSource> {
    if (mode === "all") return { kind: "search", expression: "" }
    if (mode === "search") {
      if (!expression.trim()) throw new Error("Enter a search expression.")
      return { kind: "search", expression: expression.trim() }
    }
    if (mode === "classification") {
      if (!classes.expression.trim()) throw new Error("Tick at least one classification.")
      return { kind: "search", expression: classes.expression }
    }
    if (mode === "collection" && collection) return collectionSource(api, collection.id)
    if (mode === "file" && idList) return { kind: "ids", ids: idList.ids }
    throw new Error("Choose the records first.")
  }

  async function scan() {
    if (!client || !sourceReady) return
    resetScan()
    stopRef.current = false
    setStopping(false)
    setScanning({ phase: "Counting records", done: 0, total: 0 })
    try {
      // Count first (one request), then choose: the interactive scan up to MAX_RECORDS, or large mode.
      const src = await largeSource()
      const total = await countSource(api, src)
      if (total > MAX_RECORDS || chunks) {
        if (!total) { setScanNote(mode === "collection" ? "This collection has no records, or none you can see." : mode === "file" ? "The list has no record ids." : "The search found no records."); setScans([]); return }
        setLarge({ total, source: src })
        setScanning({ phase: "Reading a sample", done: 0, total: Math.min(SAMPLE, total) })
        let last = 0
        const { records, stopped } = await readSample(api, src, SAMPLE, (recs) => {
          const now = Date.now()
          if (now - last >= REFRESH_MS) { last = now; setScans(recs.slice()); setScanning({ phase: "Reading a sample", done: recs.length, total: Math.min(SAMPLE, total) }) }
        }, () => stopRef.current)
        setScans(records)
        const why = total > MAX_RECORDS ? `more than the ${MAX_RECORDS.toLocaleString()} one scan can hold` : "and you chose to run in chunks"
        setScanNote(`${total.toLocaleString()} records in total, ${why}, so the full find works through them in chunks and writes the matches to a file (step 4). ${stopped ? `Stopped after ${records.length.toLocaleString()} records of the sample; ` : ""}Set the rule on a sample of the first ${records.length.toLocaleString()} records (oldest first, up to ${SAMPLE.toLocaleString()}).`)
        return
      }
      let ids: string[] = []
      let capped = false
      if (mode === "collection" && collection) ({ ids, capped } = await collectionRecordIds(client, collection.id, MAX_RECORDS))
      else if (mode === "search" || mode === "all" || mode === "classification") ({ ids, capped } = await searchRecordIds(client, mode === "all" ? "" : mode === "classification" ? classes.expression : expression.trim(), MAX_RECORDS, (n, total) => setScanning({ phase: "Finding records", done: n, total: Math.min(total ?? n, MAX_RECORDS) }), () => stopRef.current))
      else ids = idList?.ids ?? []
      if (stopRef.current) { setScanNote(`Stopped while finding records (${ids.length.toLocaleString()} found). Nothing was read yet.`); setScans([]); return }
      if (!ids.length) {
        setScanNote(mode === "collection" ? "This collection has no records, or none you can see." : mode === "file" ? "The list has no record ids." : "The search found no records.")
        setScans([])
        return
      }
      setScanning({ phase: "Reading additional files", done: 0, total: ids.length })
      const results: SlimRecord[] = []
      const stopped = await readInto(results, ids, "Reading additional files")
      describe(results, { capped, stoppedAt: stopped ? ids.length : 0 })
    } catch (e) {
      setScanNote(e instanceof Error ? e.message : "Scan failed")
      setScans((prev) => prev ?? [])
    } finally {
      setScanning(null)
      setStopping(false)
    }
  }

  // After a handoff, scan by itself, but only once the handed-over choices have applied (classifications loaded and
  // ticked, the collection found): never with the defaults.
  useEffect(() => {
    if (!handoffApplied || !autoScan.current || !sourceReady || !client || scanning) return
    autoScan.current = false
    scan()
  }, [handoffApplied, sourceReady, client, scanning, mode, collection, expression, classes.expression]) // eslint-disable-line react-hooks/exhaustive-deps

  function stop() {
    stopRef.current = true
    setStopping(true)
  }

  function describe(results: SlimRecord[], o: { capped?: boolean; stoppedAt?: number } = {}) {
    const failed = results.filter((r) => r.error).length
    const files = results.reduce((a, r) => a + r.files.length, 0)
    setScanNote(`${o.stoppedAt ? `Stopped after ${results.length.toLocaleString()} of ${o.stoppedAt.toLocaleString()} records; the results below cover those. ` : ""}${results.length.toLocaleString()} record${results.length === 1 ? "" : "s"} · ${(results.length - failed).toLocaleString()} read · ${files.toLocaleString()} additional file${files === 1 ? "" : "s"}${failed ? ` · ${failed} could not be read (retry below; they are left out of the results)` : ""}${o.capped ? ` · stopped at ${MAX_RECORDS.toLocaleString()} records` : ""}`)
  }

  async function retryFailed() {
    if (!client || !scans) return
    const failedIds = scans.filter((r) => r.error).map((r) => r.recordId)
    if (!failedIds.length) return
    stopRef.current = false
    setScanning({ phase: "Retrying", done: 0, total: failedIds.length })
    try {
      const redo: SlimRecord[] = []
      await scanSlim(client, failedIds, { shouldStop: () => stopRef.current, onBatch: (recs, done, total) => { redo.push(...recs); setScanning({ phase: "Retrying", done, total }) } })
      const byId = new Map(redo.map((r) => [r.recordId, r]))
      const merged = scans.map((r) => (r.error ? byId.get(r.recordId) ?? r : r))
      setScans(merged)
      describe(merged)
    } finally {
      setScanning(null)
      setStopping(false)
    }
  }

  // ── Match ──────────────────────────────────────────────────────────────────
  const readScans = useMemo(() => (scans ?? []).filter((r) => !r.error), [scans])
  // Facets walk the records directly rather than flattening every file into one array: cheaper at 500,000 records.
  const typeFacet = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of readScans) for (const f of r.files) m.set(f.type, (m.get(f.type) ?? 0) + 1)
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1])
  }, [readScans])
  // Labels offered are those of the chosen types, so picking Crop lists only crop names.
  const labelFacet = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of readScans) for (const f of r.files) if (!types.size || types.has(f.type)) m.set(f.label || "(no label)", (m.get(f.label || "(no label)") ?? 0) + 1)
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1])
  }, [readScans, types])

  const rule: FileRule = useMemo(() => ({ types, labels, text }), [types, labels, text])
  const matches = useMemo(() => matchRecords(scans ?? [], rule, want), [scans, rule, want])
  const unread = (scans ?? []).length - readScans.length

  const describeRule = () => {
    const parts: string[] = []
    if (types.size) parts.push(Array.from(types).map((t) => (TYPE_LABEL[t] ?? t).toLowerCase()).join(" or "))
    else parts.push("additional file")
    if (labels.size) parts.push(`labelled ${Array.from(labels).map((l) => `"${l}"`).join(" or ")}`)
    if (text.trim()) parts.push(`with "${text.trim()}" in the label or file name`)
    return `${want === "has" ? "have" : "are missing"} a ${parts.join(" ")}`
  }

  const storedRule: StoredRule = useMemo(() => ({ want, types: Array.from(types), labels: Array.from(labels), text }), [want, types, labels, text])

  /** Opens this tool in its own tab (Chrome won't show a folder picker in Aprimo's frame), taking the choices along. */
  function handOff() {
    const h: Handoff = {
      environment: env, mode, expression, classificationIds: Array.from(classes.selected), collectionId: collection?.id ?? null,
      rule: storedRule, chunks: true, at: Date.now(),
    }
    try { localStorage.setItem(HANDOFF_KEY, JSON.stringify(h)) } catch { /* the new tab just starts with the defaults */ }
    const url = new URL(window.location.href)
    url.searchParams.delete("embedded")
    url.searchParams.set("tab", "find")
    window.open(url.href, "_blank")
    if (mode === "file") toast.info("The chunked find opened in its own tab. A file can't be passed along: load the file of record ids again there, then scan.", { duration: 10_000 })
    else toast.info("The chunked find opened in its own tab with these records and this rule; it scans there, then choose a folder and start.", { duration: 8_000 })
  }

  function toggle(set: Set<string>, setter: (s: Set<string>) => void, key: string) {
    const next = new Set(set)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setter(next)
    setResult(null)
  }

  const busy = !!scanning || !!adding
  const env = connection?.environment ?? "aprimo"
  const damUrl = (recordId: string) => `https://${connection?.environment}.dam.aprimo.com/dam/contentitems/${recordId.replace(/-/g, "")}`

  function exportCsv() {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")
    downloadText(matchesToCsv(matches, { environment: env, source: sourceLabel, rule: `records that ${describeRule()}` }, damUrl), `additional-file-finder-${want}-${env}-${stamp}.csv`)
  }

  // ── Collection ─────────────────────────────────────────────────────────────
  async function usePastedId() {
    if (!client) return
    setTargetError(null)
    setLookingUp(true)
    try {
      const c = await lookupCollection(client, pastedColId)
      if (c.type !== "Static") throw new Error(`"${c.name}" is a dynamic collection. Records can only be added to a static one.`)
      setTargetCol(c)
    } catch (e) {
      setTargetError(e instanceof Error ? e.message : String(e))
    } finally {
      setLookingUp(false)
    }
  }

  const targetReady = target === "existing" ? !!targetCol : !!newName.trim()
  const targetName = target === "existing" ? targetCol?.name ?? "" : newName.trim()

  async function runAdd() {
    if (!client) return
    setConfirm(false)
    const ids = matches.map((m) => m.scan.recordId.replace(/[-{}]/g, "").toLowerCase())
    setAdding({ done: 0, total: ids.length })
    try {
      let col = targetCol
      if (target === "new") {
        const id = await createStaticCollection(client, newName.trim(), newDescription.trim())
        col = { id, name: newName.trim(), type: "Static" }
        setTargetCol(col)
        setTarget("existing")
        setCollections((prev) => prev ? [...prev, { id, name: col!.name, type: "Static" as const, description: newDescription.trim() }].sort((a, b) => a.name.localeCompare(b.name)) : prev)
      }
      if (!col) return
      const out = await addToCollection(client, col.id, ids, (done, total) => setAdding({ done, total }))
      setResult({ collection: col, ...out })
      const failedCount = out.failed.reduce((a, f) => a + f.ids.length, 0)
      toast[failedCount ? "warning" : "success"](`${out.added.toLocaleString()} record${out.added === 1 ? "" : "s"} added to ${col.name}${failedCount ? `, ${failedCount} failed` : ""}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setAdding(null)
    }
  }

  const step1: StepState = sourceReady ? "done" : "active"
  const step2: StepState = !sourceReady ? "locked" : scans && !scanning ? "done" : "active"
  const step3: StepState = !scans || !readScans.length ? "locked" : "active"
  const step4: StepState = step3 === "locked" || !matches.length ? "locked" : result ? "done" : "active"

  return (
    <div className="bg-background flex flex-col">
      <main className="flex-1 w-full px-6 py-6">
        <div>
          <p className="text-muted-foreground mb-8 max-w-3xl">
            Find the records that have, or are missing, a particular additional file, such as a specific crop, then export them to CSV or add them to a static collection. Scan a collection, a search or a list of record ids; nothing on the records is changed.
          </p>

          <div className="grid gap-6 lg:grid-cols-2 mb-6">
            {/* Step 1: records */}
            <Card className={`flex flex-col ${stepCardClass(step1)}`}>
              <CardHeader><CardTitle className="text-lg flex items-center gap-2"><StepMarker n={1} state={step1} /> Records</CardTitle></CardHeader>
              <CardContent className="flex flex-col gap-3">
                <div className="inline-flex self-start rounded-md border border-border p-0.5 text-xs" role="tablist">
                  {([["all", "All records"], ["search", "Search"], ["classification", "Classification"], ["collection", "Collection"], ["file", "File or list"]] as const).map(([k, l]) => (
                    <button key={k} role="tab" aria-selected={mode === k} onClick={() => switchMode(k)} disabled={busy} className={`rounded px-3 py-1 transition-colors ${mode === k ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>{l}</button>
                  ))}
                </div>
                {mode === "all" && <p className="text-sm text-muted-foreground">Every record you can see in <span className="font-mono">{env}</span>, oldest first by created date. Up to {MAX_RECORDS.toLocaleString()} are scanned here; beyond that the scan reads a sample and the full find runs in chunks to a file.</p>}
                {mode === "classification" && <ClassificationSourcePicker source={classes} onChange={resetScan} disabled={busy} />}
                {mode === "search" && (
                  <>
                    <textarea value={expression} onChange={(e) => { setExpression(e.target.value); resetScan() }} disabled={busy} rows={3} placeholder={`e.g. ContentType = 'Image'\nor FieldName('Brand') = 'Acme' AND Status = 'Released'`} className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs font-mono resize-y focus:outline-none focus:ring-2 focus:ring-ring" />
                    <p className="text-[11px] text-muted-foreground">An Aprimo search expression, as in the DAM&apos;s advanced search. Above {MAX_RECORDS.toLocaleString()} records the find runs in chunks to a file.</p>
                  </>
                )}
                {mode === "file" && (
                  <>
                    <input ref={fileInput} type="file" accept=".csv,.tsv,.txt,.xlsx,.xlsm" className="hidden" onChange={(e) => { loadIdFile(e.target.files?.[0]); e.target.value = "" }} />
                    {idList ? (
                      <div className="flex items-start gap-2 rounded-md border border-border px-3 py-2">
                        <FileSpreadsheet className="w-4 h-4 mt-0.5 text-muted-foreground shrink-0" />
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium truncate">{idList.name}</div>
                          <div className="text-xs text-muted-foreground">
                            {idList.ids.length.toLocaleString()} record id{idList.ids.length === 1 ? "" : "s"} from {idList.source}
                            {idList.duplicates > 0 && ` · ${idList.duplicates} duplicate${idList.duplicates === 1 ? "" : "s"} skipped`}
                            {idList.invalidCount > 0 && <span className="text-amber-600"> · {idList.invalidCount} value{idList.invalidCount === 1 ? "" : "s"} skipped (not a record id)</span>}
                          </div>
                        </div>
                        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => { setIdList(null); resetScan() }} disabled={busy}>Change</Button>
                      </div>
                    ) : (
                      <>
                        <DropZone
                          isDragging={dragging}
                          onDragOver={() => setDragging(true)}
                          onDragLeave={() => setDragging(false)}
                          onDrop={(e) => { setDragging(false); loadIdFile(e.dataTransfer.files?.[0]) }}
                          onClick={() => !reading && fileInput.current?.click()}
                          className="py-6"
                        >
                          {reading ? <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /> : (
                            <>
                              <FolderOpen className="h-7 w-7 text-muted-foreground mb-2" />
                              <p className="text-sm font-medium">Drop a CSV or Excel file of record ids</p>
                              <p className="text-xs text-muted-foreground mt-1">or click to browse · a column headed &quot;Record ID&quot; or &quot;Id&quot;, or just a column of ids</p>
                            </>
                          )}
                        </DropZone>
                        <div className="flex flex-col gap-1.5">
                          <textarea value={pasted} onChange={(e) => setPasted(e.target.value)} disabled={busy} rows={3} placeholder="…or paste record ids, one per line" className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs font-mono resize-y focus:outline-none focus:ring-2 focus:ring-ring" />
                          <Button variant="outline" size="sm" className="self-start" onClick={applyPasted} disabled={busy || !pasted.trim()}>Use pasted ids</Button>
                        </div>
                      </>
                    )}
                    {idError && <p className="text-xs text-destructive">{idError}</p>}
                  </>
                )}
                {mode === "collection" && (
                  <>
                    <div className="relative">
                      <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                      <Input className="pl-8" placeholder={collections ? `Search ${collections.length} collections…` : "Loading collections…"} value={colQuery} onChange={(e) => setColQuery(e.target.value)} disabled={!collections || busy} />
                    </div>
                    {colError && <p className="text-xs text-destructive">{colError}</p>}
                    {collection ? (
                      <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium truncate">{collection.name}</div>
                          <div className="text-xs text-muted-foreground truncate">{collection.type}{collection.description ? ` · ${collection.description}` : ""}</div>
                        </div>
                        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => { setCollection(null); resetScan() }} disabled={busy}>Change</Button>
                      </div>
                    ) : (
                      <CollectionList items={filteredCollections} loaded={!!collections} more={!!collections && collections.length > 50 && filteredCollections.length === 50} onPick={(c) => { setCollection(c); resetScan() }} />
                    )}
                  </>
                )}
              </CardContent>
            </Card>

            {/* Step 2: scan */}
            <Card className={`flex flex-col ${stepCardClass(step2)}`} aria-disabled={step2 === "locked"}>
              <CardHeader><CardTitle className="text-lg flex items-center gap-2"><StepMarker n={2} state={step2} /> Scan records{step2 === "locked" && <span className="text-xs font-normal text-muted-foreground">Choose the records first</span>}</CardTitle></CardHeader>
              <CardContent className="flex flex-col gap-3 flex-1">
                <p className="text-sm text-muted-foreground">Reads the additional files (crops, renditions, trims…) on each record&apos;s current master file version. Nothing is changed.</p>
                <div className="flex items-center gap-3">
                  <Button onClick={scan} disabled={!sourceReady || busy}>
                    {scanning ? <><Loader2 className="w-4 h-4 animate-spin" /> Scanning…</> : <><RefreshCw className="w-4 h-4" /> {scans ? "Rescan" : "Scan records"}</>}
                  </Button>
                  {scanning && <Button variant="outline" onClick={stop} disabled={stopping}>{stopping ? <><Loader2 className="w-4 h-4 animate-spin" /> Stopping…</> : <><Square className="w-4 h-4" /> Stop</>}</Button>}
                  {scanning && <span className="text-xs text-muted-foreground tabular-nums">{scanning.phase}{scanning.total > 0 ? ` · ${scanning.done.toLocaleString()} / ${scanning.total.toLocaleString()}` : "…"}{readScans.length > 0 && ` · ${matches.length.toLocaleString()} match so far`}</span>}
                </div>
                <label className="flex items-start gap-2 text-xs">
                  <input type="checkbox" checked={chunks} onChange={(e) => { setChunks(e.target.checked); resetScan() }} disabled={busy} className="mt-0.5 h-4 w-4 accent-[var(--primary)]" />
                  <span>Run in chunks to a file, resumable, even when there are fewer than {MAX_RECORDS.toLocaleString()} records<span className="block text-[11px] text-muted-foreground">Above {MAX_RECORDS.toLocaleString()} records this happens anyway: the scan reads a sample to set the rule on, then the full find writes its matches to a file.</span></span>
                </label>
                {scanning && scanning.total > 0 && <Progress value={(scanning.done / scanning.total) * 100} className="h-1" />}
                {scanNote && <p className="text-xs text-muted-foreground">{scanNote}</p>}
                {scans && unread > 0 && !large && (
                  <>
                    <div className="flex items-center gap-2">
                      <Button variant="outline" size="sm" onClick={retryFailed} disabled={busy}><RefreshCw className="w-4 h-4" /> Retry {unread} failed</Button>
                    </div>
                    <details className="text-xs text-muted-foreground">
                      <summary className="cursor-pointer">Records that could not be read</summary>
                      <ul className="mt-1 list-disc pl-4">{scans.filter((r) => r.error).slice(0, 200).map((r) => <li key={r.recordId}>{r.recordId}: {r.error}</li>)}</ul>
                    </details>
                  </>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Step 3: rule and matches */}
          {step3 !== "locked" ? (
            <Card className={`mb-6 ${stepCardClass(step3)}`}>
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                <CardTitle className="text-lg flex items-center gap-2"><StepMarker n={3} state={step3} /> {large ? "Set the rule on a sample" : "Find records"} <span className="text-muted-foreground text-sm font-normal">{matches.length.toLocaleString()} of {readScans.length.toLocaleString()} {large ? "sampled match" : "match"}</span></CardTitle>
                {!large && <Button variant="outline" size="sm" onClick={exportCsv} disabled={!matches.length || busy}><Download className="w-4 h-4" /> Export {matches.length.toLocaleString()} to CSV</Button>}
              </CardHeader>
              <CardContent className="p-0">
                <div className="flex flex-col gap-2 px-4 py-3 border-y border-border bg-muted/30 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-muted-foreground w-12">Records</span>
                    {([["has", "That have"], ["missing", "That are missing"]] as const).map(([k, l]) => (
                      <button key={k} onClick={() => { setWant(k); setResult(null) }} disabled={!!adding} className={`rounded-full border px-2.5 py-1 transition-colors ${want === k ? "bg-primary text-primary-foreground border-primary" : "bg-card border-border hover:bg-muted"}`}>{l}</button>
                    ))}
                    <span className="text-muted-foreground ml-1">an additional file matching:</span>
                  </div>
                  <FacetRow label="Type" items={typeFacet.map(([k, n]) => [k, n, TYPE_LABEL[k] ?? k] as const)} active={types} onToggle={(k) => { toggle(types, setTypes, k); setLabels(new Set()) }} onClear={() => { setTypes(new Set()); setLabels(new Set()); setResult(null) }} allLabel="Any type" disabled={!!adding} />
                  <FacetRow label="Label" items={labelFacet.map(([k, n]) => [k, n, k] as const)} active={labels} onToggle={(k) => toggle(labels, setLabels, k)} onClear={() => { setLabels(new Set()); setResult(null) }} allLabel="Any label" disabled={!!adding} />
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-muted-foreground w-12">Contains</span>
                    <Input className="h-7 text-xs max-w-xs" placeholder="Text in the label or file name, e.g. 16x9" value={text} onChange={(e) => { setText(e.target.value); setResult(null) }} disabled={!!adding} />
                  </div>
                  {types.size > 0 && !typeFacet.some(([k]) => types.has(k)) && (
                    <p className="text-[11px] text-amber-600">None of the scanned records has a {Array.from(types).map((t) => (TYPE_LABEL[t] ?? t).toLowerCase()).join(" or ")} at all. Crops made from a preset can be recorded as another type (often Custom); pick Any type and filter by label instead.</p>
                  )}
                  <p className="text-[11px] text-muted-foreground">
                    Showing records that {ruleIsEmpty(rule) ? (want === "has" ? "have any additional file" : "have no additional files at all") : describeRule()}.
                    {unread > 0 && <span className="text-amber-600"> {unread} record{unread === 1 ? "" : "s"} could not be read and {unread === 1 ? "is" : "are"} left out.</span>}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowMatches((v) => !v)}
                  aria-expanded={showMatches}
                  className="w-full flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium hover:bg-muted/40 transition-colors"
                >
                  {showMatches ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                  {showMatches ? "Hide" : "Show"} the {matches.length.toLocaleString()} matching record{matches.length === 1 ? "" : "s"}{!showMatches && matches.length > 500 ? " (first 500)" : ""}
                </button>
                {showMatches && (
                  <>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Record</TableHead>
                        <TableHead>{want === "has" ? "Matching files" : "Additional files it has"}</TableHead>
                        <TableHead className="text-right w-[90px]">All files</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {matches.length === 0 && <TableRow><TableCell colSpan={3} className="text-center text-sm text-muted-foreground py-6">No record matches.</TableCell></TableRow>}
                      {matches.slice(0, 500).map(({ scan: r, matching }) => {
                        const shown = want === "has" ? matching : r.files
                        return (
                          <TableRow key={r.recordId}>
                            <TableCell className="align-top">
                              <div className="flex items-center gap-2 min-w-0">
                                <div className="min-w-0">
                                  <a href={damUrl(r.recordId)} target="_blank" rel="noopener noreferrer" className="text-xs font-medium truncate block hover:underline underline-offset-2">{r.title || r.masterFileName || r.recordId}</a>
                                  <div className="text-[11px] text-muted-foreground truncate">{r.masterFileName || (r.hasMaster ? "" : "No master file")}</div>
                                </div>
                                <a href={damUrl(r.recordId)} target="_blank" rel="noopener noreferrer" className="text-muted-foreground hover:text-foreground shrink-0" title="Open in Aprimo"><ExternalLink className="w-3.5 h-3.5" /></a>
                              </div>
                            </TableCell>
                            <TableCell className="align-top">
                              {shown.length === 0 ? <span className="text-xs text-muted-foreground">None</span> : (
                                <div className="flex flex-wrap gap-1">
                                  {shown.slice(0, 8).map((f, i) => <Badge key={i} variant="outline" className="text-[10px] font-normal">{f.label || f.fileName || "(unnamed)"} · {TYPE_LABEL[f.type] ?? f.type}</Badge>)}
                                  {shown.length > 8 && <span className="text-[11px] text-muted-foreground">+{shown.length - 8} more</span>}
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="align-top text-right text-xs tabular-nums">{r.files.length}</TableCell>
                          </TableRow>
                        )
                      })}
                      {matches.length > 500 && <TableRow><TableCell colSpan={3} className="text-center text-xs text-muted-foreground py-3">Showing the first 500 of {matches.length.toLocaleString()}. {large ? "The chunked find (step 4) covers every record." : "The export and the collection include all of them."}</TableCell></TableRow>}
                    </TableBody>
                  </Table>
                  </>
                )}
              </CardContent>
            </Card>
          ) : (
            <Card className={`mb-6 ${stepCardClass("locked")}`} aria-disabled>
              <CardHeader><CardTitle className="text-lg flex items-center gap-2"><StepMarker n={3} state="locked" /> Find records <span className="text-xs font-normal text-muted-foreground">{scans ? "No records could be read" : "Scan the records first"}</span></CardTitle></CardHeader>
            </Card>
          )}

          {/* Step 4: add to a collection */}
          {!large && <Card className={`mb-6 ${stepCardClass(step4)}`} aria-disabled={step4 === "locked"}>
            <CardHeader><CardTitle className="text-lg flex items-center gap-2"><StepMarker n={4} state={step4} /> Add to a collection{step4 === "locked" && <span className="text-xs font-normal text-muted-foreground">Find some records first</span>}</CardTitle></CardHeader>
            <CardContent className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">Adds the {matches.length.toLocaleString()} matching record{matches.length === 1 ? "" : "s"} to a static collection. Records already in it stay as they are; nothing is removed from it.</p>
              <div className="inline-flex self-start rounded-md border border-border p-0.5 text-xs" role="tablist">
                {([["existing", "Existing collection"], ["new", "New collection"]] as const).map(([k, l]) => (
                  <button key={k} role="tab" aria-selected={target === k} onClick={() => { setTarget(k); setTargetError(null) }} disabled={busy} className={`rounded px-3 py-1 transition-colors ${target === k ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>{l}</button>
                ))}
              </div>
              {target === "existing" ? (
                targetCol ? (
                  <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2 max-w-xl">
                    <div className="min-w-0 flex-1">
                      <a href={collectionUrl(env, targetCol.id)} target="_blank" rel="noopener noreferrer" className="text-sm font-medium truncate block hover:underline underline-offset-2" title="Open the collection in Aprimo">{targetCol.name}</a>
                      <div className="text-xs text-muted-foreground truncate font-mono">{targetCol.id}</div>
                    </div>
                    <a href={collectionUrl(env, targetCol.id)} target="_blank" rel="noopener noreferrer" className="text-muted-foreground hover:text-foreground shrink-0" title="Open the collection in Aprimo"><ExternalLink className="w-3.5 h-3.5" /></a>
                    <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => { setTargetCol(null); setResult(null) }} disabled={busy}>Change</Button>
                  </div>
                ) : (
                  <div className="grid gap-4 lg:grid-cols-2">
                    <div className="flex flex-col gap-2">
                      <div className="relative">
                        <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                        <Input className="pl-8" placeholder={collections ? "Search static collections…" : "Loading collections…"} value={targetQuery} onChange={(e) => setTargetQuery(e.target.value)} disabled={!collections || busy} />
                      </div>
                      <CollectionList items={staticTargets} loaded={!!collections} more={staticTargets.length === 50} onPick={(c) => { setTargetCol({ id: c.id, name: c.name, type: c.type }); setResult(null) }} />
                    </div>
                    <div className="flex flex-col gap-2">
                      <label className="text-xs text-muted-foreground">…or paste a collection id</label>
                      <div className="flex gap-2">
                        <Input className="font-mono text-xs" placeholder="e.g. 3f2a9c1e-…" value={pastedColId} onChange={(e) => { setPastedColId(e.target.value); setTargetError(null) }} disabled={busy} />
                        <Button variant="outline" onClick={usePastedId} disabled={busy || lookingUp || !pastedColId.trim()}>{lookingUp ? <Loader2 className="w-4 h-4 animate-spin" /> : "Use"}</Button>
                      </div>
                      <p className="text-[11px] text-muted-foreground">Only static collections can take records. A dynamic collection is defined by a search, and Aprimo search can&apos;t test for additional files, so this tool can&apos;t make one.</p>
                    </div>
                  </div>
                )
              ) : (
                <div className="flex flex-col gap-2 max-w-xl">
                  <Input placeholder="Collection name, e.g. Missing 16x9 crop" value={newName} onChange={(e) => setNewName(e.target.value)} disabled={busy} />
                  <Input placeholder="Description (optional)" value={newDescription} onChange={(e) => setNewDescription(e.target.value)} disabled={busy} />
                  <p className="text-[11px] text-muted-foreground">Creates a static collection owned by you, then adds the records to it.</p>
                </div>
              )}
              {targetError && <p className="text-xs text-destructive">{targetError}</p>}
              <div className="flex items-center gap-3">
                <Button onClick={() => setConfirm(true)} disabled={!targetReady || !matches.length || busy}>
                  {adding ? <><Loader2 className="w-4 h-4 animate-spin" /> Adding…</> : target === "new" ? <><FolderPlus className="w-4 h-4" /> Create and add {matches.length.toLocaleString()}</> : <><ListPlus className="w-4 h-4" /> Add {matches.length.toLocaleString()} records</>}
                </Button>
                {adding && <span className="text-xs text-muted-foreground tabular-nums">{adding.done.toLocaleString()} / {adding.total.toLocaleString()} records</span>}
              </div>
              {adding && <Progress value={(adding.done / Math.max(1, adding.total)) * 100} className="h-1 max-w-xl" />}
              {result && (
                <div className="text-xs flex flex-col gap-1">
                  <span className="flex items-center gap-1 text-green-600"><CheckCircle2 className="w-3.5 h-3.5" /> {result.added.toLocaleString()} record{result.added === 1 ? "" : "s"} added to <a href={collectionUrl(env, result.collection.id)} target="_blank" rel="noopener noreferrer" className="font-medium underline underline-offset-2">{result.collection.name}</a></span>
                  <a href={collectionUrl(env, result.collection.id)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 self-start rounded-md border border-border px-2.5 py-1 text-xs hover:bg-muted"><ExternalLink className="w-3.5 h-3.5" /> Open collection in Aprimo</a>
                  {result.failed.length > 0 && (
                    <details className="text-destructive">
                      <summary className="cursor-pointer flex items-center gap-1"><AlertCircle className="w-3.5 h-3.5" /> {result.failed.reduce((a, f) => a + f.ids.length, 0)} could not be added</summary>
                      <ul className="mt-1 list-disc pl-4">{result.failed.map((f, i) => <li key={i}>{f.ids.length} record{f.ids.length === 1 ? "" : "s"}: {f.error}</li>)}</ul>
                    </details>
                  )}
                </div>
              )}
            </CardContent>
          </Card>}

          {/* Large mode: the chunked find replaces step 4, and an add-from-file card follows. An unfinished (or
              finished, not yet cleared) chunked find shows whatever is chosen above it. */}
          <FindToFileCard
            n={large ? 4 : 5}
            environment={env}
            api={api}
            enabled={!!large && !!scans && !scanning}
            rule={storedRule}
            ruleLabel={ruleIsEmpty(rule) ? (want === "has" ? "have any additional file" : "have no additional files at all") : describeRule()}
            sourceLabel={sourceLabel}
            total={large?.total ?? null}
            getSource={async () => { if (!large) throw new Error("Scan the records first."); return large.source }}
            onNeedOwnTab={handOff}
            onJobChange={(j) => setFindJobActive(!!j)}
          />
          <AddFromFileCard
            n={large ? 5 : findJobActive ? 6 : 5}
            client={client}
            environment={env}
            collections={collections}
            visible={!!large}
            onCollectionCreated={(c) => setCollections((prev) => (prev ? [...prev, c].sort((a, b) => a.name.localeCompare(b.name)) : prev))}
          />

          <Dialog open={confirm} onOpenChange={setConfirm}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Add {matches.length.toLocaleString()} record{matches.length === 1 ? "" : "s"} to {target === "new" ? "a new collection" : "the collection"}?</DialogTitle>
                <DialogDescription asChild>
                  <div className="space-y-2 text-sm">
                    <p>
                      {target === "new" ? <>Creates the static collection <strong>{targetName}</strong> on <span className="font-mono">{env}</span> and adds</> : <>Adds</>} the {matches.length.toLocaleString()} record{matches.length === 1 ? "" : "s"} that {describeRule()}{target === "existing" && <> to <strong>{targetName}</strong> on <span className="font-mono">{env}</span></>}.
                    </p>
                    <p>The records themselves aren&apos;t changed, and nothing already in the collection is removed. To undo, remove the records from the collection in Aprimo.</p>
                  </div>
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setConfirm(false)}>Cancel</Button>
                <Button onClick={runAdd}>{target === "new" ? <FolderPlus className="w-4 h-4" /> : <ListPlus className="w-4 h-4" />} Yes, add {matches.length.toLocaleString()}</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </main>
    </div>
  )
}

function CollectionList({ items, loaded, more, onPick }: { items: CollectionInfo[]; loaded: boolean; more: boolean; onPick: (c: CollectionInfo) => void }) {
  return (
    <div className="max-h-64 overflow-y-auto divide-y divide-border rounded-md border border-border">
      {loaded && items.length === 0 && <div className="text-xs text-muted-foreground px-3 py-4">No collection matches.</div>}
      {items.map((c) => (
        <button key={c.id} onClick={() => onPick(c)} className="w-full text-left px-3 py-2 hover:bg-muted/60 flex items-center gap-2">
          <span className="min-w-0 flex-1">
            <span className="block text-sm truncate">{c.name}</span>
            {c.description && <span className="block text-[11px] text-muted-foreground truncate">{c.description}</span>}
          </span>
          <Badge variant="outline" className="text-[10px] shrink-0">{c.type}</Badge>
        </button>
      ))}
      {more && <div className="text-[11px] text-muted-foreground px-3 py-1.5">Showing the first 50; type to narrow.</div>}
    </div>
  )
}
