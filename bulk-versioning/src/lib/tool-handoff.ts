import { jobStore } from "@/lib/job-store"

// Handing a file from one tool to another (Additional Files' large find → Bulk Record Actions). The File itself
// goes through IndexedDB (it survives structured cloning), so the other tab gets it without a download and a pick;
// where the file can't be read back (the desktop app), only where it was saved goes along.

const KEY = "tool-handoff.record-ids"
const MAX_AGE = 10 * 60_000

export interface Handoff { environment: string; file: File | null; where: string; at: number }

export const giveFile = (h: Omit<Handoff, "at">) => jobStore.put(KEY, { ...h, at: Date.now() })

/** The handoff for this environment, if a recent one is waiting; it is used up. */
export async function takeFile(environment: string): Promise<Handoff | null> {
  const h = await jobStore.get<Handoff>(KEY).catch(() => undefined)
  if (!h) return null
  await jobStore.remove(KEY).catch(() => {})
  return h.environment === environment && Date.now() - h.at < MAX_AGE ? h : null
}
