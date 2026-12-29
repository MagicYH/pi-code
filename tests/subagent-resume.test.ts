/**
 * Subagents across a session being left and resumed (docs/wiki/subagents/resume-design.md): the
 * record kept in the parent session, the session lock, and what the extension does with
 * both. Children are tests/fixtures/fake-pi-rpc.mjs; tests/e2e/subagent-resume.test.ts runs
 * the same paths with real pi.
 */
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import subagentExtension, { resetSubagentRuns } from '../extensions/subagent/index.ts'
import { restoredText, statusDetailText, widgetLines } from '../extensions/subagent/registry-text.ts'
import { RpcChild, type RpcChildOptions } from '../extensions/subagent/rpc-child.ts'
import { acquireLock, lockFile, lockHolder, processInfo, releaseLock } from '../extensions/subagent/run-lock.ts'
import { needsSnapshot, RUN_ENTRY_TYPE, type RunEntry, replayRunEntries, restoreRun, runEntry, runSignature } from '../extensions/subagent/run-log.ts'
import { INTERRUPTED_NOTE, runManager, WORKTREE_NOTE } from '../extensions/subagent/run-manager.ts'
import { emptyUsage, type Run, type RunState, visibleState } from '../extensions/subagent/run-types.ts'
import { pruneSubagentSessions, SUBAGENTS_DIR } from '../extensions/subagent/session-store.ts'
import { createAgentWorktree, restoreAgentWorktree, worktreeNames, worktreeSuffix } from '../extensions/subagent/worktree.ts'
import { removeTempRoot } from './temp-root.ts'

const discoverAgentsMock = vi.hoisted(() => vi.fn())
vi.mock('../extensions/subagent/agents.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../extensions/subagent/agents.ts')>()),
  discoverAgents: discoverAgentsMock,
}))

const FAKE = fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs', import.meta.url))
const agentConfig = (over: Record<string, unknown> = {}) => ({ name: 'scout', description: 'a scout', systemPrompt: '', source: 'user', filePath: '/agents/scout.md', ...over })

let tmp: string
let repo: string
let sessionDir: string
const spawned: RpcChildOptions[] = []
const children: RpcChild[] = []

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-resume-')))
  repo = path.join(tmp, 'repo')
  sessionDir = path.join(tmp, 'sessions')
  fs.mkdirSync(repo)
  fs.mkdirSync(sessionDir)
  discoverAgentsMock.mockReturnValue({ agents: [agentConfig()], projectAgentsDir: null })
})

async function endChildren(): Promise<void> {
  for (const child of children) if (!child.hasExited) child.killGroup('SIGKILL')
  await Promise.all(children.splice(0).map((child) => child.exited))
}

afterEach(async () => {
  resetSubagentRuns()
  await endChildren()
  spawned.splice(0)
  await removeTempRoot(tmp)
})

async function waitFor(predicate: () => boolean, ms = 8000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > ms) throw new Error(`waitFor timed out; runs: ${[...runManager().runs.values()].map((run) => `${run.id}:${run.state} ${run.error ?? ''}`).join(', ')}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function initRepo(dir: string): void {
  git(dir, 'init', '--initial-branch=main')
  git(dir, 'config', 'user.email', 't@t')
  git(dir, 'config', 'user.name', 't')
  git(dir, 'commit', '--allow-empty', '-m', 'base')
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

function makeRun(over: Partial<Run> = {}): Run {
  return {
    id: 'sa-1a2b3c4d',
    name: 'a',
    agent: 'scout',
    agentSource: 'user',
    task: 'find the auth code',
    ownerSessionId: 's1',
    state: 'idle',
    cwd: '/w',
    spawn: { command: 'pi', baseArgs: ['--mode', 'rpc'], cwd: '/w', env: { PI_CODE_AGENT_HOOKS: 'secret' }, promptBody: 'You are a scout.' },
    session: { id: 'x', dir: '/d', file: '/d/x.jsonl' },
    generation: 1,
    pending: [],
    last: { outcome: 'completed', text: 'long reply', summary: 'found it', endedAt: 5, usage: { ...emptyUsage(), input: 1 }, turns: 2, toolCalls: 3, durationMs: 4 },
    usage: { ...emptyUsage(), turns: 4, cost: 0.5 },
    textTail: 'tail',
    activity: [],
    log: [{ at: 0, kind: 'task', text: 'find the auth code' }],
    queue: { steering: [], followUp: [] },
    messagesReceived: 2,
    remindedAt: 0,
    createdAt: 1,
    lastActiveAt: 9,
    lastEventAt: 9,
    thinkingTail: '',
    stderrTail: '',
    ...over,
  }
}

const asEntry = (data: unknown): unknown => ({ type: 'custom', customType: RUN_ENTRY_TYPE, data })

describe('the run record', () => {
  it.each<[RunState, Partial<Run>, RunState, string]>([
    ['queued', {}, 'interrupted', 'interrupted'],
    ['starting', {}, 'interrupted', 'interrupted'],
    ['running', {}, 'interrupted', 'interrupted'],
    ['interrupted', {}, 'interrupted', 'interrupted'],
    ['idle', {}, 'parked', 'idle'],
    ['closing', {}, 'parked', 'idle'],
    ['parked', {}, 'parked', 'idle'],
    ['closing', { pending: [{ text: 'more', delivery: 'auto', receivedAt: 1 }] }, 'interrupted', 'interrupted'],
    ['stopping', {}, 'stopped', 'stopped'],
    ['stopped', {}, 'stopped', 'stopped'],
    ['crashed', { error: 'boom' }, 'crashed', 'failed'],
  ])('restores a %s run as it was (%#)', (state, over, restored, visible) => {
    const file = path.join(sessionDir, 'x.jsonl')
    fs.writeFileSync(file, '{}\n')
    const run = makeRun({ state, session: { id: 'x', dir: sessionDir, file }, ...over })
    const [entry] = replayRunEntries([asEntry(JSON.parse(JSON.stringify(runEntry(run, true))))], 's1')
    const back = restoreRun(entry, sessionDir)
    expect(back.state).toBe(restored)
    expect(visibleState(back.state)).toBe(visible)
    expect(back).toMatchObject({ id: run.id, name: 'a', agent: 'scout', task: run.task, cwd: '/w', usage: run.usage, log: run.log, messagesReceived: 2, createdAt: 1, lastActiveAt: 9, session: { id: 'x', dir: sessionDir, file } })
    expect(back.last).toMatchObject({ outcome: 'completed', summary: 'found it', text: '' })
    // Restoring changes nothing worth recording again.
    expect(runSignature(back)).toBe(runSignature(run))
    expect(needsSnapshot(back)).toBe(false)
  })

  it('records neither how a run is started nor its replies, and its task only once', () => {
    const first = JSON.stringify(runEntry(makeRun(), true))
    for (const secret of ['PI_CODE_AGENT_HOOKS', '--mode', 'You are a scout.', 'long reply']) expect(first).not.toContain(secret)
    const later = runEntry(makeRun({ state: 'running' }), false)
    expect(later.task).toBeUndefined()
    expect(replayRunEntries([asEntry(runEntry(makeRun(), true)), asEntry(later)], 's1')).toMatchObject([{ state: 'active', task: 'find the auth code' }])
  })

  it('counts the messages that may not have arrived, wherever they wait', () => {
    const run = makeRun({
      state: 'running',
      pending: [
        { text: 't', delivery: 'auto', receivedAt: 0, isTask: true },
        { text: 'm', delivery: 'auto', receivedAt: 0 },
      ],
      queue: { steering: ['a'], followUp: ['b'] },
      interruptCarry: ['c'],
      handshaking: 1,
    })
    expect(runEntry(run, false).unread).toBe(5)
    expect(needsSnapshot(run)).toBe(true)
    expect(needsSnapshot(makeRun())).toBe(false)
  })

  it('skips entries of another session, of another kind, and malformed ones', () => {
    const good = runEntry(makeRun(), true)
    const bad: unknown[] = [
      undefined,
      { ...good, v: 2 },
      { ...good, id: '../../x' },
      { ...good, agent: 3 },
      { ...good, name: 3 },
      { ...good, agentSource: 'elsewhere' },
      { ...good, state: 'dancing' },
      { ...good, session: null },
      { ...good, session: { id: 'x', file: '../other.jsonl' } },
      { ...good, session: { id: 'x', file: '..\\other.jsonl' } },
      { ...good, worktree: { suffix: '../../etc', baseSha: 'a'.repeat(40) } },
      { ...good, worktree: { suffix: '1a2b3c4d', baseSha: '--upload-pack=x' } },
      { ...good, ownerSessionId: 'forked-from' },
    ]
    expect(replayRunEntries([null, { type: 'message' }, { type: 'custom', customType: 'todo', data: good }, ...bad.map(asEntry)], 's1')).toEqual([])
    const odd = restoreRun({ ...good, last: { outcome: 'odd' }, log: 'x', usage: null } as unknown as RunEntry, sessionDir)
    expect(odd).toMatchObject({ last: undefined, log: [], usage: emptyUsage() })
  })

  it('fails a run whose history is gone, but not one that never had a turn', () => {
    const entry = runEntry(makeRun(), true)
    expect(restoreRun(entry, sessionDir)).toMatchObject({ state: 'crashed', error: 'its session file is gone' })
    expect(restoreRun({ ...entry, state: 'active', usage: emptyUsage() }, sessionDir).state).toBe('interrupted')
  })

  it('names a worktree from the agent and the recorded suffix only', () => {
    const worktree = { ...worktreeNames('my agent', '1a2b3c4d'), baseSha: 'b'.repeat(40) }
    const entry = runEntry(makeRun({ agent: 'my agent', worktree }), true)
    expect(entry.worktree).toEqual({ suffix: '1a2b3c4d', baseSha: worktree.baseSha })
    expect(restoreRun(entry, sessionDir).worktree).toEqual(worktree)
  })
})

describe('restored runs in the texts', () => {
  const restored = (over: Partial<Run>): Run => makeRun({ restored: true, ...over })

  it('tells the orchestrator what came back until it acts on it', () => {
    expect(restoredText([makeRun(), restored({ state: 'stopped' }), restored({ state: 'parked', last: { ...(makeRun().last as NonNullable<Run['last']>), needsInput: 'which?' } })])).toBe('')
    const text = restoredText([restored({ state: 'parked' }), restored({ id: 'sa-2', name: 'b', state: 'interrupted', unread: 2 })])
    expect(text).toContain('- sa-1a2b3c4d (a, scout) idle: task: find the auth code')
    expect(text).toContain('- sa-2 (b, scout) interrupted before it finished: task: find the auth code; 2 earlier messages may not have reached it')
    expect(restoredText(Array.from({ length: 10 }, (_, i) => restored({ id: `sa-${i}`, state: 'interrupted' })))).toContain('- and 2 more; subagent({status: true}) lists all.')
  })

  it('shows an interrupted run with the work it was given', () => {
    const run = restored({ state: 'interrupted', unread: 1, lastActiveAt: 0 })
    expect(widgetLines([run], 5)).toEqual(['subagents: 1 interrupted · $0.50', '  ‖ a (scout) interrupted — find the auth code'])
    const detail = statusDetailText(run, 5000)
    expect(detail).toContain('interrupted for 5s')
    expect(detail).toContain('1 earlier message may not have reached it')
  })
})

// ---------------------------------------------------------------------------
// The lock
// ---------------------------------------------------------------------------

describe('the session lock', () => {
  const file = (): string => lockFile(sessionDir, 'sa-1a2b3c4d')

  it('is held by one live process, and released only by the child it names', async () => {
    expect(await lockHolder(file())).toBeUndefined()
    expect(await acquireLock(file(), process.pid)).toBe(true)
    expect(await lockHolder(file())).toBe(process.pid)
    expect(await acquireLock(file(), process.pid)).toBe(false)
    releaseLock(file(), process.pid + 1)
    expect(fs.existsSync(file())).toBe(true)
    releaseLock(file(), process.pid)
    expect(fs.existsSync(file())).toBe(false)
  })

  it('does not count when its process is gone, unreadable, or another one with its pid', async () => {
    const child = spawn(process.execPath, ['-e', ''])
    await new Promise((resolve) => child.on('exit', resolve))
    for (const content of ['not json', '{}', '{"pid":-1}', JSON.stringify({ pid: child.pid })]) {
      fs.writeFileSync(file(), content)
      expect(await lockHolder(file()), content).toBeUndefined()
    }
    fs.writeFileSync(file(), JSON.stringify({ pid: process.pid }))
    expect(await lockHolder(file())).toBe(process.pid)
    if (process.platform === 'win32') return
    fs.writeFileSync(file(), JSON.stringify({ pid: process.pid, startedAt: 1000 }))
    expect(await lockHolder(file())).toBeUndefined()
    // A stale lock is taken over.
    expect(await acquireLock(file(), process.pid)).toBe(true)
  })

  it('reads a process from ps, and says nothing on Windows or for an unknown pid', async () => {
    expect(await processInfo(process.pid, 'win32')).toBeUndefined()
    if (process.platform === 'win32') return
    const info = await processInfo(process.pid)
    expect(info?.exited).toBe(false)
    expect(Math.abs((info?.startedAt ?? 0) - (Date.now() - process.uptime() * 1000))).toBeLessThan(5000)
    expect(await processInfo(2 ** 30)).toBeUndefined()
  })

  it('does not stop work when it cannot be written', async () => {
    fs.writeFileSync(path.join(tmp, 'plain'), '')
    expect(await acquireLock(path.join(tmp, 'plain', 'x.lock'), process.pid)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Worktrees and pruning
// ---------------------------------------------------------------------------

describe('restoring a worktree', () => {
  it('brings it back at its path whether or not its branch survived, and reports a git failure', async () => {
    initRepo(repo)
    const worktree = await createAgentWorktree(repo, 'scout')
    if ('error' in worktree) throw new Error(worktree.error)
    expect(worktreeNames('scout', worktreeSuffix(worktree))).toMatchObject({ dir: worktree.dir, branch: worktree.branch })
    try {
      expect(await restoreAgentWorktree(repo, worktree)).toEqual({ recreated: false })

      // Removed with its branch, as quitting does to a pristine one.
      git(repo, 'worktree', 'remove', worktree.dir)
      git(repo, 'branch', '-D', worktree.branch)
      expect(await restoreAgentWorktree(repo, worktree)).toEqual({ recreated: false })
      expect(git(worktree.dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(worktree.branch)

      // Its directory was emptied by the system; the branch and its commits are still there.
      git(worktree.dir, 'commit', '--allow-empty', '-m', 'work')
      fs.rmSync(worktree.dir, { recursive: true, force: true })
      expect(await restoreAgentWorktree(repo, worktree)).toEqual({ recreated: true })
      expect(git(worktree.dir, 'log', '-1', '--format=%s')).toBe('work')

      git(repo, 'worktree', 'remove', worktree.dir)
      git(repo, 'branch', '-D', worktree.branch)
      expect(await restoreAgentWorktree(repo, { ...worktree, baseSha: '0'.repeat(40) })).toMatchObject({ error: expect.any(String) })
    } finally {
      fs.rmSync(worktree.dir, { recursive: true, force: true })
    }
  })
})

it('pruning leaves the current session alone', async () => {
  const dirs = ['mine', 'other'].map((name) => path.join(sessionDir, SUBAGENTS_DIR, name))
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'old.jsonl'), '')
  }
  expect(await pruneSubagentSessions(sessionDir, 30, { keep: dirs[0], now: Date.now() + 31 * 24 * 60 * 60 * 1000 })).toBe(1)
  expect(dirs.map((dir) => fs.existsSync(dir))).toEqual([true, false])
})

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

type ToolReply = { content: Array<{ text: string }>; details: { runs: Array<{ id: string; state: string }> } }
type Execute = (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown) => Promise<ToolReply>

/** One pi process's view: an extension instance on a session whose entries outlive it. */
class Session {
  readonly tools = new Map<string, Execute>()
  readonly handlers = new Map<string, (event: Record<string, unknown>, ctx: unknown) => unknown>()
  readonly notices: string[] = []
  readonly entries: unknown[]
  readonly id: string
  appendFails = false
  ctx: Record<string, unknown>

  constructor(entries: unknown[], id = 'parent-1', over: Record<string, unknown> = {}) {
    this.entries = entries
    this.id = id
    this.ctx = {
      cwd: repo,
      mode: 'rpc',
      hasUI: false,
      isProjectTrusted: () => true,
      modelRegistry: { getAvailable: () => [] },
      sessionManager: { getSessionId: () => id, getSessionFile: () => path.join(sessionDir, `${id}.jsonl`), getSessionDir: () => sessionDir, getBranch: () => [{ type: 'message' }], getEntries: () => this.entries },
      ui: { setWidget: vi.fn(), notify: vi.fn(), confirm: vi.fn(async () => true) },
      ...over,
    }
    subagentExtension({
      registerTool: (tool: { name: string; execute: Execute }) => this.tools.set(tool.name, tool.execute),
      registerCommand: () => {},
      registerShortcut: () => {},
      sendMessage: (message: { content: string }) => this.notices.push(message.content),
      appendEntry: (customType: string, data: unknown) => {
        if (this.appendFails) throw new Error('stale after session replacement')
        this.entries.push(JSON.parse(JSON.stringify({ type: 'custom', customType, data })))
      },
      events: { emit: () => {}, on: () => () => {} },
      on: (name: string, fn: (event: Record<string, unknown>, ctx: unknown) => unknown) => this.handlers.set(name, fn),
    } as never)
    runManager().setDeps({
      spawn: (options) => {
        spawned.push(options)
        const child = RpcChild.spawn({ ...options, command: process.execPath, args: [FAKE, ...options.args.slice(options.args.indexOf('--mode'))] })
        if (!('error' in child)) children.push(child)
        return child
      },
    })
  }

  emit(name: string, event: Record<string, unknown> = {}): unknown {
    return this.handlers.get(name)?.(event, this.ctx)
  }

  async call(tool: string, params: Record<string, unknown>): Promise<string> {
    return (await this.tools.get(tool)?.('c', params, undefined, undefined, this.ctx))?.content[0].text ?? ''
  }

  tell(to: string, message: string): Promise<string> {
    return this.call('subagent_message', { to, message })
  }

  run(name: string): Run {
    const run = runManager().find(name, this.id)
    if (!run) throw new Error(`no run ${name}`)
    return run
  }

  states(): Record<string, string> {
    return Object.fromEntries(
      runManager()
        .list(this.id)
        .map((run) => [run.name ?? run.id, run.state]),
    )
  }
}

/** Quit pi and start it again on the same session: nothing in memory survives. */
async function restart(old: Session, over: Record<string, unknown> = {}): Promise<Session> {
  await old.emit('session_shutdown', { reason: 'quit' })
  await Promise.all(children.map((child) => child.exited))
  runManager().reset()
  const next = new Session(old.entries, old.id, over)
  await next.emit('session_start', { reason: 'startup' })
  return next
}

async function startTwo(over: Record<string, unknown> = {}): Promise<Session> {
  const session = new Session([], 'parent-1', over)
  await session.emit('session_start', { reason: 'startup' })
  await session.call('subagent', {
    tasks: [
      { agent: 'scout', task: 'quick', name: 'a' },
      { agent: 'scout', task: '[[sleep:60000]] long', name: 'b' },
    ],
  })
  await waitFor(() => session.run('a').state === 'idle' && session.run('b').currentTool !== undefined)
  return session
}

describe('a fork', () => {
  const forkAgent = agentConfig({ name: 'fork', source: 'builtin', filePath: '/builtin/fork.md' })
  const branch = [
    { type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: 'remember plum' } },
    { type: 'message', id: 'm2', parentId: 'm1', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'subagent', arguments: {} }] } },
  ]
  const forkable = { sessionManager: { getSessionId: () => 'parent-1', getSessionFile: () => path.join(sessionDir, 'parent-1.jsonl'), getSessionDir: () => sessionDir, getHeader: () => ({ type: 'session', version: 3 }), getBranch: () => branch, getEntries: () => [] as unknown[] } }
  const linesOf = (file: string): string[] => fs.readFileSync(file, 'utf8').trim().split('\n')

  async function startFork(task = 'do it'): Promise<Session> {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig(), forkAgent], projectAgentsDir: null })
    const entries: unknown[] = []
    forkable.sessionManager.getEntries = () => entries
    const session = new Session(entries, 'parent-1', forkable)
    await session.emit('session_start', { reason: 'startup' })
    expect(await session.call('subagent', { agent: 'fork', task, name: 'f' })).toContain('Started subagent')
    return session
  }

  it('opens a copy of the conversation with nothing of its own configured', async () => {
    const session = await startFork()
    await waitFor(() => session.run('f').state === 'idle')
    const run = session.run('f')
    const file = run.session.file as string
    expect(path.dirname(file)).toBe(path.join(sessionDir, SUBAGENTS_DIR, 'parent-1'))
    expect(spawned[0].args.slice(-2)).toEqual(['--session', file])
    for (const flag of ['--model', '--tools', '--exclude-tools', '--append-system-prompt', '--thinking']) expect(spawned[0].args).not.toContain(flag)
    expect(spawned[0].env).toMatchObject({ PI_CODE_SUBAGENT_FORK: '1' })
    expect(run.last?.text).toContain('You are now a fork')
    expect(run.last?.text).toContain('do it')
    expect(statusDetailText(run, Date.now())).toContain(`Forked from: session parent-1 at entry m2 (${path.join(sessionDir, 'parent-1.jsonl')})`)
    // The parent's own file was never created, let alone written to.
    expect(fs.existsSync(path.join(sessionDir, 'parent-1.jsonl'))).toBe(false)
  })

  it('comes back after a restart and is told its task only if it never got it', async () => {
    const before = await startFork('the task')
    await waitFor(() => before.run('f').state === 'idle')
    const file = before.run('f').session.file as string
    const again = await restart(before, forkable)
    expect(again.states()).toEqual({ f: 'parked' })
    // A user's agent that took the name does not take over the run.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ name: 'fork' })], projectAgentsDir: null })
    await again.tell('f', 'go on')
    await waitFor(() => again.run('f').state === 'idle')
    expect(again.run('f').last?.text).toContain('go on')
    expect(again.run('f').last?.text).not.toContain('the task')
    expect(spawned[1].env).toMatchObject({ PI_CODE_SUBAGENT_FORK: '1' })

    // As if pi had been killed between the copy and the first prompt.
    const lines = linesOf(file)
    fs.writeFileSync(file, `${lines.slice(0, lines.findIndex((line) => line.includes('subagent-fork')) + 1).join('\n')}\n`)
    const third = await restart(again, forkable)
    await third.tell('f', 'hello')
    await waitFor(() => third.run('f').state === 'idle')
    expect(third.run('f').last?.text).toMatch(/You are now a fork[\s\S]*the task[\s\S]*hello/)
  })

  it('is not started afresh without its copy', async () => {
    const before = await startFork()
    await waitFor(() => before.run('f').state === 'idle')
    fs.rmSync(before.run('f').session.file as string)
    expect((await restart(before, forkable)).states()).toEqual({ f: 'crashed' })
  })

  it('works in the main directory only, and needs a conversation', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [forkAgent], projectAgentsDir: null })
    const session = new Session([], 'parent-1', forkable)
    await session.emit('session_start', { reason: 'startup' })
    const refusal = async (params: Record<string, unknown>): Promise<string> => session.call('subagent', { agent: 'fork', task: 't', ...params }).catch((error: Error) => error.message)
    expect(await refusal({ cwd: tmp })).toContain("A fork works in this session's directory")
    session.ctx = { ...session.ctx, sessionManager: { ...forkable.sessionManager, getBranch: () => [] } }
    expect(await refusal({})).toContain('no conversation to fork')
    expect(spawned).toHaveLength(0)
  })
})

describe('leaving a session and coming back', () => {
  it('lists its subagents as they were without starting any, then resumes them', async () => {
    const before = await startTwo()
    const ids = ['a', 'b'].map((name) => before.run(name).id)
    const files = ['a', 'b'].map((name) => before.run(name).session.file)
    const after = await restart(before)

    expect(after.states()).toEqual({ a: 'parked', b: 'interrupted' })
    expect(['a', 'b'].map((name) => after.run(name).id)).toEqual(ids)
    expect(spawned).toHaveLength(2)
    expect(runManager().activeCount()).toBe(0)
    expect(JSON.stringify(await after.emit('before_agent_start', { systemPrompt: '', systemPromptOptions: undefined }))).toContain('Restored from before this session was left:')

    expect(await after.tell('a', 'go on')).toContain(`Resuming ${ids[0]}`)
    // Two messages at once prepare it once.
    expect(await Promise.all([after.tell('b', 'one'), after.tell('b', 'two')])).toEqual([expect.stringContaining('Resuming'), expect.any(String)])
    await waitFor(() => after.run('a').state === 'idle' && after.run('b').state === 'idle')
    expect(spawned).toHaveLength(4)
    expect(spawned[2].args.slice(-2)).toEqual(['--session', files[0]])
    // Only the one that was cut off is told so, and only once.
    expect(after.run('a').last?.text).not.toContain('main process exited')
    await waitFor(() => after.notices.join('\n').includes(INTERRUPTED_NOTE))
    await after.tell('b', 'again')
    await waitFor(() => after.run('b').last?.text.includes('again') === true)
    expect(after.run('b').last?.text).not.toContain('main process exited')
  })

  it('records what a run was doing before stopping it, and writes nothing after', async () => {
    const session = await startTwo()
    await session.emit('session_shutdown', { reason: 'new' })
    const written = session.entries.length
    await waitFor(() => session.run('b').state === 'stopped')
    expect(session.entries).toHaveLength(written)
    expect(replayRunEntries(session.entries, session.id).map((entry) => entry.state)).toEqual(['idle', 'active'])
  })

  it('takes them back when the session is reopened while its children are still exiting', async () => {
    const session = await startTwo()
    const child = session.run('b').child as RpcChild
    await session.emit('session_shutdown', { reason: 'new' })
    const back = new Session(session.entries)
    await back.emit('session_start', { reason: 'resume' })
    expect(back.states()).toEqual({ a: 'parked', b: 'interrupted' })
    // Children on their way out still hold their slots.
    expect(runManager().live()).toBe(2)
    await back.tell('b', 'carry on')
    await waitFor(() => back.run('b').state === 'idle')
    expect(child.hasExited).toBe(true)
    expect(back.states().b).toBe('idle')
  })

  it.each([
    ['still collecting', false],
    ['held while the agent was busy', true],
  ])('does not report again what a run said before its session was left (%s)', async (_when, busy) => {
    // A session of its own: a late notice of another test's run belongs to parent-1.
    const id = `parent-${busy ? 'held' : 'batched'}`
    const session = new Session([], id)
    await session.emit('session_start', { reason: 'startup' })
    if (busy) await session.emit('agent_start')
    await session.call('subagent', { agent: 'scout', task: '[[needs:which color?]]', name: 'q' })
    await waitFor(() => session.run('q').state === 'idle')
    if (busy) await new Promise((resolve) => setTimeout(resolve, 600)) // its notice is held by now
    await session.emit('session_shutdown', { reason: 'new' })
    const back = new Session(session.entries, id)
    await back.emit('session_start', { reason: 'resume' })
    await back.emit('agent_settled', { aborted: false })
    await new Promise((resolve) => setTimeout(resolve, 600))
    // The system prompt carries the open question; a second report could follow its answer.
    expect([...session.notices, ...back.notices]).toEqual([])
    expect(JSON.stringify(await back.emit('before_agent_start', { systemPrompt: '' }))).toContain('which color?')
  })

  it('forgets the runs of a session that is no longer on screen', async () => {
    const session = await startTwo()
    await session.emit('session_shutdown', { reason: 'new' })
    const next = new Session([], 'parent-2')
    await next.emit('session_start', { reason: 'new' })
    await waitFor(() => runManager().runs.size === 0)
  })

  it('keeps running ones across /reload and records what changed meanwhile', async () => {
    const session = await startTwo()
    const run = session.run('b')
    await session.emit('session_shutdown', { reason: 'reload' })
    run.messagesReceived++
    const written = session.entries.length
    const next = new Session(session.entries)
    await next.emit('session_start', { reason: 'reload' })
    expect(next.run('b')).toBe(run)
    expect(run.state).toBe('running')
    expect(session.entries).toHaveLength(written + 1)
  })

  it('works on when an entry cannot be written, and records nothing for a --no-session parent', async () => {
    const session = await startTwo()
    session.appendFails = true
    await session.tell('a', 'more')
    await waitFor(() => session.run('a').state === 'idle')

    const manager = { ...(session.ctx.sessionManager as object), getSessionId: () => 'mem', getSessionFile: () => undefined }
    const memory = new Session([], 'mem', { sessionManager: manager })
    await memory.emit('session_start', { reason: 'startup' })
    await memory.call('subagent', { agent: 'scout', task: 'x', name: 'm' })
    await waitFor(() => memory.run('m').state === 'idle')
    await memory.emit('session_shutdown', { reason: 'new' })
    expect(memory.entries).toEqual([])
  })

  it('cancels a restored run, which a later message still resumes', async () => {
    const after = await restart(await startTwo())
    expect(await after.call('subagent', { cancel: 'b' })).toContain('Stopped')
    expect(after.run('b').state).toBe('stopped')
    const again = await restart(after)
    expect(again.states()).toEqual({ a: 'parked', b: 'stopped' })
    expect(await again.tell('b', 'after all')).toContain('Resuming')
    await waitFor(() => again.run('b').state === 'idle')
  })
})

describe('resuming a restored run', () => {
  /** A restored run named x, recorded in `state` and changed by `over`. */
  async function restoredRun(over: Partial<RunEntry>, ctx: Record<string, unknown> = {}): Promise<Session> {
    resetSubagentRuns() // a further one in the same test is the next pi process
    const root = path.join(sessionDir, SUBAGENTS_DIR, 'parent-1')
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(path.join(root, 'x.jsonl'), '{}\n')
    const entry = { ...runEntry(makeRun({ name: 'x', cwd: repo, ownerSessionId: 'parent-1', session: { id: 'x', dir: root, file: path.join(root, 'x.jsonl') } }), true), ...over }
    const session = new Session([asEntry(entry)], 'parent-1', ctx)
    await session.emit('session_start', { reason: 'startup' })
    return session
  }

  it('starts one that never had a turn afresh, with its task', async () => {
    const session = await restoredRun({ state: 'active', usage: emptyUsage(), session: { id: 'x', file: 'never-written.jsonl' }, unread: 1 })
    expect(await session.tell('x', 'and hurry')).toContain('Note: 1 earlier message may not have reached it')
    await waitFor(() => session.run('x').state === 'idle')
    expect(spawned[0].args).toContain('--session-id')
    const text = session.run('x').last?.text ?? ''
    expect(text).toContain('find the auth code')
    expect(text).toContain('and hurry')
    expect(text).not.toContain('main process exited')
  })

  it('uses the agent as it is defined now', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ model: 'new/model' })], projectAgentsDir: null })
    const session = await restoredRun({})
    await session.tell('x', 'go')
    await waitFor(() => session.run('x').state === 'idle')
    expect(spawned[0].args[spawned[0].args.indexOf('--model') + 1]).toBe('new/model')
    expect(spawned[0].args).toContain('--approve')
  })

  it('refuses when its agent, directory or history is gone, and can be tried again', async () => {
    const session = await restoredRun({})
    discoverAgentsMock.mockReturnValue({ agents: [], projectAgentsDir: null })
    expect(await session.tell('x', 'go')).toMatch(/cannot be resumed: agent "scout" no longer exists; its history is in .*x\.jsonl/)
    expect(session.run('x').state).toBe('parked')
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig()], projectAgentsDir: null })
    expect(await session.tell('x', 'go')).toContain('Resuming')

    const moved = await restoredRun({ id: 'sa-00000001', cwd: path.join(tmp, 'gone') })
    expect(await moved.tell('x', 'go')).toContain('Working directory does not exist')
    const lost = await restoredRun({ id: 'sa-00000002', session: { id: 'x', file: 'pruned.jsonl' } })
    expect(await lost.tell('x', 'go')).toContain('its session file is gone')
  })

  it('does not start an untrusted project agent, whatever the record says', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ source: 'project', filePath: path.join(repo, '.claude/agents/scout.md') })], projectAgentsDir: null })
    const session = await restoredRun({ agentSource: 'project' }, { isProjectTrusted: () => false })
    expect(await session.tell('x', 'go')).toContain('require a trusted project')
    expect(discoverAgentsMock).toHaveBeenLastCalledWith(repo, 'both')
    expect(spawned).toHaveLength(0)
  })

  it('does not extend the project approval to a directory outside it', async () => {
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(outside)
    initRepo(outside)
    const session = await restoredRun({ cwd: outside })
    await session.tell('x', 'go')
    await waitFor(() => session.run('x').state === 'idle')
    expect(spawned[0].args).toContain('--no-approve')

    const worktree = { suffix: '0badc0de', baseSha: git(outside, 'rev-parse', 'HEAD') }
    const tree = await restoredRun({ id: 'sa-00000003', cwd: outside, worktree })
    expect(await tree.tell('x', 'go')).toContain('is outside this project')
    expect(git(outside, 'branch', '--list', 'agent/*')).toBe('')
  })

  it('brings its worktree back, and says when that lost changes', async () => {
    initRepo(repo)
    const worktree = { suffix: '0badc0de', baseSha: git(repo, 'rev-parse', 'HEAD') }
    const { dir, branch } = worktreeNames('scout', worktree.suffix)
    git(repo, 'branch', branch)
    try {
      const session = await restoredRun({ worktree })
      await session.tell('x', 'go')
      await waitFor(() => session.run('x').state === 'idle')
      expect(spawned[0].cwd).toBe(dir)
      expect(session.run('x').last?.text).toContain(WORKTREE_NOTE)

      const broken = await restoredRun({ id: 'sa-00000004', worktree: { suffix: '0badc0d1', baseSha: '0'.repeat(40) } })
      expect(await broken.tell('x', 'go')).toContain('could not be restored')
    } finally {
      // Windows does not remove a directory a process still works in.
      await endChildren()
      await removeTempRoot(dir)
    }
  })

  it('drops what it prepared when the session is left meanwhile', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ systemPrompt: 'You are a scout.' })], projectAgentsDir: null })
    const session = await restoredRun({})
    const prompts = (): string[] => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('pi-subagent-'))
    const before = prompts()
    const sent = session.tell('x', 'go')
    runManager().runs.clear()
    expect(await sent).toContain('cannot be resumed: its session was left')
    expect(prompts()).toEqual(before)
    expect(spawned).toHaveLength(0)
  })

  it('stays away from a session another process has open, before and after preparing', async () => {
    const session = await restoredRun({})
    const lock = lockFile(path.join(sessionDir, SUBAGENTS_DIR, 'parent-1'), session.run('x').id)
    expect(await acquireLock(lock, process.pid)).toBe(true)
    expect(await session.tell('x', 'go')).toContain(`it is in use by another pi process (pid ${process.pid})`)
    expect(session.run('x').state).toBe('parked')
    releaseLock(lock, process.pid)

    // Taken in the moment between the check and the start: the child is closed unprompted.
    runManager().setDeps({
      startHooks: async () => {
        await acquireLock(lock, process.pid)
        return []
      },
    })
    try {
      await session.tell('x', 'go')
      await waitFor(() => session.run('x').state === 'crashed')
      expect(session.run('x').error).toContain('in use by another pi process')
    } finally {
      runManager().setDeps({ startHooks: async () => [] })
    }
  })
})
