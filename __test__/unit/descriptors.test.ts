import { assert, describe, it } from "@effect/vitest";
import { Result } from "effect";

import { biome } from "../../src/descriptors/biome.js";
import type { RuntimeSpec } from "../../src/schema/domain.js";
import { distributionFor } from "../../src/steps/install-runtimes.js";

/**
 * Unwraps a plan expected to resolve, failing the test rather than the type
 * system when it does not.
 */
const plan = <A, E>(result: Result.Result<A, E>): A => {
	if (Result.isFailure(result)) {
		const failure: unknown = result.failure;
		throw new Error(`expected a plan, got: ${failure instanceof Error ? failure.message : String(failure)}`);
	}
	return result.success;
};

/** The archive `spec` resolves to on `platform`/`arch`, as `installRuntimes` fetches it. */
const resolve = (name: "node" | "bun" | "deno", version: string, platform: string, arch: string) =>
	distributionFor({ name, version } as RuntimeSpec, { platform, arch });

/** The plain fields of a resolved distribution, for a structural comparison. */
const fields = (distribution: { url: string; format: string; subdirectory?: string; binary: string }) => ({
	url: distribution.url,
	format: distribution.format,
	...(distribution.subdirectory === undefined ? {} : { subdirectory: distribution.subdirectory }),
	binary: distribution.binary,
});

describe("node distribution", () => {
	it("strips a linux tarball's wrapper and puts bin on PATH", () => {
		assert.deepStrictEqual(fields(plan(resolve("node", "24.11.0", "linux", "x64"))), {
			url: "https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-x64.tar.gz",
			format: "tar",
			subdirectory: "node-v24.11.0-linux-x64/bin",
			binary: "node",
		});
	});

	it("resolves a darwin arm64 tarball", () => {
		assert.strictEqual(
			plan(resolve("node", "24.11.0", "darwin", "arm64")).url,
			"https://nodejs.org/dist/v24.11.0/node-v24.11.0-darwin-arm64.tar.gz",
		);
	});

	it("names ppc64 by the ppc64le build node actually publishes", () => {
		assert.strictEqual(
			plan(resolve("node", "24.11.0", "linux", "ppc64")).url,
			"https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-ppc64le.tar.gz",
		);
	});

	it("refuses armv7l from node 24, which stopped publishing it, before anything is fetched", () => {
		assert.strictEqual(
			plan(resolve("node", "22.11.0", "linux", "arm")).url,
			"https://nodejs.org/dist/v22.11.0/node-v22.11.0-linux-armv7l.tar.gz",
		);
		const refused = resolve("node", "24.11.0", "linux", "arm");
		assert.isTrue(Result.isFailure(refused));
	});

	it("strips the archive's wrapper directory on windows, rather than caching it", () => {
		assert.deepStrictEqual(fields(plan(resolve("node", "24.11.0", "win32", "x64"))), {
			url: "https://nodejs.org/dist/v24.11.0/node-v24.11.0-win-x64.zip",
			format: "zip",
			subdirectory: "node-v24.11.0-win-x64",
			binary: "node.exe",
		});
	});

	it("resolves a windows arm64 zip with a matching wrapper directory", () => {
		const planned = plan(resolve("node", "24.11.0", "win32", "arm64"));
		assert.strictEqual(planned.url, "https://nodejs.org/dist/v24.11.0/node-v24.11.0-win-arm64.zip");
		assert.strictEqual(planned.subdirectory, "node-v24.11.0-win-arm64");
	});
});

describe("bun distribution", () => {
	it("strips the archive's top folder, rather than caching it", () => {
		assert.deepStrictEqual(fields(plan(resolve("bun", "1.3.3", "linux", "x64"))), {
			url: "https://github.com/oven-sh/bun/releases/download/bun-v1.3.3/bun-linux-x64.zip",
			format: "zip",
			subdirectory: "bun-linux-x64",
			binary: "bun",
		});
	});

	it("maps arm64 to aarch64", () => {
		const planned = plan(resolve("bun", "1.3.3", "darwin", "arm64"));
		assert.strictEqual(
			planned.url,
			"https://github.com/oven-sh/bun/releases/download/bun-v1.3.3/bun-darwin-aarch64.zip",
		);
		assert.strictEqual(planned.subdirectory, "bun-darwin-aarch64");
	});

	it("runs the x64 build under emulation on windows arm64 before bun published a native one", () => {
		assert.deepStrictEqual(fields(plan(resolve("bun", "1.3.3", "win32", "arm64"))), {
			url: "https://github.com/oven-sh/bun/releases/download/bun-v1.3.3/bun-windows-x64.zip",
			format: "zip",
			subdirectory: "bun-windows-x64",
			binary: "bun.exe",
		});
	});

	it("takes the native windows arm64 build once bun publishes one", () => {
		assert.strictEqual(
			plan(resolve("bun", "1.3.10", "win32", "arm64")).url,
			"https://github.com/oven-sh/bun/releases/download/bun-v1.3.10/bun-windows-aarch64.zip",
		);
	});
});

describe("deno distribution", () => {
	it("resolves a flat linux x64 zip with no wrapper to strip", () => {
		assert.deepStrictEqual(fields(plan(resolve("deno", "2.5.6", "linux", "x64"))), {
			url: "https://github.com/denoland/deno/releases/download/v2.5.6/deno-x86_64-unknown-linux-gnu.zip",
			format: "zip",
			binary: "deno",
		});
	});

	it.each([
		["linux", "arm64", "aarch64-unknown-linux-gnu"],
		["darwin", "x64", "x86_64-apple-darwin"],
		["darwin", "arm64", "aarch64-apple-darwin"],
		["win32", "x64", "x86_64-pc-windows-msvc"],
	])("maps %s %s to the %s target triple", (platform, arch, target) => {
		assert.strictEqual(
			plan(resolve("deno", "2.5.6", platform, arch)).url,
			`https://github.com/denoland/deno/releases/download/v2.5.6/deno-${target}.zip`,
		);
	});

	it("names the windows binary deno.exe", () => {
		assert.strictEqual(plan(resolve("deno", "2.5.6", "win32", "x64")).binary, "deno.exe");
	});

	it("refuses a windows arm64 deno from before deno published one", () => {
		const result = resolve("deno", "2.5.6", "win32", "arm64");
		assert.isTrue(Result.isFailure(result));
		if (Result.isFailure(result))
			assert.strictEqual(result.failure.message, "Deno 2.5.6 is not published for win32-arm64");
	});

	it("refuses a platform the table does not know, naming it", () => {
		const result = resolve("deno", "2.5.6", "freebsd", "x64");
		assert.isTrue(Result.isFailure(result));
		if (Result.isFailure(result))
			assert.strictEqual(result.failure.message, "Unsupported platform for deno: freebsd-x64");
	});
});

describe("biome descriptor", () => {
	it.each([
		["linux", "x64", "biome-linux-x64"],
		["linux", "arm64", "biome-linux-arm64"],
		["darwin", "x64", "biome-darwin-x64"],
		["darwin", "arm64", "biome-darwin-arm64"],
		["win32", "x64", "biome-win32-x64.exe"],
		["win32", "arm64", "biome-win32-arm64.exe"],
	])("plans the %s %s release asset", (platform, arch, asset) => {
		// The tag is an npm package name, so both the `@` and the `/` are
		// percent-encoded; the version rides unencoded (oracle 16).
		assert.strictEqual(
			plan(biome.plan("2.4.9", platform, arch)).url,
			`https://github.com/biomejs/biome/releases/download/%40biomejs%2Fbiome%402.4.9/${asset}`,
		);
	});

	it("caches the executable under a stable name, not the asset's", () => {
		// `biome-linux-x64` on the PATH would be a tool nobody can invoke by the
		// name a workflow writes (oracle 17).
		assert.strictEqual(plan(biome.plan("2.4.9", "linux", "x64")).binary, "biome");
		assert.strictEqual(plan(biome.plan("2.4.9", "darwin", "arm64")).binary, "biome");
		assert.strictEqual(plan(biome.plan("2.4.9", "win32", "x64")).binary, "biome.exe");
	});

	it.each([
		["linux", "arm"],
		["freebsd", "x64"],
		["darwin", "ppc64"],
	])("refuses an unsupported %s %s pair", (platform, arch) => {
		const result = biome.plan("2.4.9", platform, arch);
		assert.strictEqual(Result.isFailure(result), true);
		if (Result.isFailure(result)) {
			assert.strictEqual(result.failure, `Unsupported platform for Biome: ${platform}-${arch}`);
		}
	});
});
