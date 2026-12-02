import { useEffect, useMemo, useState } from "react"
import { Loader2 } from "lucide-react"
import type { createClient } from "aprimo-js"
import { ClassificationTreePicker, buildTree } from "@/components/classification-tree-picker"
import { RefreshButton, countNew } from "@/components/refresh-button"
import { classificationExpression } from "@/lib/file-finder"
import type { ClassificationNode } from "@/models"

// "From a classification" as a record source, shared by the Additional Files tabs: loads the tenant's
// classifications the first time it is shown, lets the user tick branches, and turns the ticks into a search
// expression and a short label.

type AprimoClient = ReturnType<typeof createClient>

export function useClassificationSource(client: AprimoClient | null, active: boolean) {
  const [nodes, setNodes] = useState<ClassificationNode[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())

  // Loaded only once the source is chosen; some tenants have thousands of classifications.
  useEffect(() => {
    if (!active || nodes || !client) return
    let cancelled = false
    fetchAll(client).then((all) => !cancelled && setNodes(all), (e) => !cancelled && setError(e instanceof Error ? e.message : String(e)))
    return () => { cancelled = true }
  }, [active, nodes, client])

  /** Reads the classifications again (for ones created since the page loaded); the ticks stay. Returns how many are new. */
  async function reload(): Promise<number> {
    if (!client) return 0
    const all = await fetchAll(client)
    const fresh = countNew(nodes, all)
    setNodes(all)
    setError(null)
    return fresh
  }

  const tree = useMemo(() => buildTree(nodes ?? []), [nodes])
  const expression = useMemo(() => classificationExpression(tree, selected), [tree, selected])
  const label = useMemo(() => {
    const byId = new Map((nodes ?? []).map((c) => [c.id, c.labels?.[0]?.value ?? c.name]))
    // Name only the top of each ticked branch: "Footwear, Summer 2026", not every child too.
    const tops = (nodes ?? []).filter((c) => selected.has(c.id) && !(c.parentId && selected.has(c.parentId))).map((c) => byId.get(c.id) ?? c.id)
    return tops.length > 3 ? `${tops.slice(0, 3).join(", ")} and ${tops.length - 3} more` : tops.join(", ")
  }, [nodes, selected])

  return { nodes, error, selected, setSelected, expression, label, ready: selected.size > 0, reload }
}

async function fetchAll(client: AprimoClient): Promise<ClassificationNode[]> {
  const all: ClassificationNode[] = []
  for await (const page of client.classifications.getPaged({ pageSize: 1000 } as never, undefined, "*")) {
    if (!page.ok) throw new Error(page.error?.message ?? "Could not list classifications")
    all.push(...((page.data?.items ?? []) as unknown as ClassificationNode[]))
  }
  return all
}

export function ClassificationSourcePicker({ source, onChange, disabled }: { source: ReturnType<typeof useClassificationSource>; onChange?: () => void; disabled?: boolean }) {
  return (
    <>
      {source.error && <p className="text-xs text-destructive">{source.error}</p>}
      {!source.nodes && !source.error && <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading classifications…</p>}
      {source.nodes && <ClassificationTreePicker nodes={source.nodes} selected={source.selected} onChange={(next) => { source.setSelected(next); onChange?.() }} disabled={disabled} maxHeight={260} />}
      <div className="flex items-center gap-2">
        <p className="text-[11px] text-muted-foreground flex-1">Records in the ticked classifications. Ticking a parent includes everything under it; untick a child to leave it out.</p>
        {source.nodes && <RefreshButton onRefresh={source.reload} what={{ one: "classification", many: "classifications" }} disabled={disabled} />}
      </div>
    </>
  )
}
