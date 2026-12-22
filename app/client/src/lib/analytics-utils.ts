import type { AnalyticsData } from './api-client'

type DailyRow = AnalyticsData['daily'][number]

/** Local-time `YYYY-MM-DD` for a date, matching the server's tz-shifted buckets. */
export function localDayKey(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * Expand the server's sparse daily rows into one row per calendar day,
 * ending today, so quiet days show as empty bars instead of disappearing.
 */
export function fillDays(daily: DailyRow[], days: number, now = new Date()): DailyRow[] {
  const byDay = new Map(daily.map((d) => [d.day, d]))
  const out: DailyRow[] = []
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
    const key = localDayKey(d)
    out.push(byDay.get(key) ?? { day: key, sessions: 0, events: 0, toolCalls: 0, toolFailures: 0 })
  }
  return out
}

/** Failure rate as a 0–1 fraction, or null when there were no calls. */
export function failureRate(failures: number, calls: number): number | null {
  if (calls <= 0) return null
  return Math.min(1, failures / calls)
}

export function formatPercent(r: number | null): string {
  if (r == null) return '—'
  if (r > 0 && r < 0.001) return '<0.1%'
  return `${(r * 100).toFixed(r < 0.1 ? 1 : 0)}%`
}

export function formatCompact(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

export function formatDurationShort(ms: number | null): string {
  if (ms == null) return '—'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}
