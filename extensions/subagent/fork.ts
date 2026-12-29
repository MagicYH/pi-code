/**
 * Forks: subagents that start from a copy of the main conversation
 * (docs/wiki/subagents/fork-design.md).
 *
 * The copy is what pi's /clone makes, the active branch in a session file of its own, but
 * taken from the entries in memory. /clone opens the session file again, and pi appends to a
 * file whose last line is unfinished when it opens it; the main session is never touched.
 */

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { errorMessage, isRecord } from '../internal/values.ts'
import type { AgentConfig } from './agents.ts'
import { SUBAGENT_SYSTEM_NOTE } from './child.ts'
import type { RunFork } from './run-types.ts'

const FORK_AGENT = 'fork'

/** The custom entry that ends the copied part of a fork's session and says where it is from. */
export const FORK_ENTRY_TYPE = 'subagent-fork'

export interface ForkOrigin {
  v: 1
  runId: string
  parentSessionId: string
  /** Absent for a --no-session parent. */
  parentSession?: string
  /** The parent's entry the copy ends at: the message that called the subagent tool. */
  parentEntryId: string
  /** The tools active in the parent, which are the fork's too. */
  tools?: string[]
}

/** The bundled fork agent, not a user's or a project's agent of the same name. */
export function isForkAgent(agent: Pick<AgentConfig, 'name' | 'source'>): boolean {
  return agent.source === 'builtin' && agent.name === FORK_AGENT
}

/** What a restored fork runs as. It has no definition to look up. */
export const FORK_CONFIG: AgentConfig = { name: FORK_AGENT, description: '', systemPrompt: '', source: 'builtin', filePath: '' }

type Source = Pick<ExtensionContext['sessionManager'], 'getBranch' | 'getHeader' | 'getSessionId' | 'getSessionFile'>
type Entry = ReturnType<Source['getBranch']>[number]

interface ToolCall {
  id: string
  name: string
}

/** The calls of the branch's last assistant message that have no result yet. */
function openCalls(branch: ReadonlyArray<Entry>): ToolCall[] {
  const answered = new Set<string>()
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]
    if (entry.type !== 'message') continue
    if (entry.message.role === 'toolResult') answered.add(entry.message.toolCallId)
    if (entry.message.role === 'assistant') return entry.message.content.flatMap((part) => (part.type === 'toolCall' && !answered.has(part.id) ? [{ id: part.id, name: part.name }] : []))
  }
  return []
}

const FORKED_HERE = '[The conversation was forked here. You are the fork this call started; your task follows.]'
const NOT_IN_FORK = '[The conversation was forked while this call was running. Its result went to the main agent.]'

/** Write a copy of `source`'s active branch to a session file of its own. Every open tool
 * call gets a result, as model APIs require. */
export function cloneSession(source: Source, target: { dir: string; cwd: string; sessionId: string; runId: string; toolCallId: string; tools?: string[] }): { file: string; fork: RunFork } | { error: string } {
  const branch = source.getBranch()
  const leaf = branch.at(-1)
  if (!leaf) return { error: 'this session has no conversation to fork yet' }
  const parentSession = source.getSessionFile()
  const now = new Date()
  const timestamp = now.toISOString()

  const added: unknown[] = []
  let parentId = leaf.id
  const add = (entry: Record<string, unknown>): void => {
    const id = randomUUID().slice(0, 13)
    added.push({ ...entry, id, parentId, timestamp })
    parentId = id
  }
  for (const call of openCalls(branch)) {
    const text = call.id === target.toolCallId ? FORKED_HERE : NOT_IN_FORK
    add({ type: 'message', message: { role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{ type: 'text', text }], isError: false, timestamp: now.getTime() } })
  }
  const origin: ForkOrigin = { v: 1, runId: target.runId, parentSessionId: source.getSessionId(), ...(parentSession ? { parentSession } : {}), parentEntryId: leaf.id, ...(target.tools ? { tools: target.tools } : {}) }
  add({ type: 'custom', customType: FORK_ENTRY_TYPE, data: origin })

  const header = { type: 'session', version: source.getHeader()?.version, id: target.sessionId, timestamp, cwd: target.cwd, ...(parentSession ? { parentSession } : {}) }
  const file = path.join(target.dir, `${timestamp.replace(/[:.]/g, '-')}_${target.sessionId}.jsonl`)
  try {
    fs.writeFileSync(file, [header, ...branch, ...added].map((entry) => `${JSON.stringify(entry)}\n`).join(''), { flag: 'wx' })
  } catch (error) {
    return { error: `the conversation could not be copied: ${errorMessage(error)}` }
  }
  return { file, fork: { parentEntryId: leaf.id, ...(parentSession ? { parentSession } : {}) } }
}

/** Where a session was forked from; undefined for one that is not a fork's. Its own marker is
 * the last: a fork's session that was opened and forked again holds an earlier one too. */
export function forkOrigin(entries: ReadonlyArray<unknown>): ForkOrigin | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]
    if (!isRecord(entry) || entry.type !== 'custom' || entry.customType !== FORK_ENTRY_TYPE) continue
    const { data } = entry
    return isRecord(data) && typeof data.parentSessionId === 'string' ? (data as unknown as ForkOrigin) : undefined
  }
  return undefined
}

/** Whether a fork's session holds anything said after the copy, so that its task reached it. */
export function forkHasTask(file: string): boolean {
  const text = fs.readFileSync(file, 'utf-8')
  // Quotes inside a message are escaped in the file, so neither can match in one.
  return text.includes('"role":"user"', text.lastIndexOf(`"customType":"${FORK_ENTRY_TYPE}"`))
}

/** The fork's first prompt. What another subagent is told in its system prompt is said here:
 * the system prompt is the main agent's, unchanged. */
export function forkPrompt(task: string): string {
  return [
    '[You are now a fork: a subagent that started from a copy of the conversation above. The main agent goes on with that conversation without you.',
    'The conversation is background. Do only the task below. Do not continue other work from it, such as open todos, earlier requests or what other subagents are doing.',
    'You work in the same directory as the main agent, so change only what the task needs.',
    'The subagent, subagent_message and question tools do not work for you: do the work yourself. Neither do monitor and bash run_in_background, and a command still running at its timeout is stopped.',
    `${SUBAGENT_SYSTEM_NOTE}]`,
    '',
    task,
  ].join('\n')
}
