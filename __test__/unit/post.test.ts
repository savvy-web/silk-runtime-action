import { assert, describe, it } from "@effect/vitest";
import type { DetachedProcessOps } from "@effected/github-actions";
import {
	Action,
	ActionCache,
	ActionCacheError,
	ActionLogger,
	ActionState,
	ActionStateError,
	DetachedProcess,
	DetachedSignalFailedError,
	ProcessId,
} from "@effected/github-actions";
import type { MemoryFileSystemSeedEntry } from "@effected/memfs";
import { MemoryFileSystem } from "@effected/memfs";
import type { FileSystem } from "effect";
import { Duration, Effect, Layer, Logger, Option } from "effect";

import { makePost, post, savedLine } from "../../src/post.js";
import { CacheState, KcovCacheState, STATE_KEYS, StoreCacheState, TurboServerState } from "../../src/state.js";

/**
 * `makePost` over a seam that stubs `reap` and nothing else.
 *
 * @remarks
 * The post phase calls exactly one detached operation, so the other two are left
 * unstubbed deliberately: `DetachedProcess.makeTestOps` makes them die naming
 * themselves (effected#240), which turns "this phase does not spawn" from an
 * untested assumption into a failing test if it ever stops being true.
 *
 * That guarantee is worth more here than anywhere else in the suite. The member
 * being replaced signals a pid read back out of `GITHUB_STATE` — so a seam that
 * silently fell through to the real static would send `SIGTERM` to whatever
 * process happens to own the number a fixture made up.
 */
const postReaping = (reap: DetachedProcessOps["reap"]) => makePost(DetachedProcess.makeTestOps({ reap }));

/**
 * The keys `post` reads, in the order it reads them.
 *
 * @remarks
 * Recording them is what makes "post reads exactly the two `STATE_KEYS`" an
 * assertion rather than a comment — a third read added later shows up here.
 */
const makeLayer = (
	read: Array<string>,
	cache: Layer.Layer<ActionCache> = ActionCache.layerTest({}),
): Layer.Layer<ActionCache | ActionLogger | ActionState | FileSystem.FileSystem> =>
	Layer.mergeAll(
		fileSystemTest(),
		ActionState.layerTest({
			getOptional: ((key: string) =>
				Effect.sync(() => {
					read.push(key);
					return Option.none();
				})) as ActionState["Service"]["getOptional"],
		}),
		cache,
		// `ActionLogger.layerSilent` is both the service double and a silent
		// `Effect.log*`, so `post`'s debug lines do not leak into the reporter.
		ActionLogger.layerSilent,
	);

/**
 * The `ActionLogger` service alone, with groups running their body in place.
 *
 * @remarks
 * `ActionLogger.layerSilent` also silences `Effect.log*`, which the cases that
 * capture log lines cannot afford. This is the service double without that
 * half, so a group's lines still reach the capturing logger beside it.
 */
const actionLoggerTest = ActionLogger.layerTest({ group: (_name, effect) => effect });

/** One `ActionCache.save` call, as this suite cares about it. */
interface Saved {
	readonly paths: ReadonlyArray<string>;
	readonly key: string;
}

/** An `ActionCache` double recording every save, answering with `answer`. */
const cacheTest = (
	saves: Array<Saved>,
	answer: Effect.Effect<"written" | "exists", ActionCacheError> = Effect.succeed("written"),
): Layer.Layer<ActionCache> =>
	ActionCache.layerTest({
		save: (paths, key) => {
			saves.push({ paths, key: typeof key === "string" ? key : key.key });
			return answer;
		},
	});

/** An `ActionState` serving `cache` under the cache key, and nothing else. */
const stateWith = (cache: Option.Option<CacheState>): Layer.Layer<ActionState> =>
	ActionState.layerTest({
		getOptional: ((key: string) =>
			Effect.succeed(key === STATE_KEYS.cache ? cache : Option.none())) as ActionState["Service"]["getOptional"],
	});

/**
 * An `ActionState` serving `kcov` under the kcov-cache key and, optionally,
 * `cache` under the dependency-cache key — for the tests that need both
 * present at once (a failing kcov save must not cost the dependency save).
 */
const stateWithKcov = (
	kcov: Option.Option<KcovCacheState>,
	cache: Option.Option<CacheState> = Option.none(),
): Layer.Layer<ActionState> =>
	ActionState.layerTest({
		getOptional: ((key: string) =>
			Effect.succeed(
				key === STATE_KEYS.kcovCache ? kcov : key === STATE_KEYS.cache ? cache : Option.none(),
			)) as ActionState["Service"]["getOptional"],
	});

/**
 * A volume holding `directories` — each key a directory, each value its file
 * names — and nothing else.
 *
 * @remarks
 * The store save probes each configured directory for content before archiving
 * it, so this is the seam that separates "the manager created its store root and
 * downloaded nothing" from "there is a store here worth keeping" — the two cases
 * a configured path list cannot tell apart. On a volume all three states are
 * expressible as themselves: absent (unseeded), present-and-empty
 * (`MemoryFileSystem.directory()`), and populated.
 */
const fileSystemTest = (directories: Readonly<Record<string, ReadonlyArray<string>>> = {}) =>
	MemoryFileSystem.layerWith(
		Object.fromEntries(
			Object.entries(directories).flatMap(
				([directory, entries]): ReadonlyArray<readonly [string, MemoryFileSystemSeedEntry]> =>
					entries.length === 0
						? [[directory, MemoryFileSystem.directory()]]
						: entries.map((entry) => [`${directory}/${entry}`, ""]),
			),
		),
	);

/** Runs `post` over `state` and `cache`, capturing every log line it emits. */
const runPost = (options: {
	readonly state: Layer.Layer<ActionState>;
	readonly cache: Layer.Layer<ActionCache>;
	readonly logs?: Array<string>;
	/** What `readDirectory` answers, per absolute path. Absent means not found. */
	readonly directories?: Readonly<Record<string, ReadonlyArray<string>>>;
}) =>
	post.pipe(
		Effect.provide(
			Layer.mergeAll(
				options.state,
				options.cache,
				// The store paths every case that is not about the probe uses, so a
				// save under test is not silently skipped for want of content.
				fileSystemTest(
					options.directories ?? {
						"/home/runner/.local/share/pnpm/store": ["v11"],
					},
				),
				actionLoggerTest,
				Logger.layer([Logger.make(({ message }) => void (options.logs ?? []).push(String(message)))]),
			),
		),
		Effect.exit,
	);

/** What `main` saves after starting an embedded cache server. */
const server = TurboServerState.make({
	pid: ProcessId.make(4242),
	port: 41230,
	backend: "github",
	logFile: "/tmp/turbo-server.log",
});

/** An `ActionState` serving the server state, and no cache state. */
const serverOnly: Layer.Layer<ActionState> = ActionState.layerTest({
	getOptional: ((key: string) =>
		Effect.succeed(
			key === STATE_KEYS.turboServer ? Option.some(server) : Option.none(),
		)) as ActionState["Service"]["getOptional"],
});

/** What `main` saves after a miss. */
const missed = CacheState.make({
	paths: ["/home/runner/.local/share/pnpm/store", "**/node_modules"],
	primaryKey: "linux-x64-aaaaaaaa-bbbbbbbb-cccccccc",
	restoredKey: Option.none(),
	lockfiles: ["/home/runner/work/repo/repo/pnpm-lock.yaml"],
});

/** What `main` saves for the store after a miss. */
const missedStore = StoreCacheState.make({
	paths: ["/home/runner/.local/share/pnpm/store"],
	primaryKey: "store-linux-x64-aaaaaaaa-cccccccc",
	restoredKey: Option.none(),
});

/** An `ActionState` serving `store` under the store-cache key, and nothing else. */
const stateWithStore = (store: Option.Option<StoreCacheState>): Layer.Layer<ActionState> =>
	ActionState.layerTest({
		getOptional: ((key: string) =>
			Effect.succeed(key === STATE_KEYS.storeCache ? store : Option.none())) as ActionState["Service"]["getOptional"],
	});

/** What `main` saves after a kcov build, on a miss (no restore-key hit at all). */
const missedKcov = KcovCacheState.make({
	paths: ["/opt/hostedtoolcache/kcov/43/x64"],
	primaryKey: "kcov-43-ubuntu24-x64-aaaaaaaa-20260715.1",
	restoredKey: Option.none(),
});

describe("post", () => {
	it.effect("reads all four cross-phase state keys, the server first", () =>
		Effect.gen(function* () {
			const read: Array<string> = [];
			yield* post.pipe(Effect.provide(makeLayer(read)));
			// Teardown precedes every branch that can return early (oracle 35): a
			// detached child outliving the job is worse than an unsaved cache.
			assert.deepStrictEqual(read, [
				STATE_KEYS.turboServer,
				STATE_KEYS.cache,
				STATE_KEYS.storeCache,
				STATE_KEYS.kcovCache,
			]);
		}),
	);

	it.effect("saves the store under its own key", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const exit = yield* runPost({ state: stateWithStore(Option.some(missedStore)), cache: cacheTest(saves) });

			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(saves, [{ paths: missedStore.paths, key: missedStore.primaryKey }]);
		}),
	);

	it.effect("saves the store under its primary key after a rung hit, so the entry tops up", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			// The store's one rung drops the lockfile digest, so a run whose
			// lockfile changed restores the *previous* store and must archive the
			// union under its own new key. Reading every `some` as "already cached"
			// would freeze the store at whatever the first run downloaded.
			const rung = StoreCacheState.make({
				...missedStore,
				restoredKey: Option.some("store-linux-x64-aaaaaaaa-older"),
			});
			yield* runPost({ state: stateWithStore(Option.some(rung)), cache: cacheTest(saves) });

			assert.deepStrictEqual(saves, [{ paths: rung.paths, key: rung.primaryKey }]);
		}),
	);

	it.effect("skips the store save after an exact hit", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			const exact = StoreCacheState.make({ ...missedStore, restoredKey: Option.some(missedStore.primaryKey) });
			// Every `ActionCache` member is unstubbed, so a save would die.
			const exit = yield* runPost({
				state: stateWithStore(Option.some(exact)),
				cache: ActionCache.layerTest({}),
				logs,
			});

			assert.strictEqual(exit._tag, "Success");
			assert.include(logs.join("\n"), "Store cache was an exact hit");
		}),
	);

	it.effect("skips the store save when every store directory is empty", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			// The poisoning this closes: the store key carries no install policy —
			// deliberately, since a store is as good whichever run filled it — so a
			// cold keyspace whose first job installs nothing would archive an empty
			// store under the key a full install shares, and the next full install
			// would exact-hit it, download everything, and skip its own save.
			// Every `ActionCache` member is unstubbed, so a save would die.
			const exit = yield* runPost({
				state: stateWithStore(Option.some(missedStore)),
				cache: ActionCache.layerTest({}),
				directories: { [missedStore.paths[0] ?? ""]: [] },
				logs,
			});

			assert.strictEqual(exit._tag, "Success");
			assert.include(logs.join("\n"), "No populated store directories");
		}),
	);

	it.effect("skips the store save when the store directory does not exist", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			const exit = yield* runPost({
				state: stateWithStore(Option.some(missedStore)),
				cache: ActionCache.layerTest({}),
				directories: {},
				logs,
			});

			assert.strictEqual(exit._tag, "Success");
			assert.include(logs.join("\n"), "No populated store directories");
		}),
	);

	it.effect("archives only the store directories that hold something", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const two = StoreCacheState.make({
				...missedStore,
				paths: ["/home/runner/.local/share/pnpm/store", "/home/runner/.npm"],
			});
			// Two managers' stores, only one of which this run ever wrote to.
			yield* runPost({
				state: stateWithStore(Option.some(two)),
				cache: cacheTest(saves),
				directories: { "/home/runner/.local/share/pnpm/store": ["v10"], "/home/runner/.npm": [] },
			});

			assert.deepStrictEqual(saves, [{ paths: ["/home/runner/.local/share/pnpm/store"], key: two.primaryKey }]);
		}),
	);

	it.effect("keeps saving the workspace archive when the store save fails", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			// Three independent jobs, three independent failures: a store that the
			// runner would not take must not cost the workspace archive its turn.
			const both: Layer.Layer<ActionState> = ActionState.layerTest({
				getOptional: ((key: string) =>
					Effect.succeed(
						key === STATE_KEYS.cache
							? Option.some(missed)
							: key === STATE_KEYS.storeCache
								? Option.some(missedStore)
								: Option.none(),
					)) as ActionState["Service"]["getOptional"],
			});
			const exit = yield* runPost({
				state: both,
				cache: ActionCache.layerTest({
					save: (paths, key) => {
						const named = typeof key === "string" ? key : key.key;
						saves.push({ paths, key: named });
						return named.startsWith("store-")
							? Effect.fail(new ActionCacheError({ reason: "unreachable", key: named }))
							: Effect.succeed("written" as const);
					},
				}),
			});

			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(
				saves.map((save) => save.key),
				[missed.primaryKey, missedStore.primaryKey],
			);
		}),
	);

	it.effect("succeeds without saving a cache or reaping a server when neither key is present", () =>
		Effect.gen(function* () {
			const read: Array<string> = [];
			// Every `ActionCache` member is unstubbed, so a save attempt dies —
			// which is precisely the "no save on `Option.none()`" assertion.
			const exit = yield* post.pipe(Effect.provide(makeLayer(read)), Effect.exit);
			assert.strictEqual(exit._tag, "Success");
		}),
	);

	it.effect("saves what main restored nothing for, under the key it asked for", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const exit = yield* runPost({ state: stateWith(Option.some(missed)), cache: cacheTest(saves) });

			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(saves, [{ paths: missed.paths, key: missed.primaryKey }]);
		}),
	);

	it.effect("saves under the primary key after a partial restore, not the key that matched", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const partial = CacheState.make({ ...missed, restoredKey: Option.some("linux-x64-aaaaaaaa-bbbbbbbb-older") });
			yield* runPost({ state: stateWith(Option.some(partial)), cache: cacheTest(saves) });

			// A partial restore left the archive short of what this run installed, so
			// the primary key is the one that has to end up populated.
			assert.deepStrictEqual(saves, [{ paths: partial.paths, key: partial.primaryKey }]);
		}),
	);

	it.effect("skips the save when the restore came from another branch's entry for the same lockfile", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			const crossBranch = CacheState.make({
				...missed,
				restoredKey: Option.some("linux-x64-aaaaaaaa-dddddddd-cccccccc"),
			});
			// Every `ActionCache` member is unstubbed, so a save would die.
			const exit = yield* runPost({
				state: stateWith(Option.some(crossBranch)),
				cache: ActionCache.layerTest({}),
				logs,
			});

			assert.strictEqual(exit._tag, "Success");
			assert.include(
				logs.join("\n"),
				"another branch's entry for the same lockfile (linux-x64-aaaaaaaa-dddddddd-cccccccc)",
			);
		}),
	);

	it.effect("still saves when the other branch's entry was built from a different lockfile", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const stale = CacheState.make({ ...missed, restoredKey: Option.some("linux-x64-aaaaaaaa-dddddddd-eeeeeeee") });
			yield* runPost({ state: stateWith(Option.some(stale)), cache: cacheTest(saves) });

			// The install topped that archive up, so this run's key has to be populated.
			assert.deepStrictEqual(saves, [{ paths: stale.paths, key: stale.primaryKey }]);
		}),
	);

	it.effect("skips the save after an exact hit", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			const exact = CacheState.make({ ...missed, restoredKey: Option.some(missed.primaryKey) });
			// Every `ActionCache` member is unstubbed, so a save would die.
			const exit = yield* runPost({ state: stateWith(Option.some(exact)), cache: ActionCache.layerTest({}), logs });

			assert.strictEqual(exit._tag, "Success");
			// Verbatim v1, because it is what a workflow log has always said.
			assert.include(logs, "Cache was an exact hit — skipping save");
		}),
	);

	it.effect("skips the save when there is nothing to archive", () =>
		Effect.gen(function* () {
			const empty = CacheState.make({ ...missed, paths: [] });
			const exit = yield* runPost({ state: stateWith(Option.some(empty)), cache: ActionCache.layerTest({}) });

			assert.strictEqual(exit._tag, "Success");
		}),
	);

	it.effect("says an upload happened only when the save wrote one, and how long it took", () =>
		Effect.gen(function* () {
			const written: Array<string> = [];
			yield* runPost({ state: stateWith(Option.some(missed)), cache: cacheTest([]), logs: written });
			assert.include(written.join("\n"), `Cache saved: ${missed.primaryKey} (0.0s)`);

			// `exists`: another job took the key first, and nothing was uploaded.
			const taken: Array<string> = [];
			yield* runPost({
				state: stateWith(Option.some(missed)),
				cache: cacheTest([], Effect.succeed("exists")),
				logs: taken,
			});
			assert.include(taken.join("\n"), `Cache already exists under ${missed.primaryKey} — nothing uploaded (0.0s)`);
			assert.notInclude(taken.join("\n"), "Cache saved:");
		}),
	);

	it("renders a save's duration in seconds, to a tenth", () => {
		assert.strictEqual(
			savedLine("Store cache", "store-k", "written", Duration.millis(68_149)),
			"Store cache saved: store-k (68.1s)",
		);
	});

	it.effect("warns rather than failing the workflow when the save fails", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			const saves: Array<Saved> = [];
			const exit = yield* runPost({
				state: stateWith(Option.some(missed)),
				cache: cacheTest(saves, Effect.fail(new ActionCacheError({ reason: "refused", key: missed.primaryKey }))),
				logs,
			});

			// The job has already done its work; a cache that would not take it is
			// not a reason to fail the run.
			assert.strictEqual(exit._tag, "Success");
			assert.lengthOf(saves, 1);
			assert.include(logs.join("\n"), "refused");
		}),
	);

	it.effect("keeps saving the cache after reading the turbo server state", () =>
		Effect.gen(function* () {
			const read: Array<string> = [];
			const exit = yield* post.pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						ActionState.layerTest({
							getOptional: ((key: string) =>
								Effect.sync(() => {
									read.push(key);
									return key === STATE_KEYS.cache ? Option.some(missed) : Option.none();
								})) as ActionState["Service"]["getOptional"],
						}),
						cacheTest([], Effect.fail(new ActionCacheError({ reason: "unreachable" }))),
						ActionLogger.layerSilent,
					),
				),
				Effect.exit,
			);

			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(read, [
				STATE_KEYS.turboServer,
				STATE_KEYS.cache,
				STATE_KEYS.storeCache,
				STATE_KEYS.kcovCache,
			]);
		}),
	);

	/** One step `post` opened, with the result line its `summary` computed. */
	interface OpenedStep {
		readonly name: string;
		readonly summary: string | undefined;
	}

	/** Runs `post` after a server run whose log file holds `log` (or does not exist). */
	const runWithServerLog = (log: string | undefined, logs: Array<string>, steps: Array<OpenedStep> = []) =>
		postReaping(() => Effect.succeed(true)).pipe(
			Effect.provide(
				Layer.mergeAll(
					MemoryFileSystem.layerWith(log === undefined ? {} : { [server.logFile]: log }),
					serverOnly,
					ActionCache.layerTest({}),
					ActionLogger.layerTest({
						step: (name, effect, options) =>
							Effect.tap(effect, (result) =>
								Effect.sync(() => void steps.push({ name, summary: options?.summary?.(result) })),
							),
					}),
					Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]),
				),
			),
			Effect.exit,
		);

	it.effect("prints what the cache server did, headed by the totals", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			const steps: Array<OpenedStep> = [];
			const log = [
				"turbo-server: listening on 127.0.0.1:41230 (backend github, prefix none)",
				"turbo-server: GET aaa 200 hit 1.0 kB 4ms",
				"turbo-server: GET bbb 404 miss 2ms",
				"turbo-server: PUT bbb 202 stored 2.0 kB 9ms",
				"",
			].join("\n");
			const exit = yield* runWithServerLog(log, logs, steps);

			assert.strictEqual(exit._tag, "Success");
			// The server's log file is in the temp directory of a machine nobody can
			// reach once the job ends; this step is the only place it is ever seen,
			// and its result line is the totals.
			assert.deepInclude(steps, {
				name: "Turbo remote cache activity",
				summary: "Turbo remote cache (github, port 41230): 1 hit, 1 miss, 1 upload, 0 errors",
			});
			assert.include(logs, "turbo-server: GET aaa 200 hit 1.0 kB 4ms");
			assert.include(logs, "turbo-server: PUT bbb 202 stored 2.0 kB 9ms");
		}),
	);

	it.effect("prints only the tail of a very long server log, and says so", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			const steps: Array<OpenedStep> = [];
			const log = Array.from({ length: 1005 }, (_, index) => `turbo-server: GET h${index} 200 hit 1 B 1ms`).join("\n");
			yield* runWithServerLog(log, logs, steps);

			// The totals still cover the whole file.
			assert.deepInclude(steps, {
				name: "Turbo remote cache activity",
				summary: "Turbo remote cache (github, port 41230): 1005 hits, 0 misses, 0 uploads, 0 errors",
			});
			assert.include(logs, "Showing the last 1000 of 1005 server log lines");
			assert.notInclude(logs, "turbo-server: GET h4 200 hit 1 B 1ms");
			assert.include(logs, "turbo-server: GET h1004 200 hit 1 B 1ms");
		}),
	);

	it.effect("carries on without a report when the server log cannot be read", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			const steps: Array<OpenedStep> = [];
			const exit = yield* runWithServerLog(undefined, logs, steps);

			assert.strictEqual(exit._tag, "Success");
			// The reap still ran as its own step; only the report is missing.
			assert.deepStrictEqual(
				steps.map((step) => step.name),
				["Stop turbo remote cache"],
			);
		}),
	);

	it.effect("reaps the server and saves the cache when both keys are present", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const reaped: Array<number> = [];
			const exit = yield* postReaping((pid) =>
				Effect.sync(() => {
					reaped.push(pid);
					return true;
				}),
			).pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						ActionState.layerTest({
							getOptional: ((key: string) =>
								Effect.succeed(
									key === STATE_KEYS.cache ? Option.some(missed) : Option.some(server),
								)) as ActionState["Service"]["getOptional"],
						}),
						cacheTest(saves),
						ActionLogger.layerSilent,
					),
				),
				Effect.exit,
			);
			assert.strictEqual(exit._tag, "Success");
			assert.lengthOf(saves, 1);
			assert.deepStrictEqual(reaped, [4242]);
		}),
	);

	it.effect("names the pid and the log file it is reaping", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			yield* postReaping(() => Effect.succeed(true)).pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						serverOnly,
						ActionCache.layerTest({}),
						actionLoggerTest,
						Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]),
					),
				),
				// The teardown lines are debug: routine on a healthy run, and the
				// thing an operator turns `ACTIONS_STEP_DEBUG` on to read.
				Effect.provide(Action.layerStepDebug),
			);
			// The log file is the only record a detached child leaves, and post is
			// the last place that can point at it.
			assert.include(logs.join("\n"), "pid=4242");
			assert.include(logs.join("\n"), "/tmp/turbo-server.log");
		}),
	);

	it.effect("treats a child that already exited as the normal ending", () =>
		Effect.gen(function* () {
			const logs: Array<string> = [];
			const exit = yield* postReaping(() => Effect.succeed(false)).pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						serverOnly,
						ActionCache.layerTest({}),
						actionLoggerTest,
						Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]),
					),
				),
				Effect.provide(Action.layerStepDebug),
				Effect.exit,
			);
			// The server exits on its own SIGTERM handler, and a runner may have
			// torn the process group down before post ran.
			assert.strictEqual(exit._tag, "Success");
			assert.include(logs.join("\n"), "had already exited");
		}),
	);

	it.effect("never fails the workflow when the reap itself fails", () =>
		Effect.gen(function* () {
			const exit = yield* postReaping(() => Effect.fail(new DetachedSignalFailedError({ pid: 4242 }))).pipe(
				Effect.provide(
					Layer.mergeAll(fileSystemTest(), serverOnly, ActionCache.layerTest({}), ActionLogger.layerSilent),
				),
				Effect.exit,
			);
			assert.strictEqual(exit._tag, "Success");
		}),
	);

	it.effect("saves the cache even when the reap defected", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const logs: Array<string> = [];
			const exit = yield* postReaping(() => Effect.die(new Error("kill exploded"))).pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						ActionState.layerTest({
							getOptional: ((key: string) =>
								Effect.succeed(
									key === STATE_KEYS.cache ? Option.some(missed) : Option.some(server),
								)) as ActionState["Service"]["getOptional"],
						}),
						cacheTest(saves),
						actionLoggerTest,
						Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]),
					),
				),
				Effect.exit,
			);
			// Teardown and the archive are two independent jobs. Running teardown
			// first buys the guarantee that a child is always signalled; containing
			// its failures is what stops that ordering from costing the run its
			// cache when the signal is the thing that broke.
			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(saves, [{ paths: missed.paths, key: missed.primaryKey }]);
			assert.include(logs.join("\n"), "Turbo cache server teardown failed for pid 4242");
			assert.include(logs.join("\n"), "kill exploded");
		}),
	);

	it.effect("saves the cache even when the reap fails typed", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const exit = yield* postReaping(() => Effect.fail(new DetachedSignalFailedError({ pid: 4242 }))).pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						ActionState.layerTest({
							getOptional: ((key: string) =>
								Effect.succeed(
									key === STATE_KEYS.cache ? Option.some(missed) : Option.some(server),
								)) as ActionState["Service"]["getOptional"],
						}),
						cacheTest(saves),
						ActionLogger.layerSilent,
					),
				),
				Effect.exit,
			);
			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(saves, [{ paths: missed.paths, key: missed.primaryKey }]);
		}),
	);

	it.effect("saves the cache even when the server state is unreadable", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const logs: Array<string> = [];
			const exit = yield* postReaping(() => Effect.succeed(true)).pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						ActionState.layerTest({
							getOptional: ((key: string) =>
								key === STATE_KEYS.cache
									? Effect.succeed(Option.some(missed))
									: Effect.fail(
											new ActionStateError({ reason: "malformed", key }),
										)) as ActionState["Service"]["getOptional"],
						}),
						cacheTest(saves),
						actionLoggerTest,
						Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]),
					),
				),
				Effect.exit,
			);
			// A `main` that died mid-write leaves state that decodes as malformed.
			// That says nothing about whether this run's dependencies are worth
			// archiving, and there is no pid to signal either way.
			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(saves, [{ paths: missed.paths, key: missed.primaryKey }]);
			assert.include(logs.join("\n"), "Turbo cache server state could not be read (malformed)");
		}),
	);

	it.effect("never fails the workflow when state is malformed", () =>
		Effect.gen(function* () {
			const exit = yield* post.pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						ActionState.layerTest({
							getOptional: ((key: string) =>
								Effect.fail(
									new ActionStateError({ reason: "malformed", key }),
								)) as ActionState["Service"]["getOptional"],
						}),
						ActionCache.layerTest({}),
						ActionLogger.layerSilent,
					),
				),
				Effect.exit,
			);
			assert.strictEqual(exit._tag, "Success");
		}),
	);

	it.effect("never fails the workflow when reading state defects", () =>
		Effect.gen(function* () {
			const exit = yield* post.pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						ActionState.layerTest({
							getOptional: (() =>
								Effect.die(new Error("GITHUB_STATE unreadable"))) as ActionState["Service"]["getOptional"],
						}),
						ActionCache.layerTest({}),
						ActionLogger.layerSilent,
					),
				),
				Effect.exit,
			);
			assert.strictEqual(exit._tag, "Success");
		}),
	);

	it.effect("never fails the workflow when the defect is not an Error", () =>
		Effect.gen(function* () {
			// The `String(defect)` half of the defect renderer: a thrown
			// non-`Error` is exactly what a bundled dependency tends to produce.
			const exit = yield* post.pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						ActionState.layerTest({
							getOptional: (() => Effect.die("GITHUB_STATE unreadable")) as ActionState["Service"]["getOptional"],
						}),
						ActionCache.layerTest({}),
						ActionLogger.layerSilent,
					),
				),
				Effect.exit,
			);
			assert.strictEqual(exit._tag, "Success");
		}),
	);
});

describe("kcov cache save", () => {
	it.effect("saves the built kcov tree under its primary key on a miss", () =>
		Effect.gen(function* () {
			const saved: Array<Saved> = [];
			const exit = yield* postReaping(() => Effect.succeed(false)).pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						stateWithKcov(Option.some(missedKcov)),
						cacheTest(saved),
						ActionLogger.layerSilent,
					),
				),
				Effect.exit,
			);
			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(saved, [{ paths: missedKcov.paths, key: missedKcov.primaryKey }]);
		}),
	);

	it.effect("skips the save when kcov came from an exact hit", () =>
		Effect.gen(function* () {
			const saved: Array<Saved> = [];
			const exact = KcovCacheState.make({ ...missedKcov, restoredKey: Option.some(missedKcov.primaryKey) });
			const exit = yield* postReaping(() => Effect.succeed(false)).pipe(
				Effect.provide(
					// `cacheTest(saved)` rather than a bare `layerTest({})`: the bare double
					// records nothing, so `saved` stays empty whether or not `save` ran and
					// the assertion below passes against a broken skip-guard.
					Layer.mergeAll(
						fileSystemTest(),
						stateWithKcov(Option.some(exact)),
						cacheTest(saved),
						ActionLogger.layerSilent,
					),
				),
				Effect.exit,
			);
			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(saved, []);
		}),
	);

	it.effect("still saves under the new primary on a prefix-rung hit, not just a miss", () =>
		Effect.gen(function* () {
			// The stale brief predates the restore-key ladder and would have this
			// case skip: `restoredKey` is `some`, but of an *older* key, not the
			// primary this run resolved. A prefix-rung hit is exactly the case the
			// ladder exists to re-home under a fresh key — skipping it here would
			// silently disable that self-healing.
			const saved: Array<Saved> = [];
			const olderKey = "kcov-43-ubuntu24-x64-aaaaaaaa-20260708.3";
			const rungHit = KcovCacheState.make({ ...missedKcov, restoredKey: Option.some(olderKey) });
			const exit = yield* postReaping(() => Effect.succeed(false)).pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						stateWithKcov(Option.some(rungHit)),
						cacheTest(saved),
						ActionLogger.layerSilent,
					),
				),
				Effect.exit,
			);
			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(saved, [{ paths: rungHit.paths, key: rungHit.primaryKey }]);
		}),
	);

	it.effect("a failing kcov save does not prevent the dependency-cache save", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const kcovCache: Layer.Layer<ActionCache> = ActionCache.layerTest({
				save: (paths, key) => {
					const savedKey = typeof key === "string" ? key : key.key;
					if (savedKey === missedKcov.primaryKey) {
						return Effect.fail(new ActionCacheError({ reason: "refused", key: savedKey }));
					}
					saves.push({ paths, key: savedKey });
					return Effect.succeed("written" as const);
				},
			});
			const exit = yield* postReaping(() => Effect.succeed(false)).pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						stateWithKcov(Option.some(missedKcov), Option.some(missed)),
						kcovCache,
						ActionLogger.layerSilent,
					),
				),
				Effect.exit,
			);
			assert.strictEqual(exit._tag, "Success");
			assert.deepInclude(saves, { paths: missed.paths, key: missed.primaryKey });
		}),
	);

	it.effect("still saves kcov when the dependency-cache state is malformed", () =>
		Effect.gen(function* () {
			const saves: Array<Saved> = [];
			const logs: Array<string> = [];
			const exit = yield* postReaping(() => Effect.succeed(false)).pipe(
				Effect.provide(
					Layer.mergeAll(
						fileSystemTest(),
						ActionState.layerTest({
							getOptional: ((key: string) =>
								key === STATE_KEYS.kcovCache
									? Effect.succeed(Option.some(missedKcov))
									: Effect.fail(
											new ActionStateError({ reason: "malformed", key }),
										)) as ActionState["Service"]["getOptional"],
						}),
						cacheTest(saves),
						actionLoggerTest,
						Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]),
					),
				),
				Effect.exit,
			);
			// A `main` that died mid-write leaves the dependency-cache state
			// malformed too — precisely the turbo read's own "main died mid-write"
			// case. That must not cost the kcov save its turn.
			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(saves, [{ paths: missedKcov.paths, key: missedKcov.primaryKey }]);
			assert.include(logs.join("\n"), "Dependency cache state could not be read (malformed)");
		}),
	);
});
