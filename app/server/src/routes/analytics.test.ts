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

describe('/api/improvements', () => {
  const post = (body: unknown) =>
    app.request('/api/improvements', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  test('records a fix against the session project and lists it with impact', async () => {
    const res = await post({
      title: 'Stop retrying make',
      kind: 'claude-md-rule',
      sessionId: 's1',
      findingId: 'f_0123456789',
      detail: 'Stop after two identical failures.',
    })
    expect(res.status).toBe(201)
    const created = await res.json()
    expect(created).toMatchObject({ kind: 'claude-md-rule', findingId: 'f_0123456789' })
    expect(created.projectId).toBeTypeOf('number')

    const list = await (await app.request('/api/improvements?sameProjectAs=s1')).json()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ title: 'Stop retrying make', verdict: 'too-early' })
    expect(await (await app.request('/api/improvements?project=unassigned')).json()).toEqual([])

    const del = await app.request(`/api/improvements/${created.id}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(
      (await app.request(`/api/improvements/${created.id}`, { method: 'DELETE' })).status,
    ).toBe(404)
  })

  test('validates input', async () => {
    expect((await post({ kind: 'other', sessionId: 's1' })).status).toBe(400)
    expect((await post({ title: 'x', kind: 'nope', sessionId: 's1' })).status).toBe(400)
    expect((await post({ title: 'x', findingId: 'bad', sessionId: 's1' })).status).toBe(400)
    expect((await post({ title: 'x' })).status).toBe(400)
    expect((await post({ title: 'x', sessionId: 'missing' })).status).toBe(404)
    expect((await post({ title: 'x', projectId: null })).status).toBe(201)
  })
})

describe('/api/improvements finding title lookup', () => {
  test('fills the finding title from the recent retro when only the id is sent', async () => {
    const retro = await (await app.request('/api/retro?days=7&project=alpha')).json()
    const finding = retro.findings[0]
    const res = await app.request('/api/improvements', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Fix make', sessionId: 's1', findingId: finding.id }),
    })
    expect((await res.json()).findingTitle).toBe(finding.title)
  })
})
