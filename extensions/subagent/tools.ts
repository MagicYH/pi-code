/**
 * What the subagent tools are to the model and the TUI: everything but what they do. A fork
 * declares them too, exactly as the main agent does, and refuses to run them (fork-child.ts).
 */

import type { Theme } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { SubagentMessageParams, type SubagentMessageParamsStatic, SubagentParams, type SubagentParamsStatic } from './params.ts'
import { SUBAGENT_GUIDELINES } from './registry-text.ts'

const preview = (text: string): string => (text.length > 60 ? `${text.slice(0, 60)}...` : text)

/** The subagent call as the TUI shows it, after the tool title. */
function callSummary(args: SubagentParamsStatic, theme: Theme): string {
  if (args.status !== undefined) return theme.fg('muted', args.status === true ? 'status' : `status ${String(args.status)}`)
  if (args.cancel) return theme.fg('warning', `cancel ${args.cancel}`)
  const tasks = args.tasks ?? []
  if (tasks.length > 0) {
    const lines = tasks.slice(0, 3).map((task) => `\n  ${theme.fg('accent', task.agent)}${theme.fg('dim', ` ${preview(task.task)}`)}`)
    const more = tasks.length > 3 ? `\n  ${theme.fg('muted', `... +${tasks.length - 3} more`)}` : ''
    return `${theme.fg('accent', `${tasks.length} in background`)}${lines.join('')}${more}`
  }
  const head = theme.fg('accent', args.agent ?? args.resume ?? '...') + (args.name ? theme.fg('muted', ` (${args.name})`) : '')
  return args.task ? `${head}\n  ${theme.fg('dim', preview(args.task))}` : head
}

interface ToolText {
  content: ReadonlyArray<{ type: string; text?: string }>
}

export const SUBAGENT_TOOL = {
  name: 'subagent',
  label: 'Subagent',
  description: [
    'Delegate a task to a specialized agent that works on it separately and reports back. Use it when something in the code has to be found or understood (Explore), when something has to be thought through before acting (Plan), when there is concrete work to complete, such as changing code, running tests, tracking down a failure or deploying (general-purpose), and to run pieces of work that do not depend on each other in parallel. When the work builds on this conversation and a task text could not carry that, use fork: it starts with a copy of the whole conversation.',
    'Start one with {agent, task} (optionally name), several independent ones in one call with tasks: [...]. Only a fork has seen this conversation: for any other subagent the task must say what to do, what you already know, and what to report.',
    'Subagents run in the background: the call returns at once with each id, and a notification brings the result each time a subagent finishes a turn. Meanwhile do other work, not the work you gave it, or end your turn: the notification resumes you. Do not poll status or guess results.',
    "Send answers, corrections and follow-ups on a subagent's own work to it with subagent_message (it keeps its full history); start a new subagent for unrelated work.",
    'status: true lists them, status: "<id or name>" shows one; cancel: "<id or name>" or "all" stops them.',
    'To run steps in sequence, start the next subagent after the previous one reports.',
    'Agents come from ~/.claude/agents and ~/.pi/agent/agents, plus project .claude/agents and .pi/agents once the project is trusted.',
  ].join(' '),
  promptSnippet: 'Delegate a task to a specialized agent (Explore, Plan, general-purpose, fork, ...) that works on it separately and reports back',
  promptGuidelines: SUBAGENT_GUIDELINES,
  parameters: SubagentParams,

  renderCall(args: SubagentParamsStatic, theme: Theme) {
    return new Text(theme.fg('toolTitle', theme.bold('subagent ')) + callSummary(args, theme), 0, 0)
  },

  renderResult(result: ToolText) {
    const text = result.content[0]
    return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0)
  },
}

export const SUBAGENT_MESSAGE_TOOL = {
  name: 'subagent_message',
  label: 'Subagent message',
  description: [
    'Send a message to a subagent you started (by id or name): an answer to its question, a correction, or follow-up work that builds on what it already did. Unrelated work belongs to a new subagent.',
    'A running subagent reads it before its next model call; an idle one starts working on it; one whose process was closed is restored with its full history.',
    'delivery: "follow_up" waits until its current work is done; "interrupt" aborts its current step first.',
    'The reply arrives as a notification when it finishes the turn; do not poll.',
  ].join(' '),
  promptSnippet: 'Answer, correct or give follow-up work to a subagent you started',
  parameters: SubagentMessageParams,

  renderCall(args: SubagentMessageParamsStatic, theme: Theme) {
    const delivery = args.delivery && args.delivery !== 'auto' ? theme.fg('muted', ` [${args.delivery}]`) : ''
    return new Text(`${theme.fg('toolTitle', theme.bold('message '))}${theme.fg('accent', args.to)}${delivery}\n  ${theme.fg('dim', preview(args.message))}`, 0, 0)
  },

  renderResult(result: ToolText) {
    const text = result.content[0]
    return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0)
  },
}
