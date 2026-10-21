import { describe, it, expect } from 'vitest'
import { detectAlerts, stableStringify } from './alerts'
import type { EnrichedEvent } from '@/agents/types'

const T0 = 1_000_000
let nextId = 1

function ev(over: Partial<EnrichedEvent> & { hookName: string }): EnrichedEvent {
  return {
    id: nextId++,
    agentId: 'main',
    timestamp: T0,
    toolName: null,
    status: 'completed',
    groupId: null,
    turnId: null,
    displayEventStream: true,
    displayTimeline: true,
    label: over.hookName,
    labelTooltip: null,
    iconId: 'Default',
    filters: { primary: [], secondary: [] },
    searchText: '',
    dedupMode: true,
    summary: '',
    payload: {},
    ...over,
  }
}

/** A start row + its folded result row, like the Claude processor emits. */
function call(
  tool: string,
  ts: number,
  opts: {
    status?: EnrichedEvent['status']
    input?: unknown
    tookMs?: number
    agentId?: string
  } = {},
): EnrichedEvent[] {
  const groupId = `g${nextId}`
  const start = ev({
    hookName: 'PreToolUse',
    toolName: tool,
    timestamp: ts,
    groupId,
    status: opts.status ?? 'completed',
    agentId: opts.agentId ?? 'main',
    payload: { tool_input: opts.input ?? { n: nextId } },
    summary: `${tool} summary`,
  })
  if (opts.status === 'running') return [start]
  const end = ev({
    hookName: opts.status === 'failed' ? 'PostToolUseFailure' : 'PostToolUse',
    toolName: tool,
    timestamp: ts + (opts.tookMs ?? 500),
    groupId,
    displayEventStream: false,
    agentId: opts.agentId ?? 'main',
  })
  return [start, end]
}

describe('stableStringify', () => {
  it('is key-order independent', () => {
    expect(stableStringify({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(
      stableStringify({ a: [{ c: 3, d: 2 }], b: 1 }),
    )
    expect(stableStringify(undefined)).toBe('')
  })
})

describe('detectAlerts', () => {
  it('returns nothing for a healthy session', () => {
    const events = [...call('Read', T0), ...call('Bash', T0 + 1000)]
    expect(detectAlerts(events, { sessionActive: false })).toEqual([])
  })

  it('flags consecutive failures of the same tool', () => {
    const events = [
      ...call('Bash', T0, { status: 'failed' }),
      ...call('Bash', T0 + 1000, { status: 'failed' }),
      ...call('Bash', T0 + 2000, { status: 'failed' }),
      ...call('Read', T0 + 3000),
    ]
    const alerts = detectAlerts(events, { sessionActive: false })
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      kind: 'repeated-failure',
      severity: 'warning',
      title: 'Bash failed 3 times in a row',
      eventId: events[4].id, // the last failing start row
    })
  })

  it('escalates long streaks to critical and tracks agents separately', () => {
    const events = [
      ...Array.from({ length: 5 }, (_, i) =>
        call('Bash', T0 + i * 100, { status: 'failed' }),
      ).flat(),
      // A subagent's success doesn't break the main agent's streak.
      ...call('Read', T0 + 50, { agentId: 'sub' }),
    ].sort((a, b) => a.timestamp - b.timestamp)
    const alerts = detectAlerts(events, { sessionActive: false })
    expect(alerts).toHaveLength(1)
    expect(alerts[0].severity).toBe('critical')
  })

  it('a different failing tool restarts the streak', () => {
    const events = [
      ...call('Bash', T0, { status: 'failed' }),
      ...call('Bash', T0 + 1, { status: 'failed' }),
      ...call('Edit', T0 + 2, { status: 'failed' }),
      ...call('Bash', T0 + 3, { status: 'failed' }),
    ]
    expect(detectAlerts(events, { sessionActive: false })).toEqual([])
  })

  it('flags identical calls inside the loop window once', () => {
    const input = { command: 'npm run build' }
    const events = Array.from({ length: 6 }, (_, i) =>
      call('Bash', T0 + i * 60_000, { input: { ...input } }),
    ).flat()
    const alerts = detectAlerts(events, { sessionActive: false })
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({ kind: 'loop', eventId: events[6].id })
  })

  it('ignores identical calls spread beyond the window', () => {
    const events = Array.from({ length: 5 }, (_, i) =>
      call('Bash', T0 + i * 20 * 60_000, { input: { command: 'npm test' } }),
    ).flat()
    expect(detectAlerts(events, { sessionActive: false })).toEqual([])
  })

  it('flags slow completed calls and stuck running calls', () => {
    const events = [
      ...call('Bash', T0, { tookMs: 6 * 60_000 }),
      ...call('WebFetch', T0 + 10_000, { status: 'running' }),
    ]
    const live = detectAlerts(events, { sessionActive: true, now: T0 + 20 * 60_000 })
    expect(live.map((a) => a.kind).sort()).toEqual(['slow-tool', 'stuck-tool'])
    expect(live.find((a) => a.kind === 'slow-tool')?.title).toBe('Bash took 6m')

    // Ended sessions don't report stuck calls (they were interrupted).
    const ended = detectAlerts(events, { sessionActive: false, now: T0 + 20 * 60_000 })
    expect(ended.map((a) => a.kind)).toEqual(['slow-tool'])
  })

  it('flags permission denials and API errors, newest first', () => {
    const events = [
      ev({ hookName: 'PermissionDenied', toolName: 'Bash', timestamp: T0 }),
      ev({ hookName: 'StopFailure', timestamp: T0 + 1000, summary: 'rate_limit_error' }),
    ]
    const alerts = detectAlerts(events, { sessionActive: false })
    expect(alerts.map((a) => a.kind)).toEqual(['api-error', 'permission-denied'])
    expect(alerts[0].severity).toBe('critical')
    expect(alerts[1].title).toBe('Permission denied: Bash')
  })

  it('works for Gemini-style BeforeTool / AfterTool pairs', () => {
    const groupId = 'gem-1'
    const events = [
      ev({ hookName: 'BeforeTool', toolName: 'run_shell_command', groupId, timestamp: T0 }),
      ev({
        hookName: 'AfterTool',
        toolName: 'run_shell_command',
        groupId,
        timestamp: T0 + 10 * 60_000,
        displayEventStream: false,
      }),
    ]
    const alerts = detectAlerts(events, { sessionActive: false })
    expect(alerts.map((a) => a.kind)).toEqual(['slow-tool'])
  })
})
