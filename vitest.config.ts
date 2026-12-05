import { AgentPlugin } from "@vitest-agent/plugin";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		AgentPlugin({
			console: {
				human: "stream",
				agent: "agent",
			},
			coverageTargets: { lines: 90, functions: 90, statements: 90, branches: 85 },
		}),
	],
	test: {
		projects: [
			{
				extends: true,
				test: {
					name: "@savvy-web/silk-runtime-action",
					environment: "node",
					include: ["__test__/**/*.{test,spec}.{ts,tsx,js,jsx}"],
					exclude: [...configDefaults.exclude, "__test__/{fixtures,snapshots,utils}/**"],
				},
			},
		],
		tags: [...AgentPlugin.TAGS],
		pool: "forks",
		globalSetup: ["vitest.setup.ts"],
		coverage: {
			provider: "v8",
			// A hard gate: a coverage run below these fails, filtered runs included.
			thresholds: { lines: 80, functions: 80, statements: 80, branches: 75 },
			// Score never-imported src files as 0% instead of silently omitting them.
			include: ["src/**/*.ts"],
			exclude: [],
		},
	},
});
