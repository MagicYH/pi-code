/**
 * Forks (docs/wiki/subagents/fork-design.md): the copy of the main conversation, and what the
 * extension does inside a fork. tests/subagent-resume.test.ts runs them through the tool, and
 * tests/e2e/fork.test.ts with real pi.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordedParameters } from '../extensions/internal/fork-child.ts'
import { addPromptSection } from '../extensions/internal/prompt-options.ts'
import { cloneSession, forkHasTask, forkOrigin, isForkAgent } from '../extensions/subagent/fork.ts'
import { registerForkChild } from '../extensions/subagent/fork-child.ts'

type Entry = Record<string, unknown> & { message?: { role: string; toolCallId?: string; content?: Array<{ text: string }> } }

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-fork-'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

const call = (id: string, name = 'subagent') => ({ type: 'toolCall', id, name, arguments: {} })
const message = (id: string, message: Record<string, unknown>) => ({ type: 'message', id, parentId: null, timestamp: '', message })
const source = (branch: unknown[], file: string | undefined = '/s/main.jsonl') => ({ getBranch: () => branch, getHeader: () => ({ type: 'session', version: 3 }), getSessionId: () => 'main', getSessionFile: () => file }) as unknown as Parameters<typeof cloneSession>[0]
const target = (over: Record<string, unknown> = {}) => ({ dir, cwd: '/work', sessionId: 'sess', runId: 'sa-1', toolCallId: 'c2', tools: ['read'], ...over })

function clone(...args: Parameters<typeof cloneSession>): { file: string; entries: Entry[] } {
  const copy = cloneSession(...args)
  if ('error' in copy) throw new Error(copy.error)
  const entries = fs
    .readFileSync(copy.file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Entry)
  return { file: copy.file, entries }
}

describe('cloneSession', () => {
  const branch = [message('u', { role: 'user', content: 'hi' }), message('a', { role: 'assistant', content: [call('c1', 'bash'), call('c2'), call('c3', 'read')] }), message('r', { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [] })]

  it('keeps every entry, answers each open call once and ends with where it is from', () => {
    const { file, entries } = clone(source(branch), target())
    expect(entries[0]).toMatchObject({ type: 'session', version: 3, id: 'sess', cwd: '/work', parentSession: '/s/main.jsonl' })
    expect(entries.slice(1, 4)).toEqual(branch)
    expect(entries.slice(4, 6).map((entry) => entry.message?.toolCallId)).toEqual(['c2', 'c3'])
    expect(entries[4].message?.content?.[0].text).toContain('You are the fork this call started')
    expect(entries[5].message?.content?.[0].text).toContain('Its result went to the main agent')
    // One chain, from the copied leaf on.
    expect(entries.slice(4).map((entry) => entry.parentId)).toEqual(['r', entries[4].id, entries[5].id])
    expect(forkOrigin(entries)).toEqual({ v: 1, runId: 'sa-1', parentSessionId: 'main', parentSession: '/s/main.jsonl', parentEntryId: 'r', tools: ['read'] })
    expect(forkHasTask(file)).toBe(false)
    fs.appendFileSync(file, `${JSON.stringify(message('t', { role: 'user', content: 'task' }))}\n`)
    expect(forkHasTask(file)).toBe(true)
  })

  it('names a session without a file by its id alone', () => {
    const { entries } = clone({ ...source(branch), getSessionFile: () => undefined }, target())
    expect(entries[0]).not.toHaveProperty('parentSession')
    expect(forkOrigin(entries)).toMatchObject({ parentSessionId: 'main' })
  })

  it('takes the last marker, and only a well-formed one', () => {
    const inner = clone(source(branch), target())
    const outer = clone(source(inner.entries.slice(1)), target({ sessionId: 'sess2', runId: 'sa-2' }))
    expect(forkOrigin(outer.entries)?.runId).toBe('sa-2')
    expect(forkOrigin(branch)).toBeUndefined()
    expect(forkOrigin([{ type: 'custom', customType: 'subagent-fork', data: {} }])).toBeUndefined()
  })

  it('says why it could not copy', () => {
    expect(cloneSession(source([]), target())).toEqual({ error: expect.stringContaining('no conversation') })
    expect(cloneSession(source(branch), target({ dir: path.join(dir, 'missing') }))).toEqual({ error: expect.stringContaining('could not be copied') })
  })

  it('is what the bundled agent does, not a user agent of that name', () => {
    expect(isForkAgent({ name: 'fork', source: 'builtin' })).toBe(true)
    expect(isForkAgent({ name: 'fork', source: 'user' })).toBe(false)
  })
})

describe('inside a fork', () => {
  type Handler = (event: Record<string, unknown>, ctx: unknown) => Record<string, unknown> | undefined

  function child(branch: unknown[], active: string[] = []) {
    const tools = new Map<string, { execute: () => Promise<{ content: Array<{ text: string }> }> }>()
    const handlers = new Map<string, Handler>()
    const setActiveTools = vi.fn()
    registerForkChild({ registerTool: (tool: { name: string; execute: () => Promise<{ content: Array<{ text: string }> }> }) => tools.set(tool.name, tool), on: (name: string, fn: Handler) => handlers.set(name, fn), getActiveTools: () => active, setActiveTools } as never)
    const emit = (name: string, event: Record<string, unknown>) => handlers.get(name)?.(event, { sessionManager: { getBranch: () => branch } })
    return { tools, emit, setActiveTools }
  }
  const system = (fields: Record<string, unknown>) => message('s', { role: 'system', ...fields })
  const origin = (data: Record<string, unknown>) => ({ type: 'custom', customType: 'subagent-fork', data: { parentSessionId: 'main', ...data } })

  it('declares the subagent tools and refuses to run them', async () => {
    const { tools } = child([])
    expect([...tools.keys()]).toEqual(['subagent', 'subagent_message'])
    for (const tool of tools.values()) expect((await tool.execute()).content[0].text).toContain('you are a fork')
  })

  it('keeps the system prompt its session recorded, whatever would go into it now', () => {
    const branch = [system({ sections: { preamble: 'You are pi', rules: '<rules>\nold\n</rules>', gone: '<gone>\nx\n</gone>' } }), system({ sections: { rules: '<rules>\nnew\n</rules>', gone: null } }), origin({ tools: ['read'] })]
    const { emit, setActiveTools } = child(branch, ['read', 'bash'])
    const options = { sections: { rules: 'other', extra: 'added here' } as Record<string, string>, customPrompt: undefined as string | undefined }
    emit('before_agent_start', { systemPromptOptions: options })
    expect(options).toEqual({ customPrompt: 'You are pi', sections: { rules: 'new' } })
    expect(setActiveTools).toHaveBeenCalledWith(['read'])
  })

  it('leaves the prompt alone when the session recorded none', () => {
    const { emit, setActiveTools } = child([origin({})], ['read'])
    const options = { sections: { rules: 'r' } }
    emit('before_agent_start', { systemPromptOptions: options })
    emit('before_agent_start', {})
    expect(options).toEqual({ sections: { rules: 'r' } })
    expect(setActiveTools).not.toHaveBeenCalled()
  })

  it("sends the main session's cache key where a request has one", () => {
    const { emit } = child([origin({ parentSessionId: 'm'.repeat(70) })])
    expect(emit('before_provider_request', { payload: { model: 'x', prompt_cache_key: 'own' } })).toEqual({ model: 'x', prompt_cache_key: 'm'.repeat(64) })
    expect(emit('before_provider_request', { payload: { model: 'x' } })).toBeUndefined()
    expect(child([]).emit('before_provider_request', { payload: { prompt_cache_key: 'own' } })).toBeUndefined()
  })

  it('adds nothing to the prompt from other extensions', () => {
    const sections: Record<string, string> = {}
    const event = {
      get systemPrompt(): string {
        return JSON.stringify(sections)
      },
      systemPromptOptions: { sections },
    } as never
    vi.stubEnv('PI_CODE_SUBAGENT', '1')
    expect(addPromptSection(event, 'mine', 'text')).toBe(true)
    expect(sections).toEqual({ mine: 'text' })
    vi.stubEnv('PI_CODE_SUBAGENT_FORK', '1')
    // Reported as added, or the caller would put it in some other way.
    expect(addPromptSection(event, 'other', 'text')).toBe(true)
    expect(sections).toEqual({ mine: 'text' })
  })

  it('finds the last declaration of a tool', () => {
    const branch = [
      system({ toolsAdded: [{ name: 'bash', parameters: { v: 1 } }] }),
      system({
        toolsAdded: [
          { name: 'read', parameters: {} },
          { name: 'bash', parameters: { v: 2 } },
        ],
      }),
      system({}),
    ]
    expect(recordedParameters(branch, 'bash')).toEqual({ v: 2 })
    expect(recordedParameters(branch, 'edit')).toBeUndefined()
  })
})
