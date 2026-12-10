---
title: Add a runtime
description: The full set of places a new devEngines.runtime value (beyond node, bun, deno) has to be added, derived from the code rather than from prose, since a parity test fails until every one of them agrees.
type: Runbook
status: draft
resource: ../../src/steps/install-runtimes.ts
generated:
  by: okfit/claude-code
  at: 2026-12-10T04:18:20Z
sources:
  - id: install-runtimes
    resource: ../../src/steps/install-runtimes.ts
  - id: domain-schema
    resource: ../../src/schema/domain.ts
  - id: outputs-schema
    resource: ../../src/schema/outputs.ts
  - id: outputs-test
    resource: ../../__test__/unit/schema/outputs.test.ts
  - id: cache-config
    resource: ../../src/steps/cache-config.ts
  - id: test-workflow
    resource: ../../.github/workflows/test.yml
tags:
  - dx
  - compat
x-okfit-integrity:
  generated:
    body: cdddaa923252a82e
---

# Add a runtime

There is no single "runtime table" this repository maintains — a new `devEngines.runtime`
name (`node`, `bun`, `deno` today) has to be added in several independent places, and a
parity test fails until all of them agree with each other. This runbook lists the steps in
the order they are easiest to do, derived directly from where each name currently appears in
the code, not from a design doc's prose account of them.

## Trigger

A new JavaScript runtime needs `devEngines.runtime` support — a consuming repository wants to
pin a runtime this action does not yet know how to install.

## Steps

1. **Get the runtime into the kit's distribution table first.** The download plan for every
   runtime comes from `RuntimeDistribution.resolveResult` in
   `@effected/runtimes/distribution`, which answers `{ url, format, subdirectory?, binary }`
   for a version and host, or a typed refusal for a host it was never published
   for.[^install-runtimes] A new runtime is a new `Runtime` literal and table there, released
   upstream (`spencerbeggs/effected`, dogfooded through the `silk:dogfood` loop), not a file
   in this repository.
2. **Route it in `distributionFor` in `src/steps/install-runtimes.ts`** if it needs anything
   the kit does not do — today only bun's x64 fallback on Windows arm64 below 1.3.10. A
   runtime the kit resolves as-is needs no change here: `resolveResult` dispatches on the
   name, and `provisionArchive` takes the answer whole.[^install-runtimes]
3. **Add the literal to the runtime-name schema in `src/schema/domain.ts`.**
   `export const RuntimeName = Schema.Literals(["node", "bun", "deno"]);` is what
   `devEngines.runtime.name` decodes against; a runtime with no matching literal here can
   never be selected by a consumer's manifest.[^domain-schema]
4. **Add outputs `<name>-version` / `<name>-enabled`** to `action.yml`, `src/schema/outputs.ts`
   (`OUTPUT_NAMES`, currently the 24 names in that const tuple), and the emission list in the
   same file. A parity test asserts `OUTPUT_NAMES` names every `action.yml` output and
   nothing `action.yml` does not declare, and a second test asserts every name in
   `OUTPUT_NAMES` is written exactly once — either will fail until `action.yml`, the schema,
   and the emission call sites all agree.[^outputs-schema][^outputs-test]
5. **Add the manager-activation rule in `src/steps/cache-config.ts` if the runtime is its own
   package manager.** `activePackageManagers` treats `node` as the one runtime whose package
   manager comes from `devEngines.packageManager`; every other runtime activates its own name
   as a manager directly (`active.add(runtime.name === "node" ? config.packageManager.name :
   runtime.name)`) — a runtime that is not its own package manager needs the equivalent
   special case added here, not assumed.[^cache-config]
6. **Add cases to `__test__/unit/descriptors.test.ts`** pinning, through `distributionFor`,
   the url and layout for every platform the action runs the new runtime on, plus at least
   one unsupported host that must be refused.
7. **Add a fixture under `__fixtures__/`** whose `package.json` names the new runtime in
   `devEngines.runtime`, and **a matrix row in `.github/workflows/test.yml`** naming that
   fixture and its `expected-<name>-version` / `expected-<name>-enabled` values, across the
   existing `os` axis (`ubuntu-latest`, `macos-latest`, `windows-latest`).[^test-workflow]
8. **`pnpm build` and commit `dist/`** along with the source change and
   `.github/actions/local/` — the fixture matrix runs the built action, not `src/`.

## End state

The parity tests are green (`OUTPUT_NAMES` against `action.yml`, the emission-coverage test,
and the `RuntimeName` schema decode), and the fixture matrix is green on all three OSes for
the new runtime's row.

See also [`../models/runtime-descriptors.md`](../models/runtime-descriptors.md) for the
distribution table step 1 extends,
[`../decisions/descriptors-are-pure-data.md`](../decisions/descriptors-are-pure-data.md) for
why the host is an argument rather than a service, and
[`../conventions/prose-is-parity-surface.md`](../conventions/prose-is-parity-surface.md) for
the parity-test discipline steps 3–4 exist to satisfy.

[^install-runtimes]: install-runtimes
[^domain-schema]: domain-schema
[^outputs-schema]: outputs-schema
[^outputs-test]: outputs-test
[^cache-config]: cache-config
[^test-workflow]: test-workflow
