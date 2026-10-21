import { describe, test, expect, beforeEach } from 'vitest'
import { SqliteAdapter } from './sqlite-adapter'

let store: SqliteAdapter

const DAY = 24 * 60 * 60 * 1000
const D1 = Date.UTC(2026, 9, 1, 10, 0, 0)
const D2 = D1 + DAY

async function event(
  sessionId: string,
  agentId: string,
  hookName: string,
  timestamp: number,
  payload: Record<string, unknown> = {},
) {
  await store.insertEvent({ agentId, sessionId, hookName, timestamp, payload })
}

beforeEach(async () => {
  store = new SqliteAdapter(':memory:')
  const p1 = await store.createProject('alpha', 'Alpha')

  // Session A (Alpha, claude-code): prompt, 2 Bash calls (1 failed), 1 Read.
  await store.upsertSession('A', p1, 'sess-a', null, D1)
  await store.upsertAgent('A', 'A', null, null, null, null, 'claude-code')
  await event('A', 'A', 'UserPromptSubmit', D1, { prompt: 'hi' })
  await event('A', 'A', 'PreToolUse', D1 + 1000, { tool_name: 'Bash' })
  await event('A', 'A', 'PostToolUse', D1 + 2000, { tool_name: 'Bash' })
  await event('A', 'A', 'PreToolUse', D1 + 3000, { tool_name: 'Bash' })
  await event('A', 'A', 'PostToolUseFailure', D1 + 4000, { tool_name: 'Bash', error: 'boom' })
  await event('A', 'A', 'PreToolUse', D1 + 5000, { tool_name: 'Read' })
  await event('A', 'A', 'PostToolUse', D1 + 10_000, {
    tool_name: 'Read',
    tool_response: { is_error: true },
  })
  await event('A', 'A', 'PermissionDenied', D1 + 11_000, { tool_name: 'Write' })

  // Session B (unassigned, gemini): one tool call a day later.
  await store.upsertSession('B', null, null, null, D2)
  await store.upsertAgent('B', 'B', null, null, null, null, 'gemini')
  await event('B', 'B', 'BeforeAgent', D2, { prompt: 'yo' })
  await event('B', 'B', 'BeforeTool', D2 + 1000, { tool_name: 'run_shell_command' })
  await event('B', 'B', 'AfterTool', D2 + 3000, {
    tool_name: 'run_shell_command',
    tool_response: { error: '' },
  })
})

describe('getAnalytics', () => {
  test('totals count prompts, tool calls, failures, and denials across agent classes', async () => {
    const r = await store.getAnalytics({ since: 0 })
    expect(r.totals).toMatchObject({
      sessions: 2,
      events: 11,
      agents: 2,
      prompts: 2,
      toolCalls: 4,
      // PostToolUseFailure + PostToolUse with is_error. Empty error string is not a failure.
      toolFailures: 2,
      permissionDenials: 1,
    })
    // Durations: A = 11s, B = 3s.
    expect(r.totals.avgSessionMs).toBe(7000)
    expect(r.totals.medianSessionMs).toBe(7000)
  })

  test('tools are ranked by calls with failures attributed', async () => {
    const r = await store.getAnalytics({ since: 0 })
    expect(r.tools).toEqual([
      { tool: 'Bash', calls: 2, failures: 1 },
      { tool: 'Read', calls: 1, failures: 1 },
      { tool: 'run_shell_command', calls: 1, failures: 0 },
    ])
  })

  test('daily buckets honor the timezone offset', async () => {
    const utc = await store.getAnalytics({ since: 0 })
    expect(utc.daily.map((d) => d.day)).toEqual(['2026-10-01', '2026-10-02'])
    expect(utc.daily[0]).toMatchObject({ sessions: 1, events: 8, toolCalls: 3, toolFailures: 2 })

    // 10:00 UTC is 23:00 the previous day at UTC-11.
    const west = await store.getAnalytics({ since: 0, tzOffsetMinutes: -11 * 60 })
    expect(west.daily.map((d) => d.day)).toEqual(['2026-09-30', '2026-10-01'])
    expect(west.hourly).toHaveLength(24)
    expect(west.hourly[23].events).toBe(11)
  })

  test('project filter scopes every section', async () => {
    const alpha = await store.getAnalytics({ since: 0, projectId: 1 })
    expect(alpha.totals.sessions).toBe(1)
    expect(alpha.projects).toEqual([
      expect.objectContaining({ name: 'Alpha', slug: 'alpha', sessions: 1, toolFailures: 2 }),
    ])
    expect(alpha.agentClasses).toEqual([{ agentClass: 'claude-code', sessions: 1 }])

    const unassigned = await store.getAnalytics({ since: 0, projectId: null })
    expect(unassigned.totals.sessions).toBe(1)
    expect(unassigned.projects[0]).toMatchObject({ projectId: null, name: 'Unassigned' })
  })

  test('since bounds the window', async () => {
    const r = await store.getAnalytics({ since: D2 })
    expect(r.totals.sessions).toBe(1)
    expect(r.longestSessions).toEqual([
      expect.objectContaining({ id: 'B', durationMs: 3000, events: 3 }),
    ])
  })

  test('empty database returns zeros', async () => {
    const empty = new SqliteAdapter(':memory:')
    const r = await empty.getAnalytics({ since: 0 })
    expect(r.totals.events).toBe(0)
    expect(r.totals.avgSessionMs).toBeNull()
    expect(r.tools).toEqual([])
    expect(r.hourly.every((h) => h.events === 0)).toBe(true)
  })
})
