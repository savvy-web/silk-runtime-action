# DataModel

* [Cache config — key formats, ladders, lockfile patterns, and archived paths](cache-config.md) - The pure decisions every cache key and archived path set derives from, and what breaks when one is wrong.
* [Cross-phase state — STATE_KEYS and the four Schema.Class bundles](cross-phase-state.md) - What main writes and post reads across the GitHub Actions main/post process boundary, and what breaks when an entry's shape is wrong.
* [Runtime descriptors — the per-tool download plans installs derive from](runtime-descriptors.md) - Where each install's download plan comes from — the kit's RuntimeDistribution for node/bun/deno, local descriptors for the lint tool, BATS and kcov — and the pinned BATS/kcov versions.
