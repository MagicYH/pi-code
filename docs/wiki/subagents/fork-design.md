---
last_updated: 2026-12-29
---

# Forks: subagents that start from the main conversation

Status: implemented in [`extensions/subagent/`](../../../extensions/subagent). It extends the [messaging design](messaging-design.md) and the [resume design](resume-design.md). Verified with pi 1.11.0.

## 1. Goals

1. **The fork has the whole conversation**, as after pi's `/clone`: nothing is summarized or left out.
2. **Its session is kept**, like any subagent's, and can be resumed.
3. **The main session is never touched by the fork.** It gets what it gets from every subagent: the tool result, the notifications and the `subagent-run` record.
4. **A fork's session says which session it came from**, and at which entry.
5. **The main agent's prompt cache applies to it**: a fork's requests begin exactly like the main agent's.

Not goals: a worktree for a fork, forks of forks, a user command (`/fork` is pi's), a fork in plan mode (the `subagent` tool is off there).

## 2. Decisions

| # | Decision | Reason |
|---|---|---|
| F-1 | A fork is `agent: "fork"` of the `subagent` tool | Notifications, messages, `/tasks`, the widget, limits and resuming come with it |
| F-2 | Same model, thinking level, tools, system prompt and directory as the main agent | The cache (§4), and a history that describes this directory |
| F-3 | It cannot start subagents or ask the user | As for every subagent |
| F-4 | Its first prompt says that the conversation is background and only the task is its work | The history is full of other requests and open todos |
| F-5 | The main agent may choose a fork by itself, only when the work depends on the discussion and a task text could not carry it | A fork pays for the whole conversation |

## 3. The copy

`cloneSession` in `fork.ts` writes the active branch to `subagents/<main session id>/`, beside the other subagents' sessions:

1. a header with its own session id and `parentSession`, the main session's file;
2. the branch's entries, unchanged, ids included;
3. a result for every tool call still open. The call that made the fork says so; for others running at the same time, the result went to the main agent;
4. a custom entry `subagent-fork` with `runId`, `parentSessionId`, `parentSession`, `parentEntryId` (the last entry copied) and `tools` (those active in the main agent).

pi's `/clone` does steps 1 and 2 by opening the session file again. **Opening can write**: pi adds a line break when the last line is unfinished. The copy is therefore made from the entries in memory, and the main session's file is not opened at all.

`parentSession` is left out for a `--no-session` parent, whose id is still in the marker. The marker is a custom entry, which the model never sees. `subagent({status: "<id>"})` shows the origin.

Other subagents' session files have no such marker. Their origin follows from their directory's name, the main session's id, and from the record in the main session.

## 4. Inside a fork

A model API's cache holds for a request only as far as it begins like an earlier one, in the order tools, system prompt, messages. pi records the tools and the system prompt in the session and restores tools, model and thinking level when it opens one. A first try that ran a copy as an ordinary subagent still lost the cache from the first byte: a child registers fewer tools, and its extensions build another prompt. So, with `PI_CODE_SUBAGENT_FORK=1` set beside `PI_CODE_SUBAGENT=1`:

| What | In a fork | Where |
|---|---|---|
| `subagent`, `subagent_message` | Declared as in the main agent; calling them is refused | `fork-child.ts`, `tools.ts` |
| Tools that are off in the main agent | Turned off, from the marker's `tools` | `fork-child.ts` |
| System prompt | Put back to the sections the session recorded | `fork-child.ts` |
| Additions to the prompt by other extensions | None: the recorded prompt holds them | `internal/prompt-options.ts` |
| `bash` | Declared with `run_in_background` if the main agent's was; running in the background is refused, as in every subagent | `background-bash.ts` |
| `prompt_cache_key` (OpenAI) | The main session's id | `fork-child.ts` |
| Memory | The main agent's index and tool, not hidden as in other subagents | `memory.ts` |
| An active `/goal`, a plan being carried out | Not continued: they are the main agent's | `goal.ts`, `plan-mode/index.ts` |

What other subagents are told in their system prompt, a fork is told in its first prompt (`forkPrompt`).

A tool whose declaration depends on the kind of session needs the same care as `bash`: the request comparison in [`fork.test.ts`](../../../tests/e2e/fork.test.ts) is what finds it.

## 5. Resuming

- The `subagent-run` record has `fork.parentEntryId`. A restored fork runs as the built-in one, even if an agent named `fork` has been defined since.
- A fork's session file exists before its process does. Whether the task reached it is read from the file: if no user message follows the marker, the next message brings the task along.
- A fork whose file is gone counts as crashed. It is not started afresh, as another subagent that never had a turn is: the conversation it was made from has moved on.

## 6. Limits

- How much a real API serves from its cache for a fork has not been measured. The tests show that the requests are the same, for Anthropic Messages, OpenAI Completions and OpenAI Responses.
- The fork and the main agent edit the same files, with nothing between them but the instruction in the first prompt.
- Extensions given to the main pi with `-e` are not passed on to a fork, or to any other subagent. Tools they add are then missing in it, and the cache does not apply.
