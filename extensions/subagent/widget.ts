/**
 * The subagents widget as a TUI component, so a click on it can show every run instead
 * of the first few (as its shortcut does). pi routes mouse events to components only in
 * its fullscreen mode; in regular mode the terminal owns the mouse, so the widget offers
 * only the shortcut there.
 */

import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from '@earendil-works/pi-tui'
import * as piTui from '@earendil-works/pi-tui'

import type { WidgetView } from './registry-text.ts'

/** Whether clicks reach the widget: pi's fullscreen renderer (TuiAltScreen) captures the
 * mouse and routes it to components. Older pi has no such renderer. */
export function mouseReachesWidgets(tui: TUI): boolean {
  const altScreen = (piTui as Record<string, unknown>).TuiAltScreen
  return typeof altScreen === 'function' && tui instanceof altScreen
}

/** The rows an expanded widget may list: half the terminal, never fewer than collapsed. */
export function expandedMax(rows: number, collapsedMax: number): number {
  return Math.max(collapsedMax, Math.floor(rows / 2) - 2)
}

/** The widget for one set of runs. `lines` builds its text for a view (the expanded
 * state is the caller's); `toggle` shows more or fewer runs and is false when there is
 * nothing to toggle. */
export function subagentWidget(tui: TUI, lines: (view: Omit<WidgetView, 'expanded'>) => string[], toggle: () => boolean, collapsedMax: number): Component {
  return {
    render(width: number): string[] {
      const view = { clickable: mouseReachesWidgets(tui), expandedMax: expandedMax(tui.terminal.rows, collapsedMax) }
      // Padded like the plain string widgets pi draws (one column each side).
      return lines(view).flatMap((line) => [...new piTui.Text(line, 1, 0).render(width)])
    },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      if (event.type !== 'click' || event.button !== 'left') return undefined
      return toggle() ? { handled: true } : undefined
    },
    invalidate(): void {},
  }
}
