import { Expander, type createClient } from "aprimo-js"
import type { Record as AprimoSDKRecord, FileVersion } from "aprimo-js/model"
import { type RawRecord, ScanError, SCAN_BATCH, csvEscape, mapLimit } from "@/lib/rendition-cleanup"

// Additional File Finder: which records have (or are missing) an additional file of a given kind, e.g. a
// "Square 1:1" crop, then export them or add them to a static collection. Builds on the scan from Additional
// File Cleanup; nothing here deletes anything.

type AprimoClient = ReturnType<typeof createClient>

export interface FileRule {
  /** Additional file types to match (Crop, Custom…); empty = any type. */
  types: Set<string>
  /** Exact labels to match; empty = any label. */
  labels: Set<string>
  /** Text the label or file name must contain (case-insensitive); empty = no text condition. */
  text: string
}

/** "all" is every record that could be read, whatever additional files it has: a list you already know needs the action. */
export type Want = "has" | "missing" | "all"

/**
 * What the finder keeps per record: only what matching, the table and the export need. A full scan result
 * (thumbnail links, sizes, purposes, public links, ids of every file) is several times larger, which is what used
 * to cap a scan at 50,000 records. Types and labels repeat across records, so they are stored once (interned).
 */
export interface SlimFile { type: string; label: string; fileName: string }
export interface SlimRecord {
  recordId: string
  title: string
  masterFileName: string
  hasMaster: boolean
  files: SlimFile[]
  error?: string
}

export interface RecordMatch {
  scan: SlimRecord
  /** The additional files that satisfy the rule (empty for a "missing" match). */
  matching: SlimFile[]
}

export const ruleIsEmpty = (r: FileRule) => !r.types.size && !r.labels.size && !r.text.trim()

export function fileMatches(f: SlimFile, r: FileRule): boolean {
  if (r.types.size && !r.types.has(f.type)) return false
  if (r.labels.size && !r.labels.has(f.label || "(no label)")) return false
  const q = r.text.trim().toLowerCase()
  if (q && !`${f.label} ${f.fileName}`.toLowerCase().includes(q)) return false
  return true
}

/**
 * Records that have at least one matching additional file, or have none. Records that could not be read are
 * never counted as either: an unread record is not proof that a crop is missing.
 */
export function matchRecords(scans: SlimRecord[], rule: FileRule, want: Want): RecordMatch[] {
  const out: RecordMatch[] = []
  for (const scan of scans) {
    if (scan.error) continue
    const matching = scan.files.filter((f) => fileMatches(f, rule))
    if (want === "all" || (want === "has" ? matching.length > 0 : matching.length === 0)) out.push({ scan, matching: want === "all" ? [] : matching })
  }
  return out
}

interface DamHttp { post(url: string, body: unknown, headers?: Record<string, string>): Promise<{ ok: boolean; status: number; data?: unknown; error?: { message?: string } }> }

const EPOCH = "1900-01-01T00:00:00.000Z"
const KEYSET_PAGE = 1000

/**
 * Record ids for a search expression, or for every record when the expression is empty. Pages the same way as
 * Metadata Export: sorted by CreatedOn with a moving `CreatedOn >=` marker instead of page numbers, so a search of
 * tens of thousands of records is read completely and without repeats.
 */
export async function searchRecordIds(client: AprimoClient, expression: string, limit: number, onProgress?: (n: number, total: number | null) => void, shouldStop?: () => boolean): Promise<{ ids: string[]; total: number | null; capped: boolean }> {
  const http = (client as unknown as { damHttp: DamHttp }).damHttp
  const base = expression.trim()
  const seen = new Set<string>()
  let total: number | null = null
  let watermark = EPOCH
  while (seen.size < limit && !shouldStop?.()) {
    const expr = `${base ? `(${base}) AND ` : ""}CreatedOn >= ${watermark}`
    const r = await http.post(`/api/core/search/records?skip=0&take=${KEYSET_PAGE}&sort=CreatedOn`, { searchExpression: { expression: expr } })
    if (!r.ok) throw new Error(r.error?.message ?? `Search failed (${r.status}). Check the expression.`)
    const data = r.data as { items?: Array<{ id: string; createdOn?: string }>; totalCount?: number }
    const items = data.items ?? []
    if (total === null && typeof data.totalCount === "number") total = data.totalCount
    const fresh = items.filter((x) => !seen.has(key(x.id)))
    for (const x of fresh) seen.add(key(x.id))
    onProgress?.(seen.size, total)
    if (items.length < KEYSET_PAGE) break
    const last = isoOf(items[items.length - 1].createdOn)
    if (!last) throw new Error("Records came back without CreatedOn, which paging needs.")
    if (!fresh.length) throw new Error(`More than ${KEYSET_PAGE} records were created at ${last}, so the search can't page past them. Use a collection or a list of record ids for these.`)
    // Records at the marker come back on the next page (>=); `seen` keeps them from being counted twice.
    watermark = last
  }
  const ids = Array.from(seen)
  return { ids: ids.slice(0, limit), total, capped: ids.length > limit || (total ?? 0) > limit }
}

const key = (id: string) => id.replace(/[-{}]/g, "").toLowerCase()
const isoOf = (s: string | undefined) => {
  const d = new Date(s ?? "")
  return isNaN(d.getTime()) ? null : d.toISOString()
}

interface ClassNode { id: string; children: ClassNode[] }

/**
 * A search expression for the ticked classifications (the picker's flat set, a parent's whole branch included when
 * it was ticked as a branch). A fully ticked branch becomes one `Classification = 'id'`, which in Aprimo also matches
 * every classification under it; a parent ticked on its own, without all of its children, becomes
 * `DirectClassification.Id = 'id'` (that classification only), and its ticked children are added one by one.
 */
export function classificationExpression(roots: ClassNode[], selected: Set<string>): string {
  const parts: string[] = []
  const whole = (n: ClassNode): boolean => selected.has(n.id) && n.children.every(whole)
  const walk = (n: ClassNode) => {
    if (whole(n)) { parts.push(`Classification = '${n.id}'`); return }
    if (selected.has(n.id)) parts.push(`DirectClassification.Id = '${n.id}'`)
    for (const c of n.children) walk(c)
  }
  for (const r of roots) walk(r)
  return parts.length > 1 ? parts.map((p) => `(${p})`).join(" OR ") : parts[0] ?? ""
}

export interface CollectionRef { id: string; name: string; type: string }

/** The collection's page in the DAM, e.g. https://tenant.dam.aprimo.com/dam/collections/b4cd14a4509347c485cab5130105ea0a. */
export const collectionUrl = (environment: string, id: string) => `https://${environment}.dam.aprimo.com/dam/collections/${id.replace(/[-{}]/g, "").toLowerCase()}`

/** Reads a collection by id (as pasted, with or without hyphens) to confirm it exists and is static. */
export async function lookupCollection(client: AprimoClient, raw: string): Promise<CollectionRef> {
  const id = raw.trim().replace(/[{}]/g, "")
  if (!/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(id)) throw new Error("That isn't a collection id. It looks like 0f3c…, 32 characters, with or without hyphens.")
  const r = await client.collections.getById(id)
  if (!r.ok) throw new Error(r.status === 404 ? "No collection with that id, or you can't see it." : r.error?.message ?? "Could not read the collection")
  const c = r.data as unknown as { id: string; name: string; type: string }
  return { id: c.id, name: c.name, type: c.type }
}

export async function createStaticCollection(client: AprimoClient, name: string, description: string): Promise<string> {
  const r = await client.collections.createStatic({ name, description })
  if (!r.ok || !r.data?.id) throw new Error(r.error?.message ?? "Could not create the collection")
  return r.data.id
}

/** How many record ids go into one collection update. */
export const ADD_BATCH = 100

/**
 * Adds records to a static collection in batches. A failed batch is reported and the rest carry on; records
 * already in the collection are left as they are.
 */
export async function addToCollection(client: AprimoClient, collectionId: string, recordIds: string[], onProgress?: (done: number, total: number) => void): Promise<{ added: number; failed: Array<{ ids: string[]; error: string }> }> {
  const batches: string[][] = []
  for (let i = 0; i < recordIds.length; i += ADD_BATCH) batches.push(recordIds.slice(i, i + ADD_BATCH))
  const failed: Array<{ ids: string[]; error: string }> = []
  let added = 0
  let done = 0
  await mapLimit(
    batches,
    2,
    async (ids) => {
      const r = await client.collections.updateRecords(collectionId, { records: { addOrUpdate: ids } })
      if (!r.ok) {
        const msg = r.error?.message ?? `Collection update failed (${r.status})`
        // Let mapLimit retry rate limits and server errors; anything else is final for this batch.
        if (r.status === 429 || r.status >= 500) throw new ScanError(msg, r.status)
        failed.push({ ids, error: msg })
      } else added += ids.length
      done += ids.length
      onProgress?.(done, recordIds.length)
    },
    undefined,
    (ids, e) => { failed.push({ ids, error: e instanceof Error ? e.message : String(e) }); done += ids.length; onProgress?.(done, recordIds.length) },
  )
  return { added, failed }
}

export function matchesToCsv(matches: RecordMatch[], meta: { environment: string; source: string; rule: string }, damUrl: (id: string) => string): string {
  const header = ["record_id", "record_title", "master_file", "matching_files", "matching_count", "additional_files_total", "dam_link"]
  const rows = matches.map(({ scan, matching }) => [
    scan.recordId,
    scan.title,
    scan.masterFileName,
    matching.map((f) => f.label || f.fileName).join(" | "),
    matching.length,
    scan.files.length,
    damUrl(scan.recordId),
  ])
  return [`# Additional File Finder · ${meta.environment} · ${meta.source} · ${meta.rule} · ${new Date().toISOString()}`, header.join(","), ...rows.map((r) => r.map(csvEscape).join(","))].join("\r\n") + "\r\n"
}

// ── Slim scan ────────────────────────────────────────────────────────────────

const pool = new Map<string, string>()
/** One shared copy of a repeated string (types and labels). */
const intern = (v: string) => {
  const hit = pool.get(v)
  if (hit !== undefined) return hit
  pool.set(v, v)
  return v
}

/** Only the master file's latest version and its additional files: no thumbnails or public links. */
const SLIM_EXPANDER = () =>
  Expander.create()
    .for<AprimoSDKRecord>("Record").expand("masterfilelatestversion")
    .for<FileVersion>("FileVersion").expand("additionalfiles")

export function toSlim(rec: RawRecord): SlimRecord {
  const v = rec._embedded?.masterfilelatestversion
  return {
    recordId: key(rec.id),
    title: rec.title ?? "",
    masterFileName: v?.fileName ?? "",
    hasMaster: !!v,
    files: (v?._embedded?.additionalfiles?.items ?? []).map((a) => ({ type: intern(a.type ?? "AdditionalFile"), label: intern(a.label ?? ""), fileName: a.fileName ?? "" })),
  }
}

const slimError = (id: string, e: unknown): SlimRecord => ({ recordId: key(id), title: "", masterFileName: "", hasMaster: false, files: [], error: e instanceof Error ? e.message : String(e) })

/**
 * Reads the additional files of many records, SCAN_BATCH ids per search, two searches at a time. Each batch is
 * handed to onBatch as soon as it is read, so results (and the match count) grow during the scan. When
 * shouldStop() turns true, batches not yet started are skipped and the scan ends with what it has.
 */
export async function scanSlim(
  client: AprimoClient,
  ids: string[],
  opts: { onBatch: (records: SlimRecord[], done: number, total: number) => void; shouldStop: () => boolean },
): Promise<{ stopped: boolean }> {
  const batches: string[][] = []
  for (let i = 0; i < ids.length; i += SCAN_BATCH) batches.push(ids.slice(i, i + SCAN_BATCH))
  let done = 0
  let stopped = false
  const report = (recs: SlimRecord[], n: number) => {
    done += n
    opts.onBatch(recs, Math.min(done, ids.length), ids.length)
  }
  await mapLimit(
    batches,
    2,
    async (batch) => {
      if (opts.shouldStop()) { stopped = true; return null }
      const expression = batch.map((id) => `Id = '${id}'`).join(" OR ")
      const r = await client.search.records({ searchExpression: { expression }, page: 1, pageSize: SCAN_BATCH } as never, SLIM_EXPANDER() as never)
      if (!r.ok) throw new ScanError(r.error?.message ?? "Search failed", r.status)
      const got = new Map<string, SlimRecord>()
      for (const rec of ((r.data as unknown as { items?: RawRecord[] })?.items ?? [])) got.set(key(rec.id), toSlim(rec))
      // Ids the search did not return (deleted, no permission) get a single read, which also gives a precise error.
      for (const id of batch) {
        if (got.has(key(id))) continue
        try {
          const one = await client.records.getById(id, SLIM_EXPANDER() as never)
          got.set(key(id), one.ok ? toSlim(one.data as unknown as RawRecord) : slimError(id, new Error(one.error?.message ?? `Could not read record (${one.status})`)))
        } catch (e) {
          got.set(key(id), slimError(id, e))
        }
      }
      report(Array.from(got.values()), batch.length)
      return null
    },
    undefined,
    (batch, e) => { report(batch.map((id) => slimError(id, e)), batch.length); return null },
  )
  return { stopped: stopped || opts.shouldStop() }
}
