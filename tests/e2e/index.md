# End-to-end tests

The tests here run real pi processes, not stand-ins: the pi devDependency, loading pi-code from this checkout. Only the model is fake. [`fixtures/faux-model.ts`](fixtures/faux-model.ts) is a pi extension that registers a scripted `faux` provider and plays every side: the orchestrating agent, and each subagent child (told apart by `PI_CODE_SUBAGENT`). A keyword in the user's prompt picks the orchestrator's script. Nothing touches the network, and no API key is needed.

A unit test against [`../fixtures/fake-pi-rpc.mjs`](../fixtures/fake-pi-rpc.mjs) is not an end-to-end test. Pushes must pass these tests; see [`CLAUDE.md`](../../CLAUDE.md).

## Running

```bash
npm run test:e2e                          # this directory only
npx vitest run tests/e2e/subagent.test.ts # one file
npm run check                             # everything, these included
```

Requirements: `npm ci` has run, the platform is not Windows, and the TUI tests also need `tmux`. A test whose requirement is missing is skipped, not failed, so check the vitest summary for skips.

Each test makes a throwaway workspace with its own `HOME` and pi agent dir. pi never reads the developer's config. Provider credentials are stripped from the environment, and every test checks that no process is left running in the workspace.

## Files

| File | What it is |
|---|---|
| [`helpers.ts`](helpers.ts) | Workspace setup (settings, a stored faux key), the pi environment, the leftover-process check, `runPi` (one headless run), and `startTui` (interactive pi in a tmux server of its own, with extra arguments such as `-c`), and `Pi` (a parent in `--mode rpc` driven over stdin) |
| [`fixtures/faux-model.ts`](fixtures/faux-model.ts) | The scripted model. Orchestrator scripts: `ASK`, `PARALLEL`, `WIDGET`, `MANY`, `CANCEL`, `STALL`, `ROUTE`, `QUEUE`, `TODO`, `TRACKING`, `PANELS`, `MCPTOOL`, `CONTEXT`, `SUBCTX`, `ATTACH`, `IDLE`, `TRIO`, `FORKS`; also answers pi's compaction summary request |
| [`subagent.test.ts`](subagent.test.ts) | Headless runs: `pi --mode json -p` as the parent, `pi --mode rpc` children |
| [`subagent-resume.test.ts`](subagent-resume.test.ts) | Subagents after the main pi process restarts: `pi --mode rpc` parents driven over stdin, one after another on the same session, and the TUI |
| [`fork.test.ts`](fork.test.ts) | Forks: RPC parents with the scripted model, and with a local HTTP server in place of the model API, to compare the requests that go out |
| [`mcp-startup.test.ts`](mcp-startup.test.ts) | `pi --mode rpc` as the parent, with an MCP server in the Claude config that brings no tools |
| [`questions.test.ts`](questions.test.ts) | `pi --mode rpc` as the parent (questions are held only in an interactive or RPC parent), driven over stdin |
| [`tui-widget.test.ts`](tui-widget.test.ts) | Interactive pi in a tmux pane; reads the screen (subagents widget, todo list) and clicks the subagents widget (SGR mouse reports sent with `send-keys -l`) or presses its shortcut |
| [`prompt-preview.test.ts`](prompt-preview.test.ts) | Interactive pi in a tmux pane, with `UserPromptSubmit` hooks the test holds open and releases; reads the screen |
| [`hook-paths.test.ts`](hook-paths.test.ts) | Headless runs (`pi -p`) with a `PreToolUse` hook that guards a folder |
| [`idle-compaction.test.ts`](idle-compaction.test.ts) | Interactive pi in a tmux pane with the idle time cut to seconds; reads the screen, the session file, and what a `PreCompact` hook received |
| [`round-time.test.ts`](round-time.test.ts) | Interactive pi in a tmux pane; reads the round time above the editor, in the conversation and in the session file |
| [`plugin-mcp.test.ts`](plugin-mcp.test.ts) | Headless runs with an installed Claude plugin that ships an MCP server |
| [`managed-settings.test.ts`](managed-settings.test.ts) | Headless runs on a machine with a Claude managed directory. [`fixtures/managed-dir.mjs`](fixtures/managed-dir.mjs), preloaded into pi and its subagents, redirects reads of the fixed system path to the workspace |
| [`todo-guidance.test.ts`](todo-guidance.test.ts) | Headless runs where the model reports which instructions on the todo tool reached it |
| [`context-dedup.test.ts`](context-dedup.test.ts) | A directory with an `AGENTS.md` at three levels: headless runs where the model (parent or subagent) counts what reached its system prompt or a tool result, and the startup report in the TUI |

## Cases

### `subagent.test.ts` (headless)

| Case | Script | Checks |
|---|---|---|
| delegates, answers the subagent question, and reports its result | `ASK` | Child asks with `NEEDS_INPUT`; parent answers with `subagent_message`. Child has no `subagent` or `question` tool, its prompt carries the note, and its rules say nothing about delegating. Session file is under `subagents/<parent id>/`. No leftover processes; the global `settings.json` is unchanged. |
| rebuilds a subagent closed after its turn from its session file | `ASK` with `PI_CODE_SUBAGENT_IDLE_TTL_MS=0` | The answer reaches a closed child, which is rebuilt from the same session file. |
| runs several subagents from one call and waits for all of them | `PARALLEL` | Two runs from one `tasks` call; `pi -p` waits for both results. |
| records what each subagent did and shows it when routing the next piece of work | `ROUTE` | Parent system prompt carries the routing rules, lists `subagent` in its tool list, and has the rules on when to use subagents. Child is asked for a `SUMMARY:` line. b's notice lists a with its task and summary. `status` shows both runs' task and latest result. |
| tells the main agent when a subagent goes quiet, and ends with its answer if nothing more comes | `STALL` with `PI_CODE_SUBAGENT_STALL_MS=3000` | A subagent inside a silent 47 s command is reported once, with its current tool, and not stopped. The parent answers without its result; after a second quiet period `pi -p` exits with that answer. No leftover processes. |
| cancels a working subagent and ends its tool processes | `CANCEL` | `cancel` stops a run inside a 47 s bash command. The parent exits promptly. The command's processes are gone. |

### `subagent-resume.test.ts` (RPC parent, and the TUI through tmux)

Every case starts from `TRIO`: a idle, b inside a 47 s bash command, c waiting for an answer.

| Case | Script | Checks |
|---|---|---|
| lists the three subagents it had and resumes each from its history | `TRIO` | After quit and `pi -c`, `status` lists the same ids as idle, interrupted and needs input, and the system prompt names them as restored. A message to each, by name or id, is answered from its history; only b is told it was interrupted. No new session files. A second restart shows all three idle. No leftover processes. |
| restores the same after the main process was killed | `TRIO` | The same list after `SIGKILL` of the parent; the lock it left behind does not stop b from resuming. No leftover processes. |
| brings them back when the session is left and returned to at once, and gives a clone none | `TRIO` | `new_session` then `switch_session` back lists all three, and b resumes while its old process may still be exiting. A cloned session has no subagents. No leftover processes. |
| does not let a second pi on the same session take over a live subagent | `TRIO` | The second pi lists them, and a message to a is refused as in use by another pi process; once the first has quit it is accepted. No leftover processes. |
| leaves the session usable without pi-code, and lists the subagents again once it is back | `TRIO` | With pi-code removed from `settings.json`, the session loads with the same messages, none of them a `subagent-run` record, and answers a prompt; the records stay in the file. With it back, `/tasks` lists the three; the model has the tools again with `--tools +subagent,+subagent_message` (pi keeps tools a session dropped inactive), and b resumes. No leftover processes. |
| does not keep a headless run waiting for an interrupted subagent, or lose them to a rewound branch | `TRIO` | `pi -c -p` answers and exits. With the session's leaf moved back to its first message, as `/tree` does, all three are still listed. No leftover processes. |
| shows the three subagents again without starting any, and /tasks send resumes one | `TRIO` (TUI) | After `/quit` and `pi -c` the widget shows the three with their states, and no child process exists. `/tasks send b` resumes it. `/tasks stop all` clears the widget. No leftover processes. |

### `fork.test.ts` (RPC parent)

| Case | Script | Checks |
|---|---|---|
| starts from the whole conversation, in a session of its own that names the main one | `FORKS`, `GO` | The fork reports the conversation's first prompt and the todo added earlier in the same turn; its `subagent` call is refused. The main session file is the only one outside `subagents/`, has only been appended to, and holds nothing of the fork's. The fork's file, under `subagents/<parent id>/`, has the main branch entry for entry, `parentSession` in its header and one origin marker naming run, session and entry. No leftover processes. |
| is listed with its origin after a restart and continues from its own history | `FORKS`, `TELL` | After quit and `pi -c`, `/tasks` lists the fork as idle; a message is answered from its history, in the same session file. No leftover processes. |
| gets its task on resume when pi was gone before it did | `FORKS`, `TELL` | The fork's file is cut back to its origin marker, as a kill between the copy and the first prompt leaves it. The next message brings the task with it. No leftover processes. |
| forks several times from one call, and from a session that is not saved | `FORKS`, `PAIR` with `--no-session` | Two forks from one `tasks` call both report from the conversation; no main session file exists. No leftover processes. |
| begins exactly like the main agent's request, so its cache applies (one case each for `anthropic-messages`, `openai-completions`, `openai-responses`) | the stand-in server in the test | With a model and thinking level that are not the default, an appended system prompt, a CLAUDE.md, a memory index and an MCP tool: apart from the messages the fork's first request is identical to the one that forked it (tools, system prompt, model, thinking, cache key), and its messages begin with that request's. Anthropic cache markers are left out of the comparison: they move to the newest message. No leftover processes. |

### `mcp-startup.test.ts` (RPC parent)

| Case | Script | Checks |
|---|---|---|
| waits out a server that never answers, and then does the work | `PARALLEL` | The server never answers. Each child waits for it for `MCP_TIMEOUT` (30 s) before it takes its task; the parent does not call that a failed start, and reports both results. No leftover processes. |
| does not wait for a server that exits at once | `PARALLEL` | Both results within 20 s. No leftover processes. |

### `questions.test.ts` (RPC parent)

| Case | Script | Checks |
|---|---|---|
| holds questions while the orchestrator is busy, then sends the unanswered ones as one notice | `QUEUE` | a, b and c each ask a question while the parent is busy with bash and `status` calls, until all three have asked; the parent answers c unasked, then ends its turn with `BUSY DONE`. No question notice reaches the busy turn. Exactly one arrives after it, listing a and b (merged) and not c (answered). The notice tells the parent to name the asking subagent when it relays a question to the user. The parent answers both and reports all three results. No leftover processes. |

### `tui-widget.test.ts` (real TUI via tmux)

| Case | Script | Checks |
|---|---|---|
| lists each subagent with its work, active first, and clears once all are stopped | `WIDGET` | Header counts; a running subagent shows the work it was given and a running time that keeps counting while the main agent is idle, an idle one its `SUMMARY` and how long it ran. The running one is listed first; after `/tasks stop b` the idle one is listed before the stopped one. `/tasks stop all` clears the widget. No leftover processes. |
| folds runs past the first five away, and a click lists them all and folds them again | `MANY` | Seven runs (b running, c1 to c6 idle): five listed and `… 2 more (ctrl+alt+s or click to show all)`. A left click on that line lists all seven, each once, and `▴ show fewer (ctrl+alt+s or click)`; a click on a row folds them again. `Ctrl+Alt+S` (`C-M-s`) expands and folds the same way. `/tasks stop all` clears the widget. No leftover processes. |
| offers the shortcut alone in regular mode, where the terminal owns the mouse | `MANY` with `tuiMode: "regular"` | Five listed and `… 2 more (ctrl+alt+s to show all)`, no click offered. `Ctrl+Alt+S` lists all seven with `▴ show fewer (ctrl+alt+s)` and folds them again. `/tasks stop all` clears the widget. No leftover processes. |
| reminds the model of an unfinished list and clears the list once every todo is completed | `TODO` | A turn that ends with #2 and #3 both in progress leaves `Todos (1/3)` on screen, with both marked in progress and #3 under its activeForm. The next run's system prompt carries the todo reminder (`reminded=yes`); the model completes both, and once the run settles the widget is gone and `/todos` lists nothing. No leftover processes. |

### `todo-guidance.test.ts` (headless)

| Case | Script | Checks |
|---|---|---|
| in the tool description and the rules by default | `TRACKING` | The model is told when to use the todo tool in both places. No leftover processes. |
| still in the tool description under an output style that replaces the rules | `TRACKING` with a custom output style without `keep-coding-instructions` | The style removes pi's rules, and the tool's description still says when to use it. No leftover processes. |

### `prompt-preview.test.ts` (real TUI via tmux)

| Case | Script | Checks |
|---|---|---|
| shows a submitted prompt at once and names the hook it waits for | `PLAIN` | While the hook is held open the prompt is on screen, then `Waiting for hook:` names that hook and not the one that finished. Once released, the answer arrives, the line is gone, and the prompt is on screen exactly once. No leftover processes. |
| takes a blocked prompt off the screen and says why | `PLAIN` | The prompt is on screen while the hook is held open; after it exits 2, its reason is shown, the prompt is gone and the model is not asked. No leftover processes. |

### `hook-paths.test.ts` (headless)

| Case | Script | Checks |
|---|---|---|
| blocks the read of a guarded folder whose name starts with @ | `SECRET` | The model reads `@secret/key.txt`; the hook is told that same path and blocks it, so the content never reaches the model. No leftover processes. |
| lets that read through when another folder is guarded | `SECRET` | A guard on `secret/`, without the @, does not stop the read. No leftover processes. |

### `idle-compaction.test.ts` (real TUI via tmux)

Settings: `PI_CODE_IDLE_COMPACTION_MINUTES` of 3 or 6 seconds, `PI_CODE_IDLE_COMPACTION_MIN_PERCENT=1`, pi's `compaction.keepRecentTokens` at 10, and a user `PreCompact` hook matching `auto` that logs its payload.

| Case | Script | Checks |
|---|---|---|
| compacts once the session has been idle, reports it to PreCompact as auto, and only once | `IDLE` | After the answer, `Compacted while idle (` appears and the session file holds one `compaction` entry. The hook got `trigger: "auto"` and empty `custom_instructions`. Ten more idle seconds add no second compaction. No leftover processes. |
| does not compact while the user is typing, and does once they stop | `IDLE` | A key every second for 12 s (twice the idle time) leaves no `compaction` entry; once typing stops, the notice appears and there is one. No leftover processes. |
| does not compact when the context is below the minimum | `IDLE` with `PI_CODE_IDLE_COMPACTION_MIN_PERCENT=100` | No `compaction` entry and no notice after ten idle seconds. No leftover processes. |
| does not compact when it is turned off | `IDLE` with `PI_CODE_IDLE_COMPACTION=off` | The same. No leftover processes. |
| runs a prompt sent during the compaction once the compaction ends | `IDLE SLOWSUM` (the summary takes 8 s) | A prompt sent while `Compacting context...` shows is queued: its answer lands after the `compaction` entry, and both prompts are answered. No leftover processes. |

### `round-time.test.ts` (real TUI via tmux)

| Case | Script | Checks |
|---|---|---|
| shows a time each time the agent stops, without the wait for the subagent, and again after a resume | `ASK` | The agent stops three times: after starting the subagent, after answering its question, and with `REPORT`. Each stop has a line `Worked for …`, the last one below `REPORT`, and the session file holds one `round-time` entry per stop. The subagent sleeps a second before its question; that wait is between rounds, not in one. After `/quit` and `pi -c` the lines are on screen again. No leftover processes. |
| counts above the editor while the agent works and stands still once it stops, below the todos and the subagents | `PANELS` | `⏱ Working …s` counts while the agent sits in a five-second command. After `PANELS UP` it reads `⏱ Worked for …s` and does not change while subagent b's running time counts on. Top to bottom: todo list, subagents widget, this line, the editor. No leftover processes. |

### `plugin-mcp.test.ts` (headless)

| Case | Script | Checks |
|---|---|---|
| connects the server of a plugin whose .mcp.json has no mcpServers wrapper | `MCPTOOL` | The plugin's manifest names `./.mcp.json`, which lists its server at the top level, as OpenViking's does. The model finds `mcp__plugin_kit_echo__echo` declared, and its call returns the server's answer. No leftover processes. |
| says why a plugin's .mcp.json gave no servers | `MCPTOOL` | A file that is not JSON: the run still answers (`MCP MISSING`), and stderr names the plugin and the file. No leftover processes. |

### `context-dedup.test.ts` (headless, and the TUI through tmux)

Layout: `~/AGENTS.md`, `~/Project/AGENTS.md` and `~/Project/Source/AGENTS.md` share three sections under different titles and each has one of its own; cwd is `Source`.

| Case | Script | Checks |
|---|---|---|
| delivers each repeated section once and every file its own sections | `CONTEXT` | Each shared section reaches the system prompt once, each file's own section once, with one pointer in each of the two earlier files. No leftover processes. |
| delivers every copy with `PI_CODE_CONTEXT_DEDUP=off` | `CONTEXT` | Each shared section three times, no pointers. No leftover processes. |
| skips CLAUDE.md files that copy or link an AGENTS.md, whatever directory they are in | `CONTEXT` with `--approve` | Adds `~/.claude/CLAUDE.md` (a copy of `~/AGENTS.md`), `~/Project/CLAUDE.md` (a copy of the `AGENTS.md` beside it) and `Source/CLAUDE.md` (a link to the `AGENTS.md` beside it). Deduped: the same counts as the first case, no pointer for the skipped copies. Off: the two copies are delivered too (shared sections five times), the link still once. No leftover processes. |
| dedupes the memory a subagent loads for itself | `SUBCTX` | The parent delegates `CONTEXT` to a subagent, a `pi --mode rpc` child in the same directory; the child's own system prompt has the same counts as the first case. No leftover processes. |
| attaches pointers for a subdirectory CLAUDE.md and a scoped rule whose text is already in context | `ATTACH` with the project trusted | `Source/sub/CLAUDE.md` copies `Source/AGENTS.md`, and a rule scoped to `sub/**` is one of its sections. Reading `sub/notes.txt` attaches two pointers and no marked text. Off: the read's result carries both in full. No leftover processes. |
| reports the memory files and how alike they are when the session starts, and every section on /context-files | none (TUI) | Interactive pi shows the file list with sizes before and after, the similar pairs and the `/context-files` hint at startup; `/context-files` lists each file's sections as delivered there, only here, or also elsewhere. No leftover processes. |

### `managed-settings.test.ts` (headless)

The managed directory holds a `CLAUDE.md` and a `claudeMd` key, each with a mark of its own, or a `managed-mcp.json`.

| Case | Script | Checks |
|---|---|---|
| loads managed instructions by default, and not with piCode.managedSettings false | `CONTEXT` | Both marks reach the system prompt by default and neither with the setting off; `PI_CODE_MANAGED_SETTINGS=on` brings them back. No leftover processes. |
| keeps them out of a subagent too | `SUBCTX` | The subagent's own system prompt has both marks by default and neither with `PI_CODE_MANAGED_SETTINGS=off`. No leftover processes. |
| honors the switch in the user's Claude env block, but not in a project's | `CONTEXT` | A trusted project's `env` cannot turn it off, and the dropped key is reported on stderr; the user's `~/.claude/settings.json` can. No leftover processes. |
| lifts managed-mcp.json's exclusive control over the user's MCP servers | `MCPTOOL` | With an empty `managed-mcp.json` the user's server is missing; with the setting off its tool answers. No leftover processes. |

## Shell end-to-end scripts

These stay in [`scripts/`](../../scripts) because CI and the README call them by that path.

| Script | Model | Use |
|---|---|---|
| [`scripts/e2e-smoke.sh`](../../scripts/e2e-smoke.sh) | none: a dead-port provider | Headless wire-payload smoke, run in CI. Run it before every push. |
| [`scripts/e2e.sh`](../../scripts/e2e.sh) | a real model in `~/.pi/agent` | Quick tour of the TUI through tmux |
| [`scripts/e2e-full.sh`](../../scripts/e2e-full.sh) | a real model | Every README feature, model turns included (5–15 min) |

## Adding a case

1. If no script fits, add one to `fixtures/faux-model.ts`: a keyword in `FIRST_CALL`, or a step function like `route`. List it in the header comment.
2. Use `workspace()`, `piEnv()` and `leftovers()` from `helpers.ts`. End every test with the leftover-process check.
3. Add a row to the tables above.
4. Run the file several times. These tests start real processes, so timing problems show up as flakes.

## Known pi behavior these tests work around

When several pi processes start at once against one agent dir, a provider registered by an extension can be reported as unavailable ("No API key found for the selected model") in about 1 of 15 starts. `workspace()` stores a key for `faux` in `auth.json`, which avoids it. Details are in appendix A of [`docs/wiki/subagents/messaging-design.md`](../../docs/wiki/subagents/messaging-design.md).
