// Session export — builds downloadable JSON / Markdown / HTML documents
// from a session's events. Pure functions (no DOM) so they're unit-testable;
// `downloadText` is the only browser-dependent helper.
//
// JSON carries the raw wire events (lossless, re-importable). Markdown and
// HTML are human-readable reports built from the enriched events so they
// reuse each agent class's own summaries and labels.

import type { Agent, ParsedEvent, Session } from '@/types'
import type { EnrichedEvent } from '@/agents/types'

export type ExportFormat = 'json' | 'md' | 'html'

export interface SessionExportInput {
  session: Pick<Session, 'id' | 'slug' | 'startedAt' | 'stoppedAt'> & {
    projectName?: string | null
    projectSlug?: string | null
    transcriptPath?: string | null
  }
  agents: Agent[]
  rawEvents: ParsedEvent[]
  /** Enriched events. Only rows with `displayEventStream` are rendered in
   *  the Markdown / HTML reports (dedup-merged Post rows are skipped). */
  events: EnrichedEvent[]
  /** Injected for deterministic tests. */
  exportedAt?: number
}

export const EXPORT_MIME: Record<ExportFormat, string> = {
  json: 'application/json',
  md: 'text/markdown',
  html: 'text/html',
}

/** Filesystem-safe file name for a session export. */
export function exportFileName(input: SessionExportInput, format: ExportFormat): string {
  const base = (input.session.slug || input.session.id.slice(0, 8))
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `session-${base || 'export'}.${format}`
}

export function buildSessionExport(input: SessionExportInput, format: ExportFormat): string {
  switch (format) {
    case 'json':
      return buildJson(input)
    case 'md':
      return buildMarkdown(input)
    case 'html':
      return buildHtml(input)
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function isoTime(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—'
  return new Date(ts).toISOString()
}

/** `+mm:ss` (or `+h:mm:ss`) offset from session start. */
export function formatOffset(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `+${h}:${pad(m)}:${pad(s)}` : `+${pad(m)}:${pad(s)}`
}

export function formatDuration(ms: number | null): string {
  if (ms == null || ms < 0) return '—'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

function agentDisplayName(agent: Agent | undefined, agentId: string): string {
  if (!agent) return agentId.slice(0, 8)
  return agent.name || agent.agentType || (agent.parentAgentId ? agentId.slice(0, 8) : 'main')
}

interface ReportRow {
  offset: string
  time: string
  agent: string
  label: string
  tool: string
  status: string
  summary: string
}

interface ReportModel {
  title: string
  meta: [string, string][]
  agents: { name: string; type: string; events: number }[]
  toolCounts: [string, number][]
  rows: ReportRow[]
}

function buildModel(input: SessionExportInput): ReportModel {
  const { session, agents, events, rawEvents } = input
  const agentById = new Map(agents.map((a) => [a.id, a]))
  const visible = events.filter((e) => e.displayEventStream)
  const start = rawEvents[0]?.timestamp ?? session.startedAt
  const end = rawEvents[rawEvents.length - 1]?.timestamp ?? session.stoppedAt ?? null

  const toolCounts = new Map<string, number>()
  for (const e of visible) {
    if (e.toolName) toolCounts.set(e.toolName, (toolCounts.get(e.toolName) ?? 0) + 1)
  }

  const meta: [string, string][] = [
    ['Session ID', session.id],
    ['Project', session.projectName || session.projectSlug || 'Unassigned'],
    ['Started', isoTime(session.startedAt)],
    ['Ended', session.stoppedAt ? isoTime(session.stoppedAt) : 'still active'],
    ['Duration', formatDuration(end != null ? end - start : null)],
    ['Events', String(rawEvents.length)],
    ['Agents', String(agents.length)],
  ]
  if (session.transcriptPath) meta.push(['Transcript', session.transcriptPath])
  meta.push(['Exported', isoTime(input.exportedAt ?? Date.now())])

  return {
    title: session.slug || session.id,
    meta,
    agents: agents.map((a) => ({
      name: agentDisplayName(a, a.id),
      type: a.agentType || a.agentClass || '—',
      events: a.eventCount,
    })),
    toolCounts: [...toolCounts.entries()].sort((a, b) => b[1] - a[1]),
    rows: visible.map((e) => ({
      offset: formatOffset(e.timestamp - start),
      time: isoTime(e.timestamp),
      agent: agentDisplayName(agentById.get(e.agentId), e.agentId),
      label: e.label || e.hookName,
      tool: e.toolName ?? '',
      status: e.status,
      summary: e.summary ?? '',
    })),
  }
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

function buildJson(input: SessionExportInput): string {
  const doc = {
    format: 'agents-observe.session-export',
    version: 1,
    exportedAt: input.exportedAt ?? Date.now(),
    session: input.session,
    agents: input.agents.map((a) => ({
      id: a.id,
      name: a.name,
      description: a.description,
      agentType: a.agentType ?? null,
      agentClass: a.agentClass ?? null,
      parentAgentId: a.parentAgentId,
    })),
    events: input.rawEvents,
  }
  return JSON.stringify(doc, null, 2)
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** Escape a value for a single Markdown table cell. */
function mdCell(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

function buildMarkdown(input: SessionExportInput): string {
  const m = buildModel(input)
  const out: string[] = []
  out.push(`# Session: ${mdCell(m.title)}`, '')
  for (const [k, v] of m.meta) out.push(`- **${k}:** ${mdCell(v)}`)
  out.push('')

  out.push('## Agents', '', '| Agent | Type | Events |', '| --- | --- | ---: |')
  for (const a of m.agents) out.push(`| ${mdCell(a.name)} | ${mdCell(a.type)} | ${a.events} |`)
  out.push('')

  if (m.toolCounts.length > 0) {
    out.push('## Tools', '', '| Tool | Calls |', '| --- | ---: |')
    for (const [tool, n] of m.toolCounts) out.push(`| ${mdCell(tool)} | ${n} |`)
    out.push('')
  }

  out.push(
    '## Events',
    '',
    '| Offset | Agent | Event | Tool | Status | Summary |',
    '| --- | --- | --- | --- | --- | --- |',
  )
  for (const r of m.rows) {
    out.push(
      `| ${r.offset} | ${mdCell(r.agent)} | ${mdCell(r.label)} | ${mdCell(r.tool)} | ${r.status} | ${mdCell(truncate(r.summary, 200))} |`,
    )
  }
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------------------
// HTML — self-contained, no external assets, light/dark aware.
// ---------------------------------------------------------------------------

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const HTML_STYLE = `
:root{--bg:#fff;--fg:#1f2328;--muted:#656d76;--border:#d0d7de;--row:#f6f8fa;--fail:#cf222e;--run:#9a6700}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#8d96a0;--border:#30363d;--row:#161b22;--fail:#ff7b72;--run:#d29922}}
*{box-sizing:border-box}
body{margin:0;padding:24px 16px;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:1100px;margin:0 auto}
h1{font-size:20px;margin:0 0 12px;word-break:break-all}
h2{font-size:15px;margin:28px 0 8px}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px;margin:0}
dt{color:var(--muted)}dd{margin:0;word-break:break-all}
.wrap{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{border-bottom:1px solid var(--border);padding:4px 8px;text-align:left;vertical-align:top}
th{color:var(--muted);font-weight:600}
tbody tr:nth-child(even){background:var(--row)}
td.num,th.num{text-align:right}
td.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap}
td.failed{color:var(--fail)}td.running,td.pending{color:var(--run)}
td.summary{word-break:break-word}
`

function buildHtml(input: SessionExportInput): string {
  const m = buildModel(input)
  const e = escapeHtml
  const parts: string[] = []
  parts.push(
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>Session ${e(truncate(m.title, 60))}</title>`,
    `<style>${HTML_STYLE}</style></head><body><main>`,
    `<h1>Session: ${e(m.title)}</h1><dl>`,
  )
  for (const [k, v] of m.meta) parts.push(`<dt>${e(k)}</dt><dd>${e(v)}</dd>`)
  parts.push('</dl>')

  parts.push(
    '<h2>Agents</h2><div class="wrap"><table><thead><tr><th>Agent</th><th>Type</th><th class="num">Events</th></tr></thead><tbody>',
  )
  for (const a of m.agents) {
    parts.push(
      `<tr><td>${e(a.name)}</td><td>${e(a.type)}</td><td class="num">${a.events}</td></tr>`,
    )
  }
  parts.push('</tbody></table></div>')

  if (m.toolCounts.length > 0) {
    parts.push(
      '<h2>Tools</h2><div class="wrap"><table><thead><tr><th>Tool</th><th class="num">Calls</th></tr></thead><tbody>',
    )
    for (const [tool, n] of m.toolCounts) {
      parts.push(`<tr><td>${e(tool)}</td><td class="num">${n}</td></tr>`)
    }
    parts.push('</tbody></table></div>')
  }

  parts.push(
    `<h2>Events (${m.rows.length})</h2><div class="wrap"><table><thead><tr>`,
    '<th>Offset</th><th>Agent</th><th>Event</th><th>Tool</th><th>Status</th><th>Summary</th>',
    '</tr></thead><tbody>',
  )
  for (const r of m.rows) {
    parts.push(
      `<tr><td class="mono" title="${e(r.time)}">${e(r.offset)}</td><td>${e(r.agent)}</td>`,
      `<td>${e(r.label)}</td><td>${e(r.tool)}</td><td class="${e(r.status)}">${e(r.status)}</td>`,
      `<td class="summary">${e(truncate(r.summary, 400))}</td></tr>`,
    )
  }
  parts.push('</tbody></table></div></main></body></html>')
  return parts.join('\n')
}

// ---------------------------------------------------------------------------
// Browser download
// ---------------------------------------------------------------------------

export function downloadText(content: string, fileName: string, mime: string) {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Revoke on the next tick so Safari has a chance to start the download.
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
