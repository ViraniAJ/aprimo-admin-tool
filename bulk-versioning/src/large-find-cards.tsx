import { useEffect, useRef, useState } from "react"
import { Loader2, Pause, RotateCcw, X, CheckCircle2, FolderOpen, ExternalLink } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import { toast } from "sonner"
import type { Api } from "@/lib/metadata-export"
import { browserExportFiles, canPickFiles, displayPath } from "@/lib/browser-files"
import { jobStore } from "@/lib/job-store"
import { type LargeSource, type LargeCursor, type StoredRule, startLargeCursor, readChunk, matchLines, toRule, csvRow, FIND_HEADER, UNREAD_HEADER } from "@/lib/large-find"
import { StepMarker, stepCardClass, type StepState } from "@/rendition-cleanup"

// Large environments, for Additional Files › Find records:
//  - FindToFileCard reads every record in chunks, applies the rule and writes only the matches to a CSV in a folder
//    the user picks. Commits the file every COMMIT_EVERY records and on Pause, and saves the resume point (IndexedDB)
//    only after a commit, so a closed or crashed tab resumes from what is really on disk.
//  What to do with the file afterwards (collections, tags) is in records-actions.tsx.

const files = browserExportFiles
const COMMIT_EVERY = 25_000
const MAX_UNREAD_ROWS = 1_000

const fmtDuration = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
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
      const path = await files.choose(`additional-files-${props.rule.want === "has" ? "have" : props.rule.want === "all" ? "all" : "missing"}-${environment}-${stamp}.csv`)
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
