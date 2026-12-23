/**
 * Keeps two processes from writing one subagent session (docs/wiki/subagents/resume-design.md
 * §6): a second pi on the same parent session, or a child that is still exiting when its
 * run is started again. A `<run id>.lock` beside the subagent's session file names the
 * child process that has the session open.
 *
 * The parent removes it when the child exits. A parent that was killed cannot, so a lock
 * only counts while the process it names is alive and started when the lock says it did (a
 * pid is reused soon after a container restarts). `ps` cannot find a child by its
 * arguments instead: pi overwrites its process title.
 */

import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

interface LockInfo {
  pid: number
  /** When the process started, in ms since the epoch; absent where `ps` cannot say. */
  startedAt?: number
}

/** ps rounds the start time from the boot clock, which can move it by a second. */
const START_TOLERANCE_MS = 2000

export function lockFile(sessionDir: string, runId: string): string {
  return path.join(sessionDir, `${runId}.lock`)
}

/** When a process started and whether it has exited, or undefined on Windows, for an
 * unknown pid, or without `ps`. An exited process whose parent was killed stays as a zombie
 * where init does not collect it, as in many containers, and still answers a signal. */
export function processInfo(pid: number, platform: NodeJS.Platform = process.platform): Promise<{ startedAt: number; exited: boolean } | undefined> {
  if (platform === 'win32') return Promise.resolve(undefined)
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], { timeout: 5000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }, (error, stdout) => {
      const [stat = '', ...start] = stdout.trim().split(/\s+/)
      const startedAt = error ? Number.NaN : Date.parse(`${start.join(' ')} UTC`)
      resolve(Number.isNaN(startedAt) ? undefined : { startedAt, exited: stat.startsWith('Z') })
    })
  })
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: it exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readLock(file: string): LockInfo | undefined {
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf-8')) as LockInfo
    return Number.isInteger(info?.pid) && info.pid > 0 ? info : undefined
  } catch {
    return undefined
  }
}

/** The live process holding a lock, or undefined when it is free or stale. */
export async function lockHolder(file: string): Promise<number | undefined> {
  const info = readLock(file)
  if (!info || !alive(info.pid)) return undefined
  const now = await processInfo(info.pid)
  if (now?.exited) return undefined
  if (now && info.startedAt !== undefined && Math.abs(now.startedAt - info.startedAt) > START_TOLERANCE_MS) return undefined
  return info.pid
}

/** Take the lock for a child process. False when another live process has it; a lock that
 * cannot be written (a read-only directory) does not keep the subagent from working. */
export async function acquireLock(file: string, pid: number): Promise<boolean> {
  const startedAt = (await processInfo(pid))?.startedAt
  if ((await lockHolder(file)) !== undefined) return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.rmSync(file, { force: true })
  } catch {
    return true
  }
  try {
    fs.writeFileSync(file, JSON.stringify({ pid, startedAt } satisfies LockInfo), { flag: 'wx', mode: 0o600 })
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'EEXIST'
  }
}

/** Drop the lock, if it is still this child's. */
export function releaseLock(file: string, pid: number): void {
  if (readLock(file)?.pid !== pid) return
  try {
    fs.rmSync(file, { force: true })
  } catch {
    // left behind, it reads as stale: the process it names is gone
  }
}
