# Subagents

How pi-code's subagents are designed and why. To use them, start with [the feature page](../../subagents.md).

| Page | What it covers |
|---|---|
| [`messaging-design.md`](messaging-design.md) | Technical design of asynchronous subagents and two-way messaging: states, protocol, notifications, limits (in Chinese) |
| [`resume-design.md`](resume-design.md) | How subagents are restored when their session is resumed: the record, states, trust, locking |
| [`fork-design.md`](fork-design.md) | Forks, subagents that start from a copy of the main conversation: the copy, its origin marker, what stays identical for the prompt cache |
| [`delegation-decisions.md`](delegation-decisions.md) | Why the subagent prompt text and the 50 KB report cap are what they are, with test results |
