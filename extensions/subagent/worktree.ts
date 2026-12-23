/**
 * Claude's subagent `isolation: worktree`: a temporary git worktree giving the
 * child an isolated copy of the repository, branched from the repository's default
 * branch (origin/HEAD, falling back to main/master, then the current HEAD) rather
 * than the parent session's HEAD, and automatically cleaned up when the subagent
 * makes no changes. Divergence, documented in the subagent README: pi sets the
 * child's working directory into the worktree but does not police commands that
 * navigate back out, which Claude additionally enforces per call.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { errorMessage } from '../internal/values.ts'

const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const { stdout } = await promisify(execFile)('git', args, { cwd })
  return stdout.trim()
}

export interface AgentWorktree {
  dir: string
  branch: string
  /** The commit the worktree started from; unchanged HEAD plus a clean tree means
   * the agent made no changes and the worktree can go. */
  baseSha: string
}

async function defaultBranch(repoCwd: string): Promise<string> {
  try {
    return await git(repoCwd, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')
  } catch {
    // No origin/HEAD (local-only repo, or never fetched): try the conventional names.
  }
  for (const name of ['main', 'master']) {
    try {
      await git(repoCwd, 'show-ref', '--verify', `refs/heads/${name}`)
      return name
    } catch {
      // Not this one.
    }
  }
  return 'HEAD'
}

/** Where an agent's worktree lives and what its branch is called. */
export function worktreeNames(agentName: string, suffix: string): { dir: string; branch: string } {
  const safeName = agentName.replace(/[^A-Za-z0-9_-]+/g, '-')
  return { dir: path.join(os.tmpdir(), `pi-agent-worktree-${safeName}-${suffix}`), branch: `agent/${safeName}-${suffix}` }
}

/** The suffix worktreeNames was given: all a record needs to name the worktree again. */
export function worktreeSuffix(worktree: Pick<AgentWorktree, 'branch'>): string {
  return worktree.branch.slice(-8)
}

/** Create the temporary worktree, or explain why it cannot exist (not a git
 * repository, git failure): the caller must fail the run rather than silently
 * dropping the isolation boundary the agent declared. */
export async function createAgentWorktree(repoCwd: string, agentName: string): Promise<AgentWorktree | { error: string }> {
  try {
    await git(repoCwd, 'rev-parse', '--is-inside-work-tree')
  } catch {
    return { error: `${repoCwd} is not a git repository` }
  }
  const { dir, branch } = worktreeNames(agentName, randomUUID().slice(0, 8))
  try {
    await git(repoCwd, 'worktree', 'add', '-b', branch, dir, await defaultBranch(repoCwd))
    return { dir, branch, baseSha: await git(dir, 'rev-parse', 'HEAD') }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

/** Bring back a worktree whose directory is gone, at its old path so the subagent's
 * history still points at the right files: quitting pi removes a pristine one, and a reboot
 * can empty the temp directory. `recreated` says a surviving branch was checked out again,
 * so uncommitted changes, if there were any, are lost. The quit cleanup runs unawaited and
 * can remove the directory without reaching the branch, hence both cases. */
export async function restoreAgentWorktree(repoCwd: string, worktree: AgentWorktree): Promise<{ recreated: boolean } | { error: string }> {
  if (fs.existsSync(worktree.dir)) return { recreated: false }
  try {
    // A directory deleted by hand is still registered, and git refuses to reuse its path.
    await git(repoCwd, 'worktree', 'prune')
    const exists = await git(repoCwd, 'show-ref', '--verify', `refs/heads/${worktree.branch}`).then(
      () => true,
      () => false,
    )
    if (exists) await git(repoCwd, 'worktree', 'add', worktree.dir, worktree.branch)
    else await git(repoCwd, 'worktree', 'add', '-b', worktree.branch, worktree.dir, worktree.baseSha)
    return { recreated: exists }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

/** Remove the worktree and its branch when the agent made no changes (clean tree,
 * HEAD still at the base), as Claude documents; keep both otherwise so the changes
 * survive for the parent to inspect. A cleanup that fails keeps the worktree:
 * losing work is the only unacceptable outcome here. */
export async function cleanupAgentWorktree(repoCwd: string, worktree: AgentWorktree): Promise<'removed' | 'kept'> {
  try {
    const status = await git(worktree.dir, 'status', '--porcelain')
    const head = await git(worktree.dir, 'rev-parse', 'HEAD')
    if (status.length > 0 || head !== worktree.baseSha) return 'kept'
    await git(repoCwd, 'worktree', 'remove', worktree.dir)
    await git(repoCwd, 'branch', '-D', worktree.branch)
    return 'removed'
  } catch {
    return 'kept'
  }
}
