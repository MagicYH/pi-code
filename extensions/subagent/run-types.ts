/**
 * The data model of an asynchronous subagent run (docs/wiki/subagents/messaging-design.md §4).
 * Types only, shared by the run manager, the event folding, the notifier and the text
 * the tools return.
 */

import type { AgentSource } from './agents.ts'
import type { RpcChild } from './rpc-child.ts'
import type { UsageStats } from './types.ts'
import type { AgentWorktree } from './worktree.ts'

/** The internal state. The model sees a coarser one, see visibleState(). `interrupted` is
 * only reached by restoring a run whose session was left before it finished
 * (docs/wiki/subagents/resume-design.md §4.1). */
export type RunState = 'queued' | 'starting' | 'running' | 'idle' | 'closing' | 'parked' | 'interrupted' | 'stopping' | 'stopped' | 'crashed'

/** What the model is shown: closing and parked are resource details it must not manage. */
export type VisibleState = 'queued' | 'running' | 'idle' | 'interrupted' | 'stopping' | 'stopped' | 'failed'

export type SegmentOutcome = 'completed' | 'error' | 'partial' | 'aborted'

export type CloseReason = 'idle-timeout' | 'capacity' | 'stop' | 'session-end'

export type Delivery = 'auto' | 'steer' | 'follow_up' | 'interrupt'

export interface SpawnSpec {
  command: string
  /** Everything but the session flags (--session-id/--session-dir/--session). */
  baseArgs: string[]
  cwd: string
  env: Record<string, string>
  /** The system prompt body, so a rebuild can rewrite a prompt file that is gone. */
  promptBody?: string
  maxTurns?: number
}

export interface PendingMessage {
  text: string
  delivery: Delivery
  receivedAt: number
  /** The first task of a fresh run: sent without the orchestrator prefix. */
  isTask?: boolean
}

export interface ActivityItem {
  at: number
  kind: 'tool' | 'retry' | 'compaction' | 'extension_error' | 'lifecycle' | 'ui'
  text: string
  /** For a tool: whether it finished, and whether it failed. */
  done?: boolean
  error?: boolean
}

export interface Segment {
  startedAt: number
  turns: number
  toolCalls: number
  usage: UsageStats
  abortReason?: 'interrupt' | 'maxTurns' | 'stop'
  /** Not started by a prompt of ours (the child woke itself). */
  unsolicited: boolean
  /** The last assistant message of this segment that carried text. */
  lastText: string
  lastStopReason?: string
  lastErrorMessage?: string
}

export interface LastResult {
  outcome: SegmentOutcome
  text: string
  /** One line: its `SUMMARY:` line, else the first line of its reply. */
  summary: string
  needsInput?: string
  errorMessage?: string
  endedAt: number
  usage: UsageStats
  turns: number
  toolCalls: number
  durationMs: number
}

/** One line of a subagent's work record: what it was given and what it reported. The
 * orchestrator routes follow-up work by it (docs/subagents.md, "Routing work"). */
export interface WorkEntry {
  at: number
  kind: 'task' | 'message' | 'result'
  text: string
  /** For a message: how it was delivered. */
  delivery?: Delivery
  /** For a result: how the turn ended, or 'needs-input' when it asked a question. */
  outcome?: SegmentOutcome | 'needs-input'
}

/** What a fork's session was copied from; its session file names the same (fork.ts). */
export interface RunFork {
  /** The entry of the owner's session the copy ends at. */
  parentEntryId: string
  /** The owner's session file; absent for a --no-session owner. */
  parentSession?: string
}

export interface Run {
  id: string
  name?: string
  agent: string
  agentSource: AgentSource
  /** The task it was first given, for listings. */
  task: string
  ownerSessionId: string
  state: RunState
  /** The directory it was asked to work in; spawn.cwd is its worktree when it has one. */
  cwd: string
  spawn: SpawnSpec
  /** Restored from the session's record: `spawn` is a placeholder until the agent
   * definition has been resolved again (index.ts does, before the first message). */
  unprepared?: boolean
  /** A restored run took this one's place; what it still has to report is out of date. */
  replaced?: boolean
  /** Restored and not messaged or stopped since, so the orchestrator is told about it. */
  restored?: boolean
  /** Its last work was cut off by pi exiting: the next prompt to its session says so. */
  wasInterrupted?: boolean
  /** Messages that may not have reached it before the session was left. */
  unread?: number
  /** Its worktree had to be recreated from its branch; the next prompt says so. */
  worktreeRecreated?: boolean
  /** Messages taken for a prompt that has not been accepted yet. */
  handshaking?: number
  /** Set for a fork: it started from a copy of its owner's conversation. */
  fork?: RunFork
  /** `file` is filled in by the first handshake, or at launch for a fork. */
  session: { id: string; dir: string; file?: string }
  child?: RpcChild
  /** +1 per child process; callbacks from an older child are dropped. */
  generation: number
  pending: PendingMessage[]
  segment?: Segment
  last?: LastResult
  usage: UsageStats
  textTail: string
  currentTool?: { name: string; startedAt: number; preview: string }
  activity: ActivityItem[]
  /** Its work record, oldest first; the first task is never dropped. */
  log: WorkEntry[]
  queue: { steering: string[]; followUp: string[] }
  messagesReceived: number
  /** messagesReceived at the last ping-pong reminder. */
  remindedAt: number
  createdAt: number
  lastActiveAt: number
  /** When its child last sent anything, or it was last given work. A running subagent
   * whose time here stops moving is stuck, or in one long silent step. */
  lastEventAt: number
  /** The orchestrator was told it went quiet, and nothing has been heard since. */
  stalled?: boolean
  /** The end of what it is thinking, or thought last. */
  thinkingTail: string
  idleTimer?: NodeJS.Timeout
  closeReason?: CloseReason
  /** Whether the child had processes of its own when it went idle; undefined if unknown. */
  hasDescendantsCached?: boolean
  lostBackgroundProcesses?: boolean
  /** Text interrupted out of the child's queue, resent with the interrupting message. */
  interruptCarry?: string[]
  error?: string
  stderrTail: string
  worktree?: AgentWorktree
  /** Removes the run's temp files (prompt file, a --no-session parent's session dir). */
  cleanup?: () => void
  /** The current --system-prompt file, rebuilt from promptBody when missing. */
  promptFile?: string
}

export function visibleState(state: RunState): VisibleState {
  switch (state) {
    case 'queued':
      return 'queued'
    case 'starting':
    case 'running':
      return 'running'
    case 'idle':
    case 'closing':
    case 'parked':
      return 'idle'
    case 'interrupted':
      return 'interrupted'
    case 'stopping':
      return 'stopping'
    case 'stopped':
      return 'stopped'
    case 'crashed':
      return 'failed'
  }
}

export function emptyUsage(): UsageStats {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 }
}
