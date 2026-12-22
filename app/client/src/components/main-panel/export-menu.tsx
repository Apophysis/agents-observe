import { useQuery } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import { api } from '@/lib/api-client'
import { useEvents } from '@/hooks/use-events'
import { useAgents } from '@/hooks/use-agents'
import { useProcessedEvents } from '@/agents/event-processing-context'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  buildSessionExport,
  downloadText,
  exportFileName,
  EXPORT_MIME,
  type ExportFormat,
} from '@/lib/session-export'

const FORMATS: { format: ExportFormat; label: string; hint: string }[] = [
  { format: 'md', label: 'Markdown', hint: 'Readable report for PRs and issues' },
  { format: 'html', label: 'HTML', hint: 'Self-contained page to share' },
  { format: 'json', label: 'JSON', hint: 'Raw events, lossless' },
]

/** Scope-bar dropdown that downloads the selected session as a file. */
export function ExportMenu({ sessionId }: { sessionId: string }) {
  // Always export the full live event list, not a rewind/replay snapshot.
  const { data: rawEvents } = useEvents(sessionId)
  const agents = useAgents(sessionId, rawEvents)
  const { events } = useProcessedEvents()
  const { data: session } = useQuery({
    queryKey: ['session', sessionId],
    queryFn: () => api.getSession(sessionId),
    staleTime: 30_000,
  })

  const ready = !!session && !!rawEvents

  function handleExport(format: ExportFormat) {
    if (!session || !rawEvents) return
    const input = { session, agents, rawEvents, events }
    downloadText(
      buildSessionExport(input, format),
      exportFileName(input, format),
      EXPORT_MIME[format],
    )
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          title="Export session"
          disabled={!ready}
        >
          <Download className="h-3.5 w-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel>Export session</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {FORMATS.map((f) => (
          <DropdownMenuItem
            key={f.format}
            className="cursor-pointer flex-col items-start gap-0"
            onSelect={() => handleExport(f.format)}
          >
            <span>{f.label}</span>
            <span className="text-[11px] text-muted-foreground">{f.hint}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
