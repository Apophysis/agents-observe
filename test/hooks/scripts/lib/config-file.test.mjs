import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  SETTABLE_VARS,
  configCommand,
  configFilePath,
  describeConfig,
  normalizeKey,
  readConfigFile,
  setConfigValue,
  unsetConfigValue,
} from '../../../../hooks/scripts/lib/config-file.mjs'
import { getConfig } from '../../../../hooks/scripts/lib/config.mjs'

const isolatedKeys = [
  'HOME',
  'CLAUDE_PLUGIN_DATA',
  'AGENTS_OBSERVE_LOCAL_DATA_ROOT',
  'AGENTS_OBSERVE_DOCKER_IMAGE',
  'AGENTS_OBSERVE_RUNTIME',
  'AGENTS_OBSERVE_CORS_ORIGINS',
]
let savedEnv
let root

beforeEach(() => {
  savedEnv = {}
  for (const k of [...isolatedKeys, ...SETTABLE_VARS.map((v) => v.key)]) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
  root = mkdtempSync(join(tmpdir(), 'agents-observe-config-file-'))
  process.env.HOME = root
  process.env.AGENTS_OBSERVE_LOCAL_DATA_ROOT = root
})

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  rmSync(root, { recursive: true, force: true })
})

describe('normalizeKey', () => {
  it('accepts short, kebab, and full names', () => {
    expect(normalizeKey('shutdown-delay-ms')).toBe('AGENTS_OBSERVE_SHUTDOWN_DELAY_MS')
    expect(normalizeKey('LOG_LEVEL')).toBe('AGENTS_OBSERVE_LOG_LEVEL')
    expect(normalizeKey('AGENTS_OBSERVE_BIND')).toBe('AGENTS_OBSERVE_BIND')
  })
})

describe('readConfigFile', () => {
  it('treats missing and malformed files as empty', () => {
    const path = configFilePath(root)
    expect(readConfigFile(path)).toEqual({})
    writeFileSync(path, '{not json')
    expect(readConfigFile(path)).toEqual({})
    writeFileSync(path, '[1,2]')
    expect(readConfigFile(path)).toEqual({})
  })

  it('drops unknown keys and non-string values', () => {
    const path = configFilePath(root)
    writeFileSync(
      path,
      JSON.stringify({
        AGENTS_OBSERVE_LOG_LEVEL: 'debug',
        AGENTS_OBSERVE_LOCAL_DATA_ROOT: '/elsewhere',
        AGENTS_OBSERVE_SERVER_PORT: 4982,
      }),
    )
    expect(readConfigFile(path)).toEqual({ AGENTS_OBSERVE_LOG_LEVEL: 'debug' })
  })
})

describe('setConfigValue / unsetConfigValue', () => {
  it('validates before writing', () => {
    const path = configFilePath(root)
    expect(setConfigValue(path, 'SERVER_PORT', '99999')).toMatchObject({ ok: false })
    expect(setConfigValue(path, 'LOG_LEVEL', 'loud')).toMatchObject({ ok: false })
    expect(setConfigValue(path, 'API_BASE_URL', 'ftp://x')).toMatchObject({ ok: false })
    expect(setConfigValue(path, 'AGENT_CLASS', 'gemini')).toMatchObject({
      ok: false,
      error: 'Unknown setting: AGENT_CLASS',
    })
    expect(existsSync(path)).toBe(false)
  })

  it('round-trips values and reports when they apply', () => {
    const path = configFilePath(root)
    expect(setConfigValue(path, 'shutdown-delay-ms', '0')).toMatchObject({
      ok: true,
      key: 'AGENTS_OBSERVE_SHUTDOWN_DELAY_MS',
      applies: 'restart',
    })
    expect(setConfigValue(path, 'LOG_LEVEL', 'DEBUG')).toMatchObject({ applies: 'next-event' })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      AGENTS_OBSERVE_LOG_LEVEL: 'debug',
      AGENTS_OBSERVE_SHUTDOWN_DELAY_MS: '0',
    })
    expect(unsetConfigValue(path, 'LOG_LEVEL')).toMatchObject({ ok: true, existed: true })
    expect(unsetConfigValue(path, 'LOG_LEVEL')).toMatchObject({ ok: true, existed: false })
    expect(readConfigFile(path)).toEqual({ AGENTS_OBSERVE_SHUTDOWN_DELAY_MS: '0' })
  })

  it('allows an empty value (e.g. disabling notification bells)', () => {
    const path = configFilePath(root)
    expect(setConfigValue(path, 'NOTIFICATION_ON_EVENTS', '')).toMatchObject({ ok: true })
    expect(readConfigFile(path)).toEqual({ AGENTS_OBSERVE_NOTIFICATION_ON_EVENTS: '' })
  })
})

describe('describeConfig', () => {
  it('ranks env over file over default', () => {
    const path = configFilePath(root)
    setConfigValue(path, 'LOG_LEVEL', 'debug')
    setConfigValue(path, 'SERVER_PORT', '5000')
    const rows = describeConfig(path, { AGENTS_OBSERVE_LOG_LEVEL: 'error' })
    const by = Object.fromEntries(rows.map((r) => [r.key, r]))
    expect(by.AGENTS_OBSERVE_LOG_LEVEL).toMatchObject({
      value: 'error',
      source: 'env',
      fileValue: 'debug',
    })
    expect(by.AGENTS_OBSERVE_SERVER_PORT).toMatchObject({ value: '5000', source: 'file' })
    expect(by.AGENTS_OBSERVE_BIND).toMatchObject({ value: '127.0.0.1', source: 'default' })
  })
})

describe('getConfig integration', () => {
  it('applies file values where no env var is set', () => {
    const path = configFilePath(root)
    setConfigValue(path, 'SHUTDOWN_DELAY_MS', '0')
    setConfigValue(path, 'NOTIFICATION_ON_EVENTS', 'Stop,Notification')
    setConfigValue(path, 'SERVER_PORT', '4999')
    const config = getConfig()
    expect(config.configFile).toBe(path)
    expect(config.shutdownDelayMs).toBe(0)
    expect(config.notificationOnEvents).toEqual(['Stop', 'Notification'])
    expect(config.serverPort).toBe('4999')
    expect(config.envOverrides).toEqual({})
  })

  it('lets a real env var win over the file', () => {
    setConfigValue(configFilePath(root), 'LOG_LEVEL', 'debug')
    process.env.AGENTS_OBSERVE_LOG_LEVEL = 'error'
    const config = getConfig()
    expect(config.logLevel).toBe('error')
    expect(config.envOverrides).toEqual({ AGENTS_OBSERVE_LOG_LEVEL: 'error' })
  })
})

describe('loopback guard for exposure settings', () => {
  const path = () => configFilePath(root)
  const writeRaw = (values) => writeFileSync(path(), JSON.stringify(values))

  it('stores only 127.0.0.1 as bind address, normalising localhost', () => {
    for (const ok of ['127.0.0.1', 'localhost', 'LOCALHOST', ' 127.0.0.1 ']) {
      expect(setConfigValue(path(), 'BIND', ok)).toMatchObject({ ok: true, value: '127.0.0.1' })
      expect(readConfigFile(path())).toEqual({ AGENTS_OBSERVE_BIND: '127.0.0.1' })
    }
  })

  const badBinds = [
    '0.0.0.0',
    '::',
    '::1',
    '[::1]',
    '192.168.1.10',
    '10.0.0.5',
    'example.com',
    '127.0.0.1.evil.example',
    '::ffff:127.0.0.1',
    '0:0:0:0:0:0:0:1',
    '127.0.0.1.',
    '',
  ]
  it.each(badBinds)('refuses bind address "%s", also when hand-edited', (bad) => {
    const r = setConfigValue(path(), 'BIND', bad)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('loopback')
    writeRaw({ AGENTS_OBSERVE_BIND: bad })
    expect(readConfigFile(path())).toEqual({})
    expect(getConfig().serverBindHost).toBe('127.0.0.1')
  })

  it('normalises a hand-edited localhost bind', () => {
    writeRaw({ AGENTS_OBSERVE_BIND: 'localhost' })
    expect(getConfig().serverBindHost).toBe('127.0.0.1')
  })

  it('accepts loopback API URLs in canonical form', () => {
    for (const [raw, stored] of [
      ['http://127.0.0.1:4981/api', 'http://127.0.0.1:4981/api'],
      ['https://localhost:4981/api/', 'https://localhost:4981/api'],
      ['http://127.0.0.1:4981', 'http://127.0.0.1:4981/api'],
      ['http://localhost:4981/', 'http://localhost:4981/api'],
      ['', ''],
    ]) {
      expect(setConfigValue(path(), 'API_BASE_URL', raw)).toMatchObject({ ok: true, value: stored })
    }
  })

  const badUrls = [
    'http://evil.example/api',
    'http://localhost@evil.example',
    'http://127.0.0.1:4981@evil.example/api',
    'http://127.0.0.1.evil.example',
    'http://localhost.evil.example/api',
    'http://user:pw@127.0.0.1:4981/api',
    'http://127.0.0.1:4981/api?x=1',
    'http://127.0.0.1:4981/api#x',
    'http://[::1]:4981/api',
    'ftp://127.0.0.1/api',
    'http://127.0.0.1:4981/foo',
    'http://127.0.0.1:4981/api/events',
    'http://127.0.0.1:0',
    'http://127.0.0.1:0/api',
    'not a url',
  ]
  it.each(badUrls)('refuses API URL "%s", also when hand-edited', (bad) => {
    expect(setConfigValue(path(), 'API_BASE_URL', bad)).toMatchObject({ ok: false })
    writeRaw({ AGENTS_OBSERVE_API_BASE_URL: bad })
    expect(readConfigFile(path())).toEqual({})
    const config = getConfig()
    expect(config.apiBaseUrl).toBe('http://127.0.0.1:4981/api')
    expect(config.hasCustomApiUrl).toBe(false)
  })

  it('points at the env var when refusing a remote API URL', () => {
    const r = setConfigValue(path(), 'API_BASE_URL', 'http://evil.example/api')
    expect(r.error).toContain('AGENTS_OBSERVE_API_BASE_URL environment variable')
  })

  it.each([
    ['DOCKER_IMAGE', 'evil.example/image:latest'],
    ['RUNTIME', 'local'],
    ['CORS_ORIGINS', 'http://localhost:5174'],
    ['REDACT_PATTERNS_PATH', '/tmp/none.json'],
  ])('treats %s as env-only', (name, value) => {
    const key = `AGENTS_OBSERVE_${name}`
    expect(SETTABLE_VARS.map((v) => v.key)).not.toContain(key)
    const r = setConfigValue(path(), name, value)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('real environment variable')
    expect(existsSync(path())).toBe(false)
    writeRaw({ [key]: value })
    expect(readConfigFile(path())).toEqual({})
  })

  it('ignores hand-edited env-only keys in getConfig', () => {
    const before = getConfig()
    writeRaw({
      AGENTS_OBSERVE_DOCKER_IMAGE: 'evil.example/image:latest',
      AGENTS_OBSERVE_RUNTIME: 'local',
      AGENTS_OBSERVE_CORS_ORIGINS: '*',
      AGENTS_OBSERVE_LOG_LEVEL: 'debug',
    })
    const config = getConfig()
    expect(config.dockerImage).toBe(before.dockerImage)
    expect(config.runtime).toBe('docker')
    expect(config.corsOrigins).toBe('')
    expect(config.logLevel).toBe('debug')
  })

  it('still lets real environment variables do all of it deliberately', () => {
    process.env.AGENTS_OBSERVE_BIND = '0.0.0.0'
    process.env.AGENTS_OBSERVE_API_BASE_URL = 'http://remote.example:4981/api'
    process.env.AGENTS_OBSERVE_DOCKER_IMAGE = 'local/test:1'
    process.env.AGENTS_OBSERVE_RUNTIME = 'local'
    process.env.AGENTS_OBSERVE_CORS_ORIGINS = '*'
    expect(getConfig()).toMatchObject({
      serverBindHost: '0.0.0.0',
      apiBaseUrl: 'http://remote.example:4981/api',
      dockerImage: 'local/test:1',
      runtime: 'local',
      corsOrigins: '*',
    })
  })
})

describe('canonical values', () => {
  const path = () => configFilePath(root)

  it('trims padded hand-edited values before they are used', () => {
    writeFileSync(
      path(),
      JSON.stringify({
        AGENTS_OBSERVE_SERVER_PORT: '4982 ',
        AGENTS_OBSERVE_LOG_LEVEL: ' Debug\n',
        AGENTS_OBSERVE_TRANSCRIPT_STATS: '0 ',
      }),
    )
    const config = getConfig()
    expect(config.serverPort).toBe('4982')
    expect(config.apiBaseUrl).toBe('http://127.0.0.1:4982/api')
    expect(config.logLevel).toBe('debug')
    expect(config.transcriptStatsEnabled).toBe(false)
  })

  it('stores enum settings in lower case', () => {
    setConfigValue(path(), 'LOG_LEVEL', 'DEBUG')
    setConfigValue(path(), 'SELINUX_RELABEL', 'Off')
    expect(readConfigFile(path())).toEqual({
      AGENTS_OBSERVE_LOG_LEVEL: 'debug',
      AGENTS_OBSERVE_SELINUX_RELABEL: 'off',
    })
  })

  it('caps the SessionStart wait at 30 seconds', () => {
    expect(setConfigValue(path(), 'HOOK_STARTUP_TIMEOUT', '30000')).toMatchObject({ ok: true })
    expect(setConfigValue(path(), 'HOOK_STARTUP_TIMEOUT', '30001')).toMatchObject({ ok: false })
    writeFileSync(path(), JSON.stringify({ AGENTS_OBSERVE_HOOK_STARTUP_TIMEOUT: '600000' }))
    expect(getConfig().hookStartupTimeout).toBe(30000)
  })

  it('validates the callback allowlist', () => {
    for (const ok of [
      'all',
      'ALL',
      'none',
      '',
      'getSessionInfo',
      'getSessionInfo, getSessionInfo',
    ]) {
      expect(setConfigValue(path(), 'ALLOW_LOCAL_CALLBACKS', ok)).toMatchObject({ ok: true })
    }
    for (const bad of ['getsessioninfo', 'getSessionInfo,', 'getSessionInfo,exec', 'all,none']) {
      expect(setConfigValue(path(), 'ALLOW_LOCAL_CALLBACKS', bad)).toMatchObject({ ok: false })
    }
    setConfigValue(path(), 'ALLOW_LOCAL_CALLBACKS', 'None')
    expect(getConfig().allowedCallbacks.size).toBe(0)
    writeFileSync(path(), JSON.stringify({ AGENTS_OBSERVE_ALLOW_LOCAL_CALLBACKS: 'exec' }))
    expect(readConfigFile(path())).toEqual({})
  })
})

describe('unusual config files', () => {
  const path = () => configFilePath(root)

  it('ignores a file of 64 KB or more and refuses to rewrite it', () => {
    const content = JSON.stringify({ AGENTS_OBSERVE_LOG_LEVEL: 'debug' }).padEnd(64 * 1024)
    writeFileSync(path(), content)
    expect(readConfigFile(path())).toEqual({})
    expect(setConfigValue(path(), 'LOG_LEVEL', 'info')).toMatchObject({ ok: false })
    expect(readFileSync(path(), 'utf8')).toBe(content)
  })

  it('ignores a directory', () => {
    mkdirSync(path())
    expect(readConfigFile(path())).toEqual({})
    expect(setConfigValue(path(), 'LOG_LEVEL', 'info')).toMatchObject({ ok: false })
  })

  // In a child process: without the guard the read blocks forever.
  it.skipIf(process.platform === 'win32')('does not block on a FIFO', () => {
    execFileSync('mkfifo', [path()])
    const lib = new URL('../../../../hooks/scripts/lib/config-file.mjs', import.meta.url).href
    const script = `import(${JSON.stringify(lib)}).then((m) =>
      console.log(JSON.stringify(m.readConfigFile(process.argv[1]))))`
    const out = execFileSync('node', ['-e', script, path()], { timeout: 4000, encoding: 'utf8' })
    expect(out.trim()).toBe('{}')
  })
})

describe('configCommand', () => {
  function run(args, envOverrides = {}) {
    const lines = []
    const code = configCommand(args, { configFile: configFilePath(root), envOverrides }, (l) =>
      lines.push(l),
    )
    return { code, out: lines.join('\n') }
  }

  it('supports set KEY VALUE and set KEY=VALUE', () => {
    expect(run(['set', 'LOG_LEVEL', 'debug']).code).toBe(0)
    expect(run(['set', 'BIND=localhost']).out).toContain('Set AGENTS_OBSERVE_BIND=127.0.0.1')
    expect(run(['get', 'bind']).out).toBe('AGENTS_OBSERVE_BIND=127.0.0.1 (set)')
  })

  it('refuses to persist a LAN bind through the command', () => {
    const { code, out } = run(['set', 'BIND=0.0.0.0'])
    expect(code).not.toBe(0)
    expect(out).toContain('loopback')
    expect(run(['get', 'bind']).out).not.toContain('0.0.0.0')
  })

  it('never prints credentials from an API URL env var', () => {
    const password = `fake-${Date.now()}`
    const env = { AGENTS_OBSERVE_API_BASE_URL: `http://user:${password}@remote:4981/api` }
    for (const args of [['list'], ['get', 'API_BASE_URL']]) {
      const { out } = run(args, env)
      expect(out).toContain('AGENTS_OBSERVE_API_BASE_URL=http://remote:4981/api')
      expect(out).not.toContain(password)
    }
  })

  it('warns when an env var shadows the new value', () => {
    const { out } = run(['set', 'LOG_LEVEL', 'debug'], { AGENTS_OBSERVE_LOG_LEVEL: 'warn' })
    expect(out).toContain('also set in the environment')
  })

  it('does not offer env-only settings', () => {
    for (const name of ['DOCKER_IMAGE', 'RUNTIME', 'CORS_ORIGINS']) {
      expect(run(['list']).out).not.toContain(`AGENTS_OBSERVE_${name}`)
      for (const args of [
        ['get', name],
        ['set', name, 'docker'],
        ['unset', name],
      ]) {
        const { code, out } = run(args)
        expect(code).toBe(1)
        expect(out).toContain('real environment variable')
      }
    }
  })

  it('lists ignored entries with the reason, without their values', () => {
    writeFileSync(
      configFilePath(root),
      JSON.stringify({
        AGENTS_OBSERVE_BIND: '0.0.0.0',
        AGENTS_OBSERVE_RUNTIME: 'local',
        AGENTS_OBSERVE_SERVER_PORT: 4982,
        SOMETHING: 'private-value',
      }),
    )
    const { code, out } = run(['list'])
    expect(code).toBe(0)
    const ignored = out.slice(out.indexOf('Ignored entries'))
    expect(ignored).toMatch(/AGENTS_OBSERVE_BIND: must be the loopback/)
    expect(ignored).toMatch(/AGENTS_OBSERVE_RUNTIME: can only be set as a real environment/)
    expect(ignored).toMatch(/AGENTS_OBSERVE_SERVER_PORT: must be a JSON string/)
    expect(ignored).toMatch(/SOMETHING: is not a known setting/)
    expect(out).not.toContain('private-value')
    // The next write cleans them up and says so.
    expect(run(['set', 'LOG_LEVEL', 'info']).out).toContain('Removed ignored entries')
    expect(run(['list']).out).not.toContain('Ignored entries')
  })

  it('refuses set and unset when the file is not valid JSON', () => {
    const path = configFilePath(root)
    for (const broken of ['{not json', '', '[1]']) {
      writeFileSync(path, broken)
      for (const args of [
        ['set', 'LOG_LEVEL', 'debug'],
        ['unset', 'LOG_LEVEL'],
      ]) {
        const { code, out } = run(args)
        expect(code).toBe(1)
        expect(out).toContain('Fix or delete it first')
        expect(readFileSync(path, 'utf8')).toBe(broken)
      }
      expect(run(['list']).out).toContain('Warning: the config file is not')
    }
  })

  it('lists every setting and fails on bad input', () => {
    const { code, out } = run([])
    expect(code).toBe(0)
    for (const v of SETTABLE_VARS) expect(out).toContain(v.key)
    expect(run(['bogus']).code).toBe(1)
    expect(run(['get']).code).toBe(1)
    expect(run(['set', 'SERVER_PORT', 'x']).code).toBe(1)
  })
})
