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
  | { action: "CreatePresetCrops"; presets: Array<Record<string, unknown>> }
  | { action: "CreateRenditions"; presets: string[] }
  | { action: "CreatePublicLinks" | "DeletePublicLinks"; presetType: PublicLinkPresetType; presetName?: string }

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
  // Aprimo's own CreatePresetCrops action "takes no parameters" (its API spec): it ignores any list and makes the tenant's default set
  // of crops. To make just the ticked presets, one CropImage action per preset is sent: it takes the name of a crop preset.
  if (op.action === "CreatePresetCrops") return op.presets.map((p) => ({ action: "CropImage", parameters: { preset: String(p.Name), name: String(p.Name) } }))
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

/** How many crop presets Aprimo kept on a job: the CropImage actions that carry a preset (0 when the job has none, null if it can't be read). */
export async function storedPresetCount(api: Api, id: string): Promise<number | null> {
  try {
    const j = await apiCall(api, "GET", `maintenancejob/${id}`)
    const actions = (Array.isArray(j?.actions) ? j.actions : []) as Array<{ action?: string; parameters?: Record<string, unknown> }>
    return actions.filter((a) => a.action === "CropImage" && typeof a.parameters?.preset === "string" && a.parameters.preset).length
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
