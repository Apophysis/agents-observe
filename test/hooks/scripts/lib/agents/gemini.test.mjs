import { describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

import {
  buildHookEvent,
  getSessionInfo,
  parseTimestamp,
  RECOMMENDED_HOOK_EVENTS,
} from '../../../../../hooks/scripts/lib/agents/gemini.mjs'

function makeLog() {
  return { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn() }
}

const base = {
  session_id: 'gem-sess-1',
  transcript_path: '/home/u/.gemini/tmp/abc/chats/session.json',
  cwd: '/work/repo',
  timestamp: '2026-10-21T12:00:00.000Z',
}

describe('gemini.parseTimestamp', () => {
  it('parses ISO strings and passes numbers through', () => {
    expect(parseTimestamp('2026-10-21T12:00:00.000Z')).toBe(Date.UTC(2026, 9, 21, 12))
    expect(parseTimestamp(1234)).toBe(1234)
  })

  it('returns undefined for junk', () => {
    expect(parseTimestamp('not a date')).toBeUndefined()
    expect(parseTimestamp(undefined)).toBeUndefined()
    expect(parseTimestamp('')).toBeUndefined()
  })
})

describe('gemini.buildHookEvent', () => {
  it('tags the envelope and converts the ISO timestamp', () => {
    const { envelope, hookEvent, toolName } = buildHookEvent({}, makeLog(), {
      ...base,
      hook_event_name: 'BeforeTool',
      tool_name: 'run_shell_command',
      tool_input: { command: 'ls' },
    })
    expect(envelope.agentClass).toBe('gemini')
    expect(envelope.sessionId).toBe('gem-sess-1')
    // No subagents in Gemini — events land on the root agent.
    expect(envelope.agentId).toBe('gem-sess-1')
    expect(envelope.timestamp).toBe(Date.UTC(2026, 9, 21, 12))
    expect(envelope._meta.session.transcriptPath).toBe(base.transcript_path)
    expect(envelope.flags).toBeUndefined()
    expect(hookEvent).toBe('BeforeTool')
    expect(toolName).toBe('run_shell_command')
  })

  it('maps lifecycle hooks to session flags', () => {
    const flagsFor = (hook) =>
      buildHookEvent({}, makeLog(), { ...base, hook_event_name: hook }).envelope.flags
    expect(flagsFor('BeforeAgent')).toEqual({ clearsNotification: true })
    expect(flagsFor('SessionEnd')).toEqual({ stopsSession: true })
    expect(flagsFor('SessionStart')).toEqual({ resolveProject: true })
    // Tool-permission prompts arrive as Notification — the default bell event.
    expect(flagsFor('Notification')).toEqual({ startsNotification: true })
  })

  it('omits the timestamp when Gemini sends none', () => {
    const { timestamp: _t, ...noTs } = base
    const { envelope } = buildHookEvent({}, makeLog(), { ...noTs, hook_event_name: 'AfterAgent' })
    expect(envelope.timestamp).toBeUndefined()
  })

  it('never recommends the per-chunk model hooks', () => {
    expect(RECOMMENDED_HOOK_EVENTS).not.toContain('AfterModel')
    expect(RECOMMENDED_HOOK_EVENTS).toContain('BeforeTool')
  })

  it('getSessionInfo is a no-op', () => {
    expect(getSessionInfo()).toBeNull()
  })
})

describe('gemini-hook.sh', () => {
  it('prints exactly an empty JSON object on stdout', () => {
    const script = join(__dirname, '../../../../../hooks/scripts/gemini-hook.sh')
    const out = execFileSync('bash', [script], {
      input: '',
      // Point the backgrounded CLI at a dead port so the test never posts anywhere.
      env: { ...process.env, AGENTS_OBSERVE_API_BASE_URL: 'http://127.0.0.1:9/api' },
    })
    expect(out.toString()).toBe('{}\n')
  })
})
