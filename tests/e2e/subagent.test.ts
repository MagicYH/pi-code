/**
 * End to end: real pi as the orchestrating process (`pi --mode json -p`) and as every
 * subagent child (`pi --mode rpc`), both loading pi-code from this checkout. Only the
 * model is fake: tests/e2e/fixtures/faux-model.ts scripts both sides, so no network.
 * Each test gets its own HOME and pi agent dir, so the developer's config never loads.
 */
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, leftovers, PI_CLI, piEnv, SETTINGS, settle, type Workspace, workspace } from './helpers.ts'

const RUN_TIMEOUT_MS = 60_000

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
  const child = spawn(process.execPath, [PI_CLI, '--mode', 'json', '--model', 'faux/faux-1', '-p', prompt], { cwd: ws.project, env: piEnv(ws, env), stdio: ['ignore', 'pipe', 'pipe'] })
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

const diagnose = (run: PiRun): string => `exit ${run.code} after ${run.ms}ms\nfinal: ${run.final}\ntool results: ${JSON.stringify(run.toolResults, null, 1)}\nstderr: ${run.stderr.slice(-2000)}\nstdout tail: ${run.stdout.slice(-3000)}`

describe.skipIf(!E2E_SUPPORTED)('subagents end to end with real pi', () => {
  it('delegates, answers the subagent question, and reports its result', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const run = await runPi(ws, 'ASK')

    expect(run.code, diagnose(run)).toBe(0)
    // The child had no subagent or question tool, its prompt carried the NEEDS_INPUT note,
    // and it was given no rules on delegating.
    expect(run.final, diagnose(run)).toBe('REPORT <<final: painted blue [subagent=no question=no note=yes delegate=no]>>')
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
    expect(run.final, diagnose(run)).toBe('REPORT <<final: painted blue [subagent=no question=no note=yes delegate=no]>>')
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

  it('records what each subagent did and shows it when routing the next piece of work', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const run = await runPi(ws, 'ROUTE')

    expect(run.code, diagnose(run)).toBe(0)
    // The orchestrator's system prompt carried the routing rules, listed subagent among
    // its tools and had the rules on when to use subagents.
    expect(run.final, diagnose(run)).toBe('ROUTED guide=yes listed=yes when=yes')
    const launches = run.toolResults.filter((result) => result.tool === 'subagent' && result.text.startsWith('Started'))
    expect(launches.map((result) => /\((\w+), general-purpose\)/.exec(result.text)?.[1])).toEqual(['a', 'b'])
    const a = /Started subagent (sa-[0-9a-f]{8})/.exec(launches[0].text)?.[1]

    // b's notice lists a with its task and the SUMMARY line the child wrote, which says
    // the child's own system prompt asked for one.
    const notices = run.messages.map(textOf).filter((text) => text.includes('<subagent-notification>'))
    expect(notices).toHaveLength(2)
    expect(notices[0]).toContain('Other subagents: none.')
    expect(notices[1]).toContain(`Other subagents:\n- ${a} (a, general-purpose) idle: task: QUICK one; latest: completed — did one [asked=yes]`)

    // The status listing shows both, each with its task and latest result.
    const status = run.toolResults.find((result) => result.text.startsWith('ID'))?.text ?? ''
    expect(status).toContain('    task: QUICK one\n    latest: completed — did one [asked=yes]')
    expect(status).toContain('    task: QUICK two\n    latest: completed — did two [asked=yes]')
  })

  it('tells the main agent when a subagent goes quiet, and ends with its answer if nothing more comes', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const run = await runPi(ws, 'STALL', { PI_CODE_SUBAGENT_STALL_MS: '3000' })

    expect(run.code, diagnose(run)).toBe(0)
    expect(run.final, diagnose(run)).toMatch(/^STALLED: w1 agent=general-purpose — no activity for \d+s; it is still running/)
    const notices = run.messages.map(textOf).filter((text) => text.includes('<subagent-notification>'))
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('Current tool: bash sleep 47; echo never')
    // It waited a second quiet period for more, not for the 47 s command.
    expect(run.ms).toBeLessThan(40_000)
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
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
