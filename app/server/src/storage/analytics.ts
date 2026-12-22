// app/server/src/storage/analytics.ts
//
// Cross-session aggregate queries backing the dashboard's Analytics view.
// Read-only reporting: unlike the ingest path (which never branches on
// payload shape — see the three-layer contract spec), analytics has to
// look at hook names and a couple of well-known payload fields to count
// tool calls and failures. The hook-name sets below cover Claude Code,
// Codex (same names as Claude), and Gemini CLI (BeforeTool / AfterTool).

import type Database from 'better-sqlite3'

/** Hooks that mark the START of a tool call (one per call). */
export const TOOL_CALL_HOOKS = ['PreToolUse', 'BeforeTool'] as const
/** Hooks that carry a tool RESULT (success or failure). */
export const TOOL_RESULT_HOOKS = ['PostToolUse', 'PostToolUseFailure', 'AfterTool'] as const
/** Hooks that mark a user prompt. */
export const PROMPT_HOOKS = ['UserPromptSubmit', 'BeforeAgent'] as const
/** Hooks that mark a denied permission. */
export const PERMISSION_DENIED_HOOKS = ['PermissionDenied'] as const

export interface AnalyticsQuery {
  /** Inclusive lower bound (epoch ms) on event timestamps / session activity. */
  since: number
  /** Restrict to one project. `null` = unassigned sessions only. Omit for all. */
  projectId?: number | null
  /** Minutes EAST of UTC for day/hour bucketing (e.g. +120 for CEST, -300 for EST). */
  tzOffsetMinutes?: number
}

export interface AnalyticsResult {
  since: number
  totals: {
    sessions: number
    events: number
    agents: number
    prompts: number
    toolCalls: number
    toolFailures: number
    permissionDenials: number
    avgSessionMs: number | null
    medianSessionMs: number | null
  }
  daily: {
    day: string
    sessions: number
    events: number
    toolCalls: number
    toolFailures: number
  }[]
  hourly: { hour: number; events: number }[]
  tools: { tool: string; calls: number; failures: number }[]
  projects: {
    projectId: number | null
    name: string
    slug: string | null
    sessions: number
    events: number
    toolFailures: number
  }[]
  agentClasses: { agentClass: string; sessions: number }[]
  longestSessions: {
    id: string
    slug: string | null
    projectName: string | null
    startedAt: number
    durationMs: number
    events: number
  }[]
}

const placeholders = (n: number) => Array(n).fill('?').join(', ')

/** SQL boolean: a result-hook row that represents a failed tool call. */
const FAILURE_EXPR = `(
  e.hook_name = 'PostToolUseFailure'
  OR (
    e.hook_name IN (${TOOL_RESULT_HOOKS.map((h) => `'${h}'`).join(', ')})
    AND (
      json_extract(e.payload, '$.tool_response.is_error') = 1
      OR COALESCE(json_extract(e.payload, '$.tool_response.error'), '') NOT IN ('', 0)
      OR COALESCE(json_extract(e.payload, '$.error'), '') NOT IN ('', 0)
    )
  )
)`

const TOOL_CALL_IN = `e.hook_name IN (${TOOL_CALL_HOOKS.map((h) => `'${h}'`).join(', ')})`

export function queryAnalytics(db: Database.Database, q: AnalyticsQuery): AnalyticsResult {
  const tzMs = Math.round((q.tzOffsetMinutes ?? 0) * 60_000)

  // Project scoping shared by every query. `s` is always the sessions alias.
  let projectClause = ''
  const projectParams: unknown[] = []
  if (q.projectId === null) {
    projectClause = 'AND s.project_id IS NULL'
  } else if (q.projectId !== undefined) {
    projectClause = 'AND s.project_id = ?'
    projectParams.push(q.projectId)
  }

  // Events in window, joined to their session for project scoping.
  const eventsFrom = `FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE e.timestamp >= ? ${projectClause}`
  const eventParams = [q.since, ...projectParams]

  // ---- Totals ----------------------------------------------------------------
  const totalsRow = db
    .prepare(
      `SELECT
        COUNT(*) AS events,
        COUNT(DISTINCT e.session_id) AS sessions,
        COUNT(DISTINCT e.agent_id) AS agents,
        SUM(CASE WHEN e.hook_name IN (${placeholders(PROMPT_HOOKS.length)}) THEN 1 ELSE 0 END) AS prompts,
        SUM(CASE WHEN ${TOOL_CALL_IN} THEN 1 ELSE 0 END) AS tool_calls,
        SUM(CASE WHEN ${FAILURE_EXPR} THEN 1 ELSE 0 END) AS tool_failures,
        SUM(CASE WHEN e.hook_name IN (${placeholders(PERMISSION_DENIED_HOOKS.length)}) THEN 1 ELSE 0 END) AS permission_denials
      ${eventsFrom}`,
    )
    .get(...PROMPT_HOOKS, ...PERMISSION_DENIED_HOOKS, ...eventParams) as Record<
    string,
    number | null
  >

  // Session durations — first→last event per session within the window.
  const durationRows = db
    .prepare(
      `SELECT e.session_id AS id, MAX(e.timestamp) - MIN(e.timestamp) AS duration_ms
      ${eventsFrom}
      GROUP BY e.session_id`,
    )
    .all(...eventParams) as { id: string; duration_ms: number }[]
  const durations = durationRows.map((r) => r.duration_ms).sort((a, b) => a - b)
  const avgSessionMs =
    durations.length > 0
      ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
      : null
  const medianSessionMs =
    durations.length === 0
      ? null
      : durations.length % 2 === 1
        ? durations[(durations.length - 1) / 2]
        : Math.round((durations[durations.length / 2 - 1] + durations[durations.length / 2]) / 2)

  // ---- Daily -----------------------------------------------------------------
  const daily = (
    db
      .prepare(
        `SELECT
          date((e.timestamp + ?) / 1000, 'unixepoch') AS day,
          COUNT(DISTINCT e.session_id) AS sessions,
          COUNT(*) AS events,
          SUM(CASE WHEN ${TOOL_CALL_IN} THEN 1 ELSE 0 END) AS tool_calls,
          SUM(CASE WHEN ${FAILURE_EXPR} THEN 1 ELSE 0 END) AS tool_failures
        ${eventsFrom}
        GROUP BY day
        ORDER BY day`,
      )
      .all(tzMs, ...eventParams) as {
      day: string
      sessions: number
      events: number
      tool_calls: number
      tool_failures: number
    }[]
  ).map((r) => ({
    day: r.day,
    sessions: r.sessions,
    events: r.events,
    toolCalls: r.tool_calls,
    toolFailures: r.tool_failures,
  }))

  // ---- Hour of day -------------------------------------------------------------
  const hourRows = db
    .prepare(
      `SELECT CAST(strftime('%H', (e.timestamp + ?) / 1000, 'unixepoch') AS INTEGER) AS hour,
        COUNT(*) AS events
      ${eventsFrom}
      GROUP BY hour`,
    )
    .all(tzMs, ...eventParams) as { hour: number; events: number }[]
  const hourMap = new Map(hourRows.map((r) => [r.hour, r.events]))
  const hourly = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    events: hourMap.get(hour) ?? 0,
  }))

  // ---- Tools -------------------------------------------------------------------
  // Calls are counted on the start hook, failures on the result hook, so a
  // call that never got a result (denied, interrupted) still counts once.
  const tools = (
    db
      .prepare(
        `SELECT json_extract(e.payload, '$.tool_name') AS tool,
          SUM(CASE WHEN ${TOOL_CALL_IN} THEN 1 ELSE 0 END) AS calls,
          SUM(CASE WHEN ${FAILURE_EXPR} THEN 1 ELSE 0 END) AS failures
        ${eventsFrom}
          AND e.hook_name IN (${placeholders(TOOL_CALL_HOOKS.length + TOOL_RESULT_HOOKS.length)})
        GROUP BY tool
        HAVING tool IS NOT NULL
        ORDER BY calls DESC, failures DESC
        LIMIT 50`,
      )
      .all(...eventParams, ...TOOL_CALL_HOOKS, ...TOOL_RESULT_HOOKS) as {
      tool: string
      calls: number
      failures: number
    }[]
  ).map((r) => ({ tool: String(r.tool), calls: r.calls, failures: r.failures }))

  // ---- Projects ----------------------------------------------------------------
  const projects = (
    db
      .prepare(
        `SELECT s.project_id AS project_id, p.name AS name, p.slug AS slug,
          COUNT(DISTINCT e.session_id) AS sessions,
          COUNT(*) AS events,
          SUM(CASE WHEN ${FAILURE_EXPR} THEN 1 ELSE 0 END) AS tool_failures
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        LEFT JOIN projects p ON p.id = s.project_id
        WHERE e.timestamp >= ? ${projectClause}
        GROUP BY s.project_id
        ORDER BY events DESC
        LIMIT 20`,
      )
      .all(...eventParams) as {
      project_id: number | null
      name: string | null
      slug: string | null
      sessions: number
      events: number
      tool_failures: number
    }[]
  ).map((r) => ({
    projectId: r.project_id,
    name: r.name ?? 'Unassigned',
    slug: r.slug,
    sessions: r.sessions,
    events: r.events,
    toolFailures: r.tool_failures,
  }))

  // ---- Agent classes -----------------------------------------------------------
  const agentClasses = (
    db
      .prepare(
        `SELECT COALESCE(a.agent_class, 'unknown') AS agent_class,
          COUNT(DISTINCT e.session_id) AS sessions
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        JOIN agents a ON a.id = e.agent_id
        WHERE e.timestamp >= ? ${projectClause}
        GROUP BY agent_class
        ORDER BY sessions DESC`,
      )
      .all(...eventParams) as { agent_class: string; sessions: number }[]
  ).map((r) => ({ agentClass: r.agent_class, sessions: r.sessions }))

  // ---- Longest sessions --------------------------------------------------------
  const longestSessions = (
    db
      .prepare(
        `SELECT s.id AS id, s.slug AS slug, p.name AS project_name,
          MIN(e.timestamp) AS started_at,
          MAX(e.timestamp) - MIN(e.timestamp) AS duration_ms,
          COUNT(*) AS events
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        LEFT JOIN projects p ON p.id = s.project_id
        WHERE e.timestamp >= ? ${projectClause}
        GROUP BY s.id
        ORDER BY duration_ms DESC
        LIMIT 10`,
      )
      .all(...eventParams) as {
      id: string
      slug: string | null
      project_name: string | null
      started_at: number
      duration_ms: number
      events: number
    }[]
  ).map((r) => ({
    id: r.id,
    slug: r.slug,
    projectName: r.project_name,
    startedAt: r.started_at,
    durationMs: r.duration_ms,
    events: r.events,
  }))

  return {
    since: q.since,
    totals: {
      sessions: totalsRow.sessions ?? 0,
      events: totalsRow.events ?? 0,
      agents: totalsRow.agents ?? 0,
      prompts: totalsRow.prompts ?? 0,
      toolCalls: totalsRow.tool_calls ?? 0,
      toolFailures: totalsRow.tool_failures ?? 0,
      permissionDenials: totalsRow.permission_denials ?? 0,
      avgSessionMs,
      medianSessionMs,
    },
    daily,
    hourly,
    tools,
    projects,
    agentClasses,
    longestSessions,
  }
}
