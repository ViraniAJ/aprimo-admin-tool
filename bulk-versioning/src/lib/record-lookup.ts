import { type Api, apiCall } from "@/lib/metadata-export"

// Checks a list of record ids against Aprimo: which exist (and you can see), with their titles. One search per
// LOOKUP_BATCH ids ("Id = '…' OR …"), a couple at a time. Used for pasted ids, so a typo or a record from another
// environment shows up before anything is run.

export const LOOKUP_BATCH = 100
/** Above this many ids the check is skipped (it would take hundreds of requests); the jobs report missing ones. */
export const LOOKUP_MAX = 20_000

const nid = (id: unknown) => String(id ?? "").replace(/[-{}]/g, "").toLowerCase()

export interface Lookup { found: Map<string, { title: string }>; checked: number; stopped: boolean }

export async function lookupRecords(api: Api, ids: string[], onProgress?: (done: number) => void, shouldStop?: () => boolean): Promise<Lookup> {
  const found = new Map<string, { title: string }>()
  const batches: string[][] = []
  for (let i = 0; i < ids.length; i += LOOKUP_BATCH) batches.push(ids.slice(i, i + LOOKUP_BATCH))
  let done = 0
  let next = 0
  let stopped = false
  async function worker() {
    while (next < batches.length) {
      if (shouldStop?.()) { stopped = true; return }
      const batch = batches[next++]
      const res = await apiCall(api, "POST", "search/records", {
        query: { skip: 0, take: batch.length },
        body: { searchExpression: { expression: batch.map((id) => `Id = '${id}'`).join(" OR ") } },
      })
      for (const r of (res?.items ?? []) as Array<{ id: string; title?: string }>) found.set(nid(r.id), { title: r.title ?? "" })
      done += batch.length
      onProgress?.(done)
    }
  }
  await Promise.all([worker(), worker()])
  return { found, checked: done, stopped }
}
