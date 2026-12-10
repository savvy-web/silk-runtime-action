import { ActionLogger, ActionOutputs, ToolInstaller } from "@effected/github-actions";
import { RuntimeDistribution, RuntimeHost } from "@effected/runtimes/distribution";
import { Data, Effect, Option, Path, Result } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { RuntimeConfig, RuntimeName, RuntimeSpec } from "../schema/domain.js";

/**
 * Raised when a `devEngines.runtime` entry cannot be resolved, downloaded,
 * extracted, or cached into the runner's tool cache.
 *
 * @remarks
 * `verify` covers everything after the tool is in the cache: publishing its bin
 * directory to `PATH` and running the binary once. Both are the same class of
 * failure to a caller — the runtime is installed but unusable — and neither is
 * worth its own literal.
 */
export class RuntimeInstallError extends Data.TaggedError("RuntimeInstallError")<{
	readonly reason: "download" | "extract" | "cache" | "unsupported-platform" | "verify";
	readonly message: string;
	readonly cause?: unknown;
}> {}

/** One runtime, on the runner, with the directory that was published to `PATH`. */
export interface InstalledRuntime {
	readonly name: RuntimeName;
	readonly version: string;
	readonly path: string;
}

/** The runner's operating system and architecture. */
export interface Host {
	readonly platform: string;
	readonly arch: string;
}

/**
 * The host, read from the process.
 *
 * @remarks
 * The **only** place this step touches `process`. The distribution lookup takes
 * the host as arguments, so every platform is exercisable without
 * monkey-patching the process — legacy read `process.platform` inside the installer and
 * `os.platform()` inside the Biome descriptor, and neither was testable
 * (`legacy-v1/services/runtime-installer.ts:89,93`).
 */
export const currentHost = (): Host => ({ platform: process.platform, arch: process.arch });

/** The distribution table refusing a host or version. Carries the prose the installer reports. */
class PlanError extends Data.TaggedError("PlanError")<{ readonly message: string }> {}

/**
 * Where `spec` downloads from on `host`, and how its archive is laid out.
 *
 * @remarks
 * The url and layout table is the kit's: `RuntimeDistribution` from
 * `@effected/runtimes/distribution`, which knows which hosts each release was
 * published for. A host or version a runtime never published is a
 * {@link PlanError} here, before anything is fetched, rather than a 404.
 *
 * One host keeps a fallback the kit does not make: **bun on Windows arm64**.
 * Bun publishes a native `bun-windows-aarch64` build only from 1.3.10. Before
 * that this action installed the x64 build, which Windows on Arm runs under
 * emulation, and a pin below 1.3.10 keeps working that way rather than failing
 * a job that passed before.
 */
export const distributionFor = (spec: RuntimeSpec, host: Host): Result.Result<RuntimeDistribution, PlanError> => {
	const runtimeHost = RuntimeHost.fromProcess(host.platform, host.arch);
	if (Option.isNone(runtimeHost)) {
		return Result.fail(
			new PlanError({ message: `Unsupported platform for ${spec.name}: ${host.platform}-${host.arch}` }),
		);
	}
	const request = { version: spec.version, os: runtimeHost.value.os, arch: runtimeHost.value.arch };
	const resolved = RuntimeDistribution.resolveResult(spec.name, request);
	const emulated =
		Result.isFailure(resolved) &&
		resolved.failure._tag === "UnsupportedHostError" &&
		spec.name === "bun" &&
		request.os === "win32" &&
		request.arch === "arm64"
			? RuntimeDistribution.bunResult({ ...request, arch: "x64" })
			: resolved;
	return Result.mapError(emulated, (error) => new PlanError({ message: error.message }));
};

/** The installed binary would not run. */
class VerifyError extends Data.TaggedError("VerifyError")<{ readonly message: string }> {}

/**
 * A human-readable reason for any thrown or failed value.
 *
 * @remarks
 * Ported from `legacy-v1/services/runtime-installer.ts:12-22` with the first
 * two branches **swapped**: a `message` now wins over a `reason`. Legacy's
 * order made sense against a kit whose errors carried prose in `reason`; the
 * `@effected` errors carry a discriminant there (`downloadFailed`) and the
 * prose in a `message` getter beside it ("Could not download <url> (HTTP
 * 404)"). Under the legacy order every install failure rendered as one word.
 *
 * This is prose for a human reading a failed job. {@link classify} reads
 * `reason` instead, and the two deliberately stay separate: one is the
 * discriminant, the other is the sentence.
 */
const extractErrorReason = (error: unknown): string => {
	if (error !== null && typeof error === "object") {
		const candidate = error as Record<string, unknown>;
		if (typeof candidate.message === "string" && candidate.message !== "") return candidate.message;
		if (typeof candidate.reason === "string" && candidate.reason !== "") return candidate.reason;
		if (typeof candidate._tag === "string") return candidate._tag;
	}
	const rendered = String(error);
	return rendered === "" ? "Unknown error" : rendered;
};

/**
 * Which stage a failure belongs to, for a caller that branches on the reason.
 *
 * @remarks
 * Reads the error's `reason` **discriminant**, not the prose
 * {@link extractErrorReason} renders. Unifying the two would tie a routing
 * decision to a message string.
 */
const classify = (error: unknown): RuntimeInstallError["reason"] => {
	if (error === null || typeof error !== "object") return "verify";
	const candidate = error as { readonly _tag?: unknown; readonly reason?: unknown };
	if (candidate._tag === "PlanError") return "unsupported-platform";
	if (candidate._tag === "ToolInstallerError") {
		// A download that hashed wrong or could not be checked is still the
		// download's failure; an archive without the binary where the table
		// says is the extract's.
		if (
			candidate.reason === "downloadFailed" ||
			candidate.reason === "integrityMismatch" ||
			candidate.reason === "integrityUnverifiable"
		) {
			return "download";
		}
		if (candidate.reason === "extractFailed" || candidate.reason === "layoutUnexpected") return "extract";
		if (candidate.reason === "cacheFailed") return "cache";
	}
	return "verify";
};

/**
 * Installs one runtime: provision it into the tool cache (a hit, or a download,
 * extract and cache on a miss), then publish it to `PATH` and run it once.
 */
const installOne = (spec: RuntimeSpec, host: Host) =>
	Effect.gen(function* () {
		const installer = yield* ToolInstaller;
		const outputs = yield* ActionOutputs;
		const path = yield* Path.Path;
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

		const plan = yield* Effect.fromResult(distributionFor(spec, host));
		yield* Effect.logDebug(`${spec.name} ${spec.version}: ${plan.url}`);

		// `provisionArchive` is the whole find → download → extract → cache chain.
		// A runner that already has this exact version is a hit and downloads
		// nothing (legacy re-downloaded every run, oracle 13); an entry without
		// its binary is reinstalled over. The archive's wrapper directory — the
		// first segment of `subdirectory` — is stripped before the cache write,
		// so the entry is the canonical `<tool>/<version>/<arch>` layout the
		// runner image and the `setup-*` actions use, and `binDir` is node's
		// `bin` on Unix and the entry itself everywhere else.
		const provisioned = yield* installer.provisionArchive({
			tool: spec.name,
			version: spec.version,
			url: plan.url,
			format: plan.format,
			binary: plan.binary,
			subdirectory: plan.subdirectory,
		});
		yield* Effect.logDebug(`${spec.name} ${spec.version}: cached at ${provisioned.directory}`);

		const toolPath = provisioned.binDir;
		yield* outputs.addPath(toolPath);

		// `addPath` writes `GITHUB_PATH`, which only takes effect in *later*
		// steps, so the probe runs the binary by absolute path. Legacy invoked the
		// bare name and therefore verified whatever the runner already had.
		//
		// `exitCode` leaves stdout and stderr undrained, which is safe for
		// `--version` — a line or two fits the pipe buffer and the process exits.
		// A chattier command would fill the buffer and block forever; anything
		// verbose belongs on a member that drains, such as `string` or `lines`.
		const binary = path.join(toolPath, plan.binary);
		const exitCode = yield* spawner.exitCode(ChildProcess.make(binary, ["--version"]));
		if (exitCode !== 0) return yield* new VerifyError({ message: `${binary} --version exited ${exitCode}` });

		return { name: spec.name, version: spec.version, path: toolPath } satisfies InstalledRuntime;
	}).pipe(
		// One collapse for every stage, so a caller sees a single error class with
		// the runtime and version in its message (oracle 29).
		Effect.catch((error) =>
			Effect.fail(
				new RuntimeInstallError({
					reason: classify(error),
					message: `Failed to install ${spec.name}@${spec.version}: ${extractErrorReason(error)}`,
					cause: error,
				}),
			),
		),
	);

/**
 * Installs every runtime in `config.runtimes` into the runner's tool cache.
 *
 * @remarks
 * Sequential, in `devEngines` declaration order, and fatal on the first failure
 * — a later runtime is not attempted (oracle 15, 34). Duplicates are not
 * deduplicated: a manifest that declares the same runtime twice installs it
 * twice, which is v1 behavior (oracle 42), and the tool-cache hit makes the
 * second pass cheap.
 *
 * `ActionOutputs` is in `R` because `ToolInstaller` deliberately stops at the
 * tool cache — putting an installed runtime's `bin` on `PATH` is
 * `ActionOutputs.addPath` (dossier §A8). `Path` joins the bin subdirectory,
 * and `ChildProcessSpawner` runs the verify probe.
 *
 * `host` defaults to the process and is a parameter for one reason: it is what
 * lets a test exercise the Windows layout and a platform a runtime publishes no
 * build for. Callers pass one argument.
 */
export const installRuntimes = (
	config: RuntimeConfig,
	host: Host = currentHost(),
): Effect.Effect<
	ReadonlyArray<InstalledRuntime>,
	RuntimeInstallError,
	ToolInstaller | ActionOutputs | ActionLogger | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
	Effect.gen(function* () {
		const logger = yield* ActionLogger;
		return yield* Effect.forEach(config.runtimes, (spec) =>
			// One step per runtime, nested in the pipeline's `Install runtimes` step:
			// each writes one result line, and a failure still spills the url and
			// cache path unfolded.
			logger
				.step(spec.name, installOne(spec, host))
				.pipe(Effect.tap((installed) => Effect.logInfo(`${installed.name} ${installed.version}`))),
		);
	});
