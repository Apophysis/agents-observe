import { describe, it, expect, vi } from 'vitest'
import {
  buildRetroUrl,
  improveCommand,
  parseImproveArgs,
} from '../../../../hooks/scripts/lib/improve.mjs'

const config = { apiBaseUrl: 'http://127.0.0.1:4981/api', baseOrigin: 'http://127.0.0.1:4981' }

describe('parseImproveArgs', () => {
  it('parses retro flags', () => {
    expect(parseImproveArgs([])).toMatchObject({ sub: 'retro', session: null, days: null })
    expect(parseImproveArgs(['--project-of', 'abc', '--days', '30'])).toMatchObject({
      sub: 'retro',
      projectOf: 'abc',
      days: 30,
    })
  })

  it('parses subcommands', () => {
    expect(
      parseImproveArgs([
        'record',
        '--session',
        's1',
        '--title',
        'Stop retrying builds',
        '--kind',
        'claude-md-rule',
        '--finding',
        'f_0123456789',
      ]),
    ).toMatchObject({
      sub: 'record',
      session: 's1',
      title: 'Stop retrying builds',
      finding: 'f_0123456789',
    })
    expect(parseImproveArgs(['fixes', '--project', 'web'])).toMatchObject({
      sub: 'fixes',
      project: 'web',
    })
    expect(parseImproveArgs(['forget', '7'])).toMatchObject({ sub: 'forget', id: 7 })
    expect(parseImproveArgs(['digest', '--days', '7'])).toMatchObject({ sub: 'digest', days: 7 })
  })

  it('rejects bad input', () => {
    expect(parseImproveArgs(['--days', 'x']).error).toMatch(/positive/)
    expect(parseImproveArgs(['--session']).error).toMatch(/needs a value/)
    expect(parseImproveArgs(['--session', '--days']).error).toMatch(/needs a value/)
    expect(parseImproveArgs(['--bogus', '1']).error).toMatch(/Unknown option/)
    expect(parseImproveArgs(['record', '--title', 'x']).error).toMatch(/--session/)
    expect(parseImproveArgs(['record', '--session', 's']).error).toMatch(/--title/)
    expect(
      parseImproveArgs(['record', '--session', 's', '--title', 'x', '--finding', 'nope']).error,
    ).toMatch(/finding id/)
    expect(parseImproveArgs(['fixes', '--days', '3']).error).toMatch(/Unknown option/)
    expect(parseImproveArgs(['forget']).error).toMatch(/forget <id>/)
    expect(parseImproveArgs(['forget', 'x']).error).toMatch(/forget <id>/)
  })
})

describe('buildRetroUrl', () => {
  it('session scope ignores the window', () => {
    expect(buildRetroUrl(config.apiBaseUrl, { session: 's 1', days: 14 })).toBe(
      'http://127.0.0.1:4981/api/retro?format=md&session=s+1',
    )
  })

  it('project scopes carry the window (default 14 days)', () => {
    expect(buildRetroUrl(config.apiBaseUrl, { projectOf: 'abc', days: 7 })).toContain(
      'days=7&sameProjectAs=abc',
    )
    expect(buildRetroUrl(config.apiBaseUrl, { project: 'web', days: null })).toContain(
      'days=14&project=web',
    )
  })
})

describe('improveCommand', () => {
  function run(args, response) {
    const lines = []
    const get = vi.fn().mockResolvedValue(response)
    const post = vi.fn().mockResolvedValue(response)
    const request = vi.fn().mockResolvedValue(response)
    return improveCommand(args, config, {
      out: (l) => lines.push(l),
      get,
      post,
      request,
    }).then((code) => ({ code, out: lines.join('\n'), get, post, request }))
  }

  it('prints the markdown brief', async () => {
    const { code, out, get } = await run(['--session', 's1'], {
      status: 200,
      body: '# Agent improvement retro\n',
    })
    expect(code).toBe(0)
    expect(out).toBe('# Agent improvement retro')
    expect(get.mock.calls[0][0]).toContain('session=s1')
  })

  it('records a fix', async () => {
    const { code, out, post } = await run(
      ['record', '--session', 's1', '--title', 'Stop retrying', '--finding', 'f_0123456789'],
      { status: 201, body: { id: 4, title: 'Stop retrying', findingId: 'f_0123456789' } },
    )
    expect(code).toBe(0)
    expect(post.mock.calls[0][0]).toBe('http://127.0.0.1:4981/api/improvements')
    expect(post.mock.calls[0][1]).toMatchObject({
      sessionId: 's1',
      title: 'Stop retrying',
      kind: 'other',
      findingId: 'f_0123456789',
    })
    expect(out).toContain('Recorded fix #4: Stop retrying (targets f_0123456789)')
  })

  it('lists fixes with impact', async () => {
    const fix = {
      id: 2,
      kind: 'allow-rule',
      title: 'Allow npm test',
      appliedAt: Date.UTC(2026, 11, 3),
      measure: 'Permission prompts for Bash(npm test:*)',
      before: { count: 11, sessions: 6 },
      after: { count: 1, sessions: 5 },
      verdict: 'improved',
    }
    const { out, get } = await run(['fixes', '--project-of', 's1'], { status: 200, body: [fix] })
    expect(get.mock.calls[0][0]).toBe('http://127.0.0.1:4981/api/improvements?sameProjectAs=s1')
    expect(out).toContain('#2 [allow-rule] Allow npm test (applied 2026-12-03)')
    expect(out).toContain('11 in 6 sessions before → 1 in 5 sessions after — improved')
    expect((await run(['fixes'], { status: 200, body: [] })).out).toBe('No fixes recorded yet.')
  })

  it('forgets a fix and runs the digest', async () => {
    const forget = await run(['forget', '3'], { status: 200, body: { ok: true } })
    expect(forget.request.mock.calls[0][0]).toBe('http://127.0.0.1:4981/api/improvements/3')
    expect(forget.request.mock.calls[0][1].method).toBe('DELETE')

    const digest = await run(['digest'], {
      status: 200,
      body: {
        file: '/data/digests/digest-2026-12-22.md',
        sessions: 9,
        webhook: { status: 'failed', detail: 'HTTP 404' },
      },
    })
    expect(digest.post.mock.calls[0][0]).toBe('http://127.0.0.1:4981/api/digests/run')
    expect(digest.out).toContain(
      'Digest written to /data/digests/digest-2026-12-22.md (9 sessions)',
    )
    expect(digest.out).toContain('Webhook failed: HTTP 404')
  })

  it('explains an unreachable server and server errors', async () => {
    expect((await run([], { status: 0, body: null })).out).toContain('/observe start')
    const notFound = await run(['--session', 'x'], {
      status: 404,
      body: { error: { message: 'Session not found' } },
    })
    expect(notFound.code).toBe(1)
    expect(notFound.out).toBe('improve retro failed (404): Session not found')
  })

  it('prints usage on bad flags without calling the server', async () => {
    const { code, out, get } = await run(['--days', '0'], { status: 200, body: '' })
    expect(code).toBe(1)
    expect(out).toContain('Usage:')
    expect(get).not.toHaveBeenCalled()
  })
})
