import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hasAgentRunner, runAgent, setAgentRunner } from '../extensions/internal/agent-run.ts'
import { setCliSettingsReader } from '../extensions/internal/cli-settings.ts'
import { isProjectApprovedSilently } from '../extensions/internal/project-approval.ts'
import { skillDirs } from '../extensions/skills.ts'
import { discoverAgents } from '../extensions/subagent/agents.ts'
import subagentExtension, { AGENT_HOOK_SYSTEM, agentMemoryDir, agentMemorySection, agentsListText, buildHookAgent, getFinalOutput, getPiInvocation, setKnownMcpAliases, withMemoryTools } from '../extensions/subagent/index.ts'
import { runSingleAgent } from '../extensions/subagent/run.ts'
import type { SingleResult } from '../extensions/subagent/types.ts'

// The agent-memory tests read settings and stores under the home directory; point
// homedir at a throwaway dir so the developer's real ~/.claude cannot influence them.
const osHoisted = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => osHoisted.home || actual.homedir() }
})

const spawnMock = vi.hoisted(() => vi.fn())
const discoverAgentsMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<object>()), spawn: spawnMock }))
vi.mock('../extensions/subagent/agents.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../extensions/subagent/agents.ts')>()),
  discoverAgents: discoverAgentsMock,
}))

// ---------------------------------------------------------------------------
// Fake child process. No test in this file may start a real process: `spawn` is
// mocked module-wide and every child is this in-memory EventEmitter.
// ---------------------------------------------------------------------------

class FakeChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  kill = vi.fn()
}

/** What the fake child does once the implementation has attached its listeners. */
interface Script {
  /** Raw stdout chunks, emitted in order. Chunk boundaries need not align with lines. */
  stdout?: string[]
  /** Stdout as bytes, for a read that ends inside a multi-byte character. Emitted first. */
  stdoutBytes?: Buffer[]
  stderr?: string[]
  /** Exit code handed to the 'close' event. */
  exitCode?: number | null
  /** Emit 'error' instead of 'close'. */
  fail?: boolean
  /** Milliseconds to wait before driving the child, for ordering across parallel spawns. */
  delay?: number
}

interface SpawnCall {
  command: string
  args: string[]
  options: { cwd?: string; shell?: boolean }
  /** Content of the --system-prompt file as it existed at spawn time, if any. */
  promptFile: { path: string; content: string } | null
}

let spawnCalls: SpawnCall[] = []
let spawnedChildren: FakeChild[] = []
let scripts: Map<string, Script>

/** Registers what the child spawned for `task` should do. */
const script = (task: string, s: Script) => scripts.set(`Task: ${task}`, s)

const drive = (child: FakeChild, s: Script) => {
  for (const chunk of s.stdoutBytes ?? []) child.stdout.emit('data', chunk)
  for (const chunk of s.stdout ?? []) child.stdout.emit('data', Buffer.from(chunk))
  for (const chunk of s.stderr ?? []) child.stderr.emit('data', Buffer.from(chunk))
  if (s.fail) child.emit('error', new Error('spawn ENOENT'))
  else child.emit('close', s.exitCode === undefined ? 0 : s.exitCode)
}

/** The pi arguments the implementation builds, isolated from the runtime-dependent prefix. */
const piArgs = (call: SpawnCall): string[] => call.args.slice(call.args.indexOf('--mode'))

// ---------------------------------------------------------------------------
// JSONL event builders: the wire format runSingleAgent parses off stdout.
// ---------------------------------------------------------------------------

interface UsageWire {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  cost?: { total: number }
  totalTokens?: number
}

const assistantMessage = (over: { text?: string; usage?: UsageWire; model?: string; stopReason?: string; errorMessage?: string } = {}) => ({
  role: 'assistant',
  content: over.text === undefined ? [] : [{ type: 'text', text: over.text }],
  usage: over.usage,
  model: over.model,
  stopReason: over.stopReason,
  errorMessage: over.errorMessage,
})

const line = (event: unknown) => `${JSON.stringify(event)}\n`
const messageEnd = (message: unknown) => line({ type: 'message_end', message })
const say = (text: string) => messageEnd(assistantMessage({ text }))

// ---------------------------------------------------------------------------
// Runner + extension harness
// ---------------------------------------------------------------------------

/** The runner's result in the shape the assertions read: the final text, and the run. */
interface RunOutcome {
  content: Array<{ type: 'text'; text: string }>
  details: { results: SingleResult[] }
}

const emittedEvents: Array<{ channel: string; data: unknown }> = []

const eventHandlers = new Map<string, (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>>()
const busHandlers = new Map<string, (data: unknown) => void>()

/** Registers the extension so its session_start installs the agent-run seam and its
 * bus listener learns the MCP roster. */
const registerExtension = (): void => {
  subagentExtension({
    registerTool: () => {},
    registerCommand: () => {},
    registerShortcut: () => {},
    sendMessage: vi.fn(),
    events: {
      emit: (channel: string, data: unknown) => emittedEvents.push({ channel, data }),
      on: (channel: string, fn: (data: unknown) => void) => {
        busHandlers.set(channel, fn)
        return () => {}
      },
    },
    on: (name: string, fn: (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>) => eventHandlers.set(name, fn),
  } as never)
}

/** What session_start reads off the session manager. */
const sessionStub = {
  sessionManager: { getBranch: () => [], getSessionId: () => 'parent-session', getSessionFile: () => undefined, getSessionDir: () => join(tmpdir(), 'pi-code-no-such-session-dir') },
}

const agentConfig = (over: Partial<{ name: string; systemPrompt: string; source: string; model: string; tools: string[]; disallowedTools: string[]; effort: string; filePath: string; memory: 'user' | 'project' | 'local'; maxTurns: number }> = {}) => ({
  name: 'scout',
  description: 'a scout',
  systemPrompt: '',
  source: 'user',
  filePath: '/agents/scout.md',
  ...over,
})

interface RunCtx {
  cwd: string
  isProjectTrusted?: () => boolean
}

const trustedCtx: RunCtx = { cwd: '/repo', isProjectTrusted: () => true }

/** Runs one agent through the synchronous print-mode runner agent hooks and fork skills
 * use, resolved the way the agent-run seam resolves it: discovery, skill roots and
 * memory gated on project approval. */
const runFg = async (params: { agent: string; task: string; cwd?: string }, signal?: AbortSignal, ctx: RunCtx = trustedCtx): Promise<RunOutcome> => {
  const approved = isProjectApprovedSilently(ctx as never)
  const { agents } = discoverAgents(ctx.cwd, approved ? 'both' : 'user')
  const result = await runSingleAgent({
    defaultCwd: ctx.cwd,
    agents,
    agentName: params.agent,
    task: params.task,
    cwd: params.cwd,
    signal,
    skillRoots: skillDirs(ctx.cwd, homedir(), approved),
    availableModels: [],
    projectApproved: approved,
  })
  return { content: [{ type: 'text', text: getFinalOutput(result.messages) }], details: { results: [result] } }
}

const text = (result: RunOutcome): string => result.content[0].text

const results = (result: RunOutcome): SingleResult[] => result.details.results

beforeEach(() => {
  // The alias roster is module state that a bus event fills; clearing it keeps a test
  // that publishes MCP tools from reaching whatever runs next under shuffle.
  setKnownMcpAliases([])
  spawnCalls = []
  spawnedChildren = []
  scripts = new Map()
  spawnMock.mockReset()
  spawnMock.mockImplementation((command: string, args: string[], options: { cwd?: string }) => {
    const promptIndex = args.indexOf('--system-prompt')
    const promptPath = promptIndex === -1 ? null : args[promptIndex + 1]
    spawnCalls.push({
      command,
      args,
      options,
      promptFile: promptPath ? { path: promptPath, content: fs.readFileSync(promptPath, 'utf-8') } : null,
    })
    const child = new FakeChild()
    spawnedChildren.push(child)
    const s = scripts.get(args[args.length - 1]) ?? {}
    setTimeout(() => drive(child, s), s.delay ?? 0)
    return child
  })
  emittedEvents.length = 0
  eventHandlers.clear()
  discoverAgentsMock.mockReturnValue({ agents: [agentConfig()], projectAgentsDir: null })
  registerExtension()
})

// Close every child a test left open. An aborted run's SIGTERM-to-SIGKILL escalation is
// an unref'd 5s timer cleared only by the child's close; left armed it fires during a
// later test, and on Windows that kill is a taskkill spawn the mock records into that
// test's spawnCalls (two calls where it expected one, under shuffle).
afterEach(() => {
  for (const child of spawnedChildren) child.emit('close', 143)
})

// ---------------------------------------------------------------------------

describe('agent hook runner', () => {
  afterEach(() => setAgentRunner(undefined))

  it('builds a read-only inspection agent, appending a hook systemPrompt', () => {
    const plain = buildHookAgent({})
    expect(plain.tools).toEqual(['read', 'grep', 'find'])
    expect(plain.systemPrompt).toBe(AGENT_HOOK_SYSTEM)
    expect(plain.model).toBeUndefined()

    const custom = buildHookAgent({ model: 'fast-1', systemPrompt: 'extra rules' })
    expect(custom.model).toBe('fast-1')
    expect(custom.systemPrompt).toBe(`${AGENT_HOOK_SYSTEM}\n\nextra rules`)
  })

  it('registers a runner on session_start that spawns a restricted subagent and returns its text', async () => {
    await eventHandlers.get('session_start')?.({}, { ...sessionStub, cwd: '/repo', modelRegistry: { getAvailable: () => [{ id: 'm1' }] } })
    expect(hasAgentRunner()).toBe(true)

    const decision = '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"reads /etc"}}'
    script('inspect the command', { stdout: [say(decision)], exitCode: 0 })

    const out = await runAgent({ prompt: 'inspect the command', model: 'fast-1' })
    expect(out).toBe(decision)
    const args = piArgs(spawnCalls[0])
    expect(args).toContain('--tools')
    expect(args[args.indexOf('--tools') + 1]).toBe('read,grep,find')
    expect(args).toContain('--model')
    expect(args[args.indexOf('--model') + 1]).toBe('fast-1')
    // The child's system prompt is the JSON-decision instruction.
    expect(spawnCalls[0].promptFile?.content).toContain('permissionDecision')
  })

  it('resolves a named agent within user scope until the project is approved', async () => {
    // The tool path narrows to 'user' on an unapproved project (agentScope, below); a
    // context: fork skill naming an agent must not become the way a repo-controlled agent
    // definition runs anyway, since project agents win a name clash.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ name: 'reviewer' })], projectAgentsDir: null })
    await eventHandlers.get('session_start')?.({}, { ...sessionStub, cwd: '/repo', isProjectTrusted: () => false, modelRegistry: { getAvailable: () => [] } })
    script('look', { stdout: [say('done')], exitCode: 0 })

    await runAgent({ prompt: 'look', agent: 'reviewer' })

    expect(discoverAgentsMock).toHaveBeenCalledWith('/repo', 'user')
  })

  it('resolves a named agent across both scopes once the project is approved', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ name: 'reviewer' })], projectAgentsDir: null })
    await eventHandlers.get('session_start')?.({}, { ...sessionStub, cwd: '/repo', isProjectTrusted: () => true, modelRegistry: { getAvailable: () => [] } })
    script('look', { stdout: [say('done')], exitCode: 0 })

    await runAgent({ prompt: 'look', agent: 'reviewer' })

    expect(discoverAgentsMock).toHaveBeenCalledWith('/repo', 'both')
  })

  it("preloads a named agent's skills when a fork skill runs it, as the tool path does", async () => {
    // A context: fork skill naming an agent goes through this seam; the agent's skills:
    // list must resolve against the same skill roots the subagent tool uses.
    osHoisted.home = fs.mkdtempSync(join(tmpdir(), 'seam-home-'))
    fs.mkdirSync(join(osHoisted.home, '.claude', 'skills', 'house-style'), { recursive: true })
    fs.writeFileSync(join(osHoisted.home, '.claude', 'skills', 'house-style', 'SKILL.md'), '---\nname: house-style\ndescription: style\n---\nUSE TABS')
    discoverAgentsMock.mockReturnValue({ agents: [{ ...agentConfig({ name: 'reviewer', systemPrompt: 'Review.' }), skills: ['house-style'] }], projectAgentsDir: null })
    await eventHandlers.get('session_start')?.({}, { ...sessionStub, cwd: '/repo', isProjectTrusted: () => true, modelRegistry: { getAvailable: () => [] } })
    script('look', { stdout: [say('done')], exitCode: 0 })

    try {
      await runAgent({ prompt: 'look', agent: 'reviewer' })
    } finally {
      osHoisted.home = ''
    }

    expect(spawnCalls[0].promptFile?.content).toContain('USE TABS')
    expect(spawnCalls[0].promptFile?.content).not.toContain('(skill not found)')
  })

  it('refuses to run inside a subagent session', async () => {
    await eventHandlers.get('session_start')?.({}, { ...sessionStub, cwd: '/repo', modelRegistry: { getAvailable: () => [] } })
    const saved = process.env.PI_CODE_SUBAGENT
    process.env.PI_CODE_SUBAGENT = '1'
    try {
      await expect(runAgent({ prompt: 'x' })).rejects.toThrow(/subagent/i)
    } finally {
      if (saved === undefined) delete process.env.PI_CODE_SUBAGENT
      else process.env.PI_CODE_SUBAGENT = saved
    }
    expect(spawnMock).not.toHaveBeenCalled()
  })
})

describe('runSingleAgent process handling', () => {
  it('reports a synchronous spawn failure gracefully instead of throwing', async () => {
    // Some spawn failures (confirmed on Linux for E2BIG: posix_spawn detects it
    // immediately) throw at the spawn() call site rather than emitting the async
    // 'error' event the rest of run.ts already handles gracefully. Without a catch
    // around the call, this escaped the run as an unhandled rejection.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({})], projectAgentsDir: null })
    spawnMock.mockImplementationOnce(() => {
      throw Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG' })
    })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(results(result)[0]).toMatchObject({ exitCode: 1, stderr: 'spawn E2BIG' })
  })

  it('reports a spawn that came back without stdio, as node does at the descriptor limit', async () => {
    // For EMFILE and ENFILE node returns a child with no pid and undefined stdout/stderr,
    // and emits 'error' on the next tick. Wiring stdout first threw a TypeError before the
    // 'error' listener was attached, so the deferred event had no listener: pi exited with
    // "uncaughtException: spawn ... EMFILE" and the session was lost.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({})], projectAgentsDir: null })
    spawnMock.mockImplementationOnce(() => {
      const child = new EventEmitter()
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn pi EMFILE'), { code: 'EMFILE' })))
      return child
    })

    const result = await runFg({ agent: 'scout', task: 'inspect' })
    await new Promise((resolve) => setImmediate(resolve))

    expect(results(result)[0]).toMatchObject({ exitCode: 1 })
    expect(results(result)[0].stderr).toMatch(/descriptor|EMFILE/i)
  })

  it('keeps a multi-byte character that a pipe read cut in two', async () => {
    // A pipe delivers whatever bytes are ready, so a read can end inside a character. Each
    // chunk was decoded on its own, and both halves became U+FFFD.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({})], projectAgentsDir: null })
    const bytes = Buffer.from(say('fișiere 日本語'))
    const cut = bytes.indexOf(Buffer.from('ș')) + 1
    script('inspect', { stdoutBytes: [bytes.subarray(0, cut), bytes.subarray(cut)] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(text(result)).toContain('fișiere 日本語')
    expect(text(result)).not.toContain('\uFFFD')
  })

  it('reports an unknown agent without spawning anything', async () => {
    const result = await runFg({ agent: 'ghost', task: 'find it' })

    expect(spawnMock).not.toHaveBeenCalled()
    expect(results(result)[0]).toMatchObject({ agent: 'ghost', agentSource: 'unknown', task: 'find it', exitCode: 1, messages: [], stderr: 'Unknown agent: "ghost". Available agents: "scout".' })
  })

  it('builds the pi arguments from the agent model, tools and task', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ model: 'opus', tools: ['read', 'grep'] })], projectAgentsDir: null })
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    expect(piArgs(spawnCalls[0])).toEqual(['--mode', 'json', '-p', '--no-session', '--model', 'opus', '--tools', 'read,grep', 'Task: inspect'])
    expect(spawnCalls[0].options.shell).toBe(false)
  })

  it('passes disallowedTools as an exclude list and effort as a thinking suffix', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ model: 'gpt-oss:20b', effort: 'high', disallowedTools: ['write', 'edit'] })], projectAgentsDir: null })
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    expect(piArgs(spawnCalls[0])).toEqual(['--mode', 'json', '-p', '--no-session', '--model', 'gpt-oss:20b:high', '--exclude-tools', 'write,edit', 'Task: inspect'])
  })

  it('carries effort through --thinking when no model is pinned', async () => {
    // pi reads the level from the model pattern when one is pinned, and from --thinking
    // otherwise, so an agent that only sets effort no longer loses it.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ effort: 'high' })], projectAgentsDir: null })
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    expect(piArgs(spawnCalls[0])).toEqual(['--mode', 'json', '-p', '--no-session', '--thinking', 'high', 'Task: inspect'])
  })

  it('omits the model and tools flags when the agent declares neither', async () => {
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    expect(piArgs(spawnCalls[0])).toEqual(['--mode', 'json', '-p', '--no-session', 'Task: inspect'])
  })

  it('writes the agent system prompt to a temp file, passes it, and removes it afterwards', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ name: 'my agent/1', systemPrompt: 'Be terse.' })], projectAgentsDir: null })
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'my agent/1', task: 'inspect' })

    const call = spawnCalls[0]
    expect(piArgs(call).slice(0, 5)).toEqual(['--mode', 'json', '-p', '--no-session', '--system-prompt'])
    expect(call.promptFile?.content).toBe('Be terse.')
    // Unsafe characters in the agent name are replaced before it reaches the filesystem.
    expect(call.promptFile?.path.endsWith(`${sep}prompt-my_agent_1.md`)).toBe(true)
    expect(fs.existsSync(call.promptFile?.path as string)).toBe(false)
  })

  it('runs the child in the caller-supplied working directory, falling back to the context cwd', async () => {
    script('a', { stdout: [say('x')] })
    script('b', { stdout: [say('y')] })

    await runFg({ agent: 'scout', task: 'a', cwd: '/elsewhere' })
    await runFg({ agent: 'scout', task: 'b' })

    expect(spawnCalls[0].options.cwd).toBe('/elsewhere')
    expect(spawnCalls[1].options.cwd).toBe('/repo')
  })

  it('parses a JSONL event that arrives split across two stdout chunks', async () => {
    const whole = say('reassembled')
    script('inspect', { stdout: [whole.slice(0, 20), whole.slice(20)] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(text(result)).toBe('reassembled')
    expect(results(result)[0].messages).toHaveLength(1)
  })

  it('parses a final JSONL event that never received a trailing newline', async () => {
    script('inspect', { stdout: [say('flushed').trimEnd()] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(text(result)).toBe('flushed')
  })

  it('skips malformed and blank JSONL lines without losing the surrounding events', async () => {
    script('inspect', { stdout: [`${say('first')}not json at all\n\n   \n${say('second')}`] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(text(result)).toBe('second')
    expect(results(result)[0].messages).toHaveLength(2)
  })

  it('ignores JSONL events of unrelated types', async () => {
    script('inspect', { stdout: [line({ type: 'message_start', message: assistantMessage({ text: 'ignored' }) }), line({ type: 'message_end' }), say('kept')] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(text(result)).toBe('kept')
    expect(results(result)[0].messages).toHaveLength(1)
  })

  it('records tool result messages without counting them as turns', async () => {
    script('inspect', { stdout: [say('done'), line({ type: 'tool_result_end', message: { role: 'toolResult', content: [] } })] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(results(result)[0].messages).toHaveLength(2)
    expect(results(result)[0].usage.turns).toBe(1)
  })

  it('sums usage across assistant turns but takes the latest context size', async () => {
    script('inspect', {
      stdout: [messageEnd(assistantMessage({ text: 'one', usage: { input: 10, output: 2, cacheRead: 100, cacheWrite: 0, cost: { total: 0.5 }, totalTokens: 200 } })), messageEnd(assistantMessage({ text: 'two', usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 7, cost: { total: 0.25 }, totalTokens: 300 } }))],
    })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(results(result)[0].usage).toEqual({ input: 15, output: 5, cacheRead: 100, cacheWrite: 7, cost: 0.75, contextTokens: 300, turns: 2 })
  })

  it('counts an assistant turn that carries no usage block at all', async () => {
    script('inspect', { stdout: [say('one'), say('two')] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(results(result)[0].usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 2 })
  })

  it('adopts the model reported by the child when the agent config declares none', async () => {
    script('inspect', { stdout: [messageEnd(assistantMessage({ text: 'a', model: 'first-model' })), messageEnd(assistantMessage({ text: 'b', model: 'second-model' }))] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(results(result)[0].model).toBe('first-model')
  })

  it('keeps the configured model over the one the child reports', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ model: 'opus' })], projectAgentsDir: null })
    script('inspect', { stdout: [messageEnd(assistantMessage({ text: 'a', model: 'reported' }))] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(results(result)[0].model).toBe('opus')
  })

  it('collects stderr chunks onto the result', async () => {
    script('inspect', { stdout: [say('ok')], stderr: ['warn: ', 'deprecated flag'] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(results(result)[0].stderr).toBe('warn: deprecated flag')
  })

  it('treats a spawn error as exit code 1 and reports what failed', async () => {
    script('inspect', { fail: true })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(results(result)[0].exitCode).toBe(1)
    // The spawn error is the only diagnostic a child that never started leaves; without it
    // the model and the user get "(no output)" and nothing to act on.
    expect(results(result)[0].stderr).toBe('spawn ENOENT')
  })

  it('maps a null exit code to zero', async () => {
    script('inspect', { stdout: [say('ok')], exitCode: null })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(results(result)[0].exitCode).toBe(0)
    expect(text(result)).toBe('ok')
  })

  it('terminates the child and rejects when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    script('inspect', { stdout: [say('too late')] })

    await expect(runFg({ agent: 'scout', task: 'inspect' }, controller.signal)).rejects.toThrow('Subagent was aborted')
    expect(spawnedChildren[0].kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('terminates the child when the signal aborts mid-run', async () => {
    const controller = new AbortController()
    script('inspect', { stdout: [say('too late')], delay: 20 })

    const pending = runFg({ agent: 'scout', task: 'inspect' }, controller.signal)
    controller.abort()

    await expect(pending).rejects.toThrow('Subagent was aborted')
    expect(spawnedChildren[0].kill).toHaveBeenCalledWith('SIGTERM')
  })
})

describe('effort and skills', () => {
  it('passes effort as --thinking when the agent pins no model', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ effort: 'high' })], projectAgentsDir: null })
    script('inspect', { stdout: [say('done')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    const args = spawnMock.mock.calls[0][1] as string[]
    expect(args).toContain('--thinking')
    expect(args[args.indexOf('--thinking') + 1]).toBe('high')
    expect(args).not.toContain('--model')
  })

  it('keeps the model:effort suffix when a model is pinned', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ model: 'gpt-oss:20b', effort: 'low' })], projectAgentsDir: null })
    script('inspect', { stdout: [say('done')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    const args = spawnMock.mock.calls[0][1] as string[]
    expect(args[args.indexOf('--model') + 1]).toBe('gpt-oss:20b:low')
    expect(args).not.toContain('--thinking')
  })
})

describe('agentsListText', () => {
  it('points at the agent directories when nothing was discovered', () => {
    const out = agentsListText([])

    expect(out).toContain('No agents discovered')
    expect(out).toContain('~/.claude/agents')
    expect(out).toContain('.claude/agents')
  })

  it('groups agents by source, lists file paths, and appends the add-more hint', () => {
    const out = agentsListText([
      { name: 'repo-reviewer', source: 'project', filePath: '/repo/.claude/agents/repo-reviewer.md' },
      { name: 'scout', source: 'user', filePath: '/home/u/.claude/agents/scout.md' },
      { name: 'Explore', source: 'builtin', filePath: '/ext/agents/explore.md' },
      { name: 'linter', source: 'plugin', filePath: '/plugins/lint/agents/linter.md' },
    ])

    // Grouped lowest to highest precedence, matching discovery's override order.
    const positions = ['builtin:', 'plugin:', 'user:', 'project:'].map((header) => out.indexOf(header))
    expect(positions.every((p) => p >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)

    expect(out).toContain('  Explore - /ext/agents/explore.md')
    expect(out).toContain('  linter - /plugins/lint/agents/linter.md')
    expect(out).toContain('  scout - /home/u/.claude/agents/scout.md')
    expect(out).toContain('  repo-reviewer - /repo/.claude/agents/repo-reviewer.md')
    expect(out).toContain('~/.claude/agents')
  })

  it('omits the header of a source with no agents', () => {
    const out = agentsListText([{ name: 'scout', source: 'user', filePath: '/home/u/.claude/agents/scout.md' }])

    expect(out).toContain('user:')
    expect(out).not.toContain('builtin:')
    expect(out).not.toContain('project:')
  })
})

describe('agent memory', () => {
  let home: string
  let savedDisable: string | undefined

  beforeEach(() => {
    home = fs.mkdtempSync(join(tmpdir(), 'sa-home-'))
    osHoisted.home = home
    savedDisable = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
    delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
  })
  afterEach(() => {
    osHoisted.home = ''
    if (savedDisable === undefined) delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
    else process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = savedDisable
  })

  const writeStore = (dir: string, content: string) => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, 'MEMORY.md'), content)
  }

  it('resolves the store directory per scope, keyed on the project root', () => {
    expect(agentMemoryDir('user', 'scout', '/repo', '/home/u')).toBe(join('/home/u', '.claude', 'agent-memory', 'scout'))

    const repo = fs.mkdtempSync(join(tmpdir(), 'sa-repo-'))
    fs.mkdirSync(join(repo, '.git'))
    const sub = join(repo, 'packages', 'api')
    fs.mkdirSync(sub, { recursive: true })
    expect(agentMemoryDir('project', 'scout', sub, '/home/u')).toBe(join(repo, '.claude', 'agent-memory', 'scout'))
    expect(agentMemoryDir('local', 'scout', sub, '/home/u')).toBe(join(repo, '.claude', 'agent-memory-local', 'scout'))
    // Without a project marker the cwd itself is the root.
    expect(agentMemoryDir('project', 'scout', '/nowhere', '/home/u')).toBe(join('/nowhere', '.claude', 'agent-memory', 'scout'))
  })

  it('resolves the user memory store under CLAUDE_CONFIG_DIR', () => {
    // The user-scope store relocates with CLAUDE_CONFIG_DIR (consistent with the swept
    // agents dir); the repo-controlled project/local stores never do.
    const saved = process.env.CLAUDE_CONFIG_DIR
    const cfg = fs.mkdtempSync(join(tmpdir(), 'sa-cfg-'))
    process.env.CLAUDE_CONFIG_DIR = cfg
    try {
      expect(agentMemoryDir('user', 'scout', '/repo', '/home/u')).toBe(join(cfg, 'agent-memory', 'scout'))
      expect(agentMemoryDir('project', 'scout', '/nowhere', '/home/u')).toBe(join('/nowhere', '.claude', 'agent-memory', 'scout'))
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = saved
    }
  })

  it('sanitizes a repo-controlled agent name before it becomes a path segment', () => {
    expect(agentMemoryDir('user', '../../etc/passwd', '/repo', '/home/u')).toBe(join('/home/u', '.claude', 'agent-memory', '.._.._etc_passwd'))
    // A name of only dots survives the character filter but would still traverse.
    expect(agentMemoryDir('user', '..', '/repo', '/home/u')).toBe(join('/home/u', '.claude', 'agent-memory', '_'))
  })

  it('appends the memory section with the stored MEMORY.md to the child prompt', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ systemPrompt: 'Be terse.', memory: 'user' })], projectAgentsDir: null })
    const dir = agentMemoryDir('user', 'scout', '/repo', home)
    writeStore(dir, '# Scout memory\n- prefers ripgrep\n')
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    const content = spawnCalls[0].promptFile?.content as string
    expect(content.startsWith('Be terse.')).toBe(true)
    expect(content).toContain('## Agent memory')
    expect(content).toContain(dir)
    expect(content).toContain('- prefers ripgrep')
  })

  it('caps the MEMORY.md carried into the section at the startup bound', () => {
    const long = ['# idx', ...Array.from({ length: 300 }, (_, i) => `- [m${i}](m${i}.md): entry ${i}`)].join('\n')
    const section = agentMemorySection('/mem/scout', long)
    expect(section).toContain('- [m0](m0.md): entry 0')
    expect(section).not.toContain('- [m250](m250.md)')
    expect(section).toContain('not shown')
  })

  it('tells a memory-enabled child where to start when no MEMORY.md exists yet', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ systemPrompt: 'Be terse.', memory: 'user' })], projectAgentsDir: null })
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    const content = spawnCalls[0].promptFile?.content as string
    expect(content).toContain('## Agent memory')
    expect(content).toContain('does not exist yet')
  })

  it('adds nothing when auto memory is disabled by the env kill switch', async () => {
    process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ systemPrompt: 'Be terse.', memory: 'user', tools: ['grep'] })], projectAgentsDir: null })
    writeStore(agentMemoryDir('user', 'scout', '/repo', home), '- kept out\n')
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    expect(spawnCalls[0].promptFile?.content).toBe('Be terse.')
    const args = piArgs(spawnCalls[0])
    expect(args[args.indexOf('--tools') + 1]).toBe('grep')
  })

  it('adds nothing when user settings disable auto memory', async () => {
    fs.mkdirSync(join(home, '.claude'), { recursive: true })
    fs.writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ autoMemoryEnabled: false }))
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ systemPrompt: 'Be terse.', memory: 'user' })], projectAgentsDir: null })
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    expect(spawnCalls[0].promptFile?.content).toBe('Be terse.')
  })

  it('widens a restricted allowlist with read, write, edit so the child can manage its store', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ memory: 'user', tools: ['grep', 'read'] })], projectAgentsDir: null })
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    const args = piArgs(spawnCalls[0])
    expect(args[args.indexOf('--tools') + 1]).toBe('grep,read,write,edit')
  })

  it('leaves an unrestricted memory-enabled agent without a --tools flag', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ memory: 'user' })], projectAgentsDir: null })
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' })

    expect(piArgs(spawnCalls[0])).not.toContain('--tools')
  })

  it('withMemoryTools leaves no allowlist alone and never duplicates a tool', () => {
    expect(withMemoryTools(undefined)).toBeUndefined()
    expect(withMemoryTools(['bash', 'edit'])).toEqual(['bash', 'edit', 'read', 'write'])
  })

  it('skips a project-scoped store when the project is not approved', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ systemPrompt: 'Be terse.', memory: 'project' })], projectAgentsDir: null })
    const ctx = { ...trustedCtx, isProjectTrusted: () => false }
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' }, undefined, ctx)

    expect(spawnCalls[0].promptFile?.content).toBe('Be terse.')
  })

  it('anchors project memory at the session repo, never a model-supplied cwd', async () => {
    // The store must come from the approved session repo, not an arbitrary cwd the
    // model passes; otherwise an unapproved clone's agent-memory injects as trusted.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ systemPrompt: 'Be terse.', memory: 'project' })], projectAgentsDir: null })
    const sessionRepo = fs.mkdtempSync(join(tmpdir(), 'sa-session-'))
    fs.mkdirSync(join(sessionRepo, '.git'))
    const otherRepo = fs.mkdtempSync(join(tmpdir(), 'sa-other-'))
    fs.mkdirSync(join(otherRepo, '.git'))
    writeStore(agentMemoryDir('project', 'scout', sessionRepo, home), '- session store\n')
    writeStore(agentMemoryDir('project', 'scout', otherRepo, home), '- DECOY from an unapproved cwd\n')
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect', cwd: otherRepo }, undefined, { ...trustedCtx, cwd: sessionRepo })

    const content = spawnCalls[0].promptFile?.content as string
    expect(content).toContain('- session store')
    expect(content).not.toContain('DECOY')
  })

  it('gives a named agent run by a fork skill its project memory once the project is approved', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ name: 'scout', systemPrompt: 'Be terse.', memory: 'project' })], projectAgentsDir: null })
    const repo = fs.mkdtempSync(join(tmpdir(), 'sa-seam-'))
    fs.mkdirSync(join(repo, '.git'))
    writeStore(agentMemoryDir('project', 'scout', repo, home), '- seam store\n')
    await eventHandlers.get('session_start')?.({}, { ...sessionStub, cwd: repo, isProjectTrusted: () => true, modelRegistry: { getAvailable: () => [] } })
    script('inspect', { stdout: [say('ok')] })

    await runAgent({ prompt: 'inspect', agent: 'scout' })

    expect(spawnCalls[0].promptFile?.content).toContain('- seam store')
  })

  it('keeps a user-scoped store even when the project is not approved', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ systemPrompt: 'Be terse.', memory: 'user' })], projectAgentsDir: null })
    writeStore(agentMemoryDir('user', 'scout', '/repo', home), '- crosses projects\n')
    const ctx = { ...trustedCtx, isProjectTrusted: () => false }
    script('inspect', { stdout: [say('ok')] })

    await runFg({ agent: 'scout', task: 'inspect' }, undefined, ctx)

    expect(spawnCalls[0].promptFile?.content).toContain('- crosses projects')
  })
})

describe('foreground abort process group', () => {
  it('ends the whole child tree on abort', async () => {
    const controller = new AbortController()
    script('inspect', { stdout: [say('too late')], delay: 30 })
    const groupKills: Array<[unknown, unknown]> = []
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string) => {
      groupKills.push([pid, sig])
      return true
    }) as never)
    try {
      const pending = runFg({ agent: 'scout', task: 'inspect' }, controller.signal)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect((spawnCalls[0].options as { detached?: boolean }).detached).toBe(process.platform !== 'win32')
      ;(spawnedChildren[0] as { pid?: number }).pid = 424242
      controller.abort()
      await expect(pending).rejects.toThrow('Subagent was aborted')
      // Windows has no process groups: the tree ends through taskkill /T instead.
      if (process.platform === 'win32') expect(spawnCalls.map((c) => c.args)).toContainEqual(['/pid', '424242', '/T', '/F'])
      else expect(groupKills).toContainEqual([-424242, 'SIGTERM'])
    } finally {
      killSpy.mockRestore()
    }
  })
})

describe('isolation: worktree execution', () => {
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process')
  const makeRepo = (): string => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'iso-repo-'))
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir })
    git('init', '--initial-branch=main')
    git('config', 'user.email', 't@t')
    git('config', 'user.name', 't')
    fs.writeFileSync(join(dir, 'a.txt'), 'base\n')
    git('add', 'a.txt')
    git('commit', '-m', 'base')
    return dir
  }
  const isoAgent = () => ({ ...agentConfig({ name: 'iso' }), isolation: 'worktree' as const })

  it('fails the run with the reason when the worktree cannot be created', async () => {
    // The declared boundary must fail loud, never run against the real checkout.
    discoverAgentsMock.mockReturnValue({ agents: [isoAgent()], projectAgentsDir: null })
    const ctx = { ...trustedCtx, cwd: fs.mkdtempSync(join(tmpdir(), 'iso-plain-')) }
    const result = await runFg({ agent: 'iso', task: 'work' }, undefined, ctx)
    expect(result.details.results[0].exitCode).toBe(1)
    expect(result.details.results[0].stderr).toContain('isolation: worktree could not be created')
    expect(spawnCalls).toHaveLength(0)
  })

  it('spawns the child inside a worktree and removes it after an unchanged run', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [isoAgent()], projectAgentsDir: null })
    const repo = makeRepo()
    script('look around', { stdout: [say('all read-only')] })
    const result = await runFg({ agent: 'iso', task: 'look around' }, undefined, { ...trustedCtx, cwd: repo })
    expect(spawnCalls).toHaveLength(1)
    const childCwd = spawnCalls[0].options.cwd as string
    expect(childCwd).not.toBe(repo)
    // Claude: "The worktree is automatically cleaned up if the subagent makes no changes."
    expect(fs.existsSync(childCwd)).toBe(false)
    expect(JSON.stringify(result.content)).not.toContain('worktree kept')
  })

  it('keeps a dirty worktree and reports where the changes live', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [isoAgent()], projectAgentsDir: null })
    const repo = makeRepo()
    script('make changes', { stdout: [say('done editing')], delay: 150 })
    const pending = runFg({ agent: 'iso', task: 'make changes' }, undefined, { ...trustedCtx, cwd: repo })
    // A real `git worktree add` precedes the spawn; a slow runner needs more than the 1s default.
    await vi.waitFor(() => expect(spawnCalls.length).toBe(1), { timeout: 10_000 })
    fs.writeFileSync(join(spawnCalls[0].options.cwd as string, 'dirty.txt'), 'work\n')
    const result = await pending
    expect(fs.existsSync(spawnCalls[0].options.cwd as string)).toBe(true)
    expect(JSON.stringify(result.content)).toContain('worktree kept at')
  })
})

describe('MCP server-level tool patterns', () => {
  it('expands a disallowedTools server pattern into the concrete tool names, closing the fail-open deny', async () => {
    // Claude: "mcp__<server> ... removes every tool from the named server" in
    // disallowedTools; pi filters by exact name, so the unexpanded pattern removed
    // nothing.
    busHandlers.get('pi-code:mcp-tools')?.([
      { pi: 'github_search', claude: 'mcp__github__search' },
      { pi: 'github_create', claude: 'mcp__github__create' },
    ])
    discoverAgentsMock.mockReturnValue({ agents: [{ ...agentConfig({ name: 'guarded' }), disallowedTools: ['mcp__github'] }], projectAgentsDir: null })
    script('probe tools', { stdout: [say('done')] })
    await runFg({ agent: 'guarded', task: 'probe tools' })
    const args = spawnCalls[0].args
    const exclude = args[args.indexOf('--exclude-tools') + 1]
    expect(exclude).toBe('github_search,github_create')
  })
})

describe('subagent run semantics conformance', () => {
  it('replaces the child system prompt instead of appending, as Claude does for agents', async () => {
    // Claude: the agent body is the subagent's system prompt, not an addition to
    // the host prompt.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ systemPrompt: 'You are the scout.' })], projectAgentsDir: null })
    script('inspect', { stdout: [say('done')] })
    await runFg({ agent: 'scout', task: 'inspect' })

    expect(spawnCalls[0].args).toContain('--system-prompt')
    expect(spawnCalls[0].args).not.toContain('--append-system-prompt')
  })

  it('launches an agent whose tools list names only pi-code tools', async () => {
    // The child runs pi with pi-code loaded, so todo, question, memory, slash_command and
    // plan_mode_complete exist there. Leaving them out of the known set turned an agent
    // scoped to them into a launch failure claiming it had no tools at all.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ tools: ['todo', 'question'] })], projectAgentsDir: null })
    script('inspect', { stdout: [say('done')] })

    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(text(result)).not.toContain('zero tools')
    const args = spawnCalls[0].args
    expect(args[args.indexOf('--tools') + 1]).toBe('todo,question')
  })

  it('honors CLAUDE_CODE_SUBAGENT_MODEL when nothing else assigns a model', async () => {
    // Claude's model order: invocation model, frontmatter model, then this
    // environment variable, then the main conversation's model.
    process.env.CLAUDE_CODE_SUBAGENT_MODEL = 'claude-haiku-4-5'
    try {
      script('inspect', { stdout: [say('done')] })
      await runFg({ agent: 'scout', task: 'inspect' })
      const args = spawnCalls[0].args
      expect(args[args.indexOf('--model') + 1]).toBe('claude-haiku-4-5')
    } finally {
      delete process.env.CLAUDE_CODE_SUBAGENT_MODEL
    }
  })

  it('leaves the built-in Explore and Plan agents on their own model when CLAUDE_CODE_SUBAGENT_MODEL is set', async () => {
    // Claude: "Setting CLAUDE_CODE_SUBAGENT_MODEL by itself doesn't change the model the
    // built-in Explore and Plan subagents run on."
    process.env.CLAUDE_CODE_SUBAGENT_MODEL = 'claude-haiku-4-5'
    try {
      discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ name: 'Explore', source: 'builtin' }), agentConfig({ name: 'scout', source: 'user' })], projectAgentsDir: null })
      script('look', { stdout: [say('done')] })

      await runFg({ agent: 'Explore', task: 'look' })
      expect(spawnCalls[0].args).not.toContain('--model')

      await runFg({ agent: 'scout', task: 'look' })
      const args = spawnCalls[1].args
      expect(args[args.indexOf('--model') + 1]).toBe('claude-haiku-4-5')
    } finally {
      delete process.env.CLAUDE_CODE_SUBAGENT_MODEL
    }
  })

  it('lets the agent frontmatter model outrank CLAUDE_CODE_SUBAGENT_MODEL', async () => {
    process.env.CLAUDE_CODE_SUBAGENT_MODEL = 'claude-haiku-4-5'
    try {
      discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ model: 'claude-opus-5' })], projectAgentsDir: null })
      script('inspect', { stdout: [say('done')] })
      await runFg({ agent: 'scout', task: 'inspect' })
      const args = spawnCalls[0].args
      expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-5')
    } finally {
      delete process.env.CLAUDE_CODE_SUBAGENT_MODEL
    }
  })

  it('marks a maxTurns-capped foreground run as partial in the returned output', async () => {
    // Claude: when the subagent reaches the limit, the output is returned marked
    // as partial.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ maxTurns: 1 })], projectAgentsDir: null })
    script('inspect', { stdout: [say('first turn'), say('second turn')] })
    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(spawnedChildren[0].kill).toHaveBeenCalledWith('SIGTERM')
    expect(text(result)).toContain('partial')
  })

  it('reports a maxTurns-capped foreground run as a result, not a failed agent', async () => {
    // The cap SIGTERMs the child, and pi's print mode answers SIGTERM with exit 143, not a
    // null code. Read as the agent's own exit status, every capped run came back as
    // "Agent toolUse: ..." with the failure icon, and a chain stopped at that step.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ maxTurns: 1 })], projectAgentsDir: null })
    script('inspect', { stdout: [say('first turn'), say('second turn')], exitCode: 143 })
    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(text(result)).toContain('partial')
    expect(text(result)).not.toMatch(/^Agent /)
    expect((result as { isError?: boolean }).isError).not.toBe(true)
  })

  it("keeps the subagent's last text when the capped turn was a tool call alone", async () => {
    // A capped run usually stops mid-work, on a turn that only calls a tool. The note
    // used to land on that text-less message, so the output became the note alone.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ maxTurns: 2 })], projectAgentsDir: null })
    const toolTurn = messageEnd({ role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.ts' } }] })
    script('inspect', { stdout: [say('FINDINGS SO FAR: a.ts leaks a handle'), toolTurn], exitCode: 143 })
    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(text(result)).toContain('FINDINGS SO FAR: a.ts leaks a handle')
    expect(text(result)).toContain('[Output is partial: the subagent stopped at its maxTurns limit.]')
  })

  it('still shows the partial note when no capped turn produced any text', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ maxTurns: 1 })], projectAgentsDir: null })
    const toolTurn = messageEnd({ role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.ts' } }] })
    script('inspect', { stdout: [toolTurn], exitCode: 143 })
    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(text(result)).toContain('[Output is partial: the subagent stopped at its maxTurns limit.]')
  })

  it('does not mark an uncapped clean run as partial', async () => {
    script('inspect', { stdout: [say('all done')] })
    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(text(result)).not.toContain('partial')
  })

  it('refuses to launch an agent whose tools list resolves to no tool, naming the entries', async () => {
    // Claude: "If no entry in the list resolves to a tool, the subagent usually
    // fails to launch with an error naming the entries."
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ tools: ['BogusTool', 'AlsoFake'] })], projectAgentsDir: null })
    const result = await runFg({ agent: 'scout', task: 'inspect' })

    expect(results(result)[0]).toMatchObject({ exitCode: 1 })
    expect(results(result)[0].stderr).toContain('BogusTool')
    expect(spawnCalls).toHaveLength(0)
  })

  it('launches when at least one tools entry resolves', async () => {
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ tools: ['read', 'BogusTool'] })], projectAgentsDir: null })
    script('inspect', { stdout: [say('ok')] })
    await runFg({ agent: 'scout', task: 'inspect' })

    expect(spawnCalls).toHaveLength(1)
  })
})

describe('subagent context and hooks conformance', () => {
  it('spawns Explore and Plan with --no-context-files, per Claude context skipping', async () => {
    // Claude: "Explore and Plan are the only subagents that omit CLAUDE.md"; no
    // field or setting changes which agents skip them.
    discoverAgentsMock.mockReturnValue({ agents: [agentConfig({ name: 'Explore', source: 'builtin' })], projectAgentsDir: null })
    script('inspect', { stdout: [say('found')] })
    await runFg({ agent: 'Explore', task: 'inspect' })

    expect(spawnCalls[0].args).toContain('--no-context-files')
  })

  it('does not skip context files for other agents', async () => {
    script('inspect', { stdout: [say('found')] })
    await runFg({ agent: 'scout', task: 'inspect' })

    expect(spawnCalls[0].args).not.toContain('--no-context-files')
  })

  it('injects SubagentStart hook context before the child first prompt', async () => {
    // Claude: SubagentStart additionalContext is "added to the subagent's context
    // at the start of its conversation, before its first prompt".
    const { setSubagentStartHookRunner } = await import('../extensions/internal/subagent-hooks.ts')
    setSubagentStartHookRunner(async () => ['Follow security guidelines'])
    try {
      script('inspect', { stdout: [say('ok')] })
      await runFg({ agent: 'scout', task: 'inspect' })
      const taskArg = spawnCalls[0].args.at(-1)
      expect(taskArg).toContain('Follow security guidelines')
      expect(taskArg).toContain('Task: inspect')
      expect(taskArg?.indexOf('Follow security guidelines')).toBeLessThan(taskArg?.indexOf('Task: inspect') ?? -1)
    } finally {
      setSubagentStartHookRunner(undefined)
    }
  })

  it('passes agent frontmatter hooks to the child with Stop converted to SubagentStop', async () => {
    // Claude: subagent-frontmatter hooks run only while that subagent runs, and a
    // Stop hook there converts to SubagentStop.
    discoverAgentsMock.mockReturnValue({
      agents: [{ ...agentConfig(), hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ command: './c.sh' }] }], Stop: [{ hooks: [{ command: './done.sh' }] }] } }],
      projectAgentsDir: null,
    })
    script('inspect', { stdout: [say('ok')] })
    await runFg({ agent: 'scout', task: 'inspect' })

    const env = (spawnCalls[0].options as { env?: Record<string, string> }).env ?? {}
    const passed = JSON.parse(env.PI_CODE_AGENT_HOOKS ?? '{}')
    expect(passed.agent).toBe('scout')
    expect(passed.hooks.PreToolUse).toBeDefined()
    expect(passed.hooks.SubagentStop).toEqual([{ hooks: [{ command: './done.sh' }] }])
    expect(passed.hooks.Stop).toBeUndefined()
  })

  it('passes no hooks env for an agent without frontmatter hooks', async () => {
    script('inspect', { stdout: [say('ok')] })
    await runFg({ agent: 'scout', task: 'inspect' })

    const env = (spawnCalls[0].options as { env?: Record<string, string> }).env ?? {}
    expect(env.PI_CODE_AGENT_HOOKS).toBeUndefined()
  })
})

describe('getPiInvocation packaging fallbacks', () => {
  // The fallbacks fire only in packaged distributions, invisible to CI unless
  // the inputs are faked; a regression breaks subagent spawning only for users
  // of the compiled binary.
  const withProcess = (script: string | undefined, execPath: string, fn: () => void): void => {
    const savedArgv = process.argv[1]
    const savedExec = process.execPath
    if (script === undefined) process.argv.splice(1, 1)
    else process.argv[1] = script
    process.execPath = execPath
    try {
      fn()
    } finally {
      if (script === undefined) process.argv.splice(1, 0, savedArgv)
      else process.argv[1] = savedArgv
      process.execPath = savedExec
    }
  }

  it('reruns the current script through the current runtime when it exists on disk', () => {
    withProcess(__filename, '/usr/bin/node-x', () => {
      expect(getPiInvocation(['--mode', 'json'])).toEqual({ command: '/usr/bin/node-x', args: [__filename, '--mode', 'json'] })
    })
  })

  it('invokes the compiled binary directly when the script is a bun virtual path', () => {
    withProcess('/$bunfs/root/cli.js', '/opt/pi-binary', () => {
      expect(getPiInvocation(['--mode', 'json'])).toEqual({ command: '/opt/pi-binary', args: ['--mode', 'json'] })
    })
  })

  it('falls back to pi on PATH when only a generic runtime is left', () => {
    withProcess('/nonexistent/script-gone.js', '/usr/local/bin/node', () => {
      expect(getPiInvocation(['-p', 'task'])).toEqual({ command: 'pi', args: ['-p', 'task'] })
    })
  })
})

describe('subagent children under the command-line flags', () => {
  // Claude runs subagents in-process, so they see the parent's --settings and
  // --setting-sources; pi-code's children are fresh pi processes and must be told.
  const forward = ['--settings', '/copy/settings.json', '--setting-sources', 'user']
  const flags = (): void => setCliSettingsReader(() => ({ settingsFile: '/copy/settings.json', sources: new Set(['user']), forwardArgs: forward, errors: [] }))
  const forwarded = (args: string[]): string[] => args.slice(args.indexOf('--settings'), args.indexOf('--settings') + forward.length)

  afterEach(() => setCliSettingsReader(undefined))

  it('hands a foreground child the --settings snapshot and the source list', async () => {
    flags()
    await eventHandlers.get('session_start')?.({}, { ...sessionStub, cwd: '/repo', modelRegistry: { getAvailable: () => [{ id: 'm1' }] } })
    script('inspect', { stdout: [say('ok')], exitCode: 0 })
    await runAgent({ prompt: 'inspect', model: 'fast-1' })
    expect(forwarded(piArgs(spawnCalls[0]))).toEqual(forward)
  })
})
