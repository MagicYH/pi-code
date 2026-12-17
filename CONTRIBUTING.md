# Contributing

Thanks for helping improve pi-code. This is a pack of [pi](https://pi.dev) extensions that bridge a project's `.claude/` configuration into pi and add the Claude Code features pi lacks. Each feature is a self-contained extension under [`extensions/`](extensions).

## Getting started

Requirements: Node `>=22.19` and `pi` on your `PATH`.

```bash
git clone https://github.com/MagicYH/pi-code
cd pi-code
npm install
npm run check
```

`npm run check` is the whole gate: [Biome](https://biomejs.dev) (format and lint), strict `tsc`, [knip](https://knip.dev) (unused exports and dependencies), and [Vitest](https://vitest.dev) with coverage floors and shuffled test order. It must pass before a change is ready. CI runs it on ubuntu and windows, node 22 and 24, plus the headless smoke.

To try your changes in a real session, install the checkout and reload after edits:

```bash
pi install ./pi-code
# edit, then /reload inside pi
```

## Project layout

- `extensions/*.ts` are the extensions pi loads, one file per feature.
- `extensions/internal/*.ts` are shared helpers that pi must not load as extensions (parsers, the trust check, shared-bus contracts, cross-extension seams).
- `tests/*.ts` are the Vitest suites.
- `scripts/e2e-smoke.sh` is the headless deterministic smoke: it boots the pi devDependency against a dead-port model and asserts the exact provider payload (no real model or network); CI runs it on every PR.
- `scripts/e2e.sh` and `scripts/e2e-full.sh` drive a real pi TUI through tmux; they need a working local model.

## Making a change

- Keep each pull request to one focused change, and keep the tree green: run `npm run check` before you push.
- Write tests first, and cover the change across the pyramid where it applies: unit tests for pure logic, integration tests against a stubbed pi API, and an e2e path when the behavior only shows in a real session.
- Write relative imports with the `.ts` extension of the file that exists (`./internal/values.ts`, not `./internal/values.js`). pi runs the TypeScript source through jiti, which resolves a `.js` specifier for a `.ts` file only after probing dozens of missing paths, once per import in every extension: seconds of startup on Windows. Biome's `useImportExtensions` flags it and offers the fix.
- An extension that reads project-controlled input (a cloned repo's `.claude/`) must gate on `isProjectApproved` (or `isProjectApprovedSilently` where a prompt would be wrong) from [`extensions/internal/project-approval.ts`](extensions/internal/project-approval.ts); `ctx.isProjectTrusted()` alone reads true for a repository that ships only `.claude/` and `.mcp.json`. See [SECURITY.md](SECURITY.md) for the trust model.
- Parity with Claude Code is verified against the live docs at [code.claude.com/docs](https://code.claude.com/docs), not memory. Where pi cannot express a Claude behavior, document the deviation rather than approximating it silently.

## Commits and pull requests

Commit subjects are imperative and specific, one topic per commit, for example `Refuse memory index writes when the index cannot be read`. Skip `feat:`/`fix:` prefixes. Pull requests squash-merge, so the PR title becomes the commit subject; keep the body to what the diff does not already show. `main` takes changes only through a pull request: a ruleset requires the test matrix, both e2e smokes and both CodeQL analyses to pass, allows squash merges only, and blocks force-pushes and deletion, with no bypass.

## Releases

Maintainers cut a release with a dedicated `release/x.y.z` pull request that bumps only `package.json` and the lockfile, titled `Release x.y.z`. Merging it releases it: when a push to `main` changes `package.json` to a version that has no tag yet, the publish workflow creates the tag `vx.y.z` and the GitHub release on that commit, then packs, attests, and publishes to npm in the same run. The release notes are the part of the pull request's description between `<!-- release-notes -->` and `<!-- /release-notes -->`; without those markers GitHub generates them from the pull requests merged since the previous release. A push that changes `package.json` without a new version releases nothing.

[`scripts/release.sh`](scripts/release.sh) runs that whole sequence, from an open pull request to a verified package:

```bash
scripts/release.sh <pr-number> <version> "<release notes>"
```

Prefer it over doing the steps by hand, because the checks it runs are easy to skip and have each let a bad release through before. Every stage is `&&`-chained, so a red one stops what follows. Before either merge it consults three independent sources: `gh pr checks` unpiped, since piping it through `tail` swallows the exit code; the SonarCloud findings API, because a green quality gate can still carry findings; and the quality-gate API itself, because findings can be zero while a condition such as new-code coverage fails. It waits on the CI runs for the exact HEAD commit rather than the newest run, and it confirms the release by asking the npm registry for the version, not by trusting the publish workflow's exit code.

It starts from an unmerged pull request and merges it. A release for work already on `main` has to follow the same steps from the version bump onward.

The SonarCloud checks run only when `SONAR_PROJECT_KEY` names a SonarCloud project; without it the gate relies on `gh pr checks` alone.

By hand, for work already on `main`:

1. Open a `release/x.y.z` pull request that only runs `npm version x.y.z --no-git-tag-version` and commits `package.json` and `package-lock.json`, with the release notes between `<!-- release-notes -->` and `<!-- /release-notes -->` in its description, and merge it once its checks pass.
2. Watch the publish workflow run for that merge commit. It creates the release `vx.y.z` and publishes.
3. Confirm with `npm view @magicyh/pi-code version`.

Creating a GitHub release by hand still publishes, as before; the workflow refuses a tag that does not match `package.json`. A release made by the workflow itself raises no `release` event (GitHub does not start workflows for events made with a run's own token), so nothing publishes twice. If that run fails after creating the release, re-run only its failed jobs, or run the Publish workflow by hand with the tag. Re-running all of its jobs finds the tag already there and publishes nothing.

The workflow publishes through npm trusted publishing (OIDC), so it needs no token. That is set up once, after the package exists on npm: the first version is published by hand with `npm login` and `npm publish --provenance=false` (provenance needs CI), then the package's npm settings get a trusted publisher for GitHub Actions, repository `MagicYH/pi-code`, workflow `publish.yaml`.

## Reporting bugs and security issues

Open an issue for a bug or a feature idea. For anything security-sensitive, do not open a public issue: report it privately through [GitHub Security Advisories](https://github.com/MagicYH/pi-code/security/advisories/new), as described in [SECURITY.md](SECURITY.md).

By contributing you agree to the [Code of Conduct](CODE_OF_CONDUCT.md) and that your work is licensed under the project's [MIT license](LICENSE).
