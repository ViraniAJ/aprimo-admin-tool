import type { createClient } from "aprimo-js"
import { collectionRecordIds } from "@/lib/rendition-cleanup"
import { createStaticCollection } from "@/lib/file-finder"

// Adding records to static collections, in parts. Aprimo holds at most COLLECTION_MAX records in one static
// collection (tested on ps3: 5,000 went in, the rest were refused), so a larger set goes into "Name (part 1)",
// "Name (part 2)"…, each created only when the one before is full.
//
// - New collection: when the total is known and over the per-part size, the parts are numbered from the start;
//   otherwise the first one has exactly the name given and any overflow continues at "(part 2)".
// - Existing collection: filled up to the per-part size, then "<its name> (part 2)" and onward.
// - The ids already in the collection being filled are read first and skipped ("already in"), so they don't use
//   room; on a resume the current part is read again, so its size is what Aprimo says, not what was saved.
// - If Aprimo refuses a batch because the collection is full anyway (someone else added records meanwhile), that
//   part is closed and the batch goes into the next one instead of failing.
//
// FillState is plain data, saved with the job (IndexedDB) after every change, before a new part is used, so a
// resume never creates the same part twice.

type AprimoClient = ReturnType<typeof createClient>

/** The most records Aprimo keeps in one static collection. */
export const COLLECTION_MAX = 5_000
/** Record ids per collection update request. */
export const ADD_BATCH = 100

export type FillBase = { kind: "new"; name: string; description: string } | { kind: "existing"; id: string; name: string }
export interface Part { id: string; name: string; added: number; size: number; full?: boolean }
export interface FillState {
  base: FillBase
  perPart: number
  /** New collections carry "(part k)" from the first one (the total was known to need more than one). */
  numbered: boolean
  parts: Part[]
}

const nid = (id: string) => id.replace(/[-{}]/g, "").toLowerCase()
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function newFill(base: FillBase, perPart: number, total: number | null, existingSize = 0): FillState {
  const per = Math.max(1, Math.min(COLLECTION_MAX, Math.floor(perPart)))
  return {
    base,
    perPart: per,
    numbered: base.kind === "new" && total != null && total > per,
    parts: base.kind === "existing" ? [{ id: base.id, name: base.name, added: 0, size: existingSize }] : [],
  }
}

/** The name of part k (1-based). */
export function partName(f: Pick<FillState, "base" | "numbered">, k: number): string {
  if (k === 1 && (f.base.kind === "existing" || !f.numbered)) return f.base.name
  return `${f.base.name} (part ${k})`
}

/** What a run of `total` records will make: each collection's name and how many records go into it. */
export function planParts(f: Pick<FillState, "base" | "numbered" | "perPart">, total: number, existingSize = 0): Array<{ name: string; count: number; existing?: boolean }> {
  const out: Array<{ name: string; count: number; existing?: boolean }> = []
  let left = Math.max(0, total)
  if (f.base.kind === "existing") {
    const room = Math.max(0, f.perPart - existingSize)
    out.push({ name: f.base.name, count: Math.min(left, room), existing: true })
    left -= Math.min(left, room)
  }
  while (left > 0) {
    const n = Math.min(left, f.perPart)
    out.push({ name: partName(f, out.length + 1), count: n })
    left -= n
  }
  if (!out.length) out.push({ name: partName(f, 1), count: 0 })
  return out
}

/** One sentence describing the plan, for the card and the confirmation. */
export function describePlan(f: Pick<FillState, "base" | "numbered" | "perPart">, total: number, existingSize = 0): string {
  const plan = planParts(f, total, existingSize)
  const fresh = plan.filter((p) => !p.existing)
  const n = (x: number) => x.toLocaleString()
  if (f.base.kind === "existing") {
    const room = Math.max(0, f.perPart - existingSize)
    if (!fresh.length) return `${n(total)} record${total === 1 ? "" : "s"} fit in ${f.base.name} (${n(existingSize)} of ${n(f.perPart)} now, room for ${n(room)}).`
    return `${f.base.name} has room for ${n(room)} (it holds ${n(existingSize)} of ${n(f.perPart)}), so the other ${n(total - room)} go into ${fresh.length === 1 ? "a new collection" : `${fresh.length} new collections`}: ${fresh.map((p) => `${p.name} (${n(p.count)})`).join(", ")}.`
  }
  if (plan.length === 1) return `Creates ${plan[0].name} with ${n(total)} record${total === 1 ? "" : "s"}.`
  return `${n(total)} records is more than one collection can hold (${n(f.perPart)}), so this creates ${plan.length} collections: ${plan.map((p) => `${p.name} (${n(p.count)})`).join(", ")}.`
}

/** A refusal that means "this collection is full". Aprimo's exact wording isn't documented, so match loosely. */
export const isFullError = (msg: string) => /\b5,?000\b|maximum|max(imum)? (number|count)|limit|exceed|too many|full/i.test(msg) && !/rate limit/i.test(msg)

/** collections.updateRecords with retries for rate limits, server errors and network failures. Null when it worked. */
export async function addBatch(client: AprimoClient, collectionId: string, ids: string[]): Promise<string | null> {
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

/** The ids in a static collection (normalised), to measure it and to skip what is already there. */
export async function collectionIds(client: AprimoClient, id: string): Promise<Set<string>> {
  const { ids } = await collectionRecordIds(client, id, 1_000_000)
  return new Set(ids.map(nid))
}

export interface AddOutcome { added: number; already: number; failed: number; errors: string[] }

/** Adds ids to the collection(s) of a FillState, creating parts as they are needed. */
export class CollectionFiller {
  private skip = new Set<string>()
  private ready = false

  constructor(
    private client: AprimoClient,
    public state: FillState,
    /** Saves the state; called before a new part is used and after every batch. */
    private save: (s: FillState) => Promise<void>,
    private onCreated?: (c: { id: string; name: string; description: string }) => void,
  ) {}

  /** Reads the part being filled (its real size, and its ids to skip). */
  async prepare(): Promise<void> {
    const cur = this.state.parts[this.state.parts.length - 1]
    if (cur && !cur.full) {
      this.skip = await collectionIds(this.client, cur.id)
      this.state = { ...this.state, parts: this.state.parts.map((p) => (p === cur ? { ...p, size: this.skip.size } : p)) }
      await this.save(this.state)
    }
    this.ready = true
  }

  private current(): Part | null {
    const cur = this.state.parts[this.state.parts.length - 1]
    return cur && !cur.full && cur.size < this.state.perPart ? cur : null
  }

  private async nextPart(): Promise<Part> {
    const k = this.state.parts.length + 1
    const name = partName(this.state, k)
    const description = this.state.base.kind === "new" ? this.state.base.description : ""
    const id = await createStaticCollection(this.client, name, description)
    const part: Part = { id, name, added: 0, size: 0 }
    this.state = { ...this.state, parts: [...this.state.parts, part] }
    this.skip = new Set()
    // Saved straight away, so a resume never creates the same part twice.
    await this.save(this.state)
    this.onCreated?.({ id, name, description })
    return part
  }

  private update(id: string, change: (p: Part) => Part) {
    this.state = { ...this.state, parts: this.state.parts.map((p) => (p.id === id ? change(p) : p)) }
  }

  async add(rawIds: string[]): Promise<AddOutcome> {
    if (!this.ready) await this.prepare()
    const out: AddOutcome = { added: 0, already: 0, failed: 0, errors: [] }
    const queue: string[] = []
    const seen = new Set<string>()
    for (const raw of rawIds) {
      const id = nid(raw)
      if (this.skip.has(id) || seen.has(id)) out.already++
      else { seen.add(id); queue.push(id) }
    }
    let rollovers = 0
    while (queue.length) {
      const cur = this.current() ?? (await this.nextPart())
      const slice = queue.splice(0, Math.min(ADD_BATCH, this.state.perPart - cur.size))
      const err = await addBatch(this.client, cur.id, slice)
      if (err && isFullError(err) && rollovers < 3) {
        // Full after all: close this part and put the batch in the next one.
        rollovers++
        this.update(cur.id, (p) => ({ ...p, full: true }))
        queue.unshift(...slice)
        await this.save(this.state)
        continue
      }
      if (err) {
        out.failed += slice.length
        out.errors.push(`${slice.length} record${slice.length === 1 ? "" : "s"} → ${cur.name}: ${err}`)
      } else {
        out.added += slice.length
        for (const id of slice) this.skip.add(id)
        this.update(cur.id, (p) => ({ ...p, size: p.size + slice.length, added: p.added + slice.length }))
      }
      await this.save(this.state)
    }
    return out
  }
}
