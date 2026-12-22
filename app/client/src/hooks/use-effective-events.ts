import { useMemo } from 'react'
import { useEvents } from '@/hooks/use-events'
import { useUIStore } from '@/stores/ui-store'
import type { QueryState } from '@/components/shared/query-boundary'
import type { ParsedEvent } from '@/types'

/**
 * Returns the replay prefix while replaying, the frozen event snapshot in
 * rewind mode, otherwise live events
 * from react-query. Both timeline and event-stream read events through this
 * hook so they stay in sync with the frozen state.
 *
 * Returns a QueryState shape compatible with <QueryBoundary> so consumers
 * can render loading/error/empty states without branching.
 */
export function useEffectiveEvents(sessionId: string | null): QueryState<ParsedEvent[]> {
  const live = useEvents(sessionId)
  const rewindMode = useUIStore((s) => s.rewindMode)
  const frozenEvents = useUIStore((s) => s.frozenEvents)
  const replayEvents = useUIStore((s) => s.replayEvents)
  const replayCount = useUIStore((s) => s.replayCount)

  // Replay reveals a growing prefix of its snapshot. Memoized on the count
  // so each step hands the EventStore a stable, append-only array.
  const replaySlice = useMemo(
    () => (replayEvents ? replayEvents.slice(0, replayCount) : null),
    [replayEvents, replayCount],
  )
  if (replaySlice) {
    return { data: replaySlice, isLoading: false, isError: false, error: null }
  }

  if (rewindMode && frozenEvents) {
    return {
      data: frozenEvents,
      isLoading: false,
      isError: false,
      error: null,
    }
  }

  return {
    data: live.data,
    isLoading: live.isLoading,
    isError: live.isError,
    error: (live.error as Error) || null,
  }
}
