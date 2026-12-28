import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { type ExitInfo, jsonlSplitter, RpcChild, RpcCommandError, type RpcEvent } from '../extensions/subagent/rpc-child.ts'

const FAKE = fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs', import.meta.url))

// Windows has no signals: the kill goes through `taskkill /T /F`, so the child
// exits with code 1 and no signal whichever step of the escalation sent it.
function expectKilledBy(info: ExitInfo, signal: NodeJS.Signals) {
  expect(info.requested).toBe(true)
  if (process.platform === 'win32') {
    expect(info.signal).toBeNull()
    expect(info.code).not.toBe(0)
  } else {
    expect(info.signal).toBe(signal)
  }
}

function startFake(env: Record<string, string> = {}, extraArgs: string[] = []) {
  const events: RpcEvent[] = []
  const exits: unknown[] = []
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-child-'))
  const child = RpcChild.spawn({
    command: process.execPath,
    args: [FAKE, '--session-id', 'abc', '--session-dir', dir, ...extraArgs],
    cwd: dir,
    env: { ...process.env, ...env },
    onEvent: (event) => events.push(event),
    onExit: (info) => exits.push(info),
  })
  if ('error' in child) throw child.error
  const settled = () =>
    new Promise<RpcEvent>((resolve) => {
      const poll = setInterval(() => {
        const found = events.find((event) => event.type === 'agent_settled')
        if (found) {
          clearInterval(poll)
          events.splice(events.indexOf(found), 1)
          resolve(found)
        }
      }, 5)
    })
  return { child, events, exits, dir, settled }
}

describe('jsonlSplitter', () => {
  it('splits on LF only, keeping U+2028/U+2029 inside a record, and strips a trailing CR', () => {
    const lines: string[] = []
    const splitter = jsonlSplitter((line) => lines.push(line))
    splitter.push('{"a":"x y z"}\r\n{"b"')
    splitter.push(':1}\n\n  \n{"c":2}')
    splitter.flush()
    expect(lines).toEqual(['{"a":"x y z"}', '{"b":1}', '{"c":2}'])
  })
})

describe('RpcChild', () => {
  it('pairs commands with responses and streams events', async () => {
    const { child, events, settled } = startFake()
    const state = await child.call<{ sessionFile: string; messageCount: number }>({ type: 'get_state' }, 5000)
    expect(state.sessionFile).toMatch(/_abc\.jsonl$/)
    expect(state.messageCount).toBe(0)
    const accepted = await child.call<{ disposition: string }>({ type: 'prompt', message: 'hi [[u2028]]' }, 5000)
    expect(accepted.disposition).toBe('started')
    await settled()
    const end = events.find((event) => event.type === 'message_end' && (event.message as { role: string }).role === 'assistant') as unknown as { message: { content: Array<{ text: string }> } }
    expect(end.message.content[0].text).toContain('line sep end')
    await child.shutdown()
  })

  it('decodes a stream split inside multi-byte characters', async () => {
    const { child, events, settled } = startFake({ FAKE_PI_SPLIT: '1' })
    await child.call({ type: 'prompt', message: '你好 🌍' }, 5000)
    await settled()
    const end = events.find((event) => event.type === 'message_end' && (event.message as { role: string }).role === 'assistant') as unknown as { message: { content: Array<{ text: string }> } }
    expect(end.message.content[0].text).toBe('done: 你好 🌍')
    await child.shutdown()
  })

  it('rejects a command the child refuses, and one it never answers', async () => {
    const { child } = startFake({ FAKE_PI_NO_HANDSHAKE: '1' })
    await expect(child.call({ type: 'nope' }, 5000)).rejects.toMatchObject({ kind: 'rejected', command: 'nope' })
    await expect(child.call({ type: 'get_state' }, 50)).rejects.toMatchObject({ kind: 'timeout' })
    await child.shutdown()
  })

  it('fails pending commands when the child exits, and refuses new ones', async () => {
    const { child, exits } = startFake({ FAKE_PI_NO_HANDSHAKE: '1' })
    const pending = child.call({ type: 'get_state' }, 5000)
    // Let the write reach the pipe first; a kill racing it fails the write instead.
    await new Promise((resolve) => setTimeout(resolve, 50))
    child.killGroup('SIGKILL')
    await expect(pending).rejects.toBeInstanceOf(RpcCommandError)
    await expect(pending).rejects.toMatchObject({ kind: 'exited' })
    const info = await child.exited
    expect(info.requested).toBe(true)
    expect(child.hasExited).toBe(true)
    await expect(child.call({ type: 'get_state' }, 100)).rejects.toMatchObject({ kind: 'exited' })
    expect(exits).toHaveLength(1)
    // A second shutdown is a no-op that returns the recorded exit.
    await expect(child.shutdown()).resolves.toBe(info)
  })

  it('reports an exit it did not ask for, with the stderr tail', async () => {
    const { child, settled } = startFake()
    void settled
    await child.call({ type: 'prompt', message: '[[crash]]' }, 5000)
    const info = await child.exited
    expect(info).toMatchObject({ code: 1, requested: false })
    expect(info.stderrTail).toContain('crashed mid-turn')
  })

  it('cancels dialogs on the spot and reports notify', async () => {
    const { child, events, settled } = startFake()
    await child.call({ type: 'prompt', message: '[[ui]]' }, 5000)
    await settled()
    expect(events.find((event) => event.type === 'ui_request_cancelled')).toMatchObject({ method: 'confirm', title: 'Proceed?' })
    expect(events.find((event) => event.type === 'ui_notify')).toMatchObject({ message: 'hello from child' })
    const end = [...events].reverse().find((event) => event.type === 'message_end') as unknown as unknown as { message: { content: Array<{ text: string }> } }
    expect(end.message.content[0].text).toContain('"cancelled":true')
    await child.shutdown()
  })

  it('reports lines that are not JSON and responses nobody waits for', async () => {
    const { child, events } = startFake()
    // The fake answers an unparseable command with an id-less error response.
    const raw = child as unknown as { proc: { stdin: NodeJS.WritableStream; stdout: NodeJS.EventEmitter } }
    raw.proc.stdin.write('not json\n')
    raw.proc.stdout.emit('data', Buffer.from('garbage line\n'))
    try {
      // The answer comes once the fake has started, which can take seconds on a loaded runner.
      await vi.waitFor(() => expect(events.some((event) => event.type === 'rpc_orphan_response')).toBe(true), { timeout: 10_000 })
      expect(events.some((event) => event.type === 'rpc_bad_line')).toBe(true)
      expect(child.badLines).toBe(1)
    } finally {
      await child.shutdown()
    }
  })

  it('shuts down on EOF when the child cooperates', async () => {
    const { child } = startFake()
    const started = Date.now()
    const info = await child.shutdown({ graceMs: 2000, termMs: 2000 })
    expect(info.requested).toBe(true)
    expect(Date.now() - started).toBeLessThan(1500)
  })

  it('escalates to SIGTERM when EOF is ignored, and SIGKILL when SIGTERM is too', async () => {
    const term = startFake({ FAKE_PI_IGNORE_EOF: '1' })
    const termInfo = await term.child.shutdown({ graceMs: 100, termMs: 2000 })
    expectKilledBy(termInfo, 'SIGTERM')

    const kill = startFake({ FAKE_PI_IGNORE_EOF: '1', FAKE_PI_IGNORE_TERM: '1' })
    // Give the fake time to install its SIGTERM handler.
    await kill.child.call({ type: 'get_state' }, 5000)
    const killInfo = await kill.child.shutdown({ graceMs: 100, termMs: 100 })
    expectKilledBy(killInfo, 'SIGKILL')
  })

  it('returns an error instead of a child when spawn fails synchronously', () => {
    const result = RpcChild.spawn({ command: process.execPath, args: ['x'.repeat(10)], cwd: '/definitely/not/here', env: {}, onEvent: () => {}, onExit: () => {} })
    // A missing cwd fails asynchronously on some platforms; either shape is handled.
    if ('error' in result) expect(result.error).toBeInstanceOf(Error)
    else return result.exited.then((info) => expect(info.code === null || info.code !== 0).toBe(true))
  })

  it('surfaces a boot failure as an unrequested exit', async () => {
    const { child } = startFake({ FAKE_PI_BOOT_FAIL: '1' })
    const info = await child.exited
    expect(info).toMatchObject({ code: 2, requested: false })
    expect(info.stderrTail).toContain('boot failure')
  })

  it('fails a command whose write cannot go out', async () => {
    const { child } = startFake({ FAKE_PI_IGNORE_EOF: '1' })
    child.closeStdin()
    await expect(child.call({ type: 'get_state' }, 1000)).rejects.toMatchObject({ kind: 'write-failed' })
    child.killGroup('SIGKILL')
    await child.exited
  })

  it('fails a write after the child is gone', async () => {
    const { child } = startFake()
    child.closeStdin()
    await child.exited
    await expect(child.call({ type: 'get_state' }, 100)).rejects.toMatchObject({ kind: 'exited' })
    // killGroup after exit is ignored.
    child.killGroup('SIGTERM')
  })
})
