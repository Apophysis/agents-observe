import { describe, it, expect, vi } from 'vitest'
import {
  buildRetroUrl,
  improveCommand,
  parseImproveArgs,
} from '../../../../hooks/scripts/lib/improve.mjs'

const config = { apiBaseUrl: 'http://127.0.0.1:4981/api', baseOrigin: 'http://127.0.0.1:4981' }

describe('parseImproveArgs', () => {
  it('parses flags with defaults', () => {
    expect(parseImproveArgs([])).toEqual({
      session: null,
      projectOf: null,
      project: null,
      days: 14,
    })
    expect(parseImproveArgs(['--project-of', 'abc', '--days', '30'])).toMatchObject({
      projectOf: 'abc',
      days: 30,
    })
  })

  it('rejects bad input', () => {
    expect(parseImproveArgs(['--days', 'x']).error).toMatch(/positive/)
    expect(parseImproveArgs(['--session']).error).toMatch(/needs a value/)
    expect(parseImproveArgs(['--session', '--days']).error).toMatch(/needs a value/)
    expect(parseImproveArgs(['--bogus', '1']).error).toMatch(/Unknown option/)
  })
})

describe('buildRetroUrl', () => {
  it('session scope ignores the window', () => {
    expect(buildRetroUrl(config.apiBaseUrl, { session: 's 1', days: 14 })).toBe(
      'http://127.0.0.1:4981/api/retro?format=md&session=s+1',
    )
  })

  it('project scopes carry the window', () => {
    expect(buildRetroUrl(config.apiBaseUrl, { projectOf: 'abc', days: 7 })).toContain(
      'days=7&sameProjectAs=abc',
    )
    expect(buildRetroUrl(config.apiBaseUrl, { project: 'web', days: 14 })).toContain(
      'days=14&project=web',
    )
  })
})

describe('improveCommand', () => {
  function run(args, response) {
    const lines = []
    const get = vi.fn().mockResolvedValue(response)
    return improveCommand(args, config, { out: (l) => lines.push(l), get }).then((code) => ({
      code,
      out: lines.join('\n'),
      get,
    }))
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

  it('explains an unreachable server and server errors', async () => {
    expect((await run([], { status: 0, body: null })).out).toContain('/observe start')
    const notFound = await run(['--session', 'x'], {
      status: 404,
      body: { error: { message: 'Session not found' } },
    })
    expect(notFound.code).toBe(1)
    expect(notFound.out).toBe('Retro failed (404): Session not found')
  })

  it('prints usage on bad flags without calling the server', async () => {
    const { code, out, get } = await run(['--days', '0'], { status: 200, body: '' })
    expect(code).toBe(1)
    expect(out).toContain('Usage: improve')
    expect(get).not.toHaveBeenCalled()
  })
})
