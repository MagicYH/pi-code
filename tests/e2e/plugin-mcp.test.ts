/**
 * End to end: real pi loading pi-code from this checkout, with a Claude plugin installed in
 * the workspace's home whose MCP server is a real stdio process. The scripted model calls the
 * server's tool, so the whole way from the plugin's .mcp.json to the call is covered.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, leftovers, REPO, runPi, settle, type Workspace, workspace } from './helpers.ts'

const TOOL = 'mcp__plugin_kit_echo__echo'
/** Declared upfront (alwaysLoad), so the model can call it without searching for it. */
const ECHO = { command: process.execPath, args: [path.join(REPO, 'scripts', 'lib', 'mcp-echo-server.mjs')], alwaysLoad: true }

/** Install and enable a plugin `kit` whose manifest names this .mcp.json. */
function installPlugin(ws: Workspace, mcpJson: string): void {
  const claude = path.join(ws.root, 'home', '.claude')
  const plugin = path.join(claude, 'plugins', 'cache', 'market', 'kit', '1.0.0')
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true })
  fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'kit', mcpServers: './.mcp.json' }))
  fs.writeFileSync(path.join(plugin, '.mcp.json'), mcpJson)
  fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'kit@market': true } }))
}

describe.skipIf(!E2E_SUPPORTED)('MCP servers of a Claude plugin (real pi)', () => {
  it('connects the server of a plugin whose .mcp.json has no mcpServers wrapper', { timeout: 90_000 }, async () => {
    const ws = workspace()
    installPlugin(ws, JSON.stringify({ echo: ECHO }))

    const run = await runPi(ws, ws.project, `MCPTOOL ${TOOL}`)

    expect(run.code, run.stderr).toBe(0)
    expect(run.report, run.stderr).toBe('MCP SAID <<ECHO:ping>>')
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })

  it("says why a plugin's .mcp.json gave no servers", { timeout: 90_000 }, async () => {
    const ws = workspace()
    installPlugin(ws, '{ "echo": }')

    const run = await runPi(ws, ws.project, `MCPTOOL ${TOOL}`)

    expect(run.code, run.stderr).toBe(0)
    expect(run.report).toBe(`MCP MISSING ${TOOL}`)
    expect(run.stderr).toMatch(/plugin kit: ignoring .*\.mcp\.json: /)
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })
})
