import { assert, describe, it } from "@effect/vitest";
import {
	ActionLogger,
	ActionOutputs,
	RunnerFileUnavailableError,
	ToolInstaller,
	ToolInstallerError,
} from "@effected/github-actions";
import { Effect, Layer, Logger, Path, Stream } from "effect";
import type { ChildProcess, CommandLine } from "effect/process";
import { ChildProcessSpawner } from "effect/process";

import { RuntimeConfig } from "../../../src/schema/domain.js";
import type { Host } from "../../../src/steps/install-runtimes.js";
import { RuntimeInstallError, currentHost, installRuntimes } from "../../../src/steps/install-runtimes.js";

/** The host every case runs against unless it is testing a different one. */
const LINUX_X64: Host = { platform: "linux", arch: "x64" };

/** A config carrying exactly the runtimes a case needs, in declaration order. */
const configOf = (
	first: { name: "node" | "bun" | "deno"; version: string },
	...rest: ReadonlyArray<{ name: "node" | "bun" | "deno"; version: string }>
) => RuntimeConfig.make({ packageManager: { name: "pnpm", version: "10.20.0" }, runtimes: [first, ...rest] });

/**
 * A `ChildProcessSpawner` double.
 *
 * @remarks
 * Written out member by member rather than through `ChildProcessSpawner.make`,
 * which derives every member from `spawn` and so would need a whole
 * `ChildProcessHandle` to stub the one member the verify probe uses. Every
 * other member dies, per the house rule.
 */
const spawnerTest = (
	onExitCode: (command: ChildProcess.Command) => Effect.Effect<number>,
): Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> =>
	Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
		spawn: () => Effect.die(new Error("ChildProcessSpawner.spawn not stubbed")),
		exitCode: (command) => Effect.map(onExitCode(command), ChildProcessSpawner.ExitCode),
		streamString: () => Stream.die(new Error("ChildProcessSpawner.streamString not stubbed")),
		streamLines: () => Stream.die(new Error("ChildProcessSpawner.streamLines not stubbed")),
		lines: () => Effect.die(new Error("ChildProcessSpawner.lines not stubbed")),
		string: () => Effect.die(new Error("ChildProcessSpawner.string not stubbed")),
	});

/** Records what a case's doubles were asked to do, so order and elision are assertable. */
interface Recorder {
	readonly calls: Array<string>;
	readonly urls: Array<string>;
	readonly paths: Array<string>;
	readonly probes: Array<{ readonly command: string; readonly args: ReadonlyArray<CommandLine.Word> }>;
	readonly logs: Array<string>;
}

const recorder = (): Recorder => ({ calls: [], urls: [], paths: [], probes: [], logs: [] });

/** A seeded tool cache under `/opt/toolcache` on an x64 runner, holding `entries`. */
const seeded = (...entries: ReadonlyArray<{ tool: string; version: string; files: ReadonlyArray<string> }>) => ({
	cached: entries,
	root: "/opt/toolcache",
	arch: "x64",
});

/**
 * Every service `installRuntimes` requires, doubled around a happy-path
 * install.
 *
 * @remarks
 * `installer` overrides individual `ToolInstaller` members; `bareInstaller`
 * drops the happy-path double entirely, so every member the case does not
 * stub dies — which is how "nothing was downloaded" becomes an assertion rather
 * than an absence. `cache` seeds the kit double's tool cache, whose hit rule
 * is the live layer's: a seeded entry holding the binary answers a
 * `provisionArchive` without reaching a download.
 *
 * The happy-path `provisionArchive` answers the layout the live layer does:
 * the entry is `<tool>/<version>`, and `binDir` is whatever of `subdirectory`
 * follows the wrapper segment, inside it.
 */
const layerFor = (
	log: Recorder,
	options: {
		readonly installer?: Partial<ToolInstaller["Service"]>;
		readonly bareInstaller?: boolean;
		readonly cache?: ReturnType<typeof seeded>;
		readonly exitCode?: number;
		readonly addPath?: ActionOutputs["Service"]["addPath"];
	} = {},
) =>
	Layer.mergeAll(
		ToolInstaller.layerTest(
			{
				...(options.bareInstaller === true
					? {}
					: {
							provisionArchive: (provision) =>
								Effect.sync(() => {
									log.calls.push(
										`provisionArchive:${provision.tool}@${provision.version}:${provision.format}:${provision.subdirectory ?? ""}`,
									);
									log.urls.push(provision.url);
									const directory = `/opt/toolcache/${provision.tool}/${provision.version}`;
									const inner = (provision.subdirectory ?? "").split("/").slice(1).join("/");
									return { directory, binDir: inner === "" ? directory : `${directory}/${inner}` };
								}),
						}),
				...options.installer,
			},
			options.cache,
		),
		ActionOutputs.layerTest({
			addPath:
				options.addPath ??
				((path) =>
					Effect.sync(() => {
						log.calls.push(`addPath:${path}`);
						log.paths.push(path);
					})),
		}),
		ActionLogger.layerTest({}),
		Logger.layer([
			Logger.make<unknown, void>(({ message }) => {
				log.logs.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
			}),
		]),
		Path.layer,
		spawnerTest((command) =>
			Effect.sync(() => {
				// A piped command would be a bug: the probe is one binary, one flag.
				if (command._tag !== "StandardCommand") throw new Error("expected a standard command");
				log.calls.push(`probe:${command.command}`);
				log.probes.push({ command: command.command, args: command.args });
				return options.exitCode ?? 0;
			}),
		),
	);

describe("installRuntimes", () => {
	it.effect("provisions a runtime in one call, then publishes and verifies it", () =>
		Effect.gen(function* () {
			const log = recorder();
			const installed = yield* installRuntimes(configOf({ name: "node", version: "24.11.0" }), LINUX_X64).pipe(
				Effect.provide(layerFor(log)),
			);

			assert.deepStrictEqual(installed, [
				{ name: "node", version: "24.11.0", path: "/opt/toolcache/node/24.11.0/bin" },
			]);
			assert.deepStrictEqual(log.urls, ["https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-x64.tar.gz"]);
			assert.deepStrictEqual(log.calls, [
				"provisionArchive:node@24.11.0:tar:node-v24.11.0-linux-x64/bin",
				"addPath:/opt/toolcache/node/24.11.0/bin",
				"probe:/opt/toolcache/node/24.11.0/bin/node",
			]);
		}),
	);

	it.effect("short-circuits on a tool-cache hit, still publishing PATH and verifying", () =>
		Effect.gen(function* () {
			const log = recorder();
			const installed = yield* installRuntimes(configOf({ name: "node", version: "24.11.0" }), LINUX_X64).pipe(
				Effect.provide(
					// No member is stubbed: a download, extraction or cache write
					// reaching this double dies rather than quietly succeeding.
					layerFor(log, {
						bareInstaller: true,
						cache: seeded({ tool: "node", version: "24.11.0", files: ["bin/node"] }),
					}),
				),
			);

			assert.strictEqual(installed[0]?.path, "/opt/toolcache/node/24.11.0/x64/bin");
			assert.deepStrictEqual(log.calls, [
				"addPath:/opt/toolcache/node/24.11.0/x64/bin",
				"probe:/opt/toolcache/node/24.11.0/x64/bin/node",
			]);
		}),
	);

	it.effect("provisions a flat zip with no subdirectory", () =>
		Effect.gen(function* () {
			const log = recorder();
			yield* installRuntimes(configOf({ name: "deno", version: "2.5.6" }), LINUX_X64).pipe(
				Effect.provide(layerFor(log)),
			);
			assert.include(log.calls, "provisionArchive:deno@2.5.6:zip:");
		}),
	);

	it.effect("publishes the cached path unchanged when the archive is flat", () =>
		Effect.gen(function* () {
			const log = recorder();
			const installed = yield* installRuntimes(configOf({ name: "deno", version: "2.5.6" }), LINUX_X64).pipe(
				Effect.provide(layerFor(log)),
			);
			assert.strictEqual(installed[0]?.path, "/opt/toolcache/deno/2.5.6");
			assert.deepStrictEqual(log.paths, ["/opt/toolcache/deno/2.5.6"]);
		}),
	);

	it.effect("caches the inside of node's Windows wrapper directory, not the wrapper", () =>
		Effect.gen(function* () {
			const log = recorder();
			const installed = yield* installRuntimes(configOf({ name: "node", version: "24.11.0" }), {
				platform: "win32",
				arch: "x64",
			}).pipe(Effect.provide(layerFor(log)));
			const path = yield* Path.Path;

			// The wrapper is the whole subdirectory, so it is stripped before the
			// cache write and the binary sits at the entry's root.
			assert.include(log.calls, "provisionArchive:node@24.11.0:zip:node-v24.11.0-win-x64");
			assert.strictEqual(installed[0]?.path, "/opt/toolcache/node/24.11.0");
			assert.deepStrictEqual(log.paths, ["/opt/toolcache/node/24.11.0"]);
			assert.strictEqual(log.probes[0]?.command, path.join("/opt/toolcache/node/24.11.0", "node.exe"));
		}).pipe(Effect.provide(Path.layer)),
	);

	it.effect("caches the inside of bun's archive folder, not the folder", () =>
		Effect.gen(function* () {
			const log = recorder();
			const installed = yield* installRuntimes(configOf({ name: "bun", version: "1.3.3" }), LINUX_X64).pipe(
				Effect.provide(layerFor(log)),
			);
			assert.include(log.calls, "provisionArchive:bun@1.3.3:zip:bun-linux-x64");
			assert.strictEqual(installed[0]?.path, "/opt/toolcache/bun/1.3.3");
			assert.strictEqual(log.probes[0]?.command, "/opt/toolcache/bun/1.3.3/bun");
		}),
	);

	it.effect("resolves a Windows node cache hit to the same path a miss produces", () =>
		Effect.gen(function* () {
			const log = recorder();
			const installed = yield* installRuntimes(configOf({ name: "node", version: "24.11.0" }), {
				platform: "win32",
				arch: "x64",
			}).pipe(
				Effect.provide(
					layerFor(log, {
						bareInstaller: true,
						cache: seeded({ tool: "node", version: "24.11.0", files: ["node.exe"] }),
					}),
				),
			);
			const path = yield* Path.Path;

			assert.strictEqual(installed[0]?.path, "/opt/toolcache/node/24.11.0/x64");
			assert.strictEqual(log.probes[0]?.command, path.join("/opt/toolcache/node/24.11.0/x64", "node.exe"));
		}).pipe(Effect.provide(Path.layer)),
	);

	it.effect("resolves a bun cache hit to the same path a miss produces", () =>
		Effect.gen(function* () {
			const log = recorder();
			const installed = yield* installRuntimes(configOf({ name: "bun", version: "1.3.3" }), LINUX_X64).pipe(
				Effect.provide(
					layerFor(log, { bareInstaller: true, cache: seeded({ tool: "bun", version: "1.3.3", files: ["bun"] }) }),
				),
			);
			assert.strictEqual(installed[0]?.path, "/opt/toolcache/bun/1.3.3/x64");
			assert.strictEqual(log.probes[0]?.command, "/opt/toolcache/bun/1.3.3/x64/bun");
		}),
	);

	it.effect("verifies by running the installed binary, not whatever is on PATH", () =>
		Effect.gen(function* () {
			const log = recorder();
			yield* installRuntimes(configOf({ name: "deno", version: "2.5.6" }), LINUX_X64).pipe(
				Effect.provide(layerFor(log)),
			);
			assert.deepStrictEqual(log.probes, [{ command: "/opt/toolcache/deno/2.5.6/deno", args: ["--version"] }]);
		}),
	);

	it.effect("installs every runtime sequentially, in devEngines order", () =>
		Effect.gen(function* () {
			const log = recorder();
			const installed = yield* installRuntimes(
				configOf({ name: "node", version: "24.11.0" }, { name: "bun", version: "1.3.3" }),
				LINUX_X64,
			).pipe(Effect.provide(layerFor(log)));

			assert.deepStrictEqual(
				installed.map((runtime) => runtime.name),
				["node", "bun"],
			);
			// node's whole sequence, its probe included, completes before bun's begins.
			assert.isAbove(
				log.calls.indexOf("provisionArchive:bun@1.3.3:zip:bun-linux-x64"),
				log.calls.indexOf("probe:/opt/toolcache/node/24.11.0/bin/node"),
			);
		}),
	);

	it.effect("logs one step line per runtime, as `{name} {version}`", () =>
		Effect.gen(function* () {
			const log = recorder();
			yield* installRuntimes(
				configOf({ name: "node", version: "24.11.0" }, { name: "bun", version: "1.3.3" }),
				LINUX_X64,
			).pipe(Effect.provide(layerFor(log)));
			assert.include(log.logs, "node 24.11.0");
			assert.include(log.logs, "bun 1.3.3");
		}),
	);

	it.effect("defaults the host to the process it is running on", () =>
		Effect.gen(function* () {
			const log = recorder();
			yield* installRuntimes(configOf({ name: "node", version: "24.11.0" })).pipe(Effect.provide(layerFor(log)));
			const host = currentHost();
			assert.include(log.urls[0], `-${host.platform === "win32" ? "win" : host.platform}-`);
		}),
	);

	it.effect("reports a download failure as one RuntimeInstallError naming the runtime", () =>
		Effect.gen(function* () {
			const log = recorder();
			const error = yield* Effect.flip(
				installRuntimes(configOf({ name: "node", version: "24.11.0" }), LINUX_X64).pipe(
					Effect.provide(
						layerFor(log, {
							installer: {
								provisionArchive: ({ url }) =>
									Effect.fail(new ToolInstallerError({ reason: "downloadFailed", subject: url, status: 404 })),
							},
						}),
					),
				),
			);

			assert.strictEqual(error._tag, "RuntimeInstallError");
			assert.strictEqual(error.reason, "download");
			// The kit error's prose, not its discriminant: a failed job says what
			// went wrong and where.
			assert.strictEqual(
				error.message,
				"Failed to install node@24.11.0: Could not download https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-x64.tar.gz (HTTP 404)",
			);
			assert.isDefined(error.cause);
		}),
	);

	it.effect.each([
		["downloadFailed", "download"],
		["integrityMismatch", "download"],
		["integrityUnverifiable", "download"],
		["extractFailed", "extract"],
		["layoutUnexpected", "extract"],
		["cacheFailed", "cache"],
	] as const)("classifies a provisioner %s as %s", ([kitReason, reason]) =>
		Effect.gen(function* () {
			const log = recorder();
			const error = yield* Effect.flip(
				installRuntimes(configOf({ name: "deno", version: "2.5.6" }), LINUX_X64).pipe(
					Effect.provide(
						layerFor(log, {
							installer: {
								provisionArchive: ({ tool }) =>
									Effect.fail(new ToolInstallerError({ reason: kitReason, subject: tool })),
							},
						}),
					),
				),
			);
			assert.strictEqual(error.reason, reason);
		}),
	);

	it.effect("refuses a platform the runtime publishes no build for", () =>
		Effect.gen(function* () {
			const log = recorder();
			const error = yield* Effect.flip(
				installRuntimes(configOf({ name: "deno", version: "2.5.6" }), { platform: "win32", arch: "arm64" }).pipe(
					Effect.provide(layerFor(log)),
				),
			);
			assert.strictEqual(error.reason, "unsupported-platform");
			assert.strictEqual(error.message, "Failed to install deno@2.5.6: Deno 2.5.6 is not published for win32-arm64");
			// Nothing was downloaded: the refusal happens before any I/O.
			assert.deepStrictEqual(log.calls, []);
		}),
	);

	it.effect("classifies a non-zero verify probe as verify", () =>
		Effect.gen(function* () {
			const log = recorder();
			const error = yield* Effect.flip(
				installRuntimes(configOf({ name: "deno", version: "2.5.6" }), LINUX_X64).pipe(
					Effect.provide(layerFor(log, { exitCode: 127 })),
				),
			);
			assert.strictEqual(error.reason, "verify");
			assert.strictEqual(
				error.message,
				"Failed to install deno@2.5.6: /opt/toolcache/deno/2.5.6/deno --version exited 127",
			);
		}),
	);

	it.effect("classifies a PATH publication failure as verify", () =>
		Effect.gen(function* () {
			const log = recorder();
			const error = yield* Effect.flip(
				installRuntimes(configOf({ name: "deno", version: "2.5.6" }), LINUX_X64).pipe(
					Effect.provide(
						layerFor(log, {
							addPath: () => Effect.fail(new RunnerFileUnavailableError({ file: "GITHUB_PATH" })),
						}),
					),
				),
			);
			assert.strictEqual(error.reason, "verify");
			assert.strictEqual(
				error.message,
				'Failed to install deno@2.5.6: Runner file "GITHUB_PATH" is not available; is this running on a GitHub runner?',
			);
		}),
	);

	it.effect("stops at the first failing runtime rather than installing the rest", () =>
		Effect.gen(function* () {
			const log = recorder();
			yield* Effect.flip(
				installRuntimes(
					configOf({ name: "node", version: "24.11.0" }, { name: "bun", version: "1.3.3" }),
					LINUX_X64,
				).pipe(
					Effect.provide(
						layerFor(log, {
							installer: {
								provisionArchive: ({ url }) =>
									Effect.fail(new ToolInstallerError({ reason: "downloadFailed", subject: url })),
							},
						}),
					),
				),
			);
			assert.notInclude(log.calls, "provisionArchive:bun@1.3.3:zip:bun-linux-x64");
		}),
	);

	it("RuntimeInstallError carries its tag and reason", () => {
		const error = new RuntimeInstallError({ reason: "download", message: "download failed" });
		assert.strictEqual(error._tag, "RuntimeInstallError");
		assert.strictEqual(error.reason, "download");
		assert.strictEqual(error.message, "download failed");
	});
});

describe("currentHost", () => {
	it("reads the runner's platform and architecture from the process", () => {
		assert.deepStrictEqual(currentHost(), { platform: process.platform, arch: process.arch });
	});
});
