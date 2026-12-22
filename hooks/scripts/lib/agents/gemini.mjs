// hooks/scripts/lib/agents/gemini.mjs
// Gemini CLI hook lib. Composes default.mjs and adapts Gemini's hook
// payload shape (https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md):
//
//   - Base fields: session_id, transcript_path, cwd, hook_event_name,
//     timestamp — the timestamp is an ISO 8601 STRING, not epoch ms, so
//     we convert it here (the default lib only honors numeric timestamps).
//   - No agent_id: Gemini has no subagents, so every event lands on the
//     session's root agent (the default lib falls back to session_id).
//   - Lifecycle names differ from Claude's: BeforeAgent is the prompt
//     submit, SessionEnd stops the session, Notification fires for tool
//     permission prompts.
//
// BeforeTool / AfterTool carry no tool-call id; the dashboard pairs them
// client-side by (tool_name, tool_input).

import { defaultLib } from './default.mjs'

/** Hooks that mean the user is back at the keyboard. */
const CLEARS_NOTIFICATION = new Set(['BeforeAgent'])
/** Hooks that mark the session as terminally stopped. */
const STOPS_SESSION = new Set(['SessionEnd'])

/**
 * Hook events worth registering in Gemini's settings.json. Deliberately
 * excludes BeforeModel / AfterModel / BeforeToolSelection: AfterModel fires
 * once per streamed chunk and would flood the dashboard.
 */
export const RECOMMENDED_HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'BeforeAgent',
  'AfterAgent',
  'BeforeTool',
  'AfterTool',
  'Notification',
  'PreCompress',
]

export function buildEnv(config) {
  return defaultLib.buildEnv(config)
}

/** Parse Gemini's ISO 8601 timestamp to epoch ms; undefined if unusable. */
export function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * Build the event envelope for a Gemini CLI hook payload.
 *
 * @param {object} config
 * @param {object} log
 * @param {object} payload Raw hook payload from Gemini CLI.
 * @returns {{ envelope: object, hookEvent: string, toolName: string }}
 */
export function buildHookEvent(config, log, payload) {
  const result = defaultLib.buildHookEvent(config, log, payload)
  result.envelope.agentClass = 'gemini'

  const ts = parseTimestamp(payload?.timestamp)
  if (ts !== undefined) result.envelope.timestamp = ts

  const flags = result.envelope.flags ?? {}
  const hookName = result.envelope.hookName
  if (CLEARS_NOTIFICATION.has(hookName)) flags.clearsNotification = true
  if (STOPS_SESSION.has(hookName)) flags.stopsSession = true
  if (hookName === 'SessionStart') flags.resolveProject = true

  if (Object.keys(flags).length > 0) result.envelope.flags = flags
  return result
}

/**
 * Gemini transcripts are a single JSON document rather than a jsonl
 * stream, and carry no slug or git branch — nothing to extract yet.
 */
export function getSessionInfo() {
  return null
}
