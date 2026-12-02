import { type Api, ApiError, apiCall } from "@/lib/metadata-export"

// The tenant's rendition and crop presets, to pick from instead of typing names.
// - Rendition presets live in the .renditionPresets setting (older docs say .renditionPreset), one
//   <add name="…" format="…" usages="…" … /> entry per preset.
// - Crop presets: Aprimo's spec doesn't name their setting, so the setting definitions are searched for one with
//   "crop" and "preset" in its name, and its <add name="…" /> entries are read the same way.
// - Reading a setting needs the role set on it ("Role required to change"). When a list can't be read, the form
//   falls back to typing names, and says why.

export interface Preset { name: string; detail: string }
export interface PresetList { presets: Preset[]; source: string | null; error: string | null }

/** The <add name="…" …/> entries of a setting value (or a JSON list of names). */
export function parsePresets(value: string): Preset[] {
  const out: Preset[] = []
  const seen = new Set<string>()
  for (const m of value.matchAll(/<add\b([^>]*?)\/?>/gi)) {
    const attrs = new Map(Array.from(m[1].matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g), (a) => [a[1].toLowerCase(), a[2]] as const))
    const name = attrs.get("name")
    if (!name || seen.has(name)) continue
    seen.add(name)
    const detail = [attrs.get("format"), attrs.get("usages"), attrs.get("aiactions"), attrs.get("width") && attrs.get("height") ? `${attrs.get("width")}×${attrs.get("height")}` : attrs.get("ratio")]
      .filter(Boolean).join(" · ")
    out.push({ name, detail })
  }
  if (!out.length) {
    try {
      const j = JSON.parse(value)
      if (Array.isArray(j)) for (const x of j) { const name = typeof x === "string" ? x : x?.name; if (name && !seen.has(name)) { seen.add(name); out.push({ name, detail: "" }) } }
    } catch { /* not JSON */ }
  }
  return out
}

async function readSetting(api: Api, name: string): Promise<string | null> {
  try {
    const s = await apiCall(api, "GET", `setting/${encodeURIComponent(name)}`)
    return typeof s?.value === "string" ? s.value : s?.value != null ? JSON.stringify(s.value) : null
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

const why = (e: unknown) => e instanceof ApiError && (e.status === 401 || e.status === 403)
  ? "you don't have the role needed to read this setting"
  : e instanceof Error ? e.message : String(e)

export async function loadRenditionPresets(api: Api): Promise<PresetList> {
  try {
    for (const name of [".renditionPresets", ".renditionPreset"]) {
      const v = await readSetting(api, name)
      if (v != null) return { presets: parsePresets(v), source: name, error: null }
    }
    return { presets: [], source: null, error: "no .renditionPresets setting was found" }
  } catch (e) {
    return { presets: [], source: null, error: why(e) }
  }
}

export async function loadCropPresets(api: Api): Promise<PresetList> {
  try {
    const names: string[] = []
    for (let page = 1; page <= 20; page++) {
      const res = await apiCall(api, "GET", "settingdefinitions", { query: { page, pageSize: 500 } })
      const items = (res?.items ?? res?._embedded?.items ?? []) as Array<{ name?: string }>
      for (const d of items) if (d.name && /crop/i.test(d.name) && /preset/i.test(d.name)) names.push(d.name)
      if (items.length < 500) break
    }
    for (const name of names) {
      const v = await readSetting(api, name)
      const presets = v ? parsePresets(v) : []
      if (presets.length) return { presets, source: name, error: null }
    }
    return { presets: [], source: null, error: names.length ? `the ${names.join(", ")} setting has no presets in it` : "no crop preset setting was found" }
  } catch (e) {
    return { presets: [], source: null, error: why(e) }
  }
}
