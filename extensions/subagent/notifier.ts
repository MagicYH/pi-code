/**
 * Batches run notices into one message per orchestrating session: the first notice
 * opens a 300 ms window, later ones extend it up to 2 s from the first, then everything
 * collected goes out together (docs/wiki/subagents/messaging-design.md §8.2). When to notify
 * is the run manager's decision; this only groups and renders.
 *
 * A question (a turn that ended with NEEDS_INPUT) is not steered into a turn the
 * orchestrator is busy with: steered in mid-task it was easy to pass over, and the
 * subagent then waited for an answer that never came. While `hold` says the owner is
 * busy, questions wait here; `release` sends the ones still unanswered, merged into one
 * message, once the orchestrator has settled.
 */

import { notificationText } from './registry-text.ts'
import type { Notice } from './run-manager.ts'
import type { Run } from './run-types.ts'

export const BATCH_WINDOW_MS = 300
export const BATCH_MAX_MS = 2000

export interface NotifierDeps {
  /** `wake`: start a turn (or steer into the running one); otherwise wait for the next. */
  deliver: (owner: string, text: string, options: { wake: boolean; followUp: boolean }) => void
  /** A summary of the owner's runs other than those reported, e.g. "2 running, 1 idle". */
  others: (owner: string, reported: ReadonlySet<string>) => string
  resumable: (run: Run) => boolean
  now: () => number
  /** Whether the owner is mid-turn, so a question must wait for release(). */
  hold: (owner: string) => boolean
  /** Whether a held question still waits for an answer: no message reached the run since,
   * and it was not stopped. */
  stillWaiting: (notice: Notice) => boolean
}

/** A turn that ended asking the orchestrator something. */
export function isQuestion(notice: Notice): boolean {
  return notice.kind === 'segment' && notice.result.needsInput !== undefined
}

export class Notifier {
  private batch: Notice[] = []
  private held: Notice[] = []
  private timer: NodeJS.Timeout | undefined
  private firstAt = 0
  private waiters: Array<() => void> = []
  private deps: NotifierDeps

  constructor(deps: NotifierDeps) {
    this.deps = deps
  }

  setDeps(deps: Partial<NotifierDeps>): void {
    this.deps = { ...this.deps, ...deps }
  }

  push(notice: Notice): void {
    this.batch.push(notice)
    const now = this.deps.now()
    if (this.timer === undefined) this.firstAt = now
    else clearTimeout(this.timer)
    const wait = Math.max(0, Math.min(BATCH_WINDOW_MS, this.firstAt + BATCH_MAX_MS - now))
    this.timer = setTimeout(() => this.flush(), wait)
    this.timer.unref()
    for (const resolve of this.waiters.splice(0)) resolve()
  }

  /** Whether notices are waiting for an owner (or any owner). */
  hasPending(owner?: string): boolean {
    return this.batch.some((notice) => owner === undefined || notice.run.ownerSessionId === owner)
  }

  /** Resolves on the next push. Callers check hasPending for their owner first: resolving
   * at once for a notice already waiting, perhaps another session's, would let a waiting
   * loop spin without ever yielding to the timer that delivers it. */
  whenPending(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  /** Send what is collected now. `followUp` queues it after the current turn, which a
   * non-interactive parent needs at agent_end to keep its run going. Questions for an
   * owner that is busy are held for release() instead. */
  flush(options: { followUp?: boolean } = {}): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    const notices = this.batch.splice(0)
    const owners = [...new Set(notices.map((notice) => notice.run.ownerSessionId))]
    for (const owner of owners) {
      let mine = notices.filter((notice) => notice.run.ownerSessionId === owner)
      if (this.deps.hold(owner)) {
        this.held.push(...mine.filter(isQuestion))
        mine = mine.filter((notice) => !isQuestion(notice))
      }
      if (mine.length > 0) this.send(owner, mine, { wake: mine.some((notice) => notice.kind !== 'user-stop'), followUp: options.followUp === true })
    }
  }

  /** Questions held for an owner (still unanswered or not). */
  heldFor(owner: string): number {
    return this.held.filter((notice) => notice.run.ownerSessionId === owner).length
  }

  /** The owner has settled: send its held questions that are still unanswered, one per
   * subagent (its latest), in one message. `wake` false attaches them to the owner's
   * next prompt instead of starting a turn (the user aborted the last one). */
  release(owner: string, options: { wake: boolean }): void {
    const mine = this.held.filter((notice) => notice.run.ownerSessionId === owner)
    if (mine.length === 0) return
    this.held = this.held.filter((notice) => notice.run.ownerSessionId !== owner)
    const latest = new Map<string, Notice>()
    for (const notice of mine) latest.set(notice.run.id, notice)
    const waiting = [...latest.values()].filter((notice) => this.deps.stillWaiting(notice))
    if (waiting.length > 0) this.send(owner, waiting, { wake: options.wake, followUp: false })
  }

  private send(owner: string, collected: Notice[], options: { wake: boolean; followUp: boolean }): void {
    // Its session was left and reopened meanwhile: the restored run tells the orchestrator,
    // which may even have answered it since.
    const notices = collected.filter((notice) => !notice.run.replaced)
    if (notices.length === 0) return
    const reported = new Set(notices.map((notice) => notice.run.id))
    const text = notificationText(notices, this.deps.others(owner, reported), this.deps.resumable)
    try {
      this.deps.deliver(owner, text, options)
    } catch {
      // The session refused it (disposed mid-switch); nothing else can take it.
    }
  }

  /** Test seam. */
  reset(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.batch = []
    this.held = []
    this.waiters = []
  }
}
