// app/server/src/services/digest.ts
//
// Scheduled retro digest: every N days, a human-readable summary of the
// last N days (top recurring problems, how the metrics moved, whether
// applied fixes worked, what it cost) is written to <dataDir>/digests and,
// when a webhook is configured, POSTed to it — Slack and Discord payloads
// by host, generic JSON otherwise (pipe that into email via any
// webhook-to-email service).
//
// The server only runs while agents do (it auto-stops when idle), so the
// schedule is catch-up: an hourly check sends the digest once it is due,
// at the next startup if a week passed while the server was down.

import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { EventStore } from '../storage/types'
import type { RetroResult } from '../storage/retro'
import { describeFix, shortDate } from '../storage/retro'

const DAY_MS = 24 * 60 * 60 * 1000
const STATE_FILE = '.state.json'
const NAME_RE = /^digest-\d{4}-\d{2}-\d{2}\.md$/
const WEBHOOK_TIMEOUT_MS = 10_000
const TOP_FINDINGS = 8

export interface WebhookOutcome {
  status: 'sent' | 'failed' | 'skipped'
  detail?: string
}

export interface DigestRun {
  name: string
  file: string
  generatedAt: number
  since: number
  until: number
  sessions: number
  webhook: WebhookOutcome
}

export interface DigestState {
  /** Last time a digest was generated — or, on a fresh install, when the schedule started. */
  lastRunAt: number | null
  last: DigestRun | null
}

export function isDigestName(name: string): boolean {
  return NAME_RE.test(name)
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** Escape Markdown emphasis characters in free text (error messages, commands). */
function escapeMd(s: string): string {
  return s.replace(/([\\*_`[\]])/g, '\\$1')
}

function cents(c: number): string {
  return `$${(c / 100).toFixed(2)}`
}

function pct(r: number | null): string {
  return r == null ? '—' : `${(r * 100).toFixed(1)}%`
}

/** Trend cell: lower is better for every problem metric in the digest. */
function trend(cur: number | null, prev: number | null): string {
  if (cur == null || prev == null || cur === prev) return '→'
  return cur < prev ? '↓ better' : '↑ worse'
}

export function buildDigestMarkdown(retro: RetroResult, since: number, until: number): string {
  const m = retro.metrics
  const p = retro.previous
  const out: string[] = []
  out.push(`# Agents Observe digest: ${shortDate(since)} – ${shortDate(until)}`, '')
  out.push(
    `${m.sessions} session${m.sessions === 1 ? '' : 's'}, ${m.toolCalls} tool calls${
      m.costCents != null ? `, ${cents(m.costCents)} known cost` : ''
    }.`,
    '',
  )

  out.push('## How things moved', '')
  out.push('| Metric | This period | Previous | Trend |', '| --- | ---: | ---: | --- |')
  const row = (
    label: string,
    cur: number | null,
    prev: number | null,
    fmt = (v: number | null) => String(v ?? '—'),
  ) =>
    out.push(`| ${label} | ${fmt(cur)} | ${p ? fmt(prev) : '—'} | ${p ? trend(cur, prev) : ''} |`)
  row('Tool failure rate', m.failureRate, p?.failureRate ?? null, pct)
  row('Retry loops', m.loops, p?.loops ?? null)
  row('Permission prompts', m.permissionPrompts, p?.permissionPrompts ?? null)
  row('Permission denials', m.permissionDenials, p?.permissionDenials ?? null)
  row('Early auto-compactions', m.earlyCompactions, p?.earlyCompactions ?? null)
  row('Loop cost (est.)', m.wastedCostCents, p?.wastedCostCents ?? null, (v) =>
    v == null ? '—' : `≈${cents(v)}`,
  )
  out.push('')

  if (retro.fixes.length > 0) {
    out.push('## Did the fixes work?', '')
    for (const f of retro.fixes) out.push(`- ${describeFix(f)}`)
    out.push('')
  }

  out.push('## Top recurring problems', '')
  if (retro.findings.length === 0) {
    out.push('None. Nothing needs fixing right now.', '')
  } else {
    retro.findings.slice(0, TOP_FINDINGS).forEach((f, i) => {
      const extras = [`${f.count}× in ${f.sessions} session${f.sessions === 1 ? '' : 's'}`]
      if (f.costCents != null && f.costCents > 0) extras.push(`≈${cents(f.costCents)}`)
      if (f.fixedBy)
        extras.push(`still happening after the fix of ${shortDate(f.fixedBy.appliedAt)}`)
      out.push(`${i + 1}. **[${f.severity}] ${escapeMd(f.title)}** (${extras.join(' · ')})`)
    })
    if (retro.findings.length > TOP_FINDINGS) {
      out.push(`…and ${retro.findings.length - TOP_FINDINGS} more.`)
    }
    out.push('')
  }

  const days = Math.max(1, Math.round((until - since) / DAY_MS))
  out.push(
    '## Next step',
    '',
    `Run \`/observe improve all ${days}\` in Claude Code to turn these into fixes (it asks before editing), or open the Improve button on the dashboard's Analytics page.`,
    '',
  )
  return out.join('\n')
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

/** Markdown → Slack mrkdwn: headings and **bold** become *bold*. */
export function toSlackText(md: string): string {
  return md
    .split('\n')
    .map((line) => {
      const h = line.match(/^#{1,6}\s+(.*)$/)
      if (h) return `*${h[1]}*`
      return line.replace(/\*\*(.+?)\*\*/g, '*$1*')
    })
    .join('\n')
}

export type WebhookFlavor = 'slack' | 'discord' | 'generic'

export function webhookFlavor(url: string): WebhookFlavor {
  try {
    const u = new URL(url)
    if (u.hostname === 'hooks.slack.com') return 'slack'
    if (/(^|\.)discord(app)?\.com$/.test(u.hostname) && u.pathname.startsWith('/api/webhooks/')) {
      return 'discord'
    }
  } catch {
    // fall through — invalid URLs fail at send time
  }
  return 'generic'
}

export function buildWebhookPayload(
  url: string,
  markdown: string,
  retro: RetroResult,
  run: Pick<DigestRun, 'since' | 'until' | 'generatedAt'>,
): unknown {
  const flavor = webhookFlavor(url)
  if (flavor === 'slack') return { text: toSlackText(markdown) }
  if (flavor === 'discord') {
    // Discord caps message content at 2000 characters.
    return { content: markdown.length > 1990 ? markdown.slice(0, 1989) + '…' : markdown }
  }
  return {
    title: markdown.split('\n')[0].replace(/^#\s*/, ''),
    generatedAt: run.generatedAt,
    period: { since: run.since, until: run.until },
    markdown,
    metrics: retro.metrics,
    previous: retro.previous,
    findings: retro.findings.slice(0, 10).map((f) => ({
      id: f.id,
      kind: f.kind,
      severity: f.severity,
      title: f.title,
      count: f.count,
      sessions: f.sessions,
      costCents: f.costCents ?? null,
    })),
    fixes: retro.fixes.map((f) => ({
      id: f.id,
      title: f.title,
      kind: f.kind,
      appliedAt: f.appliedAt,
      verdict: f.verdict,
      before: f.before,
      after: f.after,
    })),
  }
}

async function sendWebhook(
  url: string,
  payload: unknown,
  fetchImpl: typeof fetch,
): Promise<WebhookOutcome> {
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    })
    if (res.ok) return { status: 'sent' }
    return { status: 'failed', detail: `HTTP ${res.status}` }
  } catch (err) {
    return { status: 'failed', detail: err instanceof Error ? err.message : String(err) }
  }
}

// ---------------------------------------------------------------------------
// Files + state
// ---------------------------------------------------------------------------

export async function readDigestState(dir: string): Promise<DigestState> {
  try {
    const raw = JSON.parse(await fs.readFile(join(dir, STATE_FILE), 'utf8')) as DigestState
    return { lastRunAt: raw.lastRunAt ?? null, last: raw.last ?? null }
  } catch {
    return { lastRunAt: null, last: null }
  }
}

async function writeDigestState(dir: string, state: DigestState) {
  await fs.mkdir(dir, { recursive: true })
  const tmp = join(dir, `${STATE_FILE}.${process.pid}.tmp`)
  await fs.writeFile(tmp, JSON.stringify(state, null, 2))
  await fs.rename(tmp, join(dir, STATE_FILE))
}

export async function listDigests(
  dir: string,
): Promise<{ name: string; size: number; modifiedAt: number }[]> {
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch {
    return []
  }
  const files = await Promise.all(
    names.filter(isDigestName).map(async (name) => {
      const st = await fs.stat(join(dir, name))
      return { name, size: st.size, modifiedAt: st.mtimeMs }
    }),
  )
  return files.sort((a, b) => b.name.localeCompare(a.name))
}

export async function readDigest(dir: string, name: string): Promise<string | null> {
  if (!isDigestName(name)) return null
  try {
    return await fs.readFile(join(dir, name), 'utf8')
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Run + schedule
// ---------------------------------------------------------------------------

export interface DigestOptions {
  dir: string
  days: number
  webhookUrl?: string
  now?: number
  fetchImpl?: typeof fetch
}

/** Generate a digest now: write the file, send the webhook, update state. */
export async function runDigest(store: EventStore, opts: DigestOptions): Promise<DigestRun> {
  const until = opts.now ?? Date.now()
  const since = until - opts.days * DAY_MS
  const retro = await store.getRetro({ since, until })
  const markdown = buildDigestMarkdown(retro, since, until)

  const name = `digest-${new Date(until).toISOString().slice(0, 10)}.md`
  await fs.mkdir(opts.dir, { recursive: true })
  const file = join(opts.dir, name)
  await fs.writeFile(file, markdown)

  const base = { name, file, generatedAt: until, since, until, sessions: retro.metrics.sessions }
  const webhook: WebhookOutcome = opts.webhookUrl
    ? await sendWebhook(
        opts.webhookUrl,
        buildWebhookPayload(opts.webhookUrl, markdown, retro, base),
        opts.fetchImpl ?? fetch,
      )
    : { status: 'skipped' }

  const run: DigestRun = { ...base, webhook }
  await writeDigestState(opts.dir, { lastRunAt: until, last: run })
  return run
}

export type ScheduleDecision = 'run' | 'baseline' | 'wait' | 'disabled'

/** Pure scheduling rule — see checkDigestDue. */
export function scheduleDecision(
  state: DigestState,
  intervalDays: number,
  now: number,
): ScheduleDecision {
  if (intervalDays <= 0) return 'disabled'
  // Fresh install: start the clock instead of sending a digest of one session.
  if (state.lastRunAt == null) return 'baseline'
  return now - state.lastRunAt >= intervalDays * DAY_MS ? 'run' : 'wait'
}

/**
 * One scheduler tick. Sends the digest when due and there was activity in
 * the window; an empty window is skipped without moving the clock, so the
 * next tick tries again.
 */
export async function checkDigestDue(
  store: EventStore,
  opts: Omit<DigestOptions, 'days'> & { intervalDays: number },
): Promise<DigestRun | null> {
  const now = opts.now ?? Date.now()
  const state = await readDigestState(opts.dir)
  const decision = scheduleDecision(state, opts.intervalDays, now)
  if (decision === 'baseline') {
    await writeDigestState(opts.dir, { lastRunAt: now, last: null })
    return null
  }
  if (decision !== 'run') return null
  const days = opts.intervalDays
  const probe = await store.getAnalytics({ since: now - days * DAY_MS })
  if (probe.totals.sessions === 0) return null
  return runDigest(store, { ...opts, days, now })
}

/** Start the hourly catch-up check. Returns a stop function. */
export function startDigestScheduler(
  store: EventStore,
  opts: Omit<DigestOptions, 'days'> & { intervalDays: number },
): () => void {
  let running = false
  const tick = () => {
    if (running) return
    running = true
    checkDigestDue(store, { ...opts, now: undefined })
      .then((run) => {
        if (!run) return
        console.log(
          `[digest] wrote ${run.file}${run.webhook.status === 'skipped' ? '' : ` (webhook: ${run.webhook.status}${run.webhook.detail ? `, ${run.webhook.detail}` : ''})`}`,
        )
      })
      .catch((err) => console.error('[digest] scheduled run failed:', err))
      .finally(() => {
        running = false
      })
  }
  // Give startup a minute (orphan repair, first events) before the first check.
  const first = setTimeout(tick, 60_000)
  const hourly = setInterval(tick, 60 * 60_000)
  first.unref?.()
  hourly.unref?.()
  return () => {
    clearTimeout(first)
    clearInterval(hourly)
  }
}
