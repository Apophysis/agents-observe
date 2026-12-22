// Gemini CLI agent class — pure payload helpers.
// Hook reference: https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md

type Payload = Record<string, unknown>

const SUMMARY_MAX = 200

/** Built-in Gemini tool names → icon registry ids. */
const TOOL_ICONS: Record<string, string> = {
  run_shell_command: 'ToolBash',
  read_file: 'ToolRead',
  read_many_files: 'ToolRead',
  list_directory: 'ToolGlob',
  write_file: 'ToolWrite',
  replace: 'ToolEdit',
  glob: 'ToolGlob',
  search_file_content: 'ToolGrep',
  grep: 'ToolGrep',
  google_web_search: 'ToolWebSearch',
  web_fetch: 'ToolWebFetch',
}

/** Lifecycle hooks → the closest existing icon registry id. */
const HOOK_ICONS: Record<string, string> = {
  SessionStart: 'SessionStart',
  SessionEnd: 'SessionEnd',
  BeforeAgent: 'UserPromptSubmit',
  AfterAgent: 'Stop',
  Notification: 'Notification',
  PreCompress: 'PreCompact',
}

const LABELS: Record<string, string> = {
  BeforeTool: 'Tool',
  AfterTool: 'Tool',
  BeforeAgent: 'Prompt',
  AfterAgent: 'Stop',
  SessionStart: 'Session',
  SessionEnd: 'Session',
  Notification: 'Notice',
  PreCompress: 'Compact',
  BeforeModel: 'Model',
  AfterModel: 'Model',
  BeforeToolSelection: 'Model',
}

export function geminiLabel(hookName: string): string {
  return LABELS[hookName] ?? (hookName || 'Event')
}

export function geminiToolName(payload: Payload): string | null {
  return typeof payload.tool_name === 'string' && payload.tool_name ? payload.tool_name : null
}

export function geminiIconId(hookName: string, toolName: string | null): string {
  if (toolName && (hookName === 'BeforeTool' || hookName === 'AfterTool')) {
    if (toolName.startsWith('mcp_')) return 'ToolMcp'
    return TOOL_ICONS[toolName] ?? 'ToolDefault'
  }
  return HOOK_ICONS[hookName] ?? 'Default'
}

function oneLine(s: string): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > SUMMARY_MAX ? flat.slice(0, SUMMARY_MAX - 1) + '…' : flat
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null
}

/** The tool_response error, as text, or null when the call succeeded. */
export function geminiToolError(payload: Payload): string | null {
  const resp = payload.tool_response
  if (!resp || typeof resp !== 'object') return null
  const err = (resp as Payload).error
  if (!err) return null
  if (typeof err === 'string') return err.trim() || null
  if (typeof err === 'object') {
    return str((err as Payload).message) ?? JSON.stringify(err)
  }
  return String(err)
}

/** Most informative single argument of a tool call. */
export function geminiToolArg(payload: Payload): string | null {
  const input = payload.tool_input
  if (!input || typeof input !== 'object') return null
  const i = input as Payload
  for (const key of [
    'command',
    'absolute_path',
    'file_path',
    'path',
    'pattern',
    'query',
    'url',
    'prompt',
  ]) {
    const v = str(i[key])
    if (v) return v
  }
  if (Array.isArray(i.paths) && i.paths.length > 0) return i.paths.map(String).join(', ')
  for (const v of Object.values(i)) {
    const s = str(v)
    if (s) return s
  }
  return null
}

export function geminiSummary(hookName: string, payload: Payload): string {
  switch (hookName) {
    case 'BeforeTool':
      return oneLine(geminiToolArg(payload) ?? '')
    case 'AfterTool': {
      const err = geminiToolError(payload)
      if (err) return oneLine(err)
      const resp = payload.tool_response as Payload | undefined
      return oneLine(str(resp?.returnDisplay) ?? geminiToolArg(payload) ?? '')
    }
    case 'BeforeAgent':
      return oneLine(str(payload.prompt) ?? '')
    case 'AfterAgent':
      return oneLine(str(payload.prompt_response) ?? 'Turn complete')
    case 'SessionStart':
      return `Session ${str(payload.source) ?? 'started'}`
    case 'SessionEnd':
      return str(payload.reason) ? `Session ended (${payload.reason})` : 'Session ended'
    case 'Notification':
      return oneLine(str(payload.message) ?? str(payload.notification_type) ?? 'Notification')
    case 'PreCompress':
      return `Compressing context${str(payload.trigger) ? ` (${payload.trigger})` : ''}`
    default:
      return hookName
  }
}
