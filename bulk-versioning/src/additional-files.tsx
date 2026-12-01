import { useState } from "react"
import { Eraser, ListFilter } from "lucide-react"
import { RenditionCleanupPage } from "@/rendition-cleanup"
import { AdditionalFileFinderPage } from "@/additional-file-finder"

// Additional Files: one menu item, two tabs. Find records (read-only, plus adding records to a static collection)
// and Clean up (deletes additional files). Both stay mounted so switching tabs keeps each one's scan and filters.
// ?tab=cleanup opens the Clean up tab; anything else opens Find records.

type Tab = "find" | "cleanup"

export function AdditionalFilesPage() {
  const [tab, setTab] = useState<Tab>(() => (new URLSearchParams(window.location.search).get("tab") === "cleanup" ? "cleanup" : "find"))

  function pick(t: Tab) {
    setTab(t)
    const url = new URL(window.location.href)
    url.searchParams.set("tab", t)
    window.history.replaceState(null, "", url)
  }

  const tabs = [
    { id: "find" as const, label: "Find records", icon: ListFilter },
    { id: "cleanup" as const, label: "Clean up", icon: Eraser },
  ]

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <div className="px-6 pt-4 border-b border-border" role="tablist" aria-label="Additional Files">
        <div className="flex gap-1">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => pick(id)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm -mb-px border-b-2 transition-colors ${tab === id ? "border-primary text-foreground font-medium" : "border-transparent text-muted-foreground hover:text-foreground"}`}
            >
              <Icon className="w-4 h-4" /> {label}
            </button>
          ))}
        </div>
      </div>
      <div hidden={tab !== "find"}><AdditionalFileFinderPage /></div>
      <div hidden={tab !== "cleanup"}><RenditionCleanupPage /></div>
    </div>
  )
}
