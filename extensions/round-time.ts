/**
 * Round time
 *
 * Shows how long the main agent worked each time it stops: `Worked for 1m 12s` under its
 * answer. A round runs from what set the agent going (the user's prompt, or a message
 * that wakes it, such as a subagent's result) to the end of the turn after which it needs
 * no more tools. What runs in the background is not waited for or counted: an agent that
 * stops to wait for subagents has ended a round, and their results start another. How long
 * each subagent ran is in the subagents widget. Time the agent waits on the user (a
 * question, a confirmation) counts, since the round goes on meanwhile.
 *
 * What pi and other extensions do after the last turn (compaction, Stop hooks) is not
 * counted, unless it sets the agent working again before pi settles; then it is all one
 * round, as is a retry.
 *
 * Interactive TUI only, and not after an abort or an error. The line is a custom session
 * entry: it is there again after a resume, and the model never sees it.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'

import { formatDuration } from './internal/goal-evaluator.ts'

export const ROUND_TIME_ENTRY = 'round-time'

export interface RoundTime {
  workedMs: number
}

export function roundTimeText({ workedMs }: RoundTime): string {
  return `Worked for ${workedMs < 1000 ? '<1s' : formatDuration(workedMs)}`
}

export default function roundTimeExtension(pi: ExtensionAPI) {
  pi.registerEntryRenderer<RoundTime>(ROUND_TIME_ENTRY, (entry, _options, theme) => (entry.data ? new Text(theme.fg('dim', roundTimeText(entry.data)), 1, 0) : undefined))

  let startedAt: number | undefined
  /** When the latest turn ended, if the agent finished it. */
  let concludedAt: number | undefined

  const begin = (): void => {
    startedAt = Date.now()
    concludedAt = undefined
  }

  pi.on('before_agent_start', begin)

  // Also fires for each retry or continuation of a run that has not settled.
  pi.on('agent_start', () => {
    if (startedAt === undefined) begin()
  })

  pi.on('turn_end', (event) => {
    const { message } = event
    concludedAt = message.role === 'assistant' && message.stopReason !== 'aborted' && message.stopReason !== 'error' ? Date.now() : undefined
  })

  pi.on('agent_settled', (_event, ctx) => {
    if (startedAt !== undefined && concludedAt !== undefined && ctx.mode === 'tui') pi.appendEntry<RoundTime>(ROUND_TIME_ENTRY, { workedMs: concludedAt - startedAt })
    startedAt = undefined
    concludedAt = undefined
  })
}
