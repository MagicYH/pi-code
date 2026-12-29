# Subagent Extension

Delegate tasks to specialized subagents with isolated context windows. Every subagent
runs in the background in its own `pi --mode rpc` process; the orchestrating agent is
notified each time one finishes a turn and can message it at any time. The design is
[`docs/wiki/subagents/messaging-design.md`](../../docs/wiki/subagents/messaging-design.md); the
user-facing summary is [`docs/subagents.md`](../../docs/subagents.md).

## Features

- **Fully asynchronous**: `subagent` returns at once with a run id; `tasks: [...]` starts up to 8 independent runs in one call
- **Two-way messaging**: `subagent_message({to, message, delivery})` steers a running subagent, wakes an idle one, or restores a closed one from its session
- **Turn notifications**: batched `<subagent-notification>` messages with outcome, output (50 KB cap), usage, and any `NEEDS_INPUT:` question
- **Questions wait for a free orchestrator**: a `NEEDS_INPUT:` question is held while the orchestrating agent is mid-turn, then the unanswered ones go out together, in one notice of their own, once it settles; the system prompt lists unanswered questions every turn
- **Work record and routing**: each run records its task, the messages it got and a `SUMMARY:` line per turn; status, notices and the widget show them so follow-ups go to the subagent that did the related work and unrelated work gets a new one
- **Bounded processes**: at most 8 live children, idle ones closed after 10 minutes or evicted for a queued run, rebuilt transparently with `--session`
- **Persistent sessions**: kept under `subagents/<parent session id>/`, out of `/resume`, pruned after 30 days
- **Restored with the session**: reopening a session lists the subagents it had, and a message continues any of them from its history
- **Forks**: `agent: "fork"` starts from a copy of the main conversation, in a session of its own that names the main one ([design](../../docs/wiki/subagents/fork-design.md))
- **No recursion, no UI**: a child has no `subagent`, `subagent_message` or `question` tool (in a fork they are declared but refuse), and its dialogs are cancelled
- **Controls**: `status`, `cancel`, `/tasks send|stop`, a TUI widget listing up to 5 subagents (active first); `pi -p` waits for its subagents

## Structure

```
subagent/
├── README.md            # This file
├── index.ts             # The extension: tools, session hooks, /tasks and /agents
├── agents.ts            # Agent discovery and frontmatter
├── child.ts             # How a child is configured: CLI args, prompt, memory, hooks env
├── tools.ts             # What the two tools declare, in the main agent and in a fork
├── fork.ts              # Forks: copying the conversation, its origin marker, the first prompt
├── fork-child.ts        # What the extension does inside a fork
├── modes.ts             # The project-agent gate and a run's spawn spec (prepareLaunch)
├── rpc-child.ts         # One RPC child process: JSONL framing, commands, UI auto-cancel, shutdown
├── run-manager.ts       # Run registry and state machine: slots, queue, idle close, rebuild, messages
├── run-events.ts        # Folding a child's events into its run (usage, activity, output tail)
├── run-types.ts         # Run state and data shapes
├── notifier.ts          # Batching notices into one notification per session
├── registry-text.ts     # Text for notifications, status, /tasks and /agents
├── run-log.ts           # The record of each run in the parent session, and restoring from it
├── run-lock.ts          # One process at a time per subagent session
├── session-store.ts     # Where subagent sessions persist and their pruning
├── descendants.ts       # Whether an idle child still has background processes
├── run.ts               # Synchronous print-mode runner, for agent hooks and fork skills
├── types.ts             # That runner's result shape
├── render.ts            # Token formatting and a transcript's final text
├── worktree.ts          # isolation: worktree setup and teardown
├── params.ts            # The tool schemas
├── agents/              # Bundled builtin agents, always available (lowest precedence)
│   ├── explore.md       # Explore: fast read-only codebase exploration
│   ├── plan.md          # Plan: read-only implementation planning
│   ├── general-purpose.md   # general-purpose: full capabilities
│   └── fork.md          # fork: listed for the model; configured by fork.ts, not by this file
```

## Installation

Installed with pi-code (`pi install npm:@magicyh/pi-code`); nothing to set up separately.

## Security Model

This tool executes a separate `pi` subprocess with a delegated system prompt and tool/model configuration.

**Project-local agents** (`.pi/agents/*.md`) are repo-controlled prompts that can instruct the model to read files, run bash commands, etc.

**Default behavior:** Loads the bundled builtin agents (Explore, Plan, general-purpose, fork) plus **user-level agents** from `~/.claude/agents` and `~/.pi/agent/agents`. A user or project agent with the same name overrides a builtin. Discovered agents and their descriptions are listed in the system prompt each turn, so the model can pick one itself; project agent descriptions appear only once the project is approved.

Project-local agents (`.claude/agents`, `.pi/agents`) load once the project is approved: a default call resolves `agentScope` to `"both"` for an approved project and `"user"` otherwise, and an explicit `agentScope` still narrows or widens it. Every invocation passes the project-agent gate either way.

When running interactively, the tool prompts for confirmation before running project-local agents. `confirmProjectAgents: false` skips that prompt for a project you have already approved; an unapproved project is still asked about.

## Usage

```
Use Explore to find all authentication code
Start two Explore agents: one to find models, one to find providers
Ask the auth subagent to use OAuth instead
```

## Tools

| Call | Description |
|------|-------------|
| `subagent({ agent, task, name? })` | Start one subagent in the background |
| `subagent({ agent: "fork", task, name? })` | The same, starting from a copy of this conversation |
| `subagent({ tasks: [...] })` | Start up to 8 independent subagents |
| `subagent({ status: true })` / `status: "<id or name>"` | List this session's subagents / show one in detail |
| `subagent({ cancel: "<id or name>" \| "all" })` | Stop subagents; a message resumes them later |
| `subagent_message({ to, message, delivery? })` | `auto` (default), `steer`, `follow_up`, or `interrupt` |

`chain` was removed (start the next subagent after the previous one reports);
`resume: "<id>", task` still works and maps onto `subagent_message`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PI_CODE_SUBAGENT_MAX_LIVE` | 8 | Child processes alive at once |
| `PI_CODE_SUBAGENT_IDLE_TTL_MS` | 600000 | Idle time before a child is closed; 0 closes it after every turn |
| `PI_CODE_SUBAGENT_STALL_MS` | 600000 | How long a running subagent may send nothing before the orchestrating agent is told |
| `PI_CODE_SUBAGENT_SESSION_RETENTION_DAYS` | 30 | Days to keep subagent session files |

## Agent Definitions

Agents are markdown files with YAML frontmatter:

```markdown
---
name: my-agent
description: What this agent does
tools: read, grep, find, ls
disallowedTools: write, edit
model: gpt-oss:20b
effort: high
---

System prompt for the agent goes here.
```

Claude Code fields map onto pi where a sensible seam exists: `tools` and
`disallowedTools` (comma string or YAML list) become pi's `--tools` /
`--exclude-tools`; `effort` becomes the `:thinking` suffix on a pinned model, or
`--thinking` when no model is pinned;
`permissionMode: plan` selects a read-only toolset unless `tools` is set. Model
aliases (`sonnet`, `opus`, `haiku`, `fable`) resolve against the models this machine
is authenticated for, falling back to the session's default model when that tier is
unavailable; `inherit` is the session model by definition. `skills` names skills to preload: their bodies are inlined into the child's
prompt, since a child pi process does not inherit the parent's skill discovery, and
a name that resolves to nothing is reported in the prompt rather than dropped.
Fields with no pi seam are ignored, each verified against pi's CLI rather than
assumed: `mcpServers` (a child reads MCP config from files, and writing config
into the workspace to fake it would be worse than the gap). `maxTurns` and
`memory` are honored (turn cap enforced at the turn boundary; per-agent memory
directories injected into the child's prompt). `isolation: worktree` is honored:
the child runs in a temporary git worktree branched from the repository's default
branch, removed afterwards when the agent made no changes and reported in the
run's output when kept; a run that cannot get its worktree fails rather than
touching the real checkout, and an unrecognized `isolation` value rejects the
definition. Divergence: pi sets the child's working directory into the worktree
but does not police commands that navigate back out, which Claude additionally
enforces per call.

**Locations:**
- `~/.claude/agents/*.md`, `~/.pi/agent/agents/*.md` - User-level (always loaded; `~/.pi` wins a name conflict)
- `.claude/agents/*.md`, `.pi/agents/*.md` - Project-level (an approved project, or an explicit `agentScope` of `"project"`/`"both"`; `.pi` wins a name conflict)

Project agents override user agents with the same name when both scopes are in play.

## Builtin Agents

| Agent | Purpose | Tools |
|-------|---------|-------|
| `Explore` | Read-only search for answers that take several rounds of searching and reading | read, grep, find, ls |
| `Plan` | Read-only plan for a non-trivial change: steps, files, risks | read, grep, find, ls |
| `general-purpose` | Self-contained multi-step work, or independent work in parallel | (all default) |

No model is pinned: each runs on the session's default model.

## Errors

- A child that exits mid-turn is reported as crashed with its stderr tail; a message restores it from its session when that survived.
- A turn whose model call failed ends with outcome `error` and the provider's message.
- A child that cannot start (spawn failure, no handshake, a session that does not restore) is reported as crashed.
- Esc interrupts only the main agent; stop subagents with `cancel` or `/tasks stop`.
