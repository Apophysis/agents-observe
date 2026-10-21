// app/server/src/storage/retro.ts
//
// "Retro" — mines stored sessions for recurring problems and turns them
// into concrete improvement suggestions (CLAUDE.md guidance, permission
// allow rules, environment fixes), plus a ready-to-use Markdown prompt an
// agent can act on. Backs the dashboard's Improve dialog and
// `/observe improve`, closing the observe → fix → measure loop: window
// metrics are compared with the previous window of the same length.
//
// Like analytics, this is read-only reporting that looks at well-known
// hook names and payload fields (Claude Code / Codex / Gemini CLI).

import type Database from 'better-sqlite3'
import { TOOL_CALL_HOOKS, TOOL_RESULT_HOOKS, PERMISSION_DENIED_HOOKS } from './analytics'

export interface RetroQuery {
  /** Analyze one session. When set, `since` / `projectId` are ignored. */
  sessionId?: string
  /** Window start (epoch ms) for multi-session retros. */
  since?: number
  /** Window end (epoch ms). Defaults to now. */
  until?: number
  /** Restrict to a project; `null` = unassigned only. */
  projectId?: number | null
}

export type RetroFindingKind =
  | 'tool-failure'
  | 'loop'
  | 'permission-prompt'
  | 'permission-denied'
  | 'slow-tool'

export interface RetroExample {
  sessionId: string
  eventId: number
  input: string
  error?: string
}

export interface RetroFinding {
  id: string
  kind: RetroFindingKind
  severity: 'high' | 'medium' | 'low'
  title: string
  tool: string
  /** Occurrences across the scope. */
  count: number
  /** Distinct sessions it happened in. */
  sessions: number
  suggestion: string
  examples: RetroExample[]
}

export interface RetroMetrics {
  sessions: number
  toolCalls: number
  toolFailures: number
  failureRate: number | null
  loops: number
  permissionPrompts: number
  permissionDenials: number
  slowTools: number
  costCents: number | null
}

export interface RetroResult {
  scope: { sessionId?: string; since?: number; until: number; projectId?: number | null }
  metrics: RetroMetrics
  /** Same metrics for the preceding window (multi-session retros only). */
  previous: RetroMetrics | null
  findings: RetroFinding[]
  /** Markdown brief for an agent: evidence + what to change. */
  prompt: string
}

const PERMISSION_REQUEST_HOOKS = ['PermissionRequest'] as const
/** Identical calls that FAILED within the window before it counts as a retry loop. */
const LOOP_MIN_FAILURES = 3
const LOOP_WINDOW_MS = 10 * 60_000
const SLOW_TOOL_MS = 5 * 60_000
const MAX_EXAMPLES = 3
const MAX_FINDINGS = 25
/** Upper bound on rows scanned so a huge window can't exhaust memory. */
const MAX_ROWS = 200_000

type Payload = Record<string, unknown>

interface Row {
  id: number
  session_id: string
  hook_name: string
  timestamp: number
  payload: string
}

// ---------------------------------------------------------------------------
// Payload helpers
// ---------------------------------------------------------------------------

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? ''
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`
}

function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

/** Most telling argument of a tool call, e.g. the shell command or file path. */
export function summarizeInput(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const i = input as Payload
  for (const key of [
    'command',
    'file_path',
    'absolute_path',
    'path',
    'pattern',
    'url',
    'query',
    'prompt',
  ]) {
    if (typeof i[key] === 'string' && (i[key] as string).trim()) {
      return oneLine(i[key] as string, 160)
    }
  }
  for (const v of Object.values(i)) {
    if (typeof v === 'string' && v.trim()) return oneLine(v, 160)
  }
  return ''
}

/** Error text from a tool result, or null when the call succeeded. */
export function extractError(hookName: string, p: Payload): string | null {
  const pick = (v: unknown): string | null => {
    if (typeof v === 'string' && v.trim()) return v
    if (v && typeof v === 'object' && typeof (v as Payload).message === 'string') {
      return (v as Payload).message as string
    }
    return null
  }
  const top = pick(p.error)
  if (top) return top
  const resp = p.tool_response
  if (resp && typeof resp === 'object') {
    const r = resp as Payload
    const err = pick(r.error)
    if (err) return err
    if (r.is_error === true) {
      if (typeof r.content === 'string') return r.content
      if (Array.isArray(r.content)) {
        const text = r.content
          .map((c) => (c && typeof c === 'object' ? (c as Payload).text : null))
          .filter((t): t is string => typeof t === 'string')
          .join(' ')
        if (text) return text
      }
      return 'Tool reported an error'
    }
  }
  return hookName === 'PostToolUseFailure' ? 'Tool call failed' : null
}

/**
 * Normalize an error so variants of the same failure group together:
 * first meaningful line, numbers / hex / quoted values blanked.
 */
export function errorSignature(error: string): string {
  const line =
    error
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ''
  return oneLine(
    line
      .replace(/0x[0-9a-f]+/gi, '#')
      .replace(/\b\d+(\.\d+)?\b/g, 'N')
      .replace(/(['"`]).{1,80}?\1/g, '"…"'),
    120,
  )
}

/**
 * A permission allow-rule pattern for a recurring request. Bash commands
 * keep their first word(s) so `npm test -- foo` becomes `Bash(npm test:*)`.
 */
export function suggestAllowRule(tool: string, input: unknown): string {
  if (tool === 'Bash' && input && typeof input === 'object') {
    const cmd = (input as Payload).command
    if (typeof cmd === 'string' && cmd.trim()) {
      const words = cmd.trim().split(/\s+/)
      const prefix = [
        'npm',
        'npx',
        'pnpm',
        'yarn',
        'bun',
        'git',
        'just',
        'make',
        'cargo',
        'go',
      ].includes(words[0])
        ? words.slice(0, 2).join(' ')
        : words[0]
      return `Bash(${prefix}:*)`
    }
  }
  return tool
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

interface Bucket {
  kind: RetroFindingKind
  tool: string
  key: string
  title: string
  suggestion: string
  count: number
  sessions: Set<string>
  examples: RetroExample[]
}

function addTo(
  buckets: Map<string, Bucket>,
  b: Omit<Bucket, 'count' | 'sessions' | 'examples'>,
  example: RetroExample,
  times = 1,
) {
  const id = `${b.kind}:${b.key}`
  let bucket = buckets.get(id)
  if (!bucket) {
    bucket = { ...b, count: 0, sessions: new Set(), examples: [] }
    buckets.set(id, bucket)
  }
  bucket.count += times
  bucket.sessions.add(example.sessionId)
  if (
    bucket.examples.length < MAX_EXAMPLES &&
    !bucket.examples.some((e) => e.input === example.input && e.error === example.error)
  ) {
    bucket.examples.push(example)
  }
}

function severityOf(
  kind: RetroFindingKind,
  count: number,
  sessions: number,
): RetroFinding['severity'] {
  const spread = sessions >= 3
  if (kind === 'tool-failure' || kind === 'loop') {
    return count >= 5 || spread ? 'high' : count >= 3 ? 'medium' : 'low'
  }
  if (kind === 'permission-prompt') return count >= 10 ? 'high' : count >= 3 ? 'medium' : 'low'
  return count >= 3 ? 'medium' : 'low'
}

const SEVERITY_RANK = { high: 0, medium: 1, low: 2 } as const

function scopeClause(q: RetroQuery): { sql: string; params: unknown[] } {
  if (q.sessionId) return { sql: 'e.session_id = ?', params: [q.sessionId] }
  const parts = ['e.timestamp >= ?', 'e.timestamp < ?']
  const params: unknown[] = [q.since ?? 0, q.until ?? Date.now()]
  if (q.projectId === null) parts.push('s.project_id IS NULL')
  else if (q.projectId !== undefined) {
    parts.push('s.project_id = ?')
    params.push(q.projectId)
  }
  return { sql: parts.join(' AND '), params }
}

function analyze(
  db: Database.Database,
  q: RetroQuery,
): { metrics: RetroMetrics; findings: RetroFinding[] } {
  const scope = scopeClause(q)
  const hooks = [
    ...TOOL_CALL_HOOKS,
    ...TOOL_RESULT_HOOKS,
    ...PERMISSION_REQUEST_HOOKS,
    ...PERMISSION_DENIED_HOOKS,
  ]

  const sessionIds = (
    db
      .prepare(
        `SELECT DISTINCT e.session_id AS id FROM events e JOIN sessions s ON s.id = e.session_id
         WHERE ${scope.sql}`,
      )
      .all(...scope.params) as { id: string }[]
  ).map((r) => r.id)

  const rows = db
    .prepare(
      `SELECT e.id, e.session_id, e.hook_name, e.timestamp, e.payload
       FROM events e JOIN sessions s ON s.id = e.session_id
       WHERE ${scope.sql} AND e.hook_name IN (${hooks.map(() => '?').join(', ')})
       ORDER BY e.session_id, e.timestamp, e.id
       LIMIT ${MAX_ROWS}`,
    )
    .all(...scope.params, ...hooks) as Row[]

  const buckets = new Map<string, Bucket>()
  const metrics: RetroMetrics = {
    sessions: sessionIds.length,
    toolCalls: 0,
    toolFailures: 0,
    failureRate: null,
    loops: 0,
    permissionPrompts: 0,
    permissionDenials: 0,
    slowTools: 0,
    costCents: null,
  }

  // Open tool calls awaiting their result: by tool_use_id when the agent
  // sends one (Claude, Codex), else FIFO by session + tool + input (Gemini).
  const openById = new Map<string, { ts: number; row: Row; input: unknown }>()
  const openByKey = new Map<string, { ts: number; row: Row; input: unknown }[]>()
  // Failed identical-call windows for loop detection, per session + tool + input.
  const callWindows = new Map<string, number[]>()
  const loopPeak = new Map<string, { peak: number; row: Row; tool: string; input: unknown }>()

  for (const row of rows) {
    let p: Payload
    try {
      p = JSON.parse(row.payload) as Payload
    } catch {
      continue
    }
    const tool = typeof p.tool_name === 'string' ? p.tool_name : null
    const input = p.tool_input
    const inputText = summarizeInput(input)
    const example: RetroExample = { sessionId: row.session_id, eventId: row.id, input: inputText }

    if ((PERMISSION_REQUEST_HOOKS as readonly string[]).includes(row.hook_name)) {
      metrics.permissionPrompts++
      if (!tool) continue
      const rule = suggestAllowRule(tool, input)
      addTo(
        buckets,
        {
          kind: 'permission-prompt',
          tool,
          key: rule,
          title: `Permission prompts for ${rule}`,
          suggestion: `If this is safe for this project, add "${rule}" to permissions.allow in .claude/settings.json so the agent stops waiting on approval.`,
        },
        example,
      )
      continue
    }

    if ((PERMISSION_DENIED_HOOKS as readonly string[]).includes(row.hook_name)) {
      metrics.permissionDenials++
      const t = tool ?? 'tool'
      addTo(
        buckets,
        {
          kind: 'permission-denied',
          tool: t,
          key: `${t}|${suggestAllowRule(t, input)}`,
          title: `Denied: ${suggestAllowRule(t, input)}`,
          suggestion:
            'The agent keeps attempting something that is blocked. Add a CLAUDE.md rule telling it not to (and what to do instead), or allow it if the denial is unintended.',
        },
        example,
      )
      continue
    }

    if (!tool) continue
    const pairKey = `${row.session_id}|${tool}|${stableStringify(input ?? null)}`
    const useId = typeof p.tool_use_id === 'string' ? p.tool_use_id : null

    if ((TOOL_CALL_HOOKS as readonly string[]).includes(row.hook_name)) {
      metrics.toolCalls++
      const open = { ts: row.timestamp, row, input }
      if (useId) openById.set(useId, open)
      else openByKey.set(pairKey, [...(openByKey.get(pairKey) ?? []), open])

      continue
    }

    // Result hook: pair with its start for timing, record failures.
    let open: { ts: number; row: Row; input: unknown } | undefined
    if (useId) {
      open = openById.get(useId)
      openById.delete(useId)
    } else {
      const queue = openByKey.get(pairKey)
      open = queue?.shift()
    }
    if (open && row.timestamp - open.ts >= SLOW_TOOL_MS) {
      metrics.slowTools++
      const mins = Math.round((row.timestamp - open.ts) / 60_000)
      addTo(
        buckets,
        {
          kind: 'slow-tool',
          tool,
          key: `${tool}|${inputText}`,
          title: `Slow ${tool}: ${inputText || tool}`,
          suggestion: `Took ${mins}m or more. Document a faster variant in CLAUDE.md (e.g. scoped tests, cached builds) or run it in the background.`,
        },
        { ...example, eventId: open.row.id },
      )
    }

    const error = extractError(row.hook_name, p)
    if (!error) continue
    metrics.toolFailures++

    // Retry loop: the same call failing again and again in a short window.
    // Successful repeats (re-running tests while iterating) don't count.
    const window = (callWindows.get(pairKey) ?? []).filter(
      (ts) => row.timestamp - ts <= LOOP_WINDOW_MS,
    )
    window.push(row.timestamp)
    callWindows.set(pairKey, window)
    if (window.length >= LOOP_MIN_FAILURES) {
      const prev = loopPeak.get(pairKey)
      if (!prev || window.length > prev.peak) {
        loopPeak.set(pairKey, {
          peak: window.length,
          row: prev?.row ?? open?.row ?? row,
          tool,
          input,
        })
      }
    }
    const sig = errorSignature(error)
    addTo(
      buckets,
      {
        kind: 'tool-failure',
        tool,
        key: `${tool}|${sig}`,
        title: `${tool} fails: ${sig || 'error'}`,
        suggestion:
          'Find the root cause in the examples. If the agent uses the tool wrong, add the correct usage to CLAUDE.md; if the environment is broken (missing dependency, wrong path), fix it or document the setup step.',
      },
      { ...example, eventId: open?.row.id ?? row.id, error: oneLine(error, 240) },
    )
  }

  for (const { peak, row, tool, input } of loopPeak.values()) {
    metrics.loops++
    const inputText = summarizeInput(input)
    addTo(
      buckets,
      {
        kind: 'loop',
        tool,
        key: `${tool}|${stableStringify(input ?? null)}`,
        title: `Retry loop: ${inputText || tool} kept failing`,
        suggestion:
          'The agent re-ran the same failing call without changing anything. Fix the underlying failure, and add a CLAUDE.md rule to stop and report after two identical failures instead of retrying.',
      },
      { sessionId: row.session_id, eventId: row.id, input: inputText },
      peak,
    )
  }

  metrics.failureRate =
    metrics.toolCalls > 0 ? Math.min(1, metrics.toolFailures / metrics.toolCalls) : null

  // Cost from the cached per-session usage (only sessions that have it).
  if (sessionIds.length > 0) {
    const usageRows = db
      .prepare(
        `SELECT usage FROM sessions WHERE usage IS NOT NULL AND id IN (${sessionIds
          .map(() => '?')
          .join(', ')})`,
      )
      .all(...sessionIds) as { usage: string }[]
    let cost = 0
    let priced = 0
    for (const r of usageRows) {
      try {
        const u = JSON.parse(r.usage) as { costCents?: number | null }
        if (typeof u.costCents === 'number') {
          cost += u.costCents
          priced++
        }
      } catch {
        // ignore corrupt cache rows
      }
    }
    metrics.costCents = priced > 0 ? Math.round(cost) : null
  }

  const findings: RetroFinding[] = [...buckets.entries()]
    .map(([id, b]) => ({
      id,
      kind: b.kind,
      severity: severityOf(b.kind, b.count, b.sessions.size),
      title: b.title,
      tool: b.tool,
      count: b.count,
      sessions: b.sessions.size,
      suggestion: b.suggestion,
      examples: b.examples,
    }))
    // A single slow call or one-off failure isn't a pattern worth acting on
    // in multi-session mode; keep everything for a single-session retro.
    .filter((f) => q.sessionId || f.count >= 2 || f.kind === 'permission-denied')
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        b.sessions - a.sessions ||
        b.count - a.count,
    )
    .slice(0, MAX_FINDINGS)

  return { metrics, findings }
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

function pct(r: number | null): string {
  return r == null ? 'n/a' : `${(r * 100).toFixed(1)}%`
}

function trendLine(
  label: string,
  cur: number | null,
  prev: number | null,
  fmt: (v: number) => string = String,
): string {
  if (prev == null || cur == null) return `- ${label}: ${cur == null ? 'n/a' : fmt(cur)}`
  const arrow = cur === prev ? '→' : cur < prev ? '↓' : '↑'
  return `- ${label}: ${fmt(cur)} (previous period ${fmt(prev)} ${arrow})`
}

export function buildRetroPrompt(r: Omit<RetroResult, 'prompt'>): string {
  const m = r.metrics
  const prev = r.previous
  const out: string[] = []
  const scopeText = r.scope.sessionId
    ? `session \`${r.scope.sessionId}\``
    : `${Math.round((r.scope.until - (r.scope.since ?? 0)) / 86_400_000)} days of sessions${
        r.scope.projectId === undefined ? ' across all projects' : ''
      }`

  out.push(`# Agent improvement retro (${scopeText})`, '')
  out.push(
    'You are reviewing how coding agents performed, based on hook events captured by Agents Observe.',
    'Goal: make future sessions fail less, loop less, and wait on permissions less.',
    '',
    '## Metrics',
  )
  out.push(`- Sessions: ${m.sessions}`)
  out.push(trendLine('Tool calls', m.toolCalls, prev?.toolCalls ?? null))
  out.push(trendLine('Tool failure rate', m.failureRate, prev?.failureRate ?? null, pct))
  out.push(trendLine('Retry loops', m.loops, prev?.loops ?? null))
  out.push(trendLine('Permission prompts', m.permissionPrompts, prev?.permissionPrompts ?? null))
  out.push(trendLine('Permission denials', m.permissionDenials, prev?.permissionDenials ?? null))
  out.push(trendLine('Tool calls over 5 min', m.slowTools, prev?.slowTools ?? null))
  if (m.costCents != null) out.push(`- Known cost: $${(m.costCents / 100).toFixed(2)}`)
  out.push('')

  if (r.findings.length === 0) {
    out.push('## Findings', '', 'No recurring problems found in this scope. Nothing to change.')
    return out.join('\n') + '\n'
  }

  out.push('## Findings (most important first)', '')
  r.findings.forEach((f, i) => {
    out.push(
      `### ${i + 1}. [${f.severity}] ${f.title}`,
      `- ${f.count}× across ${f.sessions} session${f.sessions === 1 ? '' : 's'}`,
      `- Suggested direction: ${f.suggestion}`,
    )
    for (const e of f.examples) {
      const parts = [`session ${e.sessionId.slice(0, 8)}`, `event ${e.eventId}`]
      out.push(
        `- Example (${parts.join(', ')}): ${e.input ? `\`${e.input.replace(/`/g, "'")}\`` : '(no input)'}${
          e.error ? ` → ${e.error}` : ''
        }`,
      )
    }
    out.push('')
  })

  out.push(
    '## What to do',
    '',
    '1. For each finding, decide on ONE concrete change and explain it in a sentence, citing the evidence above:',
    '   - a rule or command note in the project CLAUDE.md (how to run tests/builds correctly, what not to attempt, when to stop retrying),',
    '   - a `permissions.allow` entry in `.claude/settings.json` for safe, frequently-approved commands,',
    "   - or a fix to the environment / scripts when the failure is not the agent's fault.",
    '2. Skip findings that are expected or not worth a rule, and say why.',
    '3. Present the proposed changes as a list and ask before editing any file. Never allow destructive commands.',
    '4. After applying, suggest re-running this retro after a few sessions (`/observe improve project`) to confirm the metrics improved.',
  )
  return out.join('\n') + '\n'
}

export function queryRetro(db: Database.Database, q: RetroQuery): RetroResult {
  const until = q.until ?? Date.now()
  const { metrics, findings } = analyze(db, { ...q, until })

  let previous: RetroMetrics | null = null
  if (!q.sessionId && q.since != null) {
    const span = until - q.since
    previous = analyze(db, { ...q, since: q.since - span, until: q.since }).metrics
  }

  const scope = q.sessionId
    ? { sessionId: q.sessionId, until }
    : { since: q.since, until, projectId: q.projectId }
  const base = { scope, metrics, previous, findings }
  return { ...base, prompt: buildRetroPrompt(base) }
}
