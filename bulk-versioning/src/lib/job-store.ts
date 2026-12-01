// Resume points for long runs (Additional Files › Find records: the chunked find and the add-from-file job).
//
// IndexedDB, not localStorage: a static collection's record id list (kept with the find job so it can resume) can run
// to millions of ids, far past localStorage's few megabytes. A database of its own, because browser-files.ts opens
// "aprimo-builder-tools" at version 1 and adding a store there would mean bumping that version under it.

const DB = "aprimo-builder-tools-jobs"
const STORE = "jobs"

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onerror = () => reject(req.error)
    req.onsuccess = () => resolve(req.result)
  })
}

async function run<T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = d.transaction(STORE, mode)
      const r = op(tx.objectStore(STORE))
      // Resolve once the transaction commits, so a saved resume point is really on disk before the run carries on.
      tx.oncomplete = () => resolve(r.result)
      tx.onerror = () => reject(tx.error ?? r.error)
      tx.onabort = () => reject(tx.error ?? new Error("Saving the resume point was aborted"))
    })
  } finally {
    d.close()
  }
}

export const jobStore = {
  get: <T>(key: string) => run<T | undefined>("readonly", (s) => s.get(key) as IDBRequest<T | undefined>),
  put: (key: string, value: unknown) => run("readwrite", (s) => s.put(value, key)).then(() => undefined),
  remove: (key: string) => run("readwrite", (s) => s.delete(key)).then(() => undefined),
}
