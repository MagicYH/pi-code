/**
 * End to end: forks, subagents that start from a copy of the main conversation
 * (docs/wiki/subagents/fork-design.md). Real pi is the main agent and the fork. The first
 * group uses the scripted model; the second a local HTTP server in place of the model API,
 * to compare the requests that really go out.
 */
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { memoryDir } from '../../extensions/memory.ts'
import { E2E_SUPPORTED, leftovers, Pi, REPO, SETTINGS, settle, subagentFiles, type Workspace, workspace } from './helpers.ts'

interface Entry {
  type: string
  id?: string
  customType?: string
  parentSession?: string
  data?: Record<string, unknown>
  message?: { role: string; content?: unknown }
}

const entriesOf = (file: string): Entry[] =>
  fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Entry)

/** The main agent's session files: those outside every subagents directory. */
function mainFiles(ws: Workspace): string[] {
  const root = path.join(ws.agentDir, 'sessions')
  if (!fs.existsSync(root)) return []
  return fs
    .readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.jsonl') && !name.split(path.sep).includes('subagents'))
    .map((name) => path.join(root, name))
}

const cleared = async (ws: Workspace): Promise<void> => expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)

const REPORT = /REPORT <<final: forked from \[FORKS the word is plum\] nested=refused todo=yes>>/

describe.skipIf(!E2E_SUPPORTED)('forks end to end with real pi', () => {
  it('starts from the whole conversation, in a session of its own that names the main one', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const pi = new Pi(ws)
    try {
      await pi.ask('FORKS the word is plum', /NOTED/)
      const [main] = mainFiles(ws)
      const before = fs.readFileSync(main, 'utf8')
      await pi.ask('GO', /RESULT Started subagent sa-[0-9a-f]{8} \(f, fork\)/)
      await pi.hears(REPORT)

      // The main session: still the only one, only ever appended to, and nothing of the fork's in it.
      expect(mainFiles(ws)).toEqual([main])
      const after = fs.readFileSync(main, 'utf8')
      expect(after.startsWith(before)).toBe(true)
      expect(after).not.toContain('You are now a fork')
      expect(after).not.toContain('subagent-fork')
      expect(after).not.toContain('QUICK nested')

      // The fork's: beside the other subagents', holding the main branch entry for entry up
      // to the call, and saying where it came from.
      const [[runId, file]] = [...subagentFiles(ws)]
      const mainEntries = entriesOf(main)
      const fork = entriesOf(file)
      expect(path.basename(path.dirname(file))).toBe(mainEntries[0].id)
      expect(fork[0].id).not.toBe(mainEntries[0].id)
      expect(fork[0].parentSession).toBe(main)
      const marker = fork.findIndex((entry) => entry.customType === 'subagent-fork')
      const origin = fork[marker].data
      expect(origin).toMatchObject({ runId, parentSessionId: mainEntries[0].id, parentSession: main })
      const copied = mainEntries.findIndex((entry) => entry.id === origin?.parentEntryId)
      expect(mainEntries[copied].message?.role).toBe('assistant')
      expect(fork.slice(1, copied + 1)).toEqual(mainEntries.slice(1, copied + 1))
      // Between the copy and the marker only the result of the call that forked it.
      expect(marker).toBe(copied + 2)
      expect(fork[copied + 1].message?.role).toBe('toolResult')
    } finally {
      await pi.quit()
    }
    await cleared(ws)
  })

  it('is listed with its origin after a restart and continues from its own history', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const first = new Pi(ws)
    await first.ask('FORKS the word is plum', /NOTED/)
    await first.ask('GO', /RESULT Started/)
    await first.hears(REPORT)
    await first.quit()
    const files = subagentFiles(ws)

    const pi = new Pi(ws, '-c')
    try {
      await pi.call({ type: 'prompt', message: '/tasks' })
      expect(await settle(() => pi.notified.some((text) => /f\s+fork\s+idle\s+completed/.test(text))), pi.notified.join('\n')).toBe(true)
      await pi.ask('TELL f RECALL', /REPORT <<final: recalled \[FORKS the word is plum\] interrupted=no>>/)
      expect(subagentFiles(ws)).toEqual(files)
    } finally {
      await pi.quit()
    }
    await cleared(ws)
  })

  it('gets its task on resume when pi was gone before it did', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const first = new Pi(ws)
    await first.ask('FORKS the word is plum', /NOTED/)
    await first.ask('GO', /RESULT Started/)
    await first.hears(REPORT)
    await first.quit()
    // As pi leaves it when it is killed between the copy and the first prompt.
    const [[, file]] = [...subagentFiles(ws)]
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    fs.writeFileSync(file, `${lines.slice(0, lines.findIndex((line) => line.includes('"customType":"subagent-fork"')) + 1).join('\n')}\n`)

    const pi = new Pi(ws, '-c')
    try {
      await pi.ask('TELL f hello', REPORT)
      expect(fs.readFileSync(file, 'utf8')).toMatch(/You are now a fork.*FORKTASK.*hello/)
    } finally {
      await pi.quit()
    }
    await cleared(ws)
  })

  it('forks several times from one call, and from a session that is not saved', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const pi = new Pi(ws, '--no-session')
    try {
      await pi.ask('FORKS the word is plum', /NOTED/)
      await pi.ask('PAIR', /RESULT Started[\s\S]*\(one, fork\)[\s\S]*\(two, fork\)/)
      // Both reports, in one notice or in one each.
      const reports = (): number => pi.said.join('\n').match(/final: forked from \[FORKS the word is plum\] nested=refused todo=no/g)?.length ?? 0
      expect(await settle(() => reports() === 2), pi.said.join('\n')).toBe(true)
      expect(mainFiles(ws)).toEqual([])
    } finally {
      await pi.quit()
    }
    await cleared(ws)
  })
})

// ---------------------------------------------------------------------------
// What goes over the wire
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>
type Api = 'anthropic-messages' | 'openai-completions' | 'openai-responses'
type Call = { name: string; args: Json }

/** What the stand-in model answers, from the newest message of a request. */
function answer(newest: string): Call | string {
  if (newest.includes('You are now a fork')) return 'fork done'
  if (newest.includes('subagent-notification')) return 'REPORTED'
  if (newest.includes('Started subagent')) return 'waiting'
  if (newest.includes('Main work')) return { name: 'subagent', args: { agent: 'fork', task: 'FORKTASK', name: 'f' } }
  if (newest.includes('GO')) return { name: 'todo', args: { action: 'add', text: 'Main work' } }
  return 'NOTED'
}

/** One streamed response in the API's own event format. */
function events(api: Api, id: string, reply: Call | string): Array<[string, Json]> {
  const call = typeof reply === 'string' ? undefined : { name: reply.name, args: JSON.stringify(reply.args) }
  if (api === 'anthropic-messages') {
    return [
      ['message_start', { message: { id, type: 'message', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 1, output_tokens: 1 } } }],
      ['content_block_start', { index: 0, content_block: call ? { type: 'tool_use', id: `toolu_${id}`, name: call.name, input: {} } : { type: 'text', text: '' } }],
      ['content_block_delta', { index: 0, delta: call ? { type: 'input_json_delta', partial_json: call.args } : { type: 'text_delta', text: reply } }],
      ['content_block_stop', { index: 0 }],
      ['message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } }],
      ['message_stop', {}],
    ]
  }
  if (api === 'openai-completions') {
    const delta = call ? { tool_calls: [{ index: 0, id: `call_${id}`, type: 'function', function: { name: call.name, arguments: call.args } }] } : { content: reply }
    return [
      ['', { id, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] }],
      ['', { id, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] }],
    ]
  }
  const item = call ? { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name: call.name, arguments: call.args, status: 'completed' } : { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply, annotations: [] }] }
  return [
    ['response.created', { response: { id } }],
    ['response.output_item.added', { output_index: 0, item: call ? { ...item, arguments: '' } : { ...item, content: [] } }],
    ['response.output_item.done', { output_index: 0, item }],
    ['response.completed', { response: { id, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
  ]
}

const messagesOf = (body: Json): unknown[] => (body.messages ?? body.input) as unknown[]

/** A request without its cache markers, which move to the newest message each time. */
const unmarked = (value: unknown): string => JSON.stringify(value, (key, part) => (key === 'cache_control' ? undefined : part))

/** A model API on localhost; every request body it got, in order. */
async function modelApi(api: Api): Promise<{ url: string; requests: Json[]; close: () => void }> {
  const requests: Json[] = []
  const server = http.createServer((request, response) => {
    let text = ''
    request.on('data', (chunk) => {
      text += chunk
    })
    request.on('end', () => {
      const body = JSON.parse(text) as Json
      const reply = answer(JSON.stringify(messagesOf(body).at(-1)))
      requests.push(body)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const [type, data] of events(api, `r${requests.length}`, reply)) response.write(`${type ? `event: ${type}\n` : ''}data: ${JSON.stringify(type ? { type, ...data } : data)}\n\n`)
      response.end(api === 'openai-completions' ? 'data: [DONE]\n\n' : '')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, close: () => server.close() }
}

/** `values` without its `messages` and the fields named. */
const without = (values: Json, ...names: string[]): Json => Object.fromEntries(Object.entries(values).filter(([name]) => !names.includes(name)))

describe.skipIf(!E2E_SUPPORTED)('what a fork sends to the model API', () => {
  for (const api of ['anthropic-messages', 'openai-completions', 'openai-responses'] as const) {
    it(`begins exactly like the main agent's request, so its cache applies (${api})`, { timeout: 90_000 }, async () => {
      const ws = workspace()
      const server = await modelApi(api)
      const model = (id: string) => ({ id, name: id, reasoning: true, contextWindow: 200_000, maxTokens: 8000 })
      fs.writeFileSync(path.join(ws.agentDir, 'models.json'), JSON.stringify({ providers: { local: { baseUrl: server.url, api, apiKey: 'k', compat: { promptCacheKeyMode: 'enabled' }, models: [model('default'), model('chosen')] } } }))
      fs.writeFileSync(path.join(ws.agentDir, 'settings.json'), JSON.stringify({ ...SETTINGS(ws), defaultProvider: 'local', defaultModel: 'default' }))
      fs.writeFileSync(path.join(ws.project, 'CLAUDE.md'), '# Project rules\n')
      const echo = { command: process.execPath, args: [path.join(REPO, 'scripts', 'lib', 'mcp-echo-server.mjs')], alwaysLoad: true }
      fs.writeFileSync(path.join(ws.root, 'home', '.claude.json'), JSON.stringify({ mcpServers: { echo } }))
      const memory = path.join(ws.agentDir, 'memory', path.basename(memoryDir(ws.project)))
      fs.mkdirSync(memory, { recursive: true })
      fs.writeFileSync(path.join(memory, 'MEMORY.md'), '- [Plum](plum.md): REMEMBERED FACT\n')
      // A model, a thinking level and an extra prompt a fork can only know from the session.
      const pi = new Pi(ws, '--model', 'local/chosen', '--thinking', 'high', '--append-system-prompt', 'EXTRA RULE')
      try {
        // The server's tool joins the conversation once it has connected, after a prompt or two.
        const connected = (): boolean => JSON.stringify(server.requests.at(-1) ?? {}).includes('mcp__echo__echo')
        for (let i = 0; i < 20 && !connected(); i++) {
          await pi.ask('remember plum', /NOTED/)
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        expect(connected()).toBe(true)
        await pi.ask('GO', /waiting/)
        await pi.hears(/REPORTED/)
      } finally {
        await pi.quit()
        server.close()
      }
      const isFork = (body: Json): boolean => JSON.stringify(messagesOf(body)).includes('You are now a fork')
      const forks = server.requests.filter(isFork)
      expect(forks).toHaveLength(1)
      const [fork] = forks
      // The request the main agent answered with the call that forked it.
      const main = server.requests.filter((body) => !isFork(body) && !JSON.stringify(messagesOf(body)).includes('Started subagent')).at(-1) as Json

      expect(JSON.stringify(main)).toContain('EXTRA RULE')
      expect(JSON.stringify(main)).toContain('REMEMBERED FACT')
      expect(main.model).toBe('chosen')
      if (api !== 'anthropic-messages') expect(main.prompt_cache_key).toBeTruthy()
      // Tools, system prompt, model, thinking level and cache key, in the same order.
      expect(unmarked(without(fork, 'messages', 'input'))).toBe(unmarked(without(main, 'messages', 'input')))
      const shared = messagesOf(main)
      expect(unmarked(messagesOf(fork).slice(0, shared.length))).toBe(unmarked(shared))
      expect(messagesOf(fork).length).toBeGreaterThan(shared.length)
      await cleared(ws)
    })
  }
})
