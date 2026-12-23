/**
 * One `pi --mode rpc` child process: spawn it, exchange JSONL with it, pair commands
 * with their responses, answer the dialogs it can never show, and shut it down in
 * stages. It knows nothing about runs, states or what a turn means; the run manager
 * owns that (docs/wiki/subagents/messaging-design.md §6).
 *
 * pi exports an RpcClient, which this deliberately does not use: it hardcodes
 * `spawn("node", [cliPath])` (no bun single-file or compiled binary), starts no process
 * group (a cancel leaves grandchildren), and does not hand UI requests to the caller.
 */

import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { killProcessTree } from '../internal/process-tree.ts'
import { spawnChild, utf8Chunks } from './run.ts'

/** Characters of stderr kept, enough for a boot error without buffering logs. */
const STDERR_TAIL_CHARS = 2048

/** An RPC command without its id; `call` assigns one. */
export type RpcCommand = { type: string } & Record<string, unknown>

/** Any record the child writes other than a response or a UI request, plus the two
 * synthetic records this module adds for UI requests it answered itself. */
export type RpcEvent = { type: string } & Record<string, unknown>

export interface ExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  stderrTail: string
  /** The exit followed shutdown() or killGroup(): ours, not the child's own doing. */
  requested: boolean
}

export interface RpcChildOptions {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  onEvent: (event: RpcEvent) => void
  /** Called exactly once. */
  onExit: (info: ExitInfo) => void
  platform?: NodeJS.Platform
}

export class RpcCommandError extends Error {
  readonly kind: 'timeout' | 'exited' | 'rejected' | 'write-failed'
  readonly command: string
  constructor(kind: RpcCommandError['kind'], command: string, message: string) {
    super(message)
    this.name = 'RpcCommandError'
    this.kind = kind
    this.command = command
  }
}

/** The dialog methods of pi's extension UI subprotocol; each waits for an answer. */
const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor'])

interface PendingCall {
  resolve: (data: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  command: string
}

type Proc = ChildProcessByStdio<Writable, Readable, Readable>

/** Split a decoded stream into records on LF only. readline also splits on U+2028 and
 * U+2029, which are legal inside a JSON string, so it would cut a valid record in two. */
export function jsonlSplitter(onLine: (line: string) => void): { push: (text: string) => void; flush: () => void } {
  let buffer = ''
  const emit = (raw: string): void => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.trim()) onLine(line)
  }
  return {
    push(text) {
      buffer += text
      let index = buffer.indexOf('\n')
      while (index !== -1) {
        emit(buffer.slice(0, index))
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
      }
    },
    flush() {
      if (buffer) emit(buffer)
      buffer = ''
    },
  }
}

export class RpcChild {
  readonly pid: number
  readonly exited: Promise<ExitInfo>
  private readonly proc: Proc
  private readonly options: RpcChildOptions
  private readonly pending = new Map<string, PendingCall>()
  private nextId = 0
  private writeQueue: Promise<void> = Promise.resolve()
  private stderrTail = ''
  private requested = false
  private done = false
  private exitInfo: ExitInfo | undefined
  private resolveExited!: (info: ExitInfo) => void
  /** Lines that were not JSON; reported as an event so the run can log them. */
  badLines = 0

  private constructor(proc: Proc, options: RpcChildOptions) {
    this.proc = proc
    this.options = options
    this.pid = proc.pid ?? -1
    this.exited = new Promise((resolve) => {
      this.resolveExited = resolve
    })
    this.wire()
  }

  static spawn(options: RpcChildOptions): RpcChild | { error: Error } {
    const spawned = spawnChild(options.command, options.args, { cwd: options.cwd, env: options.env }, options.platform, 'pipe')
    if ('error' in spawned) return spawned
    return new RpcChild(spawned.proc as Proc, options)
  }

  get hasExited(): boolean {
    return this.done
  }

  private wire(): void {
    const decodeOut = utf8Chunks()
    const decodeErr = utf8Chunks()
    const splitter = jsonlSplitter((line) => this.onLine(line))
    // Read stdout without ever pausing: a stalled reader fills the pipe and pi blocks
    // on its next write, which looks exactly like a hung child.
    this.proc.stdout.on('data', (chunk) => splitter.push(decodeOut(chunk)))
    this.proc.stdout.on('end', () => splitter.flush())
    // An 'error' on a stream with no listener is rethrown and would take the parent down.
    this.proc.stdout.on('error', () => {})
    this.proc.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + decodeErr(chunk)).slice(-STDERR_TAIL_CHARS)
    })
    this.proc.stderr.on('error', () => {})
    this.proc.stdin.on('error', () => {})
    this.proc.on('close', (code, signal) => this.finish(code, signal))
    this.proc.on('error', (error) => {
      this.stderrTail = (this.stderrTail + error.message).slice(-STDERR_TAIL_CHARS)
      this.finish(null, null)
    })
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.done) return
    this.done = true
    const info: ExitInfo = { code, signal, stderrTail: this.stderrTail.trim(), requested: this.requested }
    this.exitInfo = info
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(new RpcCommandError('exited', call.command, `subagent process exited before answering ${call.command}`))
      this.pending.delete(id)
    }
    this.resolveExited(info)
    try {
      this.options.onExit(info)
    } catch {
      // A listener error must not escape a process 'close' handler.
    }
  }

  private emit(event: RpcEvent): void {
    try {
      this.options.onEvent(event)
    } catch {
      // Same: never let a listener throw out of a stream 'data' handler.
    }
  }

  private onLine(line: string): void {
    let record: RpcEvent
    try {
      record = JSON.parse(line)
    } catch {
      this.badLines++
      this.emit({ type: 'rpc_bad_line', text: line.slice(0, 200) })
      return
    }
    if (!record || typeof record !== 'object' || typeof record.type !== 'string') return
    if (record.type === 'response') {
      this.onResponse(record)
      return
    }
    if (record.type === 'extension_ui_request') {
      this.onUiRequest(record)
      return
    }
    this.emit(record)
  }

  private onResponse(record: RpcEvent): void {
    const id = typeof record.id === 'string' ? record.id : undefined
    const call = id ? this.pending.get(id) : undefined
    if (!id || !call) {
      // A parse error answered without an id, or a late answer to a timed-out call.
      this.emit({ type: 'rpc_orphan_response', command: record.command, error: record.error })
      return
    }
    this.pending.delete(id)
    clearTimeout(call.timer)
    if (record.success === false) call.reject(new RpcCommandError('rejected', call.command, String(record.error ?? `${call.command} was rejected`)))
    else call.resolve(record.data)
  }

  /** A child has no human: every dialog is cancelled on the spot, so a peer extension
   * that asks never waits; fire-and-forget methods are dropped, notify is reported. */
  private onUiRequest(record: RpcEvent): void {
    const method = String(record.method ?? '')
    if (DIALOG_METHODS.has(method)) {
      this.write({ type: 'extension_ui_response', id: record.id, cancelled: true }).catch(() => {})
      this.emit({ type: 'ui_request_cancelled', method, title: typeof record.title === 'string' ? record.title : '' })
      return
    }
    if (method === 'notify') this.emit({ type: 'ui_notify', message: record.message, notifyType: record.notifyType })
  }

  private write(record: Record<string, unknown>): Promise<void> {
    const line = `${JSON.stringify(record)}\n`
    // Serialised: a write that returns false waits for 'drain' before the next goes out.
    const next = this.writeQueue.then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (this.done || this.proc.stdin.destroyed || this.proc.stdin.writableEnded) {
            reject(new Error('stdin is closed'))
            return
          }
          let flushed: boolean
          try {
            flushed = this.proc.stdin.write(line, (error) => (error ? reject(error) : undefined))
          } catch (error) {
            reject(error as Error)
            return
          }
          if (flushed) resolve()
          else this.proc.stdin.once('drain', () => resolve())
        }),
    )
    this.writeQueue = next.catch(() => {})
    return next
  }

  /** Send a command and wait for its response's data. Rejects with RpcCommandError on a
   * timeout, the process exiting first, `success: false`, or a failed write. */
  call<T = unknown>(command: RpcCommand, timeoutMs: number): Promise<T> {
    if (this.done) return Promise.reject(new RpcCommandError('exited', command.type, `subagent process has exited; cannot send ${command.type}`))
    this.nextId++
    const id = `c${this.nextId}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new RpcCommandError('timeout', command.type, `${command.type} got no answer within ${timeoutMs} ms`))
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, { resolve: resolve as (data: unknown) => void, reject, timer, command: command.type })
      this.write({ ...command, id }).catch((error: Error) => {
        const call = this.pending.get(id)
        if (!call) return
        this.pending.delete(id)
        clearTimeout(call.timer)
        reject(new RpcCommandError('write-failed', command.type, `could not send ${command.type}: ${error.message}`))
      })
    })
  }

  /** End of input: pi disposes and exits in order. */
  closeStdin(): void {
    this.requested = true
    try {
      this.proc.stdin.end()
    } catch {
      // already closed
    }
  }

  /** Signal the child's whole process group (taskkill /T on Windows). */
  killGroup(signal: NodeJS.Signals): void {
    if (this.done) return
    this.requested = true
    killProcessTree(this.proc, signal, this.options.platform)
  }

  /** EOF, then SIGTERM after graceMs, then SIGKILL after termMs more. */
  async shutdown(options: { graceMs?: number; termMs?: number } = {}): Promise<ExitInfo> {
    if (this.exitInfo) return this.exitInfo
    const graceMs = options.graceMs ?? 3000
    const termMs = options.termMs ?? 5000
    this.closeStdin()
    if (await this.exitsWithin(graceMs)) return this.exited
    this.killGroup('SIGTERM')
    if (await this.exitsWithin(termMs)) return this.exited
    this.killGroup('SIGKILL')
    return this.exited
  }

  private exitsWithin(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms)
      timer.unref()
      void this.exited.then(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  }
}
