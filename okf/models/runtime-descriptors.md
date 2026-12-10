---
title: Runtime descriptors — the per-tool download plans installs derive from
description: Where each install's download plan comes from — the kit's RuntimeDistribution for node/bun/deno, local descriptors for the lint tool, BATS and kcov — and the pinned BATS/kcov versions.
status: draft
type: DataModel
resource: ../../src/descriptors
generated:
  by: okfit/claude-code
  at: 2026-12-10T04:18:20Z
sources:
  - id: install-runtimes
    resource: ../../src/steps/install-runtimes.ts
  - id: biome
    resource: ../../src/descriptors/biome.ts
  - id: bats
    resource: ../../src/descriptors/bats.ts
  - id: kcov
    resource: ../../src/descriptors/kcov.ts
x-okfit-integrity:
  generated:
    body: 13a4e01a823d2fbc
---

# Runtime descriptors — the per-tool download plans installs derive from

Every install step reads its download plan from a pure, total table rather than computing URLs
or archive layouts inline. For the three runtimes that table is the kit's; for the other
tools it is a file in `src/descriptors/`.

## node, bun and deno: the kit's `RuntimeDistribution`

`install-runtimes.ts` resolves each `devEngines.runtime` entry through
`RuntimeDistribution.resolveResult` from `@effected/runtimes/distribution`, with the host
narrowed by `RuntimeHost.fromProcess`.[^install-runtimes] The answer is
`{ url, format, subdirectory?, binary }`, which spreads straight into
`ToolInstaller.provisionArchive`. `subdirectory`'s first segment is the archive's wrapper
directory, stripped before the cache write so the entry is the canonical
`<tool>/<version>/<arch>` layout; the rest is the binary directory inside it (node's `bin` on
Unix).

The table is still pure and total: the host arrives as arguments, and a host or version a
runtime never published is a typed failure (`UnsupportedHostError`,
`UnsupportedVersionError`) that `distributionFor` turns into the step's
`unsupported-platform`, before anything is fetched.[^install-runtimes]

| Runtime | Archive | Layout | Hosts worth knowing |
| --- | --- | --- | --- |
| node | `tar` (POSIX) / `zip` (win32) | wrapper stripped; `bin` on POSIX, root on Windows | ppc64 is the `linux-ppc64le` build; armv7l only before 24; `win-arm64` from 19.9 |
| bun | `zip` | wrapper (the target name) stripped; binary at the root | native `bun-windows-aarch64` only from 1.3.10 — see below |
| deno | `zip` | flat; the entry is the binary directory | Windows arm64 from 2.6.8 |

**One local exception: bun on Windows arm64 below 1.3.10.** The kit refuses that host, because
bun published no native build for it. This action installed the x64 build there before the
kit table existed, and Windows on Arm runs it under emulation, so `distributionFor` retries
that one refusal as x64 rather than failing a job that used to pass.[^install-runtimes]

## The other tools: `src/descriptors/`

| Tool | Source | Archive | Layout notes |
| --- | --- | --- | --- |
| biome | `https://github.com/biomejs/biome/releases/download/%40biomejs%2Fbiome%40{v}/{asset}` | none (bare executable) | `BiomePlan` is `{ url, binary }` (`biome.ts:12-26`). Six published assets across linux/darwin/win32 × x64/arm64, no musl variant and no freebsd (`biome.ts:36-40`); the cached name is `biome`/`biome.exe`, deliberately not the asset's own `biome-linux-x64` spelling[^biome] |

## Biome is not a runtime archive

Biome ships a bare executable: no archive, no extraction, no layout fixup. `BiomePlan`'s two
fields — `url` and `binary` — are exactly what `ToolInstaller.provisionFile` takes
(`biome.ts:12-26`).

## The BATS/kcov pinned versions

Both toolchains version by a **pinned constant in the descriptor**, bumped by changeset —
there are no version inputs and no `devEngines` entry for either, because the action's rule is
absolute versions only and a constant is absolute by construction.

| Tool | Version | Source |
| --- | --- | --- |
| bats-core | `1.14.0` | `bats-core/bats-core` (`bats.ts:14`) |
| bats-support | `0.3.0` | `bats-core/bats-support` (`bats.ts:38`) |
| bats-assert | `2.2.4` | `bats-core/bats-assert` (`bats.ts:39`) |
| bats-file | `0.4.0` | `bats-core/bats-file` (`bats.ts:40`) |
| bats-mock | `1.2.5` | `jasonkarns/bats-mock` (`bats.ts:41,80-86`) |
| kcov | `43` | `SimonKagstrom/kcov` (`kcov.ts:21`)[^kcov] |

`bats-mock` is spelled out in the table rather than derived from the uniform `bats-core/<name>`
pattern the other three libraries share (`library`, `bats.ts:89-96`): it comes from
`jasonkarns/bats-mock`, not the `bats-core` org, so deriving its URL the same way the other
three are derived would point at a `bats-core/bats-mock` repository that does not exist.

## `descriptors/bats.ts` takes no host, and the asymmetry is deliberate

Every other plan here — the runtimes' table, biome, kcov — takes the host as an argument and
answers with a per-platform asset. `bats.ts` takes nothing (`bats.ts:1-11`). bats-core and all
four helper libraries are **shell scripts**, published as one platform-independent source
tarball each[^bats] — there is no asset table because there is no platform choice to make. A `host`
parameter here would be one no branch ever reads; a reviewer looking for a "missing" platform
matrix on this file should stop at this note rather than add one.

kcov, by contrast, does take a host (`kcov.ts:71-83`): it is compiled from source, and
`buildDeps` differs by platform (`LINUX_BUILD_DEPS`, `DARWIN_BUILD_DEPS`, `kcov.ts:39-58`),
with `win32` refused outright as a `Result` failure — kcov has no Windows build at all
(`kcov.ts:67-74`).

[^install-runtimes]: install-runtimes
[^biome]: biome
[^bats]: bats
[^kcov]: kcov
