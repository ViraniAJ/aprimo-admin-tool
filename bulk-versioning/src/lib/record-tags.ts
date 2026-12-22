import type { createClient } from "aprimo-js"
import { type Api, apiCall, NEUTRAL_LANGUAGE } from "@/lib/metadata-export"

// Tagging records: set a value in a metadata field (or add a classification) on a list of records, so they can be
// found again with one DAM search, for example to run a maintenance job on them. And the reverse: remove the tag.
//
// - Fields offered: record fields (not file or classification-profile fields) that aren't read-only, of a type a
//   tag makes sense in: single- and multi-line text (the value replaces what is there), text lists (the value is
//   added), option lists (single: the option replaces the current one; multiple: it is added).
// - Each batch of ids is read first (one search request for up to 100 records, only that field), so a record that
//   already has the tag isn't saved again, a replaced value is counted, and "remove" only clears the tag itself.
// - Then one update per record, a few at a time. Only that one field (or classification) is sent.
// - Every update saves the record: its modified date changes, the audit trail gets an entry and rules that run on
//   save fire. The UI says so before it starts.

type AprimoClient = ReturnType<typeof createClient>

export const TAG_BATCH = 100
const PARALLEL = 4
const nid = (id: unknown) => String(id ?? "").replace(/[-{}]/g, "").toLowerCase()
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

export type TagFieldType = "SingleLineText" | "MultiLineText" | "TextList" | "OptionList"
const TAG_TYPES = new Set<string>(["SingleLineText", "MultiLineText", "TextList", "OptionList"])

export interface TagField {
  id: string
  name: string
  label: string
  dataType: TagFieldType
  /** Option lists: more than one option can be chosen. */
  multi: boolean
  /** Field values are per language ("Multiple") rather than one value for all ("Single"). */
  localized: boolean
  options: Array<{ id: string; name: string; label: string }>
  /** Whether the field is marked searchable in Aprimo; null when the field definition doesn't say. */
  searchable: boolean | null
}

export type TagSpec =
  | { kind: "field"; field: TagField; languageId: string; value: string; optionId?: string }
  | { kind: "classification"; id: string; label: string }

export type TagMode = "add" | "remove"

/** The fields a tag can go in, sorted by label. */
/** Aprimo's field definition flags searchability under one of a few names; null when none is present. */
function searchableOf(raw: Record<string, unknown>): boolean | null {
  for (const k of ["isSearchable", "searchable", "isIndexed", "indexed", "includeInSearch"]) if (typeof raw[k] === "boolean") return raw[k] as boolean
  return null
}

export async function loadTagFields(client: AprimoClient): Promise<TagField[]> {
  const out: TagField[] = []
  for await (const page of client.fieldDefinitions.getPaged({ pageSize: 500 })) {
    if (!page.ok) throw new Error(page.error?.message ?? "Could not read the field definitions")
    for (const raw of (page.data?.items ?? []) as unknown as Array<Record<string, unknown>>) {
      const dataType = String(raw.dataType ?? "")
      const scope = String(raw.scope ?? "RecordContent")
      if (!TAG_TYPES.has(dataType) || raw.isReadOnly === true || !scope.startsWith("RecordContent")) continue
      const items = Array.isArray(raw.items) ? (raw.items as Array<{ id: string; name: string; label?: string }>) : []
      out.push({
        id: nid(raw.id), name: String(raw.name ?? ""), label: String(raw.label || raw.name || ""), dataType: dataType as TagFieldType,
        multi: raw.acceptMultipleOptions === true, localized: raw.languageMode === "Multiple",
        options: items.map((i) => ({ id: nid(i.id), name: i.name, label: i.label || i.name })),
        searchable: searchableOf(raw),
      })
    }
  }
  return out.sort((a, b) => a.label.localeCompare(b.label))
}

/** A short description, e.g. `Batch tag = "Missing 1:1"` or `classification Summer 2026`. */
export function describeTag(t: TagSpec): string {
  if (t.kind === "classification") return `classification ${t.label}`
  if (t.field.dataType === "OptionList") return `${t.field.label} = ${t.field.options.find((o) => o.id === t.optionId)?.label ?? t.value}`
  return `${t.field.label} = "${t.value}"`
}

/** Asset Studio's results page for a search expression (not the content workspace): select all there, then run a maintenance job. */
/** The field's settings page in Aprimo, where "Searching on this field is enabled" is ticked. */
export const fieldDefinitionUrl = (environment: string, fieldName: string) => `https://${environment}.dam.aprimo.com/System/FieldDefinitions/${encodeURIComponent(fieldName)}`
export const assetStudioSearchUrl = (environment: string, expression: string) => `https://${environment}.dam.aprimo.com/Assets/Records/?defaultSearch=${encodeURIComponent(`expr: ${expression}`)}`

/** The DAM search that finds the tagged records. */
export function tagSearch(t: TagSpec): string {
  const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`
  if (t.kind === "classification") return `Classification = ${q(t.id)}`
  if (t.field.dataType === "OptionList") return `${t.field.name} = ${q(t.field.options.find((o) => o.id === t.optionId)?.name ?? t.value)}`
  return `${t.field.name} = ${q(t.value)}`
}

/** The same search as Asset Studio wants it: its search names a field by its label (the Core API's names it by name; Asset Studio answers "the specified field does not exist" to a name that differs from the label). The label is quoted because a space in it otherwise breaks the search. */
export function assetStudioSearch(t: TagSpec): string {
  if (t.kind === "classification") return tagSearch(t)
  const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`
  if (t.field.dataType === "OptionList") return `${q(t.field.label)} = ${q(t.field.options.find((o) => o.id === t.optionId)?.label ?? t.value)}`
  return `${q(t.field.label)} = ${q(t.value)}`
}

/** One field's values in one language, from a record read with select-record-fields. */
interface Current { text: string; list: string[] }
type RawField = { id?: string; fieldName?: string; localizedValues?: Array<{ languageId?: string; value?: unknown; values?: unknown[] }> }

function currentOf(rec: { _embedded?: { fields?: { items?: RawField[] } }; fields?: { items?: RawField[] } | RawField[] }, t: Extract<TagSpec, { kind: "field" }>): Current {
  const items = rec._embedded?.fields?.items ?? (Array.isArray(rec.fields) ? rec.fields : rec.fields?.items) ?? []
  const f = items.find((x) => nid(x.id) === t.field.id || String(x.fieldName ?? "").toLowerCase() === t.field.name.toLowerCase())
  const lang = t.field.localized ? t.languageId : NEUTRAL_LANGUAGE
  const vals = (f?.localizedValues ?? []).filter((v) => nid(v.languageId ?? NEUTRAL_LANGUAGE) === nid(lang))
  // Some tenants return a list as one entry with values[], some as one entry per value: take both.
  const list = vals.flatMap((v) => (Array.isArray(v.values) ? v.values : v.value != null ? [v.value] : [])).map((x) => String(x))
  return { text: list.length === 1 ? list[0] : list.join(", "), list: t.field.dataType === "OptionList" ? list.map(nid) : list }
}

/** The new value for a record, or null when nothing needs to change. `replaced` when another value is overwritten. */
function nextValue(cur: Current, t: Extract<TagSpec, { kind: "field" }>, mode: TagMode): { value: { value?: string; values?: string[] }; replaced: boolean } | null {
  const f = t.field
  if (f.dataType === "SingleLineText" || f.dataType === "MultiLineText") {
    const has = cur.text === t.value
    if (mode === "add") return has ? null : { value: { value: t.value }, replaced: cur.text.trim() !== "" }
    return has ? { value: { value: "" }, replaced: false } : null
  }
  const item = f.dataType === "OptionList" ? t.optionId ?? "" : t.value
  const has = cur.list.includes(item)
  if (mode === "add") {
    if (has && (f.dataType !== "OptionList" || f.multi || cur.list.length === 1)) return null
    if (f.dataType === "OptionList" && !f.multi) return { value: { values: [item] }, replaced: cur.list.length > 0 }
    return { value: { values: [...cur.list, item] }, replaced: false }
  }
  return has ? { value: { values: cur.list.filter((x) => x !== item) }, replaced: false } : null
}

export interface TagOutcome {
  /** Saved with the tag (or with it removed). */
  changed: number
  /** Already as wanted: not saved. */
  unchanged: number
  /** Had another value in the field, now replaced (single-value fields only). */
  replaced: number
  failed: number
  errors: string[]
}

/** records.update with retries for rate limits, server errors and network failures. Null when it worked. */
async function updateRecord(client: AprimoClient, id: string, body: Record<string, unknown>): Promise<string | null> {
  let last = ""
  for (let attempt = 0; attempt < 8; attempt++) {
    let r: { ok: boolean; status: number; error?: { message?: string } }
    try {
      r = await client.records.update(id, body as never)
    } catch (e) {
      last = e instanceof Error ? e.message : String(e)
      await pause(Math.min(30_000, 1000 * 2 ** attempt))
      continue
    }
    if (r.ok) return null
    last = r.error?.message ?? `Update failed (${r.status})`
    if (r.status === 429 || r.status >= 500 || !r.status) { await pause(Math.min(30_000, 1000 * 2 ** attempt)); continue }
    return last
  }
  return last || "Update failed"
}

async function pool<T>(items: T[], n: number, work: (x: T) => Promise<void>) {
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await work(items[i++]) }))
}

/** Reads the field for up to TAG_BATCH records: their current values, and which ids came back at all. */
async function readBatch(api: Api, ids: string[], t: Extract<TagSpec, { kind: "field" }>, signal?: AbortSignal): Promise<Map<string, Current>> {
  const expression = ids.map((id) => `Id = '${id}'`).join(" OR ")
  const res = await apiCall(api, "POST", "search/records", {
    query: { skip: 0, take: ids.length },
    body: { searchExpression: { expression } },
    headers: { "select-record": "fields", "select-record-fields": t.field.name },
    signal,
  })
  const out = new Map<string, Current>()
  for (const r of (res?.items ?? []) as Array<{ id: string }>) out.set(nid(r.id), currentOf(r as never, t))
  return out
}

/** readBatch, falling back to one record at a time when the batch fails (one bad record can fail a whole read). */
async function readCurrent(api: Api, ids: string[], t: Extract<TagSpec, { kind: "field" }>, signal?: AbortSignal): Promise<{ current: Map<string, Current>; unreadable: Map<string, string> }> {
  const unreadable = new Map<string, string>()
  try {
    return { current: await readBatch(api, ids, t, signal), unreadable }
  } catch {
    const current = new Map<string, Current>()
    await pool(ids, PARALLEL, async (id) => {
      try { for (const [k, v] of await readBatch(api, [id], t, signal)) current.set(k, v) } catch (e) { unreadable.set(id, e instanceof Error ? e.message : String(e)) }
    })
    return { current, unreadable }
  }
}

/** Tags (or untags) one batch of ids. */
export async function tagBatch(client: AprimoClient, api: Api, rawIds: string[], t: TagSpec, mode: TagMode, signal?: AbortSignal): Promise<TagOutcome> {
  const out: TagOutcome = { changed: 0, unchanged: 0, replaced: 0, failed: 0, errors: [] }
  const ids = Array.from(new Set(rawIds.map(nid)))
  out.unchanged += rawIds.length - ids.length
  const fail = (id: string, msg: string) => { out.failed++; if (out.errors.length < 5) out.errors.push(`${id}: ${msg}`) }

  if (t.kind === "classification") {
    await pool(ids, PARALLEL, async (id) => {
      const body = { classifications: mode === "add" ? { addOrUpdate: [{ id: t.id }] } : { addOrUpdate: [], remove: [{ id: t.id }] } }
      const err = await updateRecord(client, id, body)
      if (err) fail(id, err)
      else out.changed++
    })
    return out
  }

  const { current, unreadable } = await readCurrent(api, ids, t, signal)
  const lang = t.field.localized ? t.languageId : NEUTRAL_LANGUAGE
  await pool(ids, PARALLEL, async (id) => {
    const cur = current.get(id)
    if (!cur) { fail(id, unreadable.has(id) ? `Could not read the record: ${unreadable.get(id)}` : "Not returned by Aprimo: deleted, or not visible to you"); return }
    const next = nextValue(cur, t, mode)
    if (!next) { out.unchanged++; return }
    const body = { fields: { addOrUpdate: [{ id: t.field.id, localizedValues: [{ languageId: lang, ...next.value }] }] } }
    const err = await updateRecord(client, id, body)
    if (err) fail(id, err)
    else { out.changed++; if (next.replaced) out.replaced++ }
  })
  return out
}

/** For the confirmation: how many of a few sample records already hold another value in a single-value field. */
export async function sampleExisting(api: Api, ids: string[], t: TagSpec): Promise<{ checked: number; other: number; same: number; example: string | null }> {
  if (t.kind !== "field" || !ids.length) return { checked: 0, other: 0, same: 0, example: null }
  const { current: cur } = await readCurrent(api, ids.slice(0, 25).map(nid), t)
  let other = 0
  let same = 0
  let example: string | null = null
  for (const c of cur.values()) {
    const next = nextValue(c, t, "add")
    if (!next) same++
    else if (next.replaced) { other++; example ??= c.text }
  }
  return { checked: cur.size, other, same, example }
}
