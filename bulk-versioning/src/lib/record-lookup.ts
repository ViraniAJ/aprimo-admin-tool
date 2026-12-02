import { type Api, apiCall } from "@/lib/metadata-export"

// Checks a list of record ids against Aprimo: which exist (and you can see), with their titles and master file
// names (as Additional Files shows them: many records have no title, so the file name stands in). One search per
// LOOKUP_BATCH ids ("Id = '…' OR …"), a couple at a time. Used for pasted ids, so a typo or a record from another
// environment shows up before anything is run.

export const LOOKUP_BATCH = 100
/** Above this many ids the check is skipped (it would take hundreds of requests); the jobs report missing ones. */
export const LOOKUP_MAX = 20_000

const nid = (id: unknown) => String(id ?? "").replace(/[-{}]/g, "").toLowerCase()

export interface Found { title: string; fileName: string }
export interface Lookup { found: Map<string, Found>; checked: number; stopped: boolean }

/**
 * select-record: the title is opt-in ("returned only when requested", Aprimo's spec), and the master file's latest
 * version gives the file name. In plain JSON the master file comes back as masterFileLatestVersion; in HAL, under
 * _embedded.masterfilelatestversion: both are read.
 */
const HEADERS = () => ({ "select-record": "title,masterfilelatestversion" })
type Hit = { id: string; title?: string; masterFileLatestVersion?: { fileName?: string } | null; _embedded?: { masterfilelatestversion?: { fileName?: string } } }

export async function lookupRecords(api: Api, ids: string[], onProgress?: (done: number) => void, shouldStop?: () => boolean): Promise<Lookup> {
  const found = new Map<string, Found>()
  const headers = HEADERS()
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
        headers,
      })
      for (const r of (res?.items ?? []) as Hit[])
        found.set(nid(r.id), { title: r.title ?? "", fileName: (r.masterFileLatestVersion ?? r._embedded?.masterfilelatestversion)?.fileName ?? "" })
      done += batch.length
      onProgress?.(done)
    }
  }
  await Promise.all([worker(), worker()])
  return { found, checked: done, stopped }
}
