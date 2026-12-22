// Fix impact + cost-waste findings for the retro (see retro.ts).
import { describe, test, expect, beforeEach } from 'vitest'
import { SqliteAdapter } from './sqlite-adapter'
import { describeFix, findingId, stableStringify, EXPENSIVE_MODEL_RE } from './retro'

let store: SqliteAdapter
let projectId: number
const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const NOW = Date.now()
let tid = 0

const BUILD = { command: 'npm run build' }
const LOOP_ID = findingId('loop', `Bash|${stableStringify(BUILD)}`)

async function session(id: string, ts: number) {
  await store.upsertSession(id, projectId, id, null, ts)
  await store.upsertAgent(id, id, null, null, null, null, 'claude-code')
}

async function ev(sessionId: string, hookName: string, ts: number, payload = {}) {
  await store.insertEvent({ agentId: sessionId, sessionId, hookName, timestamp: ts, payload })
}

async function call(sessionId: string, ts: number, input: object, error?: string) {
  const tool_use_id = `tu${++tid}`
  await ev(sessionId, 'PreToolUse', ts, { tool_name: 'Bash', tool_input: input, tool_use_id })
  await ev(sessionId, error ? 'PostToolUseFailure' : 'PostToolUse', ts + 200, {
    tool_name: 'Bash',
    tool_input: input,
    tool_use_id,
    ...(error && { error }),
  })
}

/** A session that loops on the failing build `loops` times (3 failures each). */
async function buildSession(id: string, start: number, loops: number) {
  await session(id, start)
  await ev(id, 'UserPromptSubmit', start, { prompt: 'build it' })
  for (let l = 0; l < loops; l++) {
    for (let i = 0; i < 3; i++) {
      await call(id, start + l * 20 * 60_000 + i * 1000, BUILD, 'error TS2345')
    }
  }
  await call(id, start + HOUR, { command: 'ls' })
}

function usage(costCents: number, models: Record<string, { calls: number; costCents: number }>) {
  return {
    inputTokens: 1000,
    outputTokens: 100,
    costCents,
    computedAt: NOW,
    transcriptMtimeMs: 1,
    transcriptSize: 1,
    agents: {},
    models,
  }
}

beforeEach(async () => {
  store = new SqliteAdapter(':memory:')
  projectId = await store.createProject('alpha', 'Alpha')
})

describe('fix impact', () => {
  test('a targeted fix that worked: the loop dropped after it was applied', async () => {
    const appliedAt = NOW - 3 * DAY
    for (const [i, id] of ['b1', 'b2', 'b3'].entries()) {
      await buildSession(id, appliedAt - (i + 1) * 20 * HOUR, 1)
    }
    await buildSession('a1', appliedAt + 2 * HOUR, 1)
    await buildSession('a2', appliedAt + 20 * HOUR, 0)
    await buildSession('a3', appliedAt + 40 * HOUR, 0)

    await store.createImprovement({
      projectId,
      kind: 'claude-md-rule',
      title: 'Stop after two identical build failures',
      findingId: LOOP_ID,
      findingTitle: 'Retry loop: npm run build kept failing',
      appliedAt,
    })

    const r = await store.getRetro({ since: NOW - 7 * DAY, projectId })
    expect(r.fixes).toHaveLength(1)
    const fix = r.fixes[0]
    expect(fix.before).toMatchObject({ count: 9, sessions: 3 })
    expect(fix.after).toMatchObject({ count: 3, sessions: 3 })
    expect(fix.verdict).toBe('improved')
    expect(r.prompt).toContain('## Applied fixes and their impact')
    expect(r.prompt).toContain(
      'Retry loop: npm run build kept failing dropped from 9 in 3 sessions before to 3 in 3 sessions after — improved ✓',
    )

    // The loop still happened once after the fix → flagged for revision.
    const loop = r.findings.find((f) => f.id === LOOP_ID)!
    expect(loop.fixedBy).toMatchObject({ title: 'Stop after two identical build failures' })
    expect(r.prompt).toContain('revise that fix rather than adding a second one')
  })

  test('a fix that made no difference, one too recent, and an untargeted one', async () => {
    const appliedAt = NOW - 2 * DAY
    await buildSession('b1', appliedAt - 10 * HOUR, 1)
    await buildSession('b2', appliedAt - 30 * HOUR, 1)
    await buildSession('a1', appliedAt + 5 * HOUR, 1)
    await buildSession('a2', appliedAt + 25 * HOUR, 1)

    await store.createImprovement({
      projectId,
      kind: 'env-fix',
      title: 'Pinned TypeScript',
      findingId: LOOP_ID,
      appliedAt,
    })
    await store.createImprovement({
      projectId,
      kind: 'allow-rule',
      title: 'Allow npm test',
      appliedAt: NOW - HOUR,
    })
    await store.createImprovement({
      projectId,
      kind: 'other',
      title: 'General cleanup',
      appliedAt: appliedAt - HOUR,
    })

    const impacts = await store.listImprovementImpacts(projectId)
    const by = Object.fromEntries(impacts.map((f) => [f.title, f]))
    expect(by['Pinned TypeScript'].verdict).toBe('no-change')
    expect(by['Allow npm test'].verdict).toBe('too-early')
    expect(by['General cleanup'].measure).toBe('tool failures (all tools)')
    expect(describeFix(by['Allow npm test'])).toContain('too early to tell')
  })

  test('a fix recorded after every occurrence does not flag the finding as recurring', async () => {
    await buildSession('old', NOW - 2 * DAY, 1)
    await store.createImprovement({
      projectId,
      kind: 'claude-md-rule',
      title: 'Stop retrying',
      findingId: LOOP_ID,
      appliedAt: NOW - HOUR,
    })
    const r = await store.getRetro({ since: NOW - 7 * DAY, projectId })
    const loop = r.findings.find((f) => f.id === LOOP_ID)!
    expect(loop.lastSeenAt).toBeLessThan(NOW - HOUR)
    expect(loop.fixedBy).toBeUndefined()
    expect(r.prompt).not.toContain('revise that fix')
  })

  test('fixes are scoped to their project', async () => {
    const other = await store.createProject('beta', 'Beta')
    await store.createImprovement({ projectId: other, kind: 'other', title: 'beta fix' })
    expect(await store.listImprovementImpacts(projectId)).toEqual([])
    expect(await store.listImprovementImpacts(undefined)).toHaveLength(1)
  })
})

describe('cost waste', () => {
  test('prices failing retry loops from the session cost per tool call', async () => {
    await buildSession('s1', NOW - HOUR, 1) // 4 tool calls, 3 in the loop
    await store.setSessionUsage(
      's1',
      usage(200, { 'claude-sonnet-4-5': { calls: 9, costCents: 200 } }),
    )
    const r = await store.getRetro({ sessionId: 's1' })
    expect(r.metrics.wastedCostCents).toBe(150) // 200 / 4 calls × 3
    const loop = r.findings.find((f) => f.kind === 'loop')!
    expect(loop.costCents).toBe(150)
    expect(loop.severity).toBe('high')
    expect(r.prompt).toContain('Estimated cost of failing retry loops: ≈$1.50')
  })

  test('flags early auto-compaction only', async () => {
    const t = NOW - 2 * HOUR
    await session('c1', t)
    await ev('c1', 'UserPromptSubmit', t, { prompt: 'x' })
    await ev('c1', 'PreCompact', t + 5 * 60_000, { trigger: 'auto' }) // early
    await ev('c1', 'PreCompact', t + 10 * 60_000, { trigger: 'manual' }) // ignored
    await ev('c1', 'PreCompact', t + 45 * 60_000, { trigger: 'auto' }) // 40m later: fine
    await ev('c1', 'PreCompress', t + 50 * 60_000, { trigger: 'auto' }) // Gemini, 5m later: early
    const r = await store.getRetro({ sessionId: 'c1' })
    expect(r.metrics.earlyCompactions).toBe(2)
    const f = r.findings.find((x) => x.kind === 'early-compaction')!
    expect(f.count).toBe(2)
    expect(f.examples.map((e) => e.input)).toEqual([
      '5m after session start',
      '5m after the previous compaction',
    ])
  })

  test('flags a top-tier model on small sessions, not on big or cheap-model ones', async () => {
    const small = async (id: string, model: string, cost: number, calls = 3) => {
      await session(id, NOW - HOUR)
      await ev(id, 'UserPromptSubmit', NOW - HOUR, { prompt: 'rename a var' })
      for (let i = 0; i < calls; i++) await call(id, NOW - HOUR + i * 1000, { command: `ls ${i}` })
      await store.setSessionUsage(id, usage(cost, { [model]: { calls: 4, costCents: cost } }))
    }
    await small('opus1', 'claude-opus-4-1', 80)
    await small('opus2', 'claude-opus-4-1', 60)
    await small('opusCheap', 'claude-opus-4-1', 10) // too cheap to matter
    await small('opusBig', 'claude-opus-4-1', 900, 25) // real work
    await small('sonnet', 'claude-sonnet-4-5', 80)

    const r = await store.getRetro({ since: NOW - DAY, projectId })
    const f = r.findings.filter((x) => x.kind === 'expensive-model')
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({
      title: 'claude-opus-4-1 used for small sessions',
      count: 2,
      costCents: 140,
      severity: 'medium',
    })
    expect(f[0].examples[0].input).toMatch(/3 tool calls, 1 prompt, \$0\.(80|60)/)
    expect(r.metrics.costCents).toBe(1130)
  })

  test('expensive-model matcher', () => {
    for (const m of ['claude-opus-4-1', 'gpt-5', 'o3', 'gemini-2.5-pro']) {
      expect(EXPENSIVE_MODEL_RE.test(m)).toBe(true)
    }
    for (const m of [
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'gpt-5-mini',
      'o3-mini',
      'gemini-2.5-flash',
    ]) {
      expect(EXPENSIVE_MODEL_RE.test(m)).toBe(false)
    }
  })
})
