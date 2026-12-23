---
last_updated: 2026-12-23
---

# Wiki structure

## Where a document goes

- **Upstream documents stay where they are.** pi-code is a fork of [ilovepixelart/pi-code](https://github.com/ilovepixelart/pi-code). The documents that came from it stay in `docs/*.md` and `docs/specs/`, because moving them makes every merge from upstream more likely to conflict. Edit them in place.
- **New documents go in `docs/wiki/`**, in the directory that owns the topic.
- **One topic has one owner.** Look for an existing page in the [root index](INDEX.md) first and update it; link to it instead of repeating it.

## Fixed parts

| Path | Purpose |
|---|---|
| `INDEX.md` | The entry point. Lists every document, the upstream ones included |
| `log.md` | What changed in the wiki and when. Append only |
| `raw/` | Evidence, such as test results. Never edited after it is added |

Everything else is created when content needs it. A page that outgrows one topic becomes a directory. Every directory with pages has an `INDEX.md`; `raw/` does not need one. Raw files do not map one to one to pages.

## When you change a document

1. Add, rename or remove its line in the directory's `INDEX.md` and in the [root index](INDEX.md), in the same change.
2. Set `last_updated` at the top of the page (pages under `docs/wiki/` only).
3. Add an entry to [`log.md`](log.md).

Write in English. [`messaging-design.md`](subagents/messaging-design.md) is still in Chinese; translate it when it next needs a substantial change.
