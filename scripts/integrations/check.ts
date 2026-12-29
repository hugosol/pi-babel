import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { analyzeDemands } from "./demand";
import { analyzeSupply } from "./supply";
import type {
	ContractSupply,
	DemandResult,
	IntegrationContract,
	IntegrationDiagnostic,
	SessionFactsFieldReport,
	SupplyResult,
} from "./model";

export interface CheckOptions {
	readonly root: string;
	readonly extension?: string;
	readonly adapter?: string;
	readonly demandOnly?: boolean;
}
export interface CheckedContract extends IntegrationContract { readonly supply?: ContractSupply; }
export interface CheckedIntegration {
	readonly extension: string;
	readonly adapter?: string;
	readonly complete: boolean;
	readonly contracts: readonly CheckedContract[];
	/** Separate field-level report, present only when the extension demanded session facts. */
	readonly sessionFacts?: SessionFactsFieldReport;
	readonly diagnostics: readonly IntegrationDiagnostic[];
}
/** Native-only integrations do not consume framework adapter contracts. Keep their own
 * public entry and real-host regression visible rather than inventing framework demand. */
const NATIVE_EXTENSIONS = [{
	extension: "pi-suite", harness: "pi", entrypoint: "entrypoints/pi/pi-suite.ts", regression: "bun test tests/pi-suite",
}] as const;

// Scoped deployments do not implement the interactive HarnessPort.
const CONTRIBUTION_ADAPTERS = [
	{ adapter: "pi-durable", entrypoint: "entrypoints/pi-durable/durable-workflow.ts", regression: "bun test tests/workflow-agent/native-workflow.test.ts" },
	{ adapter: "pi-durable", entrypoint: "entrypoints/pi-durable/codebase-tools.ts", regression: "bun test tests/codebase-tools/pi-durable.test.ts" },
] as const;

export interface IntegrationReport {
	readonly stage: "integration-contracts";
	readonly behaviorTestsRun: false;
	readonly complete: boolean;
	readonly results: readonly CheckedIntegration[];
	readonly contributionAdapters?: readonly (typeof CONTRIBUTION_ADAPTERS[number])[];
	readonly nativeExtensions?: readonly (typeof NATIVE_EXTENSIONS[number])[];
}

export function discoverNames(root: string, directory: "extensions" | "adapters"): string[] {
	const target = path.resolve(root, directory);
	if (!existsSync(target)) return [];
	return readdirSync(target, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name).sort();
}

export function compareDemand(demand: DemandResult, supply?: SupplyResult): CheckedIntegration {
	const diagnostics = [...demand.diagnostics, ...(supply?.diagnostics ?? [])];
	const supplied = new Map(supply?.supplies.map(item => [item.contractId, item]));
	const contracts: CheckedContract[] = demand.contracts.map(contract => ({
		...contract,
		...(supply === undefined ? {} : { supply: supplied.get(contract.id) ?? { contractId: contract.id, status: "unresolved", reason: "Adapter analysis did not resolve this contract." } }),
	}));
	const complete = diagnostics.length === 0 && contracts.every(contract =>
		contract.supply === undefined || contract.requirement === "optional" || contract.supply.status === "provided",
	) && contracts.every(contract => contract.supply?.status !== "unresolved");
	return {
		extension: demand.extension,
		...(supply === undefined ? {} : { adapter: supply.adapter }),
		complete,
		contracts,
		...(supply?.sessionFacts === undefined ? {} : { sessionFacts: supply.sessionFacts }),
		diagnostics,
	};
}

export function checkIntegrations(options: CheckOptions): IntegrationReport {
	const discovered = options.extension === undefined ? discoverNames(options.root, "extensions") : [options.extension];
	const nativeExtensions = NATIVE_EXTENSIONS.filter(native => discovered.includes(native.extension)
		&& existsSync(path.resolve(options.root, native.entrypoint)));
	const extensions = discovered.filter(extension => !nativeExtensions.some(native => native.extension === extension));
	if (options.extension !== undefined && nativeExtensions.length > 0) {
		throw new Error("pi-suite is a native Pi integration, not framework-mediated. Run bun test tests/pi-suite for its public-host regression.");
	}
	if (extensions.length === 0) throw new Error("No extension sources found; select --extension <id-or-source-path>.");
	const targets = options.demandOnly ? [] : options.adapter === undefined ? discoverNames(options.root, "adapters") : [options.adapter];
	const contributionAdapters = CONTRIBUTION_ADAPTERS.filter(item => targets.includes(item.adapter)
		&& existsSync(path.resolve(options.root, item.entrypoint))
		&& existsSync(path.resolve(options.root, "adapters", item.adapter, "index.ts")));
	if (options.adapter !== undefined && contributionAdapters.length > 0) {
		const match = contributionAdapters.find(item => item.entrypoint.endsWith(`/${options.extension}.ts`));
		const commands = match ? match.regression : contributionAdapters.map(item => item.regression).join(" and ");
		throw new Error(`${options.adapter} is a scoped adapter, not a HarnessPort. Run ${commands}.`);
	}
	const adapters = targets.filter(adapter => !contributionAdapters.some(item => item.adapter === adapter));
	if (!options.demandOnly && adapters.length === 0) throw new Error("No adapters found; use --demand-only or select --adapter <name>.");
	const results: CheckedIntegration[] = [];
	for (const extension of extensions) {
		for (const demand of analyzeDemands({ root: options.root, extension })) {
			if (options.demandOnly) results.push(compareDemand(demand));
			else for (const adapter of adapters) results.push(compareDemand(demand, analyzeSupply({ root: options.root, adapter, contracts: demand.contracts, assemblyFiles: demand.files })));
		}
	}
	return { stage: "integration-contracts", behaviorTestsRun: false, complete: results.every(result => result.complete), results,
		...(nativeExtensions.length > 0 ? { nativeExtensions } : {}),
		...(contributionAdapters.length > 0 ? { contributionAdapters } : {}),
	};
}

export function printIntegrationReport(report: IntegrationReport): void {
	for (const result of report.results) {
		console.log(`${result.extension}${result.adapter === undefined ? " / demand" : ` / ${result.adapter}`}: ${result.complete ? "COMPLETE" : "INCOMPLETE"}`);
		for (const contract of result.contracts) {
			console.log(`  ${contract.supply?.status.toUpperCase() ?? "REQUIRES"} ${contract.id} (${contract.requirement})${contract.supply?.reason ? ` — ${contract.supply.reason}` : ""}`);
			console.log(`    ${contract.path.join(" → ")}`);
			for (const origin of contract.origins) console.log(`    source ${origin.file}:${origin.line}:${origin.column}`);
			if (contract.supply?.implementation) {
				const site = contract.supply.implementation;
				console.log(`    implementation ${site.file}:${site.line}:${site.column}`);
			}
		}
		if (result.sessionFacts !== undefined) {
			const report = result.sessionFacts;
			const declaration = report.declaration === undefined
				? ""
				: ` ${report.declaration.file}:${report.declaration.line}:${report.declaration.column}`;
			const reason = report.reason === undefined ? "" : ` — ${report.reason}`;
			console.log(`    session-facts mapping ${report.mapping.toUpperCase()}${declaration}${reason}`);
			for (const field of report.fields) {
				const fieldReason = field.reason === undefined ? "" : ` — ${field.reason}`;
				console.log(`      ${field.status.toUpperCase()} ${field.field}${fieldReason} (${field.file}:${field.line}:${field.column})`);
			}
		}
		for (const diagnostic of result.diagnostics) console.log(`  ${diagnostic.file}:${diagnostic.line}:${diagnostic.column} [${diagnostic.code}] ${diagnostic.message}\n    ${diagnostic.suggestion}`);
	}
	for (const item of report.contributionAdapters ?? []) {
		console.log(`${item.adapter}: SCOPED (outside HarnessPort analysis); entry ${item.entrypoint}; regression: ${item.regression}`);
	}
	for (const native of report.nativeExtensions ?? []) {
		console.log(`${native.extension} / ${native.harness}: NATIVE ONLY (outside framework adapter analysis); entry ${native.entrypoint}; regression: ${native.regression}`);
	}
	console.log("Structural integration analysis only; native semantics are not certified and runtime loading is unchanged.");
}
