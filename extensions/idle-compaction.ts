/**
 * Idle compaction
 *
 * pi compacts only around a model call (past the threshold, or after an overflow), so
 * the user waits for the summary when they come back from a break, and that request
 * reads the whole context again after the provider's prompt cache has expired. This
 * extension compacts an interactive session once it has been idle for a while with a
 * large context, so the next prompt starts from a short one. Design:
 * docs/wiki/design/idle-compaction.md.
 *
 * Only the interactive TUI's parent session: `-p` and `--mode json` exit when the run
 * ends, an RPC client owns its session's lifecycle, and an idle subagent child is closed
 * and rebuilt from its session file anyway.
 *
 * Lifecycle: a settled run arms a timer; a key pressed in the terminal restarts it (a
 * draft in the editor means the user is still there); a submitted prompt, a new run, or
 * another compaction disarms it. When the timer fires, the session must be idle with
 * nothing queued and no background subagent running (otherwise it waits another full
 * interval), and its context must be known and at least the minimum share of the
 * window and larger than what compaction keeps (otherwise nothing happens until the
 * next run). At most one idle compaction runs per idle period: a compaction is not an
 * agent run, so no `agent_settled` arms the timer again until the user's next run.
 *
 * The compaction itself is pi's manual path (`ctx.compact()`), the only one pi offers
 * extensions: same summary prompt and settings as `/compact`, Esc cancels it, and a
 * prompt submitted meanwhile is queued by pi and sent once it ends. A process-wide flag
 * (internal/idle-compaction-state) lets the hooks extension report it as `auto`.
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { SettingsManager } from '@earendil-works/pi-coding-agent'

import { runningBackgroundAgents } from './internal/background-agents.ts'
import { setIdleCompactionActive } from './internal/idle-compaction-state.ts'
import { piCodeSetting } from './internal/pi-code-settings.ts'
import { parseNumericEnv } from './internal/values.ts'
import { warnOnce } from './internal/warn-once.ts'

export const IDLE_COMPACTION_ENV = 'PI_CODE_IDLE_COMPACTION'
export const IDLE_COMPACTION_MINUTES_ENV = 'PI_CODE_IDLE_COMPACTION_MINUTES'
export const IDLE_COMPACTION_MIN_PERCENT_ENV = 'PI_CODE_IDLE_COMPACTION_MIN_PERCENT'

export const DEFAULT_IDLE_MINUTES = 30
export const DEFAULT_MIN_PERCENT = 50
/** pi's own default for `compaction.keepRecentTokens`. */
const DEFAULT_KEEP_RECENT_TOKENS = 20_000

export interface IdleCompactionConfig {
  enabled: boolean
  idleMs: number
  minPercent: number
}

/** Where each setting comes from: the environment first, then `piCode.*` in pi's settings.json. */
export interface ConfigSources {
  env: Record<string, string | undefined>
  setting: (key: string) => unknown
  /** pi's own `compaction.enabled`: off means no automatic compaction of any kind. */
  piCompactionEnabled: boolean
}

const SWITCH: Record<string, boolean> = { on: true, off: false, true: true, false: false, '1': true, '0': false }

function switchValue(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw
  return typeof raw === 'string' ? SWITCH[raw.trim().toLowerCase()] : undefined
}

function numberValue(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined
  return typeof raw === 'string' ? parseNumericEnv(raw) : undefined
}

/** One setting: the environment variable if it parses, else the settings key if it
 * parses, else the default. A value that is set but does not parse is reported. */
function pick<T>(sources: ConfigSources, envName: string, key: string, parse: (raw: unknown) => T | undefined, fallback: T, warn: (message: string) => void): T {
  const fromEnv = sources.env[envName]
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    const parsed = parse(fromEnv)
    if (parsed !== undefined) return parsed
    warn(`pi-code: ignoring ${envName}=${JSON.stringify(fromEnv)}: not a valid value`)
  }
  const fromSettings = sources.setting(key)
  if (fromSettings !== undefined) {
    const parsed = parse(fromSettings)
    if (parsed !== undefined) return parsed
    warn(`pi-code: ignoring piCode.${key}=${JSON.stringify(fromSettings)} in pi's settings.json: not a valid value`)
  }
  return fallback
}

const percentValue = (raw: unknown): number | undefined => {
  const value = numberValue(raw)
  return value !== undefined && value >= 1 && value <= 100 ? value : undefined
}

export function resolveIdleCompactionConfig(sources: ConfigSources, warn: (message: string) => void = () => {}): IdleCompactionConfig {
  const on = pick(sources, IDLE_COMPACTION_ENV, 'idleCompaction', switchValue, true, warn)
  const minutes = pick(sources, IDLE_COMPACTION_MINUTES_ENV, 'idleCompactionMinutes', numberValue, DEFAULT_IDLE_MINUTES, warn)
  const minPercent = pick(sources, IDLE_COMPACTION_MIN_PERCENT_ENV, 'idleCompactionMinPercent', percentValue, DEFAULT_MIN_PERCENT, warn)
  return { enabled: on && minutes > 0 && sources.piCompactionEnabled, idleMs: Math.max(0, minutes) * 60_000, minPercent }
}

/** What the session looks like when the timer fires. */
export interface IdleState {
  idle: boolean
  pendingMessages: boolean
  backgroundAgents: number
  /** `ctx.getContextUsage()`: tokens and percent are null right after a compaction. */
  usage: { tokens: number | null; percent: number | null } | undefined
  /** pi's `compaction.keepRecentTokens` for the model: a context no larger leaves nothing to summarize. */
  keepRecentTokens: number
  /** The branch already ends in a compaction ("Already compacted"). */
  endsInCompaction: boolean
}

/** `compact` now; `busy`: the user or a subagent is working, look again after another
 * interval; `skip`: nothing worth compacting until the next run. */
export function idleCheck(state: IdleState, config: IdleCompactionConfig): 'compact' | 'busy' | 'skip' {
  if (!state.idle || state.pendingMessages || state.backgroundAgents > 0) return 'busy'
  const { tokens, percent } = state.usage ?? { tokens: null, percent: null }
  if (tokens === null || percent === null || state.endsInCompaction) return 'skip'
  return percent >= config.minPercent && tokens > state.keepRecentTokens ? 'compact' : 'skip'
}

const formatTokens = (tokens: number): string => tokens.toLocaleString('en-US')

/** "45 s", "1 min", "32 min". */
export function formatIdle(ms: number): string {
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`
}

export function compactedNotice(result: { tokensBefore: number; estimatedTokensAfter?: number }, idleMs: number): string {
  const after = result.estimatedTokensAfter === undefined ? '' : ` → ${formatTokens(result.estimatedTokensAfter)}`
  return `Compacted while idle (${formatTokens(result.tokensBefore)}${after} tokens, idle ${formatIdle(idleMs)})`
}

/** pi's compaction settings for this session, resolved the way pi resolves them
 * (global and trusted project settings, per-model overrides). */
function piCompactionSettings(ctx: ExtensionContext): { enabled: boolean; keepRecentTokens: number } {
  try {
    const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted?.() === true })
    return { enabled: settings.getCompactionEnabled(), keepRecentTokens: settings.getCompactionKeepRecentTokens(ctx.model) }
  } catch {
    return { enabled: true, keepRecentTokens: DEFAULT_KEEP_RECENT_TOKENS }
  }
}

export default function idleCompactionExtension(pi: ExtensionAPI) {
  let config: IdleCompactionConfig | undefined
  let sessionCtx: ExtensionContext | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  /** When the idle period began: the settled run's end, not the last keypress. */
  let idleSince = 0
  let compacting = false
  let stopListening: (() => void) | undefined

  const disarm = (): void => {
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  const startTimer = (): void => {
    disarm()
    if (!config) return
    timer = setTimeout(onTimer, config.idleMs)
    timer.unref?.()
  }

  const finish = (): void => {
    compacting = false
    setIdleCompactionActive(false)
  }

  function onTimer(): void {
    timer = undefined
    const ctx = sessionCtx
    if (!ctx || !config || compacting) return
    const piSettings = piCompactionSettings(ctx)
    const verdict = idleCheck(
      {
        idle: ctx.isIdle(),
        pendingMessages: ctx.hasPendingMessages(),
        backgroundAgents: runningBackgroundAgents(),
        usage: ctx.getContextUsage(),
        keepRecentTokens: piSettings.keepRecentTokens,
        endsInCompaction: ctx.sessionManager.getBranch().at(-1)?.type === 'compaction',
      },
      config,
    )
    if (verdict === 'busy') {
      startTimer()
      return
    }
    if (verdict === 'skip' || !piSettings.enabled) return
    const idleMs = Date.now() - idleSince
    compacting = true
    setIdleCompactionActive(true)
    ctx.compact({
      onComplete: (result) => {
        finish()
        ctx.ui.notify(compactedNotice(result, idleMs), 'info')
      },
      // pi shows the error or the cancel itself, as for /compact.
      onError: finish,
    })
  }

  pi.on('session_start', (_event, ctx) => {
    disarm()
    stopListening?.()
    stopListening = undefined
    sessionCtx = undefined
    config = undefined
    if (ctx.mode !== 'tui' || process.env.PI_CODE_SUBAGENT === '1') return
    const resolved = resolveIdleCompactionConfig({ env: process.env, setting: (key) => piCodeSetting(key), piCompactionEnabled: piCompactionSettings(ctx).enabled }, (message) => warnOnce(message, (text) => ctx.ui.notify(text, 'warning')))
    if (!resolved.enabled) return
    config = resolved
    sessionCtx = ctx
    // Any key restarts a running timer: someone typing a draft is not away.
    stopListening = ctx.ui.onTerminalInput?.(() => {
      if (timer) startTimer()
      return undefined
    })
  })

  pi.on('agent_settled', (_event, ctx) => {
    if (!config || compacting) return
    sessionCtx = ctx
    idleSince = Date.now()
    startTimer()
  })

  pi.on('input', () => disarm())
  pi.on('agent_start', () => disarm())

  // Any other compaction leaves the context short already.
  pi.on('session_compact', () => {
    if (!compacting) disarm()
  })

  pi.on('session_shutdown', () => {
    disarm()
    stopListening?.()
    stopListening = undefined
    sessionCtx = undefined
    config = undefined
    if (compacting) finish()
  })
}
