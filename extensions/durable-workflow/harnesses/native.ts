import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { Conversation, ConversationId, Extension, Harness, HookApi, Storage, TaskId, TaskOptions, ToolExecutionApi, ToolHooks, ToolPark, Tx } from "@earendil-works/pi-durable";
import { createPiDurableDeployment } from "../../../adapters/pi-durable";
import type { DurableOpenOptions, DurableSDK, DurableToolBridge } from "../../../adapters/pi-durable";
import type { ToolExecutionDelivery } from "../../../framework/interface/tool";
import { checkOutputs, mergeOutputs, occupied, own, parameterErrors, record, refuse, sameConfig, text, validateDefinition, WorkflowRefusal } from "../shared-logic/model";
import type { ApprovalOperation, AutoCloseFact, ChiefDelegationPlan, Collection, FileBinding, FrozenMapDefinition, JsonObject, MapDefinition, MapInvocation, MapParameterInput, NodeDefinition, NodeDispatch, OutputBinding, ParentNode, PendingApproval, WorkflowApproval, WorkflowModel, WorkflowSnapshot, WorkflowThinking } from "../shared-logic/model";
import { parseDelegate, parseEmpty, parseExternalReport, parseWorkflowCommand, result, WORKFLOW_EXTENSION_IDS, WORKFLOW_TOOL_NAMES } from "../shared-logic/tools";
import { chiefTools } from "../shared-logic/chief";
import { managerTools } from "../shared-logic/manager";
import { nodeTools } from "../shared-logic/node";
import type { ReportArguments, RunArguments, WorkflowCommand } from "../shared-logic/tools";
import { isChiefReport } from "../../workflow-agent/common/chief-report";
import type { ChiefDefinitionsArguments, ChiefDelegateArguments } from "../../workflow-agent/common/chief-tool-contract";

export type { ChiefDefinitionsArguments, ChiefDelegateArguments } from "../../workflow-agent/common/chief-tool-contract";
export type { ChiefDelegationPlan, Collection, MapDefinition, MapInvocation, NodeDefinition, NodeDispatch, OutputBinding, ParentNode, PendingApproval, WorkflowApproval, WorkflowModel, WorkflowReport, WorkflowRole, WorkflowSnapshot, WorkflowThinking } from "../shared-logic/model";

export type ResolveNodeInput = {
	parent: ParentNode;
	map: string;
	target: JsonObject;
	request: string;
	dependencies: { nodeId: string; outputs: OutputBinding[] }[];
	parameters?: JsonObject;
	files?: FileBinding[];
	zoneId?: string;
};
export type ResolvedNode = { kind: "map"; map: string; zoneId?: string; cwd?: string;
	model?: WorkflowModel; instructions?: string; thinkingLevel?: WorkflowThinking; files?: FileBinding[]; parameters?: JsonObject }
	| { kind: "external"; input: JsonObject } | { kind: "script"; input: JsonObject } | { kind: "end"; input: JsonObject };
export type LaunchNodeInput = { parent: ParentNode; input: JsonObject; request: string; expectedOutputs: readonly string[]; end?: true };
export type LaunchNodeSubmit = LaunchNodeInput & { agentId: string };
export type ScriptLaunchReceipt = { pid: number };
export type ScriptResult = ReportArguments;
export type ExternalNodeReport = ReportArguments & { reportId: string };
type ApprovalSource = NodeDefinition["approval"];
type LaunchReceipt = { agentId: string };
type ApprovalReceipt = { approved: true; executionId: string; approvalSource: ApprovalSource };
type ReportReceipt = { saved: true; reportId: string };
export type NodeContext = {
	runId: string;
	nodeId: string;
	executionId: string;
	autoApproved: boolean;
	approved: boolean;
	approvalSource: ApprovalSource | null;
};

export type NativeWorkflowOptions = {
	readonly loadMap: (name: string) => Promise<MapDefinition>;
	readonly resolveNode?: (input: ResolveNodeInput) => Promise<ResolvedNode>;
	/** Starts an external Agent and returns its identity; the initial work input is submitted only after that identity is durable. */
	readonly startNode?: (input: LaunchNodeInput) => Promise<LaunchReceipt>;
	readonly submitNode?: (input: LaunchNodeSubmit) => Promise<void>;
	readonly closeNode?: (input: { parent: ParentNode; agentId: string }) => Promise<void>;
	readonly launchScript?: (input: LaunchNodeInput) => Promise<ScriptLaunchReceipt>;
	readonly awaitScript?: (input: { parent: ParentNode }) => Promise<ScriptResult>;
	readonly chiefDefinitions?: (args: ChiefDefinitionsArguments) => Promise<unknown>;
	readonly prepareDelegation?: (args: ChiefDelegateArguments) => Promise<ChiefDelegationPlan>;
	readonly authorizeChief?: () => Promise<void>;
	readonly launchTask?: (input: { delegationId: string; args: ChiefDelegateArguments }) => Promise<{ launchId: string; stage: string; agentId?: string; [key: string]: unknown }>;
	readonly readChiefReport?: (input: { id: string }) => Promise<unknown>;
	readonly model: WorkflowModel;
	readonly baseExtensions?: readonly Extension[];
};

export type OpenMapInput = {
	launchId: string;
	map: string;
	definition: MapDefinition;
	request: string;
	parameters?: JsonObject;
	files?: FileBinding[];
	instructions?: string;
	thinkingLevel?: Extract<MapInvocation["origin"], { kind: "scheduler" }>["thinkingLevel"];
};
export type MapLaunchReceipt = { launchId: string; callId: string; conversationId: number; anchorConversationId: number };

export type NativeWorkflow = {
	open(storage: Storage, options: DurableOpenOptions): Promise<Harness>;
	openChief(): Promise<Conversation>;
	openMap(input: OpenMapInput): Promise<MapLaunchReceipt>;
	mapLaunch(launchId: string): Promise<MapLaunchReceipt | null>;
	snapshot(): Promise<WorkflowSnapshot>;
	pendingApprovals(): Promise<readonly PendingApproval[]>;
	answerApproval(id: string, approved: boolean, parameters?: JsonObject): Promise<boolean>;
	nodeContext(agentId: string): Promise<NodeContext | null>;
	approveNode(agentId: string, executionId: string, source: ApprovalSource): Promise<ApprovalReceipt>;
	reportNode(agentId: string, report: ExternalNodeReport): Promise<ReportReceipt>;
	receiveChiefReport(input: { reportId: string; report: unknown }): Promise<{ received: true; process: boolean }>;
};

type CollectReceipt = Omit<Collection, "reports"> & { from: number; through: number };
// pi-durable replays v1 document deltas, task checkpoints and outcomes verbatim.
// Keep their keys private to the store, including receipts replayed after restart.
type StoredLaunch = { chatId: string };
type StoredDispatch = NodeDispatch<Partial<StoredLaunch>>;
type StoredCall = MapInvocation<Partial<StoredLaunch>>;

function agentExecution(execution: StoredDispatch["execution"]): NodeDispatch["execution"] {
	if (execution.kind !== "external" && execution.kind !== "end") return execution;
	const { kind, chatId: agentId } = execution;
	return agentId === undefined ? { kind } : { kind, agentId };
}

function storedTaskReceipt({ launchId, agentId, ...details }: JsonObject): JsonObject {
	return { ...details, id: launchId, ...(agentId === undefined ? {} : { chatId: agentId }) };
}

function taskReceipt({ id, chatId, ...details }: JsonObject): JsonObject {
	return { ...details, launchId: id, ...(chatId === undefined ? {} : { agentId: chatId }) };
}

type TaskLaunch = { status: "starting" }
	| { status: "started"; receipt: JsonObject }
	| { status: "unconfirmed"; message: string };
type WorkflowData = WorkflowSnapshot<Partial<StoredLaunch>> & {
	deployment: { version: 3; model: WorkflowModel; baseExtensions: string[] } | null;
	collections: Record<string, CollectReceipt>;
	launches: Record<string, MapLaunchReceipt>;
	taskLaunches: Record<string, TaskLaunch>;
	chiefReports: Record<string, true>;
};
type NodeOwner = { ref: ParentNode; parent: StoredCall; node: StoredDispatch; definition: NodeDefinition };
type Invocation = Pick<StoredCall, "map" | "definition" | "request" | "origin" | "parameters" | "files">;
type PreparedDelegation = Extract<ChiefDelegationPlan, { kind: "task" }>
	| (Extract<ChiefDelegationPlan, { kind: "map" }> & { definition: FrozenMapDefinition; zoneId: string });

function fileBindings(value: unknown): value is FileBinding[] {
	return Array.isArray(value) && value.every(item => record(item)
		&& Object.keys(item).every(key => key === "id" || key === "path" || key === "zoneId")
		&& text(item.id) && text(item.path) && (item.zoneId === undefined || text(item.zoneId)));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

class ParameterRefusal extends Error {
	readonly code = "durable-parameter-invalid";
}

class ParkCollect {
	constructor(readonly park: ToolPark) {}
}

function managerOf(state: Readonly<WorkflowData>, conversationId: ConversationId): StoredCall {
	const role = own(state.roles, String(conversationId));
	if (!role || !("manages" in role) || role.manages === undefined) return refuse("Not a Map manager");
	return state.calls[role.manages];
}

function nativeOwner(state: Readonly<WorkflowData>, conversationId: ConversationId): NodeOwner {
	const role = own(state.roles, String(conversationId));
	if (!role || !("parent" in role) || !role.parent) return refuse("Not a node executor");
	const ref = role.parent;
	const parent = state.calls[ref.callId];
	const node = own(parent.nodes, ref.nodeId);
	if (!node || node.attemptId !== ref.attemptId || node.execution.kind !== "native"
		|| node.execution.conversationId !== conversationId) return refuse("Stale node execution");
	return { ref, parent, node, definition: parent.definition.nodes[ref.nodeId] };
}

function agentOwner(state: Readonly<WorkflowData>, agentId: string): NodeOwner | null {
	if (!text(agentId)) return null;
	for (const parent of Object.values(state.calls)) {
		for (const [nodeId, node] of Object.entries(parent.nodes)) {
			const execution = node.execution;
			if ((execution.kind === "external" || execution.kind === "end") && execution.chatId === agentId) {
				return { ref: { callId: parent.id, nodeId, attemptId: node.attemptId }, parent, node, definition: parent.definition.nodes[nodeId] };
			}
		}
	}
	return null;
}

function externalOwner(state: Readonly<WorkflowData>, agentId: string): NodeOwner | null {
	const owner = agentOwner(state, agentId);
	return owner?.node.execution.kind === "external" ? owner : null;
}

function requireChief(state: Readonly<WorkflowData>, conversationId: ConversationId) {
	const role = own(state.roles, String(conversationId));
	if (!role || !("origin" in role) || role.origin !== "root") return refuse("Not chief");
}

function requireApprovalTarget(state: Readonly<WorkflowData>, conversationId: ConversationId) {
	const owner = nativeOwner(state, conversationId);
	const { parent, node } = owner;
	if (parent.status !== "active") return refuse("Parent Map is not active");
	const childCallId = node.execution.kind === "native" ? node.execution.childCallId : undefined;
	if (childCallId !== undefined && state.calls[childCallId].status !== "finished") return refuse("Child Map must finish before parent approval");
	return owner;
}

function nodeApprovalOperation(state: Readonly<WorkflowData>, conversationId: ConversationId, raw: unknown): ApprovalOperation | undefined {
	const args = parseEmpty(raw);
	const { ref, node, definition } = requireApprovalTarget(state, conversationId);
	if (node.approved || definition.approval === "auto") return undefined;
	return { tool: "approve", args, target: { kind: "node", parent: { ...ref } } };
}

function matchesApprovalCall(approval: WorkflowApproval, tool: ApprovalOperation["tool"], args: unknown, api: Pick<HookApi, "conversationId" | "taskId">) {
	return approval.conversationId === api.conversationId && approval.taskId === api.taskId && approval.tool === tool
		&& sameConfig(approval.args, args);
}

function approvalStillApplies(state: Readonly<WorkflowData>, approval: WorkflowApproval): boolean {
	const conversationId = approval.conversationId as ConversationId;
	try {
		if (approval.tool === "chief_delegate") {
			requireChief(state, conversationId);
			return true;
		}
		const operation = nodeApprovalOperation(state, conversationId, approval.args);
		return operation !== undefined && sameConfig(approval.target, operation.target);
	} catch (error) {
		if (error instanceof WorkflowRefusal) return false;
		throw error;
	}
}

function approvalId(taskId: TaskId): string {
	return `approval:${taskId}`;
}

function requireGrant(state: Readonly<WorkflowData>, tool: ApprovalOperation["tool"], args: unknown, api: ToolExecutionApi) {
	const approval = own(state.approvals, approvalId(api.taskId));
	if (!approval || approval.status !== "approved" || !matchesApprovalCall(approval, tool, args, api)) return refuse("No applicable operator approval");
	return approval;
}

function dependenciesOf(parent: StoredCall, node: NodeDefinition) {
	return (node.dependsOn ?? []).map(nodeId => ({ nodeId, outputs: parent.nodes[nodeId].outputs }));
}

function parametersForNode(call: StoredCall, node: NodeDefinition): JsonObject | undefined {
	if (node.parameterBindings === undefined) return undefined;
	const ids = Object.keys(node.parameterBindings);
	if (ids.length === 0) return undefined;
	const parameters: JsonObject = Object.create(null);
	for (const id of ids) {
		const source = node.parameterBindings[id];
		const value = call.parameters === undefined ? undefined : own(call.parameters, source);
		if (value === undefined) return refuse(`Missing Map parameter ${source} for input ${id}`);
		parameters[id] = value;
	}
	return parameters;
}

function nodeRequest(parent: StoredCall, nodeId: string, node: NodeDefinition) {
	return node.request ?? `Execute node ${nodeId} of the ${parent.map} Map for the parent request.`;
}

function workForNode(parent: StoredCall, nodeId: string, child?: StoredCall) {
	const node = parent.definition.nodes[nodeId];
	return { role: child === undefined ? "node" : "manager and node", request: child?.request ?? nodeRequest(parent, nodeId, node), nodeId,
		parentMap: parent.map, parentRequest: parent.request, approval: node.approval, expectedOutputs: node.outputs,
		dependencies: dependenciesOf(parent, node), ...(child === undefined ? {} : { map: child.map, definition: child.definition }),
		...(child?.files === undefined ? {} : { files: child.files }),
		...(child?.parameters === undefined ? {} : { parameters: child.parameters }) };
}

function managerStatus(call: StoredCall) {
	const { definition } = call;
	return {
		id: call.id, map: call.map, status: call.status, occupied: occupied(call), limit: definition.limit, outputs: call.outputs,
		nodes: Object.fromEntries(Object.entries(definition.nodes).map(([id, node]) => {
			const dispatch = own(call.nodes, id);
			if (dispatch) {
				const report = dispatch.latestReportIndex === undefined ? undefined : call.reports[dispatch.latestReportIndex];
				return [id, { ...dispatch, execution: agentExecution(dispatch.execution), ...(report === undefined ? {} : { latestReport: report }) }];
			}
			const dependsOn = node.dependsOn ?? [];
			return [id, { decision: "undispatched", dependsOn, ready: dependsOn.every(id => own(call.nodes, id)?.decision === "completed") }];
		})),
	};
}

export function createNativeWorkflow(sdk: DurableSDK, context: Context, options: NativeWorkflowOptions): NativeWorkflow {
	const base = [...(options.baseExtensions ?? [])];
	const extensionIds = new Set<string>(WORKFLOW_EXTENSION_IDS);
	const toolNames = new Set<string>(WORKFLOW_TOOL_NAMES);
	for (const extension of base) {
		if (extensionIds.has(extension.name)) throw new Error(`Duplicate workflow extension name: ${extension.name}`);
		extensionIds.add(extension.name);
		for (const tool of extension.tools ?? []) {
			if (toolNames.has(tool.name)) throw new Error(`Base extension shadows workflow tool: ${tool.name}`);
		}
	}
	if (!record(options.model) || !text(options.model.provider) || !text(options.model.modelId)) throw new Error("Expected a workflow model provider and model ID");
	const fixed = { version: 3 as const, model: { provider: options.model.provider, modelId: options.model.modelId }, baseExtensions: base.map(extension => extension.name) };
	const { loadMap, resolveNode, startNode, submitNode, closeNode, launchScript, awaitScript, chiefDefinitions, prepareDelegation, authorizeChief, launchTask, readChiefReport } = options;
	const changed = sdk.defineSignal({ name: "durable-workflow.reports", version: 1, schema: { type: "boolean" } });
	const answer = sdk.defineSignal({ name: "durable-workflow.approval", version: 1, schema: { type: "boolean" } });
	const ended = sdk.defineSignal({ name: "durable-workflow.ended", version: 1, schema: { type: "boolean" } });
	const document = sdk.defineDoc<WorkflowData>({ kind: "durable-workflow.state", version: 1, scope: "session",
		initial: () => ({ deployment: null, calls: {}, roles: {}, approvals: {}, collections: {}, launches: {}, taskLaunches: {}, chiefReports: {} }),
		checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64 });
	type ExternalLaunch = { phase: "start" } | ({ phase: "submit" } & StoredLaunch);
	const externalLaunch = sdk.defineTask<LaunchNodeInput, ExternalLaunch, StoredLaunch>({
		name: "durable-workflow.external-launch", version: 1, initial: () => ({ phase: "start" }),
		phases: {
			async start(task, runtime, callContext) {
				const { parent } = task.input;
				let agentId: string;
				try {
					if (!startNode) return refuse("No external node launcher configured");
					const receipt = await startNode(task.input);
					if (!record(receipt) || !text(receipt.agentId)) return refuse("External node launcher did not return an Agent ID");
					agentId = receipt.agentId;
				} catch (error) {
					await runtime.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message: errorMessage(error) } } }), callContext);
					return;
				}
				// The Agent identity is durable before any work is submitted: the node's role
				// readiness resolves its own dispatch from that identity.
				await runtime.commit(async tx => {
					const state = await tx.doc(document);
					if (agentOwner(state, agentId)) return { status: "terminal", outcome: { status: "failed", error: { message: "Agent already owns a dispatch" } } };
					const node = state.calls[parent.callId].nodes[parent.nodeId];
					node.execution = { kind: task.input.end ? "end" : "external", chatId: agentId };
					return { status: "running", checkpoint: { phase: "submit", chatId: agentId } };
				}, callContext);
			},
			async submit(task, runtime, callContext) {
				const { parent } = task.input;
				const { chatId: agentId } = task.state.checkpoint;
				try {
					if (!submitNode) return refuse("No external node launcher configured");
					await submitNode({ ...task.input, agentId });
				} catch (error) {
					await runtime.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message: errorMessage(error) } } }), callContext);
					return;
				}
				await runtime.commit(async tx => {
					const state = await tx.doc(document);
					if (task.input.end) {
						const node = state.calls[parent.callId].nodes[parent.nodeId];
						const completed: StoredDispatch = { ...node, decision: "completed", reason: "End node Agent started" };
						state.calls[parent.callId].nodes[parent.nodeId] = completed;
					}
					return { status: "terminal", outcome: { status: "completed", result: { chatId: agentId } } };
				}, callContext);
			},
		},
		abort: (_task, runtime, callContext) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const scriptDelivery = sdk.defineTask<ParentNode, { phase: "deliver" }, null>({
		name: "durable-workflow.script-delivery", version: 1, initial: () => ({ phase: "deliver" }),
		phases: {
			async deliver({ input: parent }, runtime, callContext) {
				const reportId = `script-result:${parent.attemptId}`;
				let args: ExternalNodeReport;
				try {
					if (!awaitScript) return refuse("No Script Bot result adapter configured");
					const receipt = await awaitWithContext(awaitScript({ parent }), callContext);
					if (!record(receipt)) return refuse("Invalid Script Bot result");
					args = parseExternalReport({ ...receipt, reportId });
				} catch (error) {
					if (runtime.signal.aborted) throw error;
					args = { reportId, body: `Script result was not confirmed: ${errorMessage(error)}`, canComplete: false, outputs: [] };
				}
				await runtime.commit(async tx => {
					const state = await tx.doc(document);
					const call = state.calls[parent.callId];
					await report(tx, state, { ref: parent, parent: call, node: call.nodes[parent.nodeId], definition: call.definition.nodes[parent.nodeId] }, args);
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, callContext);
			},
		},
		abort: (_task, runtime, callContext) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const scriptLaunch = sdk.defineTask<LaunchNodeInput, { phase: "start" }, ScriptLaunchReceipt>({
		name: "durable-workflow.script-launch", version: 1, initial: () => ({ phase: "start" }),
		phases: {
			async start(task, runtime, callContext) {
				const { parent } = task.input;
				let pid: number;
				try {
					if (!launchScript) return refuse("No Script Bot launcher configured");
					// On replay the host must return the receipt for this attempt without starting another process.
					const receipt = await awaitWithContext(launchScript(task.input), callContext);
					if (!record(receipt) || !Number.isSafeInteger(receipt.pid) || receipt.pid <= 0) return refuse("Expected a positive Script Bot PID");
					pid = receipt.pid;
				} catch (error) {
					if (runtime.signal.aborted) throw error;
					await runtime.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message: `Script startup was not confirmed: ${errorMessage(error)}` } } }), callContext);
					return;
				}
				await runtime.commit(async tx => {
					const call = (await tx.doc(document)).calls[parent.callId];
					call.nodes[parent.nodeId].execution = { kind: "script", pid };
					// Delivery starts only after the PID and the task that awaits it are committed together.
					await tx.createTask(scriptDelivery, parent, { ownership: { kind: "task", taskId: call.taskId as TaskId } });
					return { status: "terminal", outcome: { status: "completed", result: { pid } } };
				}, callContext);
			},
		},
		abort: (_task, runtime, callContext) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const lifetime = sdk.defineTask<{ id: string; parent?: ParentNode }, { phase: "start" } | { phase: "end" }, null>({
		name: "durable-workflow.lifetime", version: 1, initial: () => ({ phase: "start" }),
		phases: {
			async start(task, runtime, callContext) {
				const state = (await runtime.snapshot(document, callContext))!;
				const { id, parent } = task.input;
				const call = own(state.calls, id);
				let conversationId: number;
				let work: unknown;
				if (parent === undefined) {
					const { map, request, definition, conversationId: manager, parameters, files } = state.calls[id];
					conversationId = manager;
					work = { role: "manager", map, request, definition, ...(parameters === undefined ? {} : { parameters }),
						...(files === undefined ? {} : { files }) };
				} else {
					const owner = state.calls[parent.callId];
					const { execution } = owner.nodes[parent.nodeId];
					if (execution.kind !== "native") throw new Error("Native lifetime has no Conversation");
					conversationId = execution.conversationId;
					work = workForNode(owner, parent.nodeId, call);
				}
				const conversation = (await runtime.conversation(conversationId as ConversationId, callContext))!;
				await runtime.commit(async tx => {
					await conversation.admit(tx, { type: "input", content: `Workflow work input:\n${JSON.stringify(work)}`, requestId: `work:${id}` });
					return { status: "sleeping", checkpoint: { phase: "end" }, signals: [ended.key("end")] };
				}, callContext);
			},
			async end(task, runtime, callContext) {
				const input = task.input;
				const origin = (await runtime.snapshot(document, callContext))!.calls[input.id]?.origin;
				const chief = origin?.kind === "chief" ? (await runtime.conversation(origin.conversationId as ConversationId, callContext))! : undefined;
				await runtime.commit(async tx => {
					if (origin?.kind === "chief" && chief) {
						const call = (await tx.doc(document)).calls[input.id];
						const outputs = call.outputs.filter(output => origin.outputIds.includes(output.id));
						const result = { callId: call.id, map: call.map, request: call.request, outputs,
							reports: Object.entries(call.nodes).flatMap(([nodeId, node]) => node.latestReportIndex === undefined ? []
								: [{ nodeId, body: call.reports[node.latestReportIndex]!.body }]) };
						await chief.admit(tx, { type: "input", requestId: `result:${input.id}`,
							content: `Workflow result:\n${JSON.stringify(result)}` });
					}
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, callContext);
			},
		},
		abort: (_task, runtime, callContext) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const deployment = createPiDurableDeployment(sdk, context, { baseExtensions: base, promptEntryKind: "durable-workflow.prompt" });
	let harness: Harness | undefined;

	function activeHarness(): Harness {
		if (harness === undefined) throw new Error("Open the native workflow before using it");
		return harness;
	}

	async function readState(callContext: Context) {
		const state = await activeHarness().snapshot(document, callContext);
		if (state === undefined) throw new Error("Workflow state is not initialized");
		return state;
	}

	async function loadDefinition(map: string): Promise<FrozenMapDefinition> {
		try {
			const definition: unknown = copyJson(await loadMap(map), { omitUndefinedProperties: true });
			validateDefinition(map, definition);
			return definition;
		} catch (error) {
			return refuse(`Cannot load Map ${map}: ${errorMessage(error)}`);
		}
	}

	async function spawn(tx: Tx, state: WorkflowData, id: string, owner: TaskOptions,
		work: { parent: ParentNode; invocation?: Invocation } | { parent?: never; invocation: Invocation },
		manager?: { instructions?: string; thinkingLevel?: WorkflowThinking; cwd?: string; model?: WorkflowModel }) {
		const { parent, invocation } = work;
		const taskId = await tx.createTask(lifetime, { id, ...(parent === undefined ? {} : { parent }) }, owner);
		const { id: conversationId } = await tx.createConversation({ ownership: { kind: "task", taskId } });
		const selected = invocation === undefined ? [...base, nodeExtension] : parent === undefined
			? [managerExtension] : [managerExtension, nodeExtension];
		await sdk.configure(tx, conversationId, { model: manager?.model ?? fixed.model, extensions: selected,
			instructions: manager?.instructions, thinkingLevel: manager?.thinkingLevel, cwd: manager?.cwd });
		state.roles[String(conversationId)] = invocation === undefined ? { parent: work.parent! }
			: { manages: id, ...(parent === undefined ? {} : { parent }) };
		if (invocation !== undefined) {
			state.calls[id] = { id, ...invocation, taskId, conversationId, status: "active",
				nodes: {}, reports: [], checked: 0, waiter: null, outputs: [] };
		}
		return { taskId, conversationId };
	}

	async function prepareDelegationPlan(args: ChiefDelegateArguments): Promise<PreparedDelegation> {
		if (!prepareDelegation) return refuse("No chief delegation adapter configured");
		const plan = await prepareDelegation(args);
		if (!record(plan) || !text(plan.title) || !text(plan.message)) {
			return refuse("Invalid chief delegation preview");
		}
		if (plan.kind === "task") {
			if (!launchTask) return refuse("No chief Task launcher configured");
			return { kind: "task", title: plan.title, message: plan.message };
		}
		if (plan.kind !== "map") return refuse("Invalid chief Map preview");
		const zoneId = args.zoneId ?? plan.zoneId;
		if (!text(plan.map) || !text(plan.request) || !text(zoneId)
			|| (plan.zoneId !== undefined && plan.zoneId !== zoneId)
			|| (plan.managerTaskId === undefined ? args.managerTaskId === undefined : !text(plan.managerTaskId) || (args.managerTaskId !== undefined && plan.managerTaskId !== args.managerTaskId))
			|| (plan.parameters !== undefined && !record(plan.parameters))
			|| (plan.files !== undefined && !fileBindings(plan.files))
			|| (plan.instructions !== undefined && typeof plan.instructions !== "string")
			|| (plan.cwd !== undefined && !text(plan.cwd))
			|| (plan.model !== undefined && (!record(plan.model) || !text(plan.model.provider) || !text(plan.model.modelId)))
			|| (plan.thinkingLevel !== undefined && !["off", "minimal", "low", "medium", "high", "xhigh"].includes(plan.thinkingLevel))) {
			return refuse("Invalid chief Map preview");
		}
		const definition = copyJson(plan.definition, { omitUndefinedProperties: true });
		validateDefinition(plan.map, definition);
		const { map, request, managerTaskId, parameters, files, instructions, thinkingLevel, cwd, model } = plan;
		return { kind: "map", title: plan.title, message: plan.message, map, request, definition, zoneId,
			...(managerTaskId === undefined ? {} : { managerTaskId }),
			...(parameters === undefined || Object.keys(parameters).length === 0 ? {} : { parameters: copyJson(parameters) as JsonObject }),
			...(files === undefined || files.length === 0 ? {} : { files: copyJson(files) as FileBinding[] }),
			...(instructions === undefined ? {} : { instructions }), ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
			...(cwd === undefined ? {} : { cwd }), ...(model === undefined ? {} : { model: { provider: model.provider, modelId: model.modelId } }) };
	}

	async function prepareChiefDelegation(args: ChiefDelegateArguments): Promise<Extract<ApprovalOperation, { tool: "chief_delegate" }>> {
		try {
			const plan = await prepareDelegationPlan(args);
			const preview = { title: plan.title, message: plan.message };
			const operation = { tool: "chief_delegate" as const, target: { kind: "chief" as const }, args };
			if (plan.kind === "task") return { ...operation, plan: { kind: "task", ...preview } };
			const inputs = plan.definition.inputs;
			return { ...operation, plan: { kind: "map", ...preview,
				...(args.zoneId === undefined && { zoneId: plan.zoneId }),
				...(args.managerTaskId === undefined && { managerTaskId: plan.managerTaskId }),
				...(inputs === undefined || inputs.length === 0 ? {} : { inputs: copyJson(inputs) as MapParameterInput[] }),
				...(plan.parameters === undefined ? {} : { parameters: plan.parameters }) } };
		} catch (error) {
			const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
			return refuse(`${code === "needs-input" ? "needs-input: " : ""}Cannot prepare chief delegation: ${errorMessage(error)}`);
		}
	}

	async function delegate(args: ChiefDelegateArguments, api: ToolExecutionApi, callContext: Context) {
		const state = (await api.snapshot(document, callContext))!;
		requireChief(state, api.conversationId);
		const approval = requireGrant(state, "chief_delegate", args, api);
		if (approval.tool !== "chief_delegate") return refuse("No applicable chief approval");
		const { plan } = approval;
		const id = `chief:${api.taskId}`;
		if (plan.kind === "map") {
			const existing = own(state.calls, id);
			if (existing) return { callId: id, conversationId: existing.conversationId };
			try { await authorizeChief?.(); }
			catch (error) { return refuse(`Cannot authorize chief Map launch: ${errorMessage(error)}`); }
			let prepared: PreparedDelegation;
			try {
				prepared = await prepareDelegationPlan({
					...(plan.zoneId === undefined ? {} : { zoneId: plan.zoneId }),
					...(plan.managerTaskId === undefined ? {} : { managerTaskId: plan.managerTaskId }),
					...args, ...(plan.parameters === undefined ? {} : { parameters: plan.parameters }),
				});
			} catch (error) {
				return refuse(`Cannot prepare chief Map launch: ${errorMessage(error)}`);
			}
			if (prepared.kind !== "map") return refuse("Chief Map delegation target changed");
			return api.commit(async tx => {
				const state = await tx.doc(document);
				const existing = own(state.calls, id);
				if (existing) return { callId: id, conversationId: existing.conversationId };
				const { map, definition, request, parameters, files } = prepared;
				const origin = { kind: "chief" as const, conversationId: api.conversationId, zoneId: prepared.zoneId,
					outputIds: args.output_rule?.map(rule => rule.id) ?? [] };
				const child = await spawn(tx, state, id, { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true },
					{ invocation: { map, definition, request, origin, ...(parameters === undefined ? {} : { parameters }),
						...(files === undefined ? {} : { files }) } }, prepared);
				return { callId: id, conversationId: child.conversationId };
			}, callContext);
		}

		if (!launchTask) return refuse("No chief Task launcher configured");
		// Store the claim before the external call. Replaying a claimed launch without a receipt is uncertain, not a retry.
		const previous = await api.commit(async tx => {
			const { taskLaunches } = await tx.doc(document);
			const previous = own(taskLaunches, id);
			if (previous === undefined) taskLaunches[id] = { status: "starting" };
			return previous;
		}, callContext);
		if (previous?.status === "started") return taskReceipt(previous.receipt);
		if (previous) return refuse(previous.status === "unconfirmed" ? previous.message : "Task startup was not confirmed. Check for an existing Agent before another delegation.");
		let launch: Exclude<TaskLaunch, { status: "starting" }>;
		try {
			const receipt = copyJson(await launchTask({ delegationId: id, args: approval.args }));
			if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt) || !text(receipt.launchId) || !text(receipt.stage)) {
				throw new Error("Launcher did not return a startup receipt with a launch ID and stage");
			}
			launch = { status: "started", receipt: storedTaskReceipt(receipt) };
		} catch (error) {
			launch = { status: "unconfirmed", message: `Task startup was not confirmed: ${errorMessage(error)}. Check for an existing Agent before another delegation.` };
		}
		await api.commit(async tx => { (await tx.doc(document)).taskLaunches[id] = launch; }, callContext);
		return launch.status === "started" ? taskReceipt(launch.receipt) : refuse(launch.message);
	}

	function dispatchable(call: StoredCall, nodeId: string, attemptId: string) {
		const node = own(call.nodes, nodeId);
		if (node?.attemptId === attemptId) return { existing: node };
		const definition = own(call.definition.nodes, nodeId) ?? refuse("Unknown node");
		if (call.status !== "active") return refuse("Map is not active");
		if (node) return refuse("Node already dispatched");
		if ((definition.dependsOn ?? []).some(id => own(call.nodes, id)?.decision !== "completed")) return refuse("Node dependencies are not complete");
		if (definition.end !== true && occupied(call) >= call.definition.limit) return refuse("Dispatch capacity exhausted");
		return { definition };
	}

	async function dispatch(nodeId: string, api: ToolExecutionApi, callContext: Context) {
		const call = managerOf((await api.snapshot(document, callContext))!, api.conversationId);
		const attemptId = `dispatch:${api.taskId}`;
		const parent = { callId: call.id, nodeId, attemptId };
		const preview = dispatchable(call, nodeId, attemptId);
		let node: StoredDispatch;
		if (preview.existing) node = preview.existing;
		else {
			const { definition } = preview;
			const request = definition.target !== undefined && definition.request !== undefined
				? `${definition.request}\n\nParent Map request:\n${call.request}` : call.request;
			const zoneId = call.origin.kind === "scheduler" ? undefined : call.origin.zoneId;
			let target: ResolvedNode | undefined;
			if (definition.map !== undefined) target = { kind: "map", map: definition.map, parameters: parametersForNode(call, definition) };
			else if (definition.target !== undefined) {
				if (!resolveNode) return refuse("No original node resolver configured");
				try {
					const parameters = parametersForNode(call, definition);
					target = await resolveNode({ parent, map: call.map, target: definition.target, request, dependencies: dependenciesOf(call, definition),
						...(zoneId === undefined ? {} : { zoneId }), ...(parameters === undefined ? {} : { parameters }),
						...(call.files === undefined ? {} : { files: call.files }) });
					if (!record(target) || (target.kind === "map"
						? !text(target.map) || (target.zoneId !== undefined && !text(target.zoneId)) || (target.cwd !== undefined && !text(target.cwd))
							|| (target.files !== undefined && !fileBindings(target.files))
							|| (target.parameters !== undefined && !record(target.parameters))
							|| (target.instructions !== undefined && typeof target.instructions !== "string")
							|| (target.thinkingLevel !== undefined && !["off", "minimal", "low", "medium", "high", "xhigh"].includes(target.thinkingLevel))
							|| (target.model !== undefined && (!record(target.model) || !text(target.model.provider) || !text(target.model.modelId)))
						: (target.kind !== "external" && target.kind !== "script" && target.kind !== "end") || !record(target.input))) {
						return refuse("Original node resolver returned an invalid target");
					}
				} catch (error) {
					return refuse(`Cannot resolve node ${call.map}/${nodeId}: ${errorMessage(error)}`);
				}
			}
			if ((target?.kind === "end") !== (definition.end === true)) return refuse("End node target does not match the frozen node definition");
			if (target?.kind === "end" && definition.outputs.length > 0) return refuse("End node must not declare outputs");
			let invocation: Invocation | undefined;
			if (target?.kind === "map") {
				const child = await loadDefinition(target.map);
				if (definition.map !== undefined) {
					const errors = parameterErrors(child.inputs, target.parameters ?? {});
					if (errors.length) return refuse(`Invalid parameters for child Map ${target.map}: ${errors.join("\n")}`);
				}
				if (definition.outputs.some(output => !child.outputs.includes(output))) return refuse(`Child Map does not declare the outputs of ${call.map}/${nodeId}`);
				const childZone = target.zoneId ?? zoneId;
				const files = target.files === undefined ? undefined : copyJson(target.files) as FileBinding[];
				const parameters = target.parameters === undefined ? undefined : copyJson(target.parameters) as JsonObject;
				invocation = { map: target.map, definition: child, request: definition.request ?? child.request ?? nodeRequest(call, nodeId, definition),
					origin: { kind: "parent", parent, ...(childZone === undefined ? {} : { zoneId: childZone }) },
					...(files === undefined || files.length === 0 ? {} : { files }), ...(parameters === undefined ? {} : { parameters }) };
			} else if ((target?.kind === "external" || target?.kind === "end") && (!startNode || !submitNode)) return refuse("No external node launcher configured");
			else if (target?.kind === "script") {
				if (definition.approval !== "auto") return refuse("Script Bots require automatic approval");
				if (!launchScript || !awaitScript) return refuse("No Script Bot launch and result adapter configured");
			}
			node = await api.commit(async tx => {
				const state = await tx.doc(document);
				const current = managerOf(state, api.conversationId);
				const existing = dispatchable(current, nodeId, attemptId).existing;
				if (existing) return existing;
				const owner: TaskOptions = { ownership: { kind: "task", taskId: current.taskId as TaskId } };
				let taskId: TaskId;
				let execution: StoredDispatch["execution"];
				if (target?.kind === "external" || target?.kind === "script" || target?.kind === "end") {
					const launch = { parent, input: target.input, request, expectedOutputs: definition.outputs,
						...(target.kind === "end" ? { end: true as const } : {}) };
					taskId = target.kind === "script" ? await tx.createTask(scriptLaunch, launch, owner) : await tx.createTask(externalLaunch, launch, owner);
					if (target.kind === "end") execution = { kind: "end" };
					else if (target.kind === "script") execution = { kind: "script" };
					else execution = { kind: "external" };
				} else {
					const child = await spawn(tx, state, attemptId, owner, { parent, ...(invocation === undefined ? {} : { invocation }) }, target?.kind === "map" ? target : undefined);
					taskId = child.taskId;
					execution = { kind: "native", conversationId: child.conversationId, ...(invocation === undefined ? {} : { childCallId: attemptId }) };
				}
				const saved: StoredDispatch = { attemptId, taskId, execution, approved: null, decision: "pending", collected: false, outputs: [] };
				current.nodes[nodeId] = saved;
				return saved;
			}, callContext);
		}
		if (node.execution.kind === "native") return { attemptId, conversationId: node.execution.conversationId };
		if (node.execution.kind === "script") {
			if (node.execution.pid !== undefined) return { attemptId, pid: node.execution.pid };
			const { state: { outcome } } = await api.waitForTask(node.taskId as TaskId<ScriptLaunchReceipt>, callContext);
			if (outcome.status !== "completed") return refuse(outcome.error?.message ?? `Script Bot launch ${outcome.status}`);
			return { attemptId, pid: outcome.result.pid };
		}
		if (node.execution.chatId !== undefined) return { attemptId, agentId: node.execution.chatId };
		const { state: { outcome } } = await api.waitForTask(node.taskId as TaskId<StoredLaunch>, callContext);
		if (outcome.status !== "completed") return refuse(outcome.error?.message ?? `Node launch ${outcome.status}`);
		return { attemptId, agentId: outcome.result.chatId };
	}

	async function run(tx: Tx, state: WorkflowData, args: Exclude<RunArguments, { action: "dispatch" }>, api: ToolExecutionApi) {
		const call = managerOf(state, api.conversationId);
		const { definition } = call;
		if (args.action === "status") return managerStatus(call);
		if (args.action === "finish") {
			if (call.status === "finished") return { status: call.status, outputs: call.outputs };
			if (Object.keys(definition.nodes).some(id => own(call.nodes, id)?.decision !== "completed")) return refuse("Nodes are not complete");
			if (definition.outputs.length === 0 && args.outputs.length > 0) return refuse("Map declares no public outputs; finish without outputs");
			checkOutputs(args.outputs, definition.outputs, true);
			for (const output of args.outputs) {
				if (!Object.values(call.nodes).some(node => node.outputs.some(file => file.id === output.id && file.path === output.path))) {
					return refuse("Map output must match an accepted node output");
				}
			}
			if (call.waiter) await tx.signal(call.waiter.taskId as TaskId, changed, call.waiter.key, true);
			const role = state.roles[String(api.conversationId)];
			if (!("parent" in role) || !role.parent) await tx.signal(call.taskId as TaskId, ended, "end", true);
			state.calls[call.id] = { ...call, status: "finished", outputs: args.outputs };
			return { status: "finished", outputs: args.outputs };
		}
		const nodeDefinition = own(definition.nodes, args.nodeId) ?? refuse("Unknown node");
		const node = own(call.nodes, args.nodeId) ?? refuse("Node not dispatched");
		if (node.decision === "completed") return { completed: true };
		if (call.status !== "active") return refuse("Map is not active");
		if (node.execution.kind === "end") return refuse("End node completes when its Agent startup is confirmed; finish the Map instead");
		if (!node.approved || node.latestReportIndex === undefined || !call.reports[node.latestReportIndex].canComplete) {
			return refuse("Approved latest true report and reason required");
		}
		if (nodeDefinition.outputs.some(id => !node.outputs.some(output => output.id === id))) return refuse("Required output not registered");
		if (node.execution.kind === "native") await tx.signal(node.taskId as TaskId, ended, "end", true);
		call.nodes[args.nodeId] = { ...node, decision: "completed", reason: args.reason };
		return { completed: true };
	}

	type ClosePlan = { callId: string; nodeId: string; attemptId: string; kind: StoredDispatch["execution"]["kind"]; agentId?: string };

	// The completion commit already recorded the closing intent. A failure here is the node's
	// fact, not a reason to fail the completion that is already committed.
	async function closeCompleted(plan: ClosePlan | undefined, api: ToolExecutionApi, callContext: Context): Promise<AutoCloseFact | undefined> {
		const close = closeNode;
		if (plan === undefined || plan.agentId === undefined || close === undefined) return undefined;
		let fact: AutoCloseFact;
		try {
			await close({ parent: { callId: plan.callId, nodeId: plan.nodeId, attemptId: plan.attemptId }, agentId: plan.agentId });
			fact = { status: "closed" };
		} catch (error) {
			const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
			fact = { status: "failed", ...(code === undefined ? {} : { code }), message: errorMessage(error) };
		}
		return await api.commit(async tx => {
			const current = own(managerOf(await tx.doc(document), api.conversationId).nodes, plan.nodeId);
			if (current === undefined || current.autoClose?.status !== "closing") return copyJson(current?.autoClose ?? fact) as AutoCloseFact;
			current.autoClose = fact;
			return fact;
		}, callContext);
	}

	function markApproved(node: StoredDispatch, source: ApprovalSource): ApprovalReceipt {
		node.approved ??= source;
		return { approved: true, executionId: node.attemptId, approvalSource: node.approved };
	}

	function approve(state: WorkflowData, api: ToolExecutionApi) {
		const { ref, node, definition } = nativeOwner(state, api.conversationId);
		if (node.approved === null) {
			requireApprovalTarget(state, api.conversationId);
			if (definition.approval === "manual") {
				const grant = requireGrant(state, "approve", {}, api);
				if (grant.target.kind !== "node" || !sameConfig(grant.target.parent, ref)) return refuse("No applicable operator approval");
			}
		}
		return markApproved(node, definition.approval);
	}

	async function report(tx: Tx, state: WorkflowData, { ref, parent, node, definition }: NodeOwner, args: ExternalNodeReport): Promise<ReportReceipt> {
		const { reportId } = args;
		const previous = parent.reports.find(report => report.id === reportId);
		if (previous) {
			if (previous.attemptId !== ref.attemptId || (node.execution.kind !== "native"
				&& (previous.body !== args.body || previous.canComplete !== args.canComplete || !sameConfig(previous.outputs, args.outputs)))) {
				return refuse("Report ID already belongs to a different submission");
			}
			return { saved: true, reportId };
		}
		if (parent.status !== "active" || node.decision === "completed") return refuse("Node execution is not active");
		let { body, canComplete, outputs: files } = args;
		const childCallId = node.execution.kind === "native" ? node.execution.childCallId : undefined;
		if (childCallId !== undefined) {
			if (files.length) return refuse("Child output override is forbidden");
			const child = state.calls[childCallId];
			if (args.canComplete) {
				if (child.status !== "finished") return refuse("Child Map must finish before true report");
				files = definition.outputs.map(id => {
					const file = child.outputs.find(file => file.id === id) ?? refuse("Child public output missing");
					return { id: file.id, path: file.path };
				});
			}
		}
		if (node.execution.kind === "script") {
			try { checkOutputs(files, definition.outputs, canComplete); }
			catch (error) {
				body = `Script result was not confirmed: ${errorMessage(error)}`;
				canComplete = false;
				files = [];
			}
			if (canComplete) node.approved = "auto";
		} else checkOutputs(files, definition.outputs, false);
		if (parent.waiter) await tx.signal(parent.waiter.taskId as TaskId, changed, parent.waiter.key, true);
		if (files.length) node.outputs = mergeOutputs(node.outputs, files);
		node.latestReportIndex = parent.reports.length;
		parent.reports.push({ id: reportId, attemptId: node.attemptId, nodeId: ref.nodeId, body, canComplete, outputs: files });
		return { saved: true, reportId };
	}

	function collect(state: WorkflowData, api: ToolExecutionApi): Collection | ParkCollect {
		const call = managerOf(state, api.conversationId);
		const id = String(api.taskId);
		function collected({ from, through, ...summary }: CollectReceipt): Collection {
			return { ...summary, reports: call.reports.slice(from, through) };
		}
		const prior = own(state.collections, id);
		if (prior) return collected(prior);
		if (call.waiter && call.waiter.taskId !== api.taskId) return refuse("Another collect owns the wait");
		const from = call.checked;
		const through = call.reports.length;
		const awaiting = occupied(call);
		if (from === through && awaiting > 0 && call.status === "active") {
			const key = `reports:${api.taskId}:${through}`;
			call.waiter = { taskId: api.taskId, key };
			return new ParkCollect({ kind: "sleep", signals: [changed.key(key)] });
		}
		let remaining = awaiting;
		for (let index = from; index < through; index++) {
			const report = call.reports[index];
			if (!report.canComplete) continue;
			const node = own(call.nodes, report.nodeId);
			if (node?.attemptId === report.attemptId && !node.collected) {
				node.collected = true;
				remaining--;
			}
		}
		const pendingReports = Object.fromEntries(Object.entries(call.nodes).flatMap(([id, node]) => node.decision === "completed"
			|| node.latestReportIndex === undefined ? [] : [[id, call.reports[node.latestReportIndex].id]]));
		const receipt: CollectReceipt = { from, through, pendingReports, occupied: remaining,
			reason: from < through ? "notification" : call.status === "finished" ? "completed" : "no-running" };
		call.checked = through;
		call.waiter = null;
		state.collections[id] = receipt;
		return collected(receipt);
	}

	const calls = new WeakMap<ToolExecutionDelivery, { api: ToolExecutionApi; callContext: Context }>();
	const bridge: DurableToolBridge = async (execute, args, delivery, api, callContext) => {
		calls.set(delivery, { api, callContext });
		try {
			return await execute(args, delivery);
		} catch (error) {
			if (error instanceof ParkCollect) return error.park;
			throw error;
		} finally {
			calls.delete(delivery);
		}
	};

	async function invoke(command: WorkflowCommand, delivery: ToolExecutionDelivery) {
		const call = calls.get(delivery);
		if (!call) throw new Error("Missing native workflow tool invocation");
		const { api, callContext } = call;
		if (command.tool === "chief_delegate") return result(await delegate(command.args, api, callContext));
		if (command.tool === "chief_definitions" || command.tool === "chief_read_report") {
			requireChief(await readState(callContext), api.conversationId);
			try {
				if (command.tool === "chief_definitions") {
					if (!chiefDefinitions) return refuse("No chief definitions adapter configured");
					return result(await chiefDefinitions(command.args));
				}
				if (!readChiefReport) return refuse("No chief report reader configured");
				return result(await readChiefReport(command.args));
			} catch (error) { return refuse(errorMessage(error)); }
		}
		if (command.tool === "run") {
			const { args } = command;
			if (args.action === "dispatch") return result(await dispatch(args.nodeId, api, callContext));
			const outcome = await api.commit(async (tx): Promise<{ value: unknown; autoClose?: AutoCloseFact; close?: ClosePlan }> => {
				const state = await tx.doc(document);
				const value = copyJson(await run(tx, state, args, api));
				if (args.action !== "complete") return { value };
				const call = managerOf(state, api.conversationId);
				const node = own(call.nodes, args.nodeId);
				const definition = own(call.definition.nodes, args.nodeId);
				if (node === undefined || definition === undefined || definition.autoClose !== true) return { value };
				if (node.autoClose !== undefined) return { value, autoClose: copyJson(node.autoClose) as AutoCloseFact };
				const agentId = node.execution.kind === "external" ? node.execution.chatId : undefined;
				const skipped: AutoCloseFact | undefined = node.execution.kind === "native"
					? { status: "skipped", reason: "native child dispatch has no execution Agent" }
					: agentId === undefined ? { status: "skipped", reason: "dispatch has no Agent identity" } : undefined;
				if (skipped !== undefined) { node.autoClose = skipped; return { value, autoClose: skipped }; }
				if (!closeNode) {
					const failed: AutoCloseFact = { status: "failed", code: "auto-close-unavailable", message: "No host close adapter configured" };
					node.autoClose = failed;
					return { value, autoClose: failed };
				}
				// The intent is recorded with the completion fact, so a replay after a crash
				// records uncertainty instead of closing the same execution twice.
				node.autoClose = { status: "closing" };
				return { value, close: { callId: call.id, nodeId: args.nodeId, attemptId: node.attemptId, kind: node.execution.kind, agentId } };
			}, callContext);
			if (args.action !== "complete") return result(outcome.value);
			const autoClose = outcome.autoClose ?? await closeCompleted(outcome.close, api, callContext);
			return result(autoClose === undefined || !record(outcome.value) ? outcome.value : { ...outcome.value, autoClose });
		}
		const outcome = await api.commit(async tx => {
			const state = await tx.doc(document);
			switch (command.tool) {
				case "approve": return result(approve(state, api));
				case "report": return result(await report(tx, state, nativeOwner(state, api.conversationId), { ...command.args, reportId: `report:${api.taskId}` }));
				case "collect": {
					const taken = collect(state, api);
					return taken instanceof ParkCollect ? taken : result(taken);
				}
			}
		}, callContext);
		if (outcome instanceof ParkCollect) throw outcome;
		return outcome;
	}

	async function approvalPending(tx: Tx, state: WorkflowData, approval: WorkflowApproval): Promise<boolean> {
		if (approval.status !== "pending") return false;
		const task = await tx.task(approval.taskId as TaskId);
		const checkpoint = task?.state.checkpoint;
		return task !== undefined && task.kind === sdk.ToolTask.definition.name && task.conversationId === approval.conversationId
			&& !task.abortRequested && record(checkpoint) && checkpoint.phase === "call" && approvalStillApplies(state, approval);
	}

	const beforeTool: ToolHooks["beforeTool"] = async (call, api, callContext) => {
		if (call.name !== "chief_delegate" && call.name !== "approve") return;
		const tool = call.name;
		const id = approvalId(api.taskId);
		try {
			let chiefProposal: ApprovalOperation | undefined;
			if (tool === "chief_delegate") {
				const state = await readState(callContext);
				if (!own(state.approvals, id)) {
					const args = parseDelegate(call.arguments);
					requireChief(state, api.conversationId);
					chiefProposal = await prepareChiefDelegation(args);
				}
			}
			const status = await activeHarness().commit(async tx => {
				const state = await tx.doc(document);
				const request = own(state.approvals, id);
				if (request) {
					if (!matchesApprovalCall(request, tool, call.arguments, api)
						|| (request.status === "pending" && !await approvalPending(tx, state, request))) return refuse("Approval no longer applies");
					return request.status;
				}
				const operation = tool === "chief_delegate" ? chiefProposal : nodeApprovalOperation(state, api.conversationId, call.arguments);
				if (operation === undefined) return undefined;
				state.approvals[id] = { ...operation, id, taskId: api.taskId, conversationId: api.conversationId, status: "pending" };
				return "pending";
			}, callContext);
			if (status === undefined || status === "approved") return;
			if (status === "pending") return { sleep: { signals: [answer.key(id)] } };
			if (status === "refused") return { block: "Operator refused this operation" };
			return { block: "Approval no longer applies" };
		} catch (error) {
			if (error instanceof WorkflowRefusal) return { block: error.message };
			throw error;
		}
	};

	const afterTool: ToolHooks["afterTool"] = async (call, _result, api, callContext) => {
		if (call.name !== "chief_delegate" && call.name !== "approve") return undefined;
		await activeHarness().commit(async tx => {
			const approval = own((await tx.doc(document)).approvals, approvalId(api.taskId));
			if (approval?.status === "pending") approval.status = "closed";
		}, callContext);
		return undefined;
	};

	const cancelTool = async (name: string, _args: unknown, api: ToolExecutionApi, callContext: Context): Promise<void> => {
		if (name !== "collect") return;
		await api.commit(async tx => {
			const call = managerOf(await tx.doc(document), api.conversationId);
			if (call.waiter?.taskId === api.taskId) call.waiter = null;
		}, callContext);
	};

	const tools = { chief: chiefTools(invoke), manager: managerTools(invoke), node: nodeTools(invoke) };
	const hook = sdk.hook(sdk.ToolTask, { beforeTool, afterTool });
	const binding = { executeTool: bridge, replay: "safe" as const,
		prepareTool(name: string, args: unknown) { parseWorkflowCommand(name, args); } };
	const chiefExtension = deployment.bind(tools.chief.definition, { ...binding, implementation: tools.chief.implementation, hooks: [hook], tasks: [lifetime, externalLaunch, scriptLaunch, scriptDelivery] });
	const managerExtension = deployment.bind(tools.manager.definition, { ...binding, implementation: tools.manager.implementation, cancelTool });
	const nodeExtension = deployment.bind(tools.node.definition, { ...binding, implementation: tools.node.implementation, hooks: [hook] });

	return {
		async open(storage, openOptions) {
			const opened = await deployment.open(storage, openOptions);
			try {
				await opened.commit(async tx => {
					const state = await tx.doc(document);
					if (state.deployment == null) {
						if (await tx.conversation(sdk.ROOT_CONVERSATION_ID)) throw new Error("Storage already contains an incompatible root");
						state.deployment = fixed;
					} else if (!sameConfig(state.deployment, fixed)) throw new Error("Stored workflow deployment differs from the requested deployment");
				}, context);
			} catch (error) {
				await opened.close(context);
				throw error;
			}
			harness = opened;
			return opened;
		},
		async openChief() {
			const chief = await activeHarness().root(context, { agent: { model: fixed.model, extensions: [chiefExtension] },
				init: async (tx, id) => { (await tx.doc(document)).roles[String(id)] = { origin: "root" }; } });
			requireChief(await readState(context), chief.id);
			return chief;
		},
		async openMap(input) {
			const { launchId, map, request, instructions, thinkingLevel } = input;
			if (!text(launchId) || ["__proto__", "constructor", "prototype"].includes(launchId) || typeof request !== "string"
				|| (instructions !== undefined && typeof instructions !== "string")
				|| (thinkingLevel !== undefined && !["off", "minimal", "low", "medium", "high", "xhigh"].includes(thinkingLevel))) {
				throw new TypeError("Expected a scheduler launch identity, request and manager configuration");
			}
			const definition = copyJson(input.definition, { omitUndefinedProperties: true });
			validateDefinition(map, definition);
			const parameters = input.parameters === undefined ? undefined : copyJson(input.parameters);
			if (parameters !== undefined && !record(parameters)) throw new TypeError("Expected a Map parameter object");
			const files = input.files === undefined ? undefined : copyJson(input.files);
			if (files !== undefined && !fileBindings(files)) throw new TypeError("Expected Map file bindings");
			const origin: MapInvocation["origin"] = { kind: "scheduler", launchId,
				...(instructions === undefined ? {} : { instructions }), ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
			const invocation: Invocation = { map, definition, request, origin,
				...(parameters === undefined || Object.keys(parameters).length === 0 ? {} : { parameters }),
				...(files === undefined || files.length === 0 ? {} : { files }) };
			const runtime = activeHarness();
			const anchor = await runtime.root(context, { agent: { model: fixed.model, extensions: [] } });
			return runtime.commit(async tx => {
				const state = await tx.doc(document);
				if (own(state.roles, String(anchor.id))) return refuse("Scheduler launch cannot use a chief deployment");
				const existing = own(state.launches, launchId);
				if (existing) {
					const call = state.calls[existing.callId];
					if (!sameConfig(invocation, { map: call.map, definition: call.definition, request: call.request, origin: call.origin,
						...(call.parameters === undefined ? {} : { parameters: call.parameters }),
						...(call.files === undefined ? {} : { files: call.files }) })) {
						return refuse("Scheduler launch identity already has different input");
					}
					return copyJson(existing) as MapLaunchReceipt;
				}
				const callId = `scheduler:${launchId}`;
				const manager = await spawn(tx, state, callId, { ownership: { kind: "conversation" }, conversationId: anchor.id, background: true }, { invocation }, origin);
				const receipt = { launchId, callId, conversationId: manager.conversationId, anchorConversationId: anchor.id };
				state.launches[launchId] = receipt;
				return copyJson(receipt) as MapLaunchReceipt;
			}, context);
		},
		async mapLaunch(launchId) {
			const receipt = own((await readState(context)).launches, launchId);
			return receipt ? copyJson(receipt) as MapLaunchReceipt : null;
		},
		async snapshot() {
			const { calls, roles, approvals } = await readState(context);
			const snapshot = copyJson({ calls, roles, approvals }) as WorkflowSnapshot<Partial<StoredLaunch>>;
			for (const call of Object.values(snapshot.calls)) {
				for (const node of Object.values(call.nodes)) node.execution = agentExecution(node.execution);
			}
			return snapshot;
		},
		async nodeContext(agentId) {
			const owner = externalOwner(await readState(context), agentId);
			if (!owner) return null;
			const { ref, node, definition } = owner;
			return { runId: ref.callId, nodeId: ref.nodeId, executionId: ref.attemptId, autoApproved: definition.approval === "auto",
				approved: node.approved !== null, approvalSource: node.approved };
		},
		async approveNode(agentId, executionId, source) {
			return activeHarness().commit(async tx => {
				const owner = externalOwner(await tx.doc(document), agentId);
				if (!owner || owner.ref.attemptId !== executionId || owner.parent.status !== "active" || owner.node.decision !== "pending") {
					return refuse("Not an active external node execution");
				}
				if (source !== owner.definition.approval) return refuse("Approval source does not match the frozen node policy");
				return markApproved(owner.node, source);
			}, context);
		},
		async reportNode(agentId, input) {
			const args = parseExternalReport(input);
			return activeHarness().commit(async tx => {
				const state = await tx.doc(document);
				const owner = externalOwner(state, agentId) ?? refuse("No matching external node execution");
				return report(tx, state, owner, args);
			}, context);
		},
		async receiveChiefReport({ reportId, report }) {
			if (!isChiefReport(report) || report.id !== reportId) return refuse("Invalid chief report or mismatched report ID");
			const runtime = activeHarness();
			const chief = await runtime.conversation(sdk.ROOT_CONVERSATION_ID, context);
			if (!chief) return refuse("Not chief");
			const key = `chief-report:${reportId}`;
			return runtime.commit(async tx => {
				const state = await tx.doc(document);
				requireChief(state, chief.id);
				if (own(state.chiefReports, key)) return { received: true as const, process: false };
				await chief.admit(tx, { type: "input", requestId: key, content: `Chief report\nReport: ${reportId}\n\n${JSON.stringify(report)}` });
				state.chiefReports[key] = true;
				return { received: true as const, process: true };
			}, context);
		},
		async pendingApprovals() {
			return activeHarness().commit(async tx => {
				const state = await tx.doc(document);
				const pending: PendingApproval[] = [];
				for (const approval of Object.values(state.approvals)) {
					if (await approvalPending(tx, state, approval)) pending.push(copyJson(approval) as PendingApproval);
				}
				return pending;
			}, context);
		},
		async answerApproval(id, approved, parameters) {
			if (!text(id) || typeof approved !== "boolean") throw new TypeError("Expected an approval ID and a boolean answer");
			if (parameters !== undefined && !record(parameters)) throw new TypeError("Expected a Map parameter object");
			const runtime = activeHarness();
			let chiefAuthorized = !authorizeChief;
			if (authorizeChief) {
				const approval = own((await readState(context)).approvals, id);
				if (approval?.tool === "chief_delegate" && approval.status === "pending") {
					try { await authorizeChief(); chiefAuthorized = true; }
					catch { chiefAuthorized = false; }
				}
			}
			return runtime.commit(async tx => {
				const state = await tx.doc(document);
				const approval = own(state.approvals, id);
				if (!approval) return false;
				const decision = approved ? "approved" : "refused";
				if (approval.status !== "pending") return approval.status === decision;
				if (approval.tool === "chief_delegate") {
					if (!chiefAuthorized) return false;
				} else if (parameters !== undefined) {
					throw new ParameterRefusal("Only a Map approval accepts parameters");
				}
				if (!await approvalPending(tx, state, approval)) return false;
				if (approval.tool === "chief_delegate" && parameters !== undefined) {
					if (approval.plan.kind !== "map") throw new ParameterRefusal("Only a Map approval accepts parameters");
					const errors = parameterErrors(approval.plan.inputs, parameters);
					if (errors.length) throw new ParameterRefusal(errors.join("\n"));
					approval.plan.parameters = copyJson(parameters) as JsonObject;
				}
				const sent = await tx.signal(approval.taskId as TaskId, answer, id, approved);
				if (sent !== "delivered") return false;
				approval.status = decision;
				return true;
			}, context);
		},
	};
}
