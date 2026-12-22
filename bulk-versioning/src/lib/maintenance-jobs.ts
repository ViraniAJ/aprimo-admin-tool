import { type Api, ApiError, apiCall } from "@/lib/metadata-export"
import type { TagSpec, TagMode } from "@/lib/record-tags"

// Maintenance jobs for many records (Aprimo DAM REST API, POST /api/core/maintenancejobs): one request hands Aprimo
// up to JOB_SIZE records and the actions to run on each, and Aprimo works through them on its own job queue. Far
// lighter than one record update per request.
// - Job type "Record" with one target per record is what the DAM's own maintenance dialog sends ("Maintenance on N
//   record(s)"), and it takes every action. "BulkRecord" (one target holding all the ids) supports only some
//   actions: ps3 refused CreatePresetCrops with "BulkRecordMaintenanceJob not supported by maintenance action
//   CreatePresetCropsAction". So Record comes first, and the run switches type if Aprimo says one isn't supported.
//
// - Used for tags (OverwriteField / AppendToField / RemoveFromField, ClassifyRecord / UnclassifyRecord) and for
//   the "Run a maintenance job" tab (CreatePresetCrops, CreateRenditions, CreatePublicLinks, DeletePublicLinks).
// - JOB_SIZE records per job: small enough that one failed or slow job is a small part of the run.
// - Progress: GET /maintenancejob/{id} (status, targetsCount, failedTargetsCount); the failures come from
//   GET /maintenancejob/{id}/targets (errorDetails per target).
// - Notifications are switched off: dozens of jobs would otherwise mean dozens of emails.
// Shapes are from Aprimo's published OpenAPI spec (developers.aprimo.com, DAM OpenAPI specification).

export const JOB_SIZE = 500
export type JobType = "Record" | "BulkRecord"
/** Aprimo turned the job type down for this action ("… not supported by maintenance action …"). */
export const typeNotSupported = (e: unknown) => /not supported/i.test(e instanceof Error ? e.message : String(e))

export type MaintenanceOp =
  /** `presets`: the chosen crop presets' definitions, as the DAM sends them (see presets.ts › cropDefinition). */
  | { action: "CreatePresetCrops"; presets: Array<Record<string, unknown>>; format?: CropFormat }
  | { action: "CreateRenditions"; presets: string[] }
  | { action: "CreatePublicLinks" | "DeletePublicLinks"; presetType: PublicLinkPresetType; presetName?: string }

/** How the crop presets are put in the job. The DAM stores them as a JSON string of definitions, but the REST API has kept an
 *  empty list for both a list of definitions and that string, so the other shapes can be tried (one record, read back). */
export type CropFormat = "names" | "camel" | "string" | "objects"
export const CROP_FORMATS: Array<[CropFormat, string]> = [
  ["names", "List of preset names"],
  ["camel", "Definitions with lowercase keys"],
  ["string", "Definitions as a JSON string"],
  ["objects", "List of definitions"],
]

export type PublicLinkPresetType = "All" | "OriginalFile" | "Crop" | "Rendition" | "AdaptiveStreaming"

export interface JobAction { action: string; parameters?: Record<string, unknown> }

/** One job sent to Aprimo, as kept with the run. */
export interface SubmittedJob { id: string; count: number; status: string; failed: number; message?: string | null }

const DONE = new Set(["Success", "Failed", "PartiallyFailed", "Cancelled"])
export const jobDone = (j: SubmittedJob) => DONE.has(j.status)

export function describeOp(op: MaintenanceOp): string {
  if (op.action === "CreatePresetCrops") return `Create preset crops: ${op.presets.map((p) => String(p.Name)).join(", ")}`
  if (op.action === "CreateRenditions") return `Create renditions: ${op.presets.join(", ")}`
  const what = op.presetType === "All" ? "all presets" : op.presetName ? `${op.presetType.toLowerCase()} preset ${op.presetName}` : op.presetType === "OriginalFile" ? "the original file" : op.presetType
  return `${op.action === "CreatePublicLinks" ? "Create" : "Delete"} public links (${what})`
}

export function opActions(op: MaintenanceOp): JobAction[] {
  if (op.action === "CreatePresetCrops") {
    const lower = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.charAt(0).toLowerCase() + k.slice(1), v]))
    const presets: unknown =
      op.format === "string" ? JSON.stringify(op.presets)
        : op.format === "objects" ? op.presets
          : op.format === "camel" ? op.presets.map(lower)
            : op.presets.map((p) => String(p.Name))
    return [{ action: "CreatePresetCrops", parameters: { presets } }]
  }
  if (op.action === "CreateRenditions") return [{ action: "CreateRenditions", parameters: { presets: op.presets } }]
  const preset: Record<string, string> = { presetType: op.presetType }
  if (op.presetName) preset.presetName = op.presetName
  return [{ action: op.action, parameters: { presets: [preset] } }]
}

/** The actions that put a tag on (or take it off) every record of a job. */
export function tagActions(t: TagSpec, mode: TagMode): JobAction[] {
  if (t.kind === "classification") return [{ action: mode === "add" ? "ClassifyRecord" : "UnclassifyRecord", parameters: { classificationId: t.id } }]
  const f = t.field
  const lang = f.localized ? { languageId: t.languageId } : {}
  const item = f.dataType === "OptionList" ? t.optionId ?? "" : t.value
  if (f.dataType === "SingleLineText" || f.dataType === "MultiLineText") {
    // A text field holds one value: tagging overwrites it, removing clears it (only on these records).
    return [{ action: "OverwriteField", parameters: { fieldId: f.id, value: mode === "add" ? t.value : "", ...lang } }]
  }
  if (mode === "remove") return [{ action: "RemoveFromField", parameters: { fieldId: f.id, value: item, ...lang } }]
  if (f.dataType === "OptionList" && !f.multi) return [{ action: "OverwriteField", parameters: { fieldId: f.id, value: [item], ...lang } }]
  return [{ action: "AppendToField", parameters: { fieldId: f.id, value: item, ...lang } }]
}

/** Creates a maintenance job on the records; returns its id. Throws ApiError (with the status) when Aprimo refuses. */
export async function createBulkJob(api: Api, recordIds: string[], actions: JobAction[], title: string, type: JobType = "Record", signal?: AbortSignal): Promise<string> {
  const targets = type === "Record" ? recordIds.map((recordId) => ({ recordId })) : [{ recordIds }]
  const res = await apiCall(api, "POST", "maintenancejobs", {
    body: { type, targets, actions, title, disableNotification: true, priority: "Medium" },
    signal,
  })
  const id = res?.id ?? res?._links?.self?.href?.split("/").pop()
  if (!id) throw new Error("Aprimo accepted the job but didn't return its id")
  return String(id)
}

export async function readJob(api: Api, id: string, signal?: AbortSignal): Promise<Pick<SubmittedJob, "status" | "failed" | "message">> {
  const j = await apiCall(api, "GET", `maintenancejob/${id}`, { signal })
  return { status: String(j?.status ?? "Pending"), failed: Number(j?.failedTargetsCount ?? 0), message: j?.message ?? null }
}

/** How many presets Aprimo stored on a job's first action (the list or a JSON string of one); null if it can't be read. */
export async function storedPresetCount(api: Api, id: string): Promise<number | null> {
  try {
    const j = await apiCall(api, "GET", `maintenancejob/${id}`)
    let p = j?.actions?.[0]?.parameters?.presets as unknown
    if (typeof p === "string") {
      const text: string = p
      try { p = JSON.parse(text) } catch { return text.trim() ? 1 : 0 }
    }
    return Array.isArray(p) ? p.length : p == null ? 0 : 1
  } catch {
    return null
  }
}

/** The first few failure messages of a job. */
export async function jobFailures(api: Api, id: string, limit = 5): Promise<string[]> {
  try {
    const res = await apiCall(api, "GET", `maintenancejob/${id}/targets`, { query: { pageSize: 50 } })
    return ((res?.items ?? []) as Array<{ objectId?: string; recordId?: string; errorDetails?: string; message?: string }>)
      .filter((t) => t.errorDetails || t.message)
      .slice(0, limit)
      .map((t) => `${t.objectId ?? t.recordId ?? "?"}: ${t.errorDetails ?? t.message}`)
  } catch {
    return []
  }
}

/** Aprimo turned the job down for good (not a rate limit or a server hiccup): the caller may fall back. */
export const refused = (e: unknown) => e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429
