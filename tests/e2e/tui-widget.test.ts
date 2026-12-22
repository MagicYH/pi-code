/**
 * End to end in the real TUI: interactive pi in a tmux pane, loading pi-code from this
 * checkout with the scripted faux model (fixtures/faux-model.ts). Reads the screen to check
 * the widgets above the editor: the subagents widget (WIDGET script) and the todo list
 * (TODO script). Each test runs its own tmux server, so it never touches the developer's
 * tmux sessions.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, hasTmux, leftovers, SETTINGS, settle, startTui, workspace } from './helpers.ts'

/** The widget's lines on screen from its header, without the TUI's own indent. */
function widgetOnScreen(screen: string): string[] {
  const lines = screen.split('\n')
  // The header starts its line; transcript text such as "Stopped 7 subagents: ..." does not.
  const header = lines.findIndex((line) => /^ *subagents: /.test(line))
  if (header === -1) return []
  const pad = lines[header].indexOf('subagents: ')
  const end = lines.findIndex((line, index) => index > header && !line.startsWith(`${' '.repeat(pad)}  `))
  return lines.slice(header, end).map((line) => line.slice(pad).trimEnd())
}

/** A left click on the screen cell (zero-based) as the terminal reports it (SGR mouse). */
const click = (x: number, y: number): string => `\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`

const MANY_FIRST = ['  ● b (general-purpose) running — LONG job']
const MANY_ROW = /^ {2}○ c[1-6] \(general-purpose\) idle — did c[1-6] \[asked=yes\]$/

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

  it('folds runs past the first five away, and a click lists them all and folds them again', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const { tmux, screen, shows } = startTui(ws)
    try {
      expect(await settle(shows('faux-1'), 30_000), screen()).toBe(true)
      tmux('send-keys', 'MANY', 'Enter')

      // Seven runs: b still running, c1 to c6 idle. Five are listed, two folded away.
      const folded = (): boolean => {
        const widget = widgetOnScreen(screen())
        return widget[0] === 'subagents: 1 running · 6 idle · $0.00' && widget.length === 7 && widget[6] === '  … 2 more (ctrl+alt+s or click to show all)'
      }
      expect(await settle(folded, 30_000), screen()).toBe(true)
      let widget = widgetOnScreen(screen())
      expect(widget.slice(1, 2)).toEqual(MANY_FIRST)
      for (const row of widget.slice(2, 6)) expect(row).toMatch(MANY_ROW)

      // A click on the fold lists every run, with a way back.
      const at = (text: string): [number, number] => {
        const lines = screen().split('\n')
        const y = lines.findIndex((line) => line.includes(text))
        return [lines[y].indexOf(text), y]
      }
      tmux('send-keys', '-l', click(...at('… 2 more')))
      const all = (): boolean => widgetOnScreen(screen()).at(-1) === '  ▴ show fewer (ctrl+alt+s or click)'
      expect(await settle(all, 10_000), screen()).toBe(true)
      widget = widgetOnScreen(screen())
      expect(widget).toHaveLength(9)
      expect(widget.slice(1, 2)).toEqual(MANY_FIRST)
      const rows = widget.slice(2, 8)
      for (const row of rows) expect(row).toMatch(MANY_ROW)
      expect(new Set(rows.map((row) => /c\d/.exec(row)?.[0])).size).toBe(6)

      // A click on any of its rows folds them away again.
      tmux('send-keys', '-l', click(...at('○ c')))
      expect(await settle(folded, 10_000), screen()).toBe(true)

      // The shortcut does the same from the keyboard, and leaves the editor empty.
      tmux('send-keys', 'C-M-s')
      expect(await settle(all, 10_000), screen()).toBe(true)
      tmux('send-keys', 'C-M-s')
      expect(await settle(folded, 10_000), screen()).toBe(true)

      tmux('send-keys', '/tasks stop all', 'Enter')
      expect(await settle(() => widgetOnScreen(screen()).length === 0, 20_000), screen()).toBe(true)
    } finally {
      tmux('kill-server')
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })

  it('offers the shortcut alone in regular mode, where the terminal owns the mouse', { timeout: 90_000 }, async () => {
    const ws = workspace()
    fs.writeFileSync(path.join(ws.agentDir, 'settings.json'), JSON.stringify({ ...SETTINGS(ws), tuiMode: 'regular' }))
    const { tmux, screen, shows } = startTui(ws)
    try {
      expect(await settle(shows('faux-1'), 30_000), screen()).toBe(true)
      tmux('send-keys', 'MANY', 'Enter')
      const folded = (): boolean => {
        const widget = widgetOnScreen(screen())
        return widget[0] === 'subagents: 1 running · 6 idle · $0.00' && widget.length === 7 && widget[6] === '  … 2 more (ctrl+alt+s to show all)'
      }
      expect(await settle(folded, 30_000), screen()).toBe(true)

      tmux('send-keys', 'C-M-s')
      const all = (): boolean => {
        const widget = widgetOnScreen(screen())
        return widget.length === 9 && widget[8] === '  ▴ show fewer (ctrl+alt+s)'
      }
      expect(await settle(all, 10_000), screen()).toBe(true)
      tmux('send-keys', 'C-M-s')
      expect(await settle(folded, 10_000), screen()).toBe(true)

      tmux('send-keys', '/tasks stop all', 'Enter')
      expect(await settle(() => widgetOnScreen(screen()).length === 0, 20_000), screen()).toBe(true)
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
