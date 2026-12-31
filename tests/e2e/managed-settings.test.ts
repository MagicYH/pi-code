/**
 * End to end: real pi loading pi-code from this checkout, on a machine with a Claude managed
 * directory (managed-settings.json, CLAUDE.md, managed-mcp.json). Checks that the directory
 * is loaded by default, and that the user's switch keeps all of it out of the parent and of
 * a subagent. fixtures/managed-dir.mjs stands in for the directory itself.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, leftovers, REPO, runPi, SETTINGS, settle, type Workspace, workspace } from './helpers.ts'

const PRELOAD = new URL('./fixtures/managed-dir.mjs', import.meta.url).href
const ECHO = { command: process.execPath, args: [path.join(REPO, 'scripts', 'lib', 'mcp-echo-server.mjs')], alwaysLoad: true }

/** Deploy these files as the managed directory; returns the environment pi sees them with. */
function deploy(ws: Workspace, files: Record<string, string>): Record<string, string> {
  const dir = path.join(ws.root, 'managed')
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), content)
  }
  expect(fs.existsSync(fileURLToPath(PRELOAD))).toBe(true)
  return { PI_CODE_E2E_MANAGED_DIR: dir, NODE_OPTIONS: `--import ${PRELOAD}` }
}

const MEMORY = { 'managed-settings.json': JSON.stringify({ claudeMd: 'MARK-policykey' }), 'CLAUDE.md': 'MARK-policyfile\n' }

/** Turn the managed directory off the way a user does, in pi's own settings.json. */
function turnOff(ws: Workspace): void {
  fs.writeFileSync(path.join(ws.agentDir, 'settings.json'), JSON.stringify({ ...SETTINGS(ws), piCode: { managedSettings: false } }))
}

function userFile(ws: Workspace, name: string, content: unknown): void {
  const file = path.join(ws.root, 'home', name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(content))
}

describe.skipIf(!E2E_SUPPORTED)('the Claude managed directory (real pi)', () => {
  it('loads managed instructions by default, and not with piCode.managedSettings false', { timeout: 120_000 }, async () => {
    const ws = workspace()
    const env = deploy(ws, MEMORY)

    const on = await runPi(ws, ws.project, 'CONTEXT', { env })
    expect(on.code, on.stderr).toBe(0)
    expect(on.report).toBe('CONTEXT policyfile=1 policykey=1 pointers=0')

    turnOff(ws)
    const off = await runPi(ws, ws.project, 'CONTEXT', { env })
    expect(off.code, off.stderr).toBe(0)
    expect(off.report).toBe('CONTEXT pointers=0')

    // The environment outranks the setting for one run.
    const forced = await runPi(ws, ws.project, 'CONTEXT', { env: { ...env, PI_CODE_MANAGED_SETTINGS: 'on' } })
    expect(forced.report, forced.stderr).toBe('CONTEXT policyfile=1 policykey=1 pointers=0')
    expect(leftovers(ws)).toEqual([])
  })

  it('keeps them out of a subagent too', { timeout: 120_000 }, async () => {
    const ws = workspace()
    const env = deploy(ws, MEMORY)

    const on = await runPi(ws, ws.project, 'SUBCTX', { env })
    expect(on.report, on.stderr).toBe('REPORT <<final: CONTEXT policyfile=1 policykey=1 pointers=0>>')

    const off = await runPi(ws, ws.project, 'SUBCTX', { env: { ...env, PI_CODE_MANAGED_SETTINGS: 'off' } })
    expect(off.report, off.stderr).toBe('REPORT <<final: CONTEXT pointers=0>>')
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })

  it("honors the switch in the user's Claude env block, but not in a project's", { timeout: 120_000 }, async () => {
    const ws = workspace()
    const env = deploy(ws, MEMORY)
    const switchOff = { env: { PI_CODE_MANAGED_SETTINGS: 'off' } }

    fs.mkdirSync(path.join(ws.project, '.claude'))
    fs.mkdirSync(path.join(ws.project, '.git'))
    // Trusted, as a user answering pi's dialog would: otherwise the project's env is not read at all.
    new ProjectTrustStore(ws.agentDir).set(fs.realpathSync(ws.project), true)
    fs.writeFileSync(path.join(ws.project, '.claude', 'settings.json'), JSON.stringify(switchOff))
    const project = await runPi(ws, ws.project, 'CONTEXT', { env, args: ['--approve'] })
    expect(project.report, project.stderr).toBe('CONTEXT policyfile=1 policykey=1 pointers=0')
    expect(project.stderr).toContain('dropping PI_CODE_MANAGED_SETTINGS from project settings env')

    userFile(ws, '.claude/settings.json', switchOff)
    const user = await runPi(ws, ws.project, 'CONTEXT', { env })
    expect(user.report, user.stderr).toBe('CONTEXT pointers=0')
    expect(leftovers(ws)).toEqual([])
  })

  it("lifts managed-mcp.json's exclusive control over the user's MCP servers", { timeout: 120_000 }, async () => {
    const ws = workspace()
    const env = deploy(ws, { 'managed-mcp.json': JSON.stringify({ mcpServers: {} }) })
    userFile(ws, '.claude.json', { mcpServers: { echo: ECHO } })

    const on = await runPi(ws, ws.project, 'MCPTOOL mcp__echo__echo', { env })
    expect(on.report, on.stderr).toBe('MCP MISSING mcp__echo__echo')

    turnOff(ws)
    const off = await runPi(ws, ws.project, 'MCPTOOL mcp__echo__echo', { env })
    expect(off.report, off.stderr).toBe('MCP SAID <<ECHO:ping>>')
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })
})
