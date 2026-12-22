import { describe, it, expect, vi, afterEach } from 'vitest'
import { PassThrough } from 'node:stream'
import { createServer } from 'node:http'
import {
  __testing,
  hookAutostartCommand,
  hookCommand,
  hookSyncCommand,
} from '../../../../hooks/scripts/lib/hooks.mjs'

// Never start a real container from a unit test.
vi.mock('../../../../hooks/scripts/lib/docker.mjs', () => ({
  startServer: () => new Promise(() => {}),
}))

const { stripLargeImageData } = __testing

function makeImagePayload(dataLen) {
  return {
    tool_response: [
      { type: 'text', text: 'Took a screenshot.' },
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: 'A'.repeat(dataLen),
        },
      },
    ],
  }
}

describe('stripLargeImageData', () => {
  it('replaces image data over the threshold with [REDACTED]', () => {
    const payload = makeImagePayload(5000)
    stripLargeImageData(payload, 2000)
    expect(payload.tool_response[1].source.data).toBe('[REDACTED]')
    // text items are untouched
    expect(payload.tool_response[0].text).toBe('Took a screenshot.')
  })

  it('leaves small image data verbatim', () => {
    const payload = makeImagePayload(500)
    stripLargeImageData(payload, 2000)
    expect(payload.tool_response[1].source.data).toBe('A'.repeat(500))
  })

  it('leaves data exactly at the threshold verbatim', () => {
    const payload = makeImagePayload(2000)
    stripLargeImageData(payload, 2000)
    expect(payload.tool_response[1].source.data).toBe('A'.repeat(2000))
  })

  it('does nothing when maxChars is 0 (redaction disabled)', () => {
    const payload = makeImagePayload(100000)
    stripLargeImageData(payload, 0)
    expect(payload.tool_response[1].source.data).toBe('A'.repeat(100000))
  })

  it('does nothing when maxChars is unset', () => {
    const payload = makeImagePayload(100000)
    stripLargeImageData(payload, undefined)
    expect(payload.tool_response[1].source.data).toBe('A'.repeat(100000))
  })

  it('handles payloads with no tool_response', () => {
    const payload = { tool_name: 'Bash', tool_input: { command: 'ls' } }
    expect(() => stripLargeImageData(payload, 2000)).not.toThrow()
  })

  it('handles tool_response that is not an array (Bash-style object)', () => {
    const payload = { tool_response: { stdout: 'hello', stderr: '' } }
    expect(() => stripLargeImageData(payload, 2000)).not.toThrow()
    expect(payload.tool_response).toEqual({ stdout: 'hello', stderr: '' })
  })

  it('skips non-image items in the response array', () => {
    const payload = {
      tool_response: [{ type: 'text', text: 'hi' }, { type: 'unknown', some: 'thing' }, null],
    }
    expect(() => stripLargeImageData(payload, 2000)).not.toThrow()
    expect(payload.tool_response[0].text).toBe('hi')
  })

  it('skips image items whose source is not base64', () => {
    const payload = {
      tool_response: [
        {
          type: 'image',
          source: { type: 'url', url: 'https://example.com/big.png' },
        },
      ],
    }
    stripLargeImageData(payload, 2000)
    expect(payload.tool_response[0].source.url).toBe('https://example.com/big.png')
  })

  it('redacts multiple oversized images in the same response', () => {
    const payload = {
      tool_response: [
        { type: 'image', source: { type: 'base64', data: 'A'.repeat(3000) } },
        { type: 'image', source: { type: 'base64', data: 'B'.repeat(4000) } },
      ],
    }
    stripLargeImageData(payload, 2000)
    expect(payload.tool_response[0].source.data).toBe('[REDACTED]')
    expect(payload.tool_response[1].source.data).toBe('[REDACTED]')
  })

  it('handles null payload without throwing', () => {
    expect(() => stripLargeImageData(null, 2000)).not.toThrow()
    expect(() => stripLargeImageData(undefined, 2000)).not.toThrow()
  })
})

describe('hook logging', () => {
  const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')
  const realConsole = { ...console }

  afterEach(() => {
    Object.defineProperty(process, 'stdin', realStdin)
    Object.assign(console, realConsole) // hook-sync mutes the console
    vi.restoreAllMocks()
  })

  /** Run a hook command on `input`; returns everything logged at any level. */
  async function runHook(command, input) {
    let posted
    const gotPost = new Promise((resolve) => (posted = resolve))
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.end('{"ok":true}')
        posted()
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    const lines = []
    const add = (msg) => lines.push(String(msg))
    const log = { error: add, warn: add, info: add, debug: add, trace: add }
    const stdin = new PassThrough()
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true })
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const config = {
      apiBaseUrl: `${origin}/api`,
      baseOrigin: origin,
      allowedCallbacks: new Set(),
      agentClass: 'claude-code',
    }
    try {
      const done = command(config, log)
      stdin.end(input)
      await done
      if (input.startsWith('{"')) await gotPost
      else
        await vi.waitFor(() => expect(lines.join()).toContain('Failed to parse'), { timeout: 2000 })
      return lines.join('\n')
    } finally {
      server.close()
    }
  }

  const fakeSecret = () => ['sk', 'fake', Math.random().toString(36).slice(2)].join('-')

  it.each([
    ['hook', hookCommand],
    ['hook-sync', hookSyncCommand],
  ])('%s never logs payload text', async (_name, command) => {
    const secret = fakeSecret()
    const input = JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 's1',
      tool_name: 'Bash',
      tool_input: { command: secret },
    })
    const logged = await runHook(command, input)
    expect(logged).toContain('PreToolUse')
    if (command === hookCommand) expect(logged).toContain(`length=${input.length}`)
    expect(logged).not.toContain(secret)
  })

  it.each([
    ['hook', hookCommand],
    ['hook-sync', hookSyncCommand],
  ])('%s does not quote input that is not valid JSON', async (_name, command) => {
    const input = fakeSecret().slice(0, 12)
    const logged = await runHook(command, input)
    expect(logged).toContain('Failed to parse hook payload')
    expect(logged).not.toContain(input)
  })

  it('hook-autostart retries on the port that answered, not the preferred port', async () => {
    let posts = 0
    const server = createServer((req, res) => {
      req.resume()
      if (req.method === 'POST' && ++posts === 1) return req.socket.destroy()
      res.end('{"ok":true}')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    const stdin = new PassThrough()
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true })
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const noop = () => {}
    const log = { error: noop, warn: noop, info: noop, debug: noop, trace: noop }
    const config = {
      apiBaseUrl: `${origin}/api`,
      baseOrigin: origin,
      serverPort: '1',
      hookStartupTimeout: 2000,
      allowedCallbacks: new Set(),
      agentClass: 'claude-code',
    }
    try {
      const done = hookAutostartCommand(config, log)
      stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1' }))
      await done
      expect(posts).toBe(2)
      expect(write.mock.calls.at(-1)[0]).toContain(origin)
    } finally {
      server.close()
    }
  })

  it('hook-autostart never shows credentials from a custom API URL', async () => {
    const password = fakeSecret()
    const stdin = new PassThrough()
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true })
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const lines = []
    const add = (msg) => lines.push(String(msg))
    const log = { error: add, warn: add, info: add, debug: add, trace: add }
    const config = {
      apiBaseUrl: `http://user:${password}@127.0.0.1:1/api`,
      baseOrigin: 'http://127.0.0.1:1',
      hasCustomApiUrl: true,
      allowedCallbacks: new Set(),
      agentClass: 'claude-code',
    }
    const done = hookAutostartCommand(config, log)
    stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1' }))
    await done
    const shown = write.mock.calls.map(([s]) => s).join('\n')
    expect(shown).toContain('unreachable at http://127.0.0.1:1/api.')
    expect(shown).not.toContain(password)
    expect(lines.join('\n')).toContain('http://127.0.0.1:1/api/events')
    expect(lines.join('\n')).not.toContain(password)
  })
})
