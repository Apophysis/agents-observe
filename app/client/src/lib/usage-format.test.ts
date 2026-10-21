import { describe, it, expect } from 'vitest'
import { formatTokens, formatCostCents, usageShortLabel, usageDetail } from './usage-format'

describe('usage-format', () => {
  it('formats token counts', () => {
    expect(formatTokens(950)).toBe('950')
    expect(formatTokens(1234)).toBe('1.2k')
    expect(formatTokens(56_000)).toBe('56k')
    expect(formatTokens(1_250_000)).toBe('1.3M')
    expect(formatTokens(25_000_000)).toBe('25M')
  })

  it('formats cents', () => {
    expect(formatCostCents(null)).toBeNull()
    expect(formatCostCents(0.4)).toBe('<$0.01')
    expect(formatCostCents(340)).toBe('$3.40')
    expect(formatCostCents(1_234_567)).toBe('$12,346')
  })

  it('prefers cost, falls back to tokens', () => {
    expect(usageShortLabel({ inputTokens: 1000, outputTokens: 500, costCents: 12 })).toBe('$0.12')
    expect(usageShortLabel({ inputTokens: 1000, outputTokens: 500, costCents: null })).toBe(
      '1.5k tok',
    )
    expect(usageDetail({ inputTokens: 1_200_000, outputTokens: 34_000, costCents: 340 })).toBe(
      '1.2M in · 34k out · $3.40',
    )
  })
})
