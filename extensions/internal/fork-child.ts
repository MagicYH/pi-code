/**
 * Whether this process is a fork: a subagent that started from a copy of the main
 * conversation (docs/wiki/subagents/fork-design.md). It is a subagent in every other
 * respect, so PI_CODE_SUBAGENT is set as well.
 *
 * A fork keeps the main agent's system prompt, which its session records, so extensions add
 * nothing to it here (prompt-options.ts), and what drives the main agent on by itself, such
 * as an active /goal, stays with the main agent.
 */

import { isRecord } from './values.ts'

export const FORK_ENV = 'PI_CODE_SUBAGENT_FORK'

export function isForkChild(): boolean {
  return process.env.PI_CODE_SUBAGENT === '1' && process.env[FORK_ENV] === '1'
}

/** The parameters a session last declared the tool `name` with, or undefined if it did not.
 * pi records each declaration as `toolsAdded` on a system message. */
export function recordedParameters(branch: ReadonlyArray<unknown>, name: string): Record<string, unknown> | undefined {
  let found: Record<string, unknown> | undefined
  for (const entry of branch) {
    if (!isRecord(entry) || entry.type !== 'message' || !isRecord(entry.message) || entry.message.role !== 'system' || !Array.isArray(entry.message.toolsAdded)) continue
    for (const tool of entry.message.toolsAdded) if (isRecord(tool) && tool.name === name && isRecord(tool.parameters)) found = tool.parameters
  }
  return found
}
