import { Hono } from 'hono'
import type { EventStore } from '../storage/types'
import { parseSessionTranscripts } from '../transcript-parser'
import { cacheUsageFromStats, isLoadError, loadTranscript } from '../services/session-usage'

type Env = { Variables: { store: EventStore } }

const router = new Hono<Env>()

router.get('/sessions/:sessionId/transcript-stats', async (c) => {
  const sessionId = c.req.param('sessionId')
  const store = c.get('store')

  const load = await loadTranscript(store, sessionId)
  if (isLoadError(load)) {
    return c.json({ error: load.error, message: load.message }, load.status)
  }

  try {
    const stats = await parseSessionTranscripts(sessionId, store, load.resolved)
    // Piggyback: refresh the cached sidebar totals from this parse. Best
    // effort — a cache write failure must not fail the stats response.
    await cacheUsageFromStats(store, sessionId, stats, load).catch((err) =>
      console.error('[usage] cache from transcript-stats failed:', err),
    )
    return c.json(stats, 200)
  } catch (err: any) {
    if (err?.code === 'EACCES') {
      return c.json(
        {
          error: 'file_unreadable',
          message: `Transcript file exists but is not readable by the server process: ${err.message}`,
        },
        403,
      )
    }
    return c.json({ error: 'parse_error', message: err?.message ?? String(err) }, 500)
  }
})

export default router
