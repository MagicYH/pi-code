/**
 * The order of pi-code's widgets above the editor, top to bottom. pi stacks widgets in
 * the order they were last set, so one that is refreshed drops below the others. Setting
 * them through here sets again those that belong below, which keeps each in its place.
 *
 * What is shown lives in a shared slot: each extension has its own copy of this module.
 * An extension takes its widget down on session_shutdown, so none outlives its session.
 */
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import type { Component, TUI } from '@earendil-works/pi-tui'

import { sharedSlot } from './shared-slot.ts'

/** The last one sits right above the editor. */
const ORDER = ['plan-todos', 'todos', 'subagents', 'round-time'] as const

type WidgetKey = (typeof ORDER)[number]
type WidgetContent = string[] | ((tui: TUI, theme: ExtensionUIContext['theme']) => Component)

const slot = sharedSlot<Map<WidgetKey, WidgetContent>>('widgets-shown')

/** `ui.setWidget` for one of pi-code's own widgets; undefined takes it down. */
export function setOrderedWidget(ui: Pick<ExtensionUIContext, 'setWidget'>, key: WidgetKey, content: WidgetContent | undefined): void {
  const shown = slot.get() ?? new Map<WidgetKey, WidgetContent>()
  slot.set(shown)
  // The overloads of setWidget take either form, not their union.
  const set = (name: WidgetKey, value: WidgetContent | undefined): void => (typeof value === 'function' ? ui.setWidget(name, value) : ui.setWidget(name, value))
  if (content === undefined) {
    shown.delete(key)
    set(key, undefined)
    return
  }
  shown.set(key, content)
  for (const name of ORDER.slice(ORDER.indexOf(key))) if (shown.has(name)) set(name, shown.get(name))
}
