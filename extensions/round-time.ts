/**
 * Round time
 *
 * Shows how long the main agent works. A line right above the editor counts while it does
 * (`Working 12s`) and stands still once it stops (`Worked for 1m 12s`) until the next
 * round. Each stop also leaves that time in the conversation, under the answer. A round runs from what set the agent going (the user's prompt, or a message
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
 * Interactive TUI only. An abort or an error stops the line above the editor but leaves
 * nothing in the conversation. The time left there is a custom session entry: it is there again after a resume, and the model never sees it.
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Text, type TUI } from '@earendil-works/pi-tui'

import { formatDuration } from './internal/goal-evaluator.ts'
import { setOrderedWidget } from './internal/widget-order.ts'

const TICK_MS = 1000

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

  /** The line above the editor; it counts until `stoppedAt` is set. */
  let line: { startedAt: number; stoppedAt?: number } | undefined
  let tui: TUI | undefined
  let tick: NodeJS.Timeout | undefined

  const begin = (): void => {
    startedAt = Date.now()
    concludedAt = undefined
  }

  const lineText = (): string => {
    if (!line) return ''
    return `⏱ ${line.stoppedAt === undefined ? `Working ${formatDuration(Date.now() - line.startedAt)}` : roundTimeText({ workedMs: line.stoppedAt - line.startedAt })}`
  }

  const showLine = (ctx: ExtensionContext, from: number): void => {
    line = { startedAt: from }
    setOrderedWidget(ctx.ui, 'round-time', (host, theme) => {
      tui = host
      return { render: (width) => [...new Text(theme.fg('dim', lineText()), 1, 0).render(width)], invalidate: () => {} }
    })
    clearInterval(tick)
    tick = setInterval(() => tui?.requestRender(), TICK_MS)
    tick.unref()
  }

  pi.on('before_agent_start', begin)

  // Also fires for each retry or continuation of a run that has not settled.
  pi.on('agent_start', (_event, ctx) => {
    if (startedAt === undefined) begin()
    if (startedAt !== undefined && line?.startedAt !== startedAt && ctx.mode === 'tui') showLine(ctx, startedAt)
  })

  // A round that looked over goes on, for a continuation or a queued prompt.
  pi.on('turn_start', () => {
    if (line) line.stoppedAt = undefined
  })

  pi.on('turn_end', (event) => {
    const { message, toolResults } = event
    concludedAt = message.role === 'assistant' && message.stopReason !== 'aborted' && message.stopReason !== 'error' ? Date.now() : undefined
    // Stand still now: Stop hooks or a compaction may keep pi from settling for a while.
    if (line && toolResults.length === 0) line.stoppedAt = concludedAt
  })

  pi.on('agent_settled', (_event, ctx) => {
    if (line) line.stoppedAt = concludedAt ?? Date.now()
    clearInterval(tick)
    tui?.requestRender()
    if (startedAt !== undefined && concludedAt !== undefined && ctx.mode === 'tui') pi.appendEntry<RoundTime>(ROUND_TIME_ENTRY, { workedMs: concludedAt - startedAt })
    startedAt = undefined
    concludedAt = undefined
  })

  pi.on('session_shutdown', (_event, ctx) => {
    clearInterval(tick)
    if (line) setOrderedWidget(ctx.ui, 'round-time', undefined)
    line = undefined
  })
}
