import { describe, it, expect } from 'vitest'
import '../default/index'
import './index'
import { EventStore } from '../event-store'
import { geminiIconId, geminiSummary, geminiToolError } from './helpers'
import type { Agent, ParsedEvent } from '@/types'

const agent: Agent = {
  id: 'g1',
  name: null,
  description: null,
  agentClass: 'gemini',
  sessionId: 'g1',
  parentAgentId: null,
  status: 'active',
  eventCount: 0,
  firstEventAt: null,
  lastEventAt: null,
}

let id = 0
function raw(hookName: string, payload: Record<string, unknown> = {}): ParsedEvent {
  id++
  return { id, agentId: 'g1', hookName, timestamp: 1000 + id, payload }
}

function process(events: ParsedEvent[], dedup = true) {
  const store = new EventStore()
  store.setAgents([agent])
  return store.process(events, dedup, [])
}

describe('gemini helpers', () => {
  it('maps tools and hooks to icons', () => {
    expect(geminiIconId('BeforeTool', 'run_shell_command')).toBe('ToolBash')
    expect(geminiIconId('BeforeTool', 'mcp_github_list_prs')).toBe('ToolMcp')
    expect(geminiIconId('BeforeTool', 'something_new')).toBe('ToolDefault')
    expect(geminiIconId('BeforeAgent', null)).toBe('UserPromptSubmit')
    expect(geminiIconId('AfterModel', null)).toBe('Default')
  })

  it('summarizes the most useful argument', () => {
    expect(
      geminiSummary('BeforeTool', { tool_input: { absolute_path: '/a/b.ts', offset: 3 } }),
    ).toBe('/a/b.ts')
    expect(geminiSummary('BeforeAgent', { prompt: 'fix\n  the   bug' })).toBe('fix the bug')
    expect(geminiSummary('SessionEnd', { reason: 'exit' })).toBe('Session ended (exit)')
  })

  it('reads string and object errors', () => {
    expect(geminiToolError({ tool_response: { error: '' } })).toBeNull()
    expect(geminiToolError({ tool_response: { error: 'boom' } })).toBe('boom')
    expect(geminiToolError({ tool_response: { error: { message: 'nope' } } })).toBe('nope')
    expect(geminiToolError({})).toBeNull()
  })
})

describe('gemini processEvent', () => {
  it('folds AfterTool into its BeforeTool row', () => {
    const input = { command: 'npm test' }
    const events = process([
      raw('BeforeAgent', { prompt: 'run tests' }),
      raw('BeforeTool', { tool_name: 'run_shell_command', tool_input: input }),
      raw('AfterTool', {
        tool_name: 'run_shell_command',
        tool_input: { ...input },
        tool_response: { returnDisplay: 'ok' },
      }),
    ])
    const [prompt, before, after] = events
    expect(prompt).toMatchObject({ label: 'Prompt', summary: 'run tests' })
    expect(before).toMatchObject({
      label: 'Tool',
      toolName: 'run_shell_command',
      status: 'completed',
      displayEventStream: true,
      summary: 'npm test',
    })
    expect(after.displayEventStream).toBe(false)
    expect(after.groupId).toBe(before.groupId)
    expect(before.turnId).toBe(prompt.turnId)
  })

  it('marks failures on the visible row and surfaces the error', () => {
    const [before] = process([
      raw('BeforeTool', { tool_name: 'read_file', tool_input: { absolute_path: '/x' } }),
      raw('AfterTool', {
        tool_name: 'read_file',
        tool_input: { absolute_path: '/x' },
        tool_response: { error: 'File not found' },
      }),
    ])
    expect(before.status).toBe('failed')
    expect(before.summary).toBe('File not found')
  })

  it('leaves an unanswered BeforeTool running and pairs by input', () => {
    const events = process([
      raw('BeforeTool', { tool_name: 'read_file', tool_input: { absolute_path: '/a' } }),
      raw('BeforeTool', { tool_name: 'read_file', tool_input: { absolute_path: '/b' } }),
      raw('AfterTool', { tool_name: 'read_file', tool_input: { absolute_path: '/b' } }),
    ])
    expect(events[0].status).toBe('running')
    expect(events[1].status).toBe('completed')
    expect(events[2].groupId).toBe(events[1].groupId)
  })

  it('shows both rows with dedup off', () => {
    const events = process(
      [
        raw('BeforeTool', { tool_name: 'glob', tool_input: { pattern: '*.ts' } }),
        raw('AfterTool', { tool_name: 'glob', tool_input: { pattern: '*.ts' } }),
      ],
      false,
    )
    expect(events.every((e) => e.displayEventStream)).toBe(true)
  })
})
