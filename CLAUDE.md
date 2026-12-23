# Project notes for coding agents

## End-to-end tests are required before every push

Unless it truly cannot be done, a push must have passed the end-to-end tests, not only the unit tests. The end-to-end tests live in [`tests/e2e/`](tests/e2e); [`tests/e2e/index.md`](tests/e2e/index.md) indexes every case and script. Before pushing, run:

- `npm run check`. It includes `tests/e2e/`, which runs real pi (as the parent, as every subagent child, and in the TUI through tmux) loading this checkout with a scripted faux model. It needs no network or API key.
- `npm run test:e2e` on its own, more than once when the change could affect timing. Check that nothing was skipped: the TUI test skips itself when `tmux` is missing.
- `bash scripts/e2e-smoke.sh`, the headless wire smoke that CI also runs.

When a change alters behavior that crosses a process boundary or depends on real pi (RPC children, notices, session files, the TUI widget, prompts that reach a model), add or extend an end-to-end case in `tests/e2e/` and add it to `tests/e2e/index.md`. A unit test against `tests/fixtures/fake-pi-rpc.mjs` does not count as end to end.

Skip this only when it truly cannot be done, for example when the tests need a host or tool the environment cannot reach. In that case say so plainly when reporting, and in the commit message or PR body: name the test that did not run and why. Never present unit tests as end-to-end coverage.

`scripts/e2e.sh` and `scripts/e2e-full.sh` drive the real pi TUI against a working model. They are optional unless the change needs a real model.

## Documentation

[`docs/wiki/INDEX.md`](docs/wiki/INDEX.md) lists every document. New documents go in `docs/wiki/`; the ones that came from upstream stay in `docs/` and `docs/specs/`. A change that adds, renames or removes a document updates the index in the same change. [`docs/wiki/wiki-structure.md`](docs/wiki/wiki-structure.md) has the rules.

## Version numbers

A release bumps only the third number, the patch version (2.2.0 to 2.2.1), even for a new feature. Raise the minor or major version only when the user explicitly asks for it. A release changes the version in `package.json` and `package-lock.json` (`npm version <x.y.z> --no-git-tag-version`) in a commit of its own titled `Release <x.y.z>`.
