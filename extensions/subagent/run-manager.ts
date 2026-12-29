/**
 * The asynchronous subagent runs: registry, state machine, slots and queue, idle
 * timers, message delivery and transparent rebuilds. docs/wiki/subagents/messaging-design.md
 * §5 is the contract; each transition below carries its row id (Q-1 … X-3) so the code
 * and the transition table can be read side by side.
 *
 * It never touches a child's stdio itself (RpcChild does) and builds no text the model
 * reads (registry-text.ts does); what happens is reported through the injected deps.
 */

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { connectTimeoutMs, MAX_TIMER_MS } from '../internal/mcp-timeout.ts'
import { sharedSlot } from '../internal/shared-slot.ts'
import { errorMessage } from '../internal/values.ts'
import { taskWithStartContext } from './child.ts'
import { hasDescendants } from './descendants.ts'
import { forkHasTask, forkPrompt } from './fork.ts'
import { RpcChild, type RpcChildOptions, type RpcEvent } from './rpc-child.ts'
import { foldEvent, markActive, needsInputOf, oneLine, pushActivity, pushWork, summaryOf } from './run-events.ts'
import { acquireLock, lockFile, lockHolder, releaseLock } from './run-lock.ts'
import { freshSessionId } from './run-log.ts'
import { type CloseReason, type Delivery, emptyUsage, type LastResult, type PendingMessage, type Run, type RunFork, type RunState, type Segment, type SegmentOutcome, type SpawnSpec } from './run-types.ts'
import type { AgentWorktree } from './worktree.ts'

/** What a finished segment, a crash, a quiet spell or a user's stop tells the orchestrator. */
export type Notice =
  | { kind: 'segment'; run: Run; result: LastResult; contextPercent?: number; lostBackgroundProcesses: boolean; reminder: boolean; unsolicited: boolean }
  | { kind: 'crashed'; run: Run; error: string; stderrTail: string }
  | { kind: 'stalled'; run: Run; silentMs: number }
  | { kind: 'user-stop'; run: Run }

export interface PhaseEvent {
  phase: 'start' | 'stop'
  agentType: string
  agentId: string
  ownerSessionId: string
  lastAssistantMessage?: string
  transcriptPath?: string
}

export interface ManagerDeps {
  spawn: (options: RpcChildOptions) => RpcChild | { error: Error }
  startHooks: (agentType: string, agentId: string) => Promise<string[]>
  phase: (event: PhaseEvent) => void
  notify: (notice: Notice) => void
  descendants: (pid: number) => Promise<boolean | undefined>
  now: () => number
}

export interface ManagerConfig {
  maxLive: number
  idleTtlMs: number
  /** How long a running subagent may send nothing before the orchestrator is told. */
  stallMs: number
  retain: number
  timeouts: { getState: number; prompt: number; clearQueue: number; abort: number; stats: number; stopCommands: number }
  shutdown: { graceMs: number; termMs: number }
}

export const DEFAULT_CONFIG: ManagerConfig = {
  maxLive: 8,
  idleTtlMs: 600_000,
  stallMs: 600_000,
  retain: 50,
  timeouts: { getState: 15_000, prompt: 30_000, clearQueue: 5_000, abort: 15_000, stats: 2_000, stopCommands: 5_000 },
  shutdown: { graceMs: 3_000, termMs: 5_000 },
}

/** Read the tunables from the environment (§17); bad values fall back to defaults. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ManagerConfig {
  const int = (name: string, fallback: number, min: number): number => {
    const raw = env[name]
    if (raw === undefined || raw.trim() === '') return fallback
    const value = Number(raw)
    return Number.isInteger(value) && value >= min ? value : fallback
  }
  return { ...DEFAULT_CONFIG, maxLive: int('PI_CODE_SUBAGENT_MAX_LIVE', DEFAULT_CONFIG.maxLive, 1), idleTtlMs: int('PI_CODE_SUBAGENT_IDLE_TTL_MS', DEFAULT_CONFIG.idleTtlMs, 0), stallMs: int('PI_CODE_SUBAGENT_STALL_MS', DEFAULT_CONFIG.stallMs, 1) }
}

export interface LaunchSpec {
  /** Preset so the agent's hook environment can carry it; generated when absent. */
  id?: string
  agent: string
  agentSource: Run['agentSource']
  task: string
  name?: string
  ownerSessionId: string
  /** The directory asked for, when it is not spawn.cwd (a worktree). */
  cwd?: string
  spawn: SpawnSpec
  sessionDir: string
  /** For a fork: the copy of the conversation it starts from. */
  forked?: { sessionId: string; file: string; fork: RunFork }
  worktree?: AgentWorktree
  cleanup?: () => void
}

export type SendOutcome = 'steered' | 'queued_follow_up' | 'interrupting' | 'prompted' | 'resuming' | 'queued'
export type SendResult = { ok: true; run: Run; outcome: SendOutcome } | { ok: false; error: string; run?: Run }

export const MESSAGE_PREFIX = '[Message from the orchestrating agent]'

/** Opens the prompt that resumes a subagent pi exited on: a killed process leaves no trace
 * of the interruption in its history. */
export const INTERRUPTED_NOTE = '[Note: the main process exited while you were working, and you were stopped mid-turn. A command in flight may or may not have finished. Check the current state before repeating anything with side effects.]'
export const WORKTREE_NOTE = '[Note: your worktree was recreated from its branch; any uncommitted changes were lost.]'

/** States in which a run holds a slot. */
const LIVE_STATES: ReadonlySet<RunState> = new Set(['starting', 'running', 'idle', 'closing', 'stopping'])
/** States that count as background work still in progress (Claude's idle_prompt hold). */
const ACTIVE_STATES: ReadonlySet<RunState> = new Set(['queued', 'starting', 'running', 'stopping'])
/** States a run can be dropped from the registry in. */
const RESTING_STATES: ReadonlySet<RunState> = new Set(['parked', 'interrupted', 'stopped', 'crashed'])

const PING_PONG_FIRST = 20
const PING_PONG_EVERY = 10

export function newRunId(): string {
  return `sa-${randomUUID().replaceAll('-', '').slice(0, 8)}`
}

/** A message as the child reads it: the first task as given, anything later prefixed. */
function messageText(message: PendingMessage): string {
  return message.isTask ? message.text : `${MESSAGE_PREFIX}\n${message.text}`
}

/** §7.2: arrival order, follow-ups last, the first task first. */
export function composePending(messages: PendingMessage[]): string {
  const task = messages.filter((m) => m.isTask)
  const follow = messages.filter((m) => !m.isTask && m.delivery === 'follow_up')
  const rest = messages.filter((m) => !m.isTask && m.delivery !== 'follow_up')
  return [...task, ...rest, ...follow].map(messageText).join('\n\n')
}

/** §5.4: how a settled segment ended. */
export function segmentOutcome(segment: NonNullable<Run['segment']>, aborted: boolean): SegmentOutcome {
  if (segment.abortReason === 'maxTurns') return 'partial'
  if (aborted) return 'aborted'
  if (segment.lastStopReason === 'error' || segment.lastStopReason === 'length') return 'error'
  return 'completed'
}

/** A result's line in the work record: its summary, and the question if it asked one. */
function workResultText(summary: string | undefined, needsInput: string | undefined): string {
  if (!needsInput) return summary ?? '(no text output)'
  return summary ? `${summary} — asks: ${needsInput}` : `asks: ${needsInput}`
}

const inUseText = (pid?: number): string => `it is in use by another pi process${pid === undefined ? '' : ` (pid ${pid})`}; use it there, or close that session first`

export class RunManager {
  readonly runs = new Map<string, Run>()
  readonly waitQueue: string[] = []
  /** Children still exiting whose run has been replaced by a restored one, by run id. */
  private readonly leaving = new Map<string, Promise<unknown>>()
  /** The session on screen: what other sessions left behind is dropped once it rests. */
  private currentOwner: string | undefined
  /** Segment notices still waiting on their context figure, per run id. */
  private readonly noticesInFlight = new Map<string, number>()
  private deps: ManagerDeps
  config: ManagerConfig
  private listeners = new Set<() => void>()

  constructor(deps: ManagerDeps, config: ManagerConfig = DEFAULT_CONFIG) {
    this.deps = deps
    this.config = config
  }

  /** A /reload re-registers the extension: newer deps replace the old instance's. */
  setDeps(deps: Partial<ManagerDeps>): void {
    this.deps = { ...this.deps, ...deps }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Resolves on the next change to any run. */
  whenChanged(): Promise<void> {
    return new Promise((resolve) => {
      const off = this.onChange(() => {
        off()
        resolve()
      })
    })
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // a widget refresh must never break a transition
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  /** Runs holding a slot. */
  live(): number {
    let count = this.leaving.size
    for (const run of this.runs.values()) if (LIVE_STATES.has(run.state) || run.child) count++
    return count
  }

  /** Runs still doing background work: queued, starting, running or stopping. */
  private active(owner?: string): Run[] {
    return this.list(owner).filter((run) => {
      // So does a run whose notice is still being prepared, or one holding messages it has
      // yet to start on (closing, or parked waiting for a slot): a print-mode parent that
      // saw either as idle would end its run and lose the result.
      const waking = (run.state === 'closing' || run.state === 'parked') && run.pending.length > 0
      return ACTIVE_STATES.has(run.state) || waking || (this.noticesInFlight.get(run.id) ?? 0) > 0
    })
  }

  activeCount(owner?: string): number {
    return this.active(owner).length
  }

  /** How much longer the owner's subagents are worth waiting for: until each has been
   * silent for twice stallMs, so the orchestrator is told after the first half and has the
   * second to act on it. 0 when none is active. */
  patienceMs(owner: string): number {
    const now = this.deps.now()
    return Math.max(0, ...this.active(owner).map((run) => run.lastEventAt + 2 * this.config.stallMs - now))
  }

  list(owner?: string): Run[] {
    return [...this.runs.values()].filter((run) => owner === undefined || run.ownerSessionId === owner)
  }

  /** By id, or by name within the owner's runs. */
  find(ref: string, owner?: string): Run | undefined {
    const byId = this.runs.get(ref)
    if (byId && (owner === undefined || byId.ownerSessionId === owner)) return byId
    return this.list(owner).find((run) => run.name === ref)
  }

  /** Whether a crashed run can be brought back (P-2). */
  resumable(run: Run): boolean {
    if (run.state !== 'crashed') return true
    // An unprepared run's worktree may have to be brought back first.
    return Boolean(run.session.file && fs.existsSync(run.session.file) && (run.unprepared || fs.existsSync(run.spawn.cwd)))
  }

  async contextPercent(run: Run): Promise<number | undefined> {
    if (!run.child || run.child.hasExited) return undefined
    try {
      const stats = await run.child.call<{ contextUsage?: { percent?: number | null } }>({ type: 'get_session_stats' }, this.config.timeouts.stats)
      const percent = stats?.contextUsage?.percent
      return typeof percent === 'number' ? percent : undefined
    } catch {
      return undefined
    }
  }

  // ---------------------------------------------------------------------------
  // Launch
  // ---------------------------------------------------------------------------

  launch(spec: LaunchSpec): Run {
    const now = this.deps.now()
    const id = spec.id ?? newRunId()
    const run: Run = {
      id,
      name: spec.name,
      agent: spec.agent,
      agentSource: spec.agentSource,
      task: spec.task,
      ownerSessionId: spec.ownerSessionId,
      state: 'queued',
      cwd: spec.cwd ?? spec.spawn.cwd,
      spawn: spec.spawn,
      fork: spec.forked?.fork,
      session: { id: spec.forked?.sessionId ?? freshSessionId(id), dir: spec.sessionDir, file: spec.forked?.file },
      generation: 0,
      pending: [{ text: spec.task, delivery: 'auto', receivedAt: now, isTask: true }],
      usage: emptyUsage(),
      textTail: '',
      activity: [],
      log: [{ at: now, kind: 'task', text: oneLine(spec.task) }],
      queue: { steering: [], followUp: [] },
      messagesReceived: 0,
      remindedAt: 0,
      createdAt: now,
      lastActiveAt: now,
      lastEventAt: now,
      thinkingTail: '',
      stderrTail: '',
      worktree: spec.worktree,
      cleanup: spec.cleanup,
    }
    this.runs.set(id, run)
    this.requestSlot(run)
    this.changed()
    return run
  }

  // ---------------------------------------------------------------------------
  // Restore (docs/wiki/subagents/resume-design.md)
  // ---------------------------------------------------------------------------

  /** The session now on screen. */
  setOwner(owner: string): void {
    this.currentOwner = owner
    this.prune()
  }

  /** Take in runs restored from a session's record. One still in memory (its session was
   * left moments ago) is replaced: its record says what it was doing, the run itself only
   * that it was stopped. Its child may still be exiting, so a restart waits for that. */
  adopt(runs: ReadonlyArray<Run>): void {
    for (const run of runs) {
      const previous = this.runs.get(run.id)
      if (previous) {
        previous.replaced = true
        this.leaveIdle(previous)
        this.removeFromQueue(previous)
        run.cleanup = previous.cleanup
        previous.cleanup = undefined
        if (previous.child && !previous.child.hasExited) {
          const gone = previous.child.shutdown(this.config.shutdown).then(() => {
            if (this.leaving.get(run.id) === gone) this.leaving.delete(run.id)
            this.pump()
          })
          this.leaving.set(run.id, gone)
        }
      }
      this.runs.set(run.id, run)
    }
    this.prune()
    this.changed()
  }

  /** Give a restored run what it needs to start a process again. */
  prepare(run: Run, spec: Pick<LaunchSpec, 'agentSource' | 'spawn' | 'worktree' | 'cleanup'>): void {
    const previous = run.cleanup
    run.cleanup = () => {
      previous?.()
      spec.cleanup?.()
    }
    run.agentSource = spec.agentSource
    run.spawn = spec.spawn
    run.worktree = spec.worktree
    run.unprepared = undefined
  }

  // ---------------------------------------------------------------------------
  // Slots (§9.2, §9.3)
  // ---------------------------------------------------------------------------

  private requestSlot(run: Run): void {
    if (this.live() < this.config.maxLive) {
      void this.startChild(run)
      return
    }
    run.state = 'queued'
    if (!this.waitQueue.includes(run.id)) this.waitQueue.push(run.id)
    this.evictOne()
  }

  private pump(): void {
    while (this.live() < this.config.maxLive && this.waitQueue.length > 0) {
      const run = this.runs.get(this.waitQueue.shift() as string)
      if (run?.state === 'queued') void this.startChild(run)
    }
    if (this.waitQueue.length > 0) this.evictOne()
    this.prune()
    this.changed()
  }

  private evictOne(): void {
    const runs = [...this.runs.values()]
    if (runs.some((run) => run.state === 'closing')) return
    const candidates = runs.filter((run) => run.state === 'idle')
    if (candidates.length === 0) return
    candidates.sort((a, b) => Number(a.hasDescendantsCached === true) - Number(b.hasDescendantsCached === true) || a.lastActiveAt - b.lastActiveAt)
    void this.beginClose(candidates[0], 'capacity') // I-4
  }

  /** P-5: a session's resting runs beyond the retention count leave the registry, oldest
   * first. So do all of a session that is no longer on screen: coming back restores them
   * from its record. */
  private prune(): void {
    const resting = [...this.runs.values()].filter((run) => RESTING_STATES.has(run.state) && !run.child)
    for (const owner of new Set(resting.map((run) => run.ownerSessionId))) {
      const mine = resting.filter((run) => run.ownerSessionId === owner).sort((a, b) => a.lastActiveAt - b.lastActiveAt)
      const left = this.currentOwner !== undefined && owner !== this.currentOwner
      const excess = left ? mine.length : mine.length - this.config.retain
      for (const run of mine.slice(0, Math.max(0, excess))) this.forget(run)
    }
  }

  private forget(run: Run): void {
    this.runs.delete(run.id)
    try {
      run.cleanup?.()
    } catch {
      // temp files only
    }
    run.cleanup = undefined
  }

  // ---------------------------------------------------------------------------
  // Child start (§6.9, §10)
  // ---------------------------------------------------------------------------

  /** Point --system-prompt at a file that exists, rewriting it from the body if needed. */
  private ensurePromptFile(run: Run): void {
    const args = run.spawn.baseArgs
    const flag = args.indexOf('--system-prompt')
    if (flag === -1 || !run.spawn.promptBody) return
    const current = args[flag + 1]
    if (current && fs.existsSync(current)) return
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-'))
      const file = path.join(dir, 'prompt.md')
      fs.writeFileSync(file, run.spawn.promptBody, { mode: 0o600 })
      const rebuilt = [...args]
      rebuilt[flag + 1] = file
      run.spawn = { ...run.spawn, baseArgs: rebuilt }
      const previous = run.cleanup
      run.cleanup = () => {
        previous?.()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    } catch (error) {
      // Without the file, pi would read the path as prompt text; drop the pair instead.
      pushActivity(run, { kind: 'lifecycle', text: `agent prompt could not be rewritten, continuing without it: ${errorMessage(error)}` }, this.deps.now())
      run.spawn = { ...run.spawn, baseArgs: args.filter((_arg, index) => index !== flag && index !== flag + 1) }
    }
  }

  /** A child that got as far as naming its session file but never a prompt leaves no file:
   * there is no history to resume, so the run starts over under a new session id. */
  private dropEmptySession(run: Run): void {
    if (run.usage.turns > 0 || run.fork || run.session.file === undefined || fs.existsSync(run.session.file)) return
    run.session = { id: freshSessionId(run.id), dir: run.session.dir }
  }

  /** The child of an earlier start is gone and no other process has the session open, or
   * why it cannot be opened. */
  private async sessionFree(run: Run, earlier: RpcChild | undefined): Promise<string | undefined> {
    await Promise.all([this.leaving.get(run.id), earlier && !earlier.hasExited ? earlier.shutdown(this.config.shutdown) : undefined])
    const holder = await lockHolder(lockFile(run.session.dir, run.id))
    return holder === undefined ? undefined : inUseText(holder)
  }

  private async startChild(run: Run): Promise<void> {
    this.dropEmptySession(run)
    const rebuild = run.session.file !== undefined
    const earlier = run.child
    run.child = undefined
    const gen = ++run.generation
    run.state = 'starting'
    run.error = undefined
    run.closeReason = undefined
    markActive(run, this.deps.now())
    this.removeFromQueue(run)
    this.changed()
    const stillStarting = (): boolean => run.generation === gen && run.state === 'starting'

    if (rebuild && !fs.existsSync(run.spawn.cwd)) {
      this.crash(run, 'its working directory no longer exists')
      return
    }
    if (run.fork && !(run.session.file && fs.existsSync(run.session.file))) {
      this.crash(run, 'its session file is gone')
      return
    }
    const busy = await this.sessionFree(run, earlier)
    if (!stillStarting()) return
    if (busy) {
      this.crash(run, busy)
      return
    }
    this.ensurePromptFile(run)
    const contexts = await this.deps.startHooks(run.agent, run.id)
    if (!stillStarting()) return

    // A fork's session exists from the start, so its file says whether its task reached it.
    const untold = run.fork ? !forkHasTask(run.session.file as string) : !rebuild && run.wasInterrupted === true
    const lock = lockFile(run.session.dir, run.id)
    const sessionArgs = rebuild ? ['--session', run.session.file as string] : ['--session-id', run.session.id, '--session-dir', run.session.dir]
    const child = this.deps.spawn({
      command: run.spawn.command,
      args: [...run.spawn.baseArgs, ...sessionArgs],
      cwd: run.spawn.cwd,
      env: { ...process.env, ...run.spawn.env, PI_CODE_SUBAGENT: '1' },
      onEvent: (event) => this.onEvent(run, gen, event),
      onExit: (info) => {
        if (!('error' in child)) releaseLock(lock, child.pid)
        this.onExit(run, gen, info.code, info.signal, info.stderrTail)
      },
    })
    if ('error' in child) {
      this.crash(run, `could not start: ${child.error.message}`) // S-2
      return
    }
    run.child = child
    pushActivity(run, { kind: 'lifecycle', text: rebuild && !untold ? 'process rebuilt from its session' : 'process started' }, this.deps.now())

    const taken = run.pending.splice(0)
    // A run cut off before it got its task: a message alone would make no sense to it.
    if (untold && run.task && !taken.some((m) => m.isTask)) taken.unshift({ text: run.task, delivery: 'auto', receivedAt: run.createdAt, isTask: true })
    run.handshaking = taken.filter((m) => !m.isTask).length
    try {
      const state = await child.call<{ sessionFile?: string; messageCount?: number }>({ type: 'get_state' }, this.config.timeouts.getState)
      if (!stillStarting()) return
      if (rebuild) {
        if (state?.sessionFile !== run.session.file || !state?.messageCount) {
          this.crash(run, `its session was not restored (expected ${run.session.file}, got ${state?.sessionFile ?? 'none'} with ${state?.messageCount ?? 0} messages)`) // S-3
          return
        }
      } else if (state?.sessionFile) {
        run.session.file = state.sessionFile
      }
      const locked = await acquireLock(lock, child.pid)
      if (!stillStarting()) {
        // Stopped meanwhile; an exit that came first had no lock to release.
        if (locked && child.hasExited) releaseLock(lock, child.pid)
        return
      }
      if (!locked) {
        this.crash(run, inUseText())
        return
      }
      // No set_steering_mode: pi saves it to the user's global settings.json, which would
      // change the user's own sessions and race with other children reading that file.
      const messages = composePending(taken)
      const notes = [rebuild && run.wasInterrupted ? INTERRUPTED_NOTE : '', run.worktreeRecreated ? WORKTREE_NOTE : '']
      const task = (): string => (run.fork ? forkPrompt(taskWithStartContext(messages, contexts)) : taskWithStartContext(messages, contexts))
      const first = taken.some((m) => m.isTask) ? task() : [contexts.filter(Boolean).join('\n'), ...notes, messages].filter(Boolean).join('\n\n')
      // S-1: running from the moment the prompt goes out. The child's whole turn can reach
      // us in the same read as the prompt's reply, and its agent_settled must find a
      // running run with a segment, or the result would be dropped as a stray settle.
      run.state = 'running'
      this.ensureSegment(run, false)
      run.lastActiveAt = this.deps.now()
      this.changed()
      // The child answers its first prompt only once it has waited for its MCP servers, for up
      // to MCP_TIMEOUT (mcp/index.ts waitForNativeTools).
      const patience = Math.min(this.config.timeouts.prompt + connectTimeoutMs(), MAX_TIMER_MS)
      const accepted = await child.call<{ disposition?: string }>({ type: 'prompt', message: first, streamingBehavior: 'steer' }, patience)
      if (run.generation !== gen) return
      run.handshaking = undefined
      run.wasInterrupted = undefined
      run.worktreeRecreated = undefined
      if (accepted?.disposition === 'handled' && run.state === 'running') {
        this.crash(run, 'the child handled the task as a command instead of starting work') // S-2
        return
      }
    } catch (error) {
      if (!rebuild && !run.session.file) run.pending.unshift(...taken)
      if (run.generation === gen && (run.state === 'starting' || run.state === 'running')) this.crash(run, `startup failed: ${errorMessage(error)}`) // S-2
      return
    }
    // S-4: anything that arrived during the handshake goes out now (if the turn already
    // ended, endSegment sent it).
    if (run.state === 'running' && run.pending.length > 0) await this.promptRunning(run, run.pending.splice(0))
  }

  private removeFromQueue(run: Run): void {
    const index = this.waitQueue.indexOf(run.id)
    if (index !== -1) this.waitQueue.splice(index, 1)
  }

  // ---------------------------------------------------------------------------
  // Events (§6.10)
  // ---------------------------------------------------------------------------

  private ensureSegment(run: Run, unsolicited: boolean): void {
    if (run.segment) return
    run.segment = { startedAt: this.deps.now(), turns: 0, toolCalls: 0, usage: emptyUsage(), unsolicited, lastText: '' }
    markActive(run, run.segment.startedAt)
    this.watchForStall(run, run.segment, this.config.stallMs)
    this.deps.phase({ phase: 'start', agentType: run.agent, agentId: run.id, ownerSessionId: run.ownerSessionId })
  }

  /** Tell the orchestrator once when a working child has sent nothing for stallMs. The
   * child is left alone: what to do about it is the orchestrator's call. */
  private watchForStall(run: Run, segment: Segment, delay: number): void {
    const check = (): void => {
      if (run.segment !== segment || run.state !== 'running') return
      const silentMs = this.deps.now() - run.lastEventAt
      if (silentMs < this.config.stallMs) {
        this.watchForStall(run, segment, this.config.stallMs - silentMs)
        return
      }
      if (!run.stalled) {
        run.stalled = true
        this.deps.notify({ kind: 'stalled', run, silentMs })
      }
      this.watchForStall(run, segment, this.config.stallMs)
    }
    setTimeout(check, delay).unref()
  }

  private onEvent(run: Run, gen: number, event: RpcEvent): void {
    if (run.generation !== gen) return // X-1
    const now = this.deps.now()
    const turnEnded = foldEvent(run, event, now)
    if (event.type === 'agent_start') {
      run.lastActiveAt = now
      if (run.state === 'idle') {
        // I-2: the child started a turn of its own (a background job finished).
        this.leaveIdle(run)
        run.state = 'running'
        this.ensureSegment(run, true)
      } else if (run.state === 'running' || run.state === 'starting') {
        this.ensureSegment(run, false)
      }
      this.changed()
      return
    }
    if (event.type === 'agent_settled') {
      this.onSettled(run, event.aborted === true)
      return
    }
    if (turnEnded && run.state === 'running' && run.segment && !run.segment.abortReason) {
      const max = run.spawn.maxTurns
      if (max && run.segment.turns >= max) {
        // R-4: Claude's maxTurns ends the segment at this turn boundary.
        run.segment.abortReason = 'maxTurns'
        run.child?.call({ type: 'abort' }, this.config.timeouts.abort).catch(() => {})
      }
    }
  }

  private onSettled(run: Run, aborted: boolean): void {
    const segment = run.segment
    if (run.state !== 'running' || !segment) {
      // T-1 (stopping) and stray settles while closing: no result, no notice.
      run.segment = undefined
      return
    }
    if (segment.abortReason === 'interrupt') {
      // R-3: no notice; carry on with the interrupted queue plus the new message.
      run.segment = undefined
      const carry = run.interruptCarry ?? []
      run.interruptCarry = undefined
      const messages = run.pending.splice(0)
      if (carry.length === 0 && messages.length === 0) {
        this.endSegment(run, aborted, false)
        return
      }
      const text = [...carry, composePending(messages)].filter(Boolean).join('\n\n')
      void this.sendPrompt(run, text, 'steer').then((ok) => {
        if (!ok && run.state === 'running') this.enterIdle(run)
      })
      return
    }
    this.endSegment(run, aborted, true)
  }

  /** R-1 / R-2: record the result, report it, then go idle or straight on. */
  private endSegment(run: Run, aborted: boolean, notify: boolean): void {
    const segment = run.segment
    const now = this.deps.now()
    run.segment = undefined
    if (segment) {
      const outcome = segmentOutcome(segment, aborted)
      const text = segment.lastText
      const needsInput = needsInputOf(text)
      const summarized = summaryOf(text)
      const summary = summarized ?? '(no text output)'
      run.last = {
        outcome,
        text,
        summary,
        needsInput,
        errorMessage: outcome === 'error' ? segment.lastErrorMessage : undefined,
        endedAt: now,
        usage: segment.usage,
        turns: segment.turns,
        toolCalls: segment.toolCalls,
        durationMs: now - segment.startedAt,
      }
      pushWork(run, { at: now, kind: 'result', outcome: needsInput ? 'needs-input' : outcome, text: workResultText(summarized, needsInput) })
      this.deps.phase({ phase: 'stop', agentType: run.agent, agentId: run.id, ownerSessionId: run.ownerSessionId, lastAssistantMessage: text || undefined, transcriptPath: run.session.file })
      if (notify) this.notifySegment(run, run.last, segment.unsolicited)
    }
    if (run.pending.length > 0) {
      // R-2
      void this.promptRunning(run, run.pending.splice(0))
      this.changed()
      return
    }
    this.enterIdle(run) // R-1
  }

  private notifySegment(run: Run, result: LastResult, unsolicited: boolean): void {
    const lost = run.lostBackgroundProcesses === true
    run.lostBackgroundProcesses = undefined
    const due = run.messagesReceived >= PING_PONG_FIRST && run.messagesReceived - run.remindedAt >= (run.remindedAt === 0 ? 0 : PING_PONG_EVERY)
    if (due) run.remindedAt = run.messagesReceived
    this.noticesInFlight.set(run.id, (this.noticesInFlight.get(run.id) ?? 0) + 1)
    const send = (contextPercent?: number): void => {
      const left = (this.noticesInFlight.get(run.id) ?? 1) - 1
      if (left > 0) this.noticesInFlight.set(run.id, left)
      else this.noticesInFlight.delete(run.id)
      this.deps.notify({ kind: 'segment', run, result, contextPercent, lostBackgroundProcesses: lost, reminder: due, unsolicited })
    }
    // contextPercent never rejects: it answers undefined when the child cannot say.
    void this.contextPercent(run).then(send)
  }

  // ---------------------------------------------------------------------------
  // Idle and closing (§9.1)
  // ---------------------------------------------------------------------------

  private enterIdle(run: Run): void {
    run.state = 'idle'
    run.lastActiveAt = this.deps.now()
    this.leaveIdle(run)
    const gen = run.generation
    const child = run.child
    if (child) {
      void this.deps.descendants(child.pid).then((has) => {
        if (run.generation === gen) run.hasDescendantsCached = has
      })
    }
    if (this.config.idleTtlMs === 0) {
      void this.beginClose(run, 'idle-timeout')
    } else {
      run.idleTimer = setTimeout(() => this.onIdleTimeout(run.id, gen), this.config.idleTtlMs)
      run.idleTimer.unref()
      if (this.waitQueue.length > 0) this.evictOne()
    }
    this.changed()
  }

  private leaveIdle(run: Run): void {
    if (run.idleTimer) clearTimeout(run.idleTimer)
    run.idleTimer = undefined
  }

  private onIdleTimeout(id: string, gen: number): void {
    const run = this.runs.get(id)
    if (run?.state !== 'idle' || run.generation !== gen || run.pending.length > 0) return
    void this.beginClose(run, 'idle-timeout') // I-3
  }

  private async beginClose(run: Run, reason: CloseReason): Promise<void> {
    this.leaveIdle(run)
    run.closeReason = reason
    run.state = 'closing'
    this.changed()
    const child = run.child
    if (!child) return
    const has = await this.deps.descendants(child.pid)
    if (has === true && (reason === 'idle-timeout' || reason === 'capacity')) run.lostBackgroundProcesses = true
    pushActivity(run, { kind: 'lifecycle', text: `closing (${reason})` }, this.deps.now())
    void child.shutdown(this.config.shutdown)
  }

  // ---------------------------------------------------------------------------
  // Exit (R-7, I-6, C-1, C-2, T-2)
  // ---------------------------------------------------------------------------

  private onExit(run: Run, gen: number, code: number | null, signal: NodeJS.Signals | null, stderrTail: string): void {
    if (run.generation !== gen) return
    run.child = undefined
    run.queue = { steering: [], followUp: [] }
    run.currentTool = undefined
    if (stderrTail) run.stderrTail = stderrTail
    const how = signal ? `signal ${signal}` : `code ${code}`
    switch (run.state) {
      case 'starting':
        this.crash(run, `the process exited during startup (${how})`) // S-2
        break
      case 'running':
        this.crash(run, `the process exited unexpectedly (${how})`) // R-7
        break
      case 'idle':
        // I-6: nothing was in flight; the next message rebuilds it.
        this.leaveIdle(run)
        run.state = 'parked'
        pushActivity(run, { kind: 'lifecycle', text: `process exited while idle (${how})` }, this.deps.now())
        break
      case 'closing':
        if (run.closeReason === 'stop' || run.closeReason === 'session-end') {
          run.state = 'stopped' // C-2
        } else {
          run.state = 'parked' // C-1
          pushActivity(run, { kind: 'lifecycle', text: `closed (${run.closeReason})` }, this.deps.now())
          if (run.pending.length > 0) this.requestSlot(run)
        }
        break
      case 'stopping':
        run.state = 'stopped' // T-2
        run.segment = undefined
        if (run.pending.length > 0) this.requestSlot(run)
        break
      default:
        // crashed with a child still exiting, or already stopped
        break
    }
    this.pump()
  }

  private crash(run: Run, error: string): void {
    this.leaveIdle(run)
    this.removeFromQueue(run)
    const hadSegment = run.segment !== undefined
    run.segment = undefined
    run.state = 'crashed'
    run.error = error
    run.child?.killGroup('SIGTERM')
    if (hadSegment) this.deps.phase({ phase: 'stop', agentType: run.agent, agentId: run.id, ownerSessionId: run.ownerSessionId, transcriptPath: run.session.file })
    pushActivity(run, { kind: 'lifecycle', text: `failed: ${error}` }, this.deps.now())
    this.deps.notify({ kind: 'crashed', run, error, stderrTail: run.stderrTail })
    this.pump()
  }

  // ---------------------------------------------------------------------------
  // Messages (§7)
  // ---------------------------------------------------------------------------

  /** Send pending messages to a running child as one prompt. */
  private async promptRunning(run: Run, messages: PendingMessage[]): Promise<void> {
    if (messages.length === 0) return
    const ok = await this.sendPrompt(run, composePending(messages), messages.every((m) => m.delivery === 'follow_up') ? 'followUp' : 'steer')
    if (!ok && run.state === 'running' && !run.segment) this.enterIdle(run)
  }

  private async sendPrompt(run: Run, text: string, behavior: 'steer' | 'followUp'): Promise<boolean> {
    const child = run.child
    if (!child) return false
    run.state = 'running'
    try {
      const accepted = await child.call<{ disposition?: string }>({ type: 'prompt', message: text, streamingBehavior: behavior }, this.config.timeouts.prompt)
      if (accepted?.disposition === 'started' && run.state === 'running') this.ensureSegment(run, false)
      this.changed()
      return true
    } catch (error) {
      pushActivity(run, { kind: 'lifecycle', text: `message not delivered: ${errorMessage(error)}` }, this.deps.now())
      return false
    }
  }

  /** Why another process keeps a resting run from starting, said to the sender rather than
   * as a failure later (startChild checks again). Its own child still exiting is waited for. */
  private async usedElsewhere(run: Run): Promise<string | undefined> {
    if (!RESTING_STATES.has(run.state) || this.leaving.has(run.id)) return undefined
    const holder = await lockHolder(lockFile(run.session.dir, run.id))
    return holder === undefined || run.child ? undefined : inUseText(holder)
  }

  async send(ref: string, text: string, delivery: Delivery, owner?: string): Promise<SendResult> {
    const run = this.find(ref, owner)
    if (!run) return { ok: false, error: 'unknown' }
    const message: PendingMessage = { text, delivery, receivedAt: this.deps.now() }
    if (run.state === 'crashed' && !this.resumable(run)) return { ok: false, run, error: run.error ?? 'it failed' } // P-3
    const busy = await this.usedElsewhere(run)
    if (busy) return { ok: false, run, error: busy }
    run.restored = undefined
    run.unread = undefined
    run.messagesReceived++
    markActive(run, message.receivedAt)
    pushWork(run, { at: message.receivedAt, kind: 'message', text, delivery })
    switch (run.state) {
      case 'queued':
      case 'starting':
      case 'closing':
      case 'stopping':
        run.pending.push(message) // Q-2, S-4, C-3, T-3
        this.changed()
        return { ok: true, run, outcome: 'queued' }
      case 'parked':
      case 'interrupted':
      case 'stopped':
      case 'crashed':
        run.pending.push(message) // P-1, P-2
        this.requestSlot(run)
        this.changed()
        return { ok: true, run, outcome: 'resuming' }
      case 'idle': {
        // I-1
        this.leaveIdle(run)
        const ok = await this.sendPrompt(run, messageText(message), 'steer')
        if (!ok) {
          if ((run.state as RunState) === 'running' && !run.segment) this.enterIdle(run)
          return { ok: false, run, error: 'the message could not be delivered; try again' }
        }
        return { ok: true, run, outcome: 'prompted' }
      }
      case 'running':
        return this.sendRunning(run, message)
    }
  }

  /** R-5 */
  private async sendRunning(run: Run, message: PendingMessage): Promise<SendResult> {
    const child = run.child
    if (!child) return { ok: false, run, error: 'it has no process' }
    if (message.delivery === 'interrupt') {
      if (run.segment?.abortReason === 'interrupt') {
        run.pending.push(message)
        return { ok: true, run, outcome: 'interrupting' }
      }
      this.ensureSegment(run, false)
      ;(run.segment as NonNullable<Run['segment']>).abortReason = 'interrupt'
      run.pending.push(message)
      try {
        const cleared = await child.call<{ steering?: string[]; followUp?: string[] }>({ type: 'clear_queue' }, this.config.timeouts.clearQueue)
        run.interruptCarry = [...(cleared?.steering ?? []), ...(cleared?.followUp ?? [])]
      } catch {
        run.interruptCarry = []
      }
      child.call({ type: 'abort' }, this.config.timeouts.abort).catch(() => {
        // The abort never answered: close the child; the message waits for a rebuild.
        if (run.state === 'running' && run.child === child) void this.beginClose(run, 'capacity')
      })
      return { ok: true, run, outcome: 'interrupting' }
    }
    const followUp = message.delivery === 'follow_up'
    try {
      await child.call({ type: 'prompt', message: messageText(message), streamingBehavior: followUp ? 'followUp' : 'steer' }, this.config.timeouts.prompt)
    } catch (error) {
      return { ok: false, run, error: `the message could not be delivered: ${errorMessage(error)}` }
    }
    this.changed()
    return { ok: true, run, outcome: followUp ? 'queued_follow_up' : 'steered' }
  }

  // ---------------------------------------------------------------------------
  // Stop (§6.8)
  // ---------------------------------------------------------------------------

  /** Stop one run. Resolves once its process is gone. */
  async stop(run: Run, reason: 'stop' | 'session-end' = 'stop', opts: { userInitiated?: boolean } = {}): Promise<'stopped' | 'not-running'> {
    run.restored = undefined
    run.handshaking = undefined
    const notifyUser = (): void => {
      if (opts.userInitiated) this.deps.notify({ kind: 'user-stop', run })
    }
    switch (run.state) {
      case 'queued':
      case 'parked':
      case 'interrupted':
        // Q-3, Q-4, P-4
        this.removeFromQueue(run)
        run.pending = []
        run.state = 'stopped'
        this.changed()
        notifyUser()
        return 'stopped'
      case 'closing':
        run.closeReason = reason // C-4
        run.pending = []
        await run.child?.exited
        notifyUser()
        return 'stopped'
      case 'starting':
      case 'running':
      case 'idle': {
        // S-5, R-6, I-5
        this.leaveIdle(run)
        run.closeReason = reason
        run.pending = []
        if (run.segment) run.segment.abortReason = 'stop'
        const hadSegment = run.segment !== undefined
        run.state = 'stopping'
        this.changed()
        if (hadSegment) this.deps.phase({ phase: 'stop', agentType: run.agent, agentId: run.id, ownerSessionId: run.ownerSessionId, transcriptPath: run.session.file })
        const child = run.child
        if (!child) {
          // Still running SubagentStart hooks: nothing to signal; startChild sees the state.
          run.state = 'stopped'
          this.pump()
          notifyUser()
          return 'stopped'
        }
        const commands = Promise.allSettled([child.call({ type: 'clear_queue' }, this.config.timeouts.stopCommands), child.call({ type: 'abort' }, this.config.timeouts.stopCommands)])
        if (reason === 'stop') {
          await Promise.race([commands, new Promise((resolve) => setTimeout(resolve, this.config.timeouts.stopCommands).unref())])
          await child.shutdown(this.config.shutdown)
        } else {
          void child.shutdown(this.config.shutdown)
        }
        notifyUser()
        return 'stopped'
      }
      case 'stopping':
        await run.child?.exited
        return 'not-running'
      case 'stopped':
      case 'crashed':
        return 'not-running'
    }
  }

  /** D-10: a session ending stops its runs, without notices and without waiting. */
  stopOwner(owner: string): void {
    for (const run of this.list(owner)) void this.stop(run, 'session-end')
  }

  /** pi is quitting: signal every child now and escalate shortly after; no waiting. */
  killAll(): void {
    for (const run of this.runs.values()) {
      this.leaveIdle(run)
      const child = run.child
      if (child) {
        child.killGroup('SIGTERM')
        setTimeout(() => child.killGroup('SIGKILL'), this.config.shutdown.termMs).unref()
      }
      run.pending = []
      if (run.state !== 'crashed') run.state = 'stopped'
      try {
        run.cleanup?.()
      } catch {
        // temp files only
      }
      run.cleanup = undefined
    }
    this.waitQueue.splice(0)
    this.changed()
  }

  /** Test seam: drop everything without touching processes. */
  reset(): void {
    for (const run of this.runs.values()) this.leaveIdle(run)
    this.runs.clear()
    this.waitQueue.splice(0)
    this.leaving.clear()
    this.currentOwner = undefined
    this.noticesInFlight.clear()
  }
}

const slot = sharedSlot<RunManager>('subagent-run-manager')

const defaultDeps: ManagerDeps = {
  spawn: (options) => RpcChild.spawn(options),
  startHooks: async () => [],
  phase: () => {},
  notify: () => {},
  descendants: (pid) => hasDescendants(pid),
  now: () => Date.now(),
}

/** The process-wide manager. It lives in a shared slot so /reload, which evaluates this
 * module again, finds the runs the previous instance started. */
export function runManager(): RunManager {
  const existing = slot.get()
  if (existing) return existing
  const created = new RunManager(defaultDeps, configFromEnv())
  slot.set(created)
  return created
}
