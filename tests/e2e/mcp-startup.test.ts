/**
 * End to end: subagents start although an MCP server never brings any tools. A child
 * waits for its servers before it takes its first prompt, and the parent must not take
 * that wait for a failed start. Real pi is the orchestrator, in `--mode rpc` (which does
 * not wait for the servers itself), and every subagent child.
 */
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, leftovers, PI_CLI, piEnv, REPO, settle, type Workspace, workspace } from './helpers.ts'

const PI_TYPES = path.join(REPO, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'core', 'extensions', 'types.d.ts')
/** pi 1.11 and later says which servers are still connecting; before, only the time limit ends the wait. */
const PI_REPORTS_PENDING = fs.existsSync(PI_TYPES) && fs.readFileSync(PI_TYPES, 'utf8').includes('getPendingNamespaces')

/** A workspace whose Claude config names one MCP server. */
function withServer(command: string, args: string[] = []): Workspace {
  const ws = workspace()
  fs.writeFileSync(path.join(ws.root, 'home', '.claude.json'), JSON.stringify({ mcpServers: { broken: { command, args } } }))
  return ws
}

/** Run PARALLEL, two subagents, and wait for the report on both. Returns how long it took. */
async function parallel(ws: Workspace, limitMs: number): Promise<number> {
  const pi = spawn(process.execPath, [PI_CLI, '--mode', 'rpc', '--model', 'faux/faux-1'], { cwd: ws.project, env: piEnv(ws), stdio: ['pipe', 'pipe', 'pipe'] })
  let output = ''
  pi.stdout.on('data', (chunk) => {
    output += chunk
  })
  pi.stderr.on('data', (chunk) => {
    output += chunk
  })
  const exited = new Promise((resolve) => pi.on('close', resolve))
  const started = Date.now()
  try {
    pi.stdin.write(`${JSON.stringify({ id: 'p1', type: 'prompt', message: 'PARALLEL' })}\n`)
    const ended = (): boolean => output.includes('startup failed') || output.includes('REPORT <<final: done one | final: done two>>')
    expect(await settle(ended, limitMs), output.slice(-3000)).toBe(true)
    expect(output).not.toContain('startup failed')
    return Date.now() - started
  } finally {
    pi.stdin.end()
    const timer = setTimeout(() => pi.kill('SIGKILL'), 15_000)
    await exited
    clearTimeout(timer)
  }
}

describe.skipIf(!E2E_SUPPORTED)('subagents with an MCP server that brings no tools, end to end with real pi', () => {
  it('waits out a server that never answers, and then does the work', { timeout: 120_000 }, async () => {
    const ws = withServer('sleep', ['600'])
    await parallel(ws, 80_000)
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })

  it.skipIf(!PI_REPORTS_PENDING)('does not wait for a server that exits at once', { timeout: 60_000 }, async () => {
    const ws = withServer('false')
    expect(await parallel(ws, 40_000)).toBeLessThan(20_000)
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })
})
