// app/server/src/routes/digests.ts
import { Hono } from 'hono'
import { join } from 'node:path'
import type { EventStore } from '../storage/types'
import { config } from '../config'
import { apiError } from '../errors'
import { listDigests, readDigest, readDigestState, runDigest } from '../services/digest'

type Env = { Variables: { store: EventStore } }

export const digestDir = () => join(config.dataDir, 'digests')

/** Where the digests live on the user's machine (the host side in docker). */
export function hostDigestDir(): string {
  // hostDbPath may be a Windows path inside a Linux container, so strip the
  // file name by hand instead of using path.dirname.
  return (
    config.hostDbPath.replace(/[\\/][^\\/]*$/, '') +
    (config.hostDbPath.includes('\\') ? '\\digests' : '/digests')
  )
}

const router = new Hono<Env>()

// GET /digests — schedule settings, last run, and saved digests.
router.get('/digests', async (c) => {
  const dir = digestDir()
  return c.json({
    intervalDays: config.digest.intervalDays,
    webhookConfigured: !!config.digest.webhookUrl,
    dir: hostDigestDir(),
    state: await readDigestState(dir),
    files: await listDigests(dir),
  })
})

// POST /digests/run[?days=N] — generate (and send) a digest now.
router.post('/digests/run', async (c) => {
  const daysRaw = c.req.query('days')
  const days = daysRaw === undefined ? config.digest.intervalDays || 7 : Number(daysRaw)
  if (!Number.isFinite(days) || days <= 0 || days > 365) {
    return apiError(c, 400, 'days must be between 1 and 365')
  }
  const run = await runDigest(c.get('store'), {
    dir: digestDir(),
    days,
    webhookUrl: config.digest.webhookUrl || undefined,
  })
  return c.json({ ...run, file: run.file.replace(digestDir(), hostDigestDir()) })
})

// GET /digests/:name — one saved digest as Markdown.
router.get('/digests/:name', async (c) => {
  const md = await readDigest(digestDir(), c.req.param('name'))
  if (md == null) return apiError(c, 404, 'Digest not found')
  return c.text(md, 200, { 'content-type': 'text/markdown; charset=utf-8' })
})

export default router
