# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Repository Overview

A **JavaScript runtime setup GitHub Action**, entirely driven by `package.json`:

* **Multi-runtime** — `node`, `bun`, `deno`, downloaded from official sources into the tool cache
* **Absolute versions only** — semver ranges are rejected, so builds are reproducible
* **Package manager** — provisioned by `PackageManagerInstaller` (corepack was removed;
  `bun`/`deno` are no-ops, being their own package managers)
* **Dependency caching** — key derived from detected lockfiles, Biome version, turbo presence
* **Optional Biome** — auto-detected from `biome.jsonc` / `biome.json` `$schema`
* **Turbo** — detection plus a remote cache: a hosted service the job signs in to with its
  OIDC token (`turbo-api`), passthrough to Vercel, or an embedded server on the Actions cache

## Requirements

Consuming repositories **MUST** have a root `package.json` with:

1. **`devEngines.packageManager`** — `name` (`npm`|`pnpm`|`bun`|`deno`) + absolute
   `version` ([Corepack devEngines format](https://github.com/nodejs/corepack)).
2. **`devEngines.runtime`** — one object or a non-empty array, each with `name`
   (`node`|`bun`|`deno`) + absolute `version`
   ([pnpm format](https://pnpm.io/package_json#devenginesruntime)).

`onFail` is optional on both (parsed, not acted upon): `warn`|`error`|`ignore`, plus
`download` when the package manager is pnpm. Versions must be exact
(`"24.11.0"`), never ranges. pnpm must be 12 or later — `PackageManagerInstaller`
refuses an earlier pnpm's layout — and yarn is not supported. A top-level corepack `packageManager` pin is ignored —
`devEngines` is the only source of truth.

```json
{
  "name": "my-project",
  "devEngines": {
    "packageManager": { "name": "pnpm", "version": "12.20.0", "onFail": "error" },
    "runtime": [
      { "name": "node", "version": "24.11.0", "onFail": "error" },
      { "name": "bun", "version": "1.3.3", "onFail": "error" }
    ]
  }
}
```

## Technical Stack

* **Framework:** [Effect](https://effect.website) **v4**, via `catalog:effected` — served at
  one exact Effect version (no range at all) by the `@effected/pnpm-plugin-effected` config
  dependency, whose install hook folds every Effect-family and kit entry into that single
  `effected` catalog (there is no `catalog:effect` any more), so read the version
  out of `pnpm-lock.yaml`'s `catalogs:` block rather than from here. In v4
  `@effect/platform` is dissolved into core `effect` (`FileSystem`, `Path`, `HttpClient`
  live there); only Node platform layers ship separately, in `@effect/platform-node`.
  Services are class-based `Context.Service` with exported `*Shape` companion types.
* **Action services:** `@effected/github-actions` — zero `@actions/*` deps.
  Imported: `Action`, `ActionCache`, `ActionEnvironment`, `ActionInput`, `ActionLogger`,
  `ActionOutputs`, `ActionState`, `BlobStore` / `GitHubCacheBlobStore`, `CacheKey` (incl.
  `digest`), `ChildEnv`, `DetachedProcess`, `GitHubMarkdown`, `OidcTokenIssuer`,
  `PackageManagerInstaller`, `ProcessId`, `Secret`, `ToolInstaller`.
  `GitHubContext.branch` (off `ActionEnvironment.github`) is the branch fallback chain.
  **Do not cite a version here** — every `@effected/*` range is `catalog:effected`, resolved
  by the `@effected/pnpm-plugin-effected` config dependency, so the installed version is in
  `pnpm-lock.yaml`'s `catalogs:` block and nowhere else. Re-derive it; a number written into
  this file is stale by the next bump, and kit-surface claims are re-verified against the
  installed version on every bump, not against this paragraph.
* **Other first-party imports:** `@effected/npm` (`PackageManagerPin`,
  `PackageManagerCache.defaultDirectory` — the cited default-cache-directory table),
  `@effected/lockfiles` (`filenamesFor`), `@effected/runtimes` (`RuntimeDistribution`,
  `RuntimeHost` — the node/bun/deno url and layout table, from its `/distribution` subpath), `@effected/semver` (`SemVer.ExactVersionString`,
  backs `AbsoluteVersion`), `@effected/jsonc` (`Jsonc.parse`), `@effected/commands` (`Run`,
  used by the `install-bats` and `install-kcov` steps), `@effected/workspaces`
  (`WorkspaceDiscovery`, `WorkspaceRoot`).
* **Dependency honesty.** Every declared `@effected/*` dependency is either imported by
  `src/` or a required peer of one that is; see
  [`okf/conventions/dependency-honesty.md`](okf/conventions/dependency-honesty.md).
* **Test doubles:** `@effected/memfs` (devDependency) is the filesystem double —
  `MemoryFileSystem.layerWith` for a seeded volume, `layerFaulty` for an injected failure,
  the `spies` option (or `MemoryFileSystem.recorder()`) to observe calls. `FileSystem.layerNoop` is not used anywhere in the suite. See
  [`okf/decisions/kit-test-layers-and-real-volume.md`](okf/decisions/kit-test-layers-and-real-volume.md).
* **Build:** `effected action build` from `@effected/plugin` (rolldown, via `@effected/bundler`),
  configured by the `[action]` tables in `effected.toml`.
* **Cross-phase state:** `src/state.ts` — `STATE_KEYS` plus four `Schema.Class` bundles.
  See [`okf/models/cross-phase-state.md`](okf/models/cross-phase-state.md).
* **Action type:** compiled Node action (`node24`, see `action.yml`); pnpm and Node pinned
  exactly in `package.json`.
* **Tooling:** Biome extending `@savvy-web/silk`; Vitest + `@effect/vitest` +
  `@vitest-agent/plugin` (unit tests in `__test__/unit/`, plus fixture workflow tests);
  `effect-tsgo tsc --noEmit` (the Effect language service, with `@effected/plugin`'s
  `tsconfig/effect.json` rule profile) for typechecking, through turbo's `types:check` task. Tests use `it.effect`
  and `assert.*`; `expect` is not used.

## Common Commands

```bash
pnpm install
pnpm typecheck          # effect-tsgo tsc --noEmit, via turbo
pnpm test               # Vitest (test:watch, test:coverage)
pnpm lint / lint:fix    # Biome (lint:md for markdown)
pnpm build              # REQUIRED before commit
```

There is **no `changeset` script**. Changesets are authored through the `/silk:changeset`
skill; `pnpm exec savvy changeset` covers the rest of the lifecycle (`lint`, `check`,
`deps`, `version`) and has no `add` subcommand. `pnpm ci:version` is what the release
workflow runs.

Always commit source **and** compiled output together
(`git add src/ dist/ .github/actions/local/`). Commits must be GPG-signed with the
GitHub-verified key for `C. Spencer Beggs <spencer@savvyweb.systems>` or the signature
ruleset rejects them.

## Dogfooding First-Party Dependencies

Every dependency below is authored in-house, so a bug or missing API can be fixed **in its
own repo** and dogfooded here before publishing. The action is **bundled** — `pnpm build`
inlines everything into `dist/{main,post,turbo-server}.js`, and the integration runs the
committed `dist`, **not** `node_modules`.

| Package | Repo | Local checkout |
| --- | --- | --- |
| `@effected/*` | `spencerbeggs/effected` | `../../spencerbeggs/effected/packages/<name>` |

**To find out whether anything is linked, read the tree, not this paragraph:**
`pnpm-workspace.yaml` carries an `overrides:` entry while a link is live and none when it is
not.

Cross-repo iteration runs through the **dogfood mailbox protocol** (the `silk:dogfood`
skill): a request goes upstream, the upstream session builds and hands back, this repo
adopts. The mailbox lives at `.claude/dogfood/`, gitignored local-only state the skill
creates when a loop starts. The full adopt-and-unlink procedure is
[`okf/runbooks/adopt-a-first-party-release.md`](okf/runbooks/adopt-a-first-party-release.md).
**Never push while linked** — unlink, pin the published range, `pnpm install`, then push.

**Effect v4 API authority:** `.repos/effect` is a vendored, read-only submodule pinned to
the `effect` version in the catalog — the source of truth for v4 APIs, whose surface
diverges from the v3 docs on the website. Managed via `savvy repos` / `silk:repos`; do not
edit.

### Turbo file caching: `.turbo/cache` only, per workspace member

Only `.turbo/cache` goes into the Actions file cache, as a complementary local-restore
layer beside the remote cache — one literal path per workspace member
(`turboLocalCachePaths`), never a `**/` glob, which makes `ActionCache.save` read the whole
checkout into memory (#545). See
[`okf/models/cache-config.md`](okf/models/cache-config.md) for what each excluded path
would break.

### Hosted turbo cache: sign-in, and what it must never do

`turbo-api` makes the turbo step mint an OIDC token for the URL's origin, trade it at
`POST <turbo-api>/auth/github` and export `TURBO_API`, a masked `TURBO_TOKEN` and
`TURBO_TEAM=silk` (`src/turbo-cache/sign-in.ts`, `src/steps/turbo-cache.ts`). Three rules
hold whatever else changes:

* **The cache never fails a job.** Every sign-in failure, a defect included, is one warning
  and the embedded server. Sign-in as a whole is bounded at 10 seconds, and a redirect is a
  refusal, never followed. A failed `GITHUB_ENV` write after a successful sign-in ends with
  no cache, as on the embedded and passthrough paths.
* **`off` is decided first.** `turbo-cache: off` or no `turbo.json` mints nothing and sends
  nothing, whatever `turbo-api` says; shared workflows rely on it for a fork's code.
* **Nothing about a failure is logged but its kind.** `SignInError` carries a reason and at
  most an issuer reason or an HTTP status: never a cause (core's `HttpClient` errors hold the
  request, bearer included), never a response body, never the `turbo-api` input.

The S3 backend is removed on this major line; the seven `turbo-s3-*` inputs no longer exist.

### Known limitation: `ACTIONS_RUNTIME_TOKEN` lifetime

See
[`okf/limitations/actions-runtime-token-lifetime.md`](okf/limitations/actions-runtime-token-lifetime.md).

## Development & Release Cycle

All in-progress work lands on the long-lived **`dev`** branch, never directly on `main`;
`main` always reflects the last released state. `release.yml` delegates to the shared
workflow (`savvy-web/.github/.github/workflows/release.yml`) pinned at **`@main`**.

**Flow: `dev` → `main` → release**

1. Work accumulates on `dev`; merge into `main` when ready.
2. The push to `main` triggers **Phase 1** — changeset detection creates/updates
   `changeset-release/main` and the release PR.
3. Pushes to that branch trigger **Phase 2** validation (build, publish dry-runs,
   release-notes preview, sticky comment).
4. Merging the release PR triggers **Phase 3** — publish, Git tags, GitHub release.
5. `branch-sync.yml` puts the branch pair back in order (below).

**`Closes #N` does not fire on a merge into `dev`** — close the issue by hand after merging,
with a pointer to the merge commit; keep the trailer in the PR body anyway, since it fires
later when `dev` reaches `main`. See
[`okf/gotchas/closes-does-not-fire-on-dev-merge.md`](okf/gotchas/closes-does-not-fire-on-dev-merge.md).

**`branch-sync.yml`** — three jobs (`sync-dev`, `major-tag`, `promote`), one concurrency
group, each running as the GitHub App bot. `sync-dev` keys off `main` moving, not off a
release, and never blindly clobbers `dev`: it compares merged trees, not commits, and
rebases rather than resets when `dev` holds something `main` lacks. See
[`okf/decisions/branch-sync-by-content-not-commits.md`](okf/decisions/branch-sync-by-content-not-commits.md)
and [`okf/runbooks/release.md`](okf/runbooks/release.md) for the full path from changeset to
published release.

## Documentation Structure

* **[src/CLAUDE.md](src/CLAUDE.md)** — source layout, step-contract conventions
* **[**fixtures**/CLAUDE.md](__fixtures__/CLAUDE.md)** — integration test fixtures
* **[.github/workflows/CLAUDE.md](.github/workflows/CLAUDE.md)** — workflow test patterns
* **[okf/](okf/index.md)** — the OKF knowledge bundle; see "Bundle Navigation" below

## Bundle Navigation

`okf/` is this repository's [OKF](https://github.com/spencerbeggs/okfit) knowledge bundle —
the depth this file used to carry inline now lives there as Decisions, Conventions, Gotchas,
Limitations, DataModels, Interfaces, Runbooks, Modules, Consumers, and Glossary entries.
Start at [`okf/index.md`](okf/index.md) (the project file plus every section index); each
section's own `index.md` lists its concepts with a one-line summary. Browse with the
`mcp__plugin_okfit_mcp__*` tools (`list_concepts`, `get_concept`, `concept_neighbors`,
`stale_report`) rather than grepping the tree by hand; `pnpm exec okfit validate` checks
the bundle and `pnpm exec okfit sync` regenerates the indexes and `generated.at` stamps.

Where a topic lives:

| Question | Concept |
| --- | --- |
| Pipeline step order | [`okf/decisions/pipeline-step-ordering.md`](okf/decisions/pipeline-step-ordering.md), [`okf/modules/silk-runtime-action.md`](okf/modules/silk-runtime-action.md) |
| Adding a step | [`okf/conventions/step-contract.md`](okf/conventions/step-contract.md) |
| `addPath` semantics | [`okf/gotchas/add-path-is-for-later-steps.md`](okf/gotchas/add-path-is-for-later-steps.md), [`okf/conventions/path-publication-rules.md`](okf/conventions/path-publication-rules.md) |
| Cache keys | [`okf/models/cache-config.md`](okf/models/cache-config.md), [`okf/decisions/typed-cache-key-and-restore-ladder.md`](okf/decisions/typed-cache-key-and-restore-ladder.md) |
| kcov | [`okf/decisions/kcov-built-from-source.md`](okf/decisions/kcov-built-from-source.md), [`okf/decisions/separate-kcov-cache-entry.md`](okf/decisions/separate-kcov-cache-entry.md), [`okf/limitations/kcov-platform-coverage.md`](okf/limitations/kcov-platform-coverage.md) |
| Verifying against `dist/` | [`okf/conventions/verify-against-the-built-artifact.md`](okf/conventions/verify-against-the-built-artifact.md) |
| Turbo backend selection | [`okf/decisions/turbo-cache-backends.md`](okf/decisions/turbo-cache-backends.md), [`okf/limitations/hosted-cache-reach.md`](okf/limitations/hosted-cache-reach.md), [`okf/interfaces/turbo-artifacts-protocol.md`](okf/interfaces/turbo-artifacts-protocol.md) |
| Linking a first-party dep | [`okf/runbooks/adopt-a-first-party-release.md`](okf/runbooks/adopt-a-first-party-release.md) |
| Which test double to trust | [`okf/decisions/kit-test-layers-and-real-volume.md`](okf/decisions/kit-test-layers-and-real-volume.md) |
| dev/main sync | [`okf/decisions/branch-sync-by-content-not-commits.md`](okf/decisions/branch-sync-by-content-not-commits.md), [`okf/runbooks/release.md`](okf/runbooks/release.md) |

## Project Structure

```text
.
├── src/
│   ├── main.ts                # program import + the GITHUB_ACTIONS entry guard
│   ├── post.ts                # post Effect + the same guard, over PostLive
│   ├── program.ts             # main pipeline: inputs → steps → outputs
│   ├── turbo-server.ts        # detached cache-server entry (third bundle)
│   ├── state.ts               # STATE_KEYS + CacheState / StoreCacheState /
│   │                          # KcovCacheState / TurboServerState
│   ├── layers/app.ts          # MainLive / PostLive
│   ├── schema/                # domain.ts, inputs.ts, outputs.ts
│   ├── steps/                 # one contract module per pipeline step, in order
│   ├── summary/format.ts      # pure log/panel formatters
│   ├── turbo-cache/           # activation, sign-in, handler, meta, server-config
│   └── descriptors/           # biome / bats / kcov (runtimes: @effected/runtimes)
├── __test__/unit/             # Vitest suites, mirroring src/ (never co-located)
├── __fixtures__/              # workflow integration test fixtures
├── lib/configs/               # markdownlint-cli2, commitlint, lint-staged
├── dist/                      # main.js / post.js / turbo-server.js / package.json
├── .github/actions/local/     # mirrored bundled action, the target test-fixture runs
├── .repos/effect              # vendored, read-only Effect v4 source (submodule)
├── effected.toml              # [action] tables for effected action build
├── action.yml
├── biome.json
├── vitest.config.ts
├── vitest.setup.ts            # strips GITHUB_ACTIONS / INPUT_* / STATE_* from the
│                              # test process, which is what keeps the entry guards honest
└── package.json
```

Step order: `load-config` → `detect-biome` → `detect-turbo` → `detect-bats` →
`restore-cache` → `install-runtimes` → `setup-package-manager` → `install-dependencies` →
`install-biome` → `install-bats` → `install-kcov` → `turbo-cache` → `summary`;
`cache-config` supplies the key/path derivation. `turbo-cache` moves to just before
`install-dependencies` when a `turbo.json` is present and the install will run lifecycle
scripts, so `prepare` builds reach the remote cache.

## Action Inputs

All inputs are **optional** and auto-detected when omitted. Runtime and package manager
versions come only from `devEngines` — there are no version inputs.

| Input | Default | Purpose |
| --- | --- | --- |
| `biome-version` | `""` | Override; empty auto-detects from the `$schema`, or skips |
| `install-deps` | `"true"` | Install dependencies |
| `ignore-scripts` | `"false"` | Skip lifecycle scripts during the install — `--ignore-scripts` (npm/pnpm/bun). Inert when `install-deps` is `false` or the manager is deno. Part of the cache key |
| `bats` | `"auto"` | `auto` \| `true` \| `false`. `auto` installs bats-core, bats-support, bats-assert, bats-file and bats-mock when a `*.bats` file or a `vitest-bats` dependency is present |
| `kcov` | `"auto"` | `auto` \| `true` \| `false`. `auto` follows the bats decision; built from source and cached, never installed when bats is off |
| `turbo-cache` | `"auto"` | `auto` \| `off`. With a `turbo.json`, `auto` uses `turbo-api`, else Vercel creds, else the embedded server. `off` wins over everything: nothing is minted, sent or started |
| `turbo-cache-prefix` | `""` | Key namespace for embedded cache artifacts |
| `turbo-token` / `turbo-team` | `""` | Both together select Vercel passthrough and disable the embedded server |
| `turbo-api` | `""` | Base URL of a hosted cache. The job signs in with its GitHub OIDC token (needs `id-token: write`, `https` only) and falls back to the embedded server, with one warning, when it cannot. No default: the action is public. Wins over `turbo-token`/`turbo-team` |
| `additional-lockfiles` | `""` | Extra lockfile globs for the cache key; newline-separated |
| `additional-cache-paths` | `""` | Extra paths to cache/restore; newline-separated |
| `cache-bust` | `"false"` | Appended to the cache key, to force a miss. **Testing only** |

## Action Outputs

| Output | Value |
| --- | --- |
| `node-version` / `bun-version` / `deno-version` | Installed version, or empty |
| `node-enabled` / `bun-enabled` / `deno-enabled` | `"true"` \| `"false"` |
| `package-manager` / `package-manager-version` | e.g. `pnpm` / `"12.20.0"` |
| `biome-version` / `biome-enabled` | Installed version (empty if not) / `"true"` \| `"false"` |
| `bats-version` / `bats-enabled` | Installed bats-core version (empty if not) / `"true"` \| `"false"` |
| `bats-lib-path` | Exported `BATS_LIB_PATH`, or empty when bats was not installed |
| `kcov-version` / `kcov-enabled` | Installed kcov version (empty if not) / `"true"` \| `"false"` |
| `kcov-cache-hit` | Whether kcov was restored from the Actions cache rather than built |
| `turbo-enabled` | Whether `turbo.json` was detected |
| `turbo-cache-backend` | `"github"` (embedded Actions cache) \| `"hosted"` (signed in to `turbo-api`) \| `"remote"` (Vercel passthrough) \| `"none"` |
| `turbo-cache-port` | Port the embedded server bound to; empty when not started |
| `cache-hit` | `"true"` \| `"partial"` \| `"false"` — the workspace archive |
| `store-cache-hit` | `"true"` \| `"partial"` \| `"false"` — the package-manager store, keyed independently |
| `lockfiles` / `cache-paths` | Comma-separated, as used for the key / restore (both entries) |
| `timings` | JSON: whole milliseconds per install step, keyed by step module name; a step that did no work is omitted. Post-step save durations are log lines only |

The post step carries `post-if: "!cancelled()"`: a cancelled job skips its cache saves (a failed one
still saves). See issue #600.

`biome-enabled` reflects a **successful install**, not detection — a Biome that could not be
fetched degrades to a warning and reports disabled.

## Code Quality Standards

`biome.json` extends `@savvy-web/silk/biome`. **The preset is authoritative** — where this
list and the preset disagree, the preset wins.

* **Indentation:** tabs, width 2; **line width** 120
* **Imports:** lexicographic order, separated type imports, forced `.js` extensions,
  `node:` protocol for builtins
* **Type definitions:** `useConsistentTypeDefinitions` is an **error** and the preset
  enforces **`interface`** — prefer `interface` over `type` for object shapes
* **No unused variables:** error
* **TypeScript:** ESNext + bundler resolution, ES2022, strict, `.js` import extensions

## Build Process

Configured by the `[action]` tables in [`effected.toml`](effected.toml), run by
`effected action build` (`@effected/plugin`). It bundles three entries — `main.ts`,
`post.ts`, and `turbo-server.ts` (via `[action.entries.workers]`) — into `dist/*.js`,
minified, with unused optional cyclonedx plugins (`xmlbuilder2`, `libxmljs2`,
`ajv-formats-draft2019`) stubbed to throw (`ignore`); writes `dist/package.json`
(`{ "type": "module" }`); and mirrors everything to `.github/actions/local/`
(`[action.persistLocal]`), the copy `test-fixture` runs. Validation runs inside the build;
there is no separate `validate` command.

`importCheck` is **on** for `main` and `post`, which are `GITHUB_ACTIONS`-guarded and load
cleanly. `turbo-server` has its own `[action.entries.workers.turbo-server]` table with
`importCheck = false`: it deliberately refuses to start without `TURBOGHA_TOKEN` at import,
which the check reads as a failed load. See
[`okf/limitations/bundle-import-check.md`](okf/limitations/bundle-import-check.md).

Both directories are committed and cleaned before each build. Rebuild after **any** source
change or CI runs stale code. See
[`okf/decisions/commit-dist-and-local-copy.md`](okf/decisions/commit-dist-and-local-copy.md)
for why.

## Common Issues

| Issue | Fix |
| --- | --- |
| Changes don't take effect in CI | `pnpm build`, commit `dist/` + `.github/actions/local/` |
| "Module not found" on import | Use `.js` extensions and the `node:` protocol |
| "package.json not found" / "invalid devEngines" | Add both `devEngines` fields |
| "Must be an absolute version … not a semver range" | Drop `^ ~ > < = * x X` — the Schema rejects them |

## Contributing

1. Edit source in `src/` (see [src/CLAUDE.md](src/CLAUDE.md))
2. Add/update unit tests in `__test__/unit/`, mirroring the `src/` path — never co-located.
   `it.effect` + `assert.*`, and `@effected/memfs` for anything filesystem-shaped
3. Add/update fixtures and workflows if needed
4. `pnpm build`, then commit source + `dist/` + `.github/actions/local/`
5. Write a changeset with `/silk:changeset`, push, and verify all tests pass in GitHub
   Actions
