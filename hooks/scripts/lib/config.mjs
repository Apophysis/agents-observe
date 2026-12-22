// hooks/scripts/lib/config.mjs
// Centralized config resolution for Agents Observe CLI and MCP server.
// No dependencies - uses only Node.js built-ins.

import { resolve, dirname, join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, statSync } from 'node:fs'
import { ALL_CALLBACK_HANDLERS } from './callbacks.mjs'
import {
  resolvePluginDataDir,
  readServerPortFile,
  readVersionFile,
  ensureLocalDataDirs,
} from './fs.mjs'
import { maybeMigrateLegacyDb } from './migrate-db.mjs'
import { configFilePath, readConfigFile, SETTABLE_VARS } from './config-file.mjs'

// Absolute path to root of this project, where the plugin is installed
const installDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../')

const warned = new Set()
function warnOnce(msg) {
  if (warned.has(msg)) return
  warned.add(msg)
  console.warn(msg)
}

const DEFAULT_SERVER_PORT = '4981'

const isPort = (v) => /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 65535

const isHttpUrl = (v) => {
  try {
    return ['http:', 'https:'].includes(new URL(v).protocol)
  } catch {
    return false
  }
}

/**
 * Resolve the API URL hooks post to. Runs at module load in every hook, so a
 * bad value must never throw: warn once (without the value, it may hold
 * credentials) and fall back to the local server.
 */
function resolveApiBaseUrl({ customUrl, savedPort, serverPort }) {
  if (customUrl) {
    if (isHttpUrl(customUrl)) return { apiBaseUrl: customUrl, isCustom: true }
    warnOnce('AGENTS_OBSERVE_API_BASE_URL is not a valid http(s) URL, using the local server')
  }
  // The port file is only trusted as a plain port number: anything else could
  // change the host of the URL built below.
  let port = savedPort && isPort(savedPort) ? savedPort : serverPort
  if (!isPort(port)) {
    warnOnce(`AGENTS_OBSERVE_SERVER_PORT is not a valid port, using ${DEFAULT_SERVER_PORT}`)
    port = DEFAULT_SERVER_PORT
  }
  return { apiBaseUrl: `http://127.0.0.1:${port}/api`, isCustom: false }
}

/** True if path is set and is a regular file; warns once otherwise (when set). */
function isRegularFile(path) {
  if (!path) return false
  let ok = false
  try {
    ok = statSync(path).isFile()
  } catch {
    // missing or unreadable
  }
  if (!ok) {
    warnOnce(
      `AGENTS_OBSERVE_REDACT_PATTERNS_PATH "${path}" is not an existing regular file, continuing without it`,
    )
  }
  return ok
}

/**
 * Returns shared config. Accepts optional CLI overrides.
 */
export function getConfig(overrides = {}) {
  /** Name of plugin to use for validating CLAUDE_PLUGIN_* env vars at runtime */
  const pluginName = 'agents-observe'
  /** True when claude is running the scripts as via plugin hooks or mcp */
  const isPlugin = !!process.env.CLAUDE_PLUGIN_DATA

  const homeDir = process.env.HOME || ''
  const pluginDataDir = process.env.CLAUDE_PLUGIN_DATA

  const serverPortFileName = 'server-port'

  // Mini config to pass to resolvePluginDataDir and readVersionFile
  const tmpConfig = {
    installDir,
    pluginName,
    pluginDataDir,
    homeDir,
    serverPortFileName,
  }

  // Resolve the data root dir.
  //
  // Order of precedence:
  //   1. AGENTS_OBSERVE_LOCAL_DATA_ROOT — explicit user override. No
  //      migration runs in this case; the user has told us where to look.
  //   2. CLAUDE_PLUGIN_DATA (validated via resolvePluginDataDir) — we're
  //      running as a Claude plugin. resolvePluginDataDir defends against
  //      a Claude Code bug where CLAUDE_PLUGIN_DATA can point at the
  //      wrong plugin during skill invocations (commit 486e7eb).
  //   3. ~/.<pluginName> — stable per-user fallback for non-Claude
  //      runtimes (Codex, manual CLI, dev) so we never store the DB
  //      under the version-scoped install/cache dir (the bug that #17
  //      fixed).
  //
  // If none of the above applies (no HOME, no plugin context, no
  // override) we throw rather than falling back to installDir/data —
  // that path lives under the version-scoped plugin cache and would
  // silently reintroduce #17.
  const userDataRoot = overrides.localDataRootDir || process.env.AGENTS_OBSERVE_LOCAL_DATA_ROOT
  const usingDefaultDataDir = !userDataRoot

  let localDataRootDir
  if (userDataRoot) {
    localDataRootDir = userDataRoot
  } else {
    const claudePluginPath = resolvePluginDataDir(tmpConfig)
    if (claudePluginPath) {
      localDataRootDir = claudePluginPath
    } else if (homeDir) {
      localDataRootDir = resolve(homeDir, `.${pluginName}`)
    } else {
      throw new Error(
        'Cannot resolve data dir: HOME is not set, no CLAUDE_PLUGIN_DATA, ' +
          'and AGENTS_OBSERVE_LOCAL_DATA_ROOT is not set.',
      )
    }
  }

  // Persistent settings from `/observe config` (<data root>/config.json),
  // layered UNDER the real environment: an exported env var always wins.
  // Everything below reads `env`, never process.env directly, so file
  // values take effect wherever an env var would.
  const configFile = configFilePath(localDataRootDir)
  const env = { ...readConfigFile(configFile), ...process.env }
  /** Settable vars present in the real environment (they shadow the file). */
  const envOverrides = Object.fromEntries(
    SETTABLE_VARS.filter((v) => process.env[v.key] !== undefined).map((v) => [
      v.key,
      process.env[v.key],
    ]),
  )

  /** Runtime used by start scripts: docker | local | dev */
  const runtime = overrides.runtime || env.AGENTS_OBSERVE_RUNTIME || 'docker'
  /** True when running in dev mode (hot reload, vite client) */
  const isDevRuntime = runtime === 'dev'
  /** Shutdown delay in ms. 0 or negative disables auto-shutdown. Default 30s. */
  const shutdownDelayMs = parseInt(
    overrides.shutdownDelayMs || env.AGENTS_OBSERVE_SHUTDOWN_DELAY_MS || '30000',
    10,
  )

  const dataDir = join(localDataRootDir, 'data')

  const serverPortFile = join(localDataRootDir, serverPortFileName)
  const serverPort =
    String(overrides.serverPort || env.AGENTS_OBSERVE_SERVER_PORT || '').trim() ||
    DEFAULT_SERVER_PORT
  // Port the server actually got, which differs from serverPort when that one
  // was taken and docker auto-assigned another. Removed when the server is stopped.
  const savedPort = readServerPortFile({ serverPortFile })
  const { apiBaseUrl, isCustom: hasCustomApiUrl } = resolveApiBaseUrl({
    customUrl: (overrides.baseUrl || env.AGENTS_OBSERVE_API_BASE_URL || '').trim(),
    savedPort,
    serverPort,
  })
  const baseOrigin = new URL(apiBaseUrl).origin
  const version = readVersionFile(tmpConfig)
  const dockerImage =
    env.AGENTS_OBSERVE_DOCKER_IMAGE ||
    `ghcr.io/simple10/agents-observe:${version ? `v${version}` : 'latest'}`

  // Notification trigger list. Three states — preserve the distinction:
  //   undefined  → agent-lib falls back to its default (['Notification'])
  //   []         → user opted out of all bells (explicit empty env var)
  //   [names...] → explicit list
  const rawNotificationOnEvents = env.AGENTS_OBSERVE_NOTIFICATION_ON_EVENTS
  const notificationOnEvents =
    rawNotificationOnEvents === undefined
      ? undefined
      : rawNotificationOnEvents
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)

  const allowedCallbacksRaw = (env.AGENTS_OBSERVE_ALLOW_LOCAL_CALLBACKS ?? 'all').trim()
  const allowedCallbacks = new Set(
    allowedCallbacksRaw.toLowerCase() === 'all'
      ? ALL_CALLBACK_HANDLERS
      : allowedCallbacksRaw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => ALL_CALLBACK_HANDLERS.includes(s)),
  )

  // SELinux volume relabeling for docker bind mounts. On SELinux hosts the
  // bind-mounted data dir keeps its host label (user_home_t), which the
  // confined container can't write to, so the sqlite DB open fails with
  // SQLITE_CANTOPEN and the server never starts (GitHub issue #20). The `z`
  // mount option relabels the dir to the shared container-accessible type.
  //
  // Default 'auto': detect via selinuxfs (present on enforcing AND permissive
  // hosts; absent on non-SELinux systems and Docker Desktop / Mac / Windows /
  // WSL, so the option is never emitted there). AGENTS_OBSERVE_SELINUX_RELABEL
  // forces it on/off — e.g. off for users who don't want their ~/.claude and
  // ~/.codex transcript dirs relabeled.
  const selinuxRelabelSetting = (
    overrides.selinuxRelabel ??
    env.AGENTS_OBSERVE_SELINUX_RELABEL ??
    'auto'
  )
    .toString()
    .trim()
    .toLowerCase()
  const selinuxRelabel =
    selinuxRelabelSetting === '' || selinuxRelabelSetting === 'auto'
      ? existsSync('/sys/fs/selinux')
      : ['1', 'true', 'on', 'yes'].includes(selinuxRelabelSetting)

  // Relative paths would resolve against whatever cwd the hook process has,
  // giving each project a different file, so only absolute paths are accepted.
  const rawRedactPath = env.AGENTS_OBSERVE_REDACT_PATTERNS_PATH || ''
  let redactPatternsPath = ''
  if (rawRedactPath) {
    if (isAbsolute(rawRedactPath)) {
      redactPatternsPath = resolve(rawRedactPath)
    } else {
      warnOnce(
        `AGENTS_OBSERVE_REDACT_PATTERNS_PATH "${rawRedactPath}" must be an absolute path, ignoring it`,
      )
    }
  }

  return {
    pluginName,
    isPlugin,
    /** `/observe config` settings file and the env vars that shadow it. */
    configFile,
    envOverrides,
    pluginDataDir, // Only set when running as a plugin
    installDir,
    homeDir,

    runtime,
    isDevRuntime,
    shutdownDelayMs,

    serverPort,
    serverPortFile,
    serverPortFileName,
    /**
     * Host interface the server is published on. Loopback by default so the
     * unauthenticated dashboard/WebSocket is not exposed beyond the local
     * machine (GitHub issue #22). Set AGENTS_OBSERVE_BIND=0.0.0.0 to allow
     * LAN access. In docker this is the host side of the `-p` mapping; in
     * local/dev it's passed to the server as the listen host.
     */
    serverBindHost: overrides.bindHost || env.AGENTS_OBSERVE_BIND || '127.0.0.1',
    /**
     * Raw AGENTS_OBSERVE_CORS_ORIGINS value: a comma-separated allowlist, or
     * `*` to allow any origin. Empty/unset → the server defaults to
     * reflecting loopback origins only. Passed through to the server env.
     */
    corsOrigins: overrides.corsOrigins || env.AGENTS_OBSERVE_CORS_ORIGINS || '',
    apiBaseUrl,
    hasCustomApiUrl,
    baseOrigin,
    localDataRootDir,
    /**
     * True when AGENTS_OBSERVE_LOCAL_DATA_ROOT is not set, so the dataDir
     * was chosen by our own default-resolution logic. Migration from
     * legacy locations only runs in this mode — when the user has set an
     * explicit path, we leave it alone.
     */
    usingDefaultDataDir,

    clientPort: env.AGENTS_OBSERVE_DEV_CLIENT_PORT || (runtime === 'dev' ? '5174' : serverPort),

    agentClass: overrides.agentClass || env.AGENTS_OBSERVE_AGENT_CLASS || 'claude-code',

    /**
     * Hook events that should stamp `meta.isNotification: true` on the
     * outgoing envelope. `undefined` = agent-lib default. Empty array =
     * explicit opt-out (no bells). See docs/ENVIRONMENT.md.
     */
    notificationOnEvents,

    cliPath: resolve(installDir, './hooks/scripts/observe_cli.mjs'),
    logLevel: (overrides.logLevel || env.AGENTS_OBSERVE_LOG_LEVEL || 'warn').toLowerCase(),
    logsDir: resolve(installDir, env.AGENTS_OBSERVE_LOGS_DIR || join(localDataRootDir, 'logs')),

    /** Allowed server callbacks array */
    allowedCallbacks,

    projectSlug: overrides.projectSlug || env.AGENTS_OBSERVE_PROJECT_SLUG || null,
    containerName:
      overrides.containerName || env.AGENTS_OBSERVE_DOCKER_CONTAINER_NAME || 'agents-observe',
    dockerImage,

    /* Local dir used to store sqlite database */
    dataDir,
    databaseFileName: 'observe.db',

    API_ID: 'agents-observe',
    dockerLabel: 'simple10-agents-observe.managed',
    /** True when docker bind mounts should carry the SELinux `z` relabel option (issue #20). */
    selinuxRelabel,
    expectedVersion: version,

    /** Max ms to wait for server startup in hook-autostart before returning a timeout message */
    hookStartupTimeout: parseInt(env.AGENTS_OBSERVE_HOOK_STARTUP_TIMEOUT || '30000', 10),

    /**
     * Maximum base64-encoded image data size (in chars) kept in the
     * tool_response payload sent to the server. Images larger than
     * this are replaced with '[REDACTED]' before the event is POSTed,
     * so huge screenshots (MCP devtools take_screenshot, etc.) don't
     * balloon the event DB. Set to 0 to disable redaction entirely.
     */
    maxImageDataChars: parseInt(
      overrides.maxImageDataChars || env.AGENTS_OBSERVE_MAX_IMAGE_DATA_CHARS || '50000',
      10,
    ),

    /* Test harness only — skip `docker pull` when image is pre-loaded. See docs/plans/_queued/spec-fresh-install-test-harness.md */
    testSkipPull: overrides.testSkipPull || env.AGENTS_OBSERVE_TEST_SKIP_PULL === '1',

    /** When true, the server exposes /api/sessions/:id/transcript-stats and (in docker mode) the container bind-mounts each agent class's session dir read-only. On by default; set to '0' to disable. */
    transcriptStatsEnabled: env.AGENTS_OBSERVE_TRANSCRIPT_STATS !== '0',

    /**
     * Host paths to bind-mount when transcript stats are enabled. One
     * pair per agent class. Defaults assume the standard CLI install
     * locations (~/.claude/projects, ~/.codex/sessions). Users with
     * non-standard installs can override either via env vars.
     */
    transcriptClaudeHost:
      env.AGENTS_OBSERVE_TRANSCRIPT_CLAUDE_HOST_BASE || resolve(homeDir, '.claude/projects'),
    transcriptCodexHost:
      env.AGENTS_OBSERVE_TRANSCRIPT_CODEX_HOST_BASE || resolve(homeDir, '.codex/sessions'),

    /**
     * Optional redaction-patterns JSON file on the host (absolute path, or ''
     * when unset). Local mode passes it straight to the server. Docker mode
     * validates it and mounts it read-only (see docker.mjs).
     */
    redactPatternsPath: redactPatternsPath,

    serverPortFile,

    installDir,
  }
}

/**
 * Returns env vars for the server process, matching what docker-compose
 * and docker.mjs pass to the container. Use with spawn/exec env overrides.
 */
export function getServerEnv(config) {
  const isDocker = config.runtime === 'docker'

  return {
    AGENTS_OBSERVE_SERVER_PORT: isDocker ? '4981' : config.serverPort,
    AGENTS_OBSERVE_DB_PATH: isDocker
      ? `/data/${config.databaseFileName}`
      : resolve(config.dataDir, config.databaseFileName),
    // Host-side bind mount target for the DB. In docker mode the server
    // surfaces this in /api/health so the dashboard can show the user
    // where the DB lives on their machine, not /data/observe.db inside
    // the container. Unset in local mode (DB_PATH already is the host
    // path) — server falls back to DB_PATH.
    AGENTS_OBSERVE_HOST_DB_PATH: isDocker ? resolve(config.dataDir, config.databaseFileName) : '',
    AGENTS_OBSERVE_CLIENT_DIST_PATH: config.isDevRuntime
      ? '' // vite dev server serves the client
      : isDocker
        ? '/app/client/dist'
        : resolve(config.installDir, 'app/client/dist'),
    AGENTS_OBSERVE_LOG_LEVEL: config.logLevel,
    AGENTS_OBSERVE_RUNTIME: isDocker ? 'docker' : 'local',
    // Interface the server binds to. In docker the container must listen on
    // 0.0.0.0 — the host-side `-p ${bindHost}:...` mapping is what enforces
    // the loopback boundary. In local/dev the server binds the configured
    // host directly, defaulting to loopback. See GitHub issue #22.
    AGENTS_OBSERVE_BIND_HOST: isDocker ? '0.0.0.0' : config.serverBindHost,
    AGENTS_OBSERVE_RUNTIME_DEV: config.isDevRuntime ? '1' : '',
    AGENTS_OBSERVE_SHUTDOWN_DELAY_MS: String(config.shutdownDelayMs),
    ...(config.isDevRuntime && { AGENTS_OBSERVE_DEV_CLIENT_PORT: config.clientPort }),
    AGENTS_OBSERVE_STORAGE_ADAPTER: 'sqlite',
    AGENTS_OBSERVE_TRANSCRIPT_STATS: config.transcriptStatsEnabled ? '1' : '0',
    // Per-agent-class bind mounts. Host paths are user-overridable (in
    // case CLI install lives somewhere non-default); container paths
    // are fixed because docker.mjs only knows to mount these specific
    // container-side locations.
    AGENTS_OBSERVE_TRANSCRIPT_CLAUDE_HOST_BASE:
      isDocker && config.transcriptStatsEnabled ? config.transcriptClaudeHost : '',
    AGENTS_OBSERVE_TRANSCRIPT_CLAUDE_CONTAINER_BASE:
      isDocker && config.transcriptStatsEnabled ? '/host/.claude/projects' : '',
    AGENTS_OBSERVE_TRANSCRIPT_CODEX_HOST_BASE:
      isDocker && config.transcriptStatsEnabled ? config.transcriptCodexHost : '',
    AGENTS_OBSERVE_TRANSCRIPT_CODEX_CONTAINER_BASE:
      isDocker && config.transcriptStatsEnabled ? '/host/.codex/sessions' : '',
    // Only forward the CORS allowlist when the user set one; otherwise leave
    // it unset so the server applies its loopback-reflect default.
    ...(config.corsOrigins ? { AGENTS_OBSERVE_CORS_ORIGINS: config.corsOrigins } : {}),
    // Local mode: pass the host path through. Docker mode: not forwarded here;
    // docker.mjs validates the file, mounts it read-only and sets the
    // container-side path itself.
    // A bad path never reaches the server: warn once and omit it.
    ...(!isDocker && isRegularFile(config.redactPatternsPath)
      ? { AGENTS_OBSERVE_REDACT_PATTERNS_PATH: config.redactPatternsPath }
      : {}),
  }
}

/**
 * Returns env vars for the client dev server / build. Used by vite.config.ts
 * for the dev proxy target and dev server port.
 */
export function getClientEnv(config) {
  return {
    AGENTS_OBSERVE_SERVER_PORT: config.serverPort,
    AGENTS_OBSERVE_DEV_CLIENT_PORT: process.env.AGENTS_OBSERVE_DEV_CLIENT_PORT || '5174',
  }
}

/**
 * Ensure local data dirs are created, then attempt a one-time migration
 * of any legacy DB found at a known pre-fix location. The migration is a
 * no-op when the user has set explicit path env vars (see
 * `usingDefaultDataDir`) or when a DB already exists at the new path.
 *
 * Called from start.mjs and docker.mjs before the server is launched.
 */
export function initLocalDataDirs(config) {
  ensureLocalDataDirs(config)
  return maybeMigrateLegacyDb(config)
}
