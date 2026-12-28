/**
 * The subagent and subagent_message tools, the /tasks and /agents commands, and the
 * session hooks, end to end: launches go through the real run manager and RPC client to
 * tests/fixtures/fake-pi-rpc.mjs, which stands in for `pi --mode rpc`. Agent discovery
 * is mocked so no test reads the developer's agent directories.
 */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hasAgentRunner, setAgentRunner } from '../extensions/internal/agent-run.ts'
import { runningBackgroundAgents } from '../extensions/internal/background-agents.ts'
import { hasHumanUI } from '../extensions/internal/human-ui.ts'
import { CHILD_EXCLUDED_TOOLS, SUBAGENT_SYSTEM_NOTE } from '../extensions/subagent/child.ts'
import subagentExtension, { resetSubagentRuns } from '../extensions/subagent/index.ts'
import { type LaunchContext, prepareLaunch } from '../extensions/subagent/modes.ts'
import { BATCH_WINDOW_MS } from '../extensions/subagent/notifier.ts'
import { RpcChild, type RpcChildOptions } from '../extensions/subagent/rpc-child.ts'
import { runManager } from '../extensions/subagent/run-manager.ts'
import type { Run } from '../extensions/subagent/run-types.ts'
import { pruneSubagentSessions, retentionDays, SUBAGENTS_DIR, subagentSessionRoot } from '../extensions/subagent/session-store.ts'
import { addMcpServersSection, MCP_SERVERS_TEXT, runPromptChain } from './prompt-chain.ts'

const discoverAgentsMock = vi.hoisted(() => vi.fn())
vi.mock('../extensions/subagent/agents.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../extensions/subagent/agents.ts')>()),
  discoverAgents: discoverAgentsMock,
}))

const FAKE = fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs', import.meta.url))

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type ToolReply = { content: Array<{ type: 'text'; text: string }>; details: { runs: Array<{ id: string; name?: string; agent: string; state: string }> } }
type Execute = (id: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<ToolReply>
type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown
interface Command {
  description?: string
  handler: (args: string, ctx: unknown) => Promise<void>
}

interface Harness {
  tools: Map<string, { execute: Execute }>
  commands: Map<string, Command>
  handlers: Map<string, Handler>
  sent: Array<{ message: { customType: string; content: string }; options: Record<string, unknown> }>
  emitted: Array<{ channel: string; data: Record<string, unknown> }>
  shortcuts: Map<string, (ctx: unknown) => void>
}

const agentConfig = (over: Record<string, unknown> = {}) => ({ name: 'scout', description: 'a scout', systemPrompt: '', source: 'user', filePath: '/agents/scout.md', ...over })

/** Every child the manager spawned, with the options the manager built. */
const spawned: RpcChildOptions[] = []

let tmp: string
let repo: string
let sessionDir: string
/** Each test runs under its own parent session, so a late notice from a previous test's
 * run is dropped by the owner check, as it would be after a real session switch. */
let sid = 'parent-0'
let sessionCount = 0

function register(): Harness {
  const h: Harness = { tools: new Map(), commands: new Map(), handlers: new Map(), sent: [], emitted: [], shortcuts: new Map() }
  subagentExtension({
    registerTool: (tool: { name: string; execute: Execute }) => h.tools.set(tool.name, tool),
    registerCommand: (name: string, options: Command) => h.commands.set(name, options),
    registerShortcut: (key: string, options: { handler: (ctx: unknown) => void }) => h.shortcuts.set(key, options.handler),
    sendMessage: (message: Harness['sent'][number]['message'], options: Record<string, unknown>) => h.sent.push({ message, options }),
    events: {
      emit: (channel: string, data: Record<string, unknown>) => h.emitted.push({ channel, data }),
      on: () => () => {},
    },
    on: (name: string, fn: Handler) => h.handlers.set(name, fn),
  } as never)
  // The real RPC client, pointed at the fake child instead of pi.
  runManager().setDeps({
    spawn: (options) => {
      spawned.push(options)
      return RpcChild.spawn({ ...options, command: process.execPath, args: [FAKE, ...options.args.slice(options.args.indexOf('--mode'))] })
    },
  })
  return h
}

const ui = () => ({ setWidget: vi.fn(), notify: vi.fn(), confirm: vi.fn(async () => true) })

/** The context pi hands session_start, a tool, or a command. */
const sessionCtx = (over: Record<string, unknown> = {}, sessionId = sid) => ({
  cwd: repo,
  mode: 'rpc',
  hasUI: false,
  isProjectTrusted: () => true,
  modelRegistry: { getAvailable: () => [] },
  sessionManager: {
    getSessionId: () => sessionId,
    getSessionFile: () => path.join(sessionDir, `${sessionId}.jsonl`),
    getSessionDir: () => sessionDir,
    getBranch: () => [{ type: 'message' }],
  },
  ui: ui(),
  ...over,
})

const start = async (h: Harness, over: Record<string, unknown> = {}, sessionId?: string) => {
  const ctx = sessionCtx(over, sessionId)
  await h.handlers.get('session_start')?.({}, ctx)
  return ctx
}

const call = (h: Harness, params: Record<string, unknown>, ctx: unknown = sessionCtx()) => (h.tools.get('subagent') as { execute: Execute }).execute('c1', params, undefined, undefined, ctx)
const message = (h: Harness, params: Record<string, unknown>) => (h.tools.get('subagent_message') as { execute: Execute }).execute('c1', params)
const text = (reply: ToolReply): string => reply.content[0].text

async function waitFor(predicate: () => boolean, ms = 8000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > ms) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const runOf = (reply: ToolReply, index = 0): Run => {
  const id = reply.details.runs[index]?.id
  const run = id ? runManager().runs.get(id) : undefined
  if (!run) throw new Error(`no run in the reply: ${text(reply)}`)
  return run
}

const notifications = (h: Harness) => h.sent.filter((entry) => entry.message.customType === 'subagent-notification')

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-tool-'))
  repo = path.join(tmp, 'repo')
  sessionDir = path.join(tmp, 'sessions')
  fs.mkdirSync(repo)
  fs.mkdirSync(sessionDir)
  spawned.length = 0
  sessionCount++
  sid = `parent-${sessionCount}`
  discoverAgentsMock.mockReset()
  discoverAgentsMock.mockReturnValue({ agents: [agentConfig()], projectAgentsDir: null })
})

afterEach(() => {
  resetSubagentRuns()
  setAgentRunner(undefined)
})

afterAll(() => {
  runManager().setDeps({ spawn: (options) => RpcChild.spawn(options) })
})

// ---------------------------------------------------------------------------

describe('registration', () => {
  it('registers both tools and both commands in an orchestrating session', () => {
    const h = register()
    expect([...h.tools.keys()]).toEqual(['subagent', 'subagent_message'])
    expect([...h.commands.keys()]).toEqual(['tasks', 'agents'])
    expect(h.commands.get('tasks')?.description).toContain('/tasks send')
  })

  it('lists both tools in the prompt and says when to use subagents, each rule naming the tool', () => {
    const h = register()
    const tool = (name: string) => h.tools.get(name) as unknown as { promptSnippet?: string; promptGuidelines?: string[] }
    expect(tool('subagent').promptSnippet).toMatch(/^Delegate a task/)
    expect(tool('subagent_message').promptSnippet).toMatch(/subagent you started/)
    const rules = tool('subagent').promptGuidelines ?? []
    expect(rules.length).toBeGreaterThan(0)
    // pi lists guidelines flat in <rules>, so a rule that does not name its tool is ambiguous.
    for (const rule of rules) expect(rule).toMatch(/\bsubagents?\b/)
    expect(rules.join('\n')).toContain('Explore')
    expect(rules.join('\n')).toContain('tasks: [...]')
  })

  it('gives a subagent no tools, no commands and no roster, only the agent-hook runner', async () => {
    process.env.PI_CODE_SUBAGENT = '1'
    try {
      const h = register()
      expect(h.tools.size).toBe(0)
      expect(h.commands.size).toBe(0)
      expect([...h.handlers.keys()]).toEqual(['session_start'])
      await h.handlers.get('session_start')?.({}, sessionCtx())
      expect(hasAgentRunner()).toBe(true)
    } finally {
      delete process.env.PI_CODE_SUBAGENT
    }
  })

  it('reports the active run count to the idle_prompt gate in the hooks extension', async () => {
    const h = register()
    await start(h)
    expect(runningBackgroundAgents()).toBe(0)
    await call(h, { agent: 'scout', task: '[[sleep:3000]]' })
    expect(runningBackgroundAgents()).toBe(1)
  })
})

describe('subagent dispatch', () => {
  it('explains the call shapes when nothing to do was given', async () => {
    const h = register()
    await start(h)
    expect(text(await call(h, {}))).toMatch(/^Pass agent and task to start a subagent/)
    expect(text(await call(h, { agent: 'scout' }))).toMatch(/^Pass agent and task/)
  })

  it('refuses agent and tasks together, and more tasks than one call may start', async () => {
    const h = register()
    await start(h)
    expect(text(await call(h, { agent: 'scout', task: 't', tasks: [{ agent: 'scout', task: 'u' }] }))).toBe('Pass either agent and task, or tasks, not both.')
    const tasks = Array.from({ length: 9 }, () => ({ agent: 'scout', task: 't' }))
    expect(text(await call(h, { tasks }))).toBe('Too many tasks (9); start at most 8 per call.')
    expect(spawned).toHaveLength(0)
  })

  it('says chain was removed and how to sequence instead', async () => {
    const h = register()
    await start(h)
    expect(text(await call(h, { chain: [{ agent: 'scout', task: 'a' }] }))).toMatch(/^chain was removed/)
  })

  it('refuses a nested run inside a subagent session', async () => {
    const h = register()
    await start(h)
    process.env.PI_CODE_SUBAGENT = '1'
    try {
      expect(text(await call(h, { agent: 'scout', task: 't' }))).toMatch(/^Nested subagent runs are not allowed/)
    } finally {
      delete process.env.PI_CODE_SUBAGENT
    }
  })

  it('refuses to launch before any session has started', async () => {
    const h = register()
    expect(text(await call(h, { agent: 'scout', task: 't' }))).toBe('No session is active.')
    expect(text(await message(h, { to: 'x', message: 'm' }))).toBe('No session is active.')
  })

  it('maps a deprecated resume onto a message, and needs its task', async () => {
    const h = register()
    await start(h)
    expect(text(await call(h, { resume: 'sa-1' }))).toBe('Pass task with resume, or use subagent_message({to, message}).')
    expect(text(await call(h, { resume: 'nobody', task: 'more' }))).toMatch(/Unknown subagent "nobody"/)
  })

  it('passes the requested scope to discovery, defaulting by project approval', async () => {
    const h = register()
    await start(h)
    await call(h, { agent: 'scout', task: 'a', agentScope: 'project' })
    expect(discoverAgentsMock).toHaveBeenLastCalledWith(repo, 'project')
    await call(h, { agent: 'scout', task: 'b' }, sessionCtx({ isProjectTrusted: () => false }))
    expect(discoverAgentsMock).toHaveBeenLastCalledWith(repo, 'user')
    await call(h, { agent: 'scout', task: 'c' })
    expect(discoverAgentsMock).toHaveBeenLastCalledWith(repo, 'both')
  })
})

describe('launching', () => {
  it('starts an RPC child with the child-only flags and returns at once with its id', async () => {
    const h = register()
    await start(h)

    const reply = await call(h, { agent: 'scout', task: 'hello', name: 'auth' })

    expect(text(reply)).toMatch(/^Started subagent sa-[0-9a-f]{8} \(auth, scout\) in the background/)
    expect(reply.details.runs).toEqual([{ id: expect.stringMatching(/^sa-/), name: 'auth', agent: 'scout', state: expect.any(String) }])
    await waitFor(() => spawned.length === 1)
    const args = spawned[0].args
    expect(args.slice(args.indexOf('--mode'), args.indexOf('--mode') + 2)).toEqual(['--mode', 'rpc'])
    expect(args[args.indexOf('--exclude-tools') + 1].split(',')).toEqual(expect.arrayContaining([...CHILD_EXCLUDED_TOOLS]))
    expect(args).toContain('--approve')
    expect(args[args.indexOf('--append-system-prompt') + 1]).toBe(SUBAGENT_SYSTEM_NOTE)
    expect(spawned[0].env.PI_CODE_SUBAGENT).toBe('1')
    expect(spawned[0].cwd).toBe(repo)
    // The session persists beside the parent's, out of pi's own listing (§15).
    expect(args[args.indexOf('--session-dir') + 1]).toBe(path.join(sessionDir, SUBAGENTS_DIR, sid))
  })

  it('delivers a notification with the output when the subagent finishes its turn', async () => {
    const h = register()
    await start(h)

    const run = runOf(await call(h, { agent: 'scout', task: 'hello' }))
    await waitFor(() => notifications(h).length === 1)

    const [note] = notifications(h)
    expect(note.message.content).toContain('<subagent-notification>')
    expect(note.message.content).toContain('done: Task: hello')
    expect(note.message.content).toContain(`subagent_message({to: "${run.id}"`)
    // The session has had turns, so the notice starts one.
    expect(note.options).toEqual({ triggerTurn: true })
  })

  it('keeps a work record of tasks, messages and results that status and notices show', async () => {
    const h = register()
    await start(h)
    const first = runOf(await call(h, { agent: 'scout', task: 'map the auth code', name: 'auth' }))
    await waitFor(() => notifications(h).length === 1)
    expect(text(await message(h, { to: 'auth', message: 'now list its tests' }))).toContain('was idle')
    await waitFor(() => notifications(h).length === 2)

    const detail = text(await call(h, { status: 'auth' }))
    expect(detail).toMatch(/Work log:\n- \S+ ago task: map the auth code\n- \S+ ago result completed: done: Task: map the auth code\n- \S+ ago message: now list its tests\n- \S+ ago result completed: done: \[Message from the orchestrating agent\]\n/)
    expect(text(await call(h, { status: true }))).toContain('    task: map the auth code (+1 later message)')

    // A notice about another subagent lists this one with what it did, for routing.
    await call(h, { agent: 'scout', task: 'unrelated' })
    await waitFor(() => notifications(h).length === 3)
    expect(notifications(h)[2].message.content).toMatch(new RegExp(`Other subagents:\\n- ${first.id} \\(auth, scout\\) idle: task: map the auth code \\(\\+1 later message\\); latest: completed — done:`))
  })

  it('publishes the start and stop of each turn for SubagentStart/SubagentStop hooks', async () => {
    const h = register()
    await start(h)
    const run = runOf(await call(h, { agent: 'scout', task: 'findings' }))
    await waitFor(() => h.emitted.some((event) => event.data.phase === 'stop'))
    const phases = h.emitted.filter((event) => event.channel === 'pi-code:subagent').map((event) => event.data)
    expect(phases[0]).toEqual({ phase: 'start', agentType: 'scout', agentId: run.id })
    expect(phases[1]).toMatchObject({ phase: 'stop', agentType: 'scout', agentId: run.id, lastAssistantMessage: 'done: Task: findings' })
    expect(phases[1].transcriptPath).toMatch(/\.jsonl$/)
  })

  it('records a notice that finished before the session had a turn for the next prompt', async () => {
    const h = register()
    await start(h, { sessionManager: { ...sessionCtx().sessionManager, getBranch: () => [] } })
    await call(h, { agent: 'scout', task: 'early' })
    await waitFor(() => notifications(h).length === 1)
    expect(notifications(h)[0].options).toEqual({ triggerTurn: false })
  })

  it('starts each task of a batch, reporting the ones that cannot start', async () => {
    const h = register()
    await start(h)
    const reply = await call(h, {
      tasks: [
        { agent: 'scout', task: 'one', name: 'a' },
        { agent: 'ghost', task: 'two' },
        { agent: 'scout', task: 'three' },
      ],
    })
    const lines = text(reply).split('\n')
    expect(lines[0]).toMatch(/^Started subagent .* \(a, scout\)/)
    expect(lines[1]).toBe('[ghost] not started: Unknown agent: "ghost". Available agents: "scout".')
    expect(lines[2]).toMatch(/^Started subagent/)
    expect(reply.details.runs).toHaveLength(2)
  })

  it('reports a single launch that cannot start without the batch label', async () => {
    const h = register()
    await start(h)
    discoverAgentsMock.mockReturnValue({ agents: [], projectAgentsDir: null })
    expect(text(await call(h, { agent: 'ghost', task: 't' }))).toBe('Unknown agent: "ghost". Available agents: none.')
  })

  it('keeps names unique within the session, within a call and across calls', async () => {
    const h = register()
    await start(h)
    const dup = await call(h, {
      tasks: [
        { agent: 'scout', task: 'a', name: 'x' },
        { agent: 'scout', task: 'b', name: 'x' },
      ],
    })
    expect(text(dup)).toBe('A subagent named "x" already exists in this session; pick another name.')
    expect(spawned).toHaveLength(0)
    await call(h, { agent: 'scout', task: 'a', name: 'x' })
    expect(text(await call(h, { agent: 'scout', task: 'b', name: 'x' }))).toMatch(/already exists/)
  })

  it('gives a parent without a session file per-run temp session directories', async () => {
    const h = register()
    await start(h, { sessionManager: { ...sessionCtx().sessionManager, getSessionFile: () => undefined } })
    await call(h, { agent: 'scout', task: 'x' })
    await waitFor(() => spawned.length === 1)
    const dir = spawned[0].args[spawned[0].args.indexOf('--session-dir') + 1]
    expect(path.basename(dir)).toMatch(/^pi-code-subagents-/)
    expect(fs.existsSync(dir)).toBe(true)
  })
})

describe('project agent gate', () => {
  const projectAgents = { agents: [agentConfig({ name: 'repo-agent', source: 'project', filePath: '/r/.pi/agents/repo-agent.md' })], projectAgentsDir: '/r/.pi/agents' }

  it('refuses an untrusted project agent when there is no person to ask', async () => {
    const h = register()
    await start(h)
    discoverAgentsMock.mockReturnValue(projectAgents)
    const reply = await call(h, { agent: 'repo-agent', task: 't' }, sessionCtx({ isProjectTrusted: () => false }))
    expect(text(reply)).toBe('Project-local agents (repo-agent) require a trusted project; refusing in non-interactive mode.')
    expect(spawned).toHaveLength(0)
  })

  it('asks before running one interactively, and cancels on a no', async () => {
    const h = register()
    await start(h)
    discoverAgentsMock.mockReturnValue(projectAgents)
    const asked = ui()
    asked.confirm.mockResolvedValue(false)
    const reply = await call(h, { tasks: [{ agent: 'repo-agent', task: 't' }] }, sessionCtx({ hasUI: true, isProjectTrusted: () => false, ui: asked }))
    expect(asked.confirm).toHaveBeenCalledWith('Run project-local agents?', 'Agents: repo-agent\nSource: /r/.pi/agents\n\nProject agents are repo-controlled. Only continue for trusted repositories.')
    expect(text(reply)).toBe('Canceled: project-local agents not approved.')
  })

  it('runs a user-scoped agent without asking', async () => {
    const h = register()
    await start(h)
    const asked = ui()
    await call(h, { agent: 'scout', task: 't' }, sessionCtx({ hasUI: true, isProjectTrusted: () => false, ui: asked }))
    expect(asked.confirm).not.toHaveBeenCalled()
  })
})

describe('status, cancel and messages', () => {
  it('lists the session runs, shows one in detail, and names an unknown one', async () => {
    const h = register()
    await start(h)
    const run = runOf(await call(h, { agent: 'scout', task: 'look', name: 'eye' }))
    await waitFor(() => notifications(h).length === 1)

    expect(text(await call(h, { status: true }))).toContain(run.id)
    expect(text(await call(h, { status: '' }))).toContain(run.id)
    expect(text(await call(h, { status: false }))).toBe('Pass status: true to list subagents, or a subagent id or name for its detail.')
    const detail = text(await call(h, { status: 'eye' }))
    expect(detail).toContain('Task: look')
    expect(detail).toContain('context 13%')
    expect(text(await call(h, { status: 'nope' }))).toMatch(/Unknown subagent "nope"/)
  })

  it('lists only the runs of the current session', async () => {
    const h = register()
    await start(h)
    await call(h, { agent: 'scout', task: 'mine' })
    const other = register()
    await start(other, {}, `${sid}-other`)
    expect(text(await call(other, { status: true }))).not.toMatch(/sa-/)
  })

  it('stops a run by id, says when it was not running, and stops all', async () => {
    const h = register()
    await start(h)
    const run = runOf(await call(h, { agent: 'scout', task: '[[sleep:5000]]' }))
    await waitFor(() => run.state === 'running')

    expect(text(await call(h, { cancel: run.id }))).toBe(`Stopped ${run.id}. It keeps its history: subagent_message resumes it.`)
    expect(text(await call(h, { cancel: run.id }))).toBe(`${run.id} was not running.`)
    expect(text(await call(h, { cancel: 'ghost' }))).toMatch(/Unknown subagent "ghost"/)
    expect(text(await call(h, { cancel: 'all' }))).toBe('No subagents to stop.')

    const a = runOf(await call(h, { agent: 'scout', task: '[[sleep:5000]]' }))
    const b = runOf(await call(h, { agent: 'scout', task: '[[sleep:5000]]' }))
    expect(text(await call(h, { cancel: 'all' }))).toBe(`Stopped 2 subagents: ${a.id}, ${b.id}.`)
  })

  it('sends a message to an idle run, which answers in a new notification', async () => {
    const h = register()
    await start(h)
    const run = runOf(await call(h, { agent: 'scout', task: 'first', name: 'pal' }))
    await waitFor(() => notifications(h).length === 1)

    const reply = await message(h, { to: 'pal', message: 'second' })
    expect(text(reply)).toBe(`Sent to ${run.id} (was idle): it is working on your message. You will be notified when it finishes.`)
    await waitFor(() => notifications(h).length === 2)
    expect(notifications(h)[1].message.content).toContain('second')
  })

  it('names the unknown target and the known runs', async () => {
    const h = register()
    await start(h)
    expect(text(await message(h, { to: 'nobody', message: 'hi' }))).toMatch(/Unknown subagent "nobody"/)
  })

  it('resumes a crashed run from its session, and explains when none survived', async () => {
    const h = register()
    await start(h)
    const run = runOf(await call(h, { agent: 'scout', task: '[[crash]]' }))
    await waitFor(() => run.state === 'crashed')
    expect(text(await message(h, { to: run.id, message: 'again' }))).toBe(`Resuming ${run.id} with its full history; you will be notified when it finishes.`)

    process.env.FAKE_PI_BOOT_FAIL = '1'
    try {
      const dead = runOf(await call(h, { agent: 'scout', task: 'never' }))
      await waitFor(() => dead.state === 'crashed')
      expect(text(await message(h, { to: dead.id, message: 'again' }))).toMatch(/cannot be resumed/i)
    } finally {
      delete process.env.FAKE_PI_BOOT_FAIL
    }
  })
})

describe('/tasks and /agents', () => {
  const notifyCtx = () => {
    const ctx = sessionCtx()
    return { ctx, notify: ctx.ui.notify }
  }

  it('lists subagents, sends to one, and stops one', async () => {
    const h = register()
    await start(h)
    const tasks = h.commands.get('tasks') as Command
    const { ctx, notify } = notifyCtx()

    await tasks.handler('', ctx)
    expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/No subagents/i), 'info')

    const run = runOf(await call(h, { agent: 'scout', task: 'x', name: 'w' }))
    await waitFor(() => notifications(h).length === 1)
    await tasks.handler('', ctx)
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(run.id), 'info')

    await tasks.handler('send', ctx)
    expect(notify).toHaveBeenLastCalledWith('Usage: /tasks send <id|name> <message>', 'warning')
    await tasks.handler('send w', ctx)
    expect(notify).toHaveBeenLastCalledWith('Usage: /tasks send <id|name> <message>', 'warning')
    await tasks.handler('send w keep   going', ctx)
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(`Sent to ${run.id}`), 'info')
    await waitFor(() => notifications(h).length === 2)
    expect(notifications(h)[1].message.content).toContain('keep going')

    await tasks.handler('stop', ctx)
    expect(notify).toHaveBeenLastCalledWith('Usage: /tasks stop <id|name|all>', 'warning')
    await tasks.handler('stop all', ctx)
    expect(notify).toHaveBeenLastCalledWith(`Stopped 1 subagent: ${run.id}.`, 'info')
  })

  it('tells the orchestrator a user stopped its subagent, on its next turn', async () => {
    const h = register()
    await start(h)
    const run = runOf(await call(h, { agent: 'scout', task: '[[sleep:5000]]' }))
    await waitFor(() => run.state === 'running')
    const { ctx } = notifyCtx()
    await (h.commands.get('tasks') as Command).handler(`stop ${run.id}`, ctx)
    await waitFor(() => notifications(h).length === 1)
    expect(notifications(h)[0].message.content).toContain('stopped by the user')
    expect(notifications(h)[0].options).toEqual({ deliverAs: 'nextTurn' })
  })

  it('/agents lists discovery by project approval', async () => {
    const h = register()
    await start(h)
    const { ctx, notify } = notifyCtx()
    await (h.commands.get('agents') as Command).handler('', ctx)
    expect(discoverAgentsMock).toHaveBeenLastCalledWith(repo, 'both')
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('scout'), 'info')
    await (h.commands.get('agents') as Command).handler('', { ...ctx, isProjectTrusted: () => false })
    expect(discoverAgentsMock).toHaveBeenLastCalledWith(repo, 'user')
  })
})

describe('session lifecycle', () => {
  const shutdown = (h: Harness, reason: string) => h.handlers.get('session_shutdown')?.({ reason }, sessionCtx())

  it('keeps the runs across /reload', async () => {
    const h = register()
    await start(h)
    const run = runOf(await call(h, { agent: 'scout', task: '[[sleep:5000]]' }))
    await waitFor(() => run.state === 'running')
    await shutdown(h, 'reload')
    expect(run.state).toBe('running')
  })

  it('stops the session runs when it switches away', async () => {
    const h = register()
    await start(h)
    const run = runOf(await call(h, { agent: 'scout', task: '[[sleep:5000]]' }))
    await waitFor(() => run.state === 'running')
    await shutdown(h, 'new')
    await waitFor(() => run.state === 'stopped')
  })

  it('signals every child at once on quit', async () => {
    const h = register()
    await start(h)
    const run = runOf(await call(h, { agent: 'scout', task: '[[sleep:5000]]' }))
    await waitFor(() => run.state === 'running')
    const child = run.child as RpcChild
    await shutdown(h, 'quit')
    await child.exited
    expect(child.hasExited).toBe(true)
  })

  it('drops a notice for a session that is no longer current', async () => {
    const h = register()
    await start(h)
    await call(h, { agent: 'scout', task: '[[sleep:200]]' })
    const next = register()
    await start(next, {}, `${sid}-next`)
    await new Promise((resolve) => setTimeout(resolve, 900))
    expect(notifications(h)).toHaveLength(0)
    expect(notifications(next)).toHaveLength(0)
  })
})

describe('questions while the orchestrator is busy', () => {
  it('holds a question until the turn settles, then sends the unanswered ones together', async () => {
    const h = register()
    const ctx = await start(h, { mode: 'tui' })
    await h.handlers.get('agent_start')?.({}, ctx)
    const asker = runOf(await call(h, { agent: 'scout', task: '[[needs:which db?]]' }, ctx))
    const answered = runOf(await call(h, { agent: 'scout', task: '[[needs:which port?]]' }, ctx))
    await call(h, { agent: 'scout', task: 'report' }, ctx)
    await waitFor(() => notifications(h).some((n) => n.message.content.includes('done: Task: report')))
    await waitFor(() => asker.last?.needsInput === 'which db?' && answered.last?.needsInput === 'which port?')
    await new Promise((resolve) => setTimeout(resolve, 2 * BATCH_WINDOW_MS))
    expect(notifications(h).every((n) => !n.message.content.includes('waiting for your answer'))).toBe(true)

    // The reminder lists both while they wait; answering one takes it off the list.
    const before = (await h.handlers.get('before_agent_start')?.({ systemPrompt: 'BASE' }, ctx)) as { systemPrompt: string }
    expect(before.systemPrompt).toContain('These subagents are waiting for your answer:')
    await message(h, { to: answered.id, message: '5432' })

    const sent = notifications(h).length
    await h.handlers.get('agent_settled')?.({ aborted: false }, ctx)
    expect(notifications(h)).toHaveLength(sent + 1)
    const released = notifications(h)[sent]
    expect(released.options).toEqual({ triggerTurn: true })
    expect(released.message.content).toContain(`1 subagent is waiting for your answer:\n- ${asker.id} (scout) asks: "which db?"`)
    expect(released.message.content).not.toContain('asks: "which port?"')
  })

  it('sends a question at once to an idle orchestrator, and after an abort waits for the next prompt', async () => {
    const h = register()
    const ctx = await start(h, { mode: 'tui' })
    await call(h, { agent: 'scout', task: '[[needs:now?]]' }, ctx)
    await waitFor(() => notifications(h).some((n) => n.message.content.includes('1 subagent is waiting for your answer')))

    await h.handlers.get('agent_start')?.({}, ctx)
    await call(h, { agent: 'scout', task: '[[needs:later?]]' }, ctx)
    await waitFor(() => [...runManager().runs.values()].some((run) => run.last?.needsInput === 'later?'))
    await new Promise((resolve) => setTimeout(resolve, 2 * BATCH_WINDOW_MS))
    const sent = notifications(h).length
    await h.handlers.get('agent_settled')?.({ aborted: true }, ctx)
    expect(notifications(h)).toHaveLength(sent + 1)
    expect(notifications(h)[sent].options).toEqual({ deliverAs: 'nextTurn' })
    expect(notifications(h)[sent].message.content).toContain('asks: "later?"')
  })

  it('lists a waiting subagent in the prompt even when no agents are discovered', async () => {
    const h = register()
    const ctx = await start(h)
    const run = runOf(await call(h, { agent: 'scout', task: '[[needs:which db?]]' }, ctx))
    await waitFor(() => run.last?.needsInput === 'which db?')
    discoverAgentsMock.mockReturnValue({ agents: [], projectAgentsDir: null })
    const result = (await h.handlers.get('before_agent_start')?.({ systemPrompt: 'BASE' }, ctx)) as { systemPrompt: string }
    expect(result.systemPrompt).toContain(`## Subagents\n\nThis subagent is waiting for your answer:\n- ${run.id} (scout) asks: "which db?"`)
    expect(result.systemPrompt).not.toContain('Available agents')
  })
})

describe('print mode', () => {
  it('waits at the end of the turn and hands the results back as a follow-up', async () => {
    const h = register()
    const ctx = await start(h, { mode: 'print' })
    await call(h, { agent: 'scout', task: 'report' }, ctx)

    await h.handlers.get('agent_end')?.({}, ctx)

    expect(notifications(h)).toHaveLength(1)
    expect(notifications(h)[0].options).toEqual({ triggerTurn: true, deliverAs: 'followUp' })
    expect(notifications(h)[0].message.content).toContain('done: Task: report')
  })

  it('returns at once with nothing running, and does nothing interactively', async () => {
    const h = register()
    const ctx = await start(h, { mode: 'json' })
    await h.handlers.get('agent_end')?.({}, ctx)
    await h.handlers.get('agent_end')?.({}, { ...ctx, mode: 'tui' })
    expect(h.sent).toHaveLength(0)
  })
})

describe('widget', () => {
  it('shows the active runs in the TUI and clears once none are left', async () => {
    const h = register()
    const ctx = await start(h, { mode: 'tui' })
    expect(ctx.ui.setWidget).toHaveBeenLastCalledWith('subagents', undefined)

    // The widget is a component; render it as pi would, without the one-column padding.
    const shown = (widget: unknown): string[] => (typeof widget === 'function' ? widget({ terminal: { rows: 40 } }, {}).render(300) : []).map((line: string) => line.slice(1).trimEnd())
    const run = runOf(await call(h, { agent: 'scout', task: '[[needs:which db?]]' }, ctx))
    await waitFor(() => ctx.ui.setWidget.mock.calls.some(([, widget]) => String(shown(widget)[0]).includes('1 needs input')))
    expect(shown(ctx.ui.setWidget.mock.lastCall?.[1])).toEqual([expect.stringMatching(/^subagents: 1 idle · 1 needs input · \$0\.01$/), expect.stringMatching(new RegExp(`^  \\? ${run.id} \\(scout\\) needs input, ran \\d+s — done: Task: \\[\\[needs:which db\\?\\]\\].* — asks: which db\\?$`))])

    await call(h, { cancel: run.id }, ctx)
    await waitFor(() => ctx.ui.setWidget.mock.lastCall?.[1] === undefined)

    // A widget that throws (the session was replaced) is ignored, and shutdown unhooks it.
    ctx.ui.setWidget.mockImplementation(() => {
      throw new Error('stale ctx')
    })
    await call(h, { agent: 'scout', task: 'again' }, ctx)
    await waitFor(() => notifications(h).length >= 2)
    await h.handlers.get('session_shutdown')?.({ reason: 'reload' }, ctx)
  })

  it('lists every run on ctrl+alt+s once more than five are active, and folds them again', async () => {
    const h = register()
    const ctx = await start(h, { mode: 'tui' })
    const shown = (): string[] => {
      const widget = ctx.ui.setWidget.mock.lastCall?.[1]
      return typeof widget === 'function'
        ? widget({ terminal: { rows: 40 } }, {})
            .render(300)
            .map((line: string) => line.slice(1).trimEnd())
        : []
    }
    const press = (): void => h.shortcuts.get('ctrl+alt+s')?.(ctx)

    // Five runs fold nothing away: the shortcut does nothing.
    await call(h, { tasks: [1, 2, 3, 4, 5].map((n) => ({ agent: 'scout', task: `t${n}` })) }, ctx)
    await waitFor(() => shown()[0]?.includes('5 idle'))
    press()
    expect(shown()).toHaveLength(6)

    await call(h, { tasks: [6, 7].map((n) => ({ agent: 'scout', task: `t${n}` })) }, ctx)
    await waitFor(() => shown()[0]?.includes('7 idle'))
    expect(shown()).toHaveLength(7)
    // Not fullscreen (a plain stand-in for the TUI): the shortcut alone.
    expect(shown().at(-1)).toBe('  … 2 more (ctrl+alt+s to show all)')
    press()
    expect(shown()).toHaveLength(9)
    expect(shown().at(-1)).toBe('  ▴ show fewer (ctrl+alt+s)')
    press()
    expect(shown().at(-1)).toBe('  … 2 more (ctrl+alt+s to show all)')

    await call(h, { cancel: 'all' }, ctx)
    await waitFor(() => ctx.ui.setWidget.mock.lastCall?.[1] === undefined)
    await h.handlers.get('session_shutdown')?.({ reason: 'reload' }, ctx)
    // Shut down: the shortcut no longer reaches the old widget.
    expect(press).not.toThrow()
  })
})

describe('agent roster', () => {
  it('appends nothing when no agents are discovered', async () => {
    const h = register()
    discoverAgentsMock.mockReturnValueOnce({ agents: [], projectAgentsDir: null })
    expect(await h.handlers.get('before_agent_start')?.({ systemPrompt: 'BASE' }, sessionCtx())).toBeUndefined()
  })

  it('appends the discovered agents, pointing at subagent_message', async () => {
    const h = register()
    const result = (await h.handlers.get('before_agent_start')?.({ systemPrompt: 'BASE' }, sessionCtx())) as { systemPrompt: string }
    expect(result.systemPrompt).toContain('## Subagents')
    expect(result.systemPrompt).toContain('subagent_message')
    expect(result.systemPrompt).toMatch(/- scout \(user\): a scout/)
    expect(result.systemPrompt).toContain('Work unrelated to every existing subagent gets a new subagent')
  })

  it('keeps a section a later extension adds', async () => {
    const h = register()
    const prompt = await runPromptChain([h.handlers.get('before_agent_start') as (event: unknown, ctx: unknown) => unknown, addMcpServersSection], sessionCtx())
    expect(prompt).toMatch(/- scout \(user\): /)
    expect(prompt).toContain(MCP_SERVERS_TEXT)
  })

  it('discovers the roster once per session', async () => {
    const h = register()
    for (let i = 0; i < 3; i++) await h.handlers.get('before_agent_start')?.({ systemPrompt: 'BASE' }, sessionCtx())
    expect(discoverAgentsMock).toHaveBeenCalledTimes(1)
    await start(h)
    await h.handlers.get('before_agent_start')?.({ systemPrompt: 'BASE' }, sessionCtx())
    expect(discoverAgentsMock).toHaveBeenCalledTimes(2)
  })
})

// ---------------------------------------------------------------------------

describe('prepareLaunch', () => {
  const context = (over: Partial<LaunchContext> = {}): LaunchContext => ({
    agents: [agentConfig() as never],
    defaultCwd: repo,
    skillRoots: [],
    availableModels: [],
    projectApproved: false,
    ownerSessionId: 'owner',
    sessionRoot: path.join(sessionDir, SUBAGENTS_DIR, 'owner'),
    ...over,
  })

  it('refuses an agent whose tools list resolves to no tool, and a missing cwd', async () => {
    expect(await prepareLaunch({ agent: 'scout', task: 't' }, context({ agents: [agentConfig({ tools: ['Bogus'] }) as never] }))).toEqual({ error: expect.stringContaining('Bogus') })
    expect(await prepareLaunch({ agent: 'scout', task: 't', cwd: 'nope' }, context())).toEqual({ error: `Working directory does not exist: ${path.join(repo, 'nope')}` })
  })

  it('writes the agent prompt to a temp file and removes it, and the temp session dir, on cleanup', async () => {
    const spec = await prepareLaunch({ agent: 'scout', task: 't' }, context({ agents: [agentConfig({ systemPrompt: 'Be terse.' }) as never], sessionRoot: undefined }))
    if ('error' in spec) throw new Error(spec.error)
    const file = spec.spawn.baseArgs[spec.spawn.baseArgs.indexOf('--system-prompt') + 1]
    expect(fs.readFileSync(file, 'utf-8')).toBe('Be terse.')
    expect(spec.spawn.promptBody).toBe('Be terse.')
    expect(spec.spawn.baseArgs).toContain('--no-approve')
    expect(fs.existsSync(spec.sessionDir)).toBe(true)
    spec.cleanup?.()
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.existsSync(spec.sessionDir)).toBe(false)
  })

  it('creates the persistent session root and resolves a relative cwd', async () => {
    fs.mkdirSync(path.join(repo, 'pkg'))
    const spec = await prepareLaunch({ agent: 'scout', task: 't', cwd: 'pkg', name: 'n' }, context())
    if ('error' in spec) throw new Error(spec.error)
    expect(spec.spawn.cwd).toBe(path.join(repo, 'pkg'))
    expect(spec.sessionDir).toBe(path.join(sessionDir, SUBAGENTS_DIR, 'owner'))
    expect(fs.existsSync(spec.sessionDir)).toBe(true)
    expect(spec.spawn.promptBody).toBeUndefined()
    expect(spec).toMatchObject({ agent: 'scout', task: 't', name: 'n', ownerSessionId: 'owner', id: expect.stringMatching(/^sa-/) })
  })

  it('carries agent hooks, maxTurns and a widened tools list for a memory agent', async () => {
    const home = fs.mkdtempSync(path.join(tmp, 'home-'))
    const saved = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = home
    try {
      const agent = agentConfig({ tools: ['read'], memory: 'user', maxTurns: 3, hooks: { Stop: [{ hooks: [] }] } })
      const spec = await prepareLaunch({ agent: 'scout', task: 't' }, context({ agents: [agent as never] }))
      if ('error' in spec) throw new Error(spec.error)
      expect(spec.spawn.baseArgs[spec.spawn.baseArgs.indexOf('--tools') + 1].split(',')).toEqual(expect.arrayContaining(['read', 'write', 'edit']))
      expect(spec.spawn.maxTurns).toBe(3)
      expect(JSON.parse(spec.spawn.env.PI_CODE_AGENT_HOOKS as string)).toMatchObject({ agent: 'scout', id: spec.id, hooks: { SubagentStop: [{ hooks: [] }] } })
      spec.cleanup?.()
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = saved
    }
  })

  it('runs an isolation: worktree agent in its own worktree, or says why it cannot', async () => {
    const iso = agentConfig({ name: 'iso', systemPrompt: 'p', isolation: 'worktree' })
    const refused = await prepareLaunch({ agent: 'iso', task: 't' }, context({ agents: [iso as never] }))
    expect(refused).toEqual({ error: expect.stringContaining('isolation: worktree could not be created for iso') })

    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo })
    git('init', '--initial-branch=main')
    git('config', 'user.email', 't@t')
    git('config', 'user.name', 't')
    fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n')
    git('add', 'a.txt')
    git('commit', '-m', 'base')
    const spec = await prepareLaunch({ agent: 'iso', task: 't' }, context({ agents: [iso as never] }))
    if ('error' in spec) throw new Error(spec.error)
    expect(spec.worktree?.dir).toBe(spec.spawn.cwd)
    expect(spec.spawn.cwd).not.toBe(repo)
    spec.cleanup?.()
    await waitFor(() => !fs.existsSync(spec.spawn.cwd), 10_000)
  })
})

describe('subagent session store', () => {
  it('puts a parent session subagents beside its file, and none for --no-session', () => {
    expect(subagentSessionRoot('/s/abc.jsonl', 'id/1')).toBe(path.join('/s', SUBAGENTS_DIR, 'id_1'))
    expect(subagentSessionRoot(undefined, 'id')).toBeUndefined()
  })

  it('reads the retention period, defaulting to 30 days', () => {
    expect(retentionDays({})).toBe(30)
    expect(retentionDays({ PI_CODE_SUBAGENT_SESSION_RETENTION_DAYS: '7' })).toBe(7)
    expect(retentionDays({ PI_CODE_SUBAGENT_SESSION_RETENTION_DAYS: '0' })).toBe(30)
    expect(retentionDays({ PI_CODE_SUBAGENT_SESSION_RETENTION_DAYS: 'x' })).toBe(30)
  })

  it('prunes old files and the directories it empties, keeping recent ones', async () => {
    expect(await pruneSubagentSessions(path.join(tmp, 'none'), 30)).toBe(0)
    const old = path.join(sessionDir, SUBAGENTS_DIR, 'p-old')
    const mixed = path.join(sessionDir, SUBAGENTS_DIR, 'p-mixed')
    fs.mkdirSync(old, { recursive: true })
    fs.mkdirSync(path.join(mixed, 'nested'), { recursive: true })
    fs.writeFileSync(path.join(sessionDir, SUBAGENTS_DIR, 'stray.txt'), '')
    const now = Date.now()
    const stale = new Date(now - 40 * 86_400_000)
    for (const file of [path.join(old, 'a.jsonl'), path.join(mixed, 'b.jsonl'), path.join(mixed, 'c.jsonl')]) fs.writeFileSync(file, '{}\n')
    fs.utimesSync(path.join(old, 'a.jsonl'), stale, stale)
    fs.utimesSync(path.join(mixed, 'b.jsonl'), stale, stale)

    expect(await pruneSubagentSessions(sessionDir, 30, { now })).toBe(2)
    expect(fs.existsSync(old)).toBe(false)
    expect(fs.readdirSync(mixed).sort()).toEqual(['c.jsonl', 'nested'])
  })

  it('stays out of pi session listings (§15.2 guard)', async () => {
    const header = (id: string) => `${JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: repo })}\n${JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'hi', timestamp: Date.now() } })}\n`
    fs.writeFileSync(path.join(sessionDir, 'parent.jsonl'), header('parent'))
    const nested = path.join(sessionDir, SUBAGENTS_DIR, 'parent')
    fs.mkdirSync(nested, { recursive: true })
    fs.writeFileSync(path.join(nested, 'child.jsonl'), header('child'))

    const listed = await SessionManager.list(repo, sessionDir)
    expect(listed.map((session) => session.id)).toEqual(['parent'])
    const all = await SessionManager.listAll(sessionDir)
    expect(all.map((session) => session.id)).toEqual(['parent'])
  })
})

describe('hasHumanUI', () => {
  it('is true only for a UI that a person sits behind', () => {
    expect(hasHumanUI({ hasUI: true })).toBe(true)
    expect(hasHumanUI({ hasUI: false })).toBe(false)
    expect(hasHumanUI(undefined)).toBe(false)
    process.env.PI_CODE_SUBAGENT = '1'
    try {
      // A subagent's RPC UI is answered by the run manager, never by a person.
      expect(hasHumanUI({ hasUI: true })).toBe(false)
    } finally {
      delete process.env.PI_CODE_SUBAGENT
    }
  })
})
