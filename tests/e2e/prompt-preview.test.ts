/**
 * End to end in the real TUI: a prompt whose UserPromptSubmit hook takes long is on screen
 * while the hook runs. The test holds the hook open with a file, so what it reads during
 * the wait does not depend on how fast the machine is.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, hasTmux, leftovers, settle, startTui, type Workspace, workspace } from './helpers.ts'

const PROMPT = 'PLAIN question about hooks'

/** User hooks: one that ends at once, and `held.sh`, which waits for `release` to be called. */
function heldHook(ws: Workspace, ending: string): { release: () => void } {
  const claudeDir = path.join(ws.root, 'home', '.claude')
  const gate = path.join(ws.root, 'release')
  const script = path.join(ws.root, 'held.sh')
  fs.mkdirSync(claudeDir)
  fs.writeFileSync(script, `while [ ! -e '${gate}' ]; do sleep 0.1; done\n${ending}\n`)
  const hooks = [
    { type: 'command', command: 'true quick' },
    { type: 'command', command: `sh ../held.sh` },
  ]
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks }] } }))
  return { release: () => fs.writeFileSync(gate, '') }
}

const count = (screen: string, text: string): number => screen.split(text).length - 1

describe.skipIf(!E2E_SUPPORTED || !hasTmux())('a prompt waiting for its hooks in the real TUI', () => {
  it('shows a submitted prompt at once and names the hook it waits for', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const hook = heldHook(ws, 'exit 0')
    const { tmux, screen, shows } = startTui(ws)
    try {
      expect(await settle(shows('faux-1'), 30_000), screen()).toBe(true)
      tmux('send-keys', PROMPT, 'Enter')
      expect(await settle(shows(PROMPT, 'Waiting for hook: sh ../held.sh'), 20_000), screen()).toBe(true)
      expect(count(screen(), PROMPT), screen()).toBe(1)
      expect(screen()).not.toContain('PLAIN ANSWER')

      hook.release()
      expect(await settle(shows('PLAIN ANSWER'), 20_000), screen()).toBe(true)
      expect(await settle(() => !screen().includes('Waiting for hook') && count(screen(), PROMPT) === 1, 5000), screen()).toBe(true)
    } finally {
      hook.release()
      tmux('kill-server')
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })

  it('takes a blocked prompt off the screen and says why', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const hook = heldHook(ws, 'echo "not today" >&2\nexit 2')
    const { tmux, screen, shows } = startTui(ws)
    try {
      expect(await settle(shows('faux-1'), 30_000), screen()).toBe(true)
      tmux('send-keys', PROMPT, 'Enter')
      expect(await settle(shows(PROMPT, 'Waiting for hook: sh ../held.sh'), 20_000), screen()).toBe(true)

      hook.release()
      expect(await settle(shows('not today'), 20_000), screen()).toBe(true)
      expect(await settle(() => !screen().includes(PROMPT), 5000), screen()).toBe(true)
      expect(screen()).not.toContain('PLAIN ANSWER')
    } finally {
      hook.release()
      tmux('kill-server')
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })
})
