import { describe, test, expect, beforeEach } from 'vitest'
import { Hono } from 'hono'
import { SqliteAdapter } from '../storage/sqlite-adapter'
import type { EventStore } from '../storage/types'
import analyticsRouter from './analytics'

let store: SqliteAdapter
let app: Hono<{ Variables: { store: EventStore } }>

beforeEach(async () => {
  store = new SqliteAdapter(':memory:')
  app = new Hono<{ Variables: { store: EventStore } }>()
  app.use('*', async (c, next) => {
    c.set('store', store)
    await next()
  })
  app.route('/api', analyticsRouter)

  const p = await store.createProject('alpha', 'Alpha')
  await store.upsertSession('s1', p, 's1', null, Date.now())
  await store.upsertSession('s2', null, 's2', null, Date.now())
  for (const s of ['s1', 's2']) {
    await store.upsertAgent(s, s, null, null, null, null, 'claude-code')
    for (let i = 0; i < 2; i++) {
      await store.insertEvent({
        agentId: s,
        sessionId: s,
        hookName: 'PostToolUseFailure',
        timestamp: Date.now() - 1000 + i,
        payload: { tool_name: 'Bash', tool_input: { command: 'make' }, error: 'boom' },
      })
    }
  }
})

describe('GET /api/retro', () => {
  test('session scope', async () => {
    const res = await app.request('/api/retro?session=s1')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.scope.sessionId).toBe('s1')
    expect(body.metrics.toolFailures).toBe(2)
  })

  test('format=md returns the prompt as text', async () => {
    const res = await app.request('/api/retro?session=s1&format=md')
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(await res.text()).toContain('# Agent improvement retro')
  })

  test('project by slug, by sameProjectAs, and unassigned', async () => {
    const bySlug = await (await app.request('/api/retro?days=7&project=alpha')).json()
    expect(bySlug.metrics.sessions).toBe(1)
    const same = await (await app.request('/api/retro?days=7&sameProjectAs=s1')).json()
    expect(same.scope.projectId).toBe(bySlug.scope.projectId)
    const unassigned = await (await app.request('/api/retro?days=7&project=unassigned')).json()
    expect(unassigned.metrics.sessions).toBe(1)
    const all = await (await app.request('/api/retro?days=7')).json()
    expect(all.metrics.sessions).toBe(2)
    expect(all.previous).not.toBeNull()
  })

  test('errors', async () => {
    expect((await app.request('/api/retro?session=nope')).status).toBe(404)
    expect((await app.request('/api/retro?days=7&project=nope')).status).toBe(404)
    expect((await app.request('/api/retro?days=0')).status).toBe(400)
  })
})
