import { useEffect, useMemo } from 'react'
import {
  Clapperboard,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  StepBack,
  StepForward,
  X,
} from 'lucide-react'
import { useUIStore } from '@/stores/ui-store'
import { useEffectiveEvents } from '@/hooks/use-effective-events'
import { useProcessedEvents } from '@/agents/event-processing-context'
import { getTimelineScrollTo, setScrollSyncPaused } from '@/lib/scroll-sync'
import { getRangeMs } from '@/config/time-ranges'
import { REPLAY_SPEEDS, replayStepDelay } from '@/lib/replay'
import { formatOffset } from '@/lib/session-export'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** Scope-bar button that starts a replay of the current session. */
export function ReplayButton({ sessionId }: { sessionId: string }) {
  const replaying = useUIStore((s) => s.replayEvents !== null)
  const startReplay = useUIStore((s) => s.startReplay)
  const stopReplay = useUIStore((s) => s.stopReplay)
  const { data: rawEvents } = useEffectiveEvents(sessionId)
  const { events } = useProcessedEvents()

  function start() {
    if (!rawEvents || rawEvents.length === 0) return
    const visibleIds = new Set(events.filter((e) => e.displayEventStream).map((e) => e.id))
    startReplay(rawEvents, visibleIds)
  }

  return (
    <Button
      variant={replaying ? 'default' : 'ghost'}
      size="icon"
      className={cn('h-7 w-7', !replaying && 'text-muted-foreground hover:text-foreground')}
      onClick={replaying ? stopReplay : start}
      disabled={!replaying && (!rawEvents || rawEvents.length === 0)}
      title={replaying ? 'Exit replay' : 'Replay session'}
    >
      <Clapperboard className="h-3.5 w-3.5" />
    </Button>
  )
}

function clockTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

/**
 * Transport controls shown while a replay is active: restart, step,
 * play/pause, jump to end, a scrubber, and playback speed. Playback waits
 * the real gap between events, divided by the speed and capped so long
 * idle stretches don't stall the replay.
 */
export function ReplayBar() {
  const replayEvents = useUIStore((s) => s.replayEvents)
  const stops = useUIStore((s) => s.replayStops)
  const pos = useUIStore((s) => s.replayPos)
  const playing = useUIStore((s) => s.replayPlaying)
  const speed = useUIStore((s) => s.replaySpeed)
  const timeRange = useUIStore((s) => s.timeRange)
  const setPos = useUIStore((s) => s.setReplayPos)
  const setPlaying = useUIStore((s) => s.setReplayPlaying)
  const setSpeed = useUIStore((s) => s.setReplaySpeed)
  const stopReplay = useUIStore((s) => s.stopReplay)

  const total = stops.length
  /** Timestamp of the raw event that ends position `p` (p >= 1). */
  const tsAt = useMemo(
    () => (p: number) => replayEvents?.[stops[Math.min(p, total) - 1] - 1]?.timestamp ?? null,
    [replayEvents, stops, total],
  )
  const startTs = replayEvents?.[0]?.timestamp ?? 0
  const currentTs = pos > 0 ? tsAt(pos) : null

  // Playback loop: schedule the next step after the scaled real-time gap.
  useEffect(() => {
    if (!playing || pos >= total) return
    const gap = pos === 0 ? 0 : (tsAt(pos + 1) ?? 0) - (tsAt(pos) ?? 0)
    const id = setTimeout(() => setPos(pos + 1), replayStepDelay(gap, speed))
    return () => clearTimeout(id)
  }, [playing, pos, total, speed, tsAt, setPos])

  // Replay owns scrolling while active — see setScrollSyncPaused.
  const active = replayEvents !== null
  useEffect(() => {
    if (!active) return
    setScrollSyncPaused(true)
    return () => setScrollSyncPaused(false)
  }, [active])

  // Keep the newest revealed dot in view on the (rewind-layout) timeline.
  useEffect(() => {
    if (currentTs == null) return
    getTimelineScrollTo()?.(currentTs - getRangeMs(timeRange) * 0.75)
  }, [currentTs, timeRange])

  if (!replayEvents) return null

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 border-b border-border bg-amber-500/5">
      <span className="text-[9px] px-1.5 py-px rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0">
        REPLAY
      </span>
      <div className="flex items-center gap-0.5 shrink-0">
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          onClick={() => setPos(0)}
          title="Back to start"
        >
          <SkipBack className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          onClick={() => {
            setPlaying(false)
            setPos(pos - 1)
          }}
          disabled={pos === 0}
          title="Previous event"
        >
          <StepBack className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="default"
          size="icon"
          className="h-7 w-7"
          onClick={() => setPlaying(!playing)}
          title={playing ? 'Pause' : pos >= total ? 'Replay from start' : 'Play'}
        >
          {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          onClick={() => {
            setPlaying(false)
            setPos(pos + 1)
          }}
          disabled={pos >= total}
          title="Next event"
        >
          <StepForward className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          onClick={() => setPos(total)}
          title="Jump to end"
        >
          <SkipForward className="h-3.5 w-3.5" />
        </Button>
      </div>

      <input
        type="range"
        min={0}
        max={total}
        value={pos}
        onChange={(e) => {
          setPlaying(false)
          setPos(Number(e.target.value))
        }}
        className="flex-1 min-w-[120px] accent-amber-500 cursor-pointer"
        aria-label="Replay position"
      />

      <span className="text-xs tabular-nums text-muted-foreground shrink-0">
        {pos} / {total}
        {currentTs != null && (
          <>
            {' · '}
            {formatOffset(currentTs - startTs)}
            <span className="opacity-60"> ({clockTime(currentTs)})</span>
          </>
        )}
      </span>

      <div
        role="group"
        aria-label="Playback speed"
        className="flex rounded-md border border-border shrink-0"
      >
        {REPLAY_SPEEDS.map((s) => (
          <button
            key={s}
            className={cn(
              'px-1.5 py-0.5 text-[10px] tabular-nums cursor-pointer first:rounded-l-md last:rounded-r-md',
              speed === s
                ? 'bg-accent text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground',
            )}
            aria-pressed={speed === s}
            onClick={() => setSpeed(s)}
          >
            {s}×
          </button>
        ))}
      </div>

      <Button
        variant="ghost"
        size="icon"
        className="h-7 w-7 shrink-0"
        onClick={stopReplay}
        title="Exit replay"
      >
        <X className="h-3.5 w-3.5" />
      </Button>
    </div>
  )
}
