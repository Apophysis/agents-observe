// hooks/scripts/lib/config-file.mjs
// Persistent user settings for `/observe config`. Values live in
// `<data root>/config.json` as a flat { AGENTS_OBSERVE_*: string } map and
// are merged UNDER process.env by config.mjs — a real env var always wins,
// so shell / settings.json overrides keep working.
//
// Hooks re-read config on every event (each hook is a fresh process), so
// hook-side settings apply immediately; server-side settings need
// `/observe restart`. No dependencies — Node.js built-ins only.

import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ALL_CALLBACK_HANDLERS } from './callbacks.mjs'
import { safeUrl } from './http.mjs'

export const CONFIG_FILE_NAME = 'config.json'

/** Anything this size or larger is not a settings file; hooks must not spend time on it. */
const MAX_CONFIG_FILE_BYTES = 64 * 1024

const LOG_LEVELS = ['error', 'warn', 'info', 'debug', 'trace']

const intRange = (min, max) => (v) => {
  if (!/^-?\d+$/.test(v)) return 'must be an integer'
  const n = Number(v)
  if (n < min || n > max) return `must be between ${min} and ${max}`
  return null
}
const canonicalInt = (v) => String(Number(v))

/**
 * The persistent config file must never publish the dashboard, or send events,
 * beyond this machine. A real environment variable can still do it, deliberately.
 */
const loopbackHost = (v) =>
  v === '127.0.0.1' || v.toLowerCase() === 'localhost'
    ? null
    : 'must be the loopback address 127.0.0.1. To publish on the LAN, set the ' +
      'AGENTS_OBSERVE_BIND environment variable yourself; the config file refuses it.'

const apiPath = (u) => u.pathname.replace(/\/+$/, '') || '/api'
const loopbackApiUrl = (v) => {
  if (v === '') return null
  let u
  try {
    u = new URL(v)
  } catch {
    return 'must be a URL'
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'must be an http(s) URL'
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
    return (
      'must point at this machine (http://127.0.0.1:PORT/api). To use a remote server, set the ' +
      'AGENTS_OBSERVE_API_BASE_URL environment variable yourself; the config file refuses it.'
    )
  }
  if (u.username || u.password || u.search || u.hash) {
    return 'must not contain credentials, a query string or a fragment'
  }
  if (u.port === '0') return 'must not use port 0'
  if (apiPath(u) !== '/api') return 'must have the path /api'
  return null
}
/** Store the parsed form, so what was validated is exactly what hooks request. */
const canonicalApiUrl = (v) => {
  if (v === '') return v
  const u = new URL(v)
  return u.origin + apiPath(u)
}

const isAllOrNone = (v) => ['', 'all', 'none'].includes(v.toLowerCase())
const callbackList = (v) =>
  isAllOrNone(v) || v.split(',').every((s) => ALL_CALLBACK_HANDLERS.includes(s.trim()))
    ? null
    : `must be all, none, empty, or a comma-separated list of: ${ALL_CALLBACK_HANDLERS.join(', ')}`

const oneOf = (values) => (v) =>
  values.includes(v.toLowerCase()) ? null : `must be one of: ${values.join(', ')}`
const lowerCase = (v) => v.toLowerCase()

/**
 * Variables the config file used to accept (or might be expected to) that only
 * a real environment variable may set. A file value for one is ignored.
 */
const ENV_ONLY_VARS = new Set([
  'AGENTS_OBSERVE_DOCKER_IMAGE',
  'AGENTS_OBSERVE_RUNTIME',
  'AGENTS_OBSERVE_CORS_ORIGINS',
  'AGENTS_OBSERVE_REDACT_PATTERNS_PATH',
])
const ENV_ONLY_REASON = 'can only be set as a real environment variable, not in the config file'

/**
 * Settings `/observe config` may change. Deliberately excludes ENV_ONLY_VARS,
 * AGENTS_OBSERVE_LOCAL_DATA_ROOT (the file lives inside it),
 * AGENTS_OBSERVE_AGENT_CLASS (set per agent by its hook wrapper), and
 * AGENTS_OBSERVE_PROJECT_SLUG (per project, not per user).
 *
 * `applies`: 'next-event' — picked up by the next hook;
 *            'restart'    — needs `/observe restart`.
 * `validate` gets the trimmed value and returns an error or null; the optional
 * `normalize` then maps a valid value to the canonical form that is stored.
 */
export const SETTABLE_VARS = [
  {
    key: 'AGENTS_OBSERVE_SHUTDOWN_DELAY_MS',
    default: '30000',
    applies: 'restart',
    description: 'Ms with no dashboard clients before the server auto-stops. 0 disables.',
    validate: intRange(-1, 7 * 24 * 60 * 60 * 1000),
    normalize: canonicalInt,
  },
  {
    key: 'AGENTS_OBSERVE_SERVER_PORT',
    default: '4981',
    applies: 'restart',
    description: 'Dashboard / API port.',
    validate: intRange(1, 65535),
    normalize: canonicalInt,
  },
  {
    key: 'AGENTS_OBSERVE_BIND',
    default: '127.0.0.1',
    applies: 'restart',
    description:
      'Host interface the server is published on. Only 127.0.0.1 here; LAN needs the env var.',
    validate: loopbackHost,
    normalize: () => '127.0.0.1',
  },
  {
    key: 'AGENTS_OBSERVE_LOG_LEVEL',
    default: 'warn',
    applies: 'next-event',
    description: `CLI + server log level (${LOG_LEVELS.join(', ')}). Server picks it up on restart.`,
    validate: oneOf(LOG_LEVELS),
    normalize: lowerCase,
  },
  {
    key: 'AGENTS_OBSERVE_NOTIFICATION_ON_EVENTS',
    default: 'Notification',
    applies: 'next-event',
    description: 'Comma-separated hook events that ring the dashboard bell. Empty disables.',
    validate: (v) => (/^[\w,\s]*$/.test(v) ? null : 'must be comma-separated hook names'),
  },
  {
    key: 'AGENTS_OBSERVE_ALLOW_LOCAL_CALLBACKS',
    default: 'all',
    applies: 'next-event',
    description: `Server callbacks the CLI may run locally: all, none, or a list (${ALL_CALLBACK_HANDLERS.join(', ')}).`,
    validate: callbackList,
    normalize: (v) => (isAllOrNone(v) ? v.toLowerCase() : v),
  },
  {
    key: 'AGENTS_OBSERVE_MAX_IMAGE_DATA_CHARS',
    default: '50000',
    applies: 'next-event',
    description: 'Base64 image size above which tool_response images are redacted. 0 disables.',
    validate: intRange(0, 1_000_000_000),
    normalize: canonicalInt,
  },
  {
    key: 'AGENTS_OBSERVE_HOOK_STARTUP_TIMEOUT',
    default: '30000',
    applies: 'next-event',
    description: 'Ms SessionStart waits for the server to become healthy after auto-starting it.',
    validate: intRange(0, 30_000),
    normalize: canonicalInt,
  },
  {
    key: 'AGENTS_OBSERVE_API_BASE_URL',
    default: '',
    applies: 'next-event',
    description:
      'Local server API URL (e.g. http://127.0.0.1:4981/api). Loopback only here; a remote server needs the env var.',
    validate: loopbackApiUrl,
    normalize: canonicalApiUrl,
  },
  {
    key: 'AGENTS_OBSERVE_TRANSCRIPT_STATS',
    default: '1',
    applies: 'restart',
    description: 'Parse transcripts for token / cost stats (1) or disable it (0).',
    validate: oneOf(['0', '1']),
    normalize: lowerCase,
  },
  {
    key: 'AGENTS_OBSERVE_SELINUX_RELABEL',
    default: 'auto',
    applies: 'restart',
    description: 'SELinux relabel for docker bind mounts: auto, on, or off.',
    validate: oneOf(['auto', 'on', 'off']),
    normalize: lowerCase,
  },
]

const BY_KEY = new Map(SETTABLE_VARS.map((v) => [v.key, v]))

export function configFilePath(localDataRootDir) {
  return join(localDataRootDir, CONFIG_FILE_NAME)
}

/** Accept `SHUTDOWN_DELAY_MS`, `shutdown-delay-ms`, or the full name. */
export function normalizeKey(raw) {
  const upper = String(raw).trim().toUpperCase().replace(/-/g, '_')
  return upper.startsWith('AGENTS_OBSERVE_') ? upper : `AGENTS_OBSERVE_${upper}`
}

export function getSettableVar(key) {
  return BY_KEY.get(normalizeKey(key)) ?? null
}

/** Error for a key that is not in SETTABLE_VARS. */
function notSettableError(rawKey) {
  const key = normalizeKey(rawKey)
  return ENV_ONLY_VARS.has(key) ? `${key} ${ENV_ONLY_REASON}.` : `Unknown setting: ${rawKey}`
}

/** Trim, validate and canonicalize. Returns { value } or { error }. */
function parseValue(def, raw) {
  const v = raw.trim()
  const error = def.validate(v)
  if (error) return { error }
  return { value: def.normalize ? def.normalize(v) : v }
}

/**
 * Load the config file. Never throws. Returns:
 *   values  — valid settings, trimmed and canonical
 *   ignored — [{ key, reason }] for entries that were skipped (never the value)
 *   error   — why the file as a whole is unusable, or null (a missing file is fine)
 */
export function loadConfigFile(path) {
  const result = { values: {}, ignored: [], error: null }
  let parsed
  try {
    // stat first: opening a FIFO would block every hook.
    const stat = statSync(path)
    if (!stat.isFile()) return { ...result, error: 'is not a regular file' }
    if (stat.size >= MAX_CONFIG_FILE_BYTES) return { ...result, error: 'is too large' }
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return result
    return { ...result, error: err.code ? `cannot be read (${err.code})` : 'is not valid JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...result, error: 'is not a JSON object' }
  }
  // A hand-edited value that fails its validator is ignored, so the file can never
  // widen exposure (bind, API URL) however it got there.
  for (const [key, raw] of Object.entries(parsed)) {
    const def = BY_KEY.get(key)
    if (!def) {
      const reason = ENV_ONLY_VARS.has(key) ? ENV_ONLY_REASON : 'is not a known setting'
      result.ignored.push({ key, reason })
    } else if (typeof raw !== 'string') {
      result.ignored.push({ key, reason: 'must be a JSON string' })
    } else {
      const { value, error } = parseValue(def, raw)
      if (error) result.ignored.push({ key, reason: error })
      else result.values[key] = value
    }
  }
  return result
}

/**
 * Usable settings only. Missing or malformed files read as {} — a broken
 * config must never stop hooks from delivering events.
 */
export function readConfigFile(path) {
  return loadConfigFile(path).values
}

/** Atomic write (tmp + rename) so a concurrent hook never reads half a file. */
export function writeConfigFile(path, values) {
  mkdirSync(dirname(path), { recursive: true })
  const sorted = Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)))
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(sorted, null, 2) + '\n')
  renameSync(tmp, path)
}

const unusableFileError = (path, error) =>
  `Config file ${path} ${error}. Fix or delete it first; it was not changed.`

/**
 * Validate and persist one setting. Returns { ok, key, value, error? }.
 * `dropped` lists other ignored entries that the rewrite removed from the file.
 */
export function setConfigValue(path, rawKey, value) {
  const def = getSettableVar(rawKey)
  if (!def) return { ok: false, error: notSettableError(rawKey) }
  const parsed = parseValue(def, String(value ?? ''))
  if (parsed.error) return { ok: false, key: def.key, error: `${def.key} ${parsed.error}` }
  const { values, ignored, error } = loadConfigFile(path)
  if (error) return { ok: false, key: def.key, error: unusableFileError(path, error) }
  values[def.key] = parsed.value
  writeConfigFile(path, values)
  const dropped = ignored.map((i) => i.key).filter((k) => k !== def.key)
  return { ok: true, key: def.key, value: parsed.value, applies: def.applies, dropped }
}

export function unsetConfigValue(path, rawKey) {
  const def = getSettableVar(rawKey)
  if (!def) return { ok: false, error: notSettableError(rawKey) }
  const { values, ignored, error } = loadConfigFile(path)
  if (error) return { ok: false, key: def.key, error: unusableFileError(path, error) }
  const existed = def.key in values || ignored.some((i) => i.key === def.key)
  delete values[def.key]
  writeConfigFile(path, values)
  const dropped = ignored.map((i) => i.key).filter((k) => k !== def.key)
  return { ok: true, key: def.key, existed, applies: def.applies, dropped }
}

/**
 * Effective value + where it came from, for every settable var.
 * Precedence matches config.mjs: process env > config file > default.
 */
export function describeConfig(path, env) {
  const file = readConfigFile(path)
  return SETTABLE_VARS.map((def) => {
    if (env[def.key] !== undefined) {
      return { ...def, value: env[def.key], source: 'env', fileValue: file[def.key] }
    }
    if (file[def.key] !== undefined) return { ...def, value: file[def.key], source: 'file' }
    return { ...def, value: def.default, source: 'default' }
  })
}

/**
 * `observe_cli.mjs config [list|get|set|unset|path] ...`
 * Writes human-readable output; returns the process exit code.
 */
export function configCommand(args, { configFile: path, envOverrides }, out = console.log) {
  const [sub = 'list', key, ...rest] = args

  const appliesNote = (applies) =>
    applies === 'restart'
      ? 'Run `/observe restart` (or `observe_cli.mjs restart`) to apply.'
      : 'Applies to the next hook event.'

  // A real env var may hold credentials in the API URL; never print them.
  const show = (v, key) => {
    if (v === '') return '""'
    return key === 'AGENTS_OBSERVE_API_BASE_URL' ? safeUrl(v) : v
  }

  // Unknown keys are arbitrary text: quote and cap them before printing.
  const showKey = (k) => (/^\w{1,80}$/.test(k) ? k : JSON.stringify(k.slice(0, 80)))
  const reportDropped = (dropped) => {
    if (dropped.length) out(`Removed ignored entries: ${dropped.map(showKey).join(', ')}`)
  }

  switch (sub) {
    case 'path':
      out(path)
      return 0

    case 'list': {
      out(`Config file: ${path}`)
      out('')
      for (const row of describeConfig(path, envOverrides)) {
        const tag =
          row.source === 'env'
            ? row.fileValue !== undefined
              ? ' (env — overrides file value)'
              : ' (env)'
            : row.source === 'file'
              ? ' (set)'
              : ''
        out(`${row.key}=${show(row.value, row.key)}${tag}`)
        out(`    ${row.description}`)
      }
      const { ignored, error } = loadConfigFile(path)
      if (error) {
        out('')
        out(`Warning: the config file ${error}, so all of it is ignored.`)
      }
      if (ignored.length) {
        out('')
        out('Ignored entries in the config file:')
        for (const { key: k, reason } of ignored) out(`  ${showKey(k)}: ${reason}`)
      }
      return 0
    }

    case 'get': {
      if (!key) {
        out('Usage: config get <KEY>')
        return 1
      }
      const def = getSettableVar(key)
      if (!def) {
        out(notSettableError(key))
        return 1
      }
      const row = describeConfig(path, envOverrides).find((r) => r.key === def.key)
      out(`${row.key}=${show(row.value, row.key)} (${row.source === 'file' ? 'set' : row.source})`)
      return 0
    }

    case 'set': {
      // Accept both `set KEY VALUE` and `set KEY=VALUE`.
      let k = key
      let value = rest.join(' ')
      if (k && k.includes('=') && rest.length === 0) {
        const eq = k.indexOf('=')
        value = k.slice(eq + 1)
        k = k.slice(0, eq)
      }
      if (!k) {
        out('Usage: config set <KEY> <VALUE>')
        return 1
      }
      const result = setConfigValue(path, k, value)
      if (!result.ok) {
        out(result.error)
        return 1
      }
      out(`Set ${result.key}=${show(result.value, result.key)}`)
      reportDropped(result.dropped)
      if (envOverrides[result.key] !== undefined) {
        out(`Note: ${result.key} is also set in the environment, which takes precedence.`)
      }
      out(appliesNote(result.applies))
      return 0
    }

    case 'unset': {
      if (!key) {
        out('Usage: config unset <KEY>')
        return 1
      }
      const result = unsetConfigValue(path, key)
      if (!result.ok) {
        out(result.error)
        return 1
      }
      out(result.existed ? `Unset ${result.key}` : `${result.key} was not set`)
      reportDropped(result.dropped)
      if (result.existed) out(appliesNote(result.applies))
      return 0
    }

    default:
      out(`Unknown config subcommand: ${sub}`)
      out('Usage: config [list | get <KEY> | set <KEY> <VALUE> | unset <KEY> | path]')
      return 1
  }
}
