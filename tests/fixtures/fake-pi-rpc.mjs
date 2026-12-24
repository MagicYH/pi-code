#!/usr/bin/env node
/**
 * A stand-in for `pi --mode rpc` that speaks the subset of the protocol the subagent
 * run manager uses, with no model behind it. Each prompt is answered by a scripted
 * "agent loop"; tokens in the prompt text pick the behaviour:
 *
 *   [[sleep:MS]]    one tool call that runs MS milliseconds (abortable), then a final reply
 *   [[tools:N]]     N quick (50 ms) tool calls before the final reply; long enough for
 *                   an abort sent at a turn boundary to land before the next turn
 *   [[crash]]       write to stderr and exit 1 in the middle of the turn
 *   [[error]]       the final assistant message has stopReason "error"
 *   [[needs:TEXT]]  the final reply ends with "NEEDS_INPUT: TEXT"
 *   [[ui]]          ask a confirm dialog first and report the answer in the reply
 *   [[u2028]]       the final reply contains U+2028 and U+2029
 *   [[bg]]          start a long-lived grandchild process (for descendant checks)
 *   [[self:MS]]     MS milliseconds after this turn settles, start an unprompted turn
 *
 * Environment:
 *   FAKE_PI_LOG=path      append every command received, one JSON per line
 *   FAKE_PI_NO_HANDSHAKE  never answer get_state
 *   FAKE_PI_IGNORE_EOF    keep running after stdin closes
 *   FAKE_PI_IGNORE_TERM   ignore SIGTERM
 *   FAKE_PI_BOOT_FAIL     write to stderr and exit 2 at once
 *   FAKE_PI_SPLIT         write stdout one byte at a time (splits multi-byte chars)
 *   FAKE_PI_REJECT_PROMPT answer every prompt with success:false
 *   FAKE_PI_ACCEPT_DELAY  take up a prompt only after this many milliseconds
 *   FAKE_PI_MESSAGE_COUNT override get_state's messageCount
 *   FAKE_PI_SESSION_FILE  override get_state's sessionFile
 *   FAKE_PI_LATE_PROMPT_REPLY  answer a prompt only after the turn it started has settled
 *
 * Sessions are real files: --session-id/--session-dir name one (created on the first
 * message, as pi does), --session opens one, and messageCount counts its lines.
 */
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

const env = process.env
const args = process.argv.slice(2)
const argValue = (flag) => {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

if (env.FAKE_PI_LOG) fs.appendFileSync(env.FAKE_PI_LOG, `${JSON.stringify({ argv: args, cwd: process.cwd(), subagent: env.PI_CODE_SUBAGENT ?? null })}\n`)

if (env.FAKE_PI_BOOT_FAIL) {
  process.stderr.write('fake pi: boot failure\n')
  process.exit(2)
}

if (env.FAKE_PI_IGNORE_TERM) process.on('SIGTERM', () => {})

let sessionFile = argValue('--session')
if (!sessionFile) {
  const dir = argValue('--session-dir') ?? process.cwd()
  const id = argValue('--session-id') ?? 'anon'
  sessionFile = path.join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`)
}
const messageCount = () => {
  try {
    return fs.readFileSync(sessionFile, 'utf-8').split('\n').filter(Boolean).length
  } catch {
    return 0
  }
}
const persist = (role) => {
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true })
  fs.appendFileSync(sessionFile, `${JSON.stringify({ type: 'message', role })}\n`)
}

const out = (record) => {
  const line = `${JSON.stringify(record)}\n`
  if (!env.FAKE_PI_SPLIT) {
    process.stdout.write(line)
    return
  }
  const bytes = Buffer.from(line)
  for (let i = 0; i < bytes.length; i++) process.stdout.write(bytes.subarray(i, i + 1))
}

const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.01 } }
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    })
  })

const steering = []
const followUp = []
let running = false
let abort
let pendingUi
let uiSeq = 0
const settledWaiters = []
const whenSettled = () => new Promise((resolve) => settledWaiters.push(resolve))
const queueUpdate = () => out({ type: 'queue_update', steering: [...steering], followUp: [...followUp] })

const askUi = () =>
  new Promise((resolve) => {
    uiSeq++
    const id = `ui${uiSeq}`
    pendingUi = { id, resolve }
    out({ type: 'extension_ui_request', id, method: 'confirm', title: 'Proceed?', message: 'fake' })
    out({ type: 'extension_ui_request', id: `n${uiSeq}`, method: 'notify', message: 'hello from child', notifyType: 'info' })
    out({ type: 'extension_ui_request', id: `s${uiSeq}`, method: 'setStatus', statusKey: 'x', statusText: 'y' })
  })

async function agentLoop(firstText) {
  running = true
  abort = new AbortController()
  const signal = abort.signal
  out({ type: 'agent_start' })
  let text = firstText
  let selfTurnMs
  let aborted = false
  while (true) {
    out({ type: 'turn_start' })
    out({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } })
    persist('user')
    const sleepMatch = /\[\[sleep:(\d+)\]\]/.exec(text)
    const toolsMatch = /\[\[tools:(\d+)\]\]/.exec(text)
    const selfMatch = /\[\[self:(\d+)\]\]/.exec(text)
    if (selfMatch) selfTurnMs = Number(selfMatch[1])
    if (text.includes('[[crash]]')) {
      process.stderr.write('fake pi: crashed mid-turn\n')
      process.exit(1)
    }
    if (text.includes('[[bg]]')) {
      const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 600000)'], { stdio: 'ignore' })
      child.unref()
    }
    let uiAnswer
    if (text.includes('[[ui]]')) uiAnswer = await askUi()
    const calls = sleepMatch ? [Number(sleepMatch[1])] : toolsMatch ? Array.from({ length: Number(toolsMatch[1]) }, () => 50) : []
    for (const ms of calls) {
      out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: 't', name: 'bash', arguments: { command: `sleep ${ms}` } }], usage, stopReason: 'toolUse' } })
      persist('assistant')
      out({ type: 'tool_execution_start', toolCallId: 't', toolName: 'bash', args: { command: `sleep ${ms}` } })
      await sleep(ms, signal)
      out({ type: 'tool_execution_end', toolCallId: 't', toolName: 'bash', isError: signal.aborted, result: {} })
      out({ type: 'turn_end' })
      if (signal.aborted) break
      if (steering.length > 0) break
    }
    if (signal.aborted) {
      out({ type: 'message_end', message: { role: 'assistant', content: [], usage, stopReason: 'aborted', errorMessage: 'Request was aborted' } })
      aborted = true
      break
    }
    if (steering.length > 0) {
      text = steering.splice(0).join('\n\n')
      queueUpdate()
      continue
    }
    let reply = `done: ${text}`
    if (uiAnswer) reply += ` (ui: ${JSON.stringify(uiAnswer)})`
    const needs = /\[\[needs:([^\]]*)\]\]/.exec(text)
    if (needs) reply += `\nNEEDS_INPUT: ${needs[1]}`
    if (text.includes('[[u2028]]')) reply += ' line sep end'
    const stopReason = text.includes('[[error]]') ? 'error' : 'stop'
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: reply } })
    out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: reply }], usage, stopReason, ...(stopReason === 'error' ? { errorMessage: 'model exploded' } : {}) } })
    persist('assistant')
    out({ type: 'turn_end' })
    if (steering.length > 0) {
      text = steering.splice(0).join('\n\n')
      queueUpdate()
      continue
    }
    if (followUp.length > 0) {
      text = followUp.splice(0).join('\n\n')
      queueUpdate()
      continue
    }
    break
  }
  out({ type: 'agent_end', messages: [] })
  running = false
  abort = undefined
  out({ type: 'agent_settled', aborted })
  for (const resolve of settledWaiters.splice(0)) resolve()
  if (selfTurnMs !== undefined) {
    setTimeout(() => {
      if (!running) void agentLoop('unprompted wakeup')
    }, selfTurnMs)
  }
  return aborted
}

async function handle(command) {
  if (env.FAKE_PI_LOG) fs.appendFileSync(env.FAKE_PI_LOG, `${JSON.stringify(command)}\n`)
  const respond = (data, extra = {}) => out({ type: 'response', id: command.id, command: command.type, success: true, ...(data === undefined ? {} : { data }), ...extra })
  switch (command.type) {
    case 'get_state':
      if (env.FAKE_PI_NO_HANDSHAKE) return
      respond({ sessionFile: env.FAKE_PI_SESSION_FILE ?? sessionFile, messageCount: env.FAKE_PI_MESSAGE_COUNT ? Number(env.FAKE_PI_MESSAGE_COUNT) : messageCount(), isStreaming: running })
      return
    case 'get_session_stats':
      respond({ contextUsage: { percent: 12.5 } })
      return
    case 'clear_queue': {
      const data = { steering: steering.splice(0), followUp: followUp.splice(0) }
      queueUpdate()
      respond(data)
      return
    }
    case 'abort': {
      if (!running) {
        respond()
        return
      }
      const settled = whenSettled()
      abort?.abort()
      await settled
      respond()
      return
    }
    case 'prompt': {
      if (env.FAKE_PI_REJECT_PROMPT) {
        out({ type: 'response', id: command.id, command: 'prompt', success: false, error: 'prompt rejected' })
        return
      }
      if (env.FAKE_PI_ACCEPT_DELAY) await new Promise((resolve) => setTimeout(resolve, Number(env.FAKE_PI_ACCEPT_DELAY)))
      if (running) {
        if (command.streamingBehavior === 'followUp') followUp.push(command.message)
        else steering.push(command.message)
        queueUpdate()
        respond({ disposition: 'queued' })
        return
      }
      if (env.FAKE_PI_LATE_PROMPT_REPLY) {
        // The whole turn, agent_settled included, goes out before the prompt's reply.
        void agentLoop(command.message).then(() => respond({ disposition: 'started' }))
        return
      }
      respond({ disposition: 'started' })
      void agentLoop(command.message)
      return
    }
    default:
      out({ type: 'response', id: command.id, command: command.type, success: false, error: `unknown command ${command.type}` })
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index !== -1) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    index = buffer.indexOf('\n')
    if (!line.trim()) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      out({ type: 'response', command: 'parse', success: false, error: 'bad json' })
      continue
    }
    if (record.type === 'extension_ui_response') {
      if (pendingUi && record.id === pendingUi.id) {
        const { resolve } = pendingUi
        pendingUi = undefined
        resolve(record)
      }
      continue
    }
    void handle(record)
  }
})
process.stdin.on('end', () => {
  if (env.FAKE_PI_IGNORE_EOF) {
    setInterval(() => {}, 1000)
    return
  }
  abort?.abort()
  setTimeout(() => process.exit(0), 5)
})
