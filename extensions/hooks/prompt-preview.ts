/**
 * Shows a submitted prompt while its UserPromptSubmit hooks run. pi clears the editor at
 * once but draws the message only after every `input` handler has returned, so a slow hook
 * made the prompt look lost. Until pi draws it, the prompt stands above the editor looking
 * like the message it will become, and hooks that take long are named below it.
 */

import { type ExtensionContext, UserMessageComponent } from '@earendil-works/pi-coding-agent'
import { type Component, Text } from '@earendil-works/pi-tui'

import { hasHumanUI } from '../internal/human-ui.ts'
import { type HookCommand, isBackgroundHook } from './config.ts'
import type { HookRunner } from './runners.ts'

const WIDGET_KEY = 'prompt-preview'
/** Hooks are named once they have held the prompt this long; most finish well before. */
const SLOW_HOOK_MS = 1000
/** How long after the hooks an idle pi has to start on the prompt. One it has not started
 * on by then failed (no model, no key) or was handled elsewhere, and is never drawn. */
const HANDOVER_MS = 1000
/** A long paste must not push the conversation off the screen. */
const MAX_PROMPT_ROWS = 10
const MAX_LABEL_LENGTH = 60
/** The shell-integration marks pi puts around a message; the real message carries them. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escapes
const PROMPT_MARKS = /\x1b\]133;[A-Z]\x07/g

interface Preview {
  text: string
  /** The hooks still running. */
  waiting: readonly HookCommand[]
  slow: boolean
  hooksDone: boolean
  timer?: NodeJS.Timeout
}

export interface PreviewedPrompt {
  /** The given runner, reporting to the preview which hooks still run. */
  runner: HookRunner
  /** The hooks are done. A blocked prompt is never drawn, and pi lists one typed
   * mid-stream as pending itself; any other stays until pi draws it. */
  finish(outcome: { blocked: boolean; midStream: boolean }): void
}

/** What to call a hook on screen: the plugin, skill or agent it came from, else what it runs. */
export function hookLabel(hook: HookCommand): string {
  const owner = /^(?:plugin|skill|agent):(.+)$/.exec(hook.origin ?? '')?.[1]
  const label = (owner ?? [hook.command ?? hook.type ?? 'hook', ...(hook.args ?? [])].join(' ')).replace(/\s+/g, ' ').trim()
  return label.length > MAX_LABEL_LENGTH ? `${label.slice(0, MAX_LABEL_LENGTH - 1)}…` : label
}

/** The line naming the hooks a prompt waits for, or undefined while there is none to name. */
export function waitingLine(hooks: readonly HookCommand[]): string | undefined {
  const labels = [...new Set(hooks.map(hookLabel))]
  if (labels.length === 0) return undefined
  return `Waiting for ${labels.length === 1 ? 'hook' : 'hooks'}: ${labels.join(', ')}`
}

function previewComponent(previews: readonly Preview[], dim: (text: string) => string): Component {
  const blocks = previews.map((preview) => ({ message: new UserMessageComponent(preview.text), line: preview.slow ? waitingLine(preview.waiting) : undefined }))
  return {
    render(width: number): string[] {
      return blocks.flatMap(({ message, line }) => {
        const rows = message.render(width).map((row) => row.replace(PROMPT_MARKS, ''))
        const shown = rows.length > MAX_PROMPT_ROWS ? [...rows.slice(0, MAX_PROMPT_ROWS), ...new Text(dim('…'), 1, 0).render(width)] : rows
        return line === undefined ? shown : [...shown, ...new Text(dim(line), 1, 0).render(width)]
      })
    },
    invalidate(): void {
      for (const { message } of blocks) message.invalidate()
    },
  }
}

export class PromptPreviews {
  /** Oldest first: prompts typed while the agent works may wait side by side. */
  private previews: readonly Preview[] = []

  /** Follow one prompt through its hooks. Nothing shows without a terminal, or when no
   * hook makes the prompt wait. */
  begin(ctx: ExtensionContext, text: string, runner: HookRunner): PreviewedPrompt {
    if (!hasHumanUI(ctx) || ctx.mode !== 'tui' || text.trim() === '') return { runner, finish: () => {} }
    const preview: Preview = { text, waiting: [], slow: false, hooksDone: false }
    return {
      runner: async (hook, payload, ms) => {
        if (isBackgroundHook(hook)) return await runner(hook, payload, ms)
        this.hookStarted(ctx, preview, hook)
        try {
          return await runner(hook, payload, ms)
        } finally {
          preview.waiting = preview.waiting.filter((other) => other !== hook)
          if (preview.slow) this.render(ctx)
        }
      },
      finish: ({ blocked, midStream }) => {
        clearTimeout(preview.timer)
        if (!this.previews.includes(preview)) return
        preview.hooksDone = true
        // The run a prompt was typed into may have ended while the hooks ran.
        if (blocked || (midStream && isWorking(ctx))) this.remove(ctx, preview)
        else this.awaitMessage(ctx, preview)
      },
    }
  }

  /** pi drew a user message: the oldest prompt whose hooks are done is on screen. */
  messageDrawn(ctx: ExtensionContext): void {
    const preview = this.previews.find((candidate) => candidate.hooksDone)
    if (!preview) return
    clearTimeout(preview.timer)
    this.remove(ctx, preview)
  }

  dispose(ctx: ExtensionContext): void {
    if (this.previews.length === 0) return
    for (const preview of this.previews) clearTimeout(preview.timer)
    this.previews = []
    this.render(ctx)
  }

  /** Before pi draws the message it may still compact or wait for other extensions, for
   * any length of time; it counts as working then. */
  private awaitMessage(ctx: ExtensionContext, preview: Preview): void {
    preview.timer = unrefTimer(() => {
      if (isWorking(ctx)) this.awaitMessage(ctx, preview)
      else this.remove(ctx, preview)
    }, HANDOVER_MS)
  }

  private hookStarted(ctx: ExtensionContext, preview: Preview, hook: HookCommand): void {
    preview.waiting = [...preview.waiting, hook]
    if (this.previews.includes(preview)) return
    this.previews = [...this.previews, preview]
    preview.timer = unrefTimer(() => {
      preview.slow = true
      this.render(ctx)
    }, SLOW_HOOK_MS)
    this.render(ctx)
  }

  private remove(ctx: ExtensionContext, preview: Preview): void {
    this.previews = this.previews.filter((other) => other !== preview)
    this.render(ctx)
  }

  private render(ctx: ExtensionContext): void {
    const previews = this.previews
    try {
      ctx.ui.setWidget(WIDGET_KEY, previews.length === 0 ? undefined : (_tui, theme) => previewComponent(previews, (text) => theme.fg('dim', text)))
    } catch {
      // the session was replaced while a hook ran; its screen is gone
    }
  }
}

function isWorking(ctx: ExtensionContext): boolean {
  try {
    return !ctx.isIdle()
  } catch {
    return false // the session was replaced
  }
}

function unrefTimer(run: () => void, ms: number): NodeJS.Timeout {
  const timer = setTimeout(run, ms)
  timer.unref?.()
  return timer
}
