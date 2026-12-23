---
last_updated: 2026-12-23
---

# Getting the main agent to use subagents: decisions

Read this before changing the subagent prompt text or the size of a subagent's report. It covers pi-code's side and, where it matters, the user's own rules, which in these tests came from a Claude Code plugin called toolkit.

## Problem

The main agent rarely started a subagent and did multi-step work itself. In the baseline it delegated none of the 12 runs that called for it. Its reasoning often brought delegating up and then found a reason not to: "I should delegate exploration. Let me first get quick bearings.", followed by 23 tool calls of its own.

## How it was measured

Five prompts that never mention subagents, three runs each. Four call for delegating: trace a call chain, analyze three independent extensions, write a script with tests, review 30 commits. One does not: look up the version number. The numbers come from the session files, not from what the model says it did.

- **Delegated**: started at least one subagent.
- **Passed**: started enough of them (two for the three independent extensions) and kept its own tool calls within the limit (8 for the script, 5 for the others).

Every round used DeepSeek-V4.1-Flash-1214 on pi 1.11.0. Data: [`raw/delegation-eval/`](../raw/delegation-eval/README.md).

| Round | Path hid the eval | Delegated | Passed | Correct |
|---|---|---|---|---|
| Baseline, pi-code 2.2.1 | no | 0/12 | 0/12 | 15/15 |
| Trial: coordinator rules inside pi-code | no | 11/12 | 8/12 | 15/15 |
| Trial: the same plus a runtime reminder | no | 12/12 | 9/12 | 14/15 |
| pi-code 2.2.2, toolkit 0.5.0 ("hand complex tasks to subagents") | no | 1/12 | 0/12 | 14/15 |
| toolkit counts tool calls, pi-code says not to redo work | no | 6/12 | 0/12 | 13/15 |
| The same, 50 KB cap, "a small task is no reason" | no | 11/12 | 7/12 | 13/15 |
| The same, split the request first, no 10-minute limit | no | 11/13 | 8/13 | 15/15 |
| toolkit lists kinds of work instead of counting, ending the turn is how to wait | yes | 10/16 | 8/16 | 19/19 |
| The same without two toolkit rules that said to do simple work directly | yes | 11/16 | 7/16 | 16/19 |
| **Adopted**: counting again, ending the turn is how to wait | yes | 9/16 | 7/16 | 18/19 |

How to read it:

- **Compare the last three rounds with each other only.** Until then the test repository's path contained `delegation-eval`, and the model sometimes noticed. Rounds with the same kind of rules delegated far more under that path (24 of 27 against 30 of 48). About 60% is the realistic figure. The baseline had the telling path too, so the gain over 0 is real.
- **The last three wordings do not differ measurably.** Three to five runs per case cannot separate them.
- The first six rounds ran `pi -p` and checked only the last reply, which marked some right answers wrong. Later ones drive pi over RPC and check everything it told the user. One round lost four runs to a crash of the eval script.

## Decisions

### 1. pi-code says how to use the tool; the user decides whether the main agent only coordinates

pi-code states when to use each subagent, how to write a task and how results come back. "The main agent only coordinates" belongs in the user's own rules.

- **Why**: people install pi-code for the capability, not for one way of working. In the user's rules, one copy also serves both Claude Code and pi.
- **Cost**: the trial with the coordinator rules inside pi-code did better (11/12). It was still not adopted.

### 2. The prompt text does not talk about saving context or tokens

Removed: do one or two lookups "yourself", "keep working" after a launch, and what starting a subagent costs.

- **Why**: the main agent's goal is to get the task done. Mentioning cost hands it a reason not to delegate.

### 3. The user's rules use conditions that can be counted

"Hand complex tasks to subagents" became "if you expect more than two tool calls, start a subagent first", with "a small task is no reason to do it yourself".

- **Why**: whether a task is complex is the model's own call, and it can always describe one as a small question (1/12).
- **Limit**: listing the kinds of work instead did no better, and neither did rewording further. The model knows the rule and sometimes overrides it: "the rules say delegate for file changes. However efficiency matters; the task is small and clear".

### 4. The main agent does not redo work it handed out

Stated in three places: the usage rules, the `subagent` tool description and the result of a launch.

- **Why**: in one run the main agent did not wait and made 22 more calls to do the same work itself. This is correct use of the tool whoever coordinates, so it belongs in pi-code.

### 5. A subagent's report is capped at 50 KB instead of 4 KB

The cap is pi's own `DEFAULT_MAX_BYTES`, its limit for a tool's output.

- **Why**: in the previous round all six runs that delegated had a report cut short, and the main agent went back to the sources to fill the gap. The status view shows only the last 2 KB, so it could not help.
- **Why it was 4 KB**: neither the design nor the commit gives a reason.
- **Why 50 KB**: of 105 real subagent replies, the longest was about 40 KB.

  | Cap | Replies cut short |
  |---|---|
  | 4 KB | 66 (63%) |
  | 8 KB | 35 (33%) |
  | 16 KB | 6 (6%) |
  | 50 KB | 0 |

  64 KB was considered. The data shows no difference, and 50 KB matches pi's tool output.
- **Side effects**: a cap reserves nothing, so short reports cost what they did before. At worst, eight subagents return 50 KB each at once: 400 KB, by a rough estimate over 100,000 tokens, which can trigger compaction early on a model with a small context. Long notices also take more room on screen. A report over 50 KB is still cut; the whole text is in the subagent's session file.

### 6. A working subagent is waited for; a quiet one is reported, not stopped

`pi -p` used to give up after 10 minutes, even on a subagent that was working, and end without its result. It now waits as long as there is activity. After 10 minutes without any, the main agent is told once, with the subagent's progress, and decides what to do.

- **Why not stop it**: only the main agent knows whether the work is still worth waiting for.
- **Side effects**: one long silent command, such as a build, also counts as quiet, which is why it is only reported. `pi -p` has no total limit any more, so scripts need a timeout of their own.

### 7. A launch says that ending the turn is how to wait

- **Why**: the main agent knew it should wait, but "ending turn with no answer would leave user hanging", so it did the subagent's work meanwhile, 59 calls in the worst run.
- **Result**: at most 2 calls of its own while waiting, in all 30 runs that delegated since.

## Known gaps

- **Whether it delegates is still uneven.** In the adopted round the script case was delegated in 1 of 3 runs and the commit review in 2 of 5.
- **Other loaded rules pull the other way.** The user's own files also say "default to doing it yourself", meant as "do not ask the user first".
- **Delegating is slower.** A run takes roughly two to three times as long as in the baseline. The subagent's own work is most of it: the main agent asks for more than the user did, and the subagent takes more turns than the main agent would. Four commit reviews hit the eval's 15-minute limit.

## Not adopted

- **A runtime reminder** added to a tool result once the main agent has made three calls of its own: 9/12 passed against 8/12 with text alone, which is within the noise and does not justify another mechanism. The user also considered it too heavy.
