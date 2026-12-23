/**
 * Whether a subagent's process still has processes of its own running (a background
 * shell, a monitor, a dev server), so an idle child holding them is closed last and the
 * parent is told when one is closed anyway (docs/wiki/subagents/messaging-design.md §9.4).
 *
 * The process tree is walked by parent pid, not by process group: pi's bash tool starts
 * every command in its own group (measured on pi 1.8.0), so a group lookup finds nothing.
 * A process a command detached with `&` is reparented to init once its shell exits and is
 * not found either; nothing pi itself tracks reaches it, so nothing here can.
 */

import { execFile } from 'node:child_process'

export type ProcessLister = () => Promise<string>

const listProcesses: ProcessLister = () =>
  new Promise((resolve, reject) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid='], { timeout: 5000, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
  })

/** Count the descendants of `pid` in `ps -A -o pid=,ppid=` output. */
export function countDescendants(table: string, pid: number): number {
  const children = new Map<number, number[]>()
  for (const line of table.split('\n')) {
    const [child, parent] = line.trim().split(/\s+/).map(Number)
    if (!Number.isFinite(child) || !Number.isFinite(parent)) continue
    const list = children.get(parent)
    if (list) list.push(child)
    else children.set(parent, [child])
  }
  let count = 0
  const stack = [...(children.get(pid) ?? [])]
  const seen = new Set<number>([pid])
  while (stack.length > 0) {
    const next = stack.pop() as number
    if (seen.has(next)) continue
    seen.add(next)
    count++
    stack.push(...(children.get(next) ?? []))
  }
  return count
}

/** True or false when known; undefined on Windows or when `ps` fails. */
export async function hasDescendants(pid: number, platform: NodeJS.Platform = process.platform, list: ProcessLister = listProcesses): Promise<boolean | undefined> {
  if (platform === 'win32' || pid <= 0) return undefined
  try {
    return countDescendants(await list(), pid) > 0
  } catch {
    return undefined
  }
}
