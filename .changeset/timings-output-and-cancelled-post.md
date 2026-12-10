---
"@savvy-web/silk-runtime-action": minor
---

## Features

### `timings` output

A new `timings` output holds how long each install step took, as JSON: whole milliseconds keyed by step name (`restore-cache`, `install-runtimes`, `setup-package-manager`, `install-dependencies`, `install-biome`, `install-bats`, `install-kcov`, `turbo-cache`). A step that did no work this run, such as a skipped dependency install or a Biome that was never detected, has no key, so "skipped" reads differently from "instant".

```yaml
- id: setup
  uses: savvy-web/silk-runtime-action@v2
- run: echo '${{ steps.setup.outputs.timings }}' | jq '."install-dependencies"'
```

The post step's cache saves cannot be outputs, because the post step runs after every step that could read one. Each save now logs its duration instead, as in `Cache saved: <key> (68.1s)`.

### A cancelled job skips its cache saves

The post step now runs only when the job was not cancelled (`post-if: "!cancelled()"`). A superseded run no longer spends minutes uploading caches, often half-built ones, while the newer run in the same concurrency group waits on it; the newer run saves its own. A failed job still saves, as before.

## Bug Fixes

* Node on linux ppc64 downloads the `linux-ppc64le` build Node publishes, instead of a file that does not exist
* A runtime version not published for the runner's platform, such as Node 24 on armv7l or an older Deno on Windows arm64, now fails before downloading, naming the version and platform, instead of failing on a 404
* Deno on Windows arm64 installs from Deno 2.6.8, the first release published for it
* String inputs ignore surrounding whitespace, and a whitespace-only value counts as unset, so a stray newline from a YAML block scalar no longer turns `turbo-cache: off` into `auto`
* A cache save that finds its key already taken by another job now says nothing was uploaded, instead of reporting it saved

## Refactoring

* Node, Bun and Deno install through the `@effected` kit's runtime distribution table and its one-call archive provisioner, which verifies the archive holds the binary before caching it and replaces any cached entry that does not. Tool-cache paths and layout are unchanged.
