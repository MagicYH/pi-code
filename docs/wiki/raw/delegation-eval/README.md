# Delegation eval results

One JSON file per round of the delegation eval, as its runner wrote it, with the model's provider prefix removed. Read-only evidence for [the delegation decisions](../../subagents/delegation-decisions.md), which say what each round tested.

Every round after `release-2.2.2-*` ran with uncommitted edits to the installed pi-code and toolkit, so `pluginVersion` still reads 2.2.2. Files named `*-extra-*` hold further runs of the same round. The main file of `split-first-wait-rpc` is missing: the eval script crashed before writing it.
