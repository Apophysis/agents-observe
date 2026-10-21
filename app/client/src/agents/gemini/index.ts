// Gemini CLI agent class registration. Pairs BeforeTool / AfterTool into one
// row (Gemini sends no tool-call id, so pairs are matched on tool name +
// input) and maps Gemini's lifecycle hooks onto existing icons and labels.

import { Sparkles } from 'lucide-react'
import { AgentRegistry } from '../registry'
import { DefaultEventDetail, DefaultDotTooltip } from '../default/index'
import { GeminiRowSummary } from './row-summary'
import { applyFilters } from '@/lib/filters/matcher'
import { passesAllFilter } from '@/lib/filters/all-filter'
import { stableStringify } from '@/lib/stable-stringify'
import type { RawEvent, EnrichedEvent, EventStatus, ProcessingContext } from '../types'
import {
  geminiIconId,
  geminiLabel,
  geminiSummary,
  geminiToolError,
  geminiToolName,
} from './helpers'

function deriveToolName(event: RawEvent): string | null {
  return geminiToolName(event.payload as Record<string, unknown>)
}

function deriveStatus(event: RawEvent, grouped: RawEvent[]): EventStatus | null {
  const p = event.payload as Record<string, unknown>
  if (event.hookName === 'BeforeTool') {
    const after = grouped.find((e) => e.hookName === 'AfterTool')
    if (!after) return 'running'
    return geminiToolError(after.payload as Record<string, unknown>) ? 'failed' : 'completed'
  }
  if (event.hookName === 'AfterTool') return geminiToolError(p) ? 'failed' : 'completed'
  return null
}

/** Pending-group key that matches an AfterTool to its BeforeTool. */
function pairKey(agentId: string, payload: Record<string, unknown>): string {
  return `gemini-tool:${agentId}:${String(payload.tool_name)}:${stableStringify(payload.tool_input ?? null)}`
}

export function processEvent(raw: RawEvent, ctx: ProcessingContext): { event: EnrichedEvent } {
  const payload = (raw.payload ?? {}) as Record<string, unknown>
  const hookName = raw.hookName
  const toolName = geminiToolName(payload)
  const dedup = ctx.dedupEnabled

  let turnId: string | null = null
  if (dedup) {
    turnId = ctx.getCurrentTurn(raw.agentId)
    if (hookName === 'BeforeAgent') {
      turnId = `turn-${raw.id}`
      ctx.setCurrentTurn(raw.agentId, turnId)
    } else if (hookName === 'AfterAgent' || hookName === 'SessionEnd') {
      ctx.clearCurrentTurn(raw.agentId)
    }
  }

  let groupId: string | null = null
  let status: EventStatus = 'completed'
  let display = true
  let summary = geminiSummary(hookName, payload)

  if (hookName === 'BeforeTool' && toolName) {
    groupId = `gemini-tool-${raw.id}`
    status = 'running'
    ctx.setPendingGroup(pairKey(raw.agentId, payload), groupId)
  } else if (hookName === 'AfterTool' && toolName) {
    const error = geminiToolError(payload)
    status = error ? 'failed' : 'completed'
    const key = pairKey(raw.agentId, payload)
    const pending = ctx.getPendingGroup(key)
    if (pending) {
      groupId = pending
      ctx.clearPendingGroup(key)
      const before = ctx.getGroupedEvents(pending).find((e) => e.hookName === 'BeforeTool')
      if (before) {
        const patch: Partial<EnrichedEvent> = {
          status,
          // Re-run filters against the merged payload so payload-matching
          // filters (e.g. Errors) see the result on the visible row.
          filters: applyFilters(
            {
              ...raw,
              id: before.id,
              hookName: before.hookName,
              payload: { ...before.payload, ...payload },
            },
            toolName,
            ctx.compiledFilters,
          ),
        }
        // A failure is more useful on the row than the call's arguments.
        if (error) patch.summary = summary
        ctx.updateEvent(before.id, patch)
        // With dedup on, the BeforeTool row stands in for the pair.
        if (dedup) display = false
      }
    }
    if (!error && !summary) summary = toolName
  }

  const passesAll = passesAllFilter(raw, toolName, ctx.compiledFilters)

  const enriched: EnrichedEvent = {
    id: raw.id,
    agentId: raw.agentId,
    hookName,
    timestamp: raw.timestamp,
    toolName,
    groupId,
    turnId,
    displayEventStream: passesAll && display,
    displayTimeline: passesAll && display,
    label: geminiLabel(hookName),
    labelTooltip: hookName,
    iconId: geminiIconId(hookName, toolName),
    dedupMode: dedup,
    status,
    filters: applyFilters(raw, toolName, ctx.compiledFilters),
    searchText: [hookName, toolName, summary].filter(Boolean).join(' ').toLowerCase().slice(0, 500),
    summary,
    payload,
  }

  return { event: enriched }
}

AgentRegistry.register({
  agentClass: 'gemini',
  displayName: 'gemini',
  Icon: Sparkles,
  processEvent,
  deriveToolName,
  deriveStatus,
  RowSummary: GeminiRowSummary,
  EventDetail: DefaultEventDetail,
  DotTooltip: DefaultDotTooltip,
})
