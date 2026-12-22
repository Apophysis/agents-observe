// Session replay helpers. Replay reveals a snapshot of a session's raw
// events one *visible* row at a time: position k shows every raw event up
// to and including the k-th row the event stream would display. Hidden
// rows (e.g. a PostToolUse folded into its PreToolUse) ride along with the
// next visible step instead of producing a step where nothing changes.

/** Raw-event counts (slice ends) for each replay position 1..n. */
export function computeReplayStops(
  rawEvents: readonly { id: number }[],
  visibleIds: ReadonlySet<number>,
): number[] {
  const stops: number[] = []
  rawEvents.forEach((e, i) => {
    if (visibleIds.has(e.id)) stops.push(i + 1)
  })
  return stops
}

/** Number of raw events to show at `pos` (0 = nothing, stops.length = all). */
export function replayCountAt(stops: readonly number[], pos: number, total: number): number {
  if (pos <= 0) return 0
  // The last position includes any trailing hidden events (e.g. a final
  // PostToolUse) so the end of a replay matches the live view exactly.
  if (pos >= stops.length) return total
  return stops[pos - 1]
}

export const REPLAY_SPEEDS = [1, 5, 20, 100] as const
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number]

const MIN_STEP_MS = 40
/** Long idle gaps (waiting on the user, a slow build) are compressed to this. */
const MAX_STEP_MS = 1500

/** Wall-clock delay before revealing the next step at the given speed. */
export function replayStepDelay(gapMs: number, speed: number): number {
  const scaled = Math.max(0, gapMs) / Math.max(1, speed)
  return Math.round(Math.min(MAX_STEP_MS, Math.max(MIN_STEP_MS, scaled)))
}
