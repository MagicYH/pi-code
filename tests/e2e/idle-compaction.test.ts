/**
 * End to end in the real TUI: interactive pi in a tmux pane, loading pi-code from this
 * checkout with the scripted faux model (IDLE script). The idle time is cut to seconds
 * through PI_CODE_IDLE_COMPACTION_MINUTES, the minimum share of the context window to 1 %,
 * and pi's compaction.keepRecentTokens to a few tokens so one exchange leaves something
 * to summarize. Reads the screen, the session file, and what a PreCompact hook received.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, hasTmux, leftovers, SETTINGS, settle, startTui, type Workspace, workspace } from './helpers.ts'

const SECONDS_3 = '0.05'
const SECONDS_6 = '0.1'

/** A workspace whose pi compacts small sessions and whose user hooks record PreCompact payloads. */
function idleWorkspace(): Workspace {
  const ws = workspace()
  fs.writeFileSync(path.join(ws.agentDir, 'settings.json'), JSON.stringify({ ...SETTINGS(ws), compaction: { keepRecentTokens: 10 } }))
  const claudeDir = path.join(ws.root, 'home', '.claude')
  fs.mkdirSync(claudeDir)
  const log = path.join(ws.root, 'precompact.log')
  const hook = { type: 'command', command: `cat >> '${log}'; echo >> '${log}'` }
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ hooks: { PreCompact: [{ matcher: 'auto', hooks: [hook] }] } }))
  return ws
}

/** Every entry of the workspace's session files, oldest first. */
function sessionEntries(ws: Workspace): Array<{ type: string; message?: { role?: string; content?: unknown } }> {
  const dir = path.join(ws.agentDir, 'sessions')
  if (!fs.existsSync(dir)) return []
  const files = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.jsonl'))
  return files.flatMap((name) =>
    fs
      .readFileSync(path.join(dir, name), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  )
}

const compactions = (ws: Workspace): number => sessionEntries(ws).filter((entry) => entry.type === 'compaction').length

function preCompactPayloads(ws: Workspace): Array<Record<string, unknown>> {
  const log = path.join(ws.root, 'precompact.log')
  if (!fs.existsSync(log)) return []
  return fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const idleEnv = (minutes: string, extra: Record<string, string> = {}) => ({ PI_CODE_IDLE_COMPACTION_MINUTES: minutes, PI_CODE_IDLE_COMPACTION_MIN_PERCENT: '1', ...extra })

/** Start the TUI, send one prompt, and wait for its answer. */
async function answered(ws: Workspace, env: Record<string, string>, prompt: string) {
  const tui = startTui(ws, env)
  expect(await settle(tui.shows('faux-1'), 30_000), tui.screen()).toBe(true)
  tui.tmux('send-keys', prompt, 'Enter')
  expect(await settle(tui.shows('IDLE READY 1'), 30_000), tui.screen()).toBe(true)
  return tui
}

describe.skipIf(!E2E_SUPPORTED || !hasTmux())('idle compaction in the real TUI', () => {
  it('compacts once the session has been idle, reports it to PreCompact as auto, and only once', { timeout: 90_000 }, async () => {
    const ws = idleWorkspace()
    const tui = await answered(ws, idleEnv(SECONDS_3), 'IDLE one')
    try {
      expect(await settle(tui.shows('Compacted while idle ('), 30_000), tui.screen()).toBe(true)
      expect(compactions(ws)).toBe(1)
      expect(preCompactPayloads(ws)).toMatchObject([{ hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: '' }])

      // No new run, so no second compaction however long the session stays idle.
      await sleep(10_000)
      expect(compactions(ws)).toBe(1)
    } finally {
      tui.tmux('kill-server')
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })

  it('does not compact while the user is typing, and does once they stop', { timeout: 90_000 }, async () => {
    const ws = idleWorkspace()
    const tui = await answered(ws, idleEnv(SECONDS_6), 'IDLE one')
    try {
      // A key every second for twice the idle time keeps restarting the timer.
      for (let i = 0; i < 12; i += 1) {
        tui.tmux('send-keys', 'x')
        await sleep(1000)
      }
      expect(compactions(ws), tui.screen()).toBe(0)
      expect(await settle(tui.shows('Compacted while idle ('), 30_000), tui.screen()).toBe(true)
      expect(compactions(ws)).toBe(1)
    } finally {
      tui.tmux('kill-server')
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })

  it.each([
    ['the context is below the minimum', idleEnv(SECONDS_3, { PI_CODE_IDLE_COMPACTION_MIN_PERCENT: '100' })],
    ['it is turned off', idleEnv(SECONDS_3, { PI_CODE_IDLE_COMPACTION: 'off' })],
  ])('does not compact when %s', { timeout: 90_000 }, async (_name, env) => {
    const ws = idleWorkspace()
    const tui = await answered(ws, env, 'IDLE one')
    try {
      await sleep(10_000)
      expect(compactions(ws), tui.screen()).toBe(0)
      expect(tui.screen()).not.toContain('Compacted while idle')
    } finally {
      tui.tmux('kill-server')
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })

  it('runs a prompt sent during the compaction once the compaction ends', { timeout: 90_000 }, async () => {
    const ws = idleWorkspace()
    // SLOWSUM makes the summary take eight seconds.
    const tui = await answered(ws, idleEnv(SECONDS_3), 'IDLE SLOWSUM one')
    try {
      expect(await settle(tui.shows('Compacting context...'), 30_000), tui.screen()).toBe(true)
      tui.tmux('send-keys', 'IDLE two', 'Enter')
      expect(await settle(tui.shows('Compacted while idle ('), 30_000), tui.screen()).toBe(true)

      // The queued prompt is answered after the compaction entry, not before it.
      const answeredAfter = () => {
        const entries = sessionEntries(ws)
        const compaction = entries.findIndex((entry) => entry.type === 'compaction')
        const replies = entries.slice(compaction + 1).filter((entry) => entry.message?.role === 'assistant' && JSON.stringify(entry.message.content).includes('IDLE READY'))
        return compaction >= 0 && replies.length > 0
      }
      expect(await settle(answeredAfter, 30_000), JSON.stringify(sessionEntries(ws).map((entry) => entry.type))).toBe(true)
      expect(sessionEntries(ws).filter((entry) => entry.message?.role === 'assistant' && JSON.stringify(entry.message.content).includes('IDLE READY'))).toHaveLength(2)
    } finally {
      tui.tmux('kill-server')
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })
})
