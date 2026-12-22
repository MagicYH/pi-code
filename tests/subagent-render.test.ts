import type { Message } from '@earendil-works/pi-ai'
import type { Theme } from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'

import subagentExtension, { formatTokens, getFinalOutput } from '../extensions/subagent/index.ts'

/** Identity theme: renderers concatenate the returned strings verbatim, so output is plain text. */
const theme = { fg: (_role: string, s: string) => s, bold: (s: string) => s } as unknown as Theme

type Rendered = Component & { render: (width: number) => string[] }
/** Wide enough that Text never word-wraps; render pads each line to the width, so strip that padding. */
const str = (c: Component): string =>
  (c as Rendered)
    .render(200)
    .map((line) => line.trimEnd())
    .join('\n')

type ToolShape = {
  name: string
  renderCall: (args: Record<string, unknown>, theme: Theme) => Component
  renderResult: (result: unknown, opts: { expanded: boolean }, theme: Theme) => Component
}

const getTool = (name: string): ToolShape => {
  let tool: ToolShape | undefined
  subagentExtension({
    registerTool: (t: ToolShape) => {
      if (t.name === name) tool = t
    },
    registerCommand: () => {},
    registerShortcut: () => {},
    on: () => {},
    events: { on: () => () => {}, emit: () => {} },
  } as never)
  if (!tool) throw new Error(`${name} tool was not registered`)
  return tool
}

const assistant = (...content: unknown[]): Message => ({ role: 'assistant', content }) as unknown as Message
const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] }) as unknown as Message
const textPart = (text: string) => ({ type: 'text', text })
const toolCallPart = (name: string, args: Record<string, unknown>) => ({ type: 'toolCall', name, arguments: args })

describe('formatTokens', () => {
  // Spec: <1000 raw, <10000 one decimal k, <1000000 rounded k, else one decimal M.
  it('renders sub-thousand counts verbatim', () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(999)).toBe('999')
  })

  it('switches to one-decimal thousands at 1000', () => {
    expect(formatTokens(1000)).toBe('1.0k')
    expect(formatTokens(1500)).toBe('1.5k')
    expect(formatTokens(9999)).toBe('10.0k')
  })

  it('switches to rounded thousands at 10000', () => {
    expect(formatTokens(10000)).toBe('10k')
    expect(formatTokens(999999)).toBe('1000k')
  })

  it('switches to one-decimal millions at 1000000', () => {
    expect(formatTokens(1000000)).toBe('1.0M')
    expect(formatTokens(2500000)).toBe('2.5M')
  })
})

describe('getFinalOutput', () => {
  it('joins every text part of the last assistant message', () => {
    // The whole final message, not just the first part; this matches the background parser.
    const messages = [assistant(textPart('early')), user('ignored'), assistant(toolCallPart('bash', {}), textPart('first'), textPart('second'))]
    expect(getFinalOutput(messages)).toBe('first\nsecond')
  })

  it('falls back to an earlier assistant message when the last one has no text part', () => {
    const messages = [assistant(textPart('early')), assistant(toolCallPart('bash', {}))]
    expect(getFinalOutput(messages)).toBe('early')
  })

  it('returns an empty string when there is no assistant message', () => {
    expect(getFinalOutput([user('hi')])).toBe('')
    expect(getFinalOutput([])).toBe('')
  })
})

describe('subagent renderCall', () => {
  const call = (args: Record<string, unknown>): string => str(getTool('subagent').renderCall(args, theme))

  it('shows a status call, with the run it names', () => {
    expect(call({ status: true })).toBe('subagent status')
    expect(call({ status: 'scout-1' })).toBe('subagent status scout-1')
  })

  it('shows a cancel call', () => {
    expect(call({ cancel: 'all' })).toBe('subagent cancel all')
  })

  it('shows a single launch with its name and a task preview cut at 60 characters', () => {
    expect(call({ agent: 'scout', name: 'auth', task: 'x'.repeat(70) })).toBe(`subagent scout (auth)\n  ${'x'.repeat(60)}...`)
    expect(call({ agent: 'scout', task: 'short' })).toBe('subagent scout\n  short')
  })

  it('falls back to the resumed run, then an ellipsis, when there is no agent', () => {
    expect(call({ resume: 'sa-1' })).toBe('subagent sa-1')
    expect(call({})).toBe('subagent ...')
  })

  it('lists the first three tasks of a batch and counts the rest', () => {
    const tasks = Array.from({ length: 5 }, (_, index) => ({ agent: `a${index}`, task: `t${index}` }))
    expect(call({ tasks })).toBe('subagent 5 in background\n  a0 t0\n  a1 t1\n  a2 t2\n  ... +2 more')
    expect(call({ tasks: tasks.slice(0, 1) })).toBe('subagent 1 in background\n  a0 t0')
  })
})

describe('subagent_message renderCall', () => {
  const call = (args: Record<string, unknown>): string => str(getTool('subagent_message').renderCall(args, theme))

  it('shows the target and a message preview, naming a non-default delivery', () => {
    expect(call({ to: 'auth', message: 'use OAuth' })).toBe('message auth\n  use OAuth')
    expect(call({ to: 'auth', message: 'stop', delivery: 'auto' })).toBe('message auth\n  stop')
    expect(call({ to: 'auth', message: 'y'.repeat(61), delivery: 'interrupt' })).toBe(`message auth [interrupt]\n  ${'y'.repeat(60)}...`)
  })
})

describe('renderResult', () => {
  it('renders the text part of either tool, and a marker when there is none', () => {
    for (const name of ['subagent', 'subagent_message']) {
      const tool = getTool(name)
      expect(str(tool.renderResult({ content: [{ type: 'text', text: 'Started sa-1' }] }, { expanded: false }, theme))).toBe('Started sa-1')
      expect(str(tool.renderResult({ content: [] }, { expanded: false }, theme))).toBe('(no output)')
    }
  })
})
