// app/server/src/storage/retro.ts
//
// "Retro" — mines stored sessions for recurring problems and turns them
// into concrete improvement suggestions (CLAUDE.md guidance, permission
// allow rules, environment fixes), plus a ready-to-use Markdown prompt an
// agent can act on. Backs the dashboard's Improve dialog,
// `/observe improve`, and the scheduled digest.
//
// It closes the observe → fix → measure loop three ways:
//   - window metrics are compared with the previous window of equal length;
//   - fixes recorded in `improvements` are measured before vs after they
//     were applied (evaluateFixes), so a retro can say a rule worked;
//   - cost-waste findings put a price on loops, early auto-compaction and
//     expensive models spent on small sessions (from the cached usage).
//
// Like analytics, this is read-only reporting that looks at well-known
// hook names and payload fields (Claude Code / Codex / Gemini CLI).

import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  TOOL_CALL_HOOKS,
  TOOL_RESULT_HOOKS,
  PERMISSION_DENIED_HOOKS,
  PROMPT_HOOKS,
} from './analytics'
import { listImprovements, type Improvement } from './improvements'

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
  | 'early-compaction'
  | 'expensive-model'

export interface RetroExample {
  sessionId: string
  eventId: number
  input: string
  error?: string
}

export interface RetroFinding {
  /** Short stable id (`f_` + hash of the pattern), used to link fixes. */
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
  /** Estimated cost attributable to this pattern (cents), when known. */
  costCents?: number
  /** Timestamp of the most recent occurrence. */
  lastSeenAt?: number
  /** A recorded fix targets this finding, yet it occurred again after it. */
  fixedBy?: { id: number; title: string; appliedAt: number }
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
  earlyCompactions: number
  costCents: number | null
  /** Estimated cost of failing retry loops (cents); null when unpriced. */
  wastedCostCents: number | null
}

export type FixVerdict = 'improved' | 'no-change' | 'worse' | 'too-early' | 'no-baseline'

export interface FixSide {
  /** Occurrences of the targeted finding (or tool failures, untargeted). */
  count: number
  /** Sessions in the window — counts are compared per session. */
  sessions: number
  perSession: number | null
}

export interface FixImpact extends Improvement {
  /** What was measured: the targeted finding's title, or overall failures. */
  measure: string
  windowMs: number
  before: FixSide
  after: FixSide
  verdict: FixVerdict
}

export interface RetroResult {
  scope: { sessionId?: string; since?: number; until: number; projectId?: number | null }
  metrics: RetroMetrics
  /** Same metrics for the preceding window (multi-session retros only). */
  previous: RetroMetrics | null
  findings: RetroFinding[]
  /** Recorded fixes in scope with their measured before/after impact. */
  fixes: FixImpact[]
  /** Markdown brief for an agent: evidence + what to change. */
  prompt: string
}

const PERMISSION_REQUEST_HOOKS = ['PermissionRequest'] as const
const COMPACTION_HOOKS = ['PreCompact', 'PreCompress'] as const
/** Identical calls that FAILED within the window before it counts as a retry loop. */
const LOOP_MIN_FAILURES = 3
const LOOP_WINDOW_MS = 10 * 60_000
const SLOW_TOOL_MS = 5 * 60_000
/** An auto-compaction this soon after session start / the previous one is "early". */
const EARLY_COMPACTION_MS = 20 * 60_000
/** A session this small doesn't need a top-tier model. */
const SMALL_SESSION_MAX_TOOL_CALLS = 10
const SMALL_SESSION_MAX_PROMPTS = 2
/** …and is only worth flagging when it cost at least this much. */
const SMALL_SESSION_MIN_COST_CENTS = 25
/** Top-tier models, by name. Matching is deliberately broad and documented. */
export const EXPENSIVE_MODEL_RE =
  /opus|gpt-5(?!.*(mini|nano))|\bo3(?!-mini)|gemini-[\d.]+-pro|ultra/i
const MAX_EXAMPLES = 3
const MAX_FINDINGS = 25
/** Most recent fixes measured per retro (each costs two window scans). */
const MAX_FIXES_EVALUATED = 20
/** Fixes are measured over equal windows of at most this length. */
const FIX_WINDOW_MAX_MS = 14 * 24 * 60 * 60_000
/** Shorter than this after a fix and the verdict is "too early". */
const FIX_WINDOW_MIN_MS = 12 * 60 * 60_000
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

/** Short stable finding id. Depends only on the pattern, so it matches across windows. */
export function findingId(kind: RetroFindingKind, key: string): string {
  return `f_${createHash('sha1').update(`${kind}:${key}`).digest('hex').slice(0, 10)}`
}

interface Bucket {
  kind: RetroFindingKind
  tool: string
  key: string
  title: string
  suggestion: string
  count: number
  sessions: Set<string>
  examples: RetroExample[]
  costCents?: number
  lastSeenAt?: number
}

function addTo(
  buckets: Map<string, Bucket>,
  b: Omit<Bucket, 'count' | 'sessions' | 'examples' | 'costCents' | 'lastSeenAt'>,
  { seenAt, ...example }: RetroExample & { seenAt?: number },
  times = 1,
  costCents?: number,
) {
  const id = findingId(b.kind, b.key)
  let bucket = buckets.get(id)
  if (!bucket) {
    bucket = { ...b, count: 0, sessions: new Set(), examples: [] }
    buckets.set(id, bucket)
  }
  bucket.count += times
  bucket.sessions.add(example.sessionId)
  if (costCents != null) bucket.costCents = (bucket.costCents ?? 0) + costCents
  if (seenAt != null) bucket.lastSeenAt = Math.max(bucket.lastSeenAt ?? 0, seenAt)
  if (
    bucket.examples.length < MAX_EXAMPLES &&
    !bucket.examples.some((e) => e.input === example.input && e.error === example.error)
  ) {
    bucket.examples.push(example)
  }
}

function severityOf(b: Bucket): RetroFinding['severity'] {
  const { kind, count } = b
  const sessions = b.sessions.size
  const cost = b.costCents ?? 0
  if (cost >= 200) return 'high'
  const spread = sessions >= 3
  if (kind === 'tool-failure' || kind === 'loop') {
    return count >= 5 || spread || cost >= 100 ? 'high' : count >= 3 ? 'medium' : 'low'
  }
  if (kind === 'permission-prompt') return count >= 10 ? 'high' : count >= 3 ? 'medium' : 'low'
  if (kind === 'expensive-model' || kind === 'early-compaction') {
    return cost >= 50 || count >= 3 ? 'medium' : 'low'
  }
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

interface CachedUsage {
  costCents?: number | null
  models?: Record<string, { calls: number; costCents: number | null }>
}

function loadUsage(db: Database.Database, sessionIds: string[]): Map<string, CachedUsage> {
  const out = new Map<string, CachedUsage>()
  // Chunk to stay under SQLite's bound-parameter limit.
  for (let i = 0; i < sessionIds.length; i += 500) {
    const chunk = sessionIds.slice(i, i + 500)
    const rows = db
      .prepare(
        `SELECT id, usage FROM sessions WHERE usage IS NOT NULL AND id IN (${chunk
          .map(() => '?')
          .join(', ')})`,
      )
      .all(...chunk) as { id: string; usage: string }[]
    for (const r of rows) {
      try {
        out.set(r.id, JSON.parse(r.usage) as CachedUsage)
      } catch {
        // ignore corrupt cache rows
      }
    }
  }
  return out
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`
}

interface AnalyzeOptions {
  /** Keep every finding (no one-off filter, no cap) — for measuring fixes. */
  includeAll?: boolean
}

function analyze(
  db: Database.Database,
  q: RetroQuery,
  opts: AnalyzeOptions = {},
): { metrics: RetroMetrics; findings: RetroFinding[] } {
  const scope = scopeClause(q)
  const hooks = [
    ...TOOL_CALL_HOOKS,
    ...TOOL_RESULT_HOOKS,
    ...PERMISSION_REQUEST_HOOKS,
    ...PERMISSION_DENIED_HOOKS,
    ...COMPACTION_HOOKS,
    ...PROMPT_HOOKS,
  ]

  const sessionRows = db
    .prepare(
      `SELECT e.session_id AS id, MIN(e.timestamp) AS first_ts
       FROM events e JOIN sessions s ON s.id = e.session_id
       WHERE ${scope.sql}
       GROUP BY e.session_id`,
    )
    .all(...scope.params) as { id: string; first_ts: number }[]
  const sessionIds = sessionRows.map((r) => r.id)
  const sessionStart = new Map(sessionRows.map((r) => [r.id, r.first_ts]))
  const usage = loadUsage(db, sessionIds)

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
    earlyCompactions: 0,
    costCents: null,
    wastedCostCents: null,
  }

  // Per-session counters for the cost checks.
  const toolCallsBySession = new Map<string, number>()
  const promptsBySession = new Map<string, number>()
  const lastCompaction = new Map<string, number>()

  // Open tool calls awaiting their result: by tool_use_id when the agent
  // sends one (Claude, Codex), else FIFO by session + tool + input (Gemini).
  const openById = new Map<string, { ts: number; row: Row; input: unknown }>()
  const openByKey = new Map<string, { ts: number; row: Row; input: unknown }[]>()
  // Failed identical-call windows for loop detection, per session + tool + input.
  const callWindows = new Map<string, number[]>()
  const loopPeak = new Map<
    string,
    { peak: number; row: Row; tool: string; input: unknown; sessionId: string; lastTs: number }
  >()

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
    const example = {
      sessionId: row.session_id,
      eventId: row.id,
      input: inputText,
      seenAt: row.timestamp,
    }

    if ((PROMPT_HOOKS as readonly string[]).includes(row.hook_name)) {
      promptsBySession.set(row.session_id, (promptsBySession.get(row.session_id) ?? 0) + 1)
      continue
    }

    if ((COMPACTION_HOOKS as readonly string[]).includes(row.hook_name)) {
      // Only automatic compaction says the context filled up on its own.
      if (p.trigger !== 'auto') continue
      const prev = lastCompaction.get(row.session_id)
      lastCompaction.set(row.session_id, row.timestamp)
      const from = prev ?? sessionStart.get(row.session_id) ?? row.timestamp
      const gap = row.timestamp - from
      if (gap >= EARLY_COMPACTION_MS) continue
      metrics.earlyCompactions++
      const mins = Math.max(1, Math.round(gap / 60_000))
      addTo(
        buckets,
        {
          kind: 'early-compaction',
          tool: 'context',
          key: 'auto',
          title: `Context fills up fast: auto-compaction within ${EARLY_COMPACTION_MS / 60_000} min`,
          suggestion:
            'Something floods the context window (large file reads, verbose test or build output, broad searches). Add CLAUDE.md guidance to read files in ranges, pipe long output through tail/grep, delegate broad searches to subagents, and /clear between unrelated tasks.',
        },
        {
          ...example,
          input: `${mins}m after ${prev ? 'the previous compaction' : 'session start'}`,
        },
      )
      continue
    }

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
      toolCallsBySession.set(row.session_id, (toolCallsBySession.get(row.session_id) ?? 0) + 1)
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
          sessionId: row.session_id,
          lastTs: row.timestamp,
        })
      } else {
        prev.lastTs = row.timestamp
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

  // Cost of a session's average tool call — the basis for loop waste.
  // Rough by design (calls differ in size); reported with "≈".
  const perCallCost = (sessionId: string): number | null => {
    const cost = usage.get(sessionId)?.costCents
    const calls = toolCallsBySession.get(sessionId) ?? 0
    return typeof cost === 'number' && calls > 0 ? cost / calls : null
  }

  let wasted: number | null = null
  for (const { peak, row, tool, input, sessionId, lastTs } of loopPeak.values()) {
    metrics.loops++
    const unit = perCallCost(sessionId)
    const loopCost = unit == null ? undefined : unit * peak
    if (loopCost != null) wasted = (wasted ?? 0) + loopCost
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
      { sessionId: row.session_id, eventId: row.id, input: inputText, seenAt: lastTs },
      peak,
      loopCost,
    )
  }
  metrics.wastedCostCents = wasted == null ? null : Math.round(wasted)

  // Expensive model on a small session.
  let totalCost = 0
  let priced = 0
  for (const id of sessionIds) {
    const u = usage.get(id)
    if (typeof u?.costCents !== 'number') continue
    totalCost += u.costCents
    priced++
    const calls = toolCallsBySession.get(id) ?? 0
    const prompts = promptsBySession.get(id) ?? 0
    if (
      calls > SMALL_SESSION_MAX_TOOL_CALLS ||
      prompts > SMALL_SESSION_MAX_PROMPTS ||
      u.costCents < SMALL_SESSION_MIN_COST_CENTS ||
      !u.models
    ) {
      continue
    }
    const top = Object.entries(u.models).sort(
      (a, b) => (b[1].costCents ?? 0) - (a[1].costCents ?? 0),
    )[0]
    if (!top || !EXPENSIVE_MODEL_RE.test(top[0])) continue
    addTo(
      buckets,
      {
        kind: 'expensive-model',
        tool: top[0],
        key: top[0],
        title: `${top[0]} used for small sessions`,
        suggestion:
          'These sessions were short (few prompts and tool calls) but ran on a top-tier model. Use a cheaper model for quick tasks (/model, or a `model:` setting on subagents) and keep the large model for multi-step work.',
      },
      {
        sessionId: id,
        eventId: 0,
        input: `${calls} tool call${calls === 1 ? '' : 's'}, ${prompts} prompt${prompts === 1 ? '' : 's'}, ${formatCents(u.costCents)}`,
        seenAt: sessionStart.get(id),
      },
      1,
      u.costCents,
    )
  }
  metrics.costCents = priced > 0 ? Math.round(totalCost) : null

  metrics.failureRate =
    metrics.toolCalls > 0 ? Math.min(1, metrics.toolFailures / metrics.toolCalls) : null

  let findings: RetroFinding[] = [...buckets.entries()].map(([id, b]) => ({
    id,
    kind: b.kind,
    severity: severityOf(b),
    title: b.title,
    tool: b.tool,
    count: b.count,
    sessions: b.sessions.size,
    suggestion: b.suggestion,
    examples: b.examples,
    ...(b.costCents != null && { costCents: Math.round(b.costCents) }),
    ...(b.lastSeenAt != null && { lastSeenAt: b.lastSeenAt }),
  }))

  if (!opts.includeAll) {
    findings = findings
      // A single slow call or one-off failure isn't a pattern worth acting
      // on in multi-session mode; keep everything for a single session.
      .filter(
        (f) =>
          q.sessionId || f.count >= 2 || f.kind === 'permission-denied' || (f.costCents ?? 0) >= 50,
      )
      .sort(
        (a, b) =>
          SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
          (b.costCents ?? 0) - (a.costCents ?? 0) ||
          b.sessions - a.sessions ||
          b.count - a.count,
      )
      .slice(0, MAX_FINDINGS)
  }

  return { metrics, findings }
}

// ---------------------------------------------------------------------------
// Fix impact
// ---------------------------------------------------------------------------

function side(count: number, sessions: number): FixSide {
  return { count, sessions, perSession: sessions > 0 ? count / sessions : null }
}

/**
 * Measure each fix over two equal windows around the moment it was applied
 * (at most 14 days each, shorter for recent fixes). A targeted fix counts
 * its finding's occurrences; an untargeted one counts tool failures.
 * Counts are compared per session so a busier week doesn't look worse.
 */
export function evaluateFixes(
  db: Database.Database,
  fixes: Improvement[],
  now = Date.now(),
): FixImpact[] {
  return fixes.slice(0, MAX_FIXES_EVALUATED).map((fix) => {
    const windowMs = Math.min(FIX_WINDOW_MAX_MS, Math.max(0, now - fix.appliedAt))
    const scope = { projectId: fix.projectId }
    const before = analyze(
      db,
      { ...scope, since: fix.appliedAt - windowMs, until: fix.appliedAt },
      { includeAll: true },
    )
    const after = analyze(
      db,
      { ...scope, since: fix.appliedAt, until: fix.appliedAt + windowMs },
      { includeAll: true },
    )

    const pick = (r: typeof before) => {
      if (fix.findingId) {
        const f = r.findings.find((x) => x.id === fix.findingId)
        return side(f?.count ?? 0, r.metrics.sessions)
      }
      return side(r.metrics.toolFailures, r.metrics.sessions)
    }
    const b = pick(before)
    const a = pick(after)

    let verdict: FixVerdict
    if (windowMs < FIX_WINDOW_MIN_MS || a.sessions < 2) verdict = 'too-early'
    else if (b.count === 0 || b.perSession == null) verdict = 'no-baseline'
    else if ((a.perSession ?? 0) <= b.perSession * 0.7) verdict = 'improved'
    else if ((a.perSession ?? 0) >= b.perSession * 1.3) verdict = 'worse'
    else verdict = 'no-change'

    return {
      ...fix,
      measure: fix.findingId
        ? (fix.findingTitle ?? `finding ${fix.findingId}`)
        : 'tool failures (all tools)',
      windowMs,
      before: b,
      after: a,
      verdict,
    }
  })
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

export function shortDate(ts: number): string {
  return new Date(ts).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

const KIND_LABEL: Record<string, string> = {
  'claude-md-rule': 'CLAUDE.md rule',
  'allow-rule': 'allow rule',
  'env-fix': 'environment fix',
  other: 'change',
}

const VERDICT_LABEL: Record<FixVerdict, string> = {
  improved: 'improved ✓',
  'no-change': 'no clear change',
  worse: 'got worse ✗',
  'too-early': 'too early to tell',
  'no-baseline': 'no baseline before the fix',
}

/** One readable line per fix, e.g. "since X was added on Dec 3, Y dropped from 11 to 2". */
export function describeFix(f: FixImpact): string {
  const what = `"${f.title}" (${KIND_LABEL[f.kind] ?? f.kind}, added ${shortDate(f.appliedAt)})`
  const ses = (s: FixSide) => `${s.count} in ${s.sessions} session${s.sessions === 1 ? '' : 's'}`
  if (f.verdict === 'too-early') {
    return `${what}: too early to tell — ${ses(f.after)} since.`
  }
  const move =
    f.after.count < f.before.count ? 'dropped' : f.after.count > f.before.count ? 'rose' : 'stayed'
  return `${what}: ${f.measure} ${move} from ${ses(f.before)} before to ${ses(f.after)} after — ${VERDICT_LABEL[f.verdict]}.`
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
    'Goal: make future sessions fail less, loop less, wait on permissions less, and waste less money.',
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
  out.push(trendLine('Early auto-compactions', m.earlyCompactions, prev?.earlyCompactions ?? null))
  if (m.costCents != null) out.push(`- Known cost: ${formatCents(m.costCents)}`)
  if (m.wastedCostCents != null && m.wastedCostCents > 0) {
    out.push(`- Estimated cost of failing retry loops: ≈${formatCents(m.wastedCostCents)}`)
  }
  out.push('')

  if (r.fixes.length > 0) {
    out.push('## Applied fixes and their impact', '')
    for (const f of r.fixes) out.push(`- ${describeFix(f)}`)
    out.push(
      '',
      'Keep fixes that improved things. Revise or remove ones that made no difference or made things worse.',
      '',
    )
  }

  if (r.findings.length === 0) {
    out.push('## Findings', '', 'No recurring problems found in this scope. Nothing to change.')
    return out.join('\n') + '\n'
  }

  out.push('## Findings (most important first)', '')
  r.findings.forEach((f, i) => {
    out.push(
      `### ${i + 1}. [${f.severity}] ${f.title}`,
      `- Finding id: \`${f.id}\``,
      `- ${f.count}× across ${f.sessions} session${f.sessions === 1 ? '' : 's'}${
        f.costCents != null && f.costCents > 0 ? ` · ≈${formatCents(f.costCents)}` : ''
      }`,
    )
    if (f.fixedBy) {
      out.push(
        `- A fix was already applied for this on ${shortDate(f.fixedBy.appliedAt)} ("${f.fixedBy.title}") and it still happens: revise that fix rather than adding a second one.`,
      )
    }
    out.push(`- Suggested direction: ${f.suggestion}`)
    for (const e of f.examples) {
      const parts = [`session ${e.sessionId.slice(0, 8)}`]
      if (e.eventId > 0) parts.push(`event ${e.eventId}`)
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
    '   - a rule or command note in the project CLAUDE.md (how to run tests/builds correctly, what not to attempt, when to stop retrying, how to keep output small),',
    '   - a `permissions.allow` entry in `.claude/settings.json` for safe, frequently-approved commands,',
    '   - a cheaper model for small tasks,',
    "   - or a fix to the environment / scripts when the failure is not the agent's fault.",
    '2. Skip findings that are expected or not worth a rule, and say why.',
    '3. Present the proposed changes as a list and ask before editing any file. Never allow destructive commands.',
    '4. Record each applied change against its finding id so the next retro can measure whether it worked.',
  )
  return out.join('\n') + '\n'
}

function sessionProject(db: Database.Database, sessionId: string): number | null | undefined {
  const row = db.prepare('SELECT project_id FROM sessions WHERE id = ?').get(sessionId) as
    | { project_id: number | null }
    | undefined
  return row ? row.project_id : undefined
}

export function queryRetro(db: Database.Database, q: RetroQuery): RetroResult {
  const until = q.until ?? Date.now()
  const { metrics, findings } = analyze(db, { ...q, until })

  let previous: RetroMetrics | null = null
  if (!q.sessionId && q.since != null) {
    const span = until - q.since
    previous = analyze(db, { ...q, since: q.since - span, until: q.since }).metrics
  }

  // Fixes in scope: a session's retro uses its project's fixes.
  const fixProject = q.sessionId ? sessionProject(db, q.sessionId) : q.projectId
  const recorded = listImprovements(db, fixProject)
  const fixes = evaluateFixes(db, recorded, until)

  // Flag findings that occurred again after a fix targeting them was applied.
  for (const f of findings) {
    const fix = recorded.find(
      (x) => x.findingId === f.id && f.lastSeenAt != null && f.lastSeenAt > x.appliedAt,
    )
    if (fix) f.fixedBy = { id: fix.id, title: fix.title, appliedAt: fix.appliedAt }
  }

  const scope = q.sessionId
    ? { sessionId: q.sessionId, until }
    : { since: q.since, until, projectId: q.projectId }
  const base = { scope, metrics, previous, findings, fixes }
  return { ...base, prompt: buildRetroPrompt(base) }
}
