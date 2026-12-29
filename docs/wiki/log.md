# Wiki log

Append only, newest last.

## [2026-12-23] reshape | Create the wiki for this fork's own documents

- Moved `docs/specs/subagent-messaging.md` to `subagents/messaging-design.md`, and `docs/specs/context-dedup.md` and `docs/specs/idle-compaction.md` to `design/`. Content unchanged apart from links and the date.
- Left the 19 upstream documents in place and listed them in the root index.
- Created `wiki-structure.md`.

## [2026-12-23] ingest | Delegation decisions

- Created `subagents/delegation-decisions.md`. Evidence: ten rounds of the delegation eval in `raw/delegation-eval/`.
- Open: delegating stays at about 60% whatever the wording, and is two to three times slower than the main agent doing the work.

## [2026-12-23] ingest | Subagent resume design

- Created `subagents/resume-design.md`.
- `subagents/messaging-design.md`: restoring subagents after a restart is no longer a non-goal, and D-10 links to the new page.

## [2026-12-24] ingest | Subagent start and MCP servers

- `subagents/messaging-design.md` §6.5: the first `prompt` of a process gets `MCP_TIMEOUT` on top of its 30 s. Evidence: with an MCP server that exits at once, every subagent failed with `prompt got no answer within 30000 ms`, because the child waited 30 s for the server too.

## [2026-12-29] ingest | Fork design

- Created `subagents/fork-design.md`: subagents that start from a copy of the main conversation. Evidence: `tests/e2e/fork.test.ts`, which compares the requests of the main agent and the fork in three API formats.
- Open: how much a real model API serves from its cache for a fork has not been measured.
