/**
 * The run state machine against real child processes: tests/fixtures/fake-pi-rpc.mjs
 * speaks the RPC subset the manager uses. Test names carry the transition-table row
 * ids of docs/wiki/subagents/messaging-design.md §5.3.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RpcChild } from '../extensions/subagent/rpc-child.ts'
import { composePending, configFromEnv, DEFAULT_CONFIG, type ManagerConfig, type ManagerDeps, MESSAGE_PREFIX, type Notice, type PhaseEvent, RunManager, runManager, segmentOutcome } from '../extensions/subagent/run-manager.ts'
import type { Run } from '../extensions/subagent/run-types.ts'
import { removeTempRoot } from './temp-root.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs', import.meta.url))

const managers: RunManager[] = []
const spawned: RpcChild[] = []
const dirs: string[] = []

// Wait for every child the tests spawned to exit, then remove each test's
// directory. On Windows a child that is still exiting holds its working
// directory, so removing the directory any earlier fails (EPERM/EBUSY). The
// children are tracked at spawn, not through the runs, because a run drops its
// child once it moves on (a restart, a new generation) while that child may
// still be exiting.
afterEach(async () => {
  for (const manager of managers.splice(0)) manager.killAll()
  const children = spawned.splice(0)
  for (const child of children) if (!child.hasExited) child.killGroup('SIGKILL')
  let timer: NodeJS.Timeout | undefined
  await Promise.race([Promise.all(children.map((child) => child.exited)), new Promise((resolve) => (timer = setTimeout(resolve, 5000)))])
  clearTimeout(timer)
  const alive = children.filter((child) => !child.hasExited).map((child) => child.pid)
  if (alive.length > 0) throw new Error(`fake pi children still running 5 s after the kill: ${alive.join(', ')}`)
  await Promise.all(dirs.splice(0).map((dir) => removeTempRoot(dir)))
}, 20_000)

function setup(config: Partial<ManagerConfig> = {}, deps: Partial<ManagerDeps> = {}) {
  const notices: Notice[] = []
  const phases: PhaseEvent[] = []
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-manager-'))
  dirs.push(dir)
  const manager = new RunManager(
    {
      spawn: (options) => {
        const child = RpcChild.spawn(options)
        if (!('error' in child)) spawned.push(child)
        return child
      },
      startHooks: async () => [],
      phase: (event) => phases.push(event),
      notify: (notice) => notices.push(notice),
      descendants: async () => false,
      now: () => Date.now(),
      ...deps,
    },
    {
      ...DEFAULT_CONFIG,
      idleTtlMs: 60_000,
      ...config,
      timeouts: { ...DEFAULT_CONFIG.timeouts, getState: 3000, stopCommands: 1000, ...config.timeouts },
      shutdown: { graceMs: 300, termMs: 300, ...config.shutdown },
    },
  )
  managers.push(manager)
  const launch = (task: string, options: { env?: Record<string, string>; name?: string; maxTurns?: number; owner?: string; cleanup?: () => void } = {}): Run =>
    manager.launch({
      agent: 'Explore',
      agentSource: 'builtin',
      task,
      name: options.name,
      ownerSessionId: options.owner ?? 's1',
      spawn: { command: process.execPath, baseArgs: [FAKE], cwd: dir, env: options.env ?? {}, maxTurns: options.maxTurns },
      sessionDir: path.join(dir, 'sessions'),
      cleanup: options.cleanup,
    })
  const segments = () => notices.filter((notice): notice is Extract<Notice, { kind: 'segment' }> => notice.kind === 'segment')
  return { manager, notices, phases, dir, launch, segments }
}

async function waitFor(predicate: () => boolean, ms = 8000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > ms) {
      const states = managers.flatMap((manager) => [...manager.runs.values()].map((run) => `${run.id}:${run.state}${run.error ? ` (${run.error})` : ''}`))
      throw new Error(`waitFor timed out; runs: ${states.join(', ')}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** §5.5, checked once a run has come to rest. */
function checkInvariants(manager: RunManager): void {
  for (const run of manager.runs.values()) {
    const live = ['starting', 'running', 'idle', 'closing', 'stopping'].includes(run.state)
    expect(run.child !== undefined, `${run.id} child vs ${run.state}`).toBe(live)
    expect(run.idleTimer !== undefined, `${run.id} timer vs ${run.state}`).toBe(run.state === 'idle' && manager.config.idleTtlMs > 0)
    expect(manager.waitQueue.includes(run.id)).toBe(run.state === 'queued')
  }
  expect(manager.live()).toBeLessThanOrEqual(manager.config.maxLive)
}

describe('pure helpers', () => {
  it('composes pending messages: task first, follow-ups last, others prefixed', () => {
    const text = composePending([
      { text: 'later', delivery: 'follow_up', receivedAt: 1 },
      { text: 'now', delivery: 'steer', receivedAt: 2 },
      { text: 'the task', delivery: 'auto', receivedAt: 0, isTask: true },
    ])
    expect(text).toBe(`the task\n\n${MESSAGE_PREFIX}\nnow\n\n${MESSAGE_PREFIX}\nlater`)
  })

  it('judges segment outcomes in order (§5.4)', () => {
    const base = { startedAt: 0, turns: 1, toolCalls: 0, usage: {} as never, unsolicited: false, lastText: '' }
    expect(segmentOutcome({ ...base, abortReason: 'maxTurns' }, true)).toBe('partial')
    expect(segmentOutcome(base, true)).toBe('aborted')
    expect(segmentOutcome({ ...base, lastStopReason: 'error' }, false)).toBe('error')
    expect(segmentOutcome({ ...base, lastStopReason: 'length' }, false)).toBe('error')
    expect(segmentOutcome(base, false)).toBe('completed')
  })

  it('reads its tunables from the environment, ignoring bad values', () => {
    expect(configFromEnv({ PI_CODE_SUBAGENT_MAX_LIVE: '3', PI_CODE_SUBAGENT_IDLE_TTL_MS: '0' })).toMatchObject({ maxLive: 3, idleTtlMs: 0 })
    expect(configFromEnv({ PI_CODE_SUBAGENT_MAX_LIVE: '0', PI_CODE_SUBAGENT_IDLE_TTL_MS: 'soon' })).toMatchObject({ maxLive: 8, idleTtlMs: 600_000 })
    expect(configFromEnv({ PI_CODE_SUBAGENT_MAX_LIVE: ' ' })).toMatchObject({ maxLive: 8, stallMs: 600_000 })
    expect(configFromEnv({ PI_CODE_SUBAGENT_STALL_MS: '5000' })).toMatchObject({ stallMs: 5000 })
  })

  it('keeps one process-wide manager', () => {
    expect(runManager()).toBe(runManager())
  })
})

// A run turns idle before its segment notice is delivered (the notice waits on an
// async context query), so tests that read segments() wait for the notice too.
describe('RunManager transitions', () => {
  it('S-1 R-1: starts, runs one segment, reports it and goes idle', async () => {
    const { manager, launch, segments, phases } = setup()
    const run = launch('hello')
    expect(run.state).toBe('starting')
    await waitFor(() => run.state === 'idle' && segments().length === 1)
    expect(segments()).toHaveLength(1)
    const notice = segments()[0]
    expect(notice.result).toMatchObject({ outcome: 'completed', text: 'done: Task: hello', turns: 1 })
    expect(notice.unsolicited).toBe(false)
    expect(notice.contextPercent).toBe(12.5)
    expect(run.session.file).toMatch(/\.jsonl$/)
    expect(fs.existsSync(run.session.file as string)).toBe(true)
    expect(phases.map((phase) => phase.phase)).toEqual(['start', 'stop'])
    expect(phases[1]).toMatchObject({ lastAssistantMessage: 'done: Task: hello', transcriptPath: run.session.file })
    expect(run.usage.cost).toBeCloseTo(0.01)
    expect(manager.find(run.id)).toBe(run)
    expect(manager.activeCount()).toBe(0)
    checkInvariants(manager)
  })

  it('S-1: a turn that settles before the prompt is answered still reports', async () => {
    // Under load the child's whole turn can arrive in the same read as the prompt's reply.
    const { launch, segments } = setup()
    const run = launch('quick', { env: { FAKE_PI_LATE_PROMPT_REPLY: '1' } })
    await waitFor(() => segments().length === 1)
    expect(segments()[0].result.text).toBe('done: Task: quick')
    await waitFor(() => run.state === 'idle')
  })

  it('R-1: a run counts as active until its notice is queued', async () => {
    const { manager, launch, segments } = setup()
    const run = launch('hello')
    const seen: number[] = []
    manager.onChange(() => {
      if (run.state === 'idle' && segments().length === 0) seen.push(manager.activeCount())
    })
    await waitFor(() => segments().length === 1)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((count) => count === 1)).toBe(true)
    expect(manager.activeCount()).toBe(0)
  })

  it('finds runs by name within the owner, and lists by owner', async () => {
    const { manager, launch } = setup()
    const run = launch('a', { name: 'alpha' })
    launch('b', { owner: 's2' })
    expect(manager.find('alpha', 's1')).toBe(run)
    expect(manager.find('alpha', 's2')).toBeUndefined()
    expect(manager.find(run.id, 's2')).toBeUndefined()
    expect(manager.list('s1')).toEqual([run])
    expect(manager.activeCount('s1')).toBe(1)
    await waitFor(() => manager.list().every((r) => r.state === 'idle'))
  })

  it('Q-1 Q-2 I-4: queues past the slot limit, evicts an idle run and starts the queued one', async () => {
    const { manager, launch, segments } = setup({ maxLive: 1 })
    const first = launch('first')
    const second = launch('second')
    expect(second.state).toBe('queued')
    expect(manager.waitQueue).toEqual([second.id])
    const sent = await manager.send(second.id, 'extra context', 'auto')
    expect(sent).toMatchObject({ ok: true, outcome: 'queued' })
    await waitFor(() => second.state === 'idle' && segments().some((notice) => notice.run === second))
    expect(first.state).toBe('parked')
    expect(first.closeReason).toBe('capacity')
    const result = segments().find((notice) => notice.run === second)?.result
    expect(result?.text).toContain('done: Task: second')
    expect(result?.text).toContain(`${MESSAGE_PREFIX}\nextra context`)
    checkInvariants(manager)
  })

  it('Q-3: stopping a queued run drops it from the queue', async () => {
    const { manager, launch } = setup({ maxLive: 1 })
    const first = launch('[[sleep:300]]')
    const second = launch('second')
    expect(await manager.stop(second)).toBe('stopped')
    expect(second.state).toBe('stopped')
    expect(manager.waitQueue).toEqual([])
    await waitFor(() => first.state === 'idle')
    checkInvariants(manager)
  })

  it('S-2: a boot failure is reported with its stderr', async () => {
    const { manager, launch, notices } = setup()
    const run = launch('x', { env: { FAKE_PI_BOOT_FAIL: '1' } })
    await waitFor(() => run.state === 'crashed')
    expect(run.error).toContain('exited during startup')
    const notice = notices.find((n) => n.kind === 'crashed') as Extract<Notice, { kind: 'crashed' }>
    expect(notice.stderrTail).toContain('boot failure')
    expect(manager.resumable(run)).toBe(false)
    // P-3
    expect(await manager.send(run.id, 'again', 'auto')).toMatchObject({ ok: false })
    checkInvariants(manager)
  })

  it('S-2: a handshake that never answers, and a rejected prompt, crash the run', async () => {
    const { manager, launch } = setup({ timeouts: { ...DEFAULT_CONFIG.timeouts, getState: 200 } })
    const silent = launch('x', { env: { FAKE_PI_NO_HANDSHAKE: '1' } })
    const rejected = launch('y', { env: { FAKE_PI_REJECT_PROMPT: '1' } })
    await waitFor(() => silent.state === 'crashed' && rejected.state === 'crashed' && !silent.child && !rejected.child)
    expect(silent.error).toContain('get_state')
    expect(rejected.error).toContain('prompt rejected')
    checkInvariants(manager)
  })

  it('S-1: waits for the first prompt as long as the child may wait for its MCP servers', async () => {
    vi.stubEnv('MCP_TIMEOUT', '3000')
    const { launch, segments } = setup({ timeouts: { ...DEFAULT_CONFIG.timeouts, prompt: 200 } })
    launch('x', { env: { FAKE_PI_ACCEPT_DELAY: '1000' } })
    await waitFor(() => segments().length === 1)
    expect(segments()[0].result.outcome).toBe('completed')
  })

  it('S-2: a child that never takes the first prompt crashes the run after that wait', async () => {
    vi.stubEnv('MCP_TIMEOUT', '300')
    const { launch } = setup({ timeouts: { ...DEFAULT_CONFIG.timeouts, prompt: 200 } })
    const run = launch('x', { env: { FAKE_PI_ACCEPT_DELAY: '5000' } })
    await waitFor(() => run.state === 'crashed')
    expect(run.error).toContain('prompt got no answer within 500 ms')
  })

  it('S-2: a spawn that fails synchronously crashes the run', async () => {
    const { launch } = setup({}, { spawn: () => ({ error: new Error('E2BIG') }) })
    const run = launch('x')
    await waitFor(() => run.state === 'crashed')
    expect(run.error).toContain('E2BIG')
  })

  it('S-4 S-5: messages and stops during startup', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { manager, launch, segments } = setup({}, { startHooks: () => gate.then(() => ['hook context']) })
    const run = launch('task one')
    expect(await manager.send(run.id, 'during startup', 'auto')).toMatchObject({ ok: true, outcome: 'queued' })
    const stopped = launch('task two')
    expect(await manager.stop(stopped)).toBe('stopped')
    release()
    await waitFor(() => run.state === 'idle' && segments().length >= 1)
    const texts = segments().map((notice) => notice.result.text)
    expect(texts.join('\n')).toContain('during startup')
    expect(texts[0]).toContain('hook context')
    expect(stopped.state).toBe('stopped')
    expect(stopped.child).toBeUndefined()
    checkInvariants(manager)
  })

  it('S-5: stopping during the handshake ends the child without a crash', async () => {
    const { manager, launch, notices } = setup()
    const run = launch('x', { env: { FAKE_PI_NO_HANDSHAKE: '1' } })
    await waitFor(() => run.child !== undefined)
    expect(await manager.stop(run)).toBe('stopped')
    expect(run.state).toBe('stopped')
    expect(notices).toEqual([])
    checkInvariants(manager)
  })

  it('R-5: steering and follow-up messages reach a running child', async () => {
    const { manager, launch, segments } = setup()
    const run = launch('[[sleep:400]]')
    await waitFor(() => run.currentTool !== undefined)
    expect(await manager.send(run.id, 'steer me', 'steer')).toMatchObject({ ok: true, outcome: 'steered' })
    expect(await manager.send(run.id, 'after that', 'follow_up')).toMatchObject({ ok: true, outcome: 'queued_follow_up' })
    await waitFor(() => run.state === 'idle' && segments().length === 1)
    expect(segments()).toHaveLength(1)
    expect(segments()[0].result.text).toBe(`done: ${MESSAGE_PREFIX}\nafter that`)
    expect(run.textTail).toContain('steer me')
    checkInvariants(manager)
  })

  it('R-3: an interrupt aborts the current step and continues with the message, without a notice', async () => {
    const { manager, launch, segments } = setup()
    const run = launch('[[sleep:5000]]')
    await waitFor(() => run.currentTool !== undefined)
    // A steer queued before the interrupt is carried into the new prompt.
    await manager.send(run.id, 'queued earlier', 'steer')
    const started = Date.now()
    expect(await manager.send(run.id, 'new direction', 'interrupt')).toMatchObject({ ok: true, outcome: 'interrupting' })
    expect(await manager.send(run.id, 'and this', 'interrupt')).toMatchObject({ ok: true, outcome: 'interrupting' })
    await waitFor(() => run.state === 'idle' && segments().length === 1)
    expect(Date.now() - started).toBeLessThan(4000)
    expect(segments()).toHaveLength(1)
    const text = segments()[0].result.text
    expect(text).toContain('queued earlier')
    expect(text).toContain('new direction')
    expect(text).toContain('and this')
    checkInvariants(manager)
  })

  it('R-4: maxTurns ends the segment as partial', async () => {
    const { manager, launch, segments } = setup()
    const run = launch('[[tools:5]]', { maxTurns: 2 })
    await waitFor(() => run.state === 'idle' && segments().length === 1)
    expect(segments()[0].result.outcome).toBe('partial')
    expect(segments()[0].result.turns).toBe(2)
    checkInvariants(manager)
  })

  it('error and needs-input results', async () => {
    const { launch, segments } = setup()
    const failing = launch('[[error]]')
    const asking = launch('[[needs:Which database?]]')
    await waitFor(() => failing.state === 'idle' && asking.state === 'idle' && segments().length === 2)
    expect(segments().find((n) => n.run === failing)?.result).toMatchObject({ outcome: 'error', errorMessage: 'model exploded' })
    expect(segments().find((n) => n.run === asking)?.result.needsInput).toBe('Which database?')
  })

  it('R-6: stopping a running run aborts it without a result notice; a user stop is reported', async () => {
    const { manager, launch, notices, phases } = setup()
    const run = launch('[[sleep:5000]]')
    await waitFor(() => run.currentTool !== undefined)
    expect(await manager.stop(run, 'stop', { userInitiated: true })).toBe('stopped')
    expect(run.state).toBe('stopped')
    expect(notices.map((n) => n.kind)).toEqual(['user-stop'])
    expect(phases.map((p) => p.phase)).toEqual(['start', 'stop'])
    expect(await manager.stop(run)).toBe('not-running')
    checkInvariants(manager)
  })

  it('R-7 P-2: a crash mid-turn is reported and the run resumes from its session', async () => {
    const { manager, launch, notices, segments } = setup()
    const run = launch('[[crash]]')
    await waitFor(() => run.state === 'crashed')
    expect(notices[0]).toMatchObject({ kind: 'crashed' })
    expect(run.error).toContain('exited unexpectedly')
    expect(manager.resumable(run)).toBe(true)
    expect(await manager.send(run.id, 'try again', 'auto')).toMatchObject({ ok: true, outcome: 'resuming' })
    await waitFor(() => run.state === 'idle' && segments().length === 1)
    expect(run.generation).toBe(2)
    expect(segments()[0].result.text).toContain('try again')
    checkInvariants(manager)
  })

  it('I-1: a message to an idle run starts a new segment', async () => {
    const { manager, launch, segments } = setup()
    const run = launch('one')
    await waitFor(() => run.state === 'idle')
    expect(await manager.send(run.id, 'two', 'auto')).toMatchObject({ ok: true, outcome: 'prompted' })
    await waitFor(() => segments().length === 2 && run.state === 'idle')
    expect(segments()[1].result.text).toBe(`done: ${MESSAGE_PREFIX}\ntwo`)
    checkInvariants(manager)
  })

  it('I-2: a segment the child starts on its own is reported as unsolicited', async () => {
    const { launch, segments } = setup()
    const run = launch('[[self:50]]')
    await waitFor(() => segments().length === 2 && run.state === 'idle')
    expect(segments()[1].unsolicited).toBe(true)
    expect(segments()[1].result.text).toBe('done: unprompted wakeup')
  })

  it('I-3 C-1 P-1: an idle run closes on its timer and is rebuilt by the next message', async () => {
    const { manager, launch, segments } = setup({ idleTtlMs: 100 })
    const run = launch('remember 42')
    await waitFor(() => run.state === 'parked')
    expect(run.closeReason).toBe('idle-timeout')
    expect(run.child).toBeUndefined()
    const sent = await manager.send(run.id, 'what did I say?', 'auto')
    expect(sent).toMatchObject({ ok: true, outcome: 'resuming' })
    await waitFor(() => segments().length === 2)
    expect(run.generation).toBe(2)
    // The rebuild reopened the same session file, which now holds both exchanges.
    const lines = fs
      .readFileSync(run.session.file as string, 'utf-8')
      .trim()
      .split('\n')
    expect(lines).toHaveLength(4)
  })

  it('TTL 0: each segment closes its process right away', async () => {
    const { manager, launch } = setup({ idleTtlMs: 0 })
    const run = launch('x')
    await waitFor(() => run.state === 'parked')
    checkInvariants(manager)
  })

  it('S-3: a rebuild that does not restore the session crashes instead of continuing', async () => {
    const { manager, launch, notices } = setup({ idleTtlMs: 0 })
    const run = launch('x')
    await waitFor(() => run.state === 'parked')
    run.spawn.env.FAKE_PI_MESSAGE_COUNT = '0'
    await manager.send(run.id, 'hello?', 'auto')
    await waitFor(() => run.state === 'crashed' && !run.child)
    expect(run.error).toContain('not restored')
    expect(notices.some((n) => n.kind === 'crashed')).toBe(true)
  })

  it('a rebuild whose working directory is gone fails', async () => {
    const { manager, launch } = setup({ idleTtlMs: 0 })
    const run = launch('x')
    await waitFor(() => run.state === 'parked')
    run.spawn = { ...run.spawn, cwd: path.join(run.spawn.cwd, 'gone') }
    await manager.send(run.id, 'hello?', 'auto')
    await waitFor(() => run.state === 'crashed')
    expect(run.error).toContain('working directory')
    expect(manager.resumable(run)).toBe(false)
  })

  it('a rebuild rewrites a prompt file that has been removed', async () => {
    const { manager, launch, dir } = setup({ idleTtlMs: 0 })
    const run = launch('x')
    const missing = path.join(dir, 'gone-prompt.md')
    run.spawn = { ...run.spawn, baseArgs: [...run.spawn.baseArgs, '--system-prompt', missing], promptBody: 'You are Explore.' }
    await waitFor(() => run.state === 'parked')
    await manager.send(run.id, 'again', 'auto')
    await waitFor(() => run.state === 'parked' && run.generation === 2)
    const file = run.spawn.baseArgs[run.spawn.baseArgs.indexOf('--system-prompt') + 1]
    expect(file).not.toBe(missing)
    expect(fs.readFileSync(file, 'utf-8')).toBe('You are Explore.')
    run.cleanup?.()
    expect(fs.existsSync(file)).toBe(false)
  })

  it('C-1: a message during closing rebuilds once the process is gone', async () => {
    const { manager, launch, segments } = setup({ idleTtlMs: 0, shutdown: { graceMs: 300, termMs: 300 } })
    const run = launch('x', { env: { FAKE_PI_IGNORE_EOF: '1' } })
    // A pending segment notice still counts as active, so wait for it to land.
    await waitFor(() => run.state === 'closing' && segments().length === 1)
    expect(manager.activeCount()).toBe(0)
    expect(await manager.send(run.id, 'wait for me', 'auto')).toMatchObject({ ok: true, outcome: 'queued' })
    // A closing run holding a message is about to work: a print-mode parent must wait for it.
    expect(manager.activeCount()).toBe(1)
    await waitFor(() => segments().length === 2)
    expect(segments()[1].result.text).toContain('wait for me')
  })

  it('C-2 C-4: a stop during closing ends as stopped', async () => {
    const { manager, launch } = setup({ idleTtlMs: 0, shutdown: { graceMs: 200, termMs: 200 } })
    const run = launch('x', { env: { FAKE_PI_IGNORE_EOF: '1' } })
    await waitFor(() => run.state === 'closing')
    expect(await manager.stop(run)).toBe('stopped')
    expect(run.state).toBe('stopped')
  })

  it('I-5 P-1: stopping an idle run, then messaging it, resumes it', async () => {
    const { manager, launch, segments } = setup()
    const run = launch('x')
    await waitFor(() => run.state === 'idle')
    expect(await manager.stop(run)).toBe('stopped')
    expect(run.state).toBe('stopped')
    expect(await manager.send(run.id, 'back to work', 'auto')).toMatchObject({ ok: true, outcome: 'resuming' })
    await waitFor(() => segments().length === 2)
    checkInvariants(manager)
  })

  it('P-4: stopping a parked run', async () => {
    const { manager, launch } = setup({ idleTtlMs: 0 })
    const run = launch('x')
    await waitFor(() => run.state === 'parked')
    expect(await manager.stop(run)).toBe('stopped')
  })

  it('T-3 T-2: a message while stopping resumes the run afterwards', async () => {
    const { manager, launch, segments } = setup()
    const run = launch('[[sleep:5000]]')
    await waitFor(() => run.currentTool !== undefined)
    const stopping = manager.stop(run)
    expect(run.state).toBe('stopping')
    expect(await manager.send(run.id, 'carry on', 'auto')).toMatchObject({ ok: true, outcome: 'queued' })
    await stopping
    await waitFor(() => segments().length === 1)
    expect(segments()[0].result.text).toContain('carry on')
  })

  it('I-6: a child exiting by itself while idle parks the run silently', async () => {
    const { manager, launch, notices } = setup()
    const run = launch('x')
    await waitFor(() => run.state === 'idle')
    process.kill(run.child?.pid as number, 'SIGKILL')
    await waitFor(() => run.state === 'parked')
    expect(notices.filter((n) => n.kind === 'crashed')).toEqual([])
    checkInvariants(manager)
  })

  it('X-1: events from a replaced process are dropped', async () => {
    const { manager, launch } = setup()
    const run = launch('x')
    await waitFor(() => run.state === 'idle')
    ;(manager as unknown as { onEvent: (run: Run, gen: number, event: unknown) => void }).onEvent(run, 0, { type: 'agent_start' })
    expect(run.state).toBe('idle')
  })

  it('X-2: dialogs a child raises are cancelled and logged', async () => {
    const { launch, segments } = setup()
    const run = launch('[[ui]]')
    // The run turns idle before its segment notice is delivered, so wait for both.
    await waitFor(() => run.state === 'idle' && segments().length === 1)
    expect(run.activity.some((item) => item.kind === 'ui' && item.text.includes('dialog cancelled'))).toBe(true)
    expect(segments()[0].result.text).toContain('"cancelled":true')
  })

  it('eviction prefers idle runs without background processes', async () => {
    const pids = new Set<number>()
    const { launch } = setup({ maxLive: 2 }, { descendants: async (pid) => pids.has(pid) })
    const busy = launch('busy')
    await waitFor(() => busy.state === 'idle')
    const quiet = launch('quiet')
    await waitFor(() => quiet.state === 'idle')
    pids.add(busy.child?.pid as number)
    busy.hasDescendantsCached = true
    // busy is older, so plain age order would pick it.
    const third = launch('third')
    await waitFor(() => third.state === 'idle')
    expect(quiet.state).toBe('parked')
    expect(busy.state).toBe('idle')
  })

  it('reports background processes lost to an idle close, once', async () => {
    const { manager, launch, segments } = setup({ idleTtlMs: 100 }, { descendants: async () => true })
    const run = launch('x')
    await waitFor(() => run.state === 'parked')
    expect(run.lostBackgroundProcesses).toBe(true)
    await manager.send(run.id, 'again', 'auto')
    await waitFor(() => segments().length === 2)
    expect(segments()[1].lostBackgroundProcesses).toBe(true)
    expect(run.lostBackgroundProcesses).toBeUndefined()
  })

  it('adds a ping-pong reminder at 20 messages and every 10 after', async () => {
    const { manager, launch, segments } = setup()
    const run = launch('x')
    await waitFor(() => run.state === 'idle')
    run.messagesReceived = 19
    await manager.send(run.id, 'm20', 'auto')
    await waitFor(() => segments().length === 2)
    expect(segments()[1].reminder).toBe(true)
    await manager.send(run.id, 'm21', 'auto')
    await waitFor(() => segments().length === 3)
    expect(segments()[2].reminder).toBe(false)
  })

  it('P-5: resting runs beyond the retention count are forgotten and cleaned up', async () => {
    const cleaned: string[] = []
    const { manager, launch } = setup({ retain: 1 })
    // The least recently active resting run goes first, so a must finish before b.
    const a = launch('a', { cleanup: () => cleaned.push('a') })
    await waitFor(() => a.state === 'idle')
    await new Promise((resolve) => setTimeout(resolve, 5))
    const b = launch('b', { cleanup: () => cleaned.push('b') })
    await waitFor(() => b.state === 'idle')
    await manager.stop(a)
    await manager.stop(b)
    expect(manager.runs.has(a.id)).toBe(false)
    expect(manager.runs.has(b.id)).toBe(true)
    expect(cleaned).toEqual(['a'])
  })

  it('stopOwner stops only that session’s runs, without notices; killAll signals everything', async () => {
    const { manager, launch, notices } = setup()
    const mine = launch('[[sleep:5000]]')
    const other = launch('[[sleep:5000]]', { owner: 's2' })
    await waitFor(() => mine.currentTool !== undefined && other.currentTool !== undefined)
    manager.stopOwner('s1')
    await waitFor(() => mine.state === 'stopped')
    expect(other.state).toBe('running')
    expect(notices).toEqual([])
    const otherChild = other.child as RpcChild
    manager.killAll()
    await otherChild.exited
    expect(other.state).toBe('stopped')
  })

  it('notifies listeners on changes and survives a throwing one', async () => {
    const { manager, launch } = setup()
    let calls = 0
    const off = manager.onChange(() => {
      calls++
    })
    manager.onChange(() => {
      throw new Error('widget broke')
    })
    const run = launch('x')
    await waitFor(() => run.state === 'idle')
    off()
    expect(calls).toBeGreaterThan(2)
    manager.setDeps({ now: () => 0 })
    manager.reset()
    expect(manager.runs.size).toBe(0)
  })

  it('reports an unknown run', async () => {
    const { manager } = setup()
    expect(await manager.send('sa-nothere', 'x', 'auto')).toEqual({ ok: false, error: 'unknown' })
  })
})

describe('a subagent that goes quiet', () => {
  const stalls = (notices: Notice[]) => notices.filter((notice) => notice.kind === 'stalled')

  it('is reported once, keeps running, and still delivers its result', async () => {
    const { launch, notices, segments } = setup({ stallMs: 200 })
    const run = launch('[[sleep:1200]]')
    await waitFor(() => stalls(notices).length > 0)
    expect(run.state).toBe('running')
    expect(run.child?.hasExited).toBe(false)
    expect(stalls(notices)[0]).toMatchObject({ run, silentMs: expect.any(Number) })
    await waitFor(() => segments().length === 1)
    expect(segments()[0].result.outcome).toBe('completed')
    expect(stalls(notices)).toHaveLength(1)
  })

  it('is not reported while it keeps working, however long that takes', async () => {
    const { launch, notices, segments } = setup({ stallMs: 400 })
    launch('[[tools:20]]')
    await waitFor(() => segments().length === 1)
    expect(segments()[0].result.durationMs).toBeGreaterThan(800)
    expect(stalls(notices)).toHaveLength(0)
  })

  it('is worth waiting for until it has been silent for twice that time; a message starts the count again', async () => {
    let now = 1000
    const { manager, launch } = setup({ stallMs: 60_000 }, { now: () => now })
    expect(manager.patienceMs('s1')).toBe(0)
    const run = launch('[[sleep:60000]]')
    await waitFor(() => run.currentTool !== undefined)
    expect(manager.patienceMs('s1')).toBe(120_000)
    expect(manager.patienceMs('another session')).toBe(0)
    now += 119_000
    expect(manager.patienceMs('s1')).toBe(1000)
    now += 5000
    expect(manager.patienceMs('s1')).toBe(0)
    await manager.send(run.id, 'how far are you?', 'auto')
    expect(manager.patienceMs('s1')).toBe(120_000)
  })
})
