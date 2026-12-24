import type { ChiefDelegateArguments, ChiefParameters } from "../../workflow-agent/common/chief-tool-contract";

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };
export type OutputBinding = { id: string; path: string };
export type FileBinding = OutputBinding & { dockId?: string };
export type MapVariable = {
	readonly id: string;
	readonly description?: string;
	readonly default?: { text: string } | { path: string; dock_id?: string };
};
export type MapInput = {
	readonly id: string;
	readonly required: boolean;
	readonly mode: "text" | "file";
	readonly description?: string;
};

type Bindings = {
	readonly inputBindings: Readonly<Record<string, string>>;
	readonly outputBindings: Readonly<Record<string, string>>;
};

type NodeFields = Bindings & {
	readonly approval: "auto" | "manual";
	readonly request?: string;
	readonly map?: string;
	readonly target?: JsonObject;
	readonly autoClose?: boolean;
	readonly end?: boolean;
};

export type NodeDefinition = NodeFields & { readonly outputs: readonly string[]; readonly dependsOn?: readonly string[] };

export type MapDefinition = Bindings & {
	readonly limit: number;
	readonly variables: readonly MapVariable[];
	readonly inputs: readonly MapInput[];
	readonly outputs: readonly string[];
	readonly nodes: Readonly<Record<string, NodeDefinition>>;
	readonly request?: string;
};

export type FrozenMapDefinition = Omit<MapDefinition, "outputs" | "nodes" | "inputs" | "variables"> & {
	outputs: string[];
	nodes: Record<string, NodeFields & { outputs: string[]; dependsOn?: string[] }>;
	inputs: MapInput[];
	variables: MapVariable[];
};

export type WorkflowModel = { provider: string; modelId: string };
type ChiefDelegationPreview = { title: string; message: string };
export type ChiefDelegationPlan = ChiefDelegationPreview & ({ kind: "task" } | {
	kind: "map";
	map: string;
	definition: MapDefinition;
	request: string;
	dockId?: string;
	managerTaskId?: string;
	parameters?: ChiefParameters;
	files?: FileBinding[];
	instructions?: string;
	thinkingLevel?: WorkflowThinking;
	cwd?: string;
	model?: WorkflowModel;
});
type ApprovedChiefPlan = (ChiefDelegationPreview & { kind: "task" })
	| (ChiefDelegationPreview & { kind: "map"; dockId?: string; managerTaskId?: string; inputs?: MapInput[]; parameters?: ChiefParameters });

export type ParentNode = { callId: string; nodeId: string; attemptId: string };
export type WorkflowRole = { origin: "root" }
	| { manages: string; parent?: ParentNode }
	| { parent: ParentNode };

export type AutoCloseFact = { status: "closing" } | { status: "closed" }
	| { status: "failed"; code?: string; message: string }
	| { status: "skipped"; reason: string };

export type NodeDispatch = {
	attemptId: string;
	taskId: number;
	execution: { kind: "native"; conversationId: number; childCallId?: string }
		| { kind: "external"; agentId?: string }
		| { kind: "script"; pid?: number }
		| { kind: "end"; agentId?: string };
	approved: null | "auto" | "manual";
	collected: boolean;
	latestReportIndex?: number;
	autoClose?: AutoCloseFact;
	files: FileBinding[];
	outputs: OutputBinding[];
} & ({ decision: "pending" } | { decision: "completed"; reason: string });

export type WorkflowReport = {
	id: string;
	attemptId: string;
	nodeId: string;
	body: string;
	canComplete: boolean;
	outputs: OutputBinding[];
	missing: string[];
};

export type Collection = {
	reason: "notification" | "completed" | "no-running";
	reports: WorkflowReport[];
	pendingReports: Record<string, string>;
	occupied: number;
};

export type WorkflowThinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type MapOrigin = { kind: "chief"; conversationId: number; dockId: string; outputIds: string[] }
	| { kind: "scheduler"; launchId: string; instructions?: string; thinkingLevel?: WorkflowThinking }
	| { kind: "parent"; parent: ParentNode; dockId?: string };

export type MapInvocation = {
	id: string;
	origin: MapOrigin;
	map: string;
	definition: FrozenMapDefinition;
	taskId: number;
	conversationId: number;
	request: string;
	parameters?: ChiefParameters;
	files?: FileBinding[];
	bindings: FileBinding[];
	nodes: Record<string, NodeDispatch>;
	reports: WorkflowReport[];
	checked: number;
	waiter: null | { taskId: number; key: string };
} & ({ status: "active"; outputs: [] } | { status: "finished"; outputs: OutputBinding[] });

export type DelegationSelection = { dock: string; userInput: string } & ({
	kind: "map";
	mapFile: string;
	expectedMapSource: string;
	managerTaskId: string;
	parameters?: ChiefParameters;
	fileInputs?: OutputBinding[];
} | {
	kind: "task";
	taskId: string;
	expectedTask: JsonObject;
	quickTitle: string;
	harness: string;
	suite: string | null;
	model: string;
	thinking: string;
	skill: string | null;
	skillArgs: string;
	fileInputs: OutputBinding[];
	outputRule: { id: string }[];
});
type Refusal = { requestId: string; approved: false; feedback?: string };
type Approval = { requestId: string; approved: true; selection: DelegationSelection };
export type DelegationDecision = Approval | Refusal;
export type RecordedDecision = (Approval & { digest: string; adopted: JsonObject }) | Refusal;

export type ApprovalOperation = { tool: "chief_delegate"; args: ChiefDelegateArguments; target: { kind: "chief" }; plan: ApprovedChiefPlan; decision?: RecordedDecision }
	| { tool: "approve"; args: Record<string, never>; target: { kind: "node"; parent: ParentNode } };
export type WorkflowApproval = ApprovalOperation & {
	id: string;
	taskId: number;
	conversationId: number;
	status: "pending" | "approved" | "refused" | "closed";
};
export type PendingApproval = WorkflowApproval & { status: "pending" };

export type WorkflowSnapshot = {
	calls: Record<string, MapInvocation>;
	roles: Record<string, WorkflowRole>;
	approvals: Record<string, WorkflowApproval>;
};

export class WorkflowRefusal extends Error {}

export function refuse(message: string): never {
	throw new WorkflowRefusal(message);
}

export function record(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object") return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

export function only(value: Record<string, unknown>, keys: readonly string[]): boolean {
	return Object.keys(value).every(key => keys.includes(key));
}

export function text(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

export function own<T>(values: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
}

function name(value: unknown): value is string {
	return text(value) && value === value.trim() && value !== "__proto__" && value !== "constructor" && value !== "prototype";
}

function checkNames(value: unknown, field: string): asserts value is string[] {
	if (!Array.isArray(value) || !value.every(name) || new Set(value).size !== value.length) {
		throw new Error(`${field} must list distinct nonempty names`);
	}
}

function rejectCycles(keys: readonly string[], next: (key: string) => readonly string[], label: string) {
	const visiting = new Set<string>();
	const done = new Set<string>();
	function visit(key: string) {
		if (done.has(key)) return;
		if (visiting.has(key)) throw new Error(`${label} contains a cycle at ${key}`);
		visiting.add(key);
		for (const dependency of next(key)) visit(dependency);
		visiting.delete(key);
		done.add(key);
	}
	for (const key of keys) visit(key);
}

function variable(value: unknown): value is MapVariable {
	if (!record(value) || !only(value, ["id", "description", "default"]) || !name(value.id)
		|| (value.description !== undefined && typeof value.description !== "string")) return false;
	const initial = value.default;
	return initial === undefined || (record(initial) && (
		(only(initial, ["text"]) && typeof initial.text === "string") || (only(initial, ["path", "dock_id"])
			&& text(initial.path) && (initial.dock_id === undefined || text(initial.dock_id)))));
}

function mapInput(value: unknown): value is MapInput {
	return record(value) && only(value, ["id", "required", "mode", "description"]) && name(value.id)
		&& typeof value.required === "boolean" && (value.mode === "text" || value.mode === "file")
		&& (value.description === undefined || typeof value.description === "string");
}

export function parameterErrors(inputs: readonly MapInput[] | undefined, parameters: unknown): string[] {
	if (!record(parameters)) return ["Expected an object of named text inputs"];
	const errors: string[] = [];
	for (const [id, value] of Object.entries(parameters)) {
		const input = inputs?.find(input => input.id === id);
		if (!input) errors.push(`input-undeclared: ${id}`);
		else if (input.mode !== "text" || typeof value !== "string") errors.push(`Expected a text input for ${id}`);
	}
	return errors;
}

function bindings(value: unknown, variables: Set<string>, ids?: string[]): value is Record<string, string> {
	return record(value) && Object.entries(value).every(([key, id]) => name(key) && typeof id === "string" && variables.has(id))
		&& (!ids || (Object.keys(value).length === ids.length && ids.every(id => own(value, id) !== undefined)));
}

export function validateDefinition(map: string, definition: unknown): asserts definition is FrozenMapDefinition {
	if (!name(map) || !record(definition) || !only(definition, ["limit", "outputs", "nodes", "request", "inputs", "variables", "inputBindings", "outputBindings"])
		|| typeof definition.limit !== "number" || !Number.isSafeInteger(definition.limit) || definition.limit <= 0
		|| !record(definition.nodes) || (definition.request !== undefined && typeof definition.request !== "string")
		|| !Array.isArray(definition.variables) || !definition.variables.every(variable)
		|| !Array.isArray(definition.inputs) || !definition.inputs.every(mapInput)) throw new Error(`Invalid Map definition: ${map}`);
	const { nodes, outputs } = definition;
	const ids = definition.variables.map(item => item.id);
	const inputIds = definition.inputs.map(input => input.id);
	checkNames(ids, `${map} variables`);
	checkNames(inputIds, `${map} inputs`);
	checkNames(outputs, `${map} outputs`);
	const variables = new Set(ids);
	if (!bindings(definition.inputBindings, variables, inputIds) || !bindings(definition.outputBindings, variables, outputs)) {
		throw new Error(`Invalid Map bindings: ${map}`);
	}
	const dependencies = new Map<string, string[]>();
	for (const [nodeId, node] of Object.entries(nodes)) {
		if (!name(nodeId) || !record(node) || !only(node, ["map", "target", "approval", "outputs", "request", "dependsOn", "inputBindings", "outputBindings", "autoClose", "end"])
			|| (node.approval !== "auto" && node.approval !== "manual") || (node.request !== undefined && typeof node.request !== "string")
			|| (node.map !== undefined && (!name(node.map) || node.target !== undefined))
			|| (node.target !== undefined && !record(node.target))
			|| (node.end !== undefined && typeof node.end !== "boolean")
			|| (node.autoClose !== undefined && typeof node.autoClose !== "boolean")) throw new Error(`Invalid node definition: ${map}/${nodeId}`);
		const { outputs, dependsOn } = node;
		checkNames(outputs, `${map}/${nodeId} outputs`);
		if (!bindings(node.inputBindings, variables) || !bindings(node.outputBindings, variables, outputs)) {
			throw new Error(`Invalid node bindings: ${map}/${nodeId}`);
		}
		if (node.end === true && (node.target === undefined || node.map !== undefined || outputs.length > 0)) {
			throw new Error(`Invalid end node definition: ${map}/${nodeId}`);
		}
		if (dependsOn === undefined) continue;
		checkNames(dependsOn, `${map}/${nodeId} dependencies`);
		for (const dependency of dependsOn) {
			if (own(nodes, dependency) === undefined) throw new Error(`Unknown dependency of ${map}/${nodeId}: ${dependency}`);
		}
		dependencies.set(nodeId, dependsOn);
	}
	rejectCycles([...dependencies.keys()], id => dependencies.get(id) ?? [], `${map} dependencies`);
}

export function sameConfig(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length && left.every((item, index) => sameConfig(item, right[index]));
	return record(left) && record(right) && Object.keys(left).length === Object.keys(right).length
		&& Object.keys(left).every(key => Object.prototype.hasOwnProperty.call(right, key) && sameConfig(left[key], right[key]));
}

export function occupied(call: MapInvocation): number {
	let count = 0;
	for (const node of Object.values(call.nodes)) if (node.execution.kind !== "end" && !node.collected) count++;
	return count;
}

export function checkOutputs(outputs: readonly OutputBinding[], ids: readonly string[]) {
	const seen = new Set<string>();
	for (const { id } of outputs) {
		if (!ids.includes(id)) refuse(`report-output-unknown: ${id}`);
		if (seen.has(id)) refuse(`report-output-duplicate: ${id}`);
		seen.add(id);
	}
}

export function missingOutputs(outputs: readonly OutputBinding[], ids: readonly string[]) {
	return ids.filter(id => !outputs.some(output => output.id === id));
}

export function mergeOutputs(existing: readonly OutputBinding[], submitted: readonly OutputBinding[]): OutputBinding[] {
	const outputs = new Map(existing.map(file => [file.id, file]));
	for (const file of submitted) outputs.set(file.id, file);
	return [...outputs.values()];
}
