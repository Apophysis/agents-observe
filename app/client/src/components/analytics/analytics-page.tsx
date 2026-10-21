import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, BarChart3, X } from 'lucide-react'
import { api, type AnalyticsData } from '@/lib/api-client'
import { useProjects } from '@/hooks/use-projects'
import { useUIStore } from '@/stores/ui-store'
import { agentClassDisplayName } from '@/components/shared/agent-class-icon'
import { ImproveButton } from '@/components/improve/improve-dialog'
import { cn } from '@/lib/utils'
import {
  failureRate,
  fillDays,
  formatCompact,
  formatDurationShort,
  formatPercent,
} from '@/lib/analytics-utils'

const RANGES = [
  { days: 1, label: '24h' },
  { days: 7, label: '7d' },
  { days: 30, label: '30d' },
  { days: 90, label: '90d' },
] as const

const RANGE_KEY = 'agents-observe-analytics-days'

function readRange(): number {
  try {
    const v = Number(localStorage.getItem(RANGE_KEY))
    return RANGES.some((r) => r.days === v) ? v : 7
  } catch {
    return 7
  }
}

/**
 * Cross-session analytics. Global at `#/:analytics`, scoped to a project at
 * `#/<proj>:analytics`.
 */
export function AnalyticsPage({ projectId }: { projectId: number | null }) {
  const [days, setDays] = useState(readRange)
  const { data: projects } = useProjects()
  const project = projectId != null ? projects?.find((p) => p.id === projectId) : undefined
  const setCurrentView = useUIStore((s) => s.setCurrentView)

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['analytics', days, projectId],
    queryFn: () => api.getAnalytics(days, projectId),
    staleTime: 30_000,
    refetchInterval: 60_000,
  })

  function pickRange(d: number) {
    setDays(d)
    try {
      localStorage.setItem(RANGE_KEY, String(d))
    } catch {
      // Private mode — the range just won't persist.
    }
  }

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <div className="px-4 py-3 border-b border-border flex flex-wrap items-center gap-3">
        <BarChart3 className="h-4 w-4 text-muted-foreground" />
        <div className="min-w-0">
          <h1 className="text-base font-semibold">Analytics</h1>
          <p className="text-xs text-muted-foreground mt-0.5 truncate">
            {project ? project.name : 'All projects'}
          </p>
        </div>
        <div className="flex-1" />
        <ImproveButton scope={{ days, projectId }} variant="label" />
        <div role="group" aria-label="Time range" className="flex rounded-md border border-border">
          {RANGES.map((r) => (
            <button
              key={r.days}
              className={cn(
                'px-2.5 py-1 text-xs cursor-pointer transition-colors first:rounded-l-md last:rounded-r-md',
                days === r.days
                  ? 'bg-accent text-foreground font-medium'
                  : 'text-muted-foreground hover:text-foreground',
              )}
              aria-pressed={days === r.days}
              onClick={() => pickRange(r.days)}
            >
              {r.label}
            </button>
          ))}
        </div>
        <button
          className="text-muted-foreground hover:text-foreground cursor-pointer"
          onClick={() => setCurrentView(null)}
          title="Close analytics"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
        {isError && (
          <p className="text-sm text-destructive-foreground">
            Failed to load analytics: {(error as Error)?.message}
          </p>
        )}
        {data && <AnalyticsBody data={data} days={days} global={projectId == null} />}
      </div>
    </div>
  )
}

function AnalyticsBody({
  data,
  days,
  global,
}: {
  data: AnalyticsData
  days: number
  global: boolean
}) {
  const t = data.totals
  const rate = failureRate(t.toolFailures, t.toolCalls)

  if (t.events === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No activity in this time range. Pick a longer range or start an agent session.
      </p>
    )
  }

  return (
    <div className="flex flex-col gap-6 max-w-6xl">
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <StatTile label="Sessions" value={formatCompact(t.sessions)} />
        <StatTile label="Prompts" value={formatCompact(t.prompts)} />
        <StatTile label="Tool calls" value={formatCompact(t.toolCalls)} />
        <StatTile
          label="Tool failure rate"
          value={formatPercent(rate)}
          sub={`${t.toolFailures} failed`}
          warn={rate != null && rate >= 0.1}
        />
        <StatTile
          label="Permission denials"
          value={formatCompact(t.permissionDenials)}
          warn={t.permissionDenials > 0}
        />
        <StatTile
          label="Median session"
          value={formatDurationShort(t.medianSessionMs)}
          sub={`avg ${formatDurationShort(t.avgSessionMs)}`}
        />
      </div>

      {days > 1 && (
        <Section title="Events per day">
          <DailyChart daily={data.daily} days={days} />
        </Section>
      )}

      <Section title="Events by hour of day">
        <BarChart
          bars={data.hourly.map((h) => ({
            key: String(h.hour),
            value: h.events,
            axisLabel: h.hour % 6 === 0 ? `${h.hour}:00` : '',
            tooltip: `${h.hour}:00–${h.hour}:59 · ${h.events.toLocaleString()} events`,
          }))}
        />
      </Section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section title="Tools">
          <ToolsTable tools={data.tools} />
        </Section>
        <div className="flex flex-col gap-6">
          {global && data.projects.length > 0 && (
            <Section title="Projects">
              <ProjectsTable projects={data.projects} />
            </Section>
          )}
          <Section title="Longest sessions">
            <LongestSessions sessions={data.longestSessions} />
          </Section>
          {data.agentClasses.length > 0 && (
            <Section title="Agent types">
              <ul className="text-sm flex flex-wrap gap-x-4 gap-y-1">
                {data.agentClasses.map((a) => (
                  <li key={a.agentClass}>
                    <span className="text-foreground">{agentClassDisplayName(a.agentClass)}</span>{' '}
                    <span className="text-muted-foreground">
                      {a.sessions} session{a.sessions === 1 ? '' : 's'}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </div>
      </div>
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">
        {title}
      </h2>
      {children}
    </section>
  )
}

function StatTile({
  label,
  value,
  sub,
  warn,
}: {
  label: string
  value: string
  sub?: string
  warn?: boolean
}) {
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="text-[11px] text-muted-foreground flex items-center gap-1">
        {warn && <AlertTriangle className="h-3 w-3 text-amber-500" aria-label="Needs attention" />}
        {label}
      </div>
      <div className="text-xl font-semibold tabular-nums mt-1">{value}</div>
      {sub && <div className="text-[11px] text-muted-foreground mt-0.5">{sub}</div>}
    </div>
  )
}

function DailyChart({ daily, days }: { daily: AnalyticsData['daily']; days: number }) {
  const filled = useMemo(() => fillDays(daily, days), [daily, days])
  const labelEvery = Math.max(1, Math.ceil(filled.length / 8))
  return (
    <BarChart
      bars={filled.map((d, i) => ({
        key: d.day,
        value: d.events,
        axisLabel: i % labelEvery === 0 || i === filled.length - 1 ? d.day.slice(5) : '',
        tooltip: `${d.day} · ${d.events.toLocaleString()} events · ${d.sessions} sessions · ${d.toolCalls} tool calls · ${d.toolFailures} failed`,
      }))}
    />
  )
}

interface Bar {
  key: string
  value: number
  axisLabel: string
  tooltip: string
}

/** Single-series bar chart with a hover readout. Plain divs — no chart lib. */
function BarChart({ bars }: { bars: Bar[] }) {
  const [hover, setHover] = useState<number | null>(null)
  const max = Math.max(1, ...bars.map((b) => b.value))
  const active = hover != null ? bars[hover] : null
  return (
    <div>
      <div className="h-5 text-xs text-muted-foreground tabular-nums truncate">
        {active ? active.tooltip : `Peak ${max.toLocaleString()}`}
      </div>
      <div className="flex items-end gap-[2px] h-32 border-b border-border" role="list">
        {bars.map((b, i) => (
          <div
            key={b.key}
            role="listitem"
            aria-label={b.tooltip}
            className="flex-1 h-full flex items-end cursor-default"
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover((h) => (h === i ? null : h))}
          >
            <div
              className={cn(
                'w-full rounded-t-[4px] transition-colors',
                hover === i ? 'bg-sky-600 dark:bg-sky-300' : 'bg-sky-500 dark:bg-sky-400',
              )}
              style={{ height: b.value > 0 ? `${Math.max(2, (b.value / max) * 100)}%` : 0 }}
            />
          </div>
        ))}
      </div>
      <div className="flex gap-[2px] mt-1">
        {bars.map((b) => (
          <div
            key={b.key}
            className="flex-1 text-[10px] text-muted-foreground whitespace-nowrap overflow-visible"
          >
            {b.axisLabel}
          </div>
        ))}
      </div>
    </div>
  )
}

function ToolsTable({ tools }: { tools: AnalyticsData['tools'] }) {
  if (tools.length === 0) return <p className="text-sm text-muted-foreground">No tool calls.</p>
  const max = Math.max(1, ...tools.map((t) => t.calls))
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-xs text-muted-foreground text-left">
          <th className="font-medium py-1">Tool</th>
          <th className="font-medium py-1 w-2/5">Calls</th>
          <th className="font-medium py-1 text-right">Failed</th>
        </tr>
      </thead>
      <tbody>
        {tools.map((t) => {
          const rate = failureRate(t.failures, t.calls)
          return (
            <tr key={t.tool} className="border-t border-border/60">
              <td className="py-1 pr-2 font-mono text-xs truncate max-w-[180px]" title={t.tool}>
                {t.tool}
              </td>
              <td className="py-1 pr-2">
                <div className="flex items-center gap-2">
                  <div className="flex-1 h-2">
                    <div
                      className="h-full rounded-r-[4px] bg-sky-500 dark:bg-sky-400"
                      style={{ width: `${(t.calls / max) * 100}%` }}
                    />
                  </div>
                  <span className="tabular-nums text-xs w-10 text-right">{t.calls}</span>
                </div>
              </td>
              <td
                className={cn(
                  'py-1 text-right tabular-nums text-xs',
                  t.failures > 0 ? 'text-destructive-foreground' : 'text-muted-foreground',
                )}
              >
                {t.failures > 0 ? `${t.failures} (${formatPercent(rate)})` : '0'}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function ProjectsTable({ projects }: { projects: AnalyticsData['projects'] }) {
  const setSelectedProject = useUIStore((s) => s.setSelectedProject)
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-xs text-muted-foreground text-left">
          <th className="font-medium py-1">Project</th>
          <th className="font-medium py-1 text-right">Sessions</th>
          <th className="font-medium py-1 text-right">Events</th>
          <th className="font-medium py-1 text-right">Failed</th>
        </tr>
      </thead>
      <tbody>
        {projects.map((p) => (
          <tr key={p.projectId ?? 'unassigned'} className="border-t border-border/60">
            <td className="py-1 pr-2 truncate max-w-[200px]">
              {p.projectId != null ? (
                <button
                  className="hover:underline cursor-pointer text-left"
                  onClick={() => setSelectedProject(p.projectId, p.slug)}
                >
                  {p.name}
                </button>
              ) : (
                <span className="text-muted-foreground">{p.name}</span>
              )}
            </td>
            <td className="py-1 text-right tabular-nums">{p.sessions}</td>
            <td className="py-1 text-right tabular-nums">{formatCompact(p.events)}</td>
            <td className="py-1 text-right tabular-nums">{p.toolFailures}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function LongestSessions({ sessions }: { sessions: AnalyticsData['longestSessions'] }) {
  const openSession = useUIStore((s) => s.openSession)
  if (sessions.length === 0) return <p className="text-sm text-muted-foreground">None.</p>
  return (
    <ul className="text-sm flex flex-col">
      {sessions.map((s) => (
        <li key={s.id} className="flex items-center gap-2 py-1 border-t border-border/60">
          <button
            className="truncate hover:underline cursor-pointer text-left flex-1 min-w-0"
            // Project id is resolved from the session by useRouteSync.
            onClick={() => openSession(null, null, s.id)}
            title={s.id}
          >
            {s.slug || s.id.slice(0, 8)}
          </button>
          <span className="text-xs text-muted-foreground truncate max-w-[120px]">
            {s.projectName ?? 'Unassigned'}
          </span>
          <span className="text-xs tabular-nums w-14 text-right">
            {formatDurationShort(s.durationMs)}
          </span>
        </li>
      ))}
    </ul>
  )
}
