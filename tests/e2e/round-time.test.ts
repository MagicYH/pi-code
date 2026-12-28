/**
 * End to end in the real TUI: the round time line (extensions/round-time.ts) shown each
 * time the main agent stops. Interactive pi in a tmux pane, loading pi-code from this
 * checkout with the scripted faux model (fixtures/faux-model.ts) and a real subagent child.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, hasTmux, leftovers, settle, startTui, type Workspace, workspace } from './helpers.ts'

/** The round times the workspace's main session holds, and when each was written. */
function recorded(ws: Workspace): Array<{ at: number; workedMs: number }> {
  const root = path.join(ws.agentDir, 'sessions')
  const files = fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.jsonl') && !file.includes('subagents'))
  const lines = files.flatMap((file) => fs.readFileSync(path.join(root, file), 'utf8').split('\n'))
  return lines
    .filter((line) => line.includes('"round-time"'))
    .map((line) => JSON.parse(line))
    .map((entry) => ({ at: Date.parse(entry.timestamp), workedMs: entry.data.workedMs }))
}

const times = (screen: string): string[] => screen.match(/Worked for (?:<1|\d+)s/g) ?? []

describe.skipIf(!E2E_SUPPORTED || !hasTmux())('round time in the real TUI', () => {
  it('shows a time each time the agent stops, without the wait for the subagent, and again after a resume', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const first = startTui(ws)
    try {
      expect(await settle(first.shows('faux-1'), 30_000), first.screen()).toBe(true)
      first.tmux('send-keys', 'ASK', 'Enter')
      // Below REPORT, so the last stop's own line.
      const reported = (): boolean => times(first.screen().split('REPORT <<')[1] ?? '').length === 1
      expect(await settle(reported, 30_000), first.screen()).toBe(true)

      // The first stop's line may have scrolled off; the session holds all three.
      const stops = recorded(ws)
      expect(stops).toHaveLength(3)
      // Between the first two stops the subagent slept a second: in no round's time.
      expect(stops[1].at - stops[0].at - stops[1].workedMs).toBeGreaterThanOrEqual(1000)

      first.tmux('send-keys', '/quit', 'Enter')
      expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
    } finally {
      // The server is gone once its only pane has exited.
      try {
        first.tmux('kill-server')
      } catch {}
    }

    const second = startTui(ws, {}, ['-c'])
    try {
      expect(await settle(() => times(second.screen()).length >= 2, 30_000), second.screen()).toBe(true)
    } finally {
      second.tmux('kill-server')
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })
})
