/**
 * End to end: subagents across a restart of the main process (docs/wiki/subagents/resume-design.md).
 * Real pi is the orchestrator, in `--mode rpc` (driven over stdin) and in the TUI, and every
 * subagent child. The TRIO script leaves three subagents behind in three states: a idle,
 * b in the middle of a 47-second command, c waiting for an answer.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, hasTmux, leftovers, PI_CLI, piEnv, SETTINGS, settle, startTui, untimed, type Workspace, widgetOnScreen, workspace } from './helpers.ts'

interface Message {
  role: string
  content?: unknown
}

const textOf = (message: Message): string => {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((part) => part?.type === 'text')
    .map((part) => part.text as string)
    .join('\n')
}

/** An orchestrating pi in rpc mode. */
class Pi {
  readonly proc: ChildProcess
  readonly said: string[] = []
  /** What commands such as /tasks told the user. */
  readonly notified: string[] = []
  readonly exited: Promise<number | null>
  private output = ''
  private readonly replies = new Map<string, (data: unknown) => void>()
  private nextId = 0

  constructor(ws: Workspace, ...args: string[]) {
    this.proc = spawn(process.execPath, [PI_CLI, '--mode', 'rpc', '--model', 'faux/faux-1', ...args], { cwd: ws.project, env: piEnv(ws), stdio: ['pipe', 'pipe', 'pipe'] })
    let buffer = ''
    this.proc.stdout?.on('data', (chunk) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) this.onLine(line)
    })
    this.proc.stderr?.on('data', (chunk) => {
      this.output += chunk
    })
    this.exited = new Promise((resolve) => this.proc.on('close', resolve))
  }

  private onLine(line: string): void {
    this.output = (this.output + line.slice(0, 300)).slice(-3000)
    let event: { type?: string; id?: string; data?: unknown; method?: string; message?: unknown }
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    if (event.type === 'response' && event.id) this.replies.get(event.id)?.(event.data)
    if (event.type === 'extension_ui_request' && event.method === 'notify') this.notified.push(String(event.message))
    const message = event.message as Message | undefined
    if (event.type === 'message_end' && message?.role === 'assistant') this.said.push(textOf(message))
  }

  call<T>(command: Record<string, unknown>): Promise<T> {
    const id = `c${this.nextId++}`
    return new Promise((resolve) => {
      this.replies.set(id, (data) => resolve(data as T))
      this.proc.stdin?.write(`${JSON.stringify({ ...command, id })}\n`)
    })
  }

  /** Prompt, then wait for an answer the pattern matches. */
  async ask(message: string, answer: RegExp): Promise<string> {
    const from = this.said.length
    await this.call({ type: 'prompt', message, streamingBehavior: 'followUp' })
    return this.hears(answer, from)
  }

  async hears(answer: RegExp, from = 0): Promise<string> {
    const found = (): string | undefined => this.said.slice(from).find((text) => answer.test(text))
    expect(await settle(() => found() !== undefined, 30_000), `waiting for ${answer}; said: ${JSON.stringify(this.said)}; output: ${this.output}`).toBe(true)
    return found() as string
  }

  async quit(): Promise<void> {
    this.proc.stdin?.end()
    const timer = setTimeout(() => this.proc.kill('SIGKILL'), 15_000)
    await this.exited
    clearTimeout(timer)
  }
}

/** The subagents' session files, by run id. */
function subagentFiles(ws: Workspace): Map<string, string> {
  const files = new Map<string, string>()
  for (const name of fs.readdirSync(path.join(ws.agentDir, 'sessions'), { recursive: true, encoding: 'utf8' })) {
    const id = /pi-code-(sa-[0-9a-f]{8})-[0-9a-f]{8}\.jsonl$/.exec(name)?.[1]
    if (id) {
      expect(files.has(id), `two session files for ${id}`).toBe(false)
      files.set(id, path.join(ws.agentDir, 'sessions', name))
    }
  }
  return files
}

/** Name, state and last outcome of each row of the status list, and the names' ids. */
function parseList(text: string): { rows: Record<string, string>; ids: Record<string, string> } {
  const rows: Record<string, string> = {}
  const ids: Record<string, string> = {}
  for (const [, id, name, state, last] of text.matchAll(/(sa-[0-9a-f]{8})\s+(\w+)\s+general-purpose\s+(\S+)\s+(\S+)/g)) {
    rows[name] = `${state} ${last}`
    ids[name] = id
  }
  return { rows, ids }
}

const LISTED = /RESULT ID/
const BEFORE = { a: 'idle completed', b: 'running -', c: 'idle needs-input' }
const AFTER = { a: 'idle completed', b: 'interrupted -', c: 'idle needs-input' }

/** TRIO started and at rest: a idle and its result delivered, b in its command, c asking.
 * Returns the ids by name. */
async function startTrio(pi: Pi): Promise<Record<string, string>> {
  await pi.ask('TRIO', /RESULT Started/)
  let list = { rows: {}, ids: {} } as ReturnType<typeof parseList>
  for (let i = 0; i < 40 && JSON.stringify(list.rows) !== JSON.stringify(BEFORE); i++) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    list = parseList(await pi.ask('LIST', LISTED))
  }
  expect(list.rows).toEqual(BEFORE)
  await pi.hears(/GOT <<.*final: done one/)
  return list.ids
}

const cleared = async (ws: Workspace): Promise<void> => expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)

describe.skipIf(!E2E_SUPPORTED)('subagents after pi restarts, end to end with real pi', () => {
  it('lists the three subagents it had and resumes each from its history', { timeout: 120_000 }, async () => {
    const ws = workspace()
    const first = new Pi(ws)
    const ids = await startTrio(first)
    await first.quit()
    const before = subagentFiles(ws)

    const pi = new Pi(ws, '-c')
    try {
      const list = parseList(await pi.ask('LIST', LISTED))
      expect(list).toEqual({ rows: AFTER, ids })
      expect(await pi.ask('SEE', /SEES/)).toBe('SEES restored=yes interrupted=b idle=a asking=c')

      // By name and by the id the conversation already mentions; b is told it was cut off.
      expect(await pi.ask('TELL a RECALL', /GOT/)).toContain('final: recalled [Task: QUICK one] interrupted=no')
      expect(await pi.ask(`TELL ${ids.b} RECALL`, /GOT/)).toContain('final: recalled [Task: LONG job] interrupted=yes')
      expect(await pi.ask('TELL c ANSWER: blue', /GOT/)).toContain('final: painted blue')
      expect(await pi.ask('SEE', /SEES/)).toBe('SEES restored=no interrupted=none idle=none asking=none')
      expect(subagentFiles(ws)).toEqual(before)
    } finally {
      await pi.quit()
    }

    // A second restart shows what the first resume left.
    const again = new Pi(ws, '-c')
    try {
      expect(parseList(await again.ask('LIST', LISTED)).rows).toEqual({ a: 'idle completed', b: 'idle completed', c: 'idle completed' })
    } finally {
      await again.quit()
    }
    await cleared(ws)
  })

  it('restores the same after the main process was killed', { timeout: 120_000 }, async () => {
    const ws = workspace()
    const first = new Pi(ws)
    const ids = await startTrio(first)
    first.proc.kill('SIGKILL')
    await first.exited

    const pi = new Pi(ws, '-c')
    try {
      expect(parseList(await pi.ask('LIST', LISTED))).toEqual({ rows: AFTER, ids })
      // The killed parent could not remove its locks; they must not keep b from resuming.
      expect(await pi.ask('TELL b RECALL', /GOT/)).toContain('final: recalled [Task: LONG job] interrupted=yes')
    } finally {
      await pi.quit()
    }
    await cleared(ws)
  })

  it('brings them back when the session is left and returned to at once, and gives a clone none', { timeout: 120_000 }, async () => {
    const ws = workspace()
    const pi = new Pi(ws)
    try {
      const ids = await startTrio(pi)
      const { sessionFile } = await pi.call<{ sessionFile: string }>({ type: 'get_state' })
      await pi.call({ type: 'new_session' })
      await pi.call({ type: 'switch_session', sessionPath: sessionFile })
      expect(parseList(await pi.ask('LIST', LISTED))).toEqual({ rows: AFTER, ids })
      expect(await pi.ask('TELL b RECALL', /GOT/)).toContain('final: recalled [Task: LONG job] interrupted=yes')

      await pi.call({ type: 'clone' })
      expect(await pi.ask('LIST', /RESULT/)).toBe('RESULT No subagents in this session.')
    } finally {
      await pi.quit()
    }
    await cleared(ws)
  })

  it('does not let a second pi on the same session take over a live subagent', { timeout: 120_000 }, async () => {
    const ws = workspace()
    const first = new Pi(ws)
    const ids = await startTrio(first)
    const { sessionFile } = await first.call<{ sessionFile: string }>({ type: 'get_state' })
    const second = new Pi(ws, '--session', sessionFile)
    try {
      expect(parseList(await second.ask('LIST', LISTED)).ids).toEqual(ids)
      expect(await second.ask('TELL a RECALL', /RESULT/)).toContain('it is in use by another pi process')
      await first.quit()
      expect(await second.ask('TELL a RECALL', /GOT/)).toContain('final: recalled [Task: QUICK one] interrupted=no')
    } finally {
      await first.quit()
      await second.quit()
    }
    await cleared(ws)
  })

  it('leaves the session usable without pi-code, and lists the subagents again once it is back', { timeout: 120_000 }, async () => {
    const ws = workspace()
    const settings = path.join(ws.agentDir, 'settings.json')
    const first = new Pi(ws)
    const ids = await startTrio(first)
    const { sessionFile } = await first.call<{ sessionFile: string }>({ type: 'get_state' })
    await first.quit()
    // Counted in the file: a last notice may still have been answered while pi was quitting.
    const messageCount = fs
      .readFileSync(sessionFile, 'utf8')
      .split('\n')
      .filter((line) => /^\{"type":"(message|custom_message)"/.test(line)).length
    const records = (): number =>
      fs
        .readFileSync(sessionFile, 'utf8')
        .split('\n')
        .filter((line) => line.includes('"customType":"subagent-run"')).length
    const written = records()
    expect(written).toBeGreaterThan(3)

    // Uninstalled: only the scripted model is left of the extensions.
    fs.writeFileSync(settings, JSON.stringify({ ...SETTINGS(ws), extensions: SETTINGS(ws).extensions.slice(-1) }))
    const bare = new Pi(ws, '-c')
    try {
      expect(await bare.call({ type: 'get_state' })).toMatchObject({ sessionFile, messageCount })
      const { commands } = await bare.call<{ commands: Array<{ name: string }> }>({ type: 'get_commands' })
      expect(commands.map((command) => command.name)).not.toContain('tasks')
      const { messages } = await bare.call<{ messages: Message[] }>({ type: 'get_messages' })
      expect(messages).toHaveLength(messageCount)
      expect(messages.map(textOf).join('\n')).toContain('final: done one')
      // The records are not part of the conversation the model gets.
      expect(JSON.stringify(messages)).not.toContain('subagent-run')
      expect(await bare.ask('SEE', /SEES/)).toBe('SEES restored=no interrupted=none idle=none asking=none')
    } finally {
      await bare.quit()
    }
    expect(records()).toBe(written)

    fs.writeFileSync(settings, JSON.stringify(SETTINGS(ws)))
    // pi recorded that the prompt above ran without pi-code's tools, and leaves tools a session
    // dropped inactive. The user still sees the subagents.
    const user = new Pi(ws, '-c')
    try {
      await user.call({ type: 'prompt', message: '/tasks' })
      expect(await settle(() => user.notified.some((text) => text.startsWith('ID ')))).toBe(true)
      expect(parseList(user.notified.find((text) => text.startsWith('ID ')) as string)).toEqual({ rows: AFTER, ids })
    } finally {
      await user.quit()
    }

    // With the tools turned on again, the model has them back too.
    const back = new Pi(ws, '-c', '--tools', '+subagent,+subagent_message')
    try {
      expect(parseList(await back.ask('LIST', LISTED))).toEqual({ rows: AFTER, ids })
      expect(await back.ask('TELL b RECALL', /GOT/)).toContain('final: recalled [Task: LONG job] interrupted=yes')
    } finally {
      await back.quit()
    }
    await cleared(ws)
  })

  it('does not keep a headless run waiting for an interrupted subagent, or lose them to a rewound branch', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const first = new Pi(ws)
    const ids = await startTrio(first)
    const { sessionFile } = await first.call<{ sessionFile: string }>({ type: 'get_state' })
    await first.quit()
    const started = Date.now()
    const out = execFileSync(process.execPath, [PI_CLI, '--model', 'faux/faux-1', '-c', '-p', 'SEE'], { cwd: ws.project, env: piEnv(ws), encoding: 'utf8', timeout: 40_000, stdio: ['ignore', 'pipe', 'pipe'] })
    expect(out).toContain('SEES restored=yes interrupted=b idle=a asking=c')
    expect(Date.now() - started).toBeLessThan(40_000)

    // What /tree leaves in the file: a new leaf below the first message, off the branch the
    // records were written on.
    const session = SessionManager.open(sessionFile)
    const start = session.getEntries().find((entry) => entry.type === 'message' && entry.message.role === 'user')
    session.branch(start?.id as string)
    session.appendCustomEntry('e2e-rewound')
    expect(session.getBranch().some((entry) => entry.type === 'custom' && entry.customType === 'subagent-run')).toBe(false)
    const rewound = new Pi(ws, '-c')
    try {
      expect(parseList(await rewound.ask('LIST', LISTED))).toEqual({ rows: AFTER, ids })
    } finally {
      await rewound.quit()
    }
    await cleared(ws)
  })
})

describe.skipIf(!E2E_SUPPORTED || !hasTmux())('subagents widget after pi restarts, in the real TUI', () => {
  it('shows the three subagents again without starting any, and /tasks send resumes one', { timeout: 120_000 }, async () => {
    const ws = workspace()
    const first = startTui(ws)
    try {
      expect(await settle(first.shows('faux-1'), 30_000), first.screen()).toBe(true)
      first.tmux('send-keys', 'TRIO', 'Enter')
      expect(await settle(first.shows('subagents: 1 running · 2 idle · 1 needs input', '● b (general-purpose) running ', 's — LONG job'), 30_000), first.screen()).toBe(true)
      first.tmux('send-keys', '/quit', 'Enter')
      expect(await settle(() => leftovers(ws).length === 0, 20_000), leftovers(ws).join('\n')).toBe(true)
    } finally {
      // The server is gone once its only pane has exited.
      try {
        first.tmux('kill-server')
      } catch {}
    }

    const { tmux, screen, shows } = startTui(ws, {}, ['-c'])
    try {
      const widget = ['subagents: 2 idle · 1 interrupted · 1 needs input', '? c (general-purpose) needs input, ran <time> — ', '○ a (general-purpose) idle, ran <time> — did one [asked=yes]', '‖ b (general-purpose) interrupted — LONG job']
      expect(await settle(() => widget.every((line) => untimed(screen()).includes(line)), 30_000), screen()).toBe(true)
      // Only the tmux server and pi itself: showing them starts no child.
      expect(
        leftovers(ws).filter((line) => !line.includes('tmux')),
        leftovers(ws).join('\n'),
      ).toHaveLength(1)

      tmux('send-keys', '/tasks send b RECALL', 'Enter')
      expect(await settle(() => shows('interrupted=yes')() && untimed(screen()).includes('b (general-purpose) idle, ran <time> — recalled'), 30_000), screen()).toBe(true)
      tmux('send-keys', '/tasks stop all', 'Enter')
      expect(await settle(() => widgetOnScreen(screen()).length === 0, 20_000), screen()).toBe(true)
    } finally {
      tmux('kill-server')
    }
    await cleared(ws)
  })
})
