import { describe, test, expect, beforeEach, vi } from 'vitest'
import { writeFileSync, appendFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TranscriptStatsV2 } from '../transcript-parser'

const sharedTmpDir = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const path = require('node:path') as typeof import('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'session-usage-'))
})
const transcriptConfig = vi.hoisted(() => ({
  enabled: true,
  bases: [] as Array<{ agentClass: string; host: string; container: string }>,
  maxFileBytes: 100 * 1024 * 1024,
}))
vi.mock('../config', () => ({
  config: { transcriptStats: transcriptConfig, dataDir: sharedTmpDir },
}))

import { SqliteAdapter } from '../storage/sqlite-adapter'
import { getSessionUsage, summarizeUsage } from './session-usage'

function assistantLine(id: string, input: number, output: number) {
  return {
    type: 'assistant',
    uuid: `a-${id}`,
    parentUuid: 'u1',
    timestamp: '2026-05-22T00:00:01.000Z',
    isSidechain: false,
    message: {
      id,
      model: 'claude-opus-4-7',
      stop_reason: 'end_turn',
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      },
      content: [{ type: 'text', text: 'hi' }],
    },
  }
}

const userLine = {
  type: 'user',
  uuid: 'u1',
  parentUuid: null,
  promptId: 'p1',
  timestamp: '2026-05-22T00:00:00.000Z',
  message: { content: 'hi' },
}

function stats(over: Partial<TranscriptStatsV2['summary']>, subagents: any[] = []) {
  return {
    source: 'jsonl',
    summary: {
      totalCalls: 3,
      inputTotal: 1000,
      outputTotal: 100,
      cacheHitRate: 0,
      costTotalCents: 50,
      startedAt: null,
      durationMs: null,
      toolCalls: 0,
      filesRead: 0,
      filesEdited: 0,
      gitCommits: 0,
      toolStats: [],
      userPrompts: 1,
      ...over,
    },
    byModel: [],
    prompts: [],
    subagents,
    models: {},
    errors: [],
  } as TranscriptStatsV2
}

describe('summarizeUsage', () => {
  test('splits totals between the main agent and subagents', () => {
    const u = summarizeUsage(
      'sess',
      stats({}, [{ agentId: 'sub1', inputTokens: 300, outputTokens: 40, costCents: 20 }]),
      { mtimeMs: 1, size: 2 },
      99,
    )
    expect(u).toMatchObject({
      inputTokens: 1000,
      outputTokens: 100,
      costCents: 50,
      computedAt: 99,
      agents: {
        sess: { inputTokens: 700, outputTokens: 60, costCents: 30 },
        sub1: { inputTokens: 300, outputTokens: 40, costCents: 20 },
      },
    })
  })

  test('unknown pricing propagates as null cost', () => {
    const u = summarizeUsage(
      'sess',
      stats({ costTotalCents: null }, [
        { agentId: 'sub1', inputTokens: 1, outputTokens: 1, costCents: null },
      ]),
      { mtimeMs: 1, size: 2 },
    )
    expect(u.costCents).toBeNull()
    expect(u.agents.sess.costCents).toBeNull()
    expect(u.agents.sub1.costCents).toBeNull()
  })
})

describe('getSessionUsage', () => {
  let store: SqliteAdapter
  let transcript: string

  beforeEach(async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          anthropic: {
            models: {
              'claude-opus-4-7': {
                id: 'claude-opus-4-7',
                cost: { input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 },
              },
            },
          },
        }),
      }),
    )
    store = new SqliteAdapter(':memory:')
    const dir = mkdtempSync(join(tmpdir(), 'usage-fixture-'))
    transcript = join(dir, 'session.jsonl')
    writeFileSync(
      transcript,
      [userLine, assistantLine('m1', 100, 10)].map((l) => JSON.stringify(l)).join('\n') + '\n',
    )
    await store.upsertSession('sess', null, null, null, 1000, transcript)
    await store.upsertAgent('sess', 'sess', null, null, null, null, 'claude-code')
  })

  test('computes, caches on the session row, and reuses the cache', async () => {
    const first = await getSessionUsage(store, 'sess')
    expect(first).toMatchObject({ inputTokens: 100, outputTokens: 10 })
    const row = await store.getSessionById('sess')
    expect(JSON.parse(row.usage).inputTokens).toBe(100)

    const second = await getSessionUsage(store, 'sess')
    expect((second as any).computedAt).toBe((first as any).computedAt)
  })

  test('recomputes after the transcript grows', async () => {
    await getSessionUsage(store, 'sess')
    appendFileSync(transcript, JSON.stringify(assistantLine('m2', 50, 5)) + '\n')
    const after = await getSessionUsage(store, 'sess')
    expect(after).toMatchObject({ inputTokens: 150, outputTokens: 15 })
  })

  test('returns a load error when there is no transcript', async () => {
    await store.upsertSession('bare', null, null, null, 1000)
    expect(await getSessionUsage(store, 'bare')).toMatchObject({
      error: 'no_transcript',
      status: 404,
    })
  })

  test('returns null for agent classes without a parser', async () => {
    await store.upsertSession('gem', null, null, null, 1000, transcript)
    await store.upsertAgent('gem', 'gem', null, null, null, null, 'gemini')
    // Agents are linked to sessions through their events.
    await store.insertEvent({
      agentId: 'gem',
      sessionId: 'gem',
      hookName: 'SessionStart',
      timestamp: 1000,
      payload: {},
    })
    expect(await getSessionUsage(store, 'gem')).toBeNull()
    expect((await store.getSessionById('gem')).usage).toBeNull()
  })
})
