---
last_updated: 2026-12-23
---

# Restore subagents when their session is resumed

Status: implemented in [`extensions/subagent/`](../../../extensions/subagent). It changes two points of the [messaging design](messaging-design.md): the non-goal in §1.3 and decision D-10. Verified with pi 1.8.0.

## 1. Goals

1. **They are shown.** After `pi -c`, `pi --session` or `/resume`, the widget, `/tasks` and `subagent({status: true})` list the subagents the session had, with the same id, name, task, latest result and work log.
2. **They can be used again.** A message to any of them continues it with its full history.
3. **Both hold when pi was killed** (SIGKILL). Only the usage figures of the turn in progress are lost.

A [fork](fork-design.md) is restored the same way, with the differences in its §5.

Not goals: keeping child processes running after pi exits; restarting them on resume (§4.2); subagents in a session made with `/fork`, which would share session files with the original; parents run with `--no-session`, which cannot be resumed; showing live what another pi process is doing (§6).

## 2. What was measured first

Subagent conversations were already on disk, and a closed subagent could already be rebuilt from its session file. What was missing was the list of subagents, which lived in memory, and their state, which quitting overwrote with `stopped`.

| # | Case | Result | Consequence |
|---|---|---|---|
| E1 | Child gets SIGTERM inside a bash command, then is reopened with `--session` | Continues; its history has an `aborted` message | The existing rebuild works |
| E2 | The same with SIGKILL | Continues, but nothing in its history shows the interruption | It has to be told (§5.3) |
| E3 | Killed after the handshake, before its first prompt | `get_state` had named a session file that was never written | Treated as never started (§5.2) |
| E4 | Worktree created again at its old path | Works with the branch kept or deleted; needs `git worktree prune` first if the directory was wiped | §5.4 |
| E5 | Looking for a live child with `ps` by run id | Impossible: pi renames its process to `pi` | A lock file is needed (§6) |
| E6 | `pi.appendEntry` inside `session_shutdown` | Written, and read back on resume; after the switch it throws | State is written before leaving (§3.3) |

## 3. The record

Each run is recorded with `pi.appendEntry('subagent-run', …)` in the parent session, as the todo list does. pi writes these `custom` entries synchronously and never sends them to the model. [`run-log.ts`](../../../extensions/subagent/run-log.ts) has the exact fields.

### 3.1 Differences from the todo list

| | Todo list | Subagents |
|---|---|---|
| An entry holds | the whole list | the one run that changed |
| Read from | the current branch | all entries, the last per id, so `/tree` does not lose a subagent |
| Replayed on | `session_start`, `session_tree`, `session_compact` | `session_start` only: at the others the runs are live in memory |
| `/fork` | inherited | filtered by `ownerSessionId`, since entries are copied |

A subagent that finishes just after a `/tree` rewind adds an entry without conversation below the rewind point. It does not affect the chat.

### 3.2 What is and is not recorded

- The task is written once, in a run's first entry. Results are recorded as their summary; the full text is in the subagent's session file.
- **No command, arguments, environment or system prompt.** They are generated again from the agent definition (§5.1). A session directory can be configured inside a repository, so running what a record says would get around project trust.
- Session files are recorded by name and worktrees by suffix and base commit; paths are derived from them. Malformed entries are skipped one by one.

### 3.3 When

On launch, when the session file is known, on each message, at the end of a turn, on stop and on crash. Leaving a session (except `/reload`) writes in a fixed order: first every run's true state, then recording ends, then the subagents are stopped. Reversed, `stopped` would replace the state to restore. After `/reload` the runs are still in memory, and what changed meanwhile is written once.

## 4. Restoring

### 4.1 States

| When the session was left | Restored as | Shown as |
|---|---|---|
| `idle`, `closing`, `parked`, nothing pending | `parked` | `idle`, or `needs input` if it was waiting for an answer |
| `queued`, `starting`, `running`, or a message pending | `interrupted` | `interrupted` |
| `stopping`, `stopped` | `stopped` | `stopped` |
| `crashed` | `crashed` | `failed` |

An interrupted run holds no slot and does not count as active, so `pi -p -c` does not wait for it. A run that had turns but whose session file is gone is restored as failed.

Restoring starts no process. The 30-day pruning skips the current session's directory. When a session is left and reopened at once, the restored run replaces the one still in memory, and the old one's undelivered notices are dropped: the restored run already says what they would.

### 4.2 Nothing continues on its own

Resuming may only be a look at the session, continuing costs money, and a half-finished command may have had side effects. Instead the system prompt lists up to 8 restored runs that have not been messaged or stopped since, and says to continue interrupted work that is still needed and cancel the rest. This also covers a result whose notice never arrived because pi exited.

## 5. Using a restored subagent

Through `subagent_message` or `/tasks send`, as for any other.

### 5.1 How it is started

`prepareLaunch` builds the start parameters on the same path as a new launch, keeping the run's id, session and worktree. The agent is used **as it is defined now**. A project agent passes the same trust gate as at launch. If the recorded directory is outside the current project, the child starts with `--no-approve`. If the agent no longer exists, the message is refused and names the session file. A failure leaves the run as it was, so it can be tried again.

### 5.2 No session file

A run without any turn starts afresh under a new session id, with its task and the new message. One that had turns is refused: a subagent without its memory must not carry on.

### 5.3 What it is told

An interrupted run's first prompt says that it was stopped mid-turn, that a command in flight may or may not have finished, and to check before repeating anything with side effects.

Messages that may not have reached it are counted, and the orchestrating agent is told to repeat what still matters. They are not sent again: when pi exits they are spread over several queues and cannot be collected reliably.

### 5.4 Worktrees

Quitting still removes a worktree without changes. If the directory is missing, it is created again from its branch, or from the recorded base commit if the branch is gone. The subagent is told when that may have lost uncommitted changes. This is refused for a repository outside the current project, because `git worktree add` runs that repository's hooks.

## 6. One process per subagent session

Two processes writing one session file would corrupt it. That could happen with a second pi on the same session, or when a session is reopened while the old child is still exiting.

A `<run id>.lock` beside the session file names the **child** process and its start time. It is taken before the first prompt, removed when the child exits, and checked before every start. This process's own exiting child is waited for; any other live holder means the message is refused. A lock is stale when its process is gone, is a zombie (a killed parent's child stays one where init does not collect it), or started at another time. Where `ps` is missing, as on Windows, only the pid is checked. A lock that cannot be written does not stop the work.

Known limit: a second pi shows the state recorded when it opened the session, so a subagent running in the first appears as `interrupted` there.

## 7. Without pi-code

The session loads and continues as usual, and the entries stay in the file. Once pi-code is back, the subagents are listed again.

pi records which tools a session had. If the session was prompted while pi-code was uninstalled, all of pi-code's tools stay inactive in it after a reinstall, whatever this design does. `/tasks` and the widget still work, and `pi -c --tools +subagent,+subagent_message` turns the subagent tools back on.

## 8. Rejected

| Alternative | Why not |
|---|---|
| A `.run.json` file per run | Two sources of truth beside the session; the todo list's mechanism already does this |
| Recording the parent's pid in the lock | The child writes the session, and can outlive its parent |
| Delivering missed notices after a resume | Could repeat a question that has been answered |
| Trusting recorded worktree paths | Could run another repository's git hooks |
