import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import roundTimeExtension, { ROUND_TIME_ENTRY, type RoundTime, roundTimeText } from '../extensions/round-time.ts'

type Handler = (event: unknown, ctx: unknown) => unknown
type Renderer = (entry: { data?: RoundTime }, options: unknown, theme: unknown) => { render: (width: number) => string[] } | undefined

/** The extension wired to a stub pi, with steps that emit what pi emits. */
function drive(mode = 'tui') {
  const handlers = new Map<string, Handler>()
  const shown: number[] = []
  let renderer: Renderer | undefined
  roundTimeExtension({
    on: (name: string, fn: Handler) => handlers.set(name, fn),
    registerEntryRenderer: (type: string, fn: Renderer) => {
      expect(type).toBe(ROUND_TIME_ENTRY)
      renderer = fn
    },
    appendEntry: (type: string, data: RoundTime) => {
      expect(type).toBe(ROUND_TIME_ENTRY)
      shown.push(data.workedMs)
    },
  } as never)
  let widget: { render: (width: number) => string[] } | undefined
  const requestRender = vi.fn()
  const theme = { fg: (_color: string, text: string) => text }
  const ui = {
    setWidget: (key: string, content: ((tui: unknown, theme: unknown) => typeof widget) | undefined) => {
      expect(key).toBe('round-time')
      widget = content?.({ requestRender }, theme)
    },
  }
  const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event, { mode, ui })
  return {
    shown,
    emit,
    requestRender,
    /** The line above the editor. */
    line: () => widget?.render(80).join('').trim(),
    turn: (ms: number, stopReason = 'stop') => {
      emit('turn_start')
      vi.advanceTimersByTime(ms)
      emit('turn_end', { message: { role: 'assistant', stopReason }, toolResults: stopReason === 'toolUse' ? [{}] : [] })
    },
    settle: () => {
      emit('agent_end')
      emit('agent_settled', { aborted: false })
    },
    start: () => {
      emit('before_agent_start')
      emit('agent_start')
    },
    render: (data?: RoundTime) => renderer?.({ data }, {}, theme)?.render(80),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('round time', () => {
  it('formats the time', () => {
    expect(roundTimeText({ workedMs: 300 })).toBe('Worked for <1s')
    expect(roundTimeText({ workedMs: 72_000 })).toBe('Worked for 1m 12s')
    const h = drive()
    expect(h.render({ workedMs: 5000 })?.join('').trim()).toBe('Worked for 5s')
    expect(h.render()).toBeUndefined()
  })

  it('times a round from the prompt to the end of its last turn', () => {
    const h = drive()
    h.start()
    h.turn(2000, 'toolUse')
    h.turn(3000)
    vi.advanceTimersByTime(60_000) // a slow Stop hook or a compaction before pi settles
    h.settle()
    expect(h.shown).toEqual([5000])
  })

  it('times each stop on its own, without the time in between', () => {
    const h = drive()
    h.start()
    h.turn(2000)
    h.settle()
    vi.advanceTimersByTime(60_000) // subagents at work
    h.start()
    h.turn(1000)
    h.settle()
    expect(h.shown).toEqual([2000, 1000])
  })

  it('counts a retry or a continuation before pi settles as the same round', () => {
    const h = drive()
    h.start()
    h.turn(1000, 'error')
    h.emit('agent_end')
    vi.advanceTimersByTime(2000)
    h.emit('agent_start')
    h.turn(1000)
    h.settle()
    expect(h.shown).toEqual([4000])
  })

  it('starts at agent_start on a pi without before_agent_start for woken runs', () => {
    const h = drive()
    h.emit('agent_start')
    h.turn(1000)
    h.settle()
    expect(h.shown).toEqual([1000])
  })

  it.each(['aborted', 'error'])('shows nothing when the round ends %s', (stopReason) => {
    const h = drive()
    h.start()
    h.turn(1000, 'toolUse')
    h.turn(1000, stopReason)
    h.settle()
    expect(h.shown).toEqual([])
  })

  it('does nothing outside the TUI', () => {
    const h = drive('rpc')
    h.start()
    h.turn(1000)
    h.settle()
    expect(h.shown).toEqual([])
    expect(h.line()).toBeUndefined()
  })
})

describe('the line above the editor', () => {
  it('counts while the agent works, stands still once it stops, and starts over with the next round', () => {
    const h = drive()
    expect(h.line()).toBeUndefined()
    h.start()
    expect(h.line()).toBe('⏱ Working 0s')
    h.turn(3000, 'toolUse')
    expect(h.requestRender).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(1000)
    expect(h.line()).toBe('⏱ Working 4s')
    h.turn(2000)
    // Stopped at the conclusion, though pi has yet to settle.
    vi.advanceTimersByTime(30_000)
    expect(h.line()).toBe('⏱ Worked for 6s')
    h.settle()
    h.requestRender.mockClear()
    vi.advanceTimersByTime(60_000)
    expect(h.line()).toBe('⏱ Worked for 6s')
    expect(h.requestRender).not.toHaveBeenCalled()
    h.start()
    expect(h.line()).toBe('⏱ Working 0s')
  })

  it('counts on when a round that looked over continues', () => {
    const h = drive()
    h.start()
    h.turn(2000)
    h.emit('agent_end')
    vi.advanceTimersByTime(1000)
    h.emit('agent_start')
    h.emit('turn_start')
    expect(h.line()).toBe('⏱ Working 3s')
  })

  it.each(['aborted', 'error'])('stops when the round ends %s', (stopReason) => {
    const h = drive()
    h.start()
    h.turn(2000, stopReason)
    h.settle()
    vi.advanceTimersByTime(5000)
    expect(h.line()).toBe('⏱ Worked for 2s')
  })

  it('goes with the session', () => {
    const h = drive()
    h.start()
    h.emit('session_shutdown')
    expect(h.line()).toBeUndefined()
    h.requestRender.mockClear()
    vi.advanceTimersByTime(5000)
    expect(h.requestRender).not.toHaveBeenCalled()
  })
})
