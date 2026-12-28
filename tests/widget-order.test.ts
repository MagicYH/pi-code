import { afterEach, describe, expect, it } from 'vitest'

import { setOrderedWidget } from '../extensions/internal/widget-order.ts'

/** Stacks widgets as pi does: setting one takes it out and adds it at the bottom. */
function screen() {
  const stack = new Map<string, unknown>()
  const setWidget = (key: string, content: unknown) => {
    stack.delete(key)
    if (content !== undefined) stack.set(key, content)
  }
  return { ui: { setWidget } as never, stack }
}

const { ui, stack } = screen()
const keys = ['plan-todos', 'todos', 'subagents', 'round-time'] as const

afterEach(() => {
  for (const key of keys) setOrderedWidget(ui, key, undefined)
})

describe('setOrderedWidget', () => {
  it('keeps the order whichever widget appears first or is refreshed', () => {
    for (const key of [...keys].reverse()) setOrderedWidget(ui, key, [key])
    expect([...stack.keys()]).toEqual(keys)
    setOrderedWidget(ui, 'subagents', ['refreshed'])
    expect([...stack]).toEqual([
      ['plan-todos', ['plan-todos']],
      ['todos', ['todos']],
      ['subagents', ['refreshed']],
      ['round-time', ['round-time']],
    ])
  })

  it('does not bring back a widget that was taken down', () => {
    setOrderedWidget(ui, 'round-time', ['time'])
    setOrderedWidget(ui, 'subagents', ['runs'])
    setOrderedWidget(ui, 'round-time', undefined)
    setOrderedWidget(ui, 'todos', ['todos'])
    expect([...stack.keys()]).toEqual(['todos', 'subagents'])
  })
})
