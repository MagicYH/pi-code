/**
 * pi-code's own settings: the `piCode` block of pi's settings.json in the agent dir.
 * Only the user's file is read; a checked-out project does not get to change them.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { isRecord } from './values.ts'

/** pi's settings.json in the agent dir (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`). */
export const piSettingsFile = (): string => path.join(getAgentDir(), 'settings.json')

/** `piCode.<key>` from pi's settings.json, or undefined. */
export function piCodeSetting(key: string, settingsFile: string = piSettingsFile()): unknown {
  try {
    const raw = fs.readFileSync(settingsFile, 'utf-8')
    const parsed: unknown = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw)
    return isRecord(parsed) && isRecord(parsed.piCode) ? parsed.piCode[key] : undefined
  } catch {
    return undefined // no settings file, or not JSON
  }
}

/** Where a setting comes from: the environment first, then `piCode.*` in pi's settings.json. */
export interface SettingSources {
  env: Record<string, string | undefined>
  setting: (key: string) => unknown
}

const SWITCH: Record<string, boolean> = { on: true, off: false, true: true, false: false, '1': true, '0': false }

/** An on/off setting: a boolean, or on/off, true/false, 1/0 as text. */
export function switchValue(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw
  return typeof raw === 'string' ? SWITCH[raw.trim().toLowerCase()] : undefined
}

/** One setting: the environment variable if it parses, else the settings key if it
 * parses, else the default. A value that is set but does not parse is reported. */
export function pickSetting<T>(sources: SettingSources, envName: string, key: string, parse: (raw: unknown) => T | undefined, fallback: T, warn: (message: string) => void): T {
  const fromEnv = sources.env[envName]
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    const parsed = parse(fromEnv)
    if (parsed !== undefined) return parsed
    warn(`pi-code: ignoring ${envName}=${JSON.stringify(fromEnv)}: not a valid value`)
  }
  const fromSettings = sources.setting(key)
  if (fromSettings !== undefined) {
    const parsed = parse(fromSettings)
    if (parsed !== undefined) return parsed
    warn(`pi-code: ignoring piCode.${key}=${JSON.stringify(fromSettings)} in pi's settings.json: not a valid value`)
  }
  return fallback
}
