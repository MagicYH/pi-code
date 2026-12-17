/**
 * End to end: real pi (`pi --mode json -p`) loading pi-code from this checkout, in a working
 * directory with an AGENTS.md at three levels (home, project, source), as pi users keep their
 * guidelines. pi loads all three; the scripted model reports which marked texts reached its
 * system prompt and how often.
 */
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, leftovers, PI_CLI, piEnv, type Workspace, workspace } from './helpers.ts'

const RUN_TIMEOUT_MS = 60_000

/** A guideline long enough to be worth replacing, tagged so the model can count it. */
const rule = (title: string, mark: string) => `## ${title}\n\nMARK-${mark} The guideline called ${title}, written out at the length a personal AGENTS.md gives it, with its reasons and the cases it covers.\n`

const SHARED = ['1. Think first', '2. Keep it simple', '3. Smallest change'].map((title, index) => rule(title, `shared${index + 1}`)).join('\n')

/** ~/AGENTS.md, ~/Project/AGENTS.md and ~/Project/Source/AGENTS.md: the shared rules in each,
 * plus one of its own. Returns the directory to run in. */
function layered(ws: Workspace): string {
  const home = path.join(ws.root, 'home')
  const source = path.join(home, 'Project', 'Source')
  fs.mkdirSync(source, { recursive: true })
  fs.writeFileSync(path.join(home, 'AGENTS.md'), `# Global rules\n\n${SHARED}\n${rule('Home', 'home')}`)
  fs.writeFileSync(path.join(home, 'Project', 'AGENTS.md'), `# Project rules\n\n${SHARED}\n${rule('Project', 'project')}`)
  fs.writeFileSync(path.join(source, 'AGENTS.md'), `# Source rules\n\n${SHARED}\n${rule('Source', 'source')}`)
  return source
}

/** The model's answer to CONTEXT: each mark's count and the pointer count. */
function contextReport(ws: Workspace, cwd: string, env: Record<string, string> = {}): Promise<{ code: number | null; report: string; stderr: string }> {
  const child = spawn(process.execPath, [PI_CLI, '--mode', 'json', '--model', 'faux/faux-1', '-p', 'CONTEXT'], { cwd, env: piEnv(ws, env), stdio: ['ignore', 'pipe', 'pipe'] })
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

    const run = await contextReport(ws, cwd)

    expect(run.code, run.stderr).toBe(0)
    // Two earlier copies of the three shared rules, each folded into one pointer per file.
    expect(run.report).toBe('CONTEXT home=1 project=1 shared1=1 shared2=1 shared3=1 source=1 pointers=2')
    expect(leftovers(ws)).toEqual([])
  }, 90_000)

  it('delivers every copy with PI_CODE_CONTEXT_DEDUP=off', async () => {
    const ws = workspace()
    const cwd = layered(ws)

    const run = await contextReport(ws, cwd, { PI_CODE_CONTEXT_DEDUP: 'off' })

    expect(run.code, run.stderr).toBe(0)
    expect(run.report).toBe('CONTEXT home=1 project=1 shared1=3 shared2=3 shared3=3 source=1 pointers=0')
    expect(leftovers(ws)).toEqual([])
  }, 90_000)
})
