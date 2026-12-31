# pi-code documentation

Every document in the repository. Why some live outside this directory: [Wiki Structure](wiki-structure.md).

## Start Here

1. [README](../../README.md): what pi-code does and how to install it.
2. [CLAUDE.md, @imports, and rules](../claude-md.md): how your Claude configuration reaches pi.
3. [Subagents](../subagents.md): the main difference from the upstream repository.

## Common Tasks

| Task | Read |
|---|---|
| Use my Claude hooks, MCP servers, skills or plugins | [Hooks](../hooks.md), [MCP](../mcp.md), [Skills](../skills.md), [Plugins](../plugins.md) |
| Stop pi from loading Claude's `managed-settings.json` | [Settings `env`](../settings-env.md#turning-the-managed-directory-off) |
| Define a subagent, or find out what a running one is doing | [Subagents](../subagents.md) |
| Change the subagent prompt text or the report cap | [Delegation decisions](subagents/delegation-decisions.md) |
| Change how subagents run or exchange messages | [Messaging design](subagents/messaging-design.md) |
| Change how subagents are restored with their session | [Resume design](subagents/resume-design.md) |
| Change how forks copy the conversation | [Fork design](subagents/fork-design.md) |
| Run the tests before a push | [CLAUDE.md](../../CLAUDE.md), [End-to-end tests](../../tests/e2e/index.md) |
| Cut a release | [CONTRIBUTING](../../CONTRIBUTING.md) |
| Add or move a document | [Wiki Structure](wiki-structure.md) |

## Wiki

| Page | What it covers |
|---|---|
| [`subagents/`](subagents/INDEX.md) | [Messaging design](subagents/messaging-design.md) (Chinese), [resume design](subagents/resume-design.md), [fork design](subagents/fork-design.md) and [delegation decisions](subagents/delegation-decisions.md) |
| [`design/`](design/INDEX.md) | Designs of this fork's features: [context dedup](design/context-dedup.md), [idle compaction](design/idle-compaction.md) |
| [`wiki-structure.md`](wiki-structure.md) | Where a document goes and what to update with it |
| [`log.md`](log.md) | What changed in the wiki |
| [`raw/`](raw/) | Evidence: [delegation eval results](raw/delegation-eval/README.md) |

## Feature pages

| Page | What it covers |
|---|---|
| [`background-bash.md`](../background-bash.md) | `run_in_background`, commands that move to the background at their timeout, `task_stop` |
| [`claude-md.md`](../claude-md.md) | `CLAUDE.md`, `@imports` and path-scoped rules beyond what pi loads |
| [`commands.md`](../commands.md) | Custom slash commands from `.claude/commands` |
| [`goal.md`](../goal.md) | `/goal`: keep working until a completion condition holds |
| [`hooks.md`](../hooks.md) | Claude Code hooks on pi's lifecycle events |
| [`mcp.md`](../mcp.md) | MCP servers from Claude's configuration |
| [`memory.md`](../memory.md) | Per-repository memory with an index injected into the session |
| [`monitor.md`](../monitor.md) | Watch a background command and react to its output |
| [`output-styles.md`](../output-styles.md) | Claude output styles |
| [`plugins.md`](../plugins.md) | Installed Claude marketplace plugins |
| [`session-extras.md`](../session-extras.md) | Project trust, plan mode, todos, checkpoints, questions, notifications and other small extensions |
| [`settings-env.md`](../settings-env.md) | `env` blocks from settings, the switch for the managed directory, `--settings` and `--setting-sources` |
| [`skills.md`](../skills.md) | Skills from `.claude/skills` |
| [`statusline.md`](../statusline.md) | Claude `statusLine` commands |
| [`subagents.md`](../subagents.md) | Background subagents: launching, messaging, notifications, agent definitions |
| [`web.md`](../web.md) | WebSearch and WebFetch |

## Upstream designs

| Page | What it covers |
|---|---|
| [`context-imports-prompt-options.md`](../specs/context-imports-prompt-options.md) | Deliver context memory through pi's prompt options |
| [`mcp-native.md`](../specs/mcp-native.md) | Hand MCP servers to pi's built-in MCP support |
| [`settings-flags.md`](../specs/settings-flags.md) | Claude's `--settings` and `--setting-sources` flags |
