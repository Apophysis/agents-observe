import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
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

const isolatedKeys = ['HOME', 'CLAUDE_PLUGIN_DATA', 'AGENTS_OBSERVE_LOCAL_DATA_ROOT']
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
      AGENTS_OBSERVE_LOG_LEVEL: 'DEBUG',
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

  it('accepts loopback bind addresses and refuses everything else', () => {
    for (const ok of ['127.0.0.1', 'localhost', '::1', '[::1]', 'LOCALHOST']) {
      expect(setConfigValue(path(), 'BIND', ok)).toMatchObject({ ok: true })
    }
    for (const bad of ['0.0.0.0', '::', '192.168.1.10', '10.0.0.5', 'example.com', '']) {
      const r = setConfigValue(path(), 'BIND', bad)
      expect(r.ok).toBe(false)
      expect(r.error).toContain('loopback')
    }
  })

  it('accepts loopback CORS origins and refuses * and remote origins', () => {
    expect(setConfigValue(path(), 'CORS_ORIGINS', '')).toMatchObject({ ok: true })
    expect(
      setConfigValue(path(), 'CORS_ORIGINS', 'http://localhost:5174, http://127.0.0.1:4981'),
    ).toMatchObject({ ok: true })
    for (const bad of [
      '*',
      'https://evil.example',
      'http://localhost:5174,https://evil.example',
      'http://localhost.evil.example',
      'http://127.0.0.1.evil.example',
    ]) {
      expect(setConfigValue(path(), 'CORS_ORIGINS', bad)).toMatchObject({ ok: false })
    }
  })

  it('ignores hand-edited file values that would widen exposure', () => {
    writeFileSync(
      path(),
      JSON.stringify({
        AGENTS_OBSERVE_BIND: '0.0.0.0',
        AGENTS_OBSERVE_CORS_ORIGINS: '*',
        AGENTS_OBSERVE_LOG_LEVEL: 'debug',
      }),
    )
    expect(readConfigFile(path())).toEqual({ AGENTS_OBSERVE_LOG_LEVEL: 'debug' })
    const config = getConfig()
    expect(config.serverBindHost).toBe('127.0.0.1')
    expect(config.logLevel).toBe('debug')
  })

  it('still lets a real environment variable publish deliberately', () => {
    process.env.AGENTS_OBSERVE_BIND = '0.0.0.0'
    expect(getConfig().serverBindHost).toBe('0.0.0.0')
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
    expect(run(['set', 'BIND=localhost']).out).toContain('Set AGENTS_OBSERVE_BIND=localhost')
    expect(run(['get', 'bind']).out).toBe('AGENTS_OBSERVE_BIND=localhost (set)')
  })

  it('refuses to persist a LAN bind through the command', () => {
    const { code, out } = run(['set', 'BIND=0.0.0.0'])
    expect(code).not.toBe(0)
    expect(out).toContain('loopback')
    expect(run(['get', 'bind']).out).not.toContain('0.0.0.0')
  })

  it('warns when an env var shadows the new value', () => {
    const { out } = run(['set', 'LOG_LEVEL', 'debug'], { AGENTS_OBSERVE_LOG_LEVEL: 'warn' })
    expect(out).toContain('also set in the environment')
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
