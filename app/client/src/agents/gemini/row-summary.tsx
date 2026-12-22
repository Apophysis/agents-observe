import { resolveEventColor } from '@/lib/event-icon-registry'
import type { EnrichedEvent, FrameworkDataApi } from '../types'

export function GeminiRowSummary({ event }: { event: EnrichedEvent; dataApi: FrameworkDataApi }) {
  const { iconColor } = resolveEventColor(event.iconId)
  return (
    <>
      {!event.dedupMode && (
        <span className="text-[10px] text-muted-foreground/40 shrink-0">{event.hookName}</span>
      )}
      {event.toolName && (
        <span
          className={`text-xs font-medium shrink-0 ${iconColor || 'text-blue-700 dark:text-blue-400'}`}
        >
          {event.toolName}
        </span>
      )}
      <span className="text-xs text-muted-foreground truncate flex-1 min-w-0">{event.summary}</span>
    </>
  )
}
