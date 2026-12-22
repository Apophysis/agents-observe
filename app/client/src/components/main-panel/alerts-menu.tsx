import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, OctagonAlert } from 'lucide-react'
import { api } from '@/lib/api-client'
import { useProcessedEvents } from '@/agents/event-processing-context'
import { useUIStore } from '@/stores/ui-store'
import { detectAlerts, type SessionAlert } from '@/lib/alerts'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'

const STUCK_RECHECK_MS = 30_000

function timeOfDay(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

/**
 * Scope-bar alerts indicator. Hidden when the session is clean; otherwise a
 * badge with the alert count that opens a list. Clicking an alert scrolls the
 * event stream to the offending event.
 */
export function AlertsMenu({ sessionId }: { sessionId: string }) {
  const { events } = useProcessedEvents()
  const setScrollToEventId = useUIStore((s) => s.setScrollToEventId)
  const setAutoFollow = useUIStore((s) => s.setAutoFollow)
  const [open, setOpen] = useState(false)

  const { data: session } = useQuery({
    queryKey: ['session', sessionId],
    queryFn: () => api.getSession(sessionId),
    staleTime: 30_000,
  })
  const sessionActive = session?.status === 'active'

  // The stuck-tool rule depends on wall-clock time, so re-run detection
  // periodically while the session is live even if no events arrive.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!sessionActive) return
    const id = setInterval(() => setNow(Date.now()), STUCK_RECHECK_MS)
    return () => clearInterval(id)
  }, [sessionActive])

  const alerts = useMemo(
    () => detectAlerts(events, { sessionActive, now: Math.max(now, Date.now()) }),
    [events, sessionActive, now],
  )

  if (alerts.length === 0) return null

  const critical = alerts.some((a) => a.severity === 'critical')

  function jumpTo(alert: SessionAlert) {
    // Stop auto-follow so the stream doesn't immediately scroll away again.
    setAutoFollow(false)
    setScrollToEventId(alert.eventId)
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn(
            'h-7 px-1.5 gap-1 text-xs tabular-nums',
            critical ? 'text-red-500 dark:text-red-400' : 'text-amber-600 dark:text-amber-400',
          )}
          title={`${alerts.length} alert${alerts.length === 1 ? '' : 's'}`}
        >
          {critical ? (
            <OctagonAlert className="h-3.5 w-3.5" />
          ) : (
            <AlertTriangle className="h-3.5 w-3.5" />
          )}
          {alerts.length}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 p-0">
        <div className="px-3 py-2 border-b border-border text-xs font-medium">
          {alerts.length} alert{alerts.length === 1 ? '' : 's'} in this session
        </div>
        <ul className="max-h-80 overflow-y-auto">
          {alerts.map((a) => (
            <li key={a.id}>
              <button
                className="w-full text-left px-3 py-2 flex gap-2 hover:bg-accent cursor-pointer border-b border-border/50 last:border-b-0"
                onClick={() => jumpTo(a)}
              >
                {a.severity === 'critical' ? (
                  <OctagonAlert
                    className="h-3.5 w-3.5 mt-0.5 shrink-0 text-red-500 dark:text-red-400"
                    aria-label="Critical"
                  />
                ) : (
                  <AlertTriangle
                    className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400"
                    aria-label="Warning"
                  />
                )}
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-2">
                    <span className="text-xs font-medium truncate flex-1">{a.title}</span>
                    <span className="text-[10px] text-muted-foreground tabular-nums shrink-0">
                      {timeOfDay(a.timestamp)}
                    </span>
                  </span>
                  {a.detail && (
                    <span className="block text-[11px] text-muted-foreground truncate">
                      {a.detail}
                    </span>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
