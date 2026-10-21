import { describe, it, expect } from 'vitest'
import {
  fillDays,
  failureRate,
  formatPercent,
  formatCompact,
  formatDurationShort,
} from './analytics-utils'

describe('fillDays', () => {
  it('fills gaps with zero rows ending today', () => {
    const now = new Date(2026, 9, 21, 15, 0)
    const out = fillDays(
      [{ day: '2026-10-20', sessions: 2, events: 9, toolCalls: 3, toolFailures: 1 }],
      3,
      now,
    )
    expect(out.map((d) => d.day)).toEqual(['2026-10-19', '2026-10-20', '2026-10-21'])
    expect(out[0].events).toBe(0)
    expect(out[1].events).toBe(9)
  })

  it('crosses month boundaries', () => {
    const out = fillDays([], 2, new Date(2026, 10, 1))
    expect(out.map((d) => d.day)).toEqual(['2026-10-31', '2026-11-01'])
  })
})

describe('formatters', () => {
  it('failureRate guards zero calls', () => {
    expect(failureRate(1, 0)).toBeNull()
    expect(failureRate(1, 4)).toBe(0.25)
  })

  it('formatPercent', () => {
    expect(formatPercent(null)).toBe('—')
    expect(formatPercent(0.0004)).toBe('<0.1%')
    expect(formatPercent(0.052)).toBe('5.2%')
    expect(formatPercent(0.25)).toBe('25%')
  })

  it('formatCompact', () => {
    expect(formatCompact(999)).toBe('999')
    expect(formatCompact(1500)).toBe('1.5k')
    expect(formatCompact(25_000)).toBe('25k')
    expect(formatCompact(2_500_000)).toBe('2.5M')
  })

  it('formatDurationShort', () => {
    expect(formatDurationShort(null)).toBe('—')
    expect(formatDurationShort(45_000)).toBe('45s')
    expect(formatDurationShort(600_000)).toBe('10m')
    expect(formatDurationShort(5_400_000)).toBe('1h 30m')
  })
})
