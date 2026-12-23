/**
 * Where subagent sessions are kept and when they go (docs/wiki/subagents/messaging-design.md
 * §15). They sit in a `subagents/<parent session id>/` directory beside the parent's
 * session file: pi lists and resolves sessions from the top level of its session
 * directory only, so they never show up in /resume or `pi -c`.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

export const SUBAGENTS_DIR = 'subagents'

/** The directory a parent session's subagents persist in, or undefined for a parent
 * that keeps no session file (--no-session). */
export function subagentSessionRoot(parentSessionFile: string | undefined, parentSessionId: string): string | undefined {
  if (!parentSessionFile) return undefined
  return path.join(path.dirname(parentSessionFile), SUBAGENTS_DIR, parentSessionId.replace(/[^\w.-]+/g, '_'))
}

/** Days to keep subagent session files, from PI_CODE_SUBAGENT_SESSION_RETENTION_DAYS. */
export function retentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PI_CODE_SUBAGENT_SESSION_RETENTION_DAYS
  const value = raw === undefined ? Number.NaN : Number(raw)
  return Number.isFinite(value) && value > 0 ? value : 30
}

/** Remove subagent session files older than `days` under `<sessionDir>/subagents/*`, and
 * the per-parent directories that leaves empty. `keep` is the current session's directory:
 * its subagents have just been restored and may be messaged. Errors are ignored: this is
 * housekeeping. */
export async function pruneSubagentSessions(sessionDir: string, days: number, options: { keep?: string; now?: number } = {}): Promise<number> {
  const now = options.now ?? Date.now()
  const root = path.join(sessionDir, SUBAGENTS_DIR)
  const cutoff = now - days * 24 * 60 * 60 * 1000
  let removed = 0
  let parents: string[]
  try {
    parents = await fs.promises.readdir(root)
  } catch {
    return 0
  }
  for (const parent of parents) {
    const dir = path.join(root, parent)
    if (options.keep !== undefined && path.resolve(options.keep) === path.resolve(dir)) continue
    let files: string[]
    try {
      files = await fs.promises.readdir(dir)
    } catch {
      continue
    }
    let left = files.length
    for (const file of files) {
      const full = path.join(dir, file)
      try {
        const stat = await fs.promises.stat(full)
        if (!stat.isFile() || stat.mtimeMs >= cutoff) continue
        await fs.promises.unlink(full)
        removed++
        left--
      } catch {
        // raced with another session, or unreadable: leave it
      }
    }
    if (left === 0) await fs.promises.rmdir(dir).catch(() => {})
  }
  return removed
}
