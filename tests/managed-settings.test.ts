import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { commandDirs } from '../extensions/commands.ts'
import envSettingsExtension from '../extensions/env-settings.ts'
import { resolveCliSettings } from '../extensions/internal/cli-settings.ts'
import { MANAGED_SETTINGS_ENV, managedConfigEnabled, managedMcpPath, managedSettingsFile, readManagedSettings, setManagedSettingsPath } from '../extensions/internal/managed-settings.ts'
import { piSettingsFile } from '../extensions/internal/pi-code-settings.ts'
import { loadManagedMcpServers, mcpAllowDeny } from '../extensions/mcp/policy.ts'
import { skillDirs } from '../extensions/skills.ts'

let dir: string

/** The `piCode` block of pi's settings.json. */
function piCode(value: Record<string, unknown>): void {
  mkdirSync(dirname(piSettingsFile()), { recursive: true })
  writeFileSync(piSettingsFile(), JSON.stringify({ piCode: value }))
}

beforeEach(() => {
  piCode({})
  dir = mkdtempSync(join(tmpdir(), 'managed-dir-'))
  writeFileSync(join(dir, 'managed-settings.json'), JSON.stringify({ deniedMcpServers: [{ serverName: 'bad' }], env: { MANAGED_SWITCH_TEST: 'policy' } }))
  writeFileSync(join(dir, 'managed-mcp.json'), JSON.stringify({ mcpServers: {} }))
  mkdirSync(join(dir, '.claude', 'skills'), { recursive: true })
  mkdirSync(join(dir, '.claude', 'commands'), { recursive: true })
  setManagedSettingsPath(join(dir, 'managed-settings.json'))
})

afterEach(() => setManagedSettingsPath(undefined))

describe('managedConfigEnabled', () => {
  it('is on unless turned off, the environment outranking the setting', () => {
    expect(managedConfigEnabled()).toBe(true)
    piCode({ managedSettings: false })
    expect(managedConfigEnabled()).toBe(false)
    vi.stubEnv(MANAGED_SETTINGS_ENV, 'on')
    expect(managedConfigEnabled()).toBe(true)
    piCode({ managedSettings: 'on' })
    vi.stubEnv(MANAGED_SETTINGS_ENV, '0')
    expect(managedConfigEnabled()).toBe(false)
  })

  it('keeps the policy in force on a value it cannot read, and says so once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    piCode({ managedSettings: 'nope' })
    expect(managedConfigEnabled()).toBe(true)
    expect(managedConfigEnabled()).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('piCode.managedSettings="nope"')
  })
})

describe('the managed directory turned off', () => {
  /** Everything read from the directory, through each reader that has its own way in. */
  const loaded = () => ({
    settings: Object.keys(readManagedSettings()).length > 0,
    mcpExclusive: loadManagedMcpServers() !== null,
    mcpDenied: mcpAllowDeny().denied.length > 0,
    skills: skillDirs(dir, join(dir, 'home'), false).length > 0,
    commands: commandDirs(dir, join(dir, 'home'), false).length > 0,
    refusesMcpFlag: resolveCliSettings({ mcpConfig: ['{"mcpServers":{}}'] }, dir).errors.length > 0,
  })

  it('drops the settings, the MCP policy, and the enterprise skills and commands together', () => {
    expect(loaded()).toEqual({ settings: true, mcpExclusive: true, mcpDenied: true, skills: true, commands: true, refusesMcpFlag: true })

    piCode({ managedSettings: false })

    expect(managedSettingsFile()).toBeUndefined()
    expect(managedMcpPath()).toBeUndefined()
    expect(loaded()).toEqual({ settings: false, mcpExclusive: false, mcpDenied: false, skills: false, commands: false, refusesMcpFlag: false })
  })

  it("applies the switch from the user's env block before the managed env is read", () => {
    const claude = mkdtempSync(join(tmpdir(), 'claude-config-'))
    vi.stubEnv('CLAUDE_CONFIG_DIR', claude)
    const start = () => envSettingsExtension({ on: () => {} } as never)

    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ env: { [MANAGED_SETTINGS_ENV]: 'off' } }))
    start()
    expect(process.env.MANAGED_SWITCH_TEST).toBeUndefined()

    delete process.env[MANAGED_SETTINGS_ENV]
    writeFileSync(join(claude, 'settings.json'), '{}')
    start()
    expect(process.env.MANAGED_SWITCH_TEST).toBe('policy')
  })
})
