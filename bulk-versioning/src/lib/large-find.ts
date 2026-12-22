import { Expander } from "aprimo-js"
import type { Record as AprimoSDKRecord, FileVersion } from "aprimo-js/model"
import { type Api, apiCall, csvCell } from "@/lib/metadata-export"
import type { RawRecord } from "@/lib/rendition-cleanup"
import { type FileRule, type Want, type SlimRecord, type SlimFile, toSlim, fileMatches } from "@/lib/file-finder"

// Find records in large environments: reads records in chunks with their additional files, applies the rule to each
// chunk and writes only the matches, holding nothing beyond the current chunk. Paging follows Metadata Export:
// sorted by CreatedOn with a moving `CreatedOn >=` watermark, remembering the ids already read at the watermark.

export const CHUNK = 500
/** Ids per request when reading a list (a static collection or a file): an "Id = … OR …" search of this many. */
export const ID_CHUNK = 100
export const SAMPLE = 10_000
const EPOCH = "1900-01-01T00:00:00.000Z"

/** Where the records come from: a search (all records is an empty expression) or a list of ids. */
export type LargeSource =
  | { kind: "search"; expression: string; parameters?: unknown; namedParameters?: unknown }
  | { kind: "ids"; ids: string[] }

export type LargeCursor =
  | { kind: "keyset"; watermark: string | null; seen: string[] }
  | { kind: "ids"; next: number }

export const startLargeCursor = (s: LargeSource): LargeCursor => (s.kind === "ids" ? { kind: "ids", next: 0 } : { kind: "keyset", watermark: null, seen: [] })

/** The rule as stored in a job (Sets don't survive IndexedDB round trips as plain JSON elsewhere). */
export interface StoredRule { want: Want; types: string[]; labels: string[]; text: string }
export const toRule = (r: StoredRule): FileRule => ({ types: new Set(r.types), labels: new Set(r.labels), text: r.text })

const nid = (id: unknown) => String(id ?? "").replace(/[-{}]/g, "").toLowerCase()
const and = (left: string, right: string) => (left.trim() ? `(${left}) AND ${right}` : right)
const toMs = (s: string | undefined) => {
  const d = new Date(s ?? "")
  return isNaN(d.getTime()) ? null : d.toISOString()
}

/** select-record / select-fileversion: the master file's latest version and its additional files, nothing else. */
const SLIM_HEADERS = () =>
  (Expander.create()
    .for<AprimoSDKRecord>("Record").expand("masterfilelatestversion")
    .for<FileVersion>("FileVersion").expand("additionalfiles") as unknown as { getHeaders(): Record<string, string> }).getHeaders()

function searchExpression(s: Extract<LargeSource, { kind: "search" }>, expression: string): Record<string, unknown> {
  const se: Record<string, unknown> = { expression }
  if (s.parameters) se.parameters = s.parameters
  if (s.namedParameters) se.namedParameters = s.namedParameters
  return se
}

/**
 * How many records a source holds, in one request. A search is counted with the same `CreatedOn >=` condition the
 * paging uses, so the count and the read agree (records without a CreatedOn would otherwise count but never be read).
 */
export async function countSource(api: Api, s: LargeSource, signal?: AbortSignal): Promise<number> {
  if (s.kind === "ids") return s.ids.length
  const res = await apiCall(api, "POST", "search/records", { query: { skip: 0, take: 1, sort: "CreatedOn" }, body: { searchExpression: searchExpression(s, and(s.expression, `CreatedOn >= ${EPOCH}`)) }, signal })
  return typeof res?.totalCount === "number" ? res.totalCount : 0
}

/** A dynamic collection is its search; a static one is its record list (GET /collection/{id}/records, not paged). */
export async function collectionSource(api: Api, collectionId: string, signal?: AbortSignal): Promise<LargeSource> {
  const col = await apiCall(api, "GET", `collection/${collectionId}`, { signal })
  const se = col?.searchExpression
  if (col?.type === "Dynamic" && se) {
    const expression = typeof se === "string" ? se : se.expression
    if (!String(expression ?? "").trim()) throw new Error("This dynamic collection has no search expression, so it can't be read.")
    return { kind: "search", expression, parameters: se.parameters, namedParameters: se.namedParameters }
  }
  const res = await apiCall(api, "GET", `collection/${collectionId}/records`, { signal })
  const seen = new Set<string>()
  for (const r of (res?.items ?? []) as Array<{ id: string }>) if (r?.id) seen.add(nid(r.id))
  return { kind: "ids", ids: Array.from(seen) }
}

export interface Chunk {
  records: SlimRecord[]
  /** Ids asked for but not returned (deleted, or not visible to the signed-in user): they can't be read. */
  unread: Array<{ id: string; error: string }>
  cursor: LargeCursor
  done: boolean
}

/** Reads the next chunk from the cursor. Pure apart from the request, so a chunk can be read again with the same cursor. */
export async function readChunk(api: Api, s: LargeSource, cursor: LargeCursor, signal?: AbortSignal): Promise<Chunk> {
  const headers = SLIM_HEADERS()
  if (s.kind === "ids" && cursor.kind === "ids") {
    const batch = s.ids.slice(cursor.next, cursor.next + ID_CHUNK)
    if (!batch.length) return { records: [], unread: [], cursor, done: true }
    const expression = batch.map((id) => `Id = '${id}'`).join(" OR ")
    const res = await apiCall(api, "POST", "search/records", { query: { skip: 0, take: batch.length }, body: { searchExpression: { expression } }, headers, signal })
    const got = new Map<string, SlimRecord>()
    for (const r of (res?.items ?? []) as RawRecord[]) got.set(nid(r.id), toSlim(r))
    const next = cursor.next + batch.length
    return {
      records: batch.filter((id) => got.has(nid(id))).map((id) => got.get(nid(id))!),
      unread: batch.filter((id) => !got.has(nid(id))).map((id) => ({ id: nid(id), error: "Not returned by Aprimo: deleted, or not visible to you" })),
      cursor: { kind: "ids", next },
      done: next >= s.ids.length,
    }
  }
  if (s.kind !== "search" || cursor.kind !== "keyset") throw new Error("The saved position doesn't match the records chosen. Discard this run and start again.")
  const expression = and(s.expression, `CreatedOn >= ${cursor.watermark ?? EPOCH}`)
  const res = await apiCall(api, "POST", "search/records", { query: { skip: 0, take: CHUNK, sort: "CreatedOn" }, body: { searchExpression: searchExpression(s, expression) }, headers, signal })
  const items = (res?.items ?? []) as Array<RawRecord & { createdOn?: string }>
  if (!items.length) return { records: [], unread: [], cursor, done: true }
  const seen = new Set(cursor.seen)
  const fresh = items.filter((r) => !seen.has(nid(r.id)))
  const last = toMs(items[items.length - 1].createdOn)
  if (!last) throw new Error("Records came back without CreatedOn, which paging needs.")
  if (!fresh.length) {
    if (items.length < CHUNK) return { records: [], unread: [], cursor, done: true }
    throw new Error(`More than ${CHUNK.toLocaleString()} records were created at the same moment (${last}), so paging by created date can't get past them. Find these records with a collection or a list of record ids instead.`)
  }
  // Records at the new watermark come back next time (>=); remember them so they are not read twice.
  const atLast = items.filter((r) => toMs(r.createdOn) === last).map((r) => nid(r.id))
  const nextSeen = last === cursor.watermark ? Array.from(new Set([...cursor.seen, ...atLast])) : atLast
  return { records: fresh.map(toSlim), unread: [], cursor: { kind: "keyset", watermark: last, seen: nextSeen }, done: items.length < CHUNK }
}

/** The first `limit` records (oldest first), through the same chunked reader as a full run. */
export async function readSample(api: Api, s: LargeSource, limit: number, onProgress: (records: SlimRecord[]) => void, shouldStop: () => boolean, signal?: AbortSignal): Promise<{ records: SlimRecord[]; stopped: boolean }> {
  const out: SlimRecord[] = []
  let cursor = startLargeCursor(s)
  for (;;) {
    if (shouldStop()) return { records: out, stopped: true }
    const c = await readChunk(api, s.kind === "ids" ? { kind: "ids", ids: s.ids.slice(0, limit) } : s, cursor, signal)
    for (const r of c.records) if (out.length < limit) out.push(r)
    for (const u of c.unread) if (out.length < limit) out.push({ recordId: u.id, title: "", masterFileName: "", hasMaster: false, files: [], error: u.error })
    cursor = c.cursor
    onProgress(out)
    if (c.done || out.length >= limit) return { records: out, stopped: false }
  }
}

// ── CSV ─────────────────────────────────────────────────────────────────────

export const FIND_HEADER = ["record_id", "record_title", "master_file", "matching_files", "additional_files"]
export const UNREAD_HEADER = ["record_id", "error"]

const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ")
const names = (files: SlimFile[]) => files.map((f) => oneLine(f.label || f.fileName || "(unnamed)")).join(" | ")
export const csvRow = (cells: string[]) => cells.map((c) => csvCell(oneLine(c))).join(",") + "\r\n"

/** The CSV lines for a chunk's matches, and how many there were. */
export function matchLines(records: SlimRecord[], rule: FileRule, want: Want): { text: string; matched: number } {
  let text = ""
  let matched = 0
  for (const r of records) {
    if (r.error) continue
    const matching = r.files.filter((f) => fileMatches(f, rule))
    if (want !== "all" && (want === "has" ? !matching.length : matching.length)) continue
    matched++
    text += csvRow([r.recordId, r.title, r.masterFileName, names(matching), names(r.files)])
  }
  return { text, matched }
}
