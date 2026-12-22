import type { UsageTotals } from '@/types'

export function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}M`
}

export function formatCostCents(cents: number | null): string | null {
  if (cents == null) return null
  const dollars = cents / 100
  if (dollars > 0 && dollars < 0.01) return '<$0.01'
  return `$${dollars < 100 ? dollars.toFixed(2) : Math.round(dollars).toLocaleString()}`
}

/** Short label for tight spaces: the cost when priced, else total tokens. */
export function usageShortLabel(u: UsageTotals): string {
  return formatCostCents(u.costCents) ?? `${formatTokens(u.inputTokens + u.outputTokens)} tok`
}

/** One-line detail: `1.2M in · 34k out · $3.40`. */
export function usageDetail(u: UsageTotals): string {
  const parts = [`${formatTokens(u.inputTokens)} in`, `${formatTokens(u.outputTokens)} out`]
  const cost = formatCostCents(u.costCents)
  if (cost) parts.push(cost)
  return parts.join(' · ')
}
