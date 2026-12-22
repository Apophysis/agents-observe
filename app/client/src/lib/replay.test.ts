import { describe, it, expect } from 'vitest'
import { computeReplayStops, replayCountAt, replayStepDelay } from './replay'

const raw = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]

describe('computeReplayStops', () => {
  it('stops after each visible event, folding hidden ones forward', () => {
    // 3 and 5 are hidden (e.g. Post rows merged into their Pre).
    const stops = computeReplayStops(raw, new Set([1, 2, 4]))
    expect(stops).toEqual([1, 2, 4])
  })
})

describe('replayCountAt', () => {
  const stops = [1, 2, 4]
  it('maps positions to raw slice ends', () => {
    expect(replayCountAt(stops, 0, 5)).toBe(0)
    expect(replayCountAt(stops, 1, 5)).toBe(1)
    expect(replayCountAt(stops, 2, 5)).toBe(2)
  })

  it('includes trailing hidden events at the final position', () => {
    expect(replayCountAt(stops, 3, 5)).toBe(5)
    expect(replayCountAt(stops, 99, 5)).toBe(5)
  })
})

describe('replayStepDelay', () => {
  it('scales real gaps by speed within bounds', () => {
    expect(replayStepDelay(1000, 1)).toBe(1000)
    expect(replayStepDelay(1000, 5)).toBe(200)
    expect(replayStepDelay(10, 1)).toBe(40) // floor keeps bursts visible
    expect(replayStepDelay(10 * 60_000, 1)).toBe(1500) // idle gaps compressed
    expect(replayStepDelay(-50, 1)).toBe(40) // out-of-order timestamps
  })
})
