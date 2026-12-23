---
last_updated: 2026-12-23
---

# Compact the session while it is idle

Status: implemented in [`extensions/idle-compaction.ts`](../../../extensions/idle-compaction.ts). The defaults and the three open decisions below were confirmed as recommended.

## Problem and outcome

pi compacts only when a model call is about to happen or has just happened:

- `threshold`: after a response, or before the next request, once the context is past `contextWindow − reserveTokens`.
- `overflow`: after the provider rejects the request as too long, or the response is cut off by length; pi compacts and retries once.
- `manual`: `/compact`, RPC `compact`, or an extension calling `ctx.compact()`.

So compaction always happens while the user is waiting. They come back from a break, send a prompt, and first wait for a summary of the whole context. The provider's prompt cache has usually expired during the break as well, so that request reads the whole context again without the cache.

Outcome:

- When a TUI session has been idle for a while and its context is large, pi-code compacts it in the background. The next prompt starts from a short context.
- It never starts while the user is working: not during a run, not while they are typing, not with messages queued, not while a background subagent is running.
- The user sees that it happened and can cancel it with Esc, as with any compaction.

## Scope

| Where | Idle compaction | Why |
|---|---|---|
| Interactive TUI (`ctx.mode === 'tui'`), parent session | yes | The case above. |
| `pi -p`, `--mode json` | no | The process exits when the run ends; nothing is ever idle. |
| `--mode rpc` | no | The client owns the session's lifecycle. pi's handling of an RPC prompt that arrives during a compaction has not been checked. |
| Subagent children (`PI_CODE_SUBAGENT=1`) | no | An idle child is closed after `PI_CODE_SUBAGENT_IDLE_TTL_MS` (10 min) and rebuilt from its session file on the next message. Compacting it would spend tokens on a process nobody is looking at. |

## Settings

Read from pi's `settings.json` in the agent dir, the same file and `piCode` block as `piCode.contextDedup`. An environment variable overrides each setting, for one run or a test.

| Setting | Environment variable | Default | Meaning |
|---|---|---|---|
| `piCode.idleCompaction` | `PI_CODE_IDLE_COMPACTION` | `on` | `off` turns the feature off. |
| `piCode.idleCompactionMinutes` | `PI_CODE_IDLE_COMPACTION_MINUTES` | `30` | How long the session must be idle. Fractions are allowed (`0.05` is 3 s, for tests). `0` or a negative number turns the feature off. |
| `piCode.idleCompactionMinPercent` | `PI_CODE_IDLE_COMPACTION_MIN_PERCENT` | `50` | Compact only when the context uses at least this share of the model's context window (1–100). |

pi's own `compaction.enabled: false` also turns idle compaction off: someone who turned off automatic compaction does not want it to happen behind their back either. It and `compaction.keepRecentTokens` are read through pi's own `SettingsManager`, so the global and trusted project `settings.json` and per-model overrides resolve exactly as pi resolves them.

An invalid value falls back to the default, with one warning per process.

## Lifecycle

The extension has three states: **disarmed**, **armed** (a timer is running), and **compacting**.

| Event | From | To | Action |
|---|---|---|---|
| `agent_settled` (the run is over, and no retry, compaction or queued message follows) | any but compacting | armed | Start the timer for `idleCompactionMinutes`. |
| A key pressed in the terminal (`ctx.ui.onTerminalInput`) | armed | armed | Restart the timer: a draft in the editor means the user is still there. |
| `input` (a prompt is submitted), `agent_start` | armed | disarmed | Clear the timer. |
| `session_compact` with any reason other than idle | armed | disarmed | The context is already short. |
| `session_shutdown` (quit, `/new`, `/resume`, `/fork`, `/reload`) | any | disarmed | Clear the timer and the terminal listener. |
| Timer fires, every check below passes | armed | compacting | Call `ctx.compact()`. |
| Timer fires, user is busy (not idle, messages queued, or a background subagent running) | armed | armed | Wait another full interval and check again. |
| Timer fires, the context is below the minimum, or its size is unknown | armed | disarmed | Nothing to do until the next run. |
| Compaction ends (success, error, or cancel) | compacting | disarmed | Do not try again until the next `agent_settled`. |

Checks when the timer fires, in order:

1. `ctx.isIdle()` is true and `ctx.hasPendingMessages()` is false.
2. `runningBackgroundAgents()` (from `extensions/internal/background-agents.ts`) is 0. A running subagent's result starts a new turn, and the user may be waiting for it.
3. `ctx.getContextUsage()` returns a known `percent` (it is `null` right after a compaction) of at least `idleCompactionMinPercent`.
4. The context is larger than pi's `compaction.keepRecentTokens` (20,000 by default), and the branch does not already end in a compaction. Otherwise pi would find nothing to summarize and show "Nothing to compact" or "Already compacted" as an error, which matters for a model whose window is small enough that the minimum share is below what compaction keeps.

At most one idle compaction runs per idle period. Since a compaction is not an agent run, it fires no `agent_settled`, so the extension stays disarmed until the user's next run.

## Running the compaction

The extension calls `ctx.compact({ onComplete, onError })`. That is pi's manual path: it calls `abort()` first, which is harmless here because check 1 has just confirmed the session is idle. It uses pi's own summary prompt and compaction settings (`reserveTokens`, `keepRecentTokens`), so the result is the same as `/compact` with no arguments.

Just before the call, the extension sets a process-wide flag (`sharedSlot('idle-compaction-active')`, in a new `extensions/internal/idle-compaction-state.ts`). It clears the flag in `onComplete`, `onError`, `session_compact` and `session_compact_failed`. Other extensions read the flag to tell an idle compaction from a real manual one.

## What the user sees

- **While it runs**: pi's compaction indicator, with Esc to cancel. Because this is pi's manual path, the indicator is labelled as a manual compaction.
- **Typing while it runs**: pi's TUI already queues a submitted prompt during compaction and sends it once the compaction ends. The extension does not cancel the compaction on a keypress: the summary call has already been paid for, and Esc is there for anyone who would rather not wait.
- **Success**: pi redraws the transcript with the compaction summary, as for any compaction. pi-code adds an info notice: `Compacted while idle (<tokens before> → <estimated tokens after> tokens, idle <time>)`, the time in seconds below a minute and in minutes above.
- **Cancelled with Esc**: pi shows `Compaction cancelled`. No retry until the next run.
- **Error**: pi shows the error, as for `/compact`. No retry until the next run.

## Hooks

Claude's `PreCompact` and `PostCompact` matchers know two triggers: `manual` and `auto`. pi reports an idle compaction with reason `manual`, which would match `manual` hooks and pass an empty `custom_instructions` as if the user had typed `/compact`. The hooks extension reads the flag above and reports `trigger: "auto"` with an empty `custom_instructions` instead, in both events. A matcher may name `auto` or pi-code's own `idle`; one for `manual` no longer fires. A `PreCompact` hook that exits with code 2 blocks it, as for any automatic compaction. `SessionStart` with `source: "compact"` fires afterwards, as it does today.

## Other extensions

- `notify.ts`: a compaction is not an agent run, so it fires no `agent_end` or `agent_settled`, and no "done" notification.
- `goal.ts`: an idle goal check-in starts a run; when it settles, the timer is armed again.
- `status-line.ts`, `todo.ts`, `claude-rules.ts`: they already react to `session_compact`.

## Files

| File | Change |
|---|---|
| `extensions/idle-compaction.ts` | New extension: settings, timer, checks, notice. Pure helpers (settings parsing, the checks) are exported for unit tests. |
| `extensions/internal/idle-compaction-state.ts` | New: the shared flag. |
| `extensions/internal/pi-code-settings.ts` | New: the `piCode.*` reader, moved out of `context-dedup.ts` so both use it. |
| `extensions/hooks/index.ts` | `PreCompact` and `PostCompact` report `auto` while the flag is set. |
| `docs/session-extras.md`, `docs/hooks.md`, `README.md` | Document the feature, its settings and the hook trigger. |
| `tests/idle-compaction.test.ts` | Unit tests: settings and environment parsing, the transition table with fake timers and a stub `ctx`. |
| `tests/e2e/idle-compaction.test.ts` | End-to-end tests, below. |
| `tests/e2e/fixtures/faux-model.ts` | The `IDLE` script, which fills the context, and an answer to pi's summary request (slow when the conversation holds `SLOWSUM`). |
| `tests/e2e/helpers.ts` | `startTui` and `hasTmux`, moved out of `tui-widget.test.ts` and given extra environment variables. |
| `tests/e2e/index.md` | List the new cases. |

## End-to-end tests

Interactive pi in tmux with the faux model, as in `tui-widget.test.ts`, with `PI_CODE_IDLE_COMPACTION_MINUTES` set to a few seconds, `PI_CODE_IDLE_COMPACTION_MIN_PERCENT=1`, and pi's `compaction.keepRecentTokens` at 10 so one exchange leaves something to summarize.

| Case | Checks |
|---|---|
| compacts once the session has been idle | After a run settles, the screen shows the compaction summary and the `Compacted while idle` notice, and the session file gains one `compaction` entry. A `PreCompact` hook records `trigger: "auto"`. No second compaction follows without a new run. No leftover processes. |
| does not compact while the user is typing | Keys typed every second keep the timer from firing; once typing stops, it compacts. |
| does not compact below the minimum, or when turned off | With a high minimum percent, or `PI_CODE_IDLE_COMPACTION=off`, no `compaction` entry appears after several intervals. |
| a prompt sent during the compaction runs afterwards | The prompt is queued and answered once the compaction ends. |

## Decisions

Confirmed as recommended:

1. **On by default?** Yes. It spends one summary call per idle period, but only when the context is at least half full, and `piCode.idleCompaction: "off"` turns it off.
2. **Defaults**: 30 minutes idle, 50 % of the context window. Thirty minutes is well past the usual prompt-cache lifetime and long enough that the user has probably stepped away.
3. **A keypress during the compaction**: let it finish (above). The other choice is to cancel it on the first key, which keeps the user from ever waiting but throws away the summary call.

## Divergences from Claude Code

Claude Code shows "Compacted while idle". Its trigger and thresholds are not documented, so the defaults above are pi-code's own. The compaction indicator is labelled as manual, because pi offers extensions only its manual compaction path.
