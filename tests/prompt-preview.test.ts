import { initTheme } from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HookCommand } from '../extensions/hooks/config.ts'
import { hookLabel, PromptPreviews, waitingLine } from '../extensions/hooks/prompt-preview.ts'
import type { HookRunResult } from '../extensions/hooks/runners.ts'

const OK: HookRunResult = { code: 0, stdout: '', stderr: '', timedOut: false }
const memory: HookCommand = { command: 'node recall.mjs', origin: 'plugin:memory' }
const guard: HookCommand = { command: 'guard.sh' }
const ALLOWED = { blocked: false, midStream: false }

/** A terminal that keeps the last widget, and hooks that end when told to. */
function setup(mode = 'tui') {
  let widget: Component | undefined
  const pi = { idle: true }
  const ctx = {
    hasUI: true,
    mode,
    isIdle: () => pi.idle,
    ui: {
      setWidget: (_key: string, factory?: (tui: unknown, theme: unknown) => Component) => {
        widget = factory?.({}, { fg: (_color: string, text: string) => text })
      },
    },
  } as any
  const ends = new Map<HookCommand, () => void>()
  const runner = (hook: HookCommand): Promise<HookRunResult> => new Promise((resolve) => ends.set(hook, () => resolve(OK)))
  return {
    ctx,
    pi,
    runner,
    end: async (hook: HookCommand) => {
      ends.get(hook)?.()
      await vi.advanceTimersByTimeAsync(0)
    },
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips colors, keeps OSC marks visible
    rows: () => (widget?.render(60) ?? []).map((row) => row.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter(Boolean),
  }
}

beforeEach(() => {
  initTheme('dark')
  vi.useFakeTimers()
  vi.stubEnv('PI_CODE_SUBAGENT', '')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('PromptPreviews', () => {
  it('shows the prompt at once, and names the hooks still running after a second', async () => {
    const { ctx, runner, end, rows } = setup()
    const prompt = new PromptPreviews().begin(ctx, 'hello there', runner)
    void prompt.runner(memory, {}, 1000)
    void prompt.runner(guard, {}, 1000)
    expect(rows()).toEqual(['hello there'])

    await vi.advanceTimersByTimeAsync(1000)
    expect(rows()).toEqual(['hello there', 'Waiting for hooks: memory, guard.sh'])
    await end(guard)
    expect(rows()).toEqual(['hello there', 'Waiting for hook: memory'])
  })

  it('keeps the prompt after its hooks until pi draws the message', async () => {
    const { ctx, runner, end, rows } = setup()
    const previews = new PromptPreviews()
    const prompt = previews.begin(ctx, 'hello', runner)
    void prompt.runner(memory, {}, 1000)
    previews.messageDrawn(ctx) // another message, drawn while the hook still runs
    expect(rows()).toEqual(['hello'])
    await end(memory)
    prompt.finish(ALLOWED)
    expect(rows()).toEqual(['hello'])
    previews.messageDrawn(ctx)
    expect(rows()).toEqual([])
  })

  it('drops a prompt pi never draws', async () => {
    const { ctx, runner, end, rows } = setup()
    const prompt = new PromptPreviews().begin(ctx, 'hello', runner)
    void prompt.runner(memory, {}, 1000)
    await end(memory)
    prompt.finish(ALLOWED)
    await vi.advanceTimersByTimeAsync(1000)
    expect(rows()).toEqual([])
  })

  it('keeps the prompt as long as pi works towards drawing it, such as compacting first', async () => {
    const { ctx, pi, runner, end, rows } = setup()
    const previews = new PromptPreviews()
    const prompt = previews.begin(ctx, 'hello', runner)
    void prompt.runner(memory, {}, 1000)
    await end(memory)
    prompt.finish(ALLOWED)
    pi.idle = false
    await vi.advanceTimersByTimeAsync(30_000)
    expect(rows()).toEqual(['hello'])
    previews.messageDrawn(ctx)
    expect(rows()).toEqual([])
  })

  it.each([
    ['leaves a prompt typed mid-stream to the pending list of pi', false, []],
    ['keeps one whose run ended while the hook ran', true, ['hello']],
  ])('%s', async (_name, idle, expected) => {
    const { ctx, pi, runner, end, rows } = setup()
    pi.idle = idle
    const prompt = new PromptPreviews().begin(ctx, 'hello', runner)
    void prompt.runner(memory, {}, 1000)
    await end(memory)
    prompt.finish({ blocked: false, midStream: true })
    expect(rows()).toEqual(expected)
  })

  it('clears the screen when the session ends', () => {
    const { ctx, runner, rows } = setup()
    const previews = new PromptPreviews()
    void previews.begin(ctx, 'hello', runner).runner(memory, {}, 1000)
    previews.dispose(ctx)
    expect(rows()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps two waiting prompts apart', async () => {
    const { ctx, runner, end, rows } = setup()
    const previews = new PromptPreviews()
    const first = previews.begin(ctx, 'first', runner)
    void first.runner(memory, {}, 1000)
    const second = previews.begin(ctx, 'second', runner)
    void second.runner(guard, {}, 1000)
    expect(rows()).toEqual(['first', 'second'])
    await end(guard)
    second.finish({ blocked: true, midStream: false })
    expect(rows()).toEqual(['first'])
  })

  it('cuts a long paste short', () => {
    const { ctx, runner, rows } = setup()
    const text = Array.from({ length: 50 }, (_, i) => `- line ${i}`).join('\n')
    void new PromptPreviews().begin(ctx, text, runner).runner(memory, {}, 1000)
    expect(rows()).toHaveLength(10) // a blank top row, nine lines, and the ellipsis
    expect(rows().at(-1)).toBe('…')
  })

  it.each([
    ['a background hook', 'tui', { command: 'log.sh', async: true }],
    ['a session without a terminal', 'rpc', memory],
  ])('shows nothing for %s', (_name, mode, hook) => {
    const { ctx, runner, rows } = setup(mode)
    void new PromptPreviews().begin(ctx, 'hello', runner).runner(hook, {}, 1000)
    expect(rows()).toEqual([])
  })

  it('survives a session replaced while a hook runs', async () => {
    const { ctx, runner, end } = setup()
    const prompt = new PromptPreviews().begin(ctx, 'hello', runner)
    const run = prompt.runner(memory, {}, 1000)
    ctx.ui.setWidget = () => {
      throw new Error('stale')
    }
    await vi.advanceTimersByTimeAsync(1000)
    await end(memory)
    await expect(run).resolves.toEqual(OK)
    expect(() => prompt.finish(ALLOWED)).not.toThrow()
  })
})

describe('hook names', () => {
  it('uses the owner, else what the hook runs, cut to one short line', () => {
    expect(hookLabel({ command: 'x', origin: 'skill:deploy' })).toBe('deploy')
    expect(hookLabel({ command: 'a\n  b' })).toBe('a b')
    expect(hookLabel({ command: 'node', args: ['guard.mjs'] })).toBe('node guard.mjs')
    expect(hookLabel({ command: 'x'.repeat(100) })).toHaveLength(60)
  })
  it('names an owner once however many of its hooks run', () => {
    expect(waitingLine([memory, { ...memory, command: 'other' }])).toBe('Waiting for hook: memory')
    expect(waitingLine([])).toBeUndefined()
  })
})
