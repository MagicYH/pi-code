# Deliver repeated context text once

## Problem and outcome

pi loads one context file per directory, from cwd up to the filesystem root, plus the agent dir's own. It skips a file only when it has already loaded that path. Users keep the same guidelines at several levels: a measured setup had `~/AGENTS.md` (13,982 characters), `~/Project/AGENTS.md` (9,854) and `~/Project/Source/AGENTS.md` (9,667), all three with the same eleven sections. The first two were 76 % similar and the last two 94.5 %, so one set of rules reached the model three times. A file linked into two of the places pi looks (an agent-dir `AGENTS.md` linked to `~/AGENTS.md`) is loaded twice under two paths.

Outcome: each repeated piece of text reaches the model once, in its last copy. Every file that was loaded is still named in the prompt, and every instruction is still in it.

## Mechanism

[`extensions/internal/context-dedup.ts`](../../extensions/internal/context-dedup.ts) takes the ordered list of context files a turn delivers and returns it with repeats replaced by one-line pointers. `context-imports` applies it at the point it already owns, where it hands the context files over:

- pi 0.86 and later: to the whole list in Claude's order (managed, user, each directory from the repository root down to cwd, imports after their importer, `--add-dir` files), just before it goes into `systemPromptOptions.contextFiles`.
- pi before 0.86, or a forced prompt: to pi's native `<project_instructions>` blocks, rewritten in place by exact substring. The memory pi-code adds there sits in sections of its own, outside Claude's order, so it is not compared.

Three levels, each including the ones before it:

| Level | Unit | Replaced when | Becomes |
|---|---|---|---|
| file | the same file | its real path is a later entry's | dropped (the later entry is the same file) |
| file | a file's whole text | a later entry has the same text | `[Omitted: same content as <path>, later in this context.]` |
| section | a heading and everything under it | a later file has the same text at the same heading path | `[Section "<title>" omitted: same text in <path>, later in this context.]`, one pointer for a run of them |
| section | a paragraph of a section kept because it differs | the later file's same section has the same paragraph | `[Paragraph omitted: same text in this section of <path>, later in this context.]`, one pointer for a run of them |

### Why the last copy

Context files run from the most general to the most specific, and where they disagree the later one wins. With versions X, X', X of a section at three levels, dropping the third X would leave X' as the last word. Dropping the first X leaves X', X, which reads the same as before. The pass therefore walks the list backwards and replaces a unit only when a later file has it, so the copy it keeps is always the last one.

### Matching

- Exact, after normalising line-end whitespace and runs of blank lines. A near-duplicate, such as one word changed, is a different text. The paragraph level is what still catches most of a section that differs in one place.
- Scoped to the heading path. The same paragraph under `## Testing` and under `## Releasing` is not a repeat. A file's only top-level heading is its title, not a scope, so `# Global rules` and `# Project rules` still match section by section.
- Fence-aware. A `#` line inside a code block is not a heading, and a blank line inside one does not end a paragraph.
- Not worth a pointer: units under 48 characters are left alone. A file whose result would not be shorter is delivered as it was.

### What does not change

- What was loaded. `InstructionsLoaded` fires once per file as before, `@imports` expand from each file's full text, and the import memo, the exclude list and the approval gates see the files as loaded.
- Managed memory. It is never shortened and never used to shorten another file.
- Subdirectory `CLAUDE.md` files attached to a tool result. They land after the prompt is fixed, so a repeat there would have to be dropped from the later copy, which the precedence argument above rules out.

## Configuration

`piCode.contextDedup` in pi's `settings.json`: `section` (default), `file`, or `off`. `PI_CODE_CONTEXT_DEDUP` overrides it for one run. An unknown value falls through to the next source.

## Checks

| Behaviour | Test |
|---|---|
| Off delivers everything | Unit: `leaves everything as it was when off`. E2E: `delivers every copy with PI_CODE_CONTEXT_DEDUP=off` |
| One file under two names is delivered once | Unit: `drops an earlier entry that is the same file as a later one under another name` |
| A whole repeated file becomes a pointer | Unit: `points an earlier copy of a whole file at its last copy` |
| Repeated sections are kept in their last copy, titles ignored | Unit: `keeps repeated sections in their last copy and points the earlier ones at it`. E2E: `delivers each repeated section once and every file its own sections` |
| Precedence is preserved | Unit: `never lets an intermediate, different version of a section become the last word` |
| Paragraphs inside a differing section | Unit: `replaces the paragraphs a later copy of the same section repeats, keeping the ones it changes` |
| Heading scope, fences, short units, pinned entries, file mode | Unit: the remaining `dedupeContextFiles` cases |
| Both delivery paths, events unchanged | Unit: `text repeated across context files` in `tests/context-imports-options.test.ts` |

## Not done

- Near-duplicates below the paragraph, such as a list where one item changed. That would need a diff, and a diff does not give the model a clean text to read.
- Text that other extensions append to the prompt, and the context each subagent child loads for itself. A child is its own process with its own prompt, so nothing is repeated within one model call.
