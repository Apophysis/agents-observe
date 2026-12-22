import { describe, test, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteAdapter } from '../storage/sqlite-adapter'
import {
  buildWebhookPayload,
  checkDigestDue,
  listDigests,
  readDigest,
  readDigestState,
  runDigest,
  scheduleDecision,
  toSlackText,
  webhookFlavor,
} from './digest'
import { parseIntervalDays } from '../config'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 22, 9, 0, 0)

let store: SqliteAdapter
let dir: string

async function failingSession(id: string, ts: number) {
  await store.upsertSession(id, null, id, null, ts)
  await store.upsertAgent(id, id, null, null, null, null, 'claude-code')
  for (let i = 0; i < 2; i++) {
    await store.insertEvent({
      agentId: id,
      sessionId: id,
      hookName: 'PostToolUseFailure',
      timestamp: ts + i * 1000,
      payload: { tool_name: 'Bash', tool_input: { command: 'make' }, error: 'make: *** Error 2' },
    })
  }
}

beforeEach(() => {
  store = new SqliteAdapter(':memory:')
  dir = mkdtempSync(join(tmpdir(), 'digest-'))
})

describe('scheduling', () => {
  test('scheduleDecision', () => {
    const empty = { lastRunAt: null, last: null }
    expect(scheduleDecision(empty, 0, NOW)).toBe('disabled')
    expect(scheduleDecision(empty, 7, NOW)).toBe('baseline')
    expect(scheduleDecision({ lastRunAt: NOW - 6 * DAY, last: null }, 7, NOW)).toBe('wait')
    expect(scheduleDecision({ lastRunAt: NOW - 7 * DAY, last: null }, 7, NOW)).toBe('run')
  })

  test('parseIntervalDays never turns the digest off by accident', () => {
    expect(parseIntervalDays(undefined)).toBe(7)
    expect(parseIntervalDays('')).toBe(7)
    expect(parseIntervalDays('weekly')).toBe(7)
    expect(parseIntervalDays('0')).toBe(0)
    expect(parseIntervalDays('1.5')).toBe(1.5)
    expect(parseIntervalDays('-3')).toBe(0)
  })

  test('first tick starts the clock; a due tick with activity writes the digest', async () => {
    const opts = { dir, intervalDays: 7 }
    expect(await checkDigestDue(store, { ...opts, now: NOW - 8 * DAY })).toBeNull()
    expect((await readDigestState(dir)).lastRunAt).toBe(NOW - 8 * DAY)
    expect(await listDigests(dir)).toEqual([])

    // Due, but nothing happened in the window → skipped, clock unchanged.
    expect(await checkDigestDue(store, { ...opts, now: NOW })).toBeNull()
    expect((await readDigestState(dir)).lastRunAt).toBe(NOW - 8 * DAY)

    await failingSession('s1', NOW - DAY)
    const run = await checkDigestDue(store, { ...opts, now: NOW })
    expect(run).toMatchObject({ name: 'digest-2026-12-22.md', sessions: 1 })
    expect(run!.webhook.status).toBe('skipped')
    expect((await readDigestState(dir)).lastRunAt).toBe(NOW)
    expect(await checkDigestDue(store, { ...opts, now: NOW + DAY })).toBeNull()
  })
})

describe('runDigest', () => {
  test('writes a readable markdown digest', async () => {
    await failingSession('s1', NOW - 2 * DAY)
    await failingSession('s2', NOW - DAY)
    const run = await runDigest(store, { dir, days: 7, now: NOW })
    const md = readFileSync(run.file, 'utf8')
    expect(md).toContain('# Agents Observe digest: Dec 15 – Dec 22')
    expect(md).toContain('| Tool failure rate |')
    expect(md).toContain('1. **[medium] Bash fails: make: \\*\\*\\* Error N** (4× in 2 sessions)')
    expect(md).toContain('/observe improve all 7')
    expect(await readDigest(dir, run.name)).toBe(md)
    expect(await readDigest(dir, '../secrets.md')).toBeNull()
  })

  test('posts to the webhook and records the outcome', async () => {
    await failingSession('s1', NOW - DAY)
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    const run = await runDigest(store, {
      dir,
      days: 7,
      now: NOW,
      webhookUrl: 'https://hooks.slack.com/services/T/B/x',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(run.webhook).toEqual({ status: 'sent' })
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body)
    expect(body.text.startsWith('*Agents Observe digest')).toBe(true)

    const failing = vi.fn().mockResolvedValue({ ok: false, status: 404 })
    const run2 = await runDigest(store, {
      dir,
      days: 7,
      now: NOW,
      webhookUrl: 'https://example.com/hook',
      fetchImpl: failing as unknown as typeof fetch,
    })
    expect(run2.webhook).toEqual({ status: 'failed', detail: 'HTTP 404' })
    expect((await readDigestState(dir)).last?.webhook.status).toBe('failed')
    expect(existsSync(run2.file)).toBe(true)
  })
})

describe('webhook payloads', () => {
  test('flavor detection', () => {
    expect(webhookFlavor('https://hooks.slack.com/services/a')).toBe('slack')
    expect(webhookFlavor('https://discord.com/api/webhooks/1/x')).toBe('discord')
    expect(webhookFlavor('https://discordapp.com/api/webhooks/1/x')).toBe('discord')
    expect(webhookFlavor('https://discord.com/channels/1')).toBe('generic')
    expect(webhookFlavor('https://hooks.zapier.com/x')).toBe('generic')
    expect(webhookFlavor('not a url')).toBe('generic')
  })

  test('slack text conversion', () => {
    expect(toSlackText('# Title\n- **bold** item')).toBe('*Title*\n- *bold* item')
  })

  test('discord truncates, generic carries structured data', async () => {
    const retro = await store.getRetro({ since: 0 })
    const run = { since: 0, until: NOW, generatedAt: NOW }
    const long = '# Digest\n' + 'x'.repeat(3000)
    const discord = buildWebhookPayload(
      'https://discord.com/api/webhooks/1/x',
      long,
      retro,
      run,
    ) as {
      content: string
    }
    expect(discord.content.length).toBeLessThanOrEqual(1990)
    const generic = buildWebhookPayload(
      'https://example.com/h',
      '# Digest\nbody',
      retro,
      run,
    ) as Record<string, unknown>
    expect(generic).toMatchObject({
      title: 'Digest',
      markdown: '# Digest\nbody',
      findings: [],
      fixes: [],
    })
  })
})
