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
