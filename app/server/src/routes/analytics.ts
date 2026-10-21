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

export default router
