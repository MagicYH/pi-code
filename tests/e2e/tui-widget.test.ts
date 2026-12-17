/**
 * End to end in the real TUI: interactive pi in a tmux pane, loading pi-code from this
 * checkout with the scripted faux model (fixtures/faux-model.ts). Reads the screen to check
 * the widgets above the editor: the subagents widget (WIDGET script) and the todo list
 * (TODO script). Each test runs its own tmux server, so it never touches the developer's
 * tmux sessions.
 */
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, leftovers, PI_CLI, piEnv, settle, type Workspace, workspace } from './helpers.ts'

function hasTmux(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

let socketCount = 0

/** Interactive pi in a tmux server of its own, started with the workspace env so pi inherits it. */
function startTui(ws: Workspace) {
  const socket = `pi-code-e2e-${process.pid}-${socketCount++}`
  const tmux = (...args: string[]): string => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env: piEnv(ws) })
  const screen = (): string => tmux('capture-pane', '-p')
  const shows =
    (...texts: string[]): (() => boolean) =>
    () => {
      const now = screen()
      return texts.every((text) => now.includes(text))
    }
  tmux('new-session', '-d', '-x', '140', '-y', '45', '-c', ws.project, process.execPath, PI_CLI, '--model', 'faux/faux-1')
  return { tmux, screen, shows }
}

describe.skipIf(!E2E_SUPPORTED || !hasTmux())('subagents widget in the real TUI', () => {
  it('lists each subagent with its work, active first, and clears once all are stopped', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const { tmux, screen, shows } = startTui(ws)
    try {
      expect(await settle(shows('faux-1'), 30_000), screen()).toBe(true)
      tmux('send-keys', 'WIDGET', 'Enter')

      // a finished with a SUMMARY line, b is still in its 47-second command.
      const running = ['subagents: 1 running · 1 idle · $0.00', '  ● b (general-purpose) running — LONG job', '  ○ a (general-purpose) idle — did one [asked=yes]']
      expect(await settle(shows(...running), 30_000), screen()).toBe(true)
      // The TUI pads widget lines; drop that indent, keep the widget's own.
      const lines = screen().split('\n')
      const header = lines.findIndex((line) => line.includes('subagents: '))
      const pad = lines[header].indexOf('subagents: ')
      expect(lines.slice(header, header + 3).map((line) => line.slice(pad).trimEnd())).toEqual(running)

      // Stopped b drops below idle a: active first, then idle, then stopped.
      tmux('send-keys', '/tasks stop b', 'Enter')
      const stopped = ['subagents: 1 idle · $0.00', '  ○ a (general-purpose) idle — did one [asked=yes]', '  ■ b (general-purpose) stopped — LONG job']
      expect(await settle(shows(...stopped), 20_000), screen()).toBe(true)

      // Nothing alive: the widget goes away.
      tmux('send-keys', '/tasks stop all', 'Enter')
      expect(await settle(() => !screen().includes('subagents: '), 20_000), screen()).toBe(true)
    } finally {
      tmux('kill-server')
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })
})

describe.skipIf(!E2E_SUPPORTED || !hasTmux())('todo widget in the real TUI', () => {
  it('reminds the model of an unfinished list and clears the list once every todo is completed', { timeout: 60_000 }, async () => {
    const ws = workspace()
    const { tmux, screen, shows } = startTui(ws)
    try {
      expect(await settle(shows('faux-1'), 30_000), screen()).toBe(true)
      tmux('send-keys', 'TODO plan', 'Enter')

      // The turn ends with #2 and #3 open: the list stays on screen.
      const open = ['● Todos (1/3)', '├─ ✓ Build the API', '├─ ○ Write the docs', '└─ ◐ Shipping it']
      expect(await settle(shows('PLANNED', ...open), 30_000), screen()).toBe(true)

      // The next run carries the open list in its system prompt; the model completes both,
      // and once the run settles the fully completed list goes away.
      tmux('send-keys', 'finish', 'Enter')
      expect(await settle(shows('FINISHED reminded=yes'), 30_000), screen()).toBe(true)
      expect(await settle(() => !screen().includes('Todos ('), 10_000), screen()).toBe(true)

      // The cleared list is what the session holds: /todos lists nothing.
      tmux('send-keys', '/todos', 'Enter')
      expect(await settle(shows('No todos yet'), 10_000), screen()).toBe(true)
      tmux('send-keys', 'Escape')
    } finally {
      tmux('kill-server')
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })
})
