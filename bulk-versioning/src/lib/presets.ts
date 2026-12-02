import { type Api, ApiError, apiCall } from "@/lib/metadata-export"

// The tenant's rendition and crop presets, to pick from instead of typing names.
// - Rendition presets live in the .renditionPresets setting (older docs say .renditionPreset), one
//   <add name="…" format="…" usages="…" … /> entry per preset.
// - Crop presets live in the .downloadOrderPresets setting, in its <add name="cropImage"><presets> block (seen on
//   ps3): <add name="HD 720p" outputSize="fixedSize" width="1280" height="720" format="jpg" resolution="72"
//   colorSpace="RGB" />. The DAM's own Create crops with presets job carries each chosen preset as that definition
//   in JSON ({"Name","OutputSize","Width","Height","Format","Resolution","ColorSpace","Usages"}), so the full
//   attributes are kept (see cropDefinition). If that block isn't there, any setting with "crop" and "preset" in
//   its name is tried.
// - Reading a setting needs the role set on it ("Role required to change"). When a list can't be read, the form
//   falls back to typing names, and says why.

export interface Preset { name: string; detail: string; attrs: Record<string, string> }
export interface PresetList { presets: Preset[]; source: string | null; error: string | null }

/** The <add name="…" …/> entries of a setting value (or a JSON list of names). */
export function parsePresets(value: string): Preset[] {
  return parseAdds(value)
}

function parseAdds(value: string): Preset[] {
  const out: Preset[] = []
  const seen = new Set<string>()
  for (const m of value.matchAll(/<add\b([^>]*?)\/?>/gi)) {
    const attrs = new Map(Array.from(m[1].matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g), (a) => [a[1].toLowerCase(), a[2]] as const))
    const name = attrs.get("name")
    if (!name || seen.has(name)) continue
    seen.add(name)
    const size = attrs.get("outputsize") === "aspectRatio" && attrs.get("width") && attrs.get("height") ? `${attrs.get("width")}:${attrs.get("height")}`
      : attrs.get("width") && attrs.get("height") ? `${attrs.get("width")}×${attrs.get("height")}`
        : attrs.get("maxwidth") || attrs.get("maxheight") ? `max ${attrs.get("maxwidth") ?? "?"}×${attrs.get("maxheight") ?? "?"}` : attrs.get("ratio")
    const detail = [size, attrs.get("format"), attrs.get("usages") ?? attrs.get("purposes"), attrs.get("aiactions")].filter(Boolean).join(" · ")
    // Original attribute names (case kept), for the crop definition.
    const raw = Object.fromEntries(Array.from(m[1].matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g), (a) => [a[1], a[2]]))
    out.push({ name, detail, attrs: raw })
  }
  if (!out.length) {
    try {
      const j = JSON.parse(value)
      if (Array.isArray(j)) for (const x of j) { const name = typeof x === "string" ? x : x?.name ?? x?.Name; if (name && !seen.has(name)) { seen.add(name); out.push({ name, detail: "", attrs: typeof x === "object" ? x : { name } }) } }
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

/** The preset definition the CreatePresetCrops action takes, as the DAM sends it. */
export function cropDefinition(p: Preset): Record<string, unknown> {
  const a = Object.fromEntries(Object.entries(p.attrs).map(([k, v]) => [k.toLowerCase(), v]))
  const num = (v: string | undefined) => (v != null && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : v ?? null)
  return {
    Name: p.name, OutputSize: a.outputsize ?? null, Width: num(a.width), Height: num(a.height), Format: a.format ?? null,
    Resolution: num(a.resolution), ColorSpace: a.colorspace ?? null, Usages: a.usages ?? null,
  }
}

export async function loadCropPresets(api: Api): Promise<PresetList> {
  try {
    // Where ps3 keeps them: .downloadOrderPresets › <add name="cropImage"> › <presets>.
    const orders = await readSetting(api, ".downloadOrderPresets")
    const block = orders?.match(/<add\b[^>]*\bname\s*=\s*"cropImage"[^>]*>([\s\S]*?)<\/add>\s*(?=<add\b|<\/configuration>|$)/i)?.[1]
      ?? orders?.match(/name\s*=\s*"cropImage"[\s\S]*?<presets>([\s\S]*?)<\/presets>/i)?.[1]
    if (block) {
      const presets = parseAdds(block.replace(/^[\s\S]*?<presets>/i, ""))
      if (presets.length) return { presets, source: ".downloadOrderPresets (cropImage)", error: null }
    }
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
