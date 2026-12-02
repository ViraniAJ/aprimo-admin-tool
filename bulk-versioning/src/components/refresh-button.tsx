import { useState } from "react"
import { RefreshCw } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"

// Reads a list (fields, classifications, collections) again, for items created in Aprimo since the page loaded.
// Nothing else on the page is reset. `onRefresh` returns how many items are new, for the toast.

export function RefreshButton({ onRefresh, what, disabled }: { onRefresh: () => Promise<number>; what: { one: string; many: string }; disabled?: boolean }) {
  const [busy, setBusy] = useState(false)
  async function go() {
    setBusy(true)
    try {
      const fresh = await onRefresh()
      toast.success(fresh > 0 ? `${fresh.toLocaleString()} new ${fresh === 1 ? what.one : what.many}` : `No new ${what.many}`)
    } catch (e) {
      toast.error(`Couldn't refresh the ${what.many}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs shrink-0" onClick={go} disabled={disabled || busy} title={`Read the ${what.many} again, to pick up any created in Aprimo since this page opened`}>
      <RefreshCw className={`w-3.5 h-3.5 ${busy ? "animate-spin" : ""}`} /> Refresh
    </Button>
  )
}

/** How many items in `next` weren't in `prev` (by id). */
export const countNew = (prev: Array<{ id: string }> | null | undefined, next: Array<{ id: string }>) => {
  const had = new Set((prev ?? []).map((x) => x.id))
  return next.filter((x) => !had.has(x.id)).length
}
