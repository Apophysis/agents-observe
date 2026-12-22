// app/server/src/services/session-usage.ts
//
// Compact per-session token / cost totals, cached on `sessions.usage` so
// the sidebar and scope bar can show them without re-parsing transcripts.
// Built from the same transcript-stats parse as the Session Stats tab; the
// cache is keyed on the main transcript's mtime + size, so it's recomputed
// only after the transcript changes.

import { promises as fs } from 'node:fs'
import type { EventStore } from '../storage/types'
import { config } from '../config'
import { resolveTranscriptPath } from './transcript-path'
import { parseSessionTranscripts, type TranscriptStatsV2 } from '../transcript-parser'

export interface UsageTotals {
  /** Bundled input: fresh + cache read + cache write. */
  inputTokens: number
  outputTokens: number
  /** null when any model in the bundle has unknown pricing. */
  costCents: number | null
}

export interface SessionUsage extends UsageTotals {
  computedAt: number
  transcriptMtimeMs: number
  transcriptSize: number
  /** Per agent id. The main agent's id is the session id. */
  agents: Record<string, UsageTotals>
  /** Per model: API calls and cost. Absent on caches written before it existed. */
  models?: Record<string, { calls: number; costCents: number | null }>
}

export type TranscriptLoadError = {
  error: 'disabled' | 'no_transcript' | 'file_not_found' | 'file_unreadable' | 'file_too_large'
  status: 403 | 404 | 413
  message: string
}

export type TranscriptLoad = { resolved: string; mtimeMs: number; size: number }

/**
 * Locate and stat a session's main transcript, applying the feature flag
 * and size cap. Shared by the transcript-stats and usage routes.
 */
export async function loadTranscript(
  store: EventStore,
  sessionId: string,
): Promise<TranscriptLoad | TranscriptLoadError> {
  if (!config.transcriptStats.enabled) {
    return {
      error: 'disabled',
      status: 404,
      message:
        'Transcript parsing is disabled. Unset AGENTS_OBSERVE_TRANSCRIPT_STATS (or remove the =0 override) on the server to re-enable.',
    }
  }
  const hostPath = await store.getSessionTranscriptPath(sessionId)
  if (!hostPath) {
    return { error: 'no_transcript', status: 404, message: 'No transcript path found for session.' }
  }
  const resolved = resolveTranscriptPath(hostPath, config.transcriptStats.bases)

  let stat
  try {
    stat = await fs.stat(resolved)
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return { error: 'file_not_found', status: 404, message: 'Transcript file not found.' }
    }
    if (err?.code === 'EACCES') {
      return {
        error: 'file_unreadable',
        status: 403,
        message: `Transcript file exists but is not readable by the server process: ${err.message}`,
      }
    }
    throw err
  }

  if (stat.size > config.transcriptStats.maxFileBytes) {
    return {
      error: 'file_too_large',
      status: 413,
      message: `Transcript file exceeds the ${Math.round(
        config.transcriptStats.maxFileBytes / 1024 / 1024,
      )} MB safety cap.`,
    }
  }
  return { resolved, mtimeMs: stat.mtimeMs, size: stat.size }
}

export function isLoadError(r: TranscriptLoad | TranscriptLoadError): r is TranscriptLoadError {
  return 'error' in r
}

/** Reduce a full transcript-stats result to per-session + per-agent totals. */
export function summarizeUsage(
  sessionId: string,
  stats: TranscriptStatsV2,
  file: { mtimeMs: number; size: number },
  now = Date.now(),
): SessionUsage {
  const total: UsageTotals = {
    inputTokens: stats.summary.inputTotal,
    outputTokens: stats.summary.outputTotal,
    costCents: stats.summary.costTotalCents,
  }

  // Summary totals include every subagent; the main agent is the rest.
  const agents: Record<string, UsageTotals> = {}
  const main: UsageTotals = { ...total }
  for (const s of stats.subagents) {
    const prev = agents[s.agentId]
    agents[s.agentId] = {
      inputTokens: (prev?.inputTokens ?? 0) + s.inputTokens,
      outputTokens: (prev?.outputTokens ?? 0) + s.outputTokens,
      costCents:
        s.costCents == null || (prev && prev.costCents == null)
          ? null
          : (prev?.costCents ?? 0) + s.costCents,
    }
    main.inputTokens -= s.inputTokens
    main.outputTokens -= s.outputTokens
    main.costCents =
      main.costCents == null || s.costCents == null ? null : main.costCents - s.costCents
  }
  agents[sessionId] = {
    inputTokens: Math.max(0, main.inputTokens),
    outputTokens: Math.max(0, main.outputTokens),
    costCents: main.costCents == null ? null : Math.max(0, main.costCents),
  }

  return {
    ...total,
    computedAt: now,
    transcriptMtimeMs: file.mtimeMs,
    transcriptSize: file.size,
    agents,
    models: Object.fromEntries(
      stats.byModel.map((m) => [m.model, { calls: m.calls, costCents: m.costCents }]),
    ),
  }
}

/** Store a usage summary derived from an already-parsed stats result. */
export async function cacheUsageFromStats(
  store: EventStore,
  sessionId: string,
  stats: TranscriptStatsV2,
  file: { mtimeMs: number; size: number },
): Promise<SessionUsage | null> {
  // An unsupported agent class parses to all-zero stats with an error —
  // don't cache that as a real "0 tokens" answer.
  if (stats.summary.totalCalls === 0 && stats.errors.some((e) => e.scope === 'main')) return null
  const usage = summarizeUsage(sessionId, stats, file)
  await store.setSessionUsage(sessionId, usage)
  return usage
}

function parseCached(raw: unknown): SessionUsage | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    return JSON.parse(raw) as SessionUsage
  } catch {
    return null
  }
}

/**
 * Return the session's usage, recomputing only when the transcript changed
 * since the cached value. Returns a load error when no transcript is
 * available, or `null` when the agent class has no transcript parser.
 */
export async function getSessionUsage(
  store: EventStore,
  sessionId: string,
): Promise<SessionUsage | TranscriptLoadError | null> {
  const load = await loadTranscript(store, sessionId)
  if (isLoadError(load)) return load

  const session = await store.getSessionById(sessionId)
  const cached = parseCached(session?.usage)
  if (
    cached &&
    cached.models !== undefined &&
    cached.transcriptMtimeMs === load.mtimeMs &&
    cached.transcriptSize === load.size
  ) {
    return cached
  }
  const stats = await parseSessionTranscripts(sessionId, store, load.resolved)
  return cacheUsageFromStats(store, sessionId, stats, load)
}

/**
 * Fire-and-forget refresh after a session stops, so the sidebar shows final
 * totals without anyone opening the session. Never throws.
 */
export function refreshSessionUsageInBackground(
  store: EventStore,
  sessionId: string,
  onUpdated: (usage: SessionUsage) => void,
): void {
  // Let the agent finish flushing its transcript before reading it.
  setTimeout(() => {
    getSessionUsage(store, sessionId)
      .then((usage) => {
        if (usage && !('error' in usage)) onUpdated(usage)
      })
      .catch((err) => console.error('[usage] background refresh failed:', err))
  }, 1500).unref?.()
}
