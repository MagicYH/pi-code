/**
 * The session's record of its subagents, so they are listed again after pi restarts
 * (docs/wiki/subagents/resume-design.md §3). It works like the todo list's: custom entries in the
 * parent session, written as things change and replayed at session_start. Unlike todos,
 * each entry holds one run, the whole session is read rather than the current branch (a
 * /tree rewind does not undo a subagent), and entries of the session a fork was made from
 * are skipped.
 *
 * How a subagent is started is not recorded: a session directory can sit inside a
 * repository, and running a command or hooks read from there would bypass project trust.
 * index.ts resolves the agent definition again before a restored run is messaged.
 */

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { AgentSource } from './agents.ts'
import { emptyUsage, type LastResult, type Run, type RunState, type WorkEntry } from './run-types.ts'
import type { UsageStats } from './types.ts'
import { worktreeNames, worktreeSuffix } from './worktree.ts'

export const RUN_ENTRY_TYPE = 'subagent-run'

type EntryState = 'active' | 'idle' | 'stopped' | 'crashed'

export interface RunEntry {
  v: 1
  id: string
  name?: string
  agent: string
  agentSource: AgentSource
  /** Only in a run's first entry: it can be long, and it never changes. */
  task?: string
  ownerSessionId: string
  state: EntryState
  error?: string
  wasInterrupted?: boolean
  /** `file` is a bare name: the directory follows from the parent session. */
  session: { id: string; file?: string }
  cwd: string
  /** The owner's entry a fork was copied up to; the session is the owner's. */
  fork?: { parentEntryId: string }
  /** The paths follow from the agent's name and this suffix, never from the record. */
  worktree?: { suffix: string; baseSha: string }
  unread?: number
  /** Without the reply's text, which is in the subagent's own session. */
  last?: Omit<LastResult, 'text'>
  usage: UsageStats
  log: WorkEntry[]
  messagesReceived: number
  remindedAt: number
  createdAt: number
  lastActiveAt: number
}

/** Messages the subagent may not have read yet, wherever they are waiting. */
function unreadMessages(run: Run): number {
  const pending = run.pending.filter((message) => !message.isTask).length
  return (run.unread ?? 0) + pending + (run.handshaking ?? 0) + (run.interruptCarry?.length ?? 0) + run.queue.steering.length + run.queue.followUp.length
}

function entryState(run: Run): EntryState {
  switch (run.state) {
    case 'queued':
    case 'starting':
    case 'running':
    case 'interrupted':
      return 'active'
    case 'idle':
    case 'closing':
    case 'parked':
      return run.pending.length > 0 ? 'active' : 'idle'
    case 'stopping':
    case 'stopped':
      return 'stopped'
    case 'crashed':
      return 'crashed'
  }
}

/** What makes a new entry worth writing: not usage or a running turn's progress, which
 * change all the time and ride along with the next entry. */
export function runSignature(run: Run): string {
  return JSON.stringify([entryState(run), run.session.file ? path.basename(run.session.file) : null, run.messagesReceived, run.last?.endedAt ?? null, run.error ?? null])
}

/** A run that would lose something if its session were left now: unlike the signature, this
 * counts work in progress and messages still on their way. A restored run nobody has
 * touched has nothing new to say, and may be another pi's to record. */
export function needsSnapshot(run: Run): boolean {
  if (run.restored) return false
  return ['queued', 'starting', 'running'].includes(run.state) || unreadMessages(run) > 0
}

export function runEntry(run: Run, first: boolean): RunEntry {
  const { text: _text, ...last } = run.last ?? ({} as LastResult)
  const unread = unreadMessages(run)
  return {
    v: 1,
    id: run.id,
    ...(run.name === undefined ? {} : { name: run.name }),
    agent: run.agent,
    agentSource: run.agentSource,
    ...(first ? { task: run.task } : {}),
    ownerSessionId: run.ownerSessionId,
    state: entryState(run),
    ...(run.error === undefined ? {} : { error: run.error }),
    ...(run.wasInterrupted ? { wasInterrupted: true } : {}),
    session: { id: run.session.id, ...(run.session.file ? { file: path.basename(run.session.file) } : {}) },
    cwd: run.cwd,
    ...(run.fork ? { fork: { parentEntryId: run.fork.parentEntryId } } : {}),
    ...(run.worktree ? { worktree: { suffix: worktreeSuffix(run.worktree), baseSha: run.worktree.baseSha } } : {}),
    ...(unread > 0 ? { unread } : {}),
    ...(run.last ? { last } : {}),
    usage: { ...run.usage },
    log: run.log.map((entry) => ({ ...entry })),
    messagesReceived: run.messagesReceived,
    remindedAt: run.remindedAt,
    createdAt: run.createdAt,
    lastActiveAt: run.lastActiveAt,
  }
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

const RUN_ID = /^sa-[0-9a-f]{8}$/
const ENTRY_STATES: ReadonlySet<unknown> = new Set<EntryState>(['active', 'idle', 'stopped', 'crashed'])
const SOURCES: ReadonlySet<unknown> = new Set<AgentSource>(['builtin', 'plugin', 'user', 'project'])
const OUTCOMES: ReadonlySet<unknown> = new Set<LastResult['outcome']>(['completed', 'error', 'partial', 'aborted'])

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const isOptionalText = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string'
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)

function usageOf(value: unknown): UsageStats {
  const usage = emptyUsage()
  if (isRecord(value)) for (const key of Object.keys(usage) as Array<keyof UsageStats>) usage[key] = count(value[key])
  return usage
}

function lastOf(value: unknown): LastResult | undefined {
  if (!isRecord(value) || !OUTCOMES.has(value.outcome) || !isText(value.summary) || !isOptionalText(value.needsInput) || !isOptionalText(value.errorMessage)) return undefined
  return {
    outcome: value.outcome as LastResult['outcome'],
    text: '',
    summary: value.summary,
    needsInput: value.needsInput,
    errorMessage: value.errorMessage,
    endedAt: count(value.endedAt),
    usage: usageOf(value.usage),
    turns: count(value.turns),
    toolCalls: count(value.toolCalls),
    durationMs: count(value.durationMs),
  }
}

function logOf(value: unknown): WorkEntry[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is WorkEntry => isRecord(entry) && ['task', 'message', 'result'].includes(entry.kind as string) && isText(entry.text) && typeof entry.at === 'number')
}

/** The recorded session file is a plain `.jsonl` name, never a path. */
function validSession(session: unknown): boolean {
  if (!isRecord(session) || !isText(session.id)) return false
  return session.file === undefined || (isText(session.file) && /^[^\\/]+\.jsonl$/.test(session.file))
}

function validFork(fork: unknown): boolean {
  return fork === undefined || (isRecord(fork) && isText(fork.parentEntryId))
}

function validWorktree(worktree: unknown): boolean {
  if (worktree === undefined) return true
  return isRecord(worktree) && isText(worktree.suffix) && /^[0-9a-f]{8}$/.test(worktree.suffix) && isText(worktree.baseSha) && /^[0-9a-f]{40,64}$/.test(worktree.baseSha)
}

/** The entry's data when every part that names a file, a process or a run is well formed. */
function validEntry(data: unknown): RunEntry | undefined {
  if (!isRecord(data) || data.v !== 1) return undefined
  const { id, name, agent, agentSource, task, ownerSessionId, state, error, session, cwd, worktree, fork } = data
  if (!isText(id) || !RUN_ID.test(id) || ![agent, ownerSessionId, cwd].every(isText) || ![name, task, error].every(isOptionalText)) return undefined
  if (!SOURCES.has(agentSource) || !ENTRY_STATES.has(state)) return undefined
  if (!validSession(session) || !validWorktree(worktree) || !validFork(fork)) return undefined
  return data as unknown as RunEntry
}

/** The latest entry of each run a session started, oldest run first. */
export function replayRunEntries(entries: ReadonlyArray<unknown>, ownerSessionId: string): RunEntry[] {
  const latest = new Map<string, RunEntry>()
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== 'custom' || entry.customType !== RUN_ENTRY_TYPE) continue
    const data = validEntry(entry.data)
    // A fork copies its parent's entries; the subagents stay the parent's.
    if (data?.ownerSessionId !== ownerSessionId) continue
    latest.set(data.id, { ...data, task: data.task ?? latest.get(data.id)?.task })
  }
  return [...latest.values()]
}

const RESTORED_STATE: Record<EntryState, RunState> = { active: 'interrupted', idle: 'parked', stopped: 'stopped', crashed: 'crashed' }

/** A run as it is after its session was left: no process, and nothing to start one with
 * until its agent definition is resolved again. `parentSession` is its owner's file. */
export function restoreRun(entry: RunEntry, sessionDir: string, parentSession?: string): Run {
  const file = entry.session.file === undefined ? undefined : path.join(sessionDir, entry.session.file)
  const usage = usageOf(entry.usage)
  // Without its history it must not carry on as if it remembered. One that never had a turn
  // has nothing to lose, unless it is a fork: the run manager starts it afresh with its task.
  const lost = (usage.turns > 0 || entry.fork !== undefined) && (file === undefined || !fs.existsSync(file))
  const state = lost ? 'crashed' : RESTORED_STATE[entry.state]
  const task = entry.task ?? ''
  return {
    id: entry.id,
    name: entry.name,
    agent: entry.agent,
    agentSource: entry.agentSource,
    task,
    ownerSessionId: entry.ownerSessionId,
    state,
    cwd: entry.cwd,
    spawn: { command: '', baseArgs: [], cwd: entry.cwd, env: {} },
    unprepared: true,
    restored: true,
    wasInterrupted: state === 'interrupted' || entry.wasInterrupted === true,
    unread: count(entry.unread),
    fork: entry.fork ? { parentEntryId: entry.fork.parentEntryId, ...(parentSession ? { parentSession } : {}) } : undefined,
    session: { id: entry.session.id, dir: sessionDir, file },
    generation: 0,
    pending: [],
    last: lastOf(entry.last),
    usage,
    textTail: '',
    activity: [],
    log: logOf(entry.log),
    queue: { steering: [], followUp: [] },
    messagesReceived: count(entry.messagesReceived),
    remindedAt: count(entry.remindedAt),
    createdAt: count(entry.createdAt),
    lastActiveAt: count(entry.lastActiveAt),
    lastEventAt: count(entry.lastActiveAt),
    thinkingTail: '',
    error: lost ? 'its session file is gone' : entry.error,
    stderrTail: '',
    worktree: entry.worktree ? { ...worktreeNames(entry.agent, entry.worktree.suffix), baseSha: entry.worktree.baseSha } : undefined,
  }
}

/** A session id for a run that has to start afresh. */
export function freshSessionId(runId: string): string {
  return `pi-code-${runId}-${randomUUID().slice(0, 8)}`
}
