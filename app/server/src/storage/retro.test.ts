import { describe, test, expect, beforeEach } from 'vitest'
import { SqliteAdapter } from './sqlite-adapter'
import { errorSignature, extractError, suggestAllowRule, summarizeInput } from './retro'

let store: SqliteAdapter
const DAY = 24 * 60 * 60 * 1000
const NOW = Date.now()
let tid = 0

async function ev(
  sessionId: string,
  hookName: string,
  timestamp: number,
  payload: Record<string, unknown> = {},
) {
  await store.insertEvent({ agentId: sessionId, sessionId, hookName, timestamp, payload })
}

/** Claude-style Pre/Post pair. */
async function call(
  sessionId: string,
  ts: number,
  tool: string,
  input: Record<string, unknown>,
  opts: { error?: string; tookMs?: number } = {},
) {
  const tool_use_id = `tu${++tid}`
  await ev(sessionId, 'PreToolUse', ts, { tool_name: tool, tool_input: input, tool_use_id })
  await ev(
    sessionId,
    opts.error ? 'PostToolUseFailure' : 'PostToolUse',
    ts + (opts.tookMs ?? 500),
    { tool_name: tool, tool_input: input, tool_use_id, ...(opts.error && { error: opts.error }) },
  )
}

async function session(id: string, projectId: number | null, ts: number) {
  await store.upsertSession(id, projectId, id, null, ts)
  await store.upsertAgent(id, id, null, null, null, null, 'claude-code')
}

beforeEach(() => {
  store = new SqliteAdapter(':memory:')
})

describe('payload helpers', () => {
  test('summarizeInput prefers the command / path', () => {
    expect(summarizeInput({ description: 'x', command: 'npm  test' })).toBe('npm test')
    expect(summarizeInput({ absolute_path: '/a.ts' })).toBe('/a.ts')
    expect(summarizeInput(null)).toBe('')
  })

  test('extractError reads every failure shape', () => {
    expect(extractError('PostToolUseFailure', { error: 'boom' })).toBe('boom')
    expect(extractError('AfterTool', { tool_response: { error: { message: 'nope' } } })).toBe(
      'nope',
    )
    expect(
      extractError('PostToolUse', {
        tool_response: { is_error: true, content: [{ type: 'text', text: 'bad' }] },
      }),
    ).toBe('bad')
    expect(extractError('AfterTool', { tool_response: { error: '' } })).toBeNull()
    expect(extractError('PostToolUse', { tool_response: { ok: true } })).toBeNull()
  })

  test('errorSignature groups variants of the same failure', () => {
    expect(errorSignature('Exit code 1: 3 tests failed\nstack')).toBe(
      errorSignature('Exit code 2: 17 tests failed\nother'),
    )
    expect(errorSignature(`Cannot find module 'foo'`)).toBe(
      errorSignature(`Cannot find module 'bar'`),
    )
  })

  test('suggestAllowRule keeps a useful command prefix', () => {
    expect(suggestAllowRule('Bash', { command: 'npm test -- auth' })).toBe('Bash(npm test:*)')
    expect(suggestAllowRule('Bash', { command: 'ls -la' })).toBe('Bash(ls:*)')
    expect(suggestAllowRule('WebFetch', { url: 'x' })).toBe('WebFetch')
  })
})

describe('getRetro', () => {
  test('single session: failures, loops, slow tools, permissions', async () => {
    const t = NOW - 60 * 60_000
    await session('s1', null, t)
    // Same failing build 4x within the loop window.
    for (let i = 0; i < 4; i++) {
      await call(
        's1',
        t + i * 10_000,
        'Bash',
        { command: 'npm run build' },
        {
          error: `error TS2345 at line ${i}`,
        },
      )
    }
    await call('s1', t + 60_000, 'Bash', { command: 'npm run e2e' }, { tookMs: 6 * 60_000 })
    await ev('s1', 'PermissionRequest', t + 70_000, {
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
    })
    await ev('s1', 'PermissionDenied', t + 80_000, {
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf dist' },
    })

    const r = await store.getRetro({ sessionId: 's1' })
    expect(r.metrics).toMatchObject({
      sessions: 1,
      toolCalls: 5,
      toolFailures: 4,
      loops: 1,
      permissionPrompts: 1,
      permissionDenials: 1,
      slowTools: 1,
    })
    expect(r.previous).toBeNull()
    const kinds = r.findings.map((f) => f.kind)
    expect(kinds).toEqual(
      expect.arrayContaining([
        'tool-failure',
        'loop',
        'slow-tool',
        'permission-prompt',
        'permission-denied',
      ]),
    )
    const failure = r.findings.find((f) => f.kind === 'tool-failure')!
    expect(failure).toMatchObject({ count: 4, severity: 'medium', tool: 'Bash' })
    expect(failure.examples[0]).toMatchObject({ sessionId: 's1', input: 'npm run build' })
    expect(r.findings.find((f) => f.kind === 'permission-prompt')!.title).toContain(
      'Bash(npm test:*)',
    )
    expect(r.prompt).toContain('# Agent improvement retro')
    expect(r.prompt).toContain('npm run build')
    expect(r.prompt).toContain('ask before editing')
  })

  test('window mode drops one-offs, spots cross-session patterns, and reports a trend', async () => {
    const p = await store.createProject('alpha', 'Alpha')
    // Previous window: 3 failures.
    await session('old', p, NOW - 10 * DAY)
    for (let i = 0; i < 3; i++) {
      await call('old', NOW - 10 * DAY + i * 1000, 'Bash', { command: 'pytest' }, { error: 'x' })
    }
    // Current window: the same missing-module failure in 3 sessions, plus a one-off.
    for (const id of ['a', 'b', 'c']) {
      await session(id, p, NOW - DAY)
      await call(
        id,
        NOW - DAY,
        'Bash',
        { command: 'node run.js' },
        {
          error: `Cannot find module '${id}'`,
        },
      )
      await call(id, NOW - DAY + 5000, 'Read', { file_path: `/${id}.ts` })
    }
    await call('a', NOW - DAY + 9000, 'Edit', { file_path: '/x' }, { error: 'one-off' })

    const r = await store.getRetro({ since: NOW - 7 * DAY, projectId: p })
    expect(r.metrics).toMatchObject({ sessions: 3, toolCalls: 7, toolFailures: 4 })
    expect(r.previous).toMatchObject({ sessions: 1, toolFailures: 3, failureRate: 1 })
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0]).toMatchObject({
      kind: 'tool-failure',
      sessions: 3,
      severity: 'high',
    })
    expect(r.prompt).toMatch(/Tool failure rate: 57\.1% \(previous period 100\.0% ↓\)/)
  })

  test('pairs Gemini tool calls without ids', async () => {
    await session('g', null, NOW - 1000)
    const input = { command: 'make' }
    await ev('g', 'BeforeTool', NOW - 1000, { tool_name: 'run_shell_command', tool_input: input })
    await ev('g', 'AfterTool', NOW - 500, {
      tool_name: 'run_shell_command',
      tool_input: input,
      tool_response: { error: 'make: *** No targets' },
    })
    const r = await store.getRetro({ sessionId: 'g' })
    expect(r.metrics.toolFailures).toBe(1)
    expect(r.findings[0].examples[0].error).toContain('No targets')
  })

  test('successful repeats are not retry loops', async () => {
    await session('tdd', null, NOW - 60_000)
    for (let i = 0; i < 5; i++) {
      await call('tdd', NOW - 60_000 + i * 1000, 'Bash', { command: 'npm test' })
    }
    const r = await store.getRetro({ sessionId: 'tdd' })
    expect(r.metrics.loops).toBe(0)
    expect(r.findings).toEqual([])
  })

  test('a clean scope says there is nothing to change', async () => {
    await session('ok', null, NOW - 1000)
    await call('ok', NOW - 1000, 'Read', { file_path: '/a' })
    const r = await store.getRetro({ sessionId: 'ok' })
    expect(r.findings).toEqual([])
    expect(r.prompt).toContain('Nothing to change')
  })
})
