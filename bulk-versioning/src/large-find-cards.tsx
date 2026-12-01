import { useEffect, useMemo, useRef, useState } from "react"
import { Loader2, Search, Pause, RotateCcw, X, CheckCircle2, AlertCircle, FolderOpen, FileSpreadsheet, ListPlus, FolderPlus, ExternalLink } from "lucide-react"
import type { createClient } from "aprimo-js"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Progress } from "@/components/ui/progress"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { toast } from "sonner"
import type { Api } from "@/lib/metadata-export"
import type { CollectionInfo } from "@/lib/rendition-cleanup"
import { browserExportFiles, canPickFiles, displayPath } from "@/lib/browser-files"
import { jobStore } from "@/lib/job-store"
import { type LargeSource, type LargeCursor, type StoredRule, startLargeCursor, readChunk, matchLines, toRule, csvRow, FIND_HEADER, UNREAD_HEADER } from "@/lib/large-find"
import { type IdReadState, IdFileReader, fileSource, startIdRead } from "@/lib/id-file-reader"
import { ADD_BATCH, createStaticCollection, lookupCollection, collectionUrl } from "@/lib/file-finder"
import { StepMarker, stepCardClass, type StepState } from "@/rendition-cleanup"

// Large environments, for Additional Files › Find records:
//  - FindToFileCard reads every record in chunks, applies the rule and writes only the matches to a CSV in a folder
//    the user picks. Commits the file every COMMIT_EVERY records and on Pause, and saves the resume point (IndexedDB)
//    only after a commit, so a closed or crashed tab resumes from what is really on disk.
//  - AddFromFileCard reads record ids from a CSV a slice at a time and adds them to a static collection, 100 per
//    request, saving its byte offset after every request; a new collection can be split every N records.

type AprimoClient = ReturnType<typeof createClient>
const files = browserExportFiles
const COMMIT_EVERY = 25_000
const MAX_UNREAD_ROWS = 1_000

const fmtDuration = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : n < 1 << 30 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${(n / (1 << 30)).toFixed(2)} GB`)
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Records (or ids) per minute over the last 30 seconds. */
function useRate() {
  const samples = useRef<Array<[number, number]>>([])
  const [perMin, setPerMin] = useState(0)
  return {
    perMin,
    reset() { samples.current = []; setPerMin(0) },
    add(n: number) {
      const now = Date.now()
      const s = samples.current
      s.push([now, n])
      while (s.length > 1 && now - s[0][0] > 30_000) s.shift()
      if (s.length > 1 && now > s[0][0]) setPerMin(((n - s[0][1]) / (now - s[0][0])) * 60_000)
    },
  }
}

/** Asks before the tab closes while `active`. */
function useLeaveWarning(active: boolean) {
  useEffect(() => {
    if (!active) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = "" }
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [active])
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  )
}

// ── Part B: find in all records, in chunks, to a file ─────────────────────────

export interface FindJob {
  environment: string
  sourceLabel: string
  source: LargeSource
  rule: StoredRule
  ruleLabel: string
  path: string
  unreadPath: string
  cursor: LargeCursor
  bytes: number
  /** 0 until the first unreadable record: the -unread.csv is only created when there is something to put in it. */
  unreadBytes: number
  read: number
  matched: number
  unread: number
  unreadWritten: number
  total: number
  startedAt: number
  finishedAt?: number
}

export const findJobKey = (env: string) => `additional-files.find:${env}`

export function FindToFileCard(props: {
  n: number
  environment: string
  api: Api
  /** True when the records chosen above are in large mode (start is offered only then). */
  enabled: boolean
  ruleLabel: string
  rule: StoredRule
  sourceLabel: string
  total: number | null
  /** Builds the source when a run starts (a static collection's ids are read then). */
  getSource: () => Promise<LargeSource>
  /** Inside Aprimo's frame Chrome won't show a folder picker: the page hands over to its own tab. */
  onNeedOwnTab: () => void
  onJobChange?: (job: FindJob | null) => void
}) {
  const { environment, api } = props
  const [job, setJob] = useState<FindJob | null | undefined>(undefined)
  const [running, setRunning] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const abort = useRef<AbortController | null>(null)
  const rate = useRate()
  useLeaveWarning(running)

  useEffect(() => {
    if (!environment) return
    jobStore.get<FindJob>(findJobKey(environment)).then((j) => setJob(j ?? null), () => setJob(null))
  }, [environment])
  useEffect(() => { if (job !== undefined) props.onJobChange?.(job) }, [job]) // eslint-disable-line react-hooks/exhaustive-deps

  async function start() {
    if (!canPickFiles()) { props.onNeedOwnTab(); return }
    setError(null)
    setStarting(true)
    try {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")
      const path = await files.choose(`additional-files-${props.rule.want === "has" ? "have" : "missing"}-${environment}-${stamp}.csv`)
      if (!path) return
      const source = await props.getSource()
      const fresh: FindJob = {
        environment, sourceLabel: props.sourceLabel, source, rule: props.rule, ruleLabel: props.ruleLabel,
        path, unreadPath: path.replace(/\.csv$/i, "-unread.csv"), cursor: startLargeCursor(source),
        bytes: 0, unreadBytes: 0, read: 0, matched: 0, unread: 0, unreadWritten: 0,
        total: source.kind === "ids" ? source.ids.length : props.total ?? 0, startedAt: Date.now(),
      }
      await run(fresh, false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setStarting(false)
    }
  }

  async function run(start: FindJob, resume: boolean) {
    setError(null)
    setRunning(true)
    rate.reset()
    const ctl = new AbortController()
    abort.current = ctl
    let state = start
    const rule = toRule(state.rule)
    let main: { id: number } | null = null
    let unread: { id: number } | null = null
    let sinceCommit = 0
    // Everything written reaches the real file only on commit/close; save the resume point only after that.
    const commit = async () => {
      if (main) await files.commit(main.id)
      if (unread) await files.commit(unread.id)
      await jobStore.put(findJobKey(environment), state)
      sinceCommit = 0
    }
    try {
      main = await files.open(state.path, resume ? state.bytes : undefined)
      if (!resume || state.bytes === 0) state = { ...state, bytes: await files.write(main.id, "﻿" + csvRow(FIND_HEADER)) }
      if (resume && state.unreadBytes > 0) unread = await files.open(state.unreadPath, state.unreadBytes)
      setJob(state)
      await commit()
      while (!state.finishedAt) {
        if (ctl.signal.aborted) break
        const chunk = await readChunk(api, state.source, state.cursor, ctl.signal)
        const { text, matched } = matchLines(chunk.records, rule, state.rule.want)
        const bytes = text ? await files.write(main.id, text) : state.bytes
        let { unreadBytes, unreadWritten } = state
        const toWrite = chunk.unread.slice(0, Math.max(0, MAX_UNREAD_ROWS - unreadWritten))
        if (toWrite.length) {
          if (!unread) {
            unread = await files.open(state.unreadPath)
            unreadBytes = await files.write(unread.id, "﻿" + csvRow(UNREAD_HEADER))
          }
          unreadBytes = await files.write(unread.id, toWrite.map((u) => csvRow([u.id, u.error])).join(""))
          unreadWritten += toWrite.length
        }
        const n = chunk.records.length + chunk.unread.length
        state = {
          ...state,
          cursor: chunk.cursor,
          bytes,
          unreadBytes,
          unreadWritten,
          read: state.read + n,
          matched: state.matched + matched,
          unread: state.unread + chunk.unread.length,
          total: Math.max(state.total, state.read + n),
          finishedAt: chunk.done ? Date.now() : undefined,
        }
        sinceCommit += n
        if (sinceCommit >= COMMIT_EVERY) await commit()
        setJob(state)
        rate.add(state.read)
      }
      if (state.finishedAt) toast.success(`Finished: ${state.matched.toLocaleString()} of ${state.read.toLocaleString()} records match`)
    } catch (e) {
      if ((e as Error)?.name !== "AbortError") setError(e instanceof Error ? e.message : String(e))
    } finally {
      // Closing puts everything written into the files; only then is this point safe to resume from.
      const closed = await Promise.all([main && files.close(main.id), unread && files.close(unread.id)]).then(() => true, () => false)
      if (closed) await jobStore.put(findJobKey(environment), state).catch(() => {})
      setJob(state)
      setRunning(false)
      abort.current = null
    }
  }

  async function clear() {
    await jobStore.remove(findJobKey(environment)).catch(() => {})
    setJob(null)
    setError(null)
  }

  if (!props.enabled && !job) return null
  const step: StepState = job?.finishedAt ? "done" : "active"
  const total = job ? Math.max(job.total, job.read) : 0
  const pct = job && total ? Math.min(100, (job.read / total) * 100) : 0
  const eta = job && running && rate.perMin > 0 ? ((total - job.read) / rate.perMin) * 60_000 : null

  return (
    <Card className={`mb-6 ${stepCardClass(step)}`}>
      <CardHeader><CardTitle className="text-lg flex items-center gap-2"><StepMarker n={props.n} state={step} /> Find in all records, in chunks, to a file</CardTitle></CardHeader>
      <CardContent className="flex flex-col gap-3">
        {!job && (
          <>
            <p className="text-sm text-muted-foreground max-w-3xl">
              Reads all {props.total != null ? props.total.toLocaleString() : ""} records {CHUNK_NOTE}, applies the rule above to each chunk and writes only the matching records to a CSV file you choose where to save. Memory use stays the same however many records there are. Pause at any time, or close the tab: the run resumes from the last save, even after a reload.
            </p>
            <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 text-xs max-w-3xl">
              <Field label="Rule">Records that {props.ruleLabel}</Field>
              <Field label="Records">{props.sourceLabel}</Field>
              <Field label="Environment"><span className="font-mono">{environment}</span></Field>
            </dl>
            <div className="flex items-center gap-3">
              <Button onClick={start} disabled={!props.enabled || starting || job === undefined}>
                {starting ? <><Loader2 className="w-4 h-4 animate-spin" /> Starting…</> : canPickFiles() ? <><FolderOpen className="w-4 h-4" /> Choose where to save and start</> : <><ExternalLink className="w-4 h-4" /> Open in its own tab to start</>}
              </Button>
              {!canPickFiles() && <span className="text-xs text-muted-foreground">Chrome can&apos;t show a folder picker inside Aprimo&apos;s page, so the run happens in its own tab.</span>}
            </div>
          </>
        )}
        {job && (
          <>
            <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 text-xs max-w-3xl">
              <Field label="Rule">Records that {job.ruleLabel}</Field>
              <Field label="Records">{job.sourceLabel}</Field>
              <Field label="Environment"><span className="font-mono">{job.environment}</span></Field>
              <Field label="File"><span className="font-mono">{displayPath(job.path)}</span>{!running && <Button variant="ghost" size="sm" className="h-6 text-xs ml-1" onClick={() => files.reveal(job.path)}>Show in folder</Button>}{job.unreadBytes > 0 && <span className="block font-mono text-muted-foreground">{displayPath(job.unreadPath)}</span>}</Field>
              <Field label="Status">
                {running ? <span className="flex items-center gap-1"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Running</span>
                  : job.finishedAt ? <span className="flex items-center gap-1 text-green-600"><CheckCircle2 className="w-3.5 h-3.5" /> Finished {new Date(job.finishedAt).toLocaleString()}</span>
                  : <span className="text-amber-600">Paused, started {new Date(job.startedAt).toLocaleString()}</span>}
              </Field>
            </dl>
            <Progress value={pct} className="h-1.5 max-w-3xl" />
            <p className="text-xs tabular-nums">
              <strong>{job.read.toLocaleString()}</strong> of {total.toLocaleString()} records read · <strong>{job.matched.toLocaleString()}</strong> match
              {job.unread > 0 && <span className="text-amber-600"> · {job.unread.toLocaleString()} could not be read{job.unread > job.unreadWritten ? ` (first ${job.unreadWritten.toLocaleString()} listed in the -unread file)` : " (listed in the -unread file)"}</span>}
              {running && rate.perMin > 0 && <span className="text-muted-foreground"> · {Math.round(rate.perMin).toLocaleString()} records/min{eta != null ? ` · about ${fmtDuration(eta)} left` : ""}</span>}
            </p>
            {error && <p className="text-xs text-destructive">{error}</p>}
            <div className="flex items-center gap-2">
              {running && <Button variant="outline" onClick={() => abort.current?.abort()}><Pause className="w-4 h-4" /> Pause</Button>}
              {!running && !job.finishedAt && <Button onClick={() => run(job, true)}><RotateCcw className="w-4 h-4" /> Resume</Button>}
              {!running && !job.finishedAt && <Button variant="ghost" onClick={clear}><X className="w-4 h-4" /> Discard</Button>}
              {!running && job.finishedAt && <Button variant="outline" onClick={clear}><X className="w-4 h-4" /> Clear</Button>}
              {!running && <span className="text-[11px] text-muted-foreground">{job.finishedAt ? "Clear to start another run. The file stays where it was saved." : "Discard forgets this run; the file written so far stays where it was saved."}</span>}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}

const CHUNK_NOTE = "500 at a time, oldest first"

// ── Part C: add record ids from a file to a collection ───────────────────────

interface AddTarget { kind: "existing"; id: string; name: string }
interface NewTarget { kind: "new"; name: string; description: string; split: boolean; every: number }
export interface AddJob {
  environment: string
  fileKey: string
  fileName: string
  fileSize: number
  read: IdReadState
  idsRead: number
  added: number
  failed: number
  invalid: number
  target: AddTarget | NewTarget
  collections: Array<{ id: string; name: string; count: number }>
  /** The first few failure messages, for display. */
  errors: string[]
  startedAt: number
  finishedAt?: number
}

export const addJobKey = (env: string) => `additional-files.add:${env}`
const fileKeyOf = (f: File) => `${f.name}|${f.size}|${f.lastModified}`
const partName = (t: NewTarget, k: number) => (t.split ? `${t.name} (part ${k})` : t.name)

/** collections.updateRecords with retries for rate limits, server errors and network failures. */
async function addBatch(client: AprimoClient, collectionId: string, ids: string[]): Promise<string | null> {
  let last = ""
  for (let attempt = 0; attempt < 8; attempt++) {
    let r: { ok: boolean; status: number; error?: { message?: string } }
    try {
      r = await client.collections.updateRecords(collectionId, { records: { addOrUpdate: ids } })
    } catch (e) {
      last = e instanceof Error ? e.message : String(e)
      await pause(Math.min(30_000, 1000 * 2 ** attempt))
      continue
    }
    if (r.ok) return null
    last = r.error?.message ?? `Collection update failed (${r.status})`
    if (r.status === 429 || r.status >= 500 || !r.status) { await pause(Math.min(30_000, 1000 * 2 ** attempt)); continue }
    return last
  }
  return last || "Collection update failed"
}

export function AddFromFileCard(props: {
  n: number
  client: AprimoClient | null
  environment: string
  collections: CollectionInfo[] | null
  /** Shown in large mode, or whenever an unfinished job exists. */
  visible: boolean
  onCollectionCreated?: (c: CollectionInfo) => void
}) {
  const { client, environment } = props
  const [job, setJob] = useState<AddJob | null | undefined>(undefined)
  const [file, setFile] = useState<File | null>(null)
  const [target, setTarget] = useState<"existing" | "new">("new")
  const [query, setQuery] = useState("")
  const [existing, setExisting] = useState<AddTarget | null>(null)
  const [pasted, setPasted] = useState("")
  const [lookingUp, setLookingUp] = useState(false)
  const [targetError, setTargetError] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [split, setSplit] = useState(true)
  const [every, setEvery] = useState("500000")
  const [confirm, setConfirm] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const stopRef = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const rate = useRate()
  useLeaveWarning(running)

  useEffect(() => {
    if (!environment) return
    jobStore.get<AddJob>(addJobKey(environment)).then((j) => setJob(j ?? null), () => setJob(null))
  }, [environment])

  const statics = useMemo(() => {
    const q = query.trim().toLowerCase()
    const all = (props.collections ?? []).filter((c) => c.type === "Static")
    return (q ? all.filter((c) => c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q)) : all).slice(0, 50)
  }, [props.collections, query])

  const everyN = Math.floor(Number(every.replace(/[,\s]/g, "")))
  const splitValid = !split || (everyN >= 1 && Number.isFinite(everyN))
  const targetReady = target === "existing" ? !!existing : !!name.trim() && splitValid
  const unfinished = job && !job.finishedAt ? job : null
  const sameFile = !!(unfinished && file && fileKeyOf(file) === unfinished.fileKey)

  async function usePasted() {
    if (!client) return
    setTargetError(null)
    setLookingUp(true)
    try {
      const c = await lookupCollection(client, pasted)
      if (c.type !== "Static") throw new Error(`"${c.name}" is a dynamic collection. Records can only be added to a static one.`)
      setExisting({ kind: "existing", id: c.id, name: c.name })
    } catch (e) {
      setTargetError(e instanceof Error ? e.message : String(e))
    } finally {
      setLookingUp(false)
    }
  }

  async function startNew() {
    setConfirm(false)
    if (!file) return
    const t: AddTarget | NewTarget = target === "existing" ? existing! : { kind: "new", name: name.trim(), description: description.trim(), split, every: split ? everyN : 0 }
    const fresh: AddJob = {
      environment, fileKey: fileKeyOf(file), fileName: file.name, fileSize: file.size, read: startIdRead(),
      idsRead: 0, added: 0, failed: 0, invalid: 0, target: t,
      collections: t.kind === "existing" ? [{ id: t.id, name: t.name, count: 0 }] : [], errors: [], startedAt: Date.now(),
    }
    await jobStore.put(addJobKey(environment), fresh)
    setJob(fresh)
    await run(fresh, file)
  }

  async function run(start: AddJob, f: File) {
    if (!client) return
    setError(null)
    setRunning(true)
    stopRef.current = false
    rate.reset()
    let state = start
    const save = async (s: AddJob) => { state = s; await jobStore.put(addJobKey(environment), s); setJob(s) }
    try {
      const reader = new IdFileReader(fileSource(f), state.read)
      const t = state.target
      while (!stopRef.current) {
        const cur = state.collections[state.collections.length - 1]
        // A new collection is full at `every` records when splitting; the next one is created only when there are ids for it.
        const full = t.kind === "new" && (!cur || (t.split && cur.count >= t.every))
        const room = t.kind === "new" && t.split ? (full ? t.every : t.every - cur.count) : ADD_BATCH
        const batch = await reader.next(Math.min(ADD_BATCH, room))
        let cols = state.collections
        if (batch.ids.length && t.kind === "new" && full) {
          const k = cols.length + 1
          const colName = partName(t, k)
          const id = await createStaticCollection(client, colName, t.description)
          cols = [...cols, { id, name: colName, count: 0 }]
          // Saved straight away, so a resume never creates the same part twice.
          await save({ ...state, collections: cols })
          props.onCollectionCreated?.({ id, name: colName, type: "Static", description: t.description })
        }
        let { added, failed, errors } = state
        if (batch.ids.length) {
          const target = cols[cols.length - 1]
          const err = await addBatch(client, target.id, batch.ids)
          if (err) { failed += batch.ids.length; if (errors.length < 20) errors = [...errors, `${batch.ids.length} records: ${err}`] }
          else { added += batch.ids.length; cols = cols.map((c, i) => (i === cols.length - 1 ? { ...c, count: c.count + batch.ids.length } : c)) }
        }
        await save({
          ...state, collections: cols, added, failed, errors, read: batch.state,
          idsRead: state.idsRead + batch.ids.length, invalid: state.invalid + batch.invalid,
          finishedAt: batch.done ? Date.now() : undefined,
        })
        rate.add(state.idsRead)
        if (batch.done) {
          toast[state.failed ? "warning" : "success"](`${state.added.toLocaleString()} record${state.added === 1 ? "" : "s"} added${state.failed ? `, ${state.failed.toLocaleString()} failed` : ""}`)
          break
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRunning(false)
    }
  }

  async function clear() {
    stopRef.current = true
    await jobStore.remove(addJobKey(environment)).catch(() => {})
    setJob(null)
    setError(null)
  }

  if (!props.visible && !unfinished && !job) return null
  const step: StepState = job?.finishedAt ? "done" : "active"
  const pct = job && job.fileSize ? Math.min(100, (job.read.offset / job.fileSize) * 100) : 0
  const etaMs = job && running && rate.perMin > 0 && job.read.offset > 0 ? ((job.fileSize - job.read.offset) / job.read.offset) * job.idsRead / rate.perMin * 60_000 : null
  const targetLabel = (t: AddJob["target"]) => t.kind === "existing" ? `the existing collection ${t.name}` : t.split ? `new collections "${t.name} (part 1)", "(part 2)"… of up to ${t.every.toLocaleString()} records each` : `a new collection "${t.name}"`

  return (
    <Card className={`mb-6 ${stepCardClass(step)}`}>
      <CardHeader><CardTitle className="text-lg flex items-center gap-2"><StepMarker n={props.n} state={step} /> Add record IDs from a file to a collection</CardTitle></CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground max-w-3xl">Adds the record ids in a CSV to a static collection, 100 per request: the file from the step above, or any CSV with a Record ID column. The file is read a piece at a time, so its size doesn&apos;t matter, and the job resumes where it stopped. Records already in the collection stay as they are; nothing is removed.</p>

        <input ref={input} type="file" accept=".csv,.tsv,.txt" className="hidden" onChange={(e) => { setFile(e.target.files?.[0] ?? null); e.target.value = "" }} />
        <div className="flex items-center gap-2 max-w-3xl">
          {file ? (
            <div className="flex items-start gap-2 rounded-md border border-border px-3 py-2 flex-1 min-w-0">
              <FileSpreadsheet className="w-4 h-4 mt-0.5 text-muted-foreground shrink-0" />
              <div className="min-w-0 flex-1"><div className="text-sm font-medium truncate">{file.name}</div><div className="text-xs text-muted-foreground">{fmtBytes(file.size)}</div></div>
              <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => input.current?.click()} disabled={running}>Change</Button>
            </div>
          ) : (
            <Button variant="outline" onClick={() => input.current?.click()} disabled={running}><FolderOpen className="w-4 h-4" /> Choose a CSV of record ids…</Button>
          )}
        </div>

        {unfinished && (
          <div className="flex flex-col gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-4 py-3 text-xs max-w-3xl">
            <JobSummary job={unfinished} running={running} perMin={rate.perMin} etaMs={etaMs} pct={pct} targetLabel={targetLabel(unfinished.target)} />
            {error && <p className="text-destructive">{error}</p>}
            <div className="flex flex-wrap items-center gap-2">
              {running && <Button size="sm" variant="outline" onClick={() => { stopRef.current = true }}><Pause className="w-4 h-4" /> Pause</Button>}
              {!running && <Button size="sm" onClick={() => file && run(unfinished, file)} disabled={!sameFile || !client}><RotateCcw className="w-4 h-4" /> Resume</Button>}
              {!running && <Button size="sm" variant="ghost" onClick={clear}><X className="w-4 h-4" /> Discard</Button>}
              {!running && !sameFile && <span className="text-muted-foreground">{file ? <>This is a different file. Choose <strong>{unfinished.fileName}</strong> ({fmtBytes(unfinished.fileSize)}) again to resume, or Discard.</> : <>Choose <strong>{unfinished.fileName}</strong> ({fmtBytes(unfinished.fileSize)}) again to resume.</>}</span>}
            </div>
          </div>
        )}

        {job?.finishedAt && (
          <div className="flex flex-col gap-2 rounded-lg border border-border px-4 py-3 text-xs max-w-3xl">
            <JobSummary job={job} running={false} perMin={0} etaMs={null} pct={100} targetLabel={targetLabel(job.target)} />
            <div><Button size="sm" variant="outline" onClick={clear}><X className="w-4 h-4" /> Clear</Button></div>
          </div>
        )}

        {!job && (
          <>
            <div className="inline-flex self-start rounded-md border border-border p-0.5 text-xs" role="tablist">
              {([["new", "New collection"], ["existing", "Existing collection"]] as const).map(([k, l]) => (
                <button key={k} role="tab" aria-selected={target === k} onClick={() => { setTarget(k); setTargetError(null) }} className={`rounded px-3 py-1 transition-colors ${target === k ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>{l}</button>
              ))}
            </div>
            {target === "new" ? (
              <div className="flex flex-col gap-2 max-w-xl">
                <Input placeholder="Collection name, e.g. Missing 16x9 crop" value={name} onChange={(e) => setName(e.target.value)} />
                <Input placeholder="Description (optional)" value={description} onChange={(e) => setDescription(e.target.value)} />
                <label className="flex flex-wrap items-center gap-2 text-xs">
                  <input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} className="h-4 w-4 accent-[var(--primary)]" />
                  Start a new collection every
                  <Input className="h-7 w-28 text-xs tabular-nums" value={every} onChange={(e) => setEvery(e.target.value)} disabled={!split} inputMode="numeric" />
                  records
                </label>
                {split && !splitValid && <p className="text-xs text-destructive">Enter a number of records, 1 or more.</p>}
                <p className="text-[11px] text-muted-foreground">{split ? <>Creates <strong>{name.trim() || "Name"} (part 1)</strong>, then (part 2) and so on, each made only when the one before is full.</> : <>Creates one static collection owned by you.</>} Aprimo doesn&apos;t document a maximum size for a static collection; test very large ones on a sandbox first.</p>
              </div>
            ) : existing ? (
              <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2 max-w-xl">
                <div className="min-w-0 flex-1"><a href={collectionUrl(environment, existing.id)} target="_blank" rel="noopener noreferrer" className="text-sm font-medium truncate block hover:underline underline-offset-2" title="Open the collection in Aprimo">{existing.name}</a><div className="text-xs text-muted-foreground truncate font-mono">{existing.id}</div></div>
                <a href={collectionUrl(environment, existing.id)} target="_blank" rel="noopener noreferrer" className="text-muted-foreground hover:text-foreground shrink-0" title="Open the collection in Aprimo"><ExternalLink className="w-3.5 h-3.5" /></a>
                <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setExisting(null)}>Change</Button>
              </div>
            ) : (
              <div className="grid gap-4 lg:grid-cols-2">
                <div className="flex flex-col gap-2">
                  <div className="relative">
                    <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                    <Input className="pl-8" placeholder={props.collections ? "Search static collections…" : "Loading collections…"} value={query} onChange={(e) => setQuery(e.target.value)} disabled={!props.collections} />
                  </div>
                  <div className="max-h-64 overflow-y-auto divide-y divide-border rounded-md border border-border">
                    {props.collections && statics.length === 0 && <div className="text-xs text-muted-foreground px-3 py-4">No collection matches.</div>}
                    {statics.map((c) => (
                      <button key={c.id} onClick={() => setExisting({ kind: "existing", id: c.id, name: c.name })} className="w-full text-left px-3 py-2 hover:bg-muted/60 flex items-center gap-2">
                        <span className="min-w-0 flex-1"><span className="block text-sm truncate">{c.name}</span>{c.description && <span className="block text-[11px] text-muted-foreground truncate">{c.description}</span>}</span>
                        <Badge variant="outline" className="text-[10px] shrink-0">{c.type}</Badge>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex flex-col gap-2">
                  <label className="text-xs text-muted-foreground">…or paste a collection id</label>
                  <div className="flex gap-2">
                    <Input className="font-mono text-xs" placeholder="e.g. 3f2a9c1e-…" value={pasted} onChange={(e) => { setPasted(e.target.value); setTargetError(null) }} />
                    <Button variant="outline" onClick={usePasted} disabled={lookingUp || !pasted.trim()}>{lookingUp ? <Loader2 className="w-4 h-4 animate-spin" /> : "Use"}</Button>
                  </div>
                </div>
              </div>
            )}
            {targetError && <p className="text-xs text-destructive">{targetError}</p>}
            {error && <p className="text-xs text-destructive">{error}</p>}
            <div>
              <Button onClick={() => setConfirm(true)} disabled={!file || !targetReady || !client || job === undefined}>
                {target === "new" ? <><FolderPlus className="w-4 h-4" /> Create and add</> : <><ListPlus className="w-4 h-4" /> Add to collection</>}
              </Button>
            </div>
          </>
        )}

        <Dialog open={confirm} onOpenChange={setConfirm}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Add the record ids in {file?.name} to {target === "new" ? "a new collection" : "the collection"}?</DialogTitle>
              <DialogDescription asChild>
                <div className="space-y-2 text-sm">
                  <p>Reads <strong>{file?.name}</strong> ({file ? fmtBytes(file.size) : ""}) and adds every record id in it to {target === "existing" ? <><strong>{existing?.name}</strong></> : split ? <>new static collections <strong>{name.trim()} (part 1)</strong>, (part 2)… of up to {everyN.toLocaleString()} records each</> : <>a new static collection <strong>{name.trim()}</strong></>} on <span className="font-mono">{environment}</span>.</p>
                  <p>The records themselves aren&apos;t changed, and nothing already in a collection is removed. To undo, remove the records from the collection in Aprimo.</p>
                </div>
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirm(false)}>Cancel</Button>
              <Button onClick={startNew}>{target === "new" ? <FolderPlus className="w-4 h-4" /> : <ListPlus className="w-4 h-4" />} Yes, add them</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  )
}

function JobSummary({ job, running, perMin, etaMs, pct, targetLabel }: { job: AddJob; running: boolean; perMin: number; etaMs: number | null; pct: number; targetLabel: string }) {
  return (
    <>
      <div className="font-medium">
        {running ? <Loader2 className="inline w-3.5 h-3.5 mr-1 -mt-0.5 animate-spin" /> : job.finishedAt ? <CheckCircle2 className="inline w-3.5 h-3.5 mr-1 -mt-0.5 text-green-600" /> : <AlertCircle className="inline w-3.5 h-3.5 mr-1 -mt-0.5 text-amber-600" />}
        {running ? "Adding" : job.finishedAt ? "Finished" : "Paused"}: {job.fileName} → {targetLabel} on <span className="font-mono">{job.environment}</span>
      </div>
      <Progress value={pct} className="h-1.5" />
      <div className="tabular-nums">
        <strong>{job.added.toLocaleString()}</strong> added of {job.idsRead.toLocaleString()} ids read · {pct.toFixed(0)}% of the file
        {job.failed > 0 && <span className="text-destructive"> · {job.failed.toLocaleString()} failed</span>}
        {job.invalid > 0 && <span className="text-amber-600"> · {job.invalid.toLocaleString()} values skipped (not a record id)</span>}
        {running && perMin > 0 && <span className="text-muted-foreground"> · {Math.round(perMin).toLocaleString()} ids/min{etaMs != null ? ` · about ${fmtDuration(etaMs)} left` : ""}</span>}
      </div>
      {job.collections.length > 0 && (
        <ul className="list-disc pl-4">
          {job.collections.map((c) => (
            <li key={c.id}>
              <a href={collectionUrl(job.environment, c.id)} target="_blank" rel="noopener noreferrer" className="font-semibold underline underline-offset-2" title="Open the collection in Aprimo">{c.name}</a>
              <ExternalLink className="inline w-3 h-3 ml-0.5 -mt-0.5 text-muted-foreground" />: {c.count.toLocaleString()} record{c.count === 1 ? "" : "s"} <span className="font-mono text-muted-foreground">{c.id}</span>
            </li>
          ))}
        </ul>
      )}
      {job.errors.length > 0 && <details className="text-destructive"><summary className="cursor-pointer">Failures</summary><ul className="list-disc pl-4">{job.errors.map((e, i) => <li key={i}>{e}</li>)}</ul></details>}
    </>
  )
}
