/**
 * Shared setup for the end-to-end tests in this directory (see index.md): a throwaway
 * workspace whose pi config loads pi-code from this checkout plus the scripted faux model,
 * an environment with no real provider credentials, and a check for leftover processes.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'

export const REPO = fileURLToPath(new URL('../..', import.meta.url))
export const PI_CLI = path.join(REPO, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js')
const MODEL = fileURLToPath(new URL('./fixtures/faux-model.ts', import.meta.url))
/** Credentials that would make a real model provider available to pi. */
const PROVIDER_ENV = /^(AWS_|ANTHROPIC_|OPENAI_|AZURE_|GEMINI_|GOOGLE_|VERTEX|MISTRAL_|GROQ_|XAI_|OPENROUTER_|DEEPSEEK_|CEREBRAS_|HF_|COPILOT_|GITHUB_TOKEN$|GH_TOKEN$|CLAUDE_CODE_USE_)/

/** Real pi runs on POSIX here; the tmux tests also need tmux. */
export const E2E_SUPPORTED = process.platform !== 'win32' && fs.existsSync(PI_CLI)

export interface Workspace {
  root: string
  project: string
  agentDir: string
}

/** The workspace's pi settings: pi-code from this checkout, plus the scripted model. */
export const SETTINGS = (_ws: Workspace) => ({
  extensions: [path.join(REPO, 'extensions', 'claude-rules.ts'), path.join(REPO, 'extensions'), MODEL],
  defaultProvider: 'faux',
  defaultModel: 'faux-1',
})

export function workspace(): Workspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-code-e2e-'))
  const project = path.join(root, 'project')
  const agentDir = path.join(root, 'agent')
  fs.mkdirSync(project)
  fs.mkdirSync(agentDir)
  fs.mkdirSync(path.join(root, 'home'))
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify(SETTINGS({ root, project, agentDir })))
  // A stored key keeps the extension-registered faux provider available. Without one, pi
  // marks it configured only provisionally, and when several pi processes start at once an
  // availability pass begun before the extension loaded can land later and drop it
  // ("No API key found for the selected model"), in about 1 of 15 concurrent starts.
  fs.writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({ faux: { type: 'api_key', key: 'faux' } }))
  return { root, project, agentDir }
}

/** The environment pi runs with: the workspace's HOME and agent dir, offline, and no
 * real provider reachable (on a first start in a fresh agent dir pi has been seen to pick
 * a provider with credentials in the environment over defaultProvider). */
export function piEnv(ws: Workspace, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !PROVIDER_ENV.test(name) && name !== 'PI_CODE_SUBAGENT') env[name] = value
  return { ...env, HOME: path.join(ws.root, 'home'), PI_CODING_AGENT_DIR: ws.agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', ...extra }
}

const RUN_TIMEOUT_MS = 60_000

export interface Run {
  code: number | null
  /** The last assistant text. */
  report: string
  stderr: string
}

/** `pi --mode json -p <prompt>` in `cwd`, returning the model's last answer. */
export function runPi(ws: Workspace, cwd: string, prompt: string, options: { env?: Record<string, string>; args?: string[] } = {}): Promise<Run> {
  const child = spawn(process.execPath, [PI_CLI, '--mode', 'json', '--model', 'faux/faux-1', ...(options.args ?? []), '-p', prompt], { cwd, env: piEnv(ws, options.env), stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS)
  return new Promise((resolve) => {
    child.on('close', (code) => {
      clearTimeout(timer)
      let report = ''
      for (const line of stdout.split('\n')) {
        try {
          const event = JSON.parse(line)
          if (event.type !== 'message_end' || event.message?.role !== 'assistant') continue
          const parts: Array<{ type?: string; text?: string }> = Array.isArray(event.message.content) ? event.message.content : []
          report = parts.map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('') || report
        } catch {
          // not an event line
        }
      }
      resolve({ code, report, stderr })
    })
  })
}

/** Processes left behind: their command line mentions this workspace, or they run inside it. */
export function leftovers(ws: Workspace): string[] {
  const lines = execFileSync('ps', ['-A', '-o', 'pid=,args='], { encoding: 'utf8' }).split('\n')
  return lines.filter((line) => {
    if (line.includes(ws.root)) return true
    const pid = line.trim().split(' ')[0]
    try {
      return fs.readlinkSync(`/proc/${pid}/cwd`).startsWith(ws.root)
    } catch {
      return false // no /proc (macOS), or the process has exited
    }
  })
}

export async function settle(check: () => boolean, ms = 10_000): Promise<boolean> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > ms) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return true
}

export function hasTmux(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

let socketCount = 0

/** Interactive pi in a tmux server of its own, started with the workspace env (plus
 * `extra`) so pi inherits it, with `args` added to its command line. Each call gets its own server, so a test never touches the
 * developer's tmux sessions; kill it with `tmux('kill-server')`. */
export function startTui(ws: Workspace, extra: Record<string, string> = {}, args: string[] = []) {
  const socket = `pi-code-e2e-${process.pid}-${socketCount++}`
  const tmux = (...args: string[]): string => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env: piEnv(ws, extra) })
  const screen = (): string => tmux('capture-pane', '-p')
  const shows =
    (...texts: string[]): (() => boolean) =>
    () => {
      const now = screen()
      return texts.every((text) => now.includes(text))
    }
  tmux('new-session', '-d', '-x', '140', '-y', '45', '-c', ws.project, process.execPath, PI_CLI, '--model', 'faux/faux-1', ...args)
  return { tmux, screen, shows }
}

/** Screen text with the subagents' running times, which vary, replaced by `<time>`. */
export const untimed = (text: string): string => text.replace(/ (running|idle, ran|needs input, ran|stopped, ran) \d+\w*/g, ' $1 <time>')

/** The subagents widget's lines on screen from its header, without the TUI's own indent. */
export function widgetOnScreen(screen: string): string[] {
  const lines = screen.split('\n')
  // The header starts its line; transcript text such as "Stopped 7 subagents: ..." or
  // "Other subagents: none." does not.
  const header = lines.findIndex((line) => /^ *subagents: /.test(line))
  if (header === -1) return []
  const pad = lines[header].indexOf('subagents: ')
  const end = lines.findIndex((line, index) => index > header && !line.startsWith(`${' '.repeat(pad)}  `))
  return lines.slice(header, end).map((line) => line.slice(pad).trimEnd())
}

export interface Message {
  role: string
  content?: unknown
}

export const textOf = (message: Message): string => {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((part) => part?.type === 'text')
    .map((part) => part.text as string)
    .join('\n')
}

/** An orchestrating pi in rpc mode. */
export class Pi {
  readonly proc: ChildProcess
  readonly said: string[] = []
  /** What commands such as /tasks told the user. */
  readonly notified: string[] = []
  readonly exited: Promise<number | null>
  private output = ''
  private readonly replies = new Map<string, (data: unknown) => void>()
  private nextId = 0

  constructor(ws: Workspace, ...args: string[]) {
    this.proc = spawn(process.execPath, [PI_CLI, '--mode', 'rpc', ...(args.includes('--model') ? [] : ['--model', 'faux/faux-1']), ...args], { cwd: ws.project, env: piEnv(ws), stdio: ['pipe', 'pipe', 'pipe'] })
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
export function subagentFiles(ws: Workspace): Map<string, string> {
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
