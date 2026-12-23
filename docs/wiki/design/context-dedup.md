---
last_updated: 2026-12-23
---

# Deliver repeated memory once, and report what is loaded

## Problem and outcome

pi loads one context file per directory, from cwd up to the filesystem root, plus the agent dir's own. It skips a file only when it has already loaded that path. Users keep the same guidelines at several levels: a measured setup had `~/AGENTS.md` (13,982 characters), `~/Project/AGENTS.md` (9,854) and `~/Project/Source/AGENTS.md` (9,667), all three with the same eleven sections. The first two were 76 % similar and the last two 94.5 %, so one set of rules reached the model three times. A `CLAUDE.md` linked or copied to the `AGENTS.md` beside it, or a `~/.claude/CLAUDE.md` that repeats `~/AGENTS.md`, reaches it twice.

Outcome:

- Each repeated piece of text reaches the model once, in its last copy, and every instruction is still in context.
- The same holds in every subagent and for memory a tool result attaches later.
- When a session starts, the user sees which memory files are loaded, what was removed from each, and how alike they are.

## One kind of file

Every memory file is compared with every other, whatever its name: `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`, the user's `~/.claude/CLAUDE.md`, unscoped rules, `@import`ed files and `--add-dir` files. They are compared in Claude's load order: managed, user, then each directory from the repository root down to cwd, with each import after its importer.

## The pass

[`extensions/internal/context-dedup.ts`](../../../extensions/internal/context-dedup.ts) walks the list backwards, so it removes a unit only when a later file has it.

**Why the last copy.** Context files run from the most general to the most specific, and where they disagree the later one wins. With versions X, X', X of a section at three levels, dropping the third X would leave X' as the last word. Dropping the first X leaves X', X, which reads the same as before.

**Normalisation.** Used only for comparing; the text delivered is the file's own.

- No byte order mark, CRLF read as LF.
- No line-end whitespace, and runs of blank lines count as one.
- Outside fenced code, a run of spaces or tabs after a line's indentation counts as one space. Indentation is compared as written (it nests lists), and so is fenced code (YAML, Python and Makefiles depend on it).
- Block-level HTML comments are already stripped before the pass.

**Steps**

| Step | Unit | Key | Removed when a later file has the key | Becomes |
|---|---|---|---|---|
| 1 | file | real path | yes | nothing: the file is skipped |
| 2 | file | sha256 of the normalised text | yes | nothing: the file is skipped |
| 3 | section: a heading and all under it | heading path + sha256 of the normalised text | yes | `[Section "<title>" omitted: same text in <path>, later in this context.]`, one pointer for a run of sections |
| 4 | paragraph of a section kept because it differs | heading path + sha256 of the normalised paragraph | yes | `[Paragraph omitted: same text in this section of <path>, later in this context.]`, one pointer for a run of paragraphs |

Steps 1–2 run in `file` mode. Steps 1–4 run in `section` mode, the default.

**Matching rules**

- Headings are ATX headings outside fenced code. A blank line inside a fence does not end a paragraph.
- A file's sole `#` heading with nothing before it is its title, not a scope, so `# Global rules` and `# Project rules` still match section by section. A lone `##` is a section: a rule file that is one section of an `AGENTS.md` matches it.
- The same paragraph under two different headings is not a repeat.

**Protections**

- Managed memory is never shortened and never shortens another file.
- Units under 48 characters are left alone, and a file whose result would not be shorter is delivered as it was.
- `InstructionsLoaded`, `@import` expansion, `claudeMdExcludes` and the approval gates work from the files as loaded.

**Pointers, not silence, inside a file.** A file with sections taken out and nothing in their place reads as if the general rules lacked them, and a model may take them as applying only to the deeper directory. One pointer line per run of removed sections costs about 100 characters. A whole file that repeats another is skipped without a trace, since nothing in it is left to misread, and the startup report lists it.

## Where it applies

| Delivery | Covered |
|---|---|
| pi 0.86 and later, context files in the prompt options | Every memory file, as one list in Claude's order |
| pi before 0.86, or a prompt an earlier extension forced | pi's own native blocks, rewritten in place by exact substring. The memory pi-code adds there sits in sections of its own, outside Claude's order |
| Subagent children | The same: each child is a `pi --mode rpc` process that loads pi-code. Explore and Plan load no context files, as before |
| A subdirectory `CLAUDE.md` or `CLAUDE.local.md` attached to a tool result | Compared with what the last run delivered: a whole file, or a whole section, already in context becomes `[Omitted: same content as <path>, already in this context.]` or `[Section "<title>" omitted: same text in <path>, earlier in this context.]` |
| A path-scoped rule attached to a tool result | The same |

Attachments compare whole files and whole sections only, never paragraphs. The copy in context comes first, so only the later one can go, and for a whole unit that changes nothing unless a third, different version sits between the two.

The index of what the last run delivered is shared between `context-imports`, which builds it, and `claude-rules`, which attaches the scoped rules, through a process-wide slot. Both reset it at session start.

## Report

**When a session starts.** Interactive sessions with two or more memory files get a notice. Print, JSON and RPC modes and subagent children get none. The memory is assembled exactly as a run assembles it, with pi's own loader (`loadProjectContextFiles`) for the native files, the unscoped rules `claude-rules` publishes, and the remembered answer to the external-import question, without asking it.

```
3 context files, 33,503 → 12,410 chars after removing repeated text
  ~/AGENTS.md                  13,982 → 1,240
  ~/Project/AGENTS.md           9,854 → 1,503
  ~/Project/Source/AGENTS.md    9,667
Similar files (≥ 50%):
  ~/Project/AGENTS.md ↔ ~/Project/Source/AGENTS.md  94.5%
  ~/AGENTS.md ↔ ~/Project/AGENTS.md  76%
Details: /context-files
```

**`/context-files`** adds every file's top-level sections, each as one of:

- same in another file, delivered there;
- delivered here, also in another file;
- n % like another file's same section, with the number of lines only here;
- only here.

A file skipped whole has no section list; its line says where its text is.

**Similarity.** Lines are normalised as above and blank lines dropped. The longest common subsequence of the two line lists, weighted by line length, gives the characters the two share in order; similarity = 2 × shared ÷ (characters of both). This is the ratio a line diff gives, and it needs no word segmentation, so Chinese text works as is. Similarity is only reported, never used to remove text: a 95 % similar section differs in exactly the 5 % that may matter.

## Configuration

pi's `settings.json`:

- `piCode.contextDedup`: `section` (default), `file` or `off`.
- `piCode.contextReport`: `off` turns the startup report off. `/context-files` stays available.

`PI_CODE_CONTEXT_DEDUP` overrides `piCode.contextDedup` for one run. An unknown value falls through to the next source.

## Checks

| Behaviour | Test |
|---|---|
| Off delivers everything | Unit: `leaves everything as it was when off`. E2E: `delivers every copy with PI_CODE_CONTEXT_DEDUP=off` |
| A file under two names, or a copy under another name, is delivered once | Unit: `drops an earlier entry that is the same file…`, `skips an earlier copy of a whole file, whatever it is called…`. E2E: `skips CLAUDE.md files that copy or link an AGENTS.md…` |
| Normalisation | Unit: `treats runs of spaces outside code as one, and keeps indentation and code as written` |
| Repeated sections and paragraphs, precedence | Unit: the section, paragraph and precedence cases. E2E: `delivers each repeated section once…` |
| Subagents | E2E: `dedupes the memory a subagent loads for itself` |
| Tool-result attachments | Unit: `attachmentText`, `repeated text attached to a tool result`, the claude-rules pointer case. E2E: `attaches pointers for a subdirectory CLAUDE.md and a scoped rule…` |
| Report and `/context-files` | Unit: `similarity`, `context report`. E2E (TUI): `reports the memory files and how alike they are…` |
| Both delivery paths, events unchanged | Unit: `text repeated across context files` |

## Not done

- Removing near-duplicates. They are reported, not removed.
- Paragraph-level comparison of tool-result attachments, for the precedence reason above.
- Text other extensions append to the prompt (`memory`, `output-styles`, `plan-mode` and others).
