// hooks/scripts/lib/config-file.mjs
// Persistent user settings for `/observe config`. Values live in
// `<data root>/config.json` as a flat { AGENTS_OBSERVE_*: string } map and
// are merged UNDER process.env by config.mjs — a real env var always wins,
// so shell / settings.json overrides keep working.
//
// Hooks re-read config on every event (each hook is a fresh process), so
// hook-side settings apply immediately; server-side settings need
// `/observe restart`. No dependencies — Node.js built-ins only.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const CONFIG_FILE_NAME = 'config.json'

const LOG_LEVELS = ['error', 'warn', 'info', 'debug', 'trace']

const intRange = (min, max) => (v) => {
  if (!/^-?\d+$/.test(v)) return 'must be an integer'
  const n = Number(v)
  if (n < min || n > max) return `must be between ${min} and ${max}`
  return null
}
/**
 * The persistent config file must never publish the dashboard beyond this
 * machine. A real environment variable can still do it, deliberately.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const loopbackHost = (v) =>
  LOOPBACK_HOSTS.has(v.toLowerCase())
    ? null
    : 'must be a loopback address (127.0.0.1, localhost or ::1). To publish on the LAN, set the ' +
      'AGENTS_OBSERVE_BIND environment variable yourself; the config file refuses it.'

const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i
const loopbackOrigins = (v) => {
  if (v === '') return null
  const bad = v
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o && !LOOPBACK_ORIGIN.test(o))
  return bad.length === 0
    ? null
    : 'must list loopback origins only (http://localhost:PORT, http://127.0.0.1:PORT), never * or a remote ' +
        'origin. Set the AGENTS_OBSERVE_CORS_ORIGINS environment variable yourself to allow others.'
}

const oneOf = (values) => (v) =>
  values.includes(v.toLowerCase()) ? null : `must be one of: ${values.join(', ')}`

/**
 * Settings `/observe config` may change. Deliberately excludes
 * AGENTS_OBSERVE_LOCAL_DATA_ROOT (the file lives inside it),
 * AGENTS_OBSERVE_AGENT_CLASS (set per agent by its hook wrapper), and
 * AGENTS_OBSERVE_PROJECT_SLUG (per project, not per user).
 *
 * `applies`: 'next-event' — picked up by the next hook;
 *            'restart'    — needs `/observe restart`.
 */
export const SETTABLE_VARS = [
  {
    key: 'AGENTS_OBSERVE_SHUTDOWN_DELAY_MS',
    default: '30000',
    applies: 'restart',
    description: 'Ms with no dashboard clients before the server auto-stops. 0 disables.',
    validate: intRange(-1, 7 * 24 * 60 * 60 * 1000),
  },
  {
    key: 'AGENTS_OBSERVE_SERVER_PORT',
    default: '4981',
    applies: 'restart',
    description: 'Dashboard / API port.',
    validate: intRange(1, 65535),
  },
  {
    key: 'AGENTS_OBSERVE_BIND',
    default: '127.0.0.1',
    applies: 'restart',
    description:
      'Host interface the server is published on. Loopback only here; LAN needs the env var.',
    validate: loopbackHost,
  },
  {
    key: 'AGENTS_OBSERVE_CORS_ORIGINS',
    default: '',
    applies: 'restart',
    description:
      'Comma-separated loopback browser origins (http://localhost:PORT). Empty = loopback only.',
    validate: loopbackOrigins,
  },
  {
    key: 'AGENTS_OBSERVE_LOG_LEVEL',
    default: 'warn',
    applies: 'next-event',
    description: `CLI + server log level (${LOG_LEVELS.join(', ')}). Server picks it up on restart.`,
    validate: oneOf(LOG_LEVELS),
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
    description: 'Comma-separated server callbacks the CLI may run locally (all = every one).',
    validate: () => null,
  },
  {
    key: 'AGENTS_OBSERVE_MAX_IMAGE_DATA_CHARS',
    default: '50000',
    applies: 'next-event',
    description: 'Base64 image size above which tool_response images are redacted. 0 disables.',
    validate: intRange(0, 1_000_000_000),
  },
  {
    key: 'AGENTS_OBSERVE_HOOK_STARTUP_TIMEOUT',
    default: '30000',
    applies: 'next-event',
    description: 'Ms SessionStart waits for the server to become healthy after auto-starting it.',
    validate: intRange(0, 600_000),
  },
  {
    key: 'AGENTS_OBSERVE_API_BASE_URL',
    default: '',
    applies: 'next-event',
    description:
      'Send events to a remote server instead of the local one (e.g. http://host:4981/api).',
    validate: (v) => {
      if (v === '') return null
      try {
        const u = new URL(v)
        return u.protocol === 'http:' || u.protocol === 'https:' ? null : 'must be an http(s) URL'
      } catch {
        return 'must be a URL'
      }
    },
  },
  {
    key: 'AGENTS_OBSERVE_TRANSCRIPT_STATS',
    default: '1',
    applies: 'restart',
    description: 'Parse transcripts for token / cost stats (1) or disable it (0).',
    validate: oneOf(['0', '1']),
  },
  {
    key: 'AGENTS_OBSERVE_RUNTIME',
    default: 'docker',
    applies: 'restart',
    description: 'Run the server in docker or as a local node process.',
    validate: oneOf(['docker', 'local']),
  },
  {
    key: 'AGENTS_OBSERVE_DOCKER_IMAGE',
    default: '',
    applies: 'restart',
    description: 'Override the server image tag. Empty = the image matching this version.',
    validate: () => null,
  },
  {
    key: 'AGENTS_OBSERVE_SELINUX_RELABEL',
    default: 'auto',
    applies: 'restart',
    description: 'SELinux relabel for docker bind mounts: auto, on, or off.',
    validate: oneOf(['auto', 'on', 'off']),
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

/**
 * Read the config file. Missing or malformed files read as {} — a broken
 * config must never stop hooks from delivering events. Only string values
 * for known keys that pass their validator are returned.
 */
export function readConfigFile(path) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const out = {}
  for (const [k, v] of Object.entries(parsed)) {
    // A hand-edited value that fails its validator is ignored, so the file can never
    // widen exposure (bind, CORS) however it got there.
    if (BY_KEY.has(k) && typeof v === 'string' && BY_KEY.get(k).validate(v.trim()) === null) {
      out[k] = v
    }
  }
  return out
}

/** Atomic write (tmp + rename) so a concurrent hook never reads half a file. */
export function writeConfigFile(path, values) {
  mkdirSync(dirname(path), { recursive: true })
  const sorted = Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)))
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(sorted, null, 2) + '\n')
  renameSync(tmp, path)
}

/**
 * Validate and persist one setting. Returns { ok, key, value, error? }.
 */
export function setConfigValue(path, rawKey, value) {
  const def = getSettableVar(rawKey)
  if (!def) return { ok: false, error: `Unknown setting: ${rawKey}` }
  const v = String(value ?? '').trim()
  const err = def.validate(v)
  if (err) return { ok: false, key: def.key, error: `${def.key} ${err}` }
  const values = readConfigFile(path)
  values[def.key] = v
  writeConfigFile(path, values)
  return { ok: true, key: def.key, value: v, applies: def.applies }
}

export function unsetConfigValue(path, rawKey) {
  const def = getSettableVar(rawKey)
  if (!def) return { ok: false, error: `Unknown setting: ${rawKey}` }
  const values = readConfigFile(path)
  const existed = def.key in values
  delete values[def.key]
  writeConfigFile(path, values)
  return { ok: true, key: def.key, existed, applies: def.applies }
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

  const show = (v) => (v === '' ? '""' : v)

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
        out(`${row.key}=${show(row.value)}${tag}`)
        out(`    ${row.description}`)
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
        out(`Unknown setting: ${key}`)
        return 1
      }
      const row = describeConfig(path, envOverrides).find((r) => r.key === def.key)
      out(`${row.key}=${show(row.value)} (${row.source === 'file' ? 'set' : row.source})`)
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
      out(`Set ${result.key}=${show(result.value)}`)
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
      if (result.existed) out(appliesNote(result.applies))
      return 0
    }

    default:
      out(`Unknown config subcommand: ${sub}`)
      out('Usage: config [list | get <KEY> | set <KEY> <VALUE> | unset <KEY> | path]')
      return 1
  }
}
