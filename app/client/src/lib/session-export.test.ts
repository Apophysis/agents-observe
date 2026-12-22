import { describe, it, expect } from 'vitest'
import {
  buildSessionExport,
  exportFileName,
  escapeHtml,
  formatOffset,
  formatDuration,
  type SessionExportInput,
} from './session-export'
import type { Agent, ParsedEvent } from '@/types'
import type { EnrichedEvent } from '@/agents/types'

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0)

function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: 'sess-1',
    name: null,
    description: null,
    agentType: null,
    agentClass: 'claude-code',
    sessionId: 'sess-1',
    parentAgentId: null,
    status: 'stopped',
    eventCount: 2,
    firstEventAt: T0,
    lastEventAt: T0 + 65_000,
    ...over,
  }
}

function raw(id: number, offsetMs: number, hookName: string, payload = {}): ParsedEvent {
  return { id, agentId: 'sess-1', hookName, timestamp: T0 + offsetMs, payload }
}

function enriched(r: ParsedEvent, over: Partial<EnrichedEvent> = {}): EnrichedEvent {
  return {
    id: r.id,
    agentId: r.agentId,
    hookName: r.hookName,
    timestamp: r.timestamp,
    toolName: null,
    status: 'completed',
    groupId: null,
    turnId: null,
    displayEventStream: true,
    displayTimeline: true,
    label: r.hookName,
    labelTooltip: null,
    iconId: 'Default',
    filters: { primary: [], secondary: [] },
    searchText: '',
    dedupMode: true,
    summary: '',
    payload: r.payload,
    ...over,
  }
}

function makeInput(): SessionExportInput {
  const r1 = raw(1, 0, 'UserPromptSubmit', { prompt: 'fix | the bug' })
  const r2 = raw(2, 65_000, 'PreToolUse', { tool_name: 'Bash' })
  const r3 = raw(3, 66_000, 'PostToolUse', { tool_name: 'Bash' })
  return {
    session: {
      id: 'sess-1234567890',
      slug: 'brave <otter>',
      startedAt: T0,
      stoppedAt: T0 + 70_000,
      projectName: 'demo',
    },
    agents: [agent()],
    rawEvents: [r1, r2, r3],
    events: [
      enriched(r1, { label: 'Prompt', summary: 'fix | the bug' }),
      enriched(r2, { label: 'Tool', toolName: 'Bash', status: 'failed', summary: 'ls\n-la' }),
      // Dedup-merged Post rows are hidden from the stream and the report.
      enriched(r3, { displayEventStream: false, toolName: 'Bash' }),
    ],
    exportedAt: T0 + 100_000,
  }
}

describe('formatOffset / formatDuration', () => {
  it('formats offsets from session start', () => {
    expect(formatOffset(0)).toBe('+00:00')
    expect(formatOffset(65_000)).toBe('+01:05')
    expect(formatOffset(3_725_000)).toBe('+1:02:05')
    expect(formatOffset(-5)).toBe('+00:00')
  })

  it('formats durations', () => {
    expect(formatDuration(null)).toBe('—')
    expect(formatDuration(42_000)).toBe('42s')
    expect(formatDuration(125_000)).toBe('2m 5s')
    expect(formatDuration(3_900_000)).toBe('1h 5m')
  })
})

describe('exportFileName', () => {
  it('slugifies the session name', () => {
    expect(exportFileName(makeInput(), 'md')).toBe('session-brave-otter.md')
  })

  it('falls back to the short id', () => {
    const input = makeInput()
    input.session.slug = null
    expect(exportFileName(input, 'json')).toBe('session-sess-123.json')
  })
})

describe('buildSessionExport', () => {
  it('json is lossless and re-parseable', () => {
    const doc = JSON.parse(buildSessionExport(makeInput(), 'json'))
    expect(doc.format).toBe('agents-observe.session-export')
    expect(doc.events).toHaveLength(3)
    expect(doc.events[0].payload.prompt).toBe('fix | the bug')
    expect(doc.agents[0]).toMatchObject({ id: 'sess-1', agentClass: 'claude-code' })
  })

  it('markdown escapes table pipes and newlines and skips hidden rows', () => {
    const md = buildSessionExport(makeInput(), 'md')
    expect(md).toContain('# Session: brave <otter>')
    expect(md).toContain('- **Duration:** 1m 6s')
    expect(md).toContain('| Bash | 1 |')
    expect(md).toContain('fix \\| the bug')
    expect(md).toContain('| +01:05 | main | Tool | Bash | failed | ls -la |')
    // Two visible rows only (the Post row is merged into the Pre).
    expect(md.split('\n').filter((l) => l.startsWith('| +'))).toHaveLength(2)
  })

  it('html escapes user content', () => {
    const html = buildSessionExport(makeInput(), 'html')
    expect(html.startsWith('<!doctype html>')).toBe(true)
    expect(html).toContain('brave &lt;otter&gt;')
    expect(html).not.toContain('<otter>')
    expect(html).toContain('class="failed"')
  })

  it('escapeHtml covers quotes', () => {
    expect(escapeHtml(`"a" & 'b'`)).toBe('&quot;a&quot; &amp; &#39;b&#39;')
  })
})
