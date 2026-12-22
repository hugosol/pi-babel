import type { ChiefDelegateArguments } from "../../workflow-agent/common/chief-tool-contract";

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;

export type MapParameterPropertyType = "string" | "number" | "integer" | "boolean";
export type MapParameterProperty = {
	readonly type: MapParameterPropertyType;
	readonly description?: string;
	readonly minLength?: number;
};
export type MapParameterSchema = {
	readonly type: "object";
	readonly properties?: Record<string, MapParameterProperty>;
	readonly required?: string[];
	readonly additionalProperties?: boolean;
};
export type MapParameterInput = {
	readonly id: string;
	readonly required: boolean;
	readonly schema?: MapParameterSchema;
};

type NodeFields = {
	readonly approval: "auto" | "manual";
	readonly request?: string;
	readonly map?: string;
	readonly target?: JsonObject;
	readonly parameterBindings?: Readonly<Record<string, string>>;
	readonly autoClose?: boolean;
	readonly end?: boolean;
};

export type NodeDefinition = NodeFields & { readonly outputs: readonly string[]; readonly dependsOn?: readonly string[] };

export type MapDefinition = {
	readonly limit: number;
	readonly outputs: readonly string[];
	readonly nodes: Readonly<Record<string, NodeDefinition>>;
	readonly request?: string;
	readonly inputs?: readonly MapParameterInput[];
};

export type FrozenMapDefinition = Omit<MapDefinition, "outputs" | "nodes" | "inputs"> & {
	outputs: string[];
	nodes: Record<string, NodeFields & { outputs: string[]; dependsOn?: string[] }>;
	inputs?: MapParameterInput[];
};

export type JsonObject = { [key: string]: JsonValue };
export type OutputBinding = { id: string; path: string };
export type FileBinding = { id: string; path: string; zoneId?: string };
export type WorkflowModel = { provider: string; modelId: string };
type ChiefDelegationPreview = { title: string; message: string };
export type ChiefDelegationPlan = ChiefDelegationPreview & ({ kind: "task" } | {
	kind: "map";
	map: string;
	definition: MapDefinition;
	request: string;
	zoneId?: string;
	managerTaskId?: string;
	parameters?: JsonObject;
	files?: FileBinding[];
	instructions?: string;
	thinkingLevel?: WorkflowThinking;
	cwd?: string;
	model?: WorkflowModel;
});
type ApprovedChiefPlan = (ChiefDelegationPreview & { kind: "task" })
	| (ChiefDelegationPreview & { kind: "map"; zoneId?: string; managerTaskId?: string; inputs?: MapParameterInput[]; parameters?: JsonObject });

export type ParentNode = { callId: string; nodeId: string; attemptId: string };
export type WorkflowRole = { origin: "root" }
	| { manages: string; parent?: ParentNode }
	| { parent: ParentNode };

export type AutoCloseFact = { status: "closing" } | { status: "closed" }
	| { status: "failed"; code?: string; message: string }
	| { status: "skipped"; reason: string };

type AgentIdentity = { agentId?: string };

export type NodeDispatch<Identity = AgentIdentity> = {
	attemptId: string;
	taskId: number;
	execution: { kind: "native"; conversationId: number; childCallId?: string }
		| ({ kind: "external" } & Identity)
		| { kind: "script"; pid?: number }
		| ({ kind: "end" } & Identity);
	approved: null | "auto" | "manual";
	collected: boolean;
	latestReportIndex?: number;
	autoClose?: AutoCloseFact;
	outputs: OutputBinding[];
} & ({ decision: "pending" } | { decision: "completed"; reason: string });

export type WorkflowReport = {
	id: string;
	attemptId: string;
	nodeId: string;
	body: string;
	canComplete: boolean;
	outputs: OutputBinding[];
};

export type Collection = {
	reason: "notification" | "completed" | "no-running";
	reports: WorkflowReport[];
	pendingReports: Record<string, string>;
	occupied: number;
};

export type WorkflowThinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type MapOrigin = { kind: "chief"; conversationId: number; zoneId: string; outputIds: string[] }
	| { kind: "scheduler"; launchId: string; instructions?: string; thinkingLevel?: WorkflowThinking }
	| { kind: "parent"; parent: ParentNode; zoneId?: string };

export type MapInvocation<Identity = AgentIdentity> = {
	id: string;
	origin: MapOrigin;
	map: string;
	definition: FrozenMapDefinition;
	taskId: number;
	conversationId: number;
	request: string;
	parameters?: JsonObject;
	files?: FileBinding[];
	nodes: Record<string, NodeDispatch<Identity>>;
	reports: WorkflowReport[];
	checked: number;
	waiter: null | { taskId: number; key: string };
} & ({ status: "active"; outputs: [] } | { status: "finished"; outputs: OutputBinding[] });

export type ApprovalOperation = { tool: "chief_delegate"; args: ChiefDelegateArguments; target: { kind: "chief" }; plan: ApprovedChiefPlan }
	| { tool: "approve"; args: Record<string, never>; target: { kind: "node"; parent: ParentNode } };
export type WorkflowApproval = ApprovalOperation & {
	id: string;
	taskId: number;
	conversationId: number;
	status: "pending" | "approved" | "refused" | "closed";
};
export type PendingApproval = WorkflowApproval & { status: "pending" };

export type WorkflowSnapshot<Identity = AgentIdentity> = {
	calls: Record<string, MapInvocation<Identity>>;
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
	return text(value) && value !== "__proto__" && value !== "constructor" && value !== "prototype";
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

function mapParameterSchema(value: unknown): value is MapParameterSchema {
	if (!record(value) || !only(value, ["type", "properties", "required", "additionalProperties"]) || value.type !== "object") return false;
	if (value.properties !== undefined && (!record(value.properties) || !Object.entries(value.properties).every(([field, property]) =>
		name(field) && record(property) && only(property, ["type", "description", "minLength"])
		&& ["string", "number", "integer", "boolean"].includes(String(property.type))
		&& (property.description === undefined || typeof property.description === "string")
		&& (property.minLength === undefined || (property.type === "string" && typeof property.minLength === "number"
			&& Number.isSafeInteger(property.minLength) && property.minLength >= 0))))) return false;
	if (value.required !== undefined && (!Array.isArray(value.required) || !value.required.every(entry => name(entry)))) return false;
	return value.additionalProperties === undefined || typeof value.additionalProperties === "boolean";
}

function mapInputs(value: unknown): value is readonly MapParameterInput[] {
	return Array.isArray(value) && value.every(input => record(input) && only(input, ["id", "required", "schema"])
		&& name(input.id) && typeof input.required === "boolean"
		&& (input.schema === undefined || mapParameterSchema(input.schema)));
}

export function parameterErrors(inputs: readonly MapParameterInput[] | undefined, parameters: unknown): string[] {
	if (!record(parameters)) return ["参数必须是 JSON 对象。"];
	const errors: string[] = [];
	const declared = new Map((inputs ?? []).map(input => [input.id, input]));
	for (const key of Object.keys(parameters)) if (!declared.has(key)) errors.push(`不允许的参数：${key}。`);
	for (const input of inputs ?? []) {
		const value = parameters[input.id];
		if (value === undefined) { if (input.required) errors.push(`${input.id} 缺少必填参数。`); continue; }
		if (input.schema === undefined) continue;
		for (const issue of parameterValueErrors(input.schema, value)) errors.push(`${input.id}：${issue}`);
	}
	return errors;
}

function parameterValueErrors(schema: MapParameterSchema, value: unknown): string[] {
	if (!record(value)) return ["必须是 JSON 对象。"];
	const errors: string[] = [];
	for (const name of schema.required ?? []) if (!(name in value)) errors.push(`缺少必填字段 ${name}。`);
	for (const [name, item] of Object.entries(value)) {
		const property = schema.properties?.[name];
		if (property === undefined) {
			if (schema.additionalProperties === false) errors.push(`不允许的字段 ${name}。`);
			continue;
		}
		if (property.type === "string") {
			if (typeof item !== "string") errors.push(`${name} 必须是字符串。`);
			else if (property.minLength !== undefined && Array.from(item).length < property.minLength) errors.push(`${name} 长度不足。`);
		} else if (property.type === "number") {
			if (typeof item !== "number" || !Number.isFinite(item)) errors.push(`${name} 必须是数字。`);
		} else if (property.type === "integer") {
			if (!Number.isInteger(item)) errors.push(`${name} 必须是整数。`);
		} else if (typeof item !== "boolean") errors.push(`${name} 必须是布尔值。`);
	}
	return errors;
}

export function validateDefinition(map: string, definition: unknown): asserts definition is FrozenMapDefinition {
	if (!name(map) || !record(definition) || !only(definition, ["limit", "outputs", "nodes", "request", "inputs"])
		|| typeof definition.limit !== "number" || !Number.isSafeInteger(definition.limit) || definition.limit <= 0
		|| !record(definition.nodes) || (definition.request !== undefined && !text(definition.request))
		|| (definition.inputs !== undefined && !mapInputs(definition.inputs))) throw new Error(`Invalid Map definition: ${map}`);
	const { nodes, outputs } = definition;
	if (definition.inputs !== undefined) checkNames(definition.inputs.map(input => input.id), `${map} inputs`);
	const availableOutputs = new Set<string>();
	const dependencies = new Map<string, string[]>();
	for (const [nodeId, node] of Object.entries(nodes)) {
		if (!name(nodeId) || !record(node) || !only(node, ["map", "target", "approval", "outputs", "request", "dependsOn", "parameterBindings", "autoClose", "end"])
			|| (node.approval !== "auto" && node.approval !== "manual") || (node.request !== undefined && !text(node.request))
			|| (node.map !== undefined && (!name(node.map) || node.target !== undefined))
			|| (node.target !== undefined && !record(node.target))
			|| (node.end !== undefined && typeof node.end !== "boolean")
			|| (node.autoClose !== undefined && typeof node.autoClose !== "boolean")
			|| (node.parameterBindings !== undefined && ((node.target === undefined && node.map === undefined) || !record(node.parameterBindings)
				|| !Object.entries(node.parameterBindings).every(([id, source]) => text(id) && text(source))))) throw new Error(`Invalid node definition: ${map}/${nodeId}`);
		const { outputs, dependsOn } = node;
		checkNames(outputs, `${map}/${nodeId} outputs`);
		if (node.end === true && (node.target === undefined || node.map !== undefined || outputs.length > 0)) {
			throw new Error(`Invalid end node definition: ${map}/${nodeId}`);
		}
		for (const id of outputs) availableOutputs.add(id);
		if (dependsOn === undefined) continue;
		checkNames(dependsOn, `${map}/${nodeId} dependencies`);
		for (const dependency of dependsOn) {
			if (own(nodes, dependency) === undefined) throw new Error(`Unknown dependency of ${map}/${nodeId}: ${dependency}`);
		}
		dependencies.set(nodeId, dependsOn);
	}
	checkNames(outputs, `${map} outputs`);
	for (const id of outputs) {
		if (!availableOutputs.has(id)) throw new Error(`No node of ${map} declares public output ${id}`);
	}
	rejectCycles([...dependencies.keys()], id => dependencies.get(id) ?? [], `${map} dependencies`);
}

export function sameConfig(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length && left.every((item, index) => sameConfig(item, right[index]));
	return record(left) && record(right) && Object.keys(left).length === Object.keys(right).length
		&& Object.keys(left).every(key => Object.prototype.hasOwnProperty.call(right, key) && sameConfig(left[key], right[key]));
}

export function occupied<Identity>(call: MapInvocation<Identity>): number {
	let count = 0;
	for (const node of Object.values(call.nodes)) if (node.execution.kind !== "end" && !node.collected) count++;
	return count;
}

export function checkOutputs(outputs: readonly OutputBinding[], ids: readonly string[], required: boolean) {
	const undeclared = outputs.find(output => !ids.includes(output.id));
	if (undeclared) refuse(`Output binding ${undeclared.id} is not declared by this Map`);
	const missing = ids.filter(id => !outputs.some(output => output.id === id));
	if (required && missing.length) refuse(`Missing declared output${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
}

export function mergeOutputs(existing: readonly OutputBinding[], submitted: readonly OutputBinding[]): OutputBinding[] {
	const outputs = new Map(existing.map(file => [file.id, file]));
	for (const file of submitted) outputs.set(file.id, file);
	return [...outputs.values()];
}
