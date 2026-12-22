// app/server/src/routes/analytics.ts
import { Hono } from 'hono'
import type { EventStore } from '../storage/types'
import { apiError } from '../errors'

type Env = { Variables: { store: EventStore } }

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_DAYS = 365

const router = new Hono<Env>()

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

    let projectId: number | null | undefined
    const sameAs = c.req.query('sameProjectAs')
    const project = c.req.query('project')
    if (sameAs) {
      const session = await store.getSessionById(sameAs)
      if (!session) return apiError(c, 404, 'Session not found')
      projectId = session.project_id ?? null
    } else if (project === 'unassigned') {
      projectId = null
    } else if (project) {
      if (/^\d+$/.test(project)) {
        projectId = Number(project)
      } else {
        const row = await store.getProjectBySlug(project)
        if (!row) return apiError(c, 404, `Project not found: ${project}`)
        projectId = row.id
      }
    }
    result = await store.getRetro({ since: Date.now() - days * DAY_MS, projectId })
  }

  if (format === 'md') return c.text(result.prompt)
  return c.json(result)
})

export default router
