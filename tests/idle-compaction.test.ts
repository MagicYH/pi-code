import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import idleCompactionExtension, { compactedNotice, DEFAULT_IDLE_MINUTES, DEFAULT_MIN_PERCENT, formatIdle, type IdleCompactionConfig, type IdleState, idleCheck, resolveIdleCompactionConfig } from '../extensions/idle-compaction.ts'
import { setBackgroundAgentCounter } from '../extensions/internal/background-agents.ts'
import { idleCompactionActive, setIdleCompactionActive } from '../extensions/internal/idle-compaction-state.ts'
import { removeTempRoot } from './temp-root.ts'

const root = mkdtempSync(join(tmpdir(), 'pi-code-idle-compaction-'))
afterAll(() => removeTempRoot(root))
let dirCount = 0

/** A fresh agent dir with the given settings.json, and a project dir beside it. */
function agentDir(settings: Record<string, unknown> = {}): { agent: string; project: string } {
  const base = join(root, String(dirCount++))
  const agent = join(base, 'agent')
  const project = join(base, 'project')
  mkdirSync(agent, { recursive: true })
  mkdirSync(project)
  writeFileSync(join(agent, 'settings.json'), JSON.stringify(settings))
  process.env.PI_CODING_AGENT_DIR = agent
  return { agent, project }
}

describe('resolveIdleCompactionConfig', () => {
  const resolve = (env: Record<string, string> = {}, settings: Record<string, unknown> = {}, piCompactionEnabled = true) => {
    const warnings: string[] = []
    const config = resolveIdleCompactionConfig({ env, setting: (key) => settings[key], piCompactionEnabled }, (message) => warnings.push(message))
    return { config, warnings }
  }

  it('is on by default: 30 minutes idle, half the context window', () => {
    expect(resolve().config).toEqual({ enabled: true, idleMs: DEFAULT_IDLE_MINUTES * 60_000, minPercent: DEFAULT_MIN_PERCENT })
    expect(DEFAULT_IDLE_MINUTES).toBe(30)
    expect(DEFAULT_MIN_PERCENT).toBe(50)
  })

  it('reads piCode settings, and the environment over them', () => {
    const settings = { idleCompaction: 'on', idleCompactionMinutes: 10, idleCompactionMinPercent: 70 }
    expect(resolve({}, settings).config).toEqual({ enabled: true, idleMs: 600_000, minPercent: 70 })
    const env = { PI_CODE_IDLE_COMPACTION_MINUTES: '0.05', PI_CODE_IDLE_COMPACTION_MIN_PERCENT: '1' }
    expect(resolve(env, settings).config).toEqual({ enabled: true, idleMs: 3000, minPercent: 1 })
  })

  it.each([
    ['the switch is off in settings', {}, { idleCompaction: 'off' }],
    ['the switch is false in settings', {}, { idleCompaction: false }],
    ['the environment turns it off', { PI_CODE_IDLE_COMPACTION: 'OFF' }, { idleCompaction: 'on' }],
    ['the idle time is zero', { PI_CODE_IDLE_COMPACTION_MINUTES: '0' }, {}],
    ['the idle time is negative', {}, { idleCompactionMinutes: -5 }],
  ])('is off when %s', (_name, env: Record<string, string>, settings: Record<string, unknown>) => {
    const { config, warnings } = resolve(env, settings)
    expect(config.enabled).toBe(false)
    expect(warnings).toEqual([])
  })

  it("is off when pi's own automatic compaction is off", () => {
    expect(resolve({}, {}, false).config.enabled).toBe(false)
  })

  it('warns about a value that does not parse and falls back', () => {
    const { config, warnings } = resolve({ PI_CODE_IDLE_COMPACTION: 'maybe', PI_CODE_IDLE_COMPACTION_MIN_PERCENT: '150' }, { idleCompactionMinutes: 'soon', idleCompactionMinPercent: 0 })
    expect(config).toEqual({ enabled: true, idleMs: 30 * 60_000, minPercent: 50 })
    expect(warnings).toEqual([
      'pi-code: ignoring PI_CODE_IDLE_COMPACTION="maybe": not a valid value',
      `pi-code: ignoring piCode.idleCompactionMinutes="soon" in pi's settings.json: not a valid value`,
      'pi-code: ignoring PI_CODE_IDLE_COMPACTION_MIN_PERCENT="150": not a valid value',
      `pi-code: ignoring piCode.idleCompactionMinPercent=0 in pi's settings.json: not a valid value`,
    ])
  })

  it('ignores an empty environment variable without a warning', () => {
    const { config, warnings } = resolve({ PI_CODE_IDLE_COMPACTION_MINUTES: ' ' }, { idleCompactionMinutes: 5 })
    expect(config.idleMs).toBe(300_000)
    expect(warnings).toEqual([])
  })
})

describe('idleCheck', () => {
  const config: IdleCompactionConfig = { enabled: true, idleMs: 1000, minPercent: 50 }
  const ready: IdleState = { idle: true, pendingMessages: false, backgroundAgents: 0, usage: { tokens: 60_000, percent: 60 }, keepRecentTokens: 20_000, endsInCompaction: false }

  it('compacts an idle session with a large context', () => {
    expect(idleCheck(ready, config)).toBe('compact')
    expect(idleCheck({ ...ready, usage: { tokens: 50_000, percent: 50 } }, config)).toBe('compact')
  })

  it.each([
    ['a run is active', { idle: false }],
    ['messages are queued', { pendingMessages: true }],
    ['a background subagent runs', { backgroundAgents: 1 }],
  ])('waits while %s', (_name, change: Partial<IdleState>) => {
    expect(idleCheck({ ...ready, ...change }, config)).toBe('busy')
  })

  it.each([
    ['the context is below the minimum', { usage: { tokens: 49_000, percent: 49 } }],
    ['the context size is unknown', { usage: { tokens: null, percent: null } }],
    ['there is no usage at all', { usage: undefined }],
    ['the context is no larger than what compaction keeps', { keepRecentTokens: 60_000 }],
    ['the branch already ends in a compaction', { endsInCompaction: true }],
  ])('skips when %s', (_name, change: Partial<IdleState>) => {
    expect(idleCheck({ ...ready, ...change }, config)).toBe('skip')
  })
})

describe('notice text', () => {
  it('formats the idle time in seconds below a minute, else in minutes', () => {
    expect(formatIdle(3_200)).toBe('3 s')
    expect(formatIdle(59_400)).toBe('59 s')
    expect(formatIdle(60_000)).toBe('1 min')
    expect(formatIdle(31.6 * 60_000)).toBe('32 min')
  })

  it('names the tokens before and, when pi estimates it, after', () => {
    expect(compactedNotice({ tokensBefore: 61_234, estimatedTokensAfter: 9_876 }, 1_800_000)).toBe('Compacted while idle (61,234 → 9,876 tokens, idle 30 min)')
    expect(compactedNotice({ tokensBefore: 61_234 }, 5_000)).toBe('Compacted while idle (61,234 tokens, idle 5 s)')
  })
})

type Handler = (event: unknown, ctx: unknown) => unknown
type CompactOptions = { onComplete?: (result: { tokensBefore: number; estimatedTokensAfter?: number }) => void; onError?: (error: Error) => void }

/** The extension wired to a stub pi, with a TUI context whose state each test sets. */
function drive(options: { mode?: string; settings?: Record<string, unknown> } = {}) {
  const { project } = agentDir(options.settings ?? { piCode: { idleCompactionMinutes: 1 } })
  const handlers = new Map<string, Handler>()
  idleCompactionExtension({ on: (name: string, fn: Handler) => handlers.set(name, fn) } as never)
  const state = { idle: true, pending: false, usage: { tokens: 60_000, percent: 60 } as { tokens: number | null; percent: number | null } | undefined, branch: [{ type: 'message' }] as Array<{ type: string }> }
  const notes: Array<{ message: string; level: string }> = []
  const compactions: CompactOptions[] = []
  let keyListener: (() => unknown) | undefined
  const ctx = {
    mode: options.mode ?? 'tui',
    cwd: project,
    model: undefined,
    isProjectTrusted: () => false,
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pending,
    getContextUsage: () => (state.usage ? { ...state.usage, contextWindow: 100_000 } : undefined),
    sessionManager: { getBranch: () => state.branch },
    compact: (opts: CompactOptions) => {
      compactions.push(opts)
    },
    ui: {
      notify: (message: string, level: string) => notes.push({ message, level }),
      onTerminalInput: (listener: () => unknown) => {
        keyListener = listener
        return () => {
          keyListener = undefined
        }
      },
    },
  }
  const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event, ctx)
  return {
    state,
    notes,
    compactions,
    emit,
    start: () => emit('session_start', { reason: 'startup' }),
    settled: () => emit('agent_settled', { aborted: false }),
    key: () => keyListener?.(),
    listening: () => keyListener !== undefined,
  }
}

describe('idle compaction extension', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    setBackgroundAgentCounter(undefined)
    setIdleCompactionActive(false)
  })

  it('compacts once the session has been idle long enough, and says so', async () => {
    const pi = drive()
    pi.start()
    pi.settled()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(pi.compactions).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(pi.compactions).toHaveLength(1)
    expect(idleCompactionActive()).toBe(true)

    pi.compactions[0].onComplete?.({ tokensBefore: 60_000, estimatedTokensAfter: 8_000 })
    expect(idleCompactionActive()).toBe(false)
    expect(pi.notes).toEqual([{ message: 'Compacted while idle (60,000 → 8,000 tokens, idle 1 min)', level: 'info' }])
  })

  it('compacts at most once per idle period', async () => {
    const pi = drive()
    pi.start()
    pi.settled()
    await vi.advanceTimersByTimeAsync(60_000)
    pi.compactions[0].onComplete?.({ tokensBefore: 60_000 })
    pi.emit('session_compact', { reason: 'manual' })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(pi.compactions).toHaveLength(1)

    // The next run arms it again.
    pi.settled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(pi.compactions).toHaveLength(2)
  })

  it('restarts the timer on every key pressed, so a draft keeps it from firing', async () => {
    const pi = drive()
    pi.start()
    pi.settled()
    expect(pi.listening()).toBe(true)
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(50_000)
      pi.key()
    }
    expect(pi.compactions).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(pi.compactions).toHaveLength(1)
  })

  it('does not start a timer on a key pressed while disarmed', async () => {
    const pi = drive()
    pi.start()
    pi.key()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(pi.compactions).toHaveLength(0)
  })

  it.each(['input', 'agent_start'])('is disarmed by %s', async (event) => {
    const pi = drive()
    pi.start()
    pi.settled()
    pi.emit(event)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(pi.compactions).toHaveLength(0)
  })

  it('is disarmed by a compaction pi ran itself', async () => {
    const pi = drive()
    pi.start()
    pi.settled()
    pi.emit('session_compact', { reason: 'threshold' })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(pi.compactions).toHaveLength(0)
  })

  it('waits another interval while a subagent runs or messages are queued', async () => {
    const pi = drive()
    let running = 1
    setBackgroundAgentCounter(() => running)
    pi.start()
    pi.settled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(pi.compactions).toHaveLength(0)
    running = 0
    pi.state.pending = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect(pi.compactions).toHaveLength(0)
    pi.state.pending = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(pi.compactions).toHaveLength(1)
  })

  it('does nothing until the next run when the context is small', async () => {
    const pi = drive()
    pi.start()
    pi.settled()
    pi.state.usage = { tokens: 30_000, percent: 30 }
    await vi.advanceTimersByTimeAsync(60_000)
    pi.state.usage = { tokens: 90_000, percent: 90 }
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(pi.compactions).toHaveLength(0)
  })

  it('does not compact a branch that already ends in a compaction', async () => {
    const pi = drive()
    pi.start()
    pi.state.branch = [{ type: 'message' }, { type: 'compaction' }]
    pi.settled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(pi.compactions).toHaveLength(0)
  })

  it('clears the flag on an error and leaves the message to pi', async () => {
    const pi = drive()
    pi.start()
    pi.settled()
    await vi.advanceTimersByTimeAsync(60_000)
    pi.compactions[0].onError?.(new Error('Compaction cancelled'))
    expect(idleCompactionActive()).toBe(false)
    expect(pi.notes).toEqual([])
  })

  it('ignores a settled run while its own compaction is running', async () => {
    const pi = drive()
    pi.start()
    pi.settled()
    await vi.advanceTimersByTimeAsync(60_000)
    pi.settled()
    pi.emit('session_compact', { reason: 'manual' })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(pi.compactions).toHaveLength(1)
    expect(idleCompactionActive()).toBe(true)
  })

  it('stops at shutdown: no timer, no key listener, no flag left set', async () => {
    const pi = drive()
    pi.start()
    pi.settled()
    pi.emit('session_shutdown', { reason: 'quit' })
    expect(pi.listening()).toBe(false)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(pi.compactions).toHaveLength(0)

    const busy = drive()
    busy.start()
    busy.settled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(idleCompactionActive()).toBe(true)
    busy.emit('session_shutdown', { reason: 'quit' })
    expect(idleCompactionActive()).toBe(false)
  })

  it.each([
    ['print mode', { mode: 'print' }],
    ['json mode', { mode: 'json' }],
    ['rpc mode', { mode: 'rpc' }],
    ['the switch is off', { settings: { piCode: { idleCompaction: 'off', idleCompactionMinutes: 1 } } }],
    ["pi's automatic compaction is off", { settings: { compaction: { enabled: false }, piCode: { idleCompactionMinutes: 1 } } }],
  ])('stays off in %s', async (_name, options: { mode?: string; settings?: Record<string, unknown> }) => {
    const pi = drive(options)
    pi.start()
    pi.settled()
    expect(pi.listening()).toBe(false)
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(pi.compactions).toHaveLength(0)
  })

  it('stays off in a subagent child', async () => {
    process.env.PI_CODE_SUBAGENT = '1'
    const pi = drive()
    pi.start()
    pi.settled()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(pi.compactions).toHaveLength(0)
  })

  it('does not compact a context no larger than what compaction keeps', async () => {
    const pi = drive({ settings: { compaction: { keepRecentTokens: 80_000 }, piCode: { idleCompactionMinutes: 1 } } })
    pi.start()
    pi.settled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(pi.compactions).toHaveLength(0)
  })

  it('reports a setting that does not parse once, as a warning', () => {
    const pi = drive({ settings: { piCode: { idleCompactionMinutes: 'later-than-this-test-ever-used' } } })
    pi.start()
    pi.start()
    expect(pi.notes).toEqual([{ message: `pi-code: ignoring piCode.idleCompactionMinutes="later-than-this-test-ever-used" in pi's settings.json: not a valid value`, level: 'warning' }])
  })
})
