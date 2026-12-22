// app/server/src/routes/analytics.ts
import { Hono } from 'hono'
import type { EventStore } from '../storage/types'
import { apiError } from '../errors'
import { IMPROVEMENT_KINDS, type ImprovementKind } from '../storage/improvements'

type Env = { Variables: { store: EventStore } }

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_DAYS = 365

const router = new Hono<Env>()

type ProjectScope = { projectId: number | null | undefined } | { error: string; status: 404 }

/**
 * Shared project scoping for /retro and /improvements:
 * `sameProjectAs=<sessionId>` (that session's project), `project=<id|slug|unassigned>`,
 * or neither (every project → undefined).
 */
async function resolveProjectScope(
  store: EventStore,
  sameAs: string | undefined,
  project: string | undefined,
): Promise<ProjectScope> {
  if (sameAs) {
    const session = await store.getSessionById(sameAs)
    if (!session) return { error: 'Session not found', status: 404 }
    return { projectId: session.project_id ?? null }
  }
  if (project === 'unassigned') return { projectId: null }
  if (project) {
    if (/^\d+$/.test(project)) return { projectId: Number(project) }
    const row = await store.getProjectBySlug(project)
    if (!row) return { error: `Project not found: ${project}`, status: 404 }
    return { projectId: row.id }
  }
  return { projectId: undefined }
}

// GET /analytics?days=7&projectId=<id|unassigned>&tz=<minutes east of UTC>
router.get('/analytics', async (c) => {
  const store = c.get('store')

  const daysRaw = c.req.query('days')
  const days = daysRaw === undefined ? 7 : Number(daysRaw)
  if (!Number.isFinite(days) || days <= 0 || days > MAX_DAYS) {
    return apiError(c, 400, `days must be between 1 and ${MAX_DAYS}`)
  }

  let projectId: number | null | undefined
  const projectRaw = c.req.query('projectId')
  if (projectRaw === 'unassigned') {
    projectId = null
  } else if (projectRaw !== undefined && projectRaw !== '') {
    projectId = Number(projectRaw)
    if (!Number.isInteger(projectId)) return apiError(c, 400, 'projectId must be an integer')
  }

  const tzRaw = c.req.query('tz')
  const tzOffsetMinutes = tzRaw === undefined ? 0 : Number(tzRaw)
  if (!Number.isFinite(tzOffsetMinutes) || Math.abs(tzOffsetMinutes) > 14 * 60) {
    return apiError(c, 400, 'tz must be a UTC offset in minutes')
  }

  const result = await store.getAnalytics({
    since: Date.now() - days * DAY_MS,
    projectId,
    tzOffsetMinutes,
  })
  return c.json(result)
})

// GET /retro?session=<id>                      — one session
// GET /retro?days=14[&project=<id|slug|unassigned>] — a window, with trend
// GET /retro?days=14&sameProjectAs=<sessionId>  — the window, scoped to that
//                                                  session's project
// `format=md` returns just the Markdown prompt (used by `/observe improve`).
router.get('/retro', async (c) => {
  const store = c.get('store')
  const format = c.req.query('format')
  const sessionId = c.req.query('session')

  let result
  if (sessionId) {
    const session = await store.getSessionById(sessionId)
    if (!session) return apiError(c, 404, 'Session not found')
    result = await store.getRetro({ sessionId })
  } else {
    const daysRaw = c.req.query('days')
    const days = daysRaw === undefined ? 14 : Number(daysRaw)
    if (!Number.isFinite(days) || days <= 0 || days > MAX_DAYS) {
      return apiError(c, 400, `days must be between 1 and ${MAX_DAYS}`)
    }

    const scope = await resolveProjectScope(
      store,
      c.req.query('sameProjectAs'),
      c.req.query('project'),
    )
    if ('error' in scope) return apiError(c, scope.status, scope.error)
    const projectId = scope.projectId
    result = await store.getRetro({ since: Date.now() - days * DAY_MS, projectId })
  }

  if (format === 'md') return c.text(result.prompt)
  return c.json(result)
})

// GET /improvements[?sameProjectAs=<sessionId>|project=<id|slug|unassigned>]
// Recorded fixes with their measured before/after impact.
router.get('/improvements', async (c) => {
  const store = c.get('store')
  const scope = await resolveProjectScope(
    store,
    c.req.query('sameProjectAs'),
    c.req.query('project'),
  )
  if ('error' in scope) return apiError(c, scope.status, scope.error)
  return c.json(await store.listImprovementImpacts(scope.projectId))
})

// POST /improvements — record an applied fix.
// Body: { title, kind, detail?, findingId?, findingTitle?, sessionId?,
//         projectId? (number | null), appliedAt? }
// The project comes from `projectId` when given, else from `sessionId`.
router.post('/improvements', async (c) => {
  const store = c.get('store')
  let body: Record<string, unknown>
  try {
    body = (await c.req.json()) as Record<string, unknown>
  } catch {
    return apiError(c, 400, 'Invalid JSON body')
  }
  const str = (v: unknown, max: number) =>
    typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null

  const title = str(body.title, 200)
  if (!title) return apiError(c, 400, 'title is required')
  const kind = (str(body.kind, 40) ?? 'other') as ImprovementKind
  if (!IMPROVEMENT_KINDS.includes(kind)) {
    return apiError(c, 400, `kind must be one of: ${IMPROVEMENT_KINDS.join(', ')}`)
  }
  const findingId = str(body.findingId, 40)
  if (findingId && !/^f_[0-9a-f]{10}$/.test(findingId)) {
    return apiError(c, 400, 'findingId must look like f_0123456789')
  }
  const sessionId = str(body.sessionId, 200)

  let projectId: number | null
  if (typeof body.projectId === 'number' && Number.isInteger(body.projectId)) {
    projectId = body.projectId
  } else if (body.projectId === null) {
    projectId = null
  } else if (sessionId) {
    const session = await store.getSessionById(sessionId)
    if (!session) return apiError(c, 404, 'Session not found')
    projectId = session.project_id ?? null
  } else {
    return apiError(c, 400, 'Provide projectId or sessionId')
  }

  let appliedAt: number | undefined
  if (body.appliedAt !== undefined) {
    if (typeof body.appliedAt !== 'number' || !Number.isFinite(body.appliedAt)) {
      return apiError(c, 400, 'appliedAt must be epoch milliseconds')
    }
    appliedAt = body.appliedAt
  }

  // Recorded from the CLI with just a finding id: look its title up in the
  // project's recent retro so later reports stay readable.
  let findingTitle = str(body.findingTitle, 300)
  if (findingId && !findingTitle) {
    const recent = await store.getRetro({ since: Date.now() - 30 * DAY_MS, projectId })
    findingTitle = recent.findings.find((f) => f.id === findingId)?.title ?? null
  }

  const created = await store.createImprovement({
    projectId,
    kind,
    title,
    detail: str(body.detail, 4000),
    findingId,
    findingTitle,
    sessionId,
    appliedAt,
  })
  return c.json(created, 201)
})

// DELETE /improvements/:id
router.delete('/improvements/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id)) return apiError(c, 400, 'Invalid id')
  const deleted = await c.get('store').deleteImprovement(id)
  if (!deleted) return apiError(c, 404, 'Improvement not found')
  return c.json({ ok: true })
})

export default router
