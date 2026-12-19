/**
 * Whether the compaction now running was started by the idle-compaction extension.
 *
 * pi offers extensions only its manual compaction path (`ctx.compact()`), so an idle
 * compaction reaches `session_before_compact` and `session_compact` with reason
 * `manual`. The hooks extension reads this flag to report it to Claude's PreCompact and
 * PostCompact hooks as `auto` rather than as a `/compact` the user typed. A shared slot,
 * because each extension entry is loaded through its own module graph (see shared-slot).
 */

import { sharedSlot } from './shared-slot.ts'

const activeSlot = sharedSlot<boolean>('idle-compaction-active')

/** Set by the idle-compaction extension around its `ctx.compact()` call. */
export function setIdleCompactionActive(active: boolean): void {
  activeSlot.set(active || undefined)
}

/** True while an idle compaction is running. */
export function idleCompactionActive(): boolean {
  return activeSlot.get() === true
}
