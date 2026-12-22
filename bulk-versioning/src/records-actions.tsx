import { useEffect, useMemo, useRef, useState } from "react"
import { Loader2, Pause, RotateCcw, X, CheckCircle2, AlertCircle, FolderOpen, FileSpreadsheet, ListPlus, FolderPlus, ExternalLink, Tag, Download, Copy, Search, Eraser, Wrench } from "lucide-react"
import type { createClient } from "aprimo-js"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { toast } from "sonner"
import { type Api, type LanguageInfo, loadLanguages, apiCall } from "@/lib/metadata-export"
import type { CollectionInfo } from "@/lib/rendition-cleanup"
import { jobStore } from "@/lib/job-store"
import { countSource } from "@/lib/large-find"
import { type IdReadState, IdFileReader, fileSource, startIdRead, countIdsInFile } from "@/lib/id-file-reader"
import { lookupCollection, collectionUrl } from "@/lib/file-finder"
import { type FillState, type FillBase, COLLECTION_MAX, ADD_BATCH, CollectionFiller, newFill, describePlan, collectionIds, partName } from "@/lib/collection-parts"
import { type TagField, type TagSpec, type TagMode, TAG_BATCH, loadTagFields, tagBatch, describeTag, tagSearch, assetStudioSearch, assetStudioSearchUrl, sampleExisting } from "@/lib/record-tags"
import { useClassificationSource } from "@/components/classification-source"
import { StepMarker, stepCardClass, type StepState } from "@/rendition-cleanup"
import { CollectionPicker } from "@/components/collection-picker"
import { RefreshButton, countNew } from "@/components/refresh-button"
import { type PresetList, loadRenditionPresets, loadCropPresets, cropDefinition } from "@/lib/presets"
import { type MaintenanceOp, type SubmittedJob, type PublicLinkPresetType, type JobType, typeNotSupported, JOB_SIZE, createBulkJob, storedPresetCount, CROP_FORMATS, type CropFormat, readJob, jobFailures, jobDone, refused, tagActions, opActions, describeOp } from "@/lib/maintenance-jobs"

// Additional Files › Find records, the last step: what to do with the records found.
//  - Add to a collection: static collections of at most 5,000 records (Aprimo's limit), in numbered parts when
//    there are more (lib/collection-parts.ts).
//  - Tag records: set a value in a field, or add a classification, so one DAM search finds them again, e.g. to run a
//    maintenance job on them; and remove that tag again (lib/record-tags.ts).
//  - Run a maintenance job: create preset crops, renditions or public links (or delete public links) on the records.
//  - Export CSV (normal finds only; a large find's file already is one).
// Tags and maintenance jobs go to Aprimo as bulk maintenance jobs of up to 500 records (lib/maintenance-jobs.ts),
// which Aprimo runs on its own queue; the card sends them, then follows them to the end. If Aprimo refuses a bulk
// tag job, tagging falls back to one record update at a time (lib/record-tags.ts).
// The records come either from the find on this page (their ids are saved with the job, so it resumes even after a
// reload) or from a CSV of record ids, read a slice at a time (choose the same file again to resume). Every job
// saves its resume point after each request of 100 records.

type AprimoClient = ReturnType<typeof createClient>

export type RecordsInput = { kind: "ids"; ids: string[]; label: string } | { kind: "file" }
type JobInput = { kind: "blob"; blob: Blob; label: string } | { kind: "file"; fileKey: string; fileName: string; fileSize: number }
interface JobBase {
  environment: string
  input: JobInput
  read: IdReadState
  /** Record ids in the input, when known (counted before the start). */
  total: number | null
  idsRead: number
  invalid: number
  failed: number
  /** The first few failure messages, for display. */
  errors: string[]
  startedAt: number
  finishedAt?: number
}
export interface CollectionJob extends JobBase { kind: "collection"; fill: FillState; added: number; already: number }
/** A run that sends bulk maintenance jobs: the jobs sent so far, and whether every record has been sent. */
interface JobsState {
  jobs?: SubmittedJob[]
  /** Every record has been sent in a job; what's left is following the jobs to the end. */
  submitted?: boolean
  /** The maintenance job type in use ("Record" unless Aprimo said it doesn't support the action), and those tried. */
  jobType?: JobType
  triedTypes?: JobType[]
}
export interface TagJob extends JobBase, JobsState {
  kind: "tag"; tag: TagSpec; mode: TagMode; changed: number; unchanged: number; replaced: number
  /** "bulk": maintenance jobs; "records" (or unset, before 0.17.2): one update per record. */
  method?: "bulk" | "records"
  /** Why a bulk run went over to one record at a time. */
  fallback?: string
}
export interface MaintJob extends JobBase, JobsState { kind: "maintenance"; op: MaintenanceOp; changed: number }
type Job = CollectionJob | TagJob | MaintJob
type Kind = Job["kind"]

const KEY: Record<Kind, [string, string]> = { collection: ["add", "add-matches"], tag: ["tag", "tag-matches"], maintenance: ["maint", "maint-matches"] }
/** Where a tool keeps its runs: "<prefix>.<kind>:<environment>", one per kind and per input (file or ids). */
const jobKey = (prefix: string, kind: Kind, env: string, from: "file" | "ids") => `${prefix}.${KEY[kind][from === "file" ? 0 : 1]}:${env}`
const usesJobs = (j: Job): boolean => j.kind === "maintenance" || (j.kind === "tag" && j.method === "bulk")
const asBulk = (j: Job) => j as TagJob | MaintJob
const KINDS: Kind[] = ["collection", "tag", "maintenance"]
const fileKeyOf = (f: File) => `${f.name}|${f.size}|${f.lastModified}`
/** A maintenance job's page in the DAM (System › Jobs), e.g. https://ps3.dam.aprimo.com/System/Jobs/~c748761e…. */
const jobUrl = (environment: string, id: string) => `https://${environment}.dam.aprimo.com/System/Jobs/~${id.replace(/[-{}]/g, "").toLowerCase()}`
const idsBlob = (ids: string[]) => new Blob([`record_id\r\n${ids.join("\r\n")}\r\n`], { type: "text/csv" })
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`

/** How often a bulk run checks its jobs, and how many it asks about each time. */
const JOB_POLL_MS = 5_000
const POLL_PER_ROUND = 4

const fmtDuration = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : n < 1 << 30 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${(n / (1 << 30)).toFixed(2)} GB`)

/** A job saved by the add-from-file card before 0.17 (collections only): the same job in today's shape. */
function migrate(raw: unknown): Job | null {
  const j = raw as Record<string, any> | undefined
  if (!j) return null
  if (j.kind === "collection" || j.kind === "tag" || j.kind === "maintenance") return j as Job
  if (!j.target || !j.read) return null
  const t = j.target
  const base: FillBase = t.kind === "existing" ? { kind: "existing", id: t.id, name: t.name } : { kind: "new", name: t.name, description: t.description ?? "" }
  return {
    kind: "collection", environment: j.environment, input: { kind: "file", fileKey: j.fileKey, fileName: j.fileName, fileSize: j.fileSize },
    read: j.read, total: null, idsRead: j.idsRead ?? 0, invalid: j.invalid ?? 0, failed: j.failed ?? 0, errors: j.errors ?? [],
    startedAt: j.startedAt ?? Date.now(), finishedAt: j.finishedAt, added: j.added ?? 0, already: 0,
    fill: {
      base, perPart: Math.min(COLLECTION_MAX, t.split && t.every > 0 ? t.every : COLLECTION_MAX), numbered: !!t.split,
      parts: (j.collections ?? []).map((c: { id: string; name: string; count: number }) => ({ id: c.id, name: c.name, added: c.count, size: c.count })),
    },
  }
}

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

function useLeaveWarning(active: boolean) {
  useEffect(() => {
    if (!active) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = "" }
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [active])
}

const countIds = countIdsInFile

async function firstIds(f: Blob, n: number): Promise<string[]> {
  return (await new IdFileReader(fileSource(f), startIdRead()).next(n)).ids
}

export function RecordsActions(props: {
  n: number
  title: string
  intro: React.ReactNode
  client: AprimoClient | null
  api: Api
  environment: string
  collections: CollectionInfo[] | null
  onCollectionCreated?: (c: CollectionInfo) => void
  /** Reads the collections again; returns how many are new. */
  onRefreshCollections?: () => Promise<number>
  input: RecordsInput
  /** No records to act on yet (the card still shows a saved job). */
  locked?: boolean
  lockedNote?: string
  /** Offers an Export CSV tab; `note` describes the file. */
  csv?: { count: number; onExport: () => void; note?: string }
  /** A suggested tag value, e.g. "Missing Crop · 2026-12-01". */
  suggestedTag: string
  /** Hide the card unless a job is saved. */
  visible: boolean
  /** Saved runs live under this prefix (one tool's runs don't show in another). Default "additional-files". */
  jobPrefix?: string
  /** Runs saved under this prefix are moved to jobPrefix when found (file runs only), e.g. after a card moved tools. */
  legacyPrefix?: string
  /** A file handed over from another tool, chosen as if picked here. */
  initialFile?: File | null
  /** Shown before a file is chosen, e.g. where the file handed over from another tool was saved. */
  fileHint?: React.ReactNode
  /** The page chooses the file (initialFile) itself: no picker here. */
  hideFilePicker?: boolean
}) {
  const { client, api, environment, input } = props
  const from = input.kind
  const prefix = props.jobPrefix ?? "additional-files"
  const [tab, setTab] = useState<Kind | "csv">("collection")
  const [file, setFile] = useState<File | null>(null)
  const [fileCount, setFileCount] = useState<{ ids: number; invalid: number } | "counting" | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const [jobs, setJobs] = useState<Partial<Record<Kind, Job | null>>>({})
  const [running, setRunning] = useState<Kind | null>(null)
  const [runError, setRunError] = useState<string | null>(null)
  const stopRef = useRef(false)
  const rate = useRate()
  useLeaveWarning(!!running)

  useEffect(() => {
    if (!environment) return
    let cancelled = false
    setJobs({})
    for (const kind of KINDS) {
      ;(async () => {
        let j = await jobStore.get(jobKey(prefix, kind, environment, from))
        // A run saved by the tool this card used to live in: move it here.
        if (!j && props.legacyPrefix && from === "file") {
          const old = jobKey(props.legacyPrefix, kind, environment, from)
          j = await jobStore.get(old)
          if (j) { await jobStore.put(jobKey(prefix, kind, environment, from), j); await jobStore.remove(old) }
        }
        return j
      })().then(
        (j) => !cancelled && setJobs((prev) => ({ ...prev, [kind]: migrate(j) })),
        () => !cancelled && setJobs((prev) => ({ ...prev, [kind]: null })),
      )
    }
    return () => { cancelled = true }
  }, [environment, from, prefix]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (props.initialFile) chooseFile(props.initialFile) }, [props.initialFile]) // eslint-disable-line react-hooks/exhaustive-deps

  // A saved job decides the tab shown first.
  const loaded = KINDS.every((k) => jobs[k] !== undefined)
  const pickedTab = useRef(false)
  useEffect(() => {
    if (!loaded || pickedTab.current) return
    pickedTab.current = true
    // An unfinished run first, then any saved one.
    const pick = KINDS.find((k) => jobs[k] && !jobs[k]!.finishedAt) ?? KINDS.find((k) => jobs[k])
    if (pick) setTab(pick)
  }, [loaded]) // eslint-disable-line react-hooks/exhaustive-deps

  async function chooseFile(f: File | null) {
    setFile(f)
    setFileCount(null)
    if (!f) return
    setFileCount("counting")
    try { setFileCount(await countIds(f)) } catch (e) { setFileCount(null); toast.error(e instanceof Error ? e.message : String(e)) }
  }

  /** The ids to act on now: this page's matches, or the chosen file. */
  const total = input.kind === "ids" ? input.ids.length : fileCount && fileCount !== "counting" ? fileCount.ids : null
  const freshInput = (): { input: JobInput; blob: Blob } | null => {
    if (input.kind === "ids") {
      const blob = idsBlob(input.ids)
      return { input: { kind: "blob", blob, label: input.label }, blob }
    }
    if (!file) return null
    return { input: { kind: "file", fileKey: fileKeyOf(file), fileName: file.name, fileSize: file.size }, blob: file }
  }
  const blobOf = (j: Job): Blob | null => (j.input.kind === "blob" ? j.input.blob : file && fileKeyOf(file) === j.input.fileKey ? file : null)

  async function store(j: Job) {
    await jobStore.put(jobKey(prefix, j.kind, environment, from), j)
    setJobs((prev) => ({ ...prev, [j.kind]: j }))
  }
  async function clear(kind: Kind) {
    if (running === kind) stopRef.current = true
    await jobStore.remove(jobKey(prefix, kind, environment, from)).catch(() => {})
    setJobs((prev) => ({ ...prev, [kind]: null }))
    setRunError(null)
  }

  /** Runs (or resumes) a job to the end, Pause, or an error. */
  async function run(start: Job) {
    if (!client) return
    const blob = blobOf(start)
    if (!blob) return
    setRunError(null)
    setRunning(start.kind)
    stopRef.current = false
    rate.reset()
    // Nothing sent yet (a new run, or one Aprimo refused): start again from the default job type and preset form.
    if (usesJobs(start) && !asBulk(start).jobs?.length) {
      const b = asBulk(start)
      start = { ...b, jobType: undefined, triedTypes: [] } as Job
    }
    let cur: Job = start
    const save = async (j: Job) => { cur = j; await store(j) }
    try {
      let reader = new IdFileReader(fileSource(blob), cur.read)
      const filler = cur.kind === "collection"
        ? new CollectionFiller(client, cur.fill, (fill) => save({ ...(cur as CollectionJob), fill }), (c) => props.onCollectionCreated?.({ ...c, type: "Static" }))
        : null
      while (!stopRef.current) {
        // Bulk runs, once everything is sent: follow the jobs until Aprimo has finished them all.
        if (usesJobs(cur) && asBulk(cur).submitted) {
          const next = await followJobs(asBulk(cur))
          await save(next)
          if (next.finishedAt) { finishedToast(next); break }
          await pauseUnlessStopped(JOB_POLL_MS)
          continue
        }
        const bulk = usesJobs(cur)
        const batch = await reader.next(cur.kind === "collection" ? ADD_BATCH : bulk ? JOB_SIZE : TAG_BATCH)
        const common = { read: batch.state, idsRead: cur.idsRead + batch.ids.length, invalid: cur.invalid + batch.invalid }
        if (bulk) {
          const bj = asBulk(cur)
          let id: string | null = null
          if (batch.ids.length) {
            const actions = bj.kind === "tag" ? tagActions(bj.tag, bj.mode) : opActions(bj.op)
            const title = `Aprimo Builder Tools: ${bj.kind === "tag" ? `${bj.mode === "add" ? "tag" : "untag"} ${describeTag(bj.tag)}` : describeOp(bj.op)}`
            const type: JobType = bj.jobType ?? "Record"
            try {
              id = await createBulkJob(api, batch.ids, actions, title, type)
            } catch (e) {
              // This job type doesn't take the action: try the other type once, from the same place in the list.
              const other: JobType = type === "Record" ? "BulkRecord" : "Record"
              if (refused(e) && typeNotSupported(e) && !bj.jobs?.length && !(bj.triedTypes ?? []).includes(other)) {
                await save({ ...bj, jobType: other, triedTypes: [...(bj.triedTypes ?? []), type] })
                reader = new IdFileReader(fileSource(blob), cur.read)
                continue
              }
              // Aprimo won't take a bulk tag job (no right to create maintenance jobs, an action it doesn't know):
              // tag one record at a time instead, from the same place in the list.
              if (bj.kind === "tag" && refused(e) && !bj.jobs?.length) {
                await save({ ...bj, method: "records", fallback: e instanceof Error ? e.message : String(e) })
                reader = new IdFileReader(fileSource(blob), cur.read)
                continue
              }
              throw e
            }
          }
          const jobs = id ? [...(bj.jobs ?? []), { id, count: batch.ids.length, status: "Queued", failed: 0 }] : bj.jobs ?? []
          await save({ ...bj, ...common, jobs, submitted: batch.done })
          // The first crop job: read it back. If Aprimo kept none of the presets it makes crops of its own choosing, so stop before sending more.
          if (id && bj.kind === "maintenance" && bj.op.action === "CreatePresetCrops" && !bj.jobs?.length) {
            const kept = await storedPresetCount(api, id)
            if (kept === 0) throw new Error("Aprimo stored an empty preset list for the first job, so it created crops of its own choosing. No further jobs were sent. Check that first job's records in the DAM.")
          }
        } else if (cur.kind === "collection" && filler) {
          const o = batch.ids.length ? await filler.add(batch.ids) : { added: 0, already: 0, failed: 0, errors: [] }
          await save({ ...cur, ...common, finishedAt: batch.done ? Date.now() : undefined, fill: filler.state, added: cur.added + o.added, already: cur.already + o.already, failed: cur.failed + o.failed, errors: [...cur.errors, ...o.errors].slice(0, 20) })
        } else if (cur.kind === "tag") {
          const o = batch.ids.length ? await tagBatch(client, api, batch.ids, cur.tag, cur.mode) : { changed: 0, unchanged: 0, replaced: 0, failed: 0, errors: [] }
          await save({ ...cur, ...common, finishedAt: batch.done ? Date.now() : undefined, changed: cur.changed + o.changed, unchanged: cur.unchanged + o.unchanged, replaced: cur.replaced + o.replaced, failed: cur.failed + o.failed, errors: [...cur.errors, ...o.errors].slice(0, 20) })
        }
        rate.add(cur.idsRead)
        if (cur.finishedAt) { finishedToast(cur); break }
      }
    } catch (e) {
      setRunError(e instanceof Error ? e.message : String(e))
    } finally {
      setRunning(null)
    }
  }

  /** Reads the status of the oldest unfinished jobs (a few per round, to stay well inside the rate limit). */
  async function followJobs(j: TagJob | MaintJob): Promise<Job> {
    const jobs = [...(j.jobs ?? [])]
    let asked = 0
    for (let i = 0; i < jobs.length && asked < POLL_PER_ROUND; i++) {
      if (jobDone(jobs[i])) continue
      asked++
      const now = await readJob(api, jobs[i].id)
      // A failed or cancelled job counts all its records as failed; a partly failed one counts its failed targets.
      const failed = now.status === "Failed" || now.status === "Cancelled" ? jobs[i].count : Math.min(jobs[i].count, now.failed)
      jobs[i] = { ...jobs[i], ...now, failed }
    }
    const failed = jobs.reduce((n, x) => n + x.failed, 0)
    const doneCount = jobs.filter(jobDone).reduce((n, x) => n + x.count - x.failed, 0)
    const next = { ...j, jobs, failed, changed: doneCount }
    if (!jobs.every(jobDone)) return next
    // All finished: collect a few failure messages to show.
    const errors: string[] = []
    for (const x of jobs.filter((y) => y.failed > 0).slice(0, 4)) {
      const details = await jobFailures(api, x.id, 3)
      errors.push(...(details.length ? details : [`Job ${x.id}: ${x.status}${x.message ? ` (${x.message})` : ""}`]))
    }
    return { ...next, errors: errors.slice(0, 20), finishedAt: Date.now() }
  }

  async function pauseUnlessStopped(ms: number) {
    for (let t = 0; t < ms && !stopRef.current; t += 250) await new Promise((r) => setTimeout(r, 250))
  }

  function finishedToast(j: Job) {
    if (j.kind === "collection") toast[j.failed ? "warning" : "success"](`${plural(j.added, "record")} added${j.failed ? `, ${j.failed.toLocaleString()} failed` : ""}`)
    else if (j.kind === "tag") toast[j.failed ? "warning" : "success"](`${plural(j.changed, "record")} ${j.mode === "add" ? "tagged" : "untagged"}${j.failed ? `, ${j.failed.toLocaleString()} failed` : ""}`)
    else toast[j.failed ? "warning" : "success"](`${describeOp(j.op)}: ${plural(j.changed, "record")} done${j.failed ? `, ${j.failed.toLocaleString()} failed` : ""}`)
  }

  async function start(make: (base: Omit<JobBase, "input">, input: JobInput) => Job) {
    const fresh = freshInput()
    if (!fresh) return
    const base = { environment, read: startIdRead(), total, idsRead: 0, invalid: 0, failed: 0, errors: [], startedAt: Date.now() }
    const job = make(base, fresh.input)
    await store(job)
    await run(job)
  }

  const anyJob = KINDS.some((k) => !!jobs[k])
  if (!props.visible && !anyJob) return null
  const job = tab === "csv" ? null : jobs[tab]
  const step: StepState = props.locked && !anyJob ? "locked" : job?.finishedAt && !job.failed ? "done" : "active"
  const tabs: Array<[Kind | "csv", string]> = [["collection", "Add to a collection"], ["tag", "Tag records"], ["maintenance", "Run a maintenance job"], ...(props.csv ? [["csv", "Export CSV"] as [Kind | "csv", string]] : [])]
  const hasInput = input.kind === "ids" ? input.ids.length > 0 : !!file && typeof fileCount === "object" && !!fileCount?.ids
  const shared = { client, api, environment, total, hasInput: hasInput && !props.locked, busy: !!running, onStart: start }

  return (
    <Card className={`mb-6 ${stepCardClass(step)}`} aria-disabled={step === "locked"}>
      <CardHeader>
        <CardTitle className="text-lg flex items-center gap-2"><StepMarker n={props.n} state={step} /> {props.title}{step === "locked" && props.lockedNote && <span className="text-xs font-normal text-muted-foreground">{props.lockedNote}</span>}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="text-sm text-muted-foreground max-w-3xl">{props.intro}</div>

        {input.kind === "file" && !props.hideFilePicker && (
          <>
            <input ref={fileInput} type="file" accept=".csv,.tsv,.txt" className="hidden" onChange={(e) => { chooseFile(e.target.files?.[0] ?? null); e.target.value = "" }} />
            <div className="flex items-center gap-2 max-w-3xl">
              {file ? (
                <div className="flex items-start gap-2 rounded-md border border-border px-3 py-2 flex-1 min-w-0">
                  <FileSpreadsheet className="w-4 h-4 mt-0.5 text-muted-foreground shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium truncate">{file.name}</div>
                    <div className="text-xs text-muted-foreground">
                      {fmtBytes(file.size)} · {fileCount === "counting" ? <><Loader2 className="inline w-3 h-3 animate-spin" /> counting record ids…</> : fileCount ? <>{plural(fileCount.ids, "record id")}{fileCount.invalid ? `, ${fileCount.invalid.toLocaleString()} other values skipped` : ""}</> : null}
                    </div>
                  </div>
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => fileInput.current?.click()} disabled={!!running}>Change</Button>
                </div>
              ) : (
                <Button variant="outline" onClick={() => fileInput.current?.click()} disabled={!!running}><FolderOpen className="w-4 h-4" /> Choose a CSV of record ids…</Button>
              )}
            </div>
            {!file && props.fileHint && <div className="text-xs text-muted-foreground max-w-3xl">{props.fileHint}</div>}
          </>
        )}

        <div className="inline-flex self-start rounded-md border border-border p-0.5 text-xs" role="tablist">
          {tabs.map(([k, l]) => (
            <button key={k} role="tab" aria-selected={tab === k} onClick={() => { setTab(k); setRunError(null) }} className={`rounded px-3 py-1 transition-colors inline-flex items-center gap-1 ${tab === k ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>
              {l}{k !== "csv" && jobs[k] && !jobs[k]!.finishedAt && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" title="A run is paused here" />}
            </button>
          ))}
        </div>

        {tab === "csv" && props.csv && (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-muted-foreground max-w-3xl">{props.csv.note ?? "One row per matching record: id, title, master file, the matching additional files and a link to the record. The file works as the input for other tools too, such as Bulk Record Actions."}</p>
            <div><Button variant="outline" onClick={props.csv.onExport} disabled={!props.csv.count || !!running}><Download className="w-4 h-4" /> Export {props.csv.count.toLocaleString()} to CSV</Button></div>
          </div>
        )}

        {tab !== "csv" && job && (
          <JobPanel
            job={job}
            running={running === job.kind}
            perMin={rate.perMin}
            canResume={!!blobOf(job) && !!client && !running}
            error={running ? null : runError}
            api={api}
            onPause={() => { stopRef.current = true }}
            onResume={() => run(job)}
            onClear={() => clear(job.kind)}
            onRemoveTag={job.kind === "tag" && job.mode === "add" && blobOf(job) ? () => {
              // The same records again, from the start, taking the tag off.
              const again: TagJob = { ...job, mode: "remove", read: startIdRead(), idsRead: 0, invalid: 0, failed: 0, errors: [], changed: 0, unchanged: 0, replaced: 0, startedAt: Date.now(), finishedAt: undefined, jobs: [], submitted: false }
              store(again).then(() => run(again))
            } : undefined}
          />
        )}

        {tab === "collection" && !job && loaded && <CollectionForm {...shared} collections={props.collections} onRefresh={props.onRefreshCollections} ids={input.kind === "ids" ? input.ids : null} />}
        {tab === "maintenance" && !job && loaded && <MaintenanceForm {...shared} />}
        {tab === "tag" && !job && loaded && <TagForm {...shared} suggested={props.suggestedTag} sampleIds={async () => { const f = freshInput(); return f ? firstIds(f.blob, 25) : [] }} />}
      </CardContent>
    </Card>
  )
}

// ── Running / finished job ─────────────────────────────────────────────────────

/** Read any maintenance job by its id or its System › Jobs link, e.g. one started in the DAM, to compare with what this tool sends. */
function JobLookup({ api }: { api: Api }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState("")
  const id = (text.match(/[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] ?? "").replace(/-/g, "").toLowerCase()
  return (
    <div className="text-xs">
      <button className="text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => setOpen((v) => !v)}>{open ? "Hide job lookup" : "Look up a job"}</button>
      {open && (
        <div className="mt-1 flex flex-col gap-1">
          <Input className="h-8 text-xs max-w-md" placeholder="Job id or System › Jobs link" value={text} onChange={(e) => setText(e.target.value)} />
          {id && <div key={id}><JobRecord api={api} id={id} /></div>}
        </div>
      )}
    </div>
  )
}

/** What Aprimo stored for a job (its actions and the parameters it was given), to compare with what was meant to be sent. */
function JobRecord({ api, id }: { api: Api; id: string }) {
  const [text, setText] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  async function show() {
    if (text != null) { setText(null); return }
    setBusy(true)
    try {
      const j = await apiCall(api, "GET", `maintenancejob/${id}`)
      const { _links, _embedded, ...rest } = (j ?? {}) as Record<string, unknown>
      void _links; void _embedded
      setText(JSON.stringify(rest, null, 2))
    } catch (e) {
      setText(`Couldn't read the job: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button className="ml-2 text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={show} disabled={busy}>{busy ? "Reading…" : text != null ? "Hide what Aprimo recorded" : "What Aprimo recorded"}</button>
      {text != null && (
        <div className="mt-1 flex flex-col gap-1">
          <pre className="max-h-64 overflow-auto rounded-md border border-border bg-muted/40 p-2 text-[11px] leading-snug whitespace-pre-wrap">{text}</pre>
          <button className="self-start text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => navigator.clipboard.writeText(text).then(() => toast.success("Copied"))}>Copy</button>
        </div>
      )}
    </>
  )
}

function JobPanel({ job, running, perMin, canResume, error, api, onPause, onResume, onClear, onRemoveTag }: {
  job: Job; running: boolean; perMin: number; canResume: boolean; error: string | null; api: Api
  onPause: () => void; onResume: () => void; onClear: () => void; onRemoveTag?: () => void
}) {
  const size = job.input.kind === "blob" ? job.input.blob.size : job.input.fileSize
  const bulk = usesJobs(job)
  const sentJobs = bulk ? asBulk(job).jobs ?? [] : []
  const sent = sentJobs.reduce((n, x) => n + x.count, 0)
  const doneJobs = sentJobs.filter(jobDone)
  const doneRecords = doneJobs.reduce((n, x) => n + x.count, 0)
  const all = job.total ?? (bulk && asBulk(job).submitted ? sent : job.idsRead)
  const pct = job.finishedAt ? 100 : bulk ? (all ? Math.min(100, (doneRecords / all) * 100) : 0) : size ? Math.min(100, (job.read.offset / size) * 100) : 0
  const etaMs = !bulk && running && perMin > 0 && job.read.offset > 0 ? ((size - job.read.offset) / job.read.offset) * job.idsRead / perMin * 60_000 : null
  const inputName = job.input.kind === "blob" ? job.input.label : job.input.fileName
  const finished = !!job.finishedAt
  const tone = finished ? (job.failed ? "border-amber-500/50 bg-amber-500/10" : "border-border") : "border-amber-500/50 bg-amber-500/10"
  const what = job.kind === "collection"
    ? (job.fill.base.kind === "existing" ? `the collection ${job.fill.base.name}` : job.fill.numbered ? `new collections "${partName(job.fill, 1)}"…` : `a new collection "${job.fill.base.name}"`)
    : job.kind === "tag" ? `${job.mode === "add" ? "tag" : "remove the tag"} ${describeTag(job.tag)}` : describeOp(job.op)
  const verb = running
    ? (bulk ? (asBulk(job).submitted ? "Aprimo is running the jobs" : "Sending to Aprimo") : job.kind === "collection" ? "Adding" : job.kind === "tag" && job.mode === "add" ? "Tagging" : "Removing tag")
    : finished ? (job.failed ? "Finished with failures" : "Finished") : "Paused"
  const Icon = running ? Loader2 : finished && !job.failed ? CheckCircle2 : AlertCircle

  return (
    <div className={`flex flex-col gap-2 rounded-lg border px-4 py-3 text-xs max-w-3xl ${tone}`}>
      <div className="font-medium">
        <Icon className={`inline w-3.5 h-3.5 mr-1 -mt-0.5 ${running ? "animate-spin" : finished && !job.failed ? "text-green-600" : "text-amber-600"}`} />
        {verb}: {inputName} → {what} on <span className="font-mono">{job.environment}</span>
      </div>
      <Progress value={pct} className="h-1.5" />
      {bulk ? (
        <div className="tabular-nums">
          <strong>{(doneRecords - job.failed).toLocaleString()}</strong> {job.kind === "tag" ? (job.mode === "add" ? "tagged" : "untagged") : "done"}
          {" "}· {sent.toLocaleString()}{all ? ` of ${all.toLocaleString()}` : ""} records sent in {plural(sentJobs.length, "job")} · {doneJobs.length.toLocaleString()} of {sentJobs.length.toLocaleString()} jobs finished
          {job.failed > 0 && <span className="text-destructive"> · {job.failed.toLocaleString()} failed</span>}
          {job.invalid > 0 && <span className="text-amber-600"> · {job.invalid.toLocaleString()} values skipped (not a record id)</span>}
        </div>
      ) : <div className="tabular-nums">
        {job.kind === "collection"
          ? <><strong>{job.added.toLocaleString()}</strong> added{job.already > 0 && <> · {job.already.toLocaleString()} already in the collection</>}</>
          : job.kind === "tag" && <><strong>{job.changed.toLocaleString()}</strong> {job.mode === "add" ? "tagged" : "untagged"}{job.unchanged > 0 && <> · {job.unchanged.toLocaleString()} {job.mode === "add" ? "already had the tag" : "didn't have it"}</>}{job.replaced > 0 && <span className="text-amber-600"> · {job.replaced.toLocaleString()} had another value, now replaced</span>}</>}
        {" "}of {job.idsRead.toLocaleString()}{job.total ? ` / ${job.total.toLocaleString()}` : ""} ids · {pct.toFixed(0)}%
        {job.failed > 0 && <span className="text-destructive"> · {job.failed.toLocaleString()} failed</span>}
        {job.invalid > 0 && <span className="text-amber-600"> · {job.invalid.toLocaleString()} values skipped (not a record id)</span>}
        {running && perMin > 0 && <span className="text-muted-foreground"> · {Math.round(perMin).toLocaleString()}/min{etaMs != null ? ` · about ${fmtDuration(etaMs)} left` : ""}</span>}
      </div>}
      {bulk && !finished && <p className="text-muted-foreground">Aprimo runs these as maintenance jobs on its own queue. Pause, or closing this page, only stops the sending and the progress checks: jobs already sent carry on. They also show in Job Log Search.</p>}
      {job.kind === "tag" && job.fallback && <p className="text-amber-700 dark:text-amber-400">Aprimo didn&apos;t accept a bulk job ({job.fallback}), so this run updates one record at a time.</p>}
      {bulk && sentJobs.length > 0 && (
        <details open={sentJobs.length <= 5}>
          <summary className="cursor-pointer text-muted-foreground">Jobs in Aprimo ({sentJobs.length})</summary>
          <ul className="mt-1 space-y-0.5 tabular-nums">
            {sentJobs.map((x, i) => (
              <li key={x.id} className={x.failed ? "text-destructive" : ""}>
                Job {i + 1}: {plural(x.count, "record")} · {x.status}{x.failed ? ` · ${x.failed.toLocaleString()} failed` : ""}{" "}
                <a href={jobUrl(job.environment, x.id)} target="_blank" rel="noopener noreferrer" className="font-mono underline underline-offset-2 hover:text-foreground" title="Open the job in Aprimo (System › Jobs)">{x.id}<ExternalLink className="inline w-3 h-3 ml-0.5 -mt-0.5" /></a>
                {job.kind === "maintenance" && <JobRecord api={api} id={x.id} />}
              </li>
            ))}
          </ul>
        </details>
      )}
      {job.kind === "collection" && job.fill.parts.length > 0 && (
        <ul className="list-disc pl-4">
          {job.fill.parts.map((c) => (
            <li key={c.id}>
              <a href={collectionUrl(job.environment, c.id)} target="_blank" rel="noopener noreferrer" className="font-semibold underline underline-offset-2" title="Open the collection in Aprimo">{c.name}</a>
              <ExternalLink className="inline w-3 h-3 ml-0.5 -mt-0.5 text-muted-foreground" />: {plural(c.added, "record")} added · {c.size.toLocaleString()} of {job.fill.perPart.toLocaleString()} in it{c.full ? " (full)" : ""}
            </li>
          ))}
        </ul>
      )}
      {job.kind === "tag" && finished && job.mode === "add" && job.changed + job.unchanged > 0 && <SearchCheck api={api} environment={job.environment} tag={job.tag} expected={job.changed + job.unchanged} />}
      {job.errors.length > 0 && <details className="text-destructive"><summary className="cursor-pointer">Failures{job.failed > job.errors.length ? ` (first ${job.errors.length})` : ""}</summary><ul className="list-disc pl-4">{job.errors.map((e, i) => <li key={i}>{e}</li>)}</ul></details>}
      {error && <p className="text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {running && <Button size="sm" variant="outline" onClick={onPause}><Pause className="w-4 h-4" /> Pause</Button>}
        {!running && !finished && <Button size="sm" onClick={onResume} disabled={!canResume}><RotateCcw className="w-4 h-4" /> Resume</Button>}
        {!running && finished && onRemoveTag && <Button size="sm" variant="outline" onClick={onRemoveTag}><Eraser className="w-4 h-4" /> Remove this tag again</Button>}
        {!running && <Button size="sm" variant="ghost" onClick={onClear}><X className="w-4 h-4" /> {finished ? "Clear" : "Discard"}</Button>}
        {!running && !finished && !canResume && job.input.kind === "file" && <span className="text-muted-foreground">Choose <strong>{job.input.fileName}</strong> ({fmtBytes(job.input.fileSize)}) above to resume, or Discard.</span>}
        {!running && finished && job.kind === "tag" && job.mode === "add" && !onRemoveTag && job.input.kind === "file" && <span className="text-muted-foreground">To remove the tag again, choose <strong>{job.input.fileName}</strong> above.</span>}
      </div>
    </div>
  )
}

/** The DAM search for a tag, with a button that runs it and compares the count. */
function SearchCheck({ api, environment, tag, expected }: { api: Api; environment: string; tag: TagSpec; expected: number }) {
  const expr = tagSearch(tag)
  const [state, setState] = useState<{ count?: number; error?: string; checking?: boolean }>({})
  async function check() {
    setState({ checking: true })
    try { setState({ count: await countSource(api, { kind: "search", expression: expr }) }) } catch (e) { setState({ error: e instanceof Error ? e.message : String(e) }) }
  }
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-border bg-background/60 px-3 py-2">
      <div className="text-muted-foreground">Find these records in the DAM with this search, then select all and run the maintenance job:</div>
      <div className="flex items-center gap-2">
        <code className="font-mono text-[11px] bg-muted rounded px-1.5 py-0.5 break-all flex-1">{expr}</code>
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => navigator.clipboard.writeText(expr).then(() => toast.success("Search copied"))}><Copy className="w-3.5 h-3.5" /> Copy</Button>
        <Button size="sm" variant="outline" className="h-7 text-xs" asChild><a href={assetStudioSearchUrl(environment, assetStudioSearch(tag))} target="_blank" rel="noopener noreferrer" title="Run this search in Asset Studio, where you can select all the results"><ExternalLink className="w-3.5 h-3.5" /> Search in Asset Studio</a></Button>
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={check} disabled={state.checking}>{state.checking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />} Check the count</Button>
      </div>
      {state.count != null && (
        state.count >= expected
          ? <span className="text-green-600">The search finds {plural(state.count, "record")}{state.count > expected ? ` (${(state.count - expected).toLocaleString()} more than this run tagged: other records had the tag already)` : ", the same as this run tagged"}.</span>
          : <span className="text-amber-600">The search finds {plural(state.count, "record")} so far, of the {expected.toLocaleString()} tagged. The search index can take a few minutes to catch up; check again shortly.</span>
      )}
      {state.error && <span className="text-destructive">The search failed: {state.error}. The field may not be searchable this way; search for it in the DAM instead.</span>}
    </div>
  )
}

// ── New job forms ──────────────────────────────────────────────────────────────

interface FormProps {
  client: AprimoClient | null
  api: Api
  environment: string
  total: number | null
  hasInput: boolean
  busy: boolean
  onStart: (make: (base: Omit<JobBase, "input">, input: JobInput) => Job) => Promise<void>
}

function CollectionForm({ client, environment, total, hasInput, busy, onStart, collections, ids, onRefresh }: FormProps & { collections: CollectionInfo[] | null; ids: string[] | null; onRefresh?: () => Promise<number> }) {
  const [target, setTarget] = useState<"new" | "existing">("new")
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [per, setPer] = useState(String(COLLECTION_MAX))
  const [existing, setExisting] = useState<{ id: string; name: string } | null>(null)
  const [existingSize, setExistingSize] = useState<number | null | "loading">(null)
  /** Of this page's records, how many the existing collection already holds (they are skipped). */
  const [overlap, setOverlap] = useState(0)
  const [sizeError, setSizeError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)

  const perN = Math.floor(Number(per.replace(/[,\s]/g, "")))
  const perValid = Number.isFinite(perN) && perN >= 1 && perN <= COLLECTION_MAX
  const base: FillBase | null = target === "existing" ? (existing ? { kind: "existing", ...existing } : null) : name.trim() ? { kind: "new", name: name.trim(), description: description.trim() } : null
  const sizeKnown = target === "new" || typeof existingSize === "number"
  const ready = !!base && perValid && sizeKnown && hasInput && !!client && !busy
  const toAdd = total != null ? Math.max(0, total - (target === "existing" ? overlap : 0)) : null
  const plan = base && perValid && toAdd != null && sizeKnown
    ? `${target === "existing" && overlap ? `${plural(overlap, "of these records is", "of these records are")} already in ${existing?.name} and will be skipped. ` : ""}${describePlan(newFill(base, perN, toAdd), toAdd, typeof existingSize === "number" ? existingSize : 0)}`
    : null

  async function pick(c: { id: string; name: string }) {
    setExisting(c)
    setExistingSize("loading")
    setOverlap(0)
    setSizeError(null)
    try {
      const have = await collectionIds(client!, c.id)
      setOverlap(ids ? ids.reduce((n, id) => n + (have.has(id) ? 1 : 0), 0) : 0)
      setExistingSize(have.size)
    } catch (e) { setExistingSize(null); setSizeError(e instanceof Error ? e.message : String(e)) }
  }
  async function findStatic(id: string) {
    if (!client) throw new Error("Not signed in")
    const c = await lookupCollection(client, id)
    if (c.type !== "Static") throw new Error(`"${c.name}" is a dynamic collection. Records can only be added to a static one.`)
    return c
  }
  async function go() {
    setConfirm(false)
    if (!base) return
    const fill = newFill(base, perN, toAdd, typeof existingSize === "number" ? existingSize : 0)
    await onStart((b, input) => ({ ...b, input, kind: "collection", fill, added: 0, already: 0 }))
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="inline-flex self-start rounded-md border border-border p-0.5 text-xs" role="tablist">
        {([["new", "New collection"], ["existing", "Existing collection"]] as const).map(([k, l]) => (
          <button key={k} role="tab" aria-selected={target === k} onClick={() => setTarget(k)} disabled={busy} className={`rounded px-3 py-1 transition-colors ${target === k ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>{l}</button>
        ))}
      </div>
      {target === "new" ? (
        <div className="flex flex-col gap-2 max-w-xl">
          <Input placeholder="Collection name, e.g. Missing 16x9 crop" value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
          <Input placeholder="Description (optional)" value={description} onChange={(e) => setDescription(e.target.value)} disabled={busy} />
        </div>
      ) : existing ? (
        <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2 max-w-xl">
          <div className="min-w-0 flex-1">
            <a href={collectionUrl(environment, existing.id)} target="_blank" rel="noopener noreferrer" className="text-sm font-medium truncate block hover:underline underline-offset-2" title="Open the collection in Aprimo">{existing.name}</a>
            <div className="text-xs text-muted-foreground truncate">
              {existingSize === "loading" ? <><Loader2 className="inline w-3 h-3 animate-spin" /> Reading how many records it holds…</> : typeof existingSize === "number" ? <>{existingSize.toLocaleString()} of {COLLECTION_MAX.toLocaleString()} records · room for {Math.max(0, COLLECTION_MAX - existingSize).toLocaleString()}</> : <span className="font-mono">{existing.id}</span>}
            </div>
          </div>
          <a href={collectionUrl(environment, existing.id)} target="_blank" rel="noopener noreferrer" className="text-muted-foreground hover:text-foreground shrink-0" title="Open the collection in Aprimo"><ExternalLink className="w-3.5 h-3.5" /></a>
          <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => { setExisting(null); setExistingSize(null) }} disabled={busy}>Change</Button>
        </div>
      ) : (
        <div className="max-w-3xl">
          <CollectionPicker collections={collections} staticOnly disabled={busy} onRefresh={onRefresh} lookup={findStatic} onPick={(c) => pick({ id: c.id, name: c.name })} />
        </div>
      )}
      {sizeError && <p className="text-xs text-destructive">Couldn&apos;t read the collection: {sizeError}</p>}
      <label className="flex flex-wrap items-center gap-2 text-xs">
        Up to
        <Input className="h-7 w-24 text-xs tabular-nums" value={per} onChange={(e) => setPer(e.target.value)} disabled={busy} inputMode="numeric" />
        records per collection
        <span className="text-muted-foreground">(Aprimo holds at most {COLLECTION_MAX.toLocaleString()} in one static collection)</span>
      </label>
      {!perValid && <p className="text-xs text-destructive">Enter a number from 1 to {COLLECTION_MAX.toLocaleString()}.</p>}
      {plan && <p className="text-xs rounded-md bg-muted/60 px-3 py-2 max-w-3xl">{plan}</p>}
      <div>
        <Button onClick={() => setConfirm(true)} disabled={!ready}>
          {target === "new" ? <><FolderPlus className="w-4 h-4" /> Create and add{total != null ? ` ${total.toLocaleString()}` : ""}</> : <><ListPlus className="w-4 h-4" /> Add{total != null ? ` ${total.toLocaleString()}` : ""} records</>}
        </Button>
      </div>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add {total != null ? plural(total, "record") : "the records"} to {target === "new" ? "new collections" : existing?.name}?</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>{plan} On <span className="font-mono">{environment}</span>.</p>
                <p>The records themselves aren&apos;t changed, and nothing already in a collection is removed. Records already in the collection being filled are skipped. To undo, remove the records from the collections in Aprimo.</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>Cancel</Button>
            <Button onClick={go}>{target === "new" ? <FolderPlus className="w-4 h-4" /> : <ListPlus className="w-4 h-4" />} Yes, add them</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

const MAINT_ACTIONS: Array<{ action: MaintenanceOp["action"]; label: string; note: string }> = [
  { action: "CreatePresetCrops", label: "Create preset crops", note: "Creates the ticked crop presets on each record's master file, as the DAM's Create crops with presets does. Presets come from the .downloadOrderPresets setting (cropImage)." },
  { action: "CreateRenditions", label: "Create renditions", note: "Creates the named renditions, as defined in the .renditionPreset setting (names are case-sensitive)." },
  { action: "CreatePublicLinks", label: "Create public links", note: "Publishes public (CDN) links for the chosen preset on each record." },
  { action: "DeletePublicLinks", label: "Delete public links", note: "Removes the records' public links for the chosen preset. Anything already using those URLs stops working." },
]
const PRESET_TYPES: Array<[PublicLinkPresetType, string]> = [["All", "All presets"], ["OriginalFile", "Original file"], ["Crop", "A crop preset"], ["Rendition", "A rendition preset"], ["AdaptiveStreaming", "Adaptive streaming"]]

function MaintenanceForm({ client, api, environment, total, hasInput, busy, onStart }: FormProps) {
  const [action, setAction] = useState<MaintenanceOp["action"]>("CreatePresetCrops")
  const [presets, setPresets] = useState("")
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [presetType, setPresetType] = useState<PublicLinkPresetType>("All")
  const [presetName, setPresetName] = useState("")
  const [confirm, setConfirm] = useState(false)
  // The tenant's presets, read the first time they're needed.
  const [renditionList, setRenditionList] = useState<PresetList | null>(null)
  const [cropList, setCropList] = useState<PresetList | null>(null)
  const wantRenditions = action === "CreateRenditions" || ((action === "CreatePublicLinks" || action === "DeletePublicLinks") && presetType === "Rendition")
  const wantCrops = action === "CreatePresetCrops" || ((action === "CreatePublicLinks" || action === "DeletePublicLinks") && presetType === "Crop")
  const [cropFormat, setCropFormatState] = useState<CropFormat>(() => (CROP_FORMATS.find(([k]) => k === localStorage.getItem("ab.cropFormat"))?.[0] ?? "names"))
  const setCropFormat = (f: CropFormat) => { setCropFormatState(f); localStorage.setItem("ab.cropFormat", f) }
  const [pickedCrops, setPickedCrops] = useState<Set<string>>(new Set())
  useEffect(() => { if (wantRenditions && !renditionList && client) loadRenditionPresets(api).then(setRenditionList) }, [wantRenditions, renditionList, client, api])
  useEffect(() => { if (wantCrops && !cropList && client) loadCropPresets(api).then(setCropList) }, [wantCrops, cropList, client, api])
  useEffect(() => { setPresetName("") }, [presetType])

  const typed = presets.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean)
  const names = Array.from(new Set([...picked, ...typed]))
  const needsName = presetType === "Crop" || presetType === "Rendition"
  const op: MaintenanceOp | null =
    action === "CreatePresetCrops" ? ((cropList?.presets ?? []).filter((p) => pickedCrops.has(p.name)).length ? { action, format: cropFormat, presets: (cropList?.presets ?? []).filter((p) => pickedCrops.has(p.name)).map(cropDefinition) } : null)
      : action === "CreateRenditions" ? (names.length ? { action, presets: names } : null)
        : needsName && !presetName.trim() ? null
          : { action, presetType, ...(needsName ? { presetName: presetName.trim() } : {}) }
  const ready = !!op && hasInput && !!client && !busy
  const jobsCount = total != null ? Math.max(1, Math.ceil(total / JOB_SIZE)) : null
  const info = MAINT_ACTIONS.find((a) => a.action === action)!

  async function go() {
    setConfirm(false)
    if (!op) return
    await onStart((b, input) => ({ ...b, input, kind: "maintenance", op, changed: 0, jobs: [] }))
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground max-w-3xl">Runs one of Aprimo&apos;s maintenance actions on every record, as bulk maintenance jobs of up to {JOB_SIZE.toLocaleString()} records that Aprimo works through on its own queue, the same way the DAM&apos;s bulk actions run. No tagging or selecting in the DAM needed.</p>
      <div className="flex flex-col gap-1.5 max-w-xl">
        {MAINT_ACTIONS.map((a) => (
          <label key={a.action} className="flex items-start gap-2 text-sm cursor-pointer">
            <input type="radio" name="maint-action" checked={action === a.action} onChange={() => setAction(a.action)} disabled={busy} className="mt-1" />
            <span>{a.label}</span>
          </label>
        ))}
      </div>
      <div className="flex flex-col gap-2 max-w-xl">
        {action === "CreatePresetCrops" && (
          <PresetPicker
            list={cropList}
            what="crop presets"
            onRefresh={async () => { const l = await loadCropPresets(api); setCropList(l); return countNew((cropList?.presets ?? []).map((p) => ({ id: p.name })), l.presets.map((p) => ({ id: p.name }))) }}
            disabled={busy}
            multi
            picked={pickedCrops}
            onPick={(name) => setPickedCrops((prev) => { const next = new Set(prev); if (next.has(name)) next.delete(name); else next.add(name); return next })}
          >
            {cropList && !cropList.presets.length ? <p className="text-xs text-destructive">Without the tenant&apos;s crop presets this action can&apos;t run: Aprimo needs at least one preset&apos;s definition. Ask an admin for the role on .downloadOrderPresets.</p> : null}
          </PresetPicker>
        )}
        {action === "CreateRenditions" && (
          <PresetPicker
            list={renditionList}
            what="rendition presets"
            onRefresh={async () => { const l = await loadRenditionPresets(api); setRenditionList(l); return countNew((renditionList?.presets ?? []).map((p) => ({ id: p.name })), l.presets.map((p) => ({ id: p.name }))) }}
            disabled={busy}
            multi
            picked={picked}
            onPick={(name) => setPicked((prev) => { const next = new Set(prev); if (next.has(name)) next.delete(name); else next.add(name); return next })}
          >
            <Input placeholder={renditionList?.presets.length ? "Other preset names, comma-separated (optional)" : "Rendition preset names, comma-separated, e.g. web-large, removeBG"} value={presets} onChange={(e) => setPresets(e.target.value)} disabled={busy} />
          </PresetPicker>
        )}
        {(action === "CreatePublicLinks" || action === "DeletePublicLinks") && (
          <div className="flex flex-wrap items-center gap-2">
            <select className="h-9 rounded-md border border-border bg-background px-2 text-sm" value={presetType} onChange={(e) => setPresetType(e.target.value as PublicLinkPresetType)} disabled={busy}>
              {PRESET_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
        )}
        {(action === "CreatePublicLinks" || action === "DeletePublicLinks") && needsName && (
          <PresetPicker
            list={presetType === "Crop" ? cropList : renditionList}
            what={presetType === "Crop" ? "crop presets" : "rendition presets"}
            onRefresh={async () => { const l = presetType === "Crop" ? await loadCropPresets(api) : await loadRenditionPresets(api); const prev = presetType === "Crop" ? cropList : renditionList; if (presetType === "Crop") setCropList(l); else setRenditionList(l); return countNew((prev?.presets ?? []).map((p) => ({ id: p.name })), l.presets.map((p) => ({ id: p.name }))) }}
            disabled={busy}
            picked={new Set(presetName ? [presetName] : [])}
            onPick={(name) => setPresetName((cur) => (cur === name ? "" : name))}
          >
            <Input placeholder={`${presetType} preset name`} value={presetName} onChange={(e) => setPresetName(e.target.value)} disabled={busy} />
          </PresetPicker>
        )}
        <p className="text-[11px] text-muted-foreground">{info.note}</p>
        {action === "CreatePresetCrops" && (
          <label className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">How the presets are sent to Aprimo
            <select className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground" value={cropFormat} onChange={(e) => setCropFormat(e.target.value as CropFormat)} disabled={busy}>
              {CROP_FORMATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
            <span>Aprimo has been keeping an empty list for the definitions. If a run stops saying it stored none, try another on one record.</span>
          </label>
        )}
        <JobLookup api={api} />
      </div>
      <div>
        <Button onClick={() => setConfirm(true)} disabled={!ready}><Wrench className="w-4 h-4" /> {info.label}{total != null ? ` for ${plural(total, "record")}` : ""}</Button>
      </div>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{op ? describeOp(op) : info.label} for {total != null ? plural(total, "record") : "the records"}?</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>Sends {jobsCount != null ? plural(jobsCount, "maintenance job") : "maintenance jobs"} of up to {JOB_SIZE.toLocaleString()} records to <span className="font-mono">{environment}</span>. Aprimo runs them on its own queue, alongside other maintenance work; this card follows them to the end, and they also show in Job Log Search. Email notifications for these jobs are off.</p>
                {action === "DeletePublicLinks" && <p className="text-destructive">Deleted public links can&apos;t be brought back: new ones get new URLs.</p>}
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>Cancel</Button>
            <Button onClick={go} variant={action === "DeletePublicLinks" ? "destructive" : "default"}><Wrench className="w-4 h-4" /> Yes, send the jobs</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** The tenant's presets as a list to tick (or pick one from), with a typed fallback (children) below it. */
function PresetPicker({ list, what, onRefresh, disabled, multi, picked, onPick, children }: {
  list: PresetList | null; what: string; onRefresh: () => Promise<number>; disabled?: boolean; multi?: boolean
  picked: Set<string>; onPick: (name: string) => void; children: React.ReactNode
}) {
  if (!list) return <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Reading the tenant&apos;s {what}…</p>
  return (
    <div className="flex flex-col gap-2">
      {list.presets.length > 0 && (
        <>
          <div className="max-h-56 overflow-y-auto divide-y divide-border rounded-md border border-border">
            {list.presets.map((p) => (
              <label key={p.name} className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-muted/60">
                <input type={multi ? "checkbox" : "radio"} name={multi ? undefined : `preset-${what}`} checked={picked.has(p.name)} onChange={() => onPick(p.name)} disabled={disabled} />
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                {p.detail && <span className="text-[11px] text-muted-foreground truncate max-w-[50%]">{p.detail}</span>}
              </label>
            ))}
          </div>
        </>
      )}
      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
        <span className="flex-1">
          {list.presets.length
            ? <>{list.presets.length.toLocaleString()} {what} from the <span className="font-mono">{list.source}</span> setting{multi ? "; tick one or more" : ""}.</>
            : <>Couldn&apos;t list the {what} ({list.error ?? "none found"}); type the names instead, as set up in the tenant.</>}
        </span>
        <RefreshButton onRefresh={onRefresh} what={{ one: what.replace(/s$/, ""), many: what }} disabled={disabled} />
      </div>
      {children}
    </div>
  )
}

const TYPE_NOTE: Record<string, string> = {
  SingleLineText: "Text: the tag replaces any value already in the field.",
  MultiLineText: "Text: the tag replaces any value already in the field.",
  TextList: "Text list: the tag is added; other values stay.",
  OptionListSingle: "Option list (one option): the tag replaces the option chosen now.",
  OptionListMulti: "Option list (several options): the option is added; others stay.",
}

function TagForm({ client, api, environment, total, hasInput, busy, onStart, suggested, sampleIds }: FormProps & { suggested: string; sampleIds: () => Promise<string[]> }) {
  const [kind, setKind] = useState<"field" | "classification">("field")
  const [fields, setFields] = useState<TagField[] | null>(null)
  const [languages, setLanguages] = useState<LanguageInfo[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [field, setField] = useState<TagField | null>(null)
  const [value, setValue] = useState(suggested)
  const [optionId, setOptionId] = useState("")
  const [languageId, setLanguageId] = useState("")
  const classes = useClassificationSource(client, kind === "classification")
  const [classQuery, setClassQuery] = useState("")
  const [classPick, setClassPick] = useState<{ id: string; label: string } | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [sample, setSample] = useState<{ checked: number; other: number; same: number; example: string | null } | "loading" | null>(null)

  useEffect(() => { setValue((v) => v || suggested) }, [suggested])
  useEffect(() => {
    if (!client || fields) return
    let cancelled = false
    Promise.all([loadTagFields(client), loadLanguages(client)])
      .then(([f, l]) => { if (!cancelled) { setFields(f); setLanguages(l); setLanguageId(l[0]?.id ?? "") } })
      .catch((e) => !cancelled && setLoadError(e instanceof Error ? e.message : String(e)))
    return () => { cancelled = true }
  }, [client, fields])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (fields ?? []).filter((f) => !q || f.label.toLowerCase().includes(q) || f.name.toLowerCase().includes(q)).slice(0, 50)
  }, [fields, query])
  const classShown = useMemo(() => {
    const q = classQuery.trim().toLowerCase()
    if (!q) return []
    return (classes.nodes ?? []).map((c) => ({ id: c.id, label: c.labels?.[0]?.value ?? c.name, path: (c as { namePath?: string; labelPath?: string }).labelPath ?? (c as { namePath?: string }).namePath ?? "" }))
      .filter((c) => c.label.toLowerCase().includes(q) || c.path.toLowerCase().includes(q)).slice(0, 30)
  }, [classes.nodes, classQuery])

  const spec: TagSpec | null = kind === "classification"
    ? (classPick ? { kind: "classification", id: classPick.id, label: classPick.label } : null)
    : field && (field.dataType === "OptionList" ? !!optionId : !!value.trim()) && (!field.localized || !!languageId)
      ? { kind: "field", field, languageId, value: field.dataType === "OptionList" ? field.options.find((o) => o.id === optionId)?.name ?? "" : value.trim(), optionId: field.dataType === "OptionList" ? optionId : undefined }
      : null
  const ready = !!spec && hasInput && !!client && !busy

  async function openConfirm() {
    if (!spec) return
    setConfirm(true)
    setSample(null)
    if (spec.kind !== "field") return
    setSample("loading")
    try { setSample(await sampleExisting(api, await sampleIds(), spec)) } catch { setSample(null) }
  }
  async function go() {
    setConfirm(false)
    if (!spec) return
    await onStart((b, input) => ({ ...b, input, kind: "tag", tag: spec, mode: "add", changed: 0, unchanged: 0, replaced: 0, method: "bulk", jobs: [] }))
  }
  const note = field ? TYPE_NOTE[field.dataType === "OptionList" ? (field.multi ? "OptionListMulti" : "OptionListSingle") : field.dataType] : null

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground max-w-3xl">Puts a value in a field (or adds a classification) on every record, so one search in the DAM finds them all again, for example to select them and run a maintenance job such as creating crops, renditions or public links. Use a field set aside for this if you can.</p>
      <div className="inline-flex self-start rounded-md border border-border p-0.5 text-xs" role="tablist">
        {([["field", "A field"], ["classification", "A classification"]] as const).map(([k, l]) => (
          <button key={k} role="tab" aria-selected={kind === k} onClick={() => setKind(k)} disabled={busy} className={`rounded px-3 py-1 transition-colors ${kind === k ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>{l}</button>
        ))}
      </div>

      {kind === "field" ? (
        <div className="flex flex-col gap-2 max-w-xl">
          {field ? (
            <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
              <Tag className="w-4 h-4 text-muted-foreground shrink-0" />
              <div className="min-w-0 flex-1"><div className="text-sm font-medium truncate">{field.label}</div><div className="text-xs text-muted-foreground truncate"><span className="font-mono">{field.name}</span> · {field.dataType}{field.dataType === "OptionList" && field.multi ? " (several options)" : ""}{field.localized ? " · per language" : ""}</div></div>
              <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => { setField(null); setOptionId("") }} disabled={busy}>Change</Button>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-1">
                <div className="relative flex-1">
                  <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input className="pl-8" placeholder={fields ? `Search ${fields.length.toLocaleString()} fields that can hold a tag…` : "Loading fields…"} value={query} onChange={(e) => setQuery(e.target.value)} disabled={busy || !fields} />
                </div>
                {fields && client && <RefreshButton onRefresh={async () => { const f = await loadTagFields(client); const n = countNew(fields, f); setFields(f); return n }} what={{ one: "field", many: "fields" }} disabled={busy} />}
              </div>
              <div className="max-h-64 overflow-y-auto divide-y divide-border rounded-md border border-border">
                {!fields && !loadError && <div className="text-xs text-muted-foreground px-3 py-4 flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading fields…</div>}
                {fields && !shown.length && <div className="text-xs text-muted-foreground px-3 py-4">No field matches. Text, text list and option list fields on records are offered; read-only ones aren&apos;t.</div>}
                {shown.map((f) => (
                  <button key={f.id} onClick={() => { setField(f); setOptionId("") }} className="w-full text-left px-3 py-2 hover:bg-muted/60 flex items-center gap-2">
                    <span className="min-w-0 flex-1"><span className="block text-sm truncate">{f.label}</span><span className="block text-[11px] text-muted-foreground truncate font-mono">{f.name}</span></span>
                    {f.searchable != null && <span className={`text-[10px] shrink-0 rounded px-1.5 py-0.5 border ${f.searchable ? "border-green-600/40 text-green-700 dark:text-green-400" : "border-amber-600/50 text-amber-700 dark:text-amber-400"}`} title={f.searchable ? "Marked searchable in Aprimo" : "Not marked searchable in Aprimo: a search on this field won't find the tagged records until it is"}>{f.searchable ? "searchable" : "not searchable"}</span>}
                    <span className="text-[10px] text-muted-foreground shrink-0">{f.dataType}</span>
                  </button>
                ))}
              </div>
              {loadError && <p className="text-xs text-destructive">{loadError}</p>}
            </>
          )}
          {field && field.dataType === "OptionList" && (
            <select className="h-9 rounded-md border border-border bg-background px-2 text-sm" value={optionId} onChange={(e) => setOptionId(e.target.value)} disabled={busy}>
              <option value="">Choose the option to tag with…</option>
              {field.options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          )}
          {field?.searchable === false && <p className="text-xs text-amber-700 dark:text-amber-400">This field isn&apos;t marked searchable in Aprimo, so the DAM search for the tagged records won&apos;t find them. Mark it searchable first (or pick another field) if you plan to select them in a search.</p>}
          {fields && fields.length > 0 && fields.every((f) => f.searchable == null) && !field && <p className="text-xs text-muted-foreground">Aprimo&apos;s field list doesn&apos;t say which fields are searchable, so none is marked here.</p>}
          {field && field.dataType !== "OptionList" && <Input placeholder="Tag value" value={value} onChange={(e) => setValue(e.target.value)} disabled={busy} />}
          {field?.localized && (
            <label className="flex items-center gap-2 text-xs">Language
              <select className="h-7 rounded-md border border-border bg-background px-2 text-xs" value={languageId} onChange={(e) => setLanguageId(e.target.value)} disabled={busy}>
                {(languages ?? []).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
            </label>
          )}
          {note && <p className="text-[11px] text-muted-foreground">{note}</p>}
        </div>
      ) : (
        <div className="flex flex-col gap-2 max-w-xl">
          {classPick ? (
            <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
              <Tag className="w-4 h-4 text-muted-foreground shrink-0" />
              <div className="min-w-0 flex-1 text-sm font-medium truncate">{classPick.label}</div>
              <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setClassPick(null)} disabled={busy}>Change</Button>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-1">
                <div className="relative flex-1">
                  <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input className="pl-8" placeholder={classes.nodes ? `Search ${classes.nodes.length.toLocaleString()} classifications…` : "Loading classifications…"} value={classQuery} onChange={(e) => setClassQuery(e.target.value)} disabled={busy || !classes.nodes} />
                </div>
                {classes.nodes && <RefreshButton onRefresh={classes.reload} what={{ one: "classification", many: "classifications" }} disabled={busy} />}
              </div>
              {classShown.length > 0 && (
                <div className="max-h-64 overflow-y-auto divide-y divide-border rounded-md border border-border">
                  {classShown.map((c) => (
                    <button key={c.id} onClick={() => setClassPick({ id: c.id, label: c.label })} className="w-full text-left px-3 py-2 hover:bg-muted/60">
                      <span className="block text-sm truncate">{c.label}</span>{c.path && <span className="block text-[11px] text-muted-foreground truncate">{c.path}</span>}
                    </button>
                  ))}
                </div>
              )}
              {classes.error && <p className="text-xs text-destructive">{classes.error}</p>}
            </>
          )}
          <p className="text-[11px] text-muted-foreground">The classification is added to each record; its other classifications stay.</p>
        </div>
      )}

      <div>
        <Button onClick={openConfirm} disabled={!ready}><Tag className="w-4 h-4" /> Tag{total != null ? ` ${total.toLocaleString()}` : ""} records</Button>
      </div>

      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Tag {total != null ? plural(total, "record") : "the records"} with {spec ? describeTag(spec) : ""}?</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>On <span className="font-mono">{environment}</span>, sent as bulk maintenance jobs of up to {JOB_SIZE.toLocaleString()} records that Aprimo runs on its own queue (if Aprimo won&apos;t take them, the tool updates one record at a time instead). Afterwards this card shows the DAM search that finds them, and can remove the tag again.</p>
                <p className="text-amber-700 dark:text-amber-400">Each update saves the record: its modified date changes, the audit trail gets an entry, and any rules that run when a record is saved will run for every one of these records.</p>
                {sample === "loading" && <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Checking a few of the records…</p>}
                {sample && sample !== "loading" && sample.other > 0 && (
                  <p className="text-destructive">{sample.other} of the {sample.checked} records checked already have another value in this field{sample.example ? <> (e.g. &ldquo;{sample.example.slice(0, 80)}&rdquo;)</> : null}. It will be replaced, and removing the tag later won&apos;t bring it back. Consider a field set aside for tags.</p>
                )}
                {sample && sample !== "loading" && sample.other === 0 && sample.checked > 0 && <p className="text-xs text-muted-foreground">Checked {sample.checked} of the records: none has another value in this field{sample.same ? ` (${sample.same} already have the tag)` : ""}.</p>}
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>Cancel</Button>
            <Button onClick={go} disabled={sample === "loading"}><Tag className="w-4 h-4" /> Yes, tag them</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
