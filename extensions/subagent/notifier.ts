/**
 * Batches run notices into one message per orchestrating session: the first notice
 * opens a 300 ms window, later ones extend it up to 2 s from the first, then everything
 * collected goes out together (docs/specs/subagent-messaging.md §8.2). When to notify
 * is the run manager's decision; this only groups and renders.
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
}

export class Notifier {
  private batch: Notice[] = []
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
   * non-interactive parent needs at agent_end to keep its run going. */
  flush(options: { followUp?: boolean } = {}): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    const notices = this.batch.splice(0)
    const owners = [...new Set(notices.map((notice) => notice.run.ownerSessionId))]
    for (const owner of owners) {
      const mine = notices.filter((notice) => notice.run.ownerSessionId === owner)
      const reported = new Set(mine.map((notice) => notice.run.id))
      const text = notificationText(mine, this.deps.others(owner, reported), this.deps.resumable)
      const wake = mine.some((notice) => notice.kind !== 'user-stop')
      try {
        this.deps.deliver(owner, text, { wake, followUp: options.followUp === true })
      } catch {
        // The session refused it (disposed mid-switch); nothing else can take it.
      }
    }
  }

  /** Test seam. */
  reset(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.batch = []
    this.waiters = []
  }
}
