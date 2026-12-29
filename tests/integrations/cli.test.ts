import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
function run(script: string, ...args: string[]) {
	return spawnSync(process.execPath, [resolve(root, "scripts", script), ...args], { cwd: root, encoding: "utf8", timeout: 90_000 });
}

describe("integration command contract", () => {
	test("default scan reports native-only pi-suite separately from framework adapter completeness", () => {
		const result = run("check-adapter-integrations.ts", "--json");
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		const report = JSON.parse(result.stdout);
		expect(report.behaviorTestsRun).toBe(false);
		expect(report.contributionAdapters).toEqual(expect.arrayContaining([
			expect.objectContaining({ entrypoint: "entrypoints/pi-durable/durable-workflow.ts", regression: "bun test tests/workflow-agent/native-workflow.test.ts" }),
			expect.objectContaining({ entrypoint: "entrypoints/pi-durable/codebase-tools.ts", regression: "bun test tests/codebase-tools/pi-durable.test.ts" }),
		]));
		for (const role of ["chief", "manager", "node"]) {
			const checks = report.results.filter((item: { extension: string }) => item.extension === `durable-workflow-${role}`);
			expect(checks.map((item: { adapter: string }) => item.adapter)).toEqual(["omp", "pi"]);
			for (const check of checks) expect(check.contracts).toContainEqual(expect.objectContaining({ id: "port:registerTool", requirement: "required" }));
		}
		expect(report.nativeExtensions).toEqual([{ extension: "pi-suite", harness: "pi", entrypoint: "entrypoints/pi/pi-suite.ts", regression: "bun test tests/pi-suite" }]);
		expect(report.results.some((item: { extension: string }) => item.extension === "pi-suite")).toBe(false);
	}, 90_000);
	test("lists model-cost demand without a target entry or executing configuration", () => {
		const result = run("check-adapter-integrations.ts", "--extension", "model-cost", "--demand-only", "--json");
		expect(result.error).toBeUndefined();
		const report = JSON.parse(result.stdout);
		expect(report.stage).toBe("integration-contracts");
		expect(report.behaviorTestsRun).toBe(false);
		const demand = report.results[0];
		expect(demand.adapter).toBeUndefined();
		expect(demand.contracts.find((item: { id: string }) => item.id === "port:onTurn")).toMatchObject({ requirement: "required" });
		expect(demand.contracts.find((item: { id: string }) => item.id === "port:nextTask")).toMatchObject({ requirement: "required" });
		expect(demand.contracts.find((item: { id: string }) => item.id === "port:onTurn").origins[0]).toMatchObject({ file: expect.stringContaining("extensions/model-cost/"), line: expect.any(Number) });
	}, 10_000);

	test("model-cost pi uses its selected assembly output rather than the generic optional factory", () => {
		const result = run("check-adapter-integrations.ts", "--extension", "model-cost", "--adapter", "pi", "--json");
		expect(result.error).toBeUndefined();
		const report = JSON.parse(result.stdout);
		expect(report.results[0].contracts.find((item: { id: string }) => item.id === "framework:extension-loading").supply.status).toBe("provided");
		expect(report.results[0].diagnostics).toEqual([]);
		expect(report.complete).toBe(true);
		expect(result.status).toBe(0);
	}, 10_000);

	test("missing adapter is a located dependency gap, not an invocation failure", () => {
		const result = run("check-adapter-integrations.ts", "--extension", "codebase-tools", "--adapter", "integration-cli-absent-harness", "--json");
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(1);
		const report = JSON.parse(result.stdout);
		expect(report.complete).toBe(false);
		expect(report.results[0].contracts.find((item: { id: string }) => item.id === "port:onSession").supply.status).toBe("missing");
	});

	test("generation requires explicit source and target selection", () => {
		const result = run("generate-adapter-integrations.ts", "--json");
		expect(result.status).toBe(2);
		expect(JSON.parse(result.stdout)).toMatchObject({ complete: false, error: expect.stringContaining("--extension") });
	});

	test("generation preview never creates the target adapter", () => {
		const adapter = `integration-preview-${process.pid}`;
		const target = resolve(root, "adapters", adapter);
		expect(existsSync(target)).toBe(false);
		const result = run("generate-adapter-integrations.ts", "--extension", "codebase-tools", "--adapter", adapter, "--dry-run", "--json");
		expect(result.error).toBeUndefined();
		const report = JSON.parse(result.stdout);
		expect(report.dryRun).toBe(true);
		expect(result.status).toBe(0);
		expect(report.files).toEqual([
			expect.objectContaining({ file: `adapters/${adapter}/port.ts` }),
		]);
		expect(report.files[0].content).toContain('from "../../framework/runtime/adapter-authoring"');
		expect(report.files[0].content).toContain('from "./missing-implementations"');
		expect(existsSync(target)).toBe(false);
		expect(report.generatedContracts).toContain("port:onSession");
	});
});
