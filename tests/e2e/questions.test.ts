/**
 * End to end: a subagent's question is not steered into a turn the orchestrator is busy
 * with. Real pi is the orchestrator, this time in `--mode rpc` (print mode hands every
 * notice back at the end of its run anyway), and every subagent child; the faux model's
 * QUEUE script keeps the orchestrator busy while three subagents ask questions, answers
 * one of them unasked, and then must receive the other two merged into one notice.
 */
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { E2E_SUPPORTED, leftovers, PI_CLI, piEnv, settle, workspace } from './helpers.ts'

const ASKING = 'waiting for your answer'

interface Message {
  role: string
  content?: unknown
  toolName?: string
}

const textOf = (message: Message): string => {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((part) => part?.type === 'text')
    .map((part) => part.text as string)
    .join('\n')
}

describe.skipIf(!E2E_SUPPORTED)('subagent questions end to end with real pi', () => {
  it('holds questions while the orchestrator is busy, then sends the unanswered ones as one notice', { timeout: 90_000 }, async () => {
    const ws = workspace()
    const pi = spawn(process.execPath, [PI_CLI, '--mode', 'rpc', '--model', 'faux/faux-1'], { cwd: ws.project, env: piEnv(ws), stdio: ['pipe', 'pipe', 'pipe'] })
    const messages: Message[] = []
    let stdout = ''
    let stderr = ''
    let buffer = ''
    pi.stdout.on('data', (chunk) => {
      stdout += chunk
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        try {
          const event = JSON.parse(line)
          if (event.type === 'message_end' && event.message) messages.push(event.message)
        } catch {
          // not an event line
        }
      }
    })
    pi.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const exited = new Promise<number | null>((resolve) => pi.on('close', resolve))
    const diagnose = (): string => `messages:\n${messages.map((message) => `[${message.role}${message.toolName ? ` ${message.toolName}` : ''}] ${textOf(message).slice(0, 300)}`).join('\n')}\nstderr: ${stderr.slice(-2000)}\nstdout tail: ${stdout.slice(-2000)}`

    try {
      pi.stdin.write(`${JSON.stringify({ id: 'p1', type: 'prompt', message: 'QUEUE' })}\n`)
      const reported = (): boolean => messages.some((message) => message.role === 'assistant' && textOf(message).startsWith('REPORT'))
      expect(await settle(reported, 60_000), diagnose()).toBe(true)

      const busyDone = messages.findIndex((message) => message.role === 'assistant' && textOf(message) === 'BUSY DONE')
      expect(busyDone, diagnose()).toBeGreaterThan(-1)
      const asking = messages.flatMap((message, index) => (textOf(message).includes(ASKING) ? [index] : []))
      // Nothing was steered into the busy turn: the only question notice came after it ended.
      expect(asking, diagnose()).toHaveLength(1)
      expect(asking[0], diagnose()).toBeGreaterThan(busyDone)
      const notice = textOf(messages[asking[0]])
      // a and b in one notice; c, answered while the orchestrator was busy, is left out.
      // The questions are listed in the order they arrived, which varies.
      expect(notice, diagnose()).toContain('2 subagents are waiting for your answer:\n- sa-')
      for (const name of ['a', 'b']) expect(notice, diagnose()).toMatch(new RegExp(`\\n- sa-[0-9a-f]{8} \\(${name}, general-purpose\\) asks: "which color\\?"\\n`))
      expect(notice).not.toContain('(c, general-purpose) asks:')
      // Relayed to the user, a question must say which subagent asks it.
      expect(notice).toContain('ask the user in your reply: say which subagent is asking (its name, else its id) and what it is working on, quote its question')
      expect(messages.at(-1) && textOf(messages.at(-1) as Message), diagnose()).toBe('REPORT <<final: painted blue | final: painted green | final: painted red>>')
    } finally {
      pi.stdin.end()
      const timer = setTimeout(() => pi.kill('SIGKILL'), 15_000)
      await exited
      clearTimeout(timer)
    }
    expect(await settle(() => leftovers(ws).length === 0), leftovers(ws).join('\n')).toBe(true)
  })
})
