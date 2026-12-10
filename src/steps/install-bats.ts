/**
 * Provisions bats-core and its four helper libraries.
 *
 * @module steps/install-bats
 */

import { homedir } from "node:os";
import { Run } from "@effected/commands";
import type { ActionLogger, ToolInstallerError } from "@effected/github-actions";
import { ActionOutputs, ToolInstaller } from "@effected/github-actions";
import { Data, Effect, FileSystem, Option, Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { ChildProcess } from "effect/process";

import type { BatsLibraryPlan } from "../descriptors/bats.js";
import { batsCorePlan, batsLibraryPlans } from "../descriptors/bats.js";

/**
 * Raised when the BATS toolchain cannot be provisioned.
 *
 * @remarks
 * Four reasons rather than the provisioner's three: `install` is this step's
 * own — copying an extracted library into place, or synthesizing bats-mock's
 * `load.bash` — and has no counterpart upstream.
 */
export class BatsInstallError extends Data.TaggedError("BatsInstallError")<{
	readonly reason: "download" | "extract" | "install" | "publish";
	readonly message: string;
	readonly cause?: unknown;
}> {}

/** What this step put on the runner. */
export interface InstalledBats {
	readonly version: string;
	readonly binDir: string;
	/** The single `BATS_LIB_PATH` entry every library was installed beneath. */
	readonly libPath: string;
	readonly libraries: ReadonlyArray<{ readonly name: string; readonly version: string }>;
}

/**
 * Which of this step's reasons a provisioner failure belongs to.
 *
 * @remarks
 * No `default` arm and an annotated return type, matching `install-biome`'s
 * `classify`: a fourth reason upstream becomes a typecheck failure here rather
 * than a silent miscategorization in a workflow log.
 */
const classify = (error: ToolInstallerError): BatsInstallError["reason"] => {
	switch (error.reason) {
		case "downloadFailed":
		case "integrityMismatch":
		case "integrityUnverifiable":
			return "download";
		case "extractFailed":
		case "layoutUnexpected":
			return "extract";
		case "cacheFailed":
			return "install";
	}
};

const fail = (error: ToolInstallerError) =>
	Effect.fail(new BatsInstallError({ reason: classify(error), message: error.message, cause: error }));

/**
 * The synthesized `load.bash` for a `flat`-layout library that ships none.
 *
 * @remarks
 * `${BASH_SOURCE[0]}` here is **bash** interpolation, for the installed script
 * to evaluate at its own load time — not a placeholder for this module to fill
 * in. It must reach disk verbatim.
 *
 * A **plain** string literal, and it has to be: inside one, `${…}` is inert
 * text that no JavaScript stage can evaluate. The obvious alternatives are both
 * traps, and one of them shipped:
 *
 * - A template literal spelled ``` `…$${"{BASH_SOURCE[0]}"}…` ``` evaluates
 *   correctly *in source* — verified twice, in review and by hand — and is then
 *   **constant-folded by the minifier back into a real substitution**. The
 *   bundled `dist/main.js` came out carrying a live `${BASH_SOURCE[0]}` inside a
 *   template literal, so every run died at module load with
 *   `ReferenceError: BASH_SOURCE is not defined` before the action did anything
 *   at all. This action is bundled and CI runs the committed `dist`, so a string
 *   that survives `tsc` and the unit tests but not the minifier is a string that
 *   only fails in production.
 * - Concatenating `"$" + "{BASH_SOURCE[0]}"` invites the same folding.
 *
 * Biome's `noTemplateCurlyInString` exists to catch a `${…}` that *was* meant to
 * be a template. This one is not, and the rule cannot tell the difference, so it
 * is suppressed here rather than worked around — the workaround is what broke.
 */
// biome-ignore lint/suspicious/noTemplateCurlyInString: shell interpolation for the installed script, not a JS template — see remarks
const BATS_MOCK_LOADER = 'source "$(dirname "${BASH_SOURCE[0]}")/stub.bash"\n';

/**
 * Installs one helper library into `<libRoot>/<name>/`.
 *
 * @remarks
 * The bats-core org's three ship `load.bash` beside `src/`; `bats-mock` ships a
 * flat `stub.bash` / `binstub` and *may* omit `load.bash` entirely. The
 * synthesized fallback is the devcontainer feature script's, carried over
 * verbatim in behavior: a one-line `source` of the sibling `stub.bash`, which is
 * what makes `bats_load_library bats-mock` work at all.
 *
 * `binstub` keeps its executable bit — it is spawned, not sourced.
 */
const installLibrary = (
	lib: BatsLibraryPlan,
	libRoot: string,
): Effect.Effect<void, BatsInstallError, ToolInstaller | FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const installer = yield* ToolInstaller;
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;

		const archive = yield* installer.download(lib.url).pipe(Effect.catch(fail));
		const extracted = yield* installer.extractTar(archive).pipe(Effect.catch(fail));
		const source = path.join(extracted, lib.archiveSubPath);
		const destination = path.join(libRoot, lib.name);

		yield* fs.makeDirectory(destination, { recursive: true }).pipe(
			Effect.catch((cause) =>
				Effect.fail(
					new BatsInstallError({
						reason: "install",
						message: `Could not create ${destination}: ${cause.message}`,
						cause,
					}),
				),
			),
		);
		// `overwrite`, because the destination was *just* created above and a warm
		// `~/.local/share` from an earlier invocation in the same job holds the
		// previous install's files. Without it the copy refuses on an existing
		// tree — `errorOnExist` is the platform default — and a second run of this
		// action in one job fails to provision bats at all. Surfaced by the
		// in-memory volume the tests run against, which enforces the same rule the
		// platform does; the hand-stubbed `copy` it replaced had no opinion.
		yield* fs.copy(source, destination, { overwrite: true }).pipe(
			Effect.catch((cause) =>
				Effect.fail(
					new BatsInstallError({
						reason: "install",
						message: `Could not install ${lib.name} into ${destination}: ${cause.message}`,
						cause,
					}),
				),
			),
		);

		if (lib.layout === "flat") {
			const loader = path.join(destination, "load.bash");
			const present = yield* fs.access(loader).pipe(
				Effect.as(true),
				Effect.catch(() => Effect.succeed(false)),
			);
			if (!present) {
				yield* fs.writeFileString(loader, BATS_MOCK_LOADER).pipe(
					Effect.catch((cause) =>
						Effect.fail(
							new BatsInstallError({
								reason: "install",
								message: `Could not synthesize ${loader}: ${cause.message}`,
								cause,
							}),
						),
					),
				);
			}
			yield* fs.chmod(path.join(destination, "binstub"), 0o755).pipe(Effect.catch(() => Effect.void));
		}

		yield* Effect.logDebug(`${lib.name} ${lib.version} → ${destination}`);
	});

/**
 * Provisions the BATS toolchain, when this run decided to.
 *
 * @remarks
 * bats-core goes into the **tool cache**; the four helper libraries go into
 * `$HOME/.local/share`. That split is deliberate and is dictated by the
 * consumer: `vitest-bats` (the primary consumer) locates libraries by scanning
 * a fixed directory list — `$XDG_CONFIG_HOME`, `~/.config`, `$XDG_DATA_HOME`,
 * `~/.local/share`, `/opt/homebrew/lib`, `/usr/local/lib`, `/usr/lib` — and
 * never reads `BATS_LIB_PATH`. Installing under `~/.local/share` satisfies
 * that scan *and* `bats_load_library` — which resolves `<entry>/<lib>/load.bash`
 * — from one location, and needs no `sudo`, unlike the `/usr/lib` both the
 * devcontainer script and `bats-core/bats-action` write to.
 *
 * `home` is a parameter for the same reason the runtime steps take a `Host`: it
 * is what lets a test exercise the layout without an `$HOME` on the machine
 * running the suite. Its default falls back to `os.homedir()` rather than `""`,
 * and the resolved library root is then **checked absolute before anything is
 * installed under it**. Both halves are load-bearing: with `$HOME` unset — a
 * container entrypoint, `env -i`, a self-hosted runner service account —
 * `join("", ".local", "share")` is the *relative* path `.local/share`, and the
 * action then happily installed four libraries into the checkout and exported
 * `BATS_LIB_PATH=.local/share`. `bats_load_library` resolves a relative entry
 * against whatever the test's working directory happens to be, so every
 * `bats_load_library bats-support` in the consuming repository failed with
 * nothing in the log pointing at the cause. Failing here instead says which
 * variable is missing, once, before any files move.
 *
 * The `jq` probe is a warning, never a failure: `jq` is preinstalled on
 * GitHub-hosted runners, and `Run.succeeds` already collapses a spawn failure
 * to `false`, so a self-hosted runner missing it fails loudly in the log
 * instead of mysteriously later, when `vitest-bats` tries to record a mock.
 */
export const installBats = (
	install: boolean,
	home: string = process.env.HOME ?? homedir(),
): Effect.Effect<
	Option.Option<InstalledBats>,
	BatsInstallError,
	| ToolInstaller
	| ActionOutputs
	| FileSystem.FileSystem
	| Path.Path
	| ActionLogger
	| ChildProcessSpawner.ChildProcessSpawner
> =>
	Effect.gen(function* () {
		if (!install) return Option.none();

		const path = yield* Path.Path;
		// Before the first download, not after: a run with no `$HOME` cannot end
		// anywhere but here, so there is no reason to spend five archive fetches
		// finding that out.
		const libRoot = path.join(home, ".local", "share");
		if (!path.isAbsolute(libRoot)) {
			return yield* Effect.fail(
				new BatsInstallError({
					reason: "install",
					message: `BATS libraries need an absolute home directory, but resolved ${libRoot} — set $HOME on the runner`,
				}),
			);
		}

		const jqPresent = yield* Run.succeeds(ChildProcess.make("jq", ["--version"]));
		if (!jqPresent) {
			yield* Effect.logWarning("jq was not found on PATH — vitest-bats mock recording requires it");
		}

		const installer = yield* ToolInstaller;
		const outputs = yield* ActionOutputs;
		const core = batsCorePlan();

		const archive = yield* installer.download(core.url).pipe(Effect.catch(fail));
		const extracted = yield* installer.extractTar(archive).pipe(Effect.catch(fail));
		const cached = yield* installer
			.cacheDir(path.join(extracted, core.archiveSubPath), "bats", core.version)
			.pipe(Effect.catch(fail));
		const binDir = path.join(cached, core.binSubPath);

		const libraries = batsLibraryPlans();
		for (const lib of libraries) {
			yield* installLibrary(lib, libRoot);
		}

		const publish = (effect: Effect.Effect<void, { readonly message: string }>) =>
			effect.pipe(
				Effect.catch((cause) =>
					Effect.fail(
						new BatsInstallError({
							reason: "publish",
							message: `BATS ${core.version} could not be published: ${cause.message}`,
							cause,
						}),
					),
				),
			);

		yield* publish(outputs.addPath(binDir));
		yield* publish(outputs.exportVariable("BATS_LIB_PATH", libRoot));
		yield* publish(outputs.exportVariable("BATS_PATH", path.join(binDir, "bats")));

		yield* Effect.logInfo(`BATS ${core.version}`);
		return Option.some({
			version: core.version,
			binDir,
			libPath: libRoot,
			libraries: libraries.map((lib) => ({ name: lib.name, version: lib.version })),
		});
	});
