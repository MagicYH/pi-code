/**
 * End to end: real pi as the orchestrating process (`pi --mode json -p`) and as every
 * subagent child (`pi --mode rpc`), both loading pi-code from this checkout. Only the
 * model is fake: tests/fixtures/e2e-faux-model.ts scripts both sides, so no network.
 * Each test gets its own HOME and pi agent dir, so the developer's config never loads.
 */
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const PI_CLI = path.join(REPO, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js')
const MODEL = fileURLToPath(new URL('./fixtures/e2e-faux-model.ts', import.meta.url))
const RUN_TIMEOUT_MS = 60_000
/** Credentials that would make a real model provider available to pi. */
const PROVIDER_ENV = /^(AWS_|ANTHROPIC_|OPENAI_|AZURE_|GEMINI_|GOOGLE_|VERTEX|MISTRAL_|GROQ_|XAI_|OPENROUTER_|DEEPSEEK_|CEREBRAS_|HF_|COPILOT_|GITHUB_TOKEN$|GH_TOKEN$|CLAUDE_CODE_USE_)/

interface Workspace {
  root: string
  project: string
  agentDir: string
}

/** The workspace's pi settings: pi-code from this checkout, plus the scripted model. */
const SETTINGS = (_ws: Workspace) => ({
  extensions: [path.join(REPO, 'extensions', 'claude-rules.ts'), path.join(REPO, 'extensions'), MODEL],
  defaultProvider: 'faux',
  defaultModel: 'faux-1',
})

function workspace(): Workspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-e2e-'))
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

interface PiMessage {
  role: string
  content?: unknown
  toolName?: string
}

interface PiRun {
  code: number | null
  ms: number
  stderr: string
  stdout: string
  messages: PiMessage[]
  /** The orchestrator's last assistant text: what `pi -p` prints. */
  final: string
  /** Text of each tool result, by tool name, in order. */
  toolResults: Array<{ tool: string; text: string }>
}

const textOf = (message: PiMessage): string => {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((part) => part?.type === 'text')
    .map((part) => part.text as string)
    .join('\n')
}

function runPi(ws: Workspace, prompt: string, env: Record<string, string> = {}): Promise<PiRun> {
  const started = Date.now()
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: path.join(ws.root, 'home'), PI_CODING_AGENT_DIR: ws.agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', ...env }
  delete childEnv.PI_CODE_SUBAGENT
  // No real provider may be reachable: on a first start in a fresh agent dir pi has been
  // seen to pick a provider with credentials in the environment over defaultProvider.
  for (const name of Object.keys(childEnv)) if (PROVIDER_ENV.test(name)) delete childEnv[name]
  const child = spawn(process.execPath, [PI_CLI, '--mode', 'json', '--model', 'faux/faux-1', '-p', prompt], { cwd: ws.project, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
      const messages: PiMessage[] = []
      for (const line of stdout.split('\n')) {
        try {
          const event = JSON.parse(line)
          if (event.type === 'message_end' && event.message) messages.push(event.message)
        } catch {
          // not an event line
        }
      }
      const assistants = messages.filter((message) => message.role === 'assistant' && textOf(message))
      resolve({
        code,
        ms: Date.now() - started,
        stderr,
        stdout,
        messages,
        final: assistants.length > 0 ? textOf(assistants[assistants.length - 1]) : '',
        toolResults: messages.filter((message) => message.role === 'toolResult').map((message) => ({ tool: message.toolName ?? '', text: textOf(message) })),
      })
    })
  })
}

/** Session files: the orchestrator's at the top of its session dir, subagents' below. */
function sessionFiles(ws: Workspace): { top: string[]; subagent: string[] } {
  const top: string[] = []
  const subagent: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.jsonl')) (full.includes(`${path.sep}subagents${path.sep}`) ? subagent : top).push(full)
    }
  }
  walk(path.join(ws.agentDir, 'sessions'))
  return { top, subagent }
}

/** Processes left behind: their command line mentions this workspace, or they run inside it. */
function leftovers(ws: Workspace): string[] {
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

async function settle(check: () => boolean, ms = 10_000): Promise<boolean> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > ms) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return true
}

const diagnose = (run: PiRun): string => `exit ${run.code} after ${run.ms}ms\nfinal: ${run.final}\ntool results: ${JSON.stringify(run.toolResults, null, 1)}\nstderr: ${run.stderr.slice(-2000)}\nstdout tail: ${run.stdout.slice(-3000)}`

describe.skipIf(process.platform === 'win32' || !fs.existsSync(PI_CLI))('subagents end to end with real pi', () => {
  it('delegates, answers the subagent question, and reports its result', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const run = await runPi(ws, 'ASK')

    expect(run.code, diagnose(run)).toBe(0)
    // The child had no subagent or question tool, and its prompt carried the NEEDS_INPUT note.
    expect(run.final, diagnose(run)).toBe('REPORT <<final: painted blue [subagent=no question=no note=yes]>>')
    expect(run.toolResults.map((result) => result.tool)).toEqual(['subagent', 'subagent_message'])
    expect(run.toolResults[0].text).toMatch(/^Started subagent sa-[0-9a-f]{8} \(w1, general-purpose\) in the background/)
    expect(run.toolResults[1].text).toMatch(/^Sent to sa-[0-9a-f]{8} \(was idle\)/)
    const notices = run.messages.filter((message) => textOf(message).includes('<subagent-notification>'))
    expect(notices).toHaveLength(2)
    expect(textOf(notices[0])).toContain('Needs your input: yes — "which color?"')

    const files = sessionFiles(ws)
    expect(files.top).toHaveLength(1)
    expect(files.subagent).toHaveLength(1)
    expect(path.basename(path.dirname(files.subagent[0]))).toBe(path.basename(files.top[0], '.jsonl').split('_').pop())
    const transcript = fs.readFileSync(files.subagent[0], 'utf8')
    expect(transcript).toContain('ANSWER: blue')
    expect(transcript).toContain('final: painted blue')
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
    // Starting subagents must not rewrite the user's global pi settings.
    expect(JSON.parse(fs.readFileSync(path.join(ws.agentDir, 'settings.json'), 'utf8'))).toEqual(SETTINGS(ws))
  })

  it('rebuilds a subagent closed after its turn from its session file', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const run = await runPi(ws, 'ASK', { PI_CODE_SUBAGENT_IDLE_TTL_MS: '0' })

    expect(run.code, diagnose(run)).toBe(0)
    expect(run.final, diagnose(run)).toBe('REPORT <<final: painted blue [subagent=no question=no note=yes]>>')
    // Closed, not idle, when the answer came: it was queued, then the process was rebuilt.
    expect(run.toolResults[1].text).not.toContain('was idle')
    const files = sessionFiles(ws)
    expect(files.subagent).toHaveLength(1)
    const transcript = fs.readFileSync(files.subagent[0], 'utf8')
    expect(transcript).toContain('NEEDS_INPUT: which color?')
    expect(transcript).toContain('final: painted blue')
  })

  it('runs several subagents from one call and waits for all of them', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const run = await runPi(ws, 'PARALLEL')

    expect(run.code, diagnose(run)).toBe(0)
    expect(run.final, diagnose(run)).toBe('REPORT <<final: done one | final: done two>>')
    const started = run.toolResults[0].text.split('\n')
    expect(started).toHaveLength(2)
    expect(started[0]).toMatch(/\(a, general-purpose\)/)
    expect(started[1]).toMatch(/\(b, general-purpose\)/)
    expect(sessionFiles(ws).subagent).toHaveLength(2)
  })

  it('cancels a working subagent and ends its tool processes', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const run = await runPi(ws, 'CANCEL')

    expect(run.code, diagnose(run)).toBe(0)
    expect(run.final, diagnose(run)).toMatch(/^cancelled: Stopped sa-[0-9a-f]{8}\. It keeps its history/)
    // Nothing was left to wait for, so the print run did not sit out the 47-second command.
    expect(run.ms).toBeLessThan(40_000)
    // The child's bash tool ran `sleep 47` in the project directory; it must be gone too.
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })
})
