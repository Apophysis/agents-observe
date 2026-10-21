// Session anomaly detection. Pure functions over the enriched event list so
// they work the same for every agent class — rules read only the
// framework-level fields every processEvent populates (toolName, status,
// groupId, displayEventStream) plus a few well-known hook names.

import type { EnrichedEvent } from '@/agents/types'

export type AlertKind =
  | 'repeated-failure'
  | 'loop'
  | 'slow-tool'
  | 'stuck-tool'
  | 'permission-denied'
  | 'api-error'

export type AlertSeverity = 'warning' | 'critical'

export interface SessionAlert {
  /** Stable across recomputes so React keys and "seen" tracking hold. */
  id: string
  kind: AlertKind
  severity: AlertSeverity
  title: string
  detail: string
  /** Event to jump to when the alert is clicked. */
  eventId: number
  agentId: string
  timestamp: number
}

export interface AlertThresholds {
  /** Consecutive failures of the same tool (per agent) before alerting. */
  repeatedFailures: number
  /** …at or above this many, the alert is critical. */
  repeatedFailuresCritical: number
  /** Identical tool calls (same tool + same input) within `loopWindowMs`. */
  loopCalls: number
  loopWindowMs: number
  /** A completed tool call that took longer than this. */
  slowToolMs: number
}

export const DEFAULT_ALERT_THRESHOLDS: AlertThresholds = {
  repeatedFailures: 3,
  repeatedFailuresCritical: 5,
  loopCalls: 4,
  loopWindowMs: 10 * 60_000,
  slowToolMs: 5 * 60_000,
}

/** Hooks that start a tool call (Claude Code / Codex, Gemini CLI). */
export const TOOL_START_HOOKS = new Set(['PreToolUse', 'BeforeTool'])
/** Hooks that carry a tool call's result. */
export const TOOL_RESULT_HOOKS = new Set(['PostToolUse', 'PostToolUseFailure', 'AfterTool'])
const PERMISSION_DENIED_HOOKS = new Set(['PermissionDenied'])
const API_ERROR_HOOKS = new Set(['StopFailure'])

/** JSON with sorted object keys, so `{a,b}` and `{b,a}` hash the same. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? ''
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`
}

function formatMinutes(ms: number): string {
  const min = ms / 60_000
  return min < 60 ? `${Math.round(min)}m` : `${(min / 60).toFixed(1)}h`
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

export interface DetectAlertsOptions {
  /** Whether the session is still live — enables the stuck-tool rule. */
  sessionActive: boolean
  now?: number
  thresholds?: Partial<AlertThresholds>
}

/**
 * Detect anomalies in a session's enriched events. Returns newest first.
 * `events` must be in arrival order (as the EventStore produces them).
 */
export function detectAlerts(
  events: readonly EnrichedEvent[],
  opts: DetectAlertsOptions,
): SessionAlert[] {
  const t = { ...DEFAULT_ALERT_THRESHOLDS, ...opts.thresholds }
  const now = opts.now ?? Date.now()
  const alerts: SessionAlert[] = []

  // Result rows (e.g. PostToolUse) are folded into their start row by the
  // per-class processors; index them by group so we can time each call.
  const resultByGroup = new Map<string, EnrichedEvent>()
  for (const e of events) {
    if (e.groupId && TOOL_RESULT_HOOKS.has(e.hookName)) {
      resultByGroup.set(e.groupId, e)
    }
  }

  // Per-agent failure streak: tool + run of consecutive failed calls.
  const streaks = new Map<string, { tool: string; events: EnrichedEvent[] }>()
  const flushStreak = (agentId: string) => {
    const s = streaks.get(agentId)
    streaks.delete(agentId)
    if (!s || s.events.length < t.repeatedFailures) return
    const first = s.events[0]
    const last = s.events[s.events.length - 1]
    alerts.push({
      id: `repeated-failure:${first.id}`,
      kind: 'repeated-failure',
      severity: s.events.length >= t.repeatedFailuresCritical ? 'critical' : 'warning',
      title: `${s.tool} failed ${s.events.length} times in a row`,
      detail: truncate(last.summary || 'Consecutive tool failures', 160),
      eventId: last.id,
      agentId,
      timestamp: last.timestamp,
    })
  }

  // Identical-call windows: key → timestamps of recent identical calls.
  const callWindows = new Map<string, EnrichedEvent[]>()
  const loopAlerted = new Set<string>()

  for (const e of events) {
    if (PERMISSION_DENIED_HOOKS.has(e.hookName)) {
      alerts.push({
        id: `permission-denied:${e.id}`,
        kind: 'permission-denied',
        severity: 'warning',
        title: `Permission denied${e.toolName ? `: ${e.toolName}` : ''}`,
        detail: truncate(e.summary || 'A tool call was blocked by permissions', 160),
        eventId: e.id,
        agentId: e.agentId,
        timestamp: e.timestamp,
      })
      continue
    }

    if (API_ERROR_HOOKS.has(e.hookName)) {
      alerts.push({
        id: `api-error:${e.id}`,
        kind: 'api-error',
        severity: 'critical',
        title: 'Turn ended with an API error',
        detail: truncate(e.summary || e.hookName, 160),
        eventId: e.id,
        agentId: e.agentId,
        timestamp: e.timestamp,
      })
      continue
    }

    if (!e.toolName || !TOOL_START_HOOKS.has(e.hookName)) continue

    // ---- Repeated failures --------------------------------------------------
    const streak = streaks.get(e.agentId)
    if (e.status === 'failed') {
      if (streak && streak.tool === e.toolName) {
        streak.events.push(e)
      } else {
        flushStreak(e.agentId)
        streaks.set(e.agentId, { tool: e.toolName, events: [e] })
      }
    } else if (e.status !== 'running') {
      flushStreak(e.agentId)
    }

    // ---- Loops (same tool, same input, short window) ------------------------
    const input = (e.payload as Record<string, unknown>).tool_input
    const key = `${e.agentId}\u0000${e.toolName}\u0000${stableStringify(input ?? null)}`
    const window = (callWindows.get(key) ?? []).filter(
      (w) => e.timestamp - w.timestamp <= t.loopWindowMs,
    )
    window.push(e)
    callWindows.set(key, window)
    if (window.length >= t.loopCalls && !loopAlerted.has(key)) {
      loopAlerted.add(key)
      alerts.push({
        id: `loop:${window[0].id}`,
        kind: 'loop',
        severity: 'warning',
        title: `Possible loop: ${e.toolName} called ${window.length}× with the same input`,
        detail: truncate(e.summary || stableStringify(input ?? null), 160),
        eventId: e.id,
        agentId: e.agentId,
        timestamp: e.timestamp,
      })
    }

    // ---- Slow / stuck tools ---------------------------------------------------
    const result = e.groupId ? resultByGroup.get(e.groupId) : undefined
    if (result) {
      const took = result.timestamp - e.timestamp
      if (took >= t.slowToolMs) {
        alerts.push({
          id: `slow-tool:${e.id}`,
          kind: 'slow-tool',
          severity: 'warning',
          title: `${e.toolName} took ${formatMinutes(took)}`,
          detail: truncate(e.summary || e.toolName, 160),
          eventId: e.id,
          agentId: e.agentId,
          timestamp: e.timestamp,
        })
      }
    } else if (opts.sessionActive && e.status === 'running') {
      const running = now - e.timestamp
      if (running >= t.slowToolMs) {
        alerts.push({
          id: `stuck-tool:${e.id}`,
          kind: 'stuck-tool',
          severity: 'warning',
          title: `${e.toolName} running for ${formatMinutes(running)}`,
          detail: truncate(e.summary || e.toolName, 160),
          eventId: e.id,
          agentId: e.agentId,
          timestamp: e.timestamp,
        })
      }
    }
  }

  for (const agentId of [...streaks.keys()]) flushStreak(agentId)

  return alerts.sort((a, b) => b.timestamp - a.timestamp || b.eventId - a.eventId)
}
