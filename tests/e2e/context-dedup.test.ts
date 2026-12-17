/**
 * End to end: real pi loading pi-code from this checkout, in a working directory with an
 * AGENTS.md at three levels (home, project, source), as pi users keep their guidelines. pi
 * loads all three; the scripted model reports which marked texts reached its system prompt,
 * or a tool result, and how often. Covers the parent (`pi --mode json -p`), a subagent child
 * (`pi --mode rpc`), memory attached on a file touch, and the startup report in the TUI.
 */
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, leftovers, PI_CLI, piEnv, settle, type Workspace, workspace } from './helpers.ts'

const RUN_TIMEOUT_MS = 60_000

/** A guideline long enough to be worth replacing, tagged so the model can count it. */
const rule = (title: string, mark: string) => `## ${title}\n\nMARK-${mark} The guideline called ${title}, written out at the length a personal AGENTS.md gives it, with its reasons and the cases it covers.\n`

const SHARED = ['1. Think first', '2. Keep it simple', '3. Smallest change'].map((title, index) => rule(title, `shared${index + 1}`)).join('\n')

const HOME_RULES = `# Global rules\n\n${SHARED}\n${rule('Home', 'home')}`
const PROJECT_RULES = `# Project rules\n\n${SHARED}\n${rule('Project', 'project')}`
const SOURCE_RULES = `# Source rules\n\n${SHARED}\n${rule('Source', 'source')}`

/** ~/AGENTS.md, ~/Project/AGENTS.md and ~/Project/Source/AGENTS.md: the shared rules in each,
 * plus one of its own. Returns the directory to run in. */
function layered(ws: Workspace): string {
  const home = path.join(ws.root, 'home')
  const source = path.join(home, 'Project', 'Source')
  fs.mkdirSync(source, { recursive: true })
  fs.writeFileSync(path.join(home, 'AGENTS.md'), HOME_RULES)
  fs.writeFileSync(path.join(home, 'Project', 'AGENTS.md'), PROJECT_RULES)
  fs.writeFileSync(path.join(source, 'AGENTS.md'), SOURCE_RULES)
  return source
}

/** Record the project as trusted in pi's own store, as a user answering pi's dialog would:
 * a headless run has no dialog, and an untrusted project's .claude/ loads nothing. */
function trust(ws: Workspace, cwd: string): void {
  new ProjectTrustStore(ws.agentDir).set(fs.realpathSync(cwd), true)
}

interface Run {
  code: number | null
  /** The last assistant text. */
  report: string
  stderr: string
}

/** `pi --mode json -p <prompt>` in `cwd`, returning the model's last answer. */
function runPi(ws: Workspace, cwd: string, prompt: string, options: { env?: Record<string, string>; args?: string[] } = {}): Promise<Run> {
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

describe.skipIf(!E2E_SUPPORTED)('context files that repeat each other (real pi)', () => {
  it('delivers each repeated section once and every file its own sections', async () => {
    const ws = workspace()
    const cwd = layered(ws)

    const run = await runPi(ws, cwd, 'CONTEXT')

    expect(run.code, run.stderr).toBe(0)
    // Two earlier copies of the three shared rules, each folded into one pointer per file.
    expect(run.report).toBe('CONTEXT home=1 project=1 shared1=1 shared2=1 shared3=1 source=1 pointers=2')
    expect(leftovers(ws)).toEqual([])
  }, 90_000)

  it('delivers every copy with PI_CODE_CONTEXT_DEDUP=off', async () => {
    const ws = workspace()
    const cwd = layered(ws)

    const run = await runPi(ws, cwd, 'CONTEXT', { env: { PI_CODE_CONTEXT_DEDUP: 'off' } })

    expect(run.code, run.stderr).toBe(0)
    expect(run.report).toBe('CONTEXT home=1 project=1 shared1=3 shared2=3 shared3=3 source=1 pointers=0')
    expect(leftovers(ws)).toEqual([])
  }, 90_000)

  it('skips CLAUDE.md files that copy or link an AGENTS.md, whatever directory they are in', async () => {
    const ws = workspace()
    const cwd = layered(ws)
    const home = path.join(ws.root, 'home')
    // The user CLAUDE.md copies ~/AGENTS.md; the project's CLAUDE.md copies the AGENTS.md
    // beside it (pi loads the AGENTS.md, pi-code the CLAUDE.md); the source's links it.
    fs.mkdirSync(path.join(home, '.claude'))
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), HOME_RULES)
    fs.writeFileSync(path.join(home, 'Project', 'CLAUDE.md'), `${PROJECT_RULES}\n\n`)
    fs.symlinkSync('AGENTS.md', path.join(cwd, 'CLAUDE.md'))

    const deduped = await runPi(ws, cwd, 'CONTEXT', { args: ['--approve'] })
    expect(deduped.code, deduped.stderr).toBe(0)
    expect(deduped.report).toBe('CONTEXT home=1 project=1 shared1=1 shared2=1 shared3=1 source=1 pointers=2')

    // The copies are really loaded: with dedup off each one reaches the model.
    const all = await runPi(ws, cwd, 'CONTEXT', { args: ['--approve'], env: { PI_CODE_CONTEXT_DEDUP: 'off' } })
    expect(all.code, all.stderr).toBe(0)
    expect(all.report).toBe('CONTEXT home=2 project=2 shared1=5 shared2=5 shared3=5 source=1 pointers=0')
    expect(leftovers(ws)).toEqual([])
  }, 120_000)

  it('dedupes the memory a subagent loads for itself', async () => {
    const ws = workspace()
    const cwd = layered(ws)

    const run = await runPi(ws, cwd, 'SUBCTX')

    expect(run.code, run.stderr).toBe(0)
    expect(run.report).toBe('REPORT <<final: CONTEXT home=1 project=1 shared1=1 shared2=1 shared3=1 source=1 pointers=2>>')
    expect(leftovers(ws)).toEqual([])
  }, 120_000)

  it('attaches pointers for a subdirectory CLAUDE.md and a scoped rule whose text is already in context', async () => {
    const ws = workspace()
    const cwd = layered(ws)
    fs.mkdirSync(path.join(cwd, 'sub'))
    fs.writeFileSync(path.join(cwd, 'sub', 'notes.txt'), 'notes\n')
    // A copy of the source AGENTS.md below cwd, attached when a file there is read, and a
    // rule scoped to sub/ that is one section of it.
    fs.writeFileSync(path.join(cwd, 'sub', 'CLAUDE.md'), SOURCE_RULES)
    fs.mkdirSync(path.join(cwd, '.claude', 'rules'), { recursive: true })
    fs.writeFileSync(path.join(cwd, '.claude', 'rules', 'sub.md'), `---\npaths:\n  - "sub/**"\n---\n${rule('3. Smallest change', 'shared3')}`)
    fs.mkdirSync(path.join(cwd, '.git'))
    trust(ws, cwd)

    const deduped = await runPi(ws, cwd, 'ATTACH', { args: ['--approve'] })
    expect(deduped.code, deduped.stderr).toBe(0)
    expect(deduped.report).toBe('ATTACH pointers=2')

    const all = await runPi(ws, cwd, 'ATTACH', { args: ['--approve'], env: { PI_CODE_CONTEXT_DEDUP: 'off' } })
    expect(all.code, all.stderr).toBe(0)
    expect(all.report).toBe('ATTACH shared1=1 shared2=1 shared3=2 source=1 pointers=0')
    expect(leftovers(ws)).toEqual([])
  }, 120_000)
})

function hasTmux(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

describe.skipIf(!E2E_SUPPORTED || !hasTmux())('context report in the real TUI', () => {
  it('reports the memory files and how alike they are when the session starts, and every section on /context-files', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const cwd = layered(ws)
    const socket = `pi-code-e2e-ctx-${process.pid}`
    const tmux = (...args: string[]): string => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env: piEnv(ws) })
    const screen = (): string => tmux('capture-pane', '-p', '-S', '-200')
    const shows =
      (...texts: string[]) =>
      () =>
        texts.every((text) => screen().includes(text))
    tmux('new-session', '-d', '-x', '160', '-y', '60', '-c', cwd, process.execPath, PI_CLI, '--model', 'faux/faux-1')
    try {
      expect(await settle(shows('faux-1'), 30_000), screen()).toBe(true)
      const startup = ['3 context files, ', 'chars after removing repeated text', '~/AGENTS.md', '~/Project/AGENTS.md', '~/Project/Source/AGENTS.md', 'Similar files (≥ 50%):', '~/Project/AGENTS.md ↔ ~/Project/Source/AGENTS.md', 'Details: /context-files']
      expect(await settle(shows(...startup), 30_000), screen()).toBe(true)

      tmux('send-keys', '/context-files', 'Enter')
      const sections = ['Sections:', '1. Think first: same in ~/Project/Source/AGENTS.md, delivered there', 'Home: only here', '1. Think first: delivered here, also in ~/AGENTS.md', 'Source: only here']
      expect(await settle(shows(...sections), 20_000), screen()).toBe(true)
    } finally {
      try {
        tmux('kill-server')
      } catch {
        // already gone
      }
    }
    expect(await settle(() => leftovers(ws).length === 0, 10_000), leftovers(ws).join('\n')).toBe(true)
  })
})
