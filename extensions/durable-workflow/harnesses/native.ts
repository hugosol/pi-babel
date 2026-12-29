import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { Conversation, ConversationId, Extension, Harness, HookApi, Storage, TaskId, TaskOptions, ToolExecutionApi, ToolHooks, ToolPark, Tx } from "@earendil-works/pi-durable";
import { createPiDurableDeployment } from "../../../adapters/pi-durable";
import type { DurableOpenOptions, DurableSDK, DurableToolBridge } from "../../../adapters/pi-durable";
import type { ToolExecutionDelivery } from "../../../framework/interface/tool";
import { approvalRequest, completeExecution, deliverOnce, missingOutputs, reportOutputs, submitReport, WorkflowRefusal, type Execution } from "../../workflow-agent/common/delivery";
import { occupied, only, own, parameterErrors, record, refuse, sameConfig, text, validateDefinition } from "../shared-logic/model";
import type { ApprovalOperation, AutoCloseFact, ChiefDelegationPlan, Collection, DelegationDecision, DelegationSelection, RecordedDecision, FileBinding, FrozenMapDefinition, JsonObject, MapDefinition, MapInvocation, MapInput, NodeDefinition, NodeDispatch, OutputBinding, ParentNode, PendingApproval, WorkflowApproval, WorkflowModel, WorkflowReport, WorkflowSnapshot, WorkflowThinking } from "../shared-logic/model";
import { parseDelegate, parseEmpty, parseExternalReport, parseWorkflowCommand, result, WORKFLOW_EXTENSION_IDS, WORKFLOW_TOOL_NAMES } from "../shared-logic/tools";
import { chiefTools } from "../shared-logic/chief";
import { managerTools } from "../shared-logic/manager";
import { nodeTools } from "../shared-logic/node";
import type { ReportArguments, RunArguments, SubmittedReport, WorkflowCommand } from "../shared-logic/tools";
import { isChiefReport } from "../../workflow-agent/common/chief-report";
import type { ChiefDefinitionsArguments, ChiefDelegateArguments } from "../../workflow-agent/common/chief-tool-contract";

export type { ChiefDefinitionsArguments, ChiefDelegateArguments } from "../../workflow-agent/common/chief-tool-contract";
export type { ChiefDelegationPlan, Collection, FileBinding, MapDefinition, MapInvocation, NodeDefinition, NodeDispatch, OutputBinding, ParentNode, PendingApproval, WorkflowApproval, WorkflowModel, WorkflowReport, WorkflowRole, WorkflowSnapshot, WorkflowThinking } from "../shared-logic/model";

export type PrepareFilesInput = {
	callId: string;
	dockId?: string;
	variables: MapDefinition["variables"];
	inputBindings: MapDefinition["inputBindings"];
	files?: FileBinding[];
	parameters?: Record<string, string>;
};
export type ResolveNodeInput = {
	parent: ParentNode;
	map: string;
	target: JsonObject;
	request: string;
	files: FileBinding[];
	dockId?: string;
};
export type ResolvedNode = { kind: "map"; map: string; dockId?: string; cwd?: string;
	model?: WorkflowModel; instructions?: string; thinkingLevel?: WorkflowThinking }
	| { kind: "external"; input: JsonObject } | { kind: "script"; input: JsonObject } | { kind: "end"; input: JsonObject };
export type LaunchNodeInput = { parent: ParentNode; input: JsonObject; request: string; expectedOutputs: readonly string[]; end?: true };
export type LaunchNodeSubmit = LaunchNodeInput & { agentId: string };
export type ScriptLaunchReceipt = { pid: number };
export type ScriptResult = ReportArguments;
export type ExternalNodeReport = Omit<ReportArguments, "outputs"> & { reportId: string; outputs?: OutputBinding[] };
type ApprovalSource = NodeDefinition["approval"];
type LaunchReceipt = { agentId: string };
type ApprovalReceipt = { approved: true; executionId: string; approvalSource: ApprovalSource };
type ReportReceipt = { saved: true; reportId: string; received: string[]; missing: string[] };
export type NodeContext = {
	runId: string;
	nodeId: string;
	executionId: string;
	autoApproved: boolean;
	approved: boolean;
	approvalSource: ApprovalSource | null;
};

type ChiefApproval = Extract<WorkflowApproval, { tool: "chief_delegate" }>;
type DelegationReview = { original: JsonObject; selection: DelegationSelection; digest: string };
type ReviewedPlan = ChiefDelegationPlan & { digest: string; adopted: JsonObject };

export type NativeWorkflowOptions = {
	readonly loadMap: (name: string) => Promise<MapDefinition>;
	readonly prepareFiles: (input: PrepareFilesInput) => Promise<FileBinding[]>;
	readonly checkFiles: (input: { files: FileBinding[]; unique: boolean }) => Promise<void>;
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
	readonly operator?: {
		proposal: (message: string) => JsonObject | undefined;
		review: (input: { args: ChiefDelegateArguments; original: JsonObject; selection: DelegationSelection }) => Promise<ReviewedPlan>;
	};
	readonly launchTask?: (input: { delegationId: string; args: ChiefDelegateArguments; review?: DelegationReview }) => Promise<{ launchId: string; stage: string; agentId?: string; [key: string]: unknown }>;
	readonly readChiefReport?: (input: { id: string }) => Promise<unknown>;
	readonly model: WorkflowModel;
	readonly baseExtensions?: readonly Extension[];
};

export type OpenMapInput = {
	launchId: string;
	map: string;
	definition: MapDefinition;
	request: string;
	parameters?: Record<string, string>;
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
	decideDelegation(id: string, decision: DelegationDecision): Promise<boolean>;
	delegationReceipt(id: string, requestId: string): Promise<boolean | null>;
	nodeContext(agentId: string): Promise<NodeContext | null>;
	approveNode(agentId: string, executionId: string, source: ApprovalSource): Promise<ApprovalReceipt>;
	reportNode(agentId: string, report: ExternalNodeReport): Promise<ReportReceipt>;
	/** Records the host's manual submission result. Never sends input or starts an Agent. */
	recordEndInput(input: { parent: ParentNode; agentId: string; retryId: string; failure?: NodeDispatch["inputFailure"] }): Promise<{ conversationId: number; changed: boolean }>;
	receiveChiefReport(input: { reportId: string; report: unknown }): Promise<{ received: true; process: boolean }>;
};

type CollectReceipt = Omit<Collection, "reports"> & { from: number; through: number };

type TaskLaunch = { status: "starting" }
	| { status: "started"; receipt: JsonObject }
	| { status: "unconfirmed"; message: string };
type WorkflowData = WorkflowSnapshot & {
	deployment: { version: 6; model: WorkflowModel; baseExtensions: string[] } | null;
	collections: Record<string, CollectReceipt>;
	inputReceipts: Record<string, true>;
	launches: Record<string, MapLaunchReceipt>;
	taskLaunches: Record<string, TaskLaunch>;
	chiefReports: Record<string, true>;
};
type NodeOwner = { ref: ParentNode; parent: MapInvocation; node: NodeDispatch; definition: NodeDefinition };
type Invocation = Pick<MapInvocation, "map" | "definition" | "request" | "origin" | "parameters" | "files">;
type PreparedDelegation = Extract<ChiefDelegationPlan, { kind: "task" }>
	| (Extract<ChiefDelegationPlan, { kind: "map" }> & { definition: FrozenMapDefinition; dockId: string });

function fileBindings(value: unknown): value is FileBinding[] {
	return Array.isArray(value) && value.every(item => record(item)
		&& Object.keys(item).every(key => key === "id" || key === "path" || key === "dockId")
		&& text(item.id) && text(item.path) && (item.dockId === undefined || text(item.dockId)));
}

function requireMigratedDocks(state: WorkflowSnapshot) {
	function unmigrated(value: object) {
		return "zoneId" in value;
	}
	for (const id in state.calls) {
		const { origin, files } = state.calls[id];
		if (unmigrated(origin) || files?.some(unmigrated)) throw new Error(`Migrate the stored Dock bindings for Map call ${id} before opening this workflow`);
	}
	for (const id in state.approvals) {
		const approval = state.approvals[id];
		if (approval.tool === "chief_delegate" && (unmigrated(approval.args) || unmigrated(approval.plan) || approval.args.materials.some(unmigrated))) {
			throw new Error(`Migrate the stored Dock bindings for approval ${id} before opening this workflow`);
		}
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function endInputFailure(message: string, retryId: unknown) {
	return text(retryId) ? { message, retryId } : { message };
}

function completeEndInput(call: MapInvocation, nodeId: string) {
	const completed: NodeDispatch = { ...call.nodes[nodeId], decision: "completed", reason: "End node input submission confirmed" };
	delete completed.inputFailure;
	call.nodes[nodeId] = completed;
}

class ParameterRefusal extends Error {
	readonly code = "durable-parameter-invalid";
}

function invalidDecision(message: string): never {
	throw Object.assign(new Error(message), { code: "console-parameter-invalid" });
}

function staleDecision(): never {
	throw Object.assign(new Error("Delegation approval is no longer current or conflicts with a recorded decision"), { code: "launch-preview-stale" });
}

function decisionTarget(state: WorkflowSnapshot, id: string, decision: DelegationDecision): ChiefApproval {
	const approval = own(state.approvals, id);
	if (approval?.tool !== "chief_delegate") return staleDecision();
	const saved = approval.decision;
	if (saved) {
		if (saved.requestId !== decision.requestId) return staleDecision();
		if (decision.approved) {
			if (!saved.approved || !sameConfig(saved.selection, decision.selection)) return staleDecision();
		} else if (saved.approved || saved.feedback !== decision.feedback) return staleDecision();
	} else if (approval.status !== "pending") return staleDecision();
	return approval;
}

class ParkCollect {
	constructor(readonly park: ToolPark) {}
}

function managerOf(state: Readonly<WorkflowData>, conversationId: ConversationId): MapInvocation {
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
			if ((execution.kind === "external" || execution.kind === "end") && execution.agentId === agentId) {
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

function nodeExecution({ node, definition }: NodeOwner): Execution {
	return { executionId: node.attemptId, autoApproved: definition.approval === "auto", approvalSource: node.approved };
}

function nodeApprovalOperation(state: Readonly<WorkflowData>, conversationId: ConversationId, raw: unknown): ApprovalOperation | undefined {
	const args = parseEmpty(raw);
	const owner = requireApprovalTarget(state, conversationId);
	const { ref } = owner;
	if (approvalRequest(nodeExecution(owner))?.source !== "manual") return undefined;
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

function filesForNode(call: MapInvocation, node: NodeDefinition) {
	const files: FileBinding[] = [];
	const missing: string[] = [];
	for (const [id, variable] of Object.entries(node.inputBindings)) {
		const file = call.bindings.find(file => file.id === variable);
		if (file) files.push({ ...file, id });
		else {
			const input = call.definition.inputs.find(input => call.definition.inputBindings[input.id] === variable);
			if (!input || input.required) missing.push(`${id} (${input?.id ?? variable})`);
		}
	}
	return { files, missing };
}

function handoffRequest(call: MapInvocation, node: NodeDefinition, request: string) {
	if (!node.outputs.length) return request;
	const items = node.outputs.map(id => {
		const description = call.definition.variables.find(variable => variable.id === node.outputBindings[id])?.description;
		return `- \x60${id}\x60${description ? `：${description}` : ""}`;
	});
	return [request, "请通过 report 提交下列文件的本地绝对路径：\n" + items.join("\n")].filter(Boolean).join("\n\n");
}

function nodeRequest(parent: MapInvocation, nodeId: string, node: NodeDefinition) {
	return node.request ?? `Execute node ${nodeId} of the ${parent.map} Map for the parent request.`;
}

function workForNode(parent: MapInvocation, nodeId: string, child?: MapInvocation) {
	const node = parent.definition.nodes[nodeId];
	return { role: child === undefined ? "node" : "manager and node", nodeId,
		request: child?.request ?? handoffRequest(parent, node, nodeRequest(parent, nodeId, node)),
		parentMap: parent.map, parentRequest: parent.request, approval: node.approval, expectedOutputs: node.outputs,
		files: parent.nodes[nodeId].files, ...(child === undefined ? {} : { map: child.map, definition: child.definition, bindings: child.bindings }) };
}

function mapReport(call: MapInvocation, outputs: OutputBinding[], requested: string[]) {
	return { callId: call.id, map: call.map, request: call.request, outputs: outputs.filter(file => requested.includes(file.id)),
		reports: Object.entries(call.nodes).flatMap(([nodeId, node]) => node.latestReportIndex === undefined ? []
			: [{ nodeId, body: call.reports[node.latestReportIndex]!.body }]) };
}

function reportReceipt(report: WorkflowReport): ReportReceipt {
	return { saved: true, reportId: report.id, received: report.canComplete ? report.outputs.map(file => file.id) : [], missing: [...report.missing] };
}

function managerStatus(call: MapInvocation) {
	const { definition } = call;
	return {
		id: call.id, map: call.map, status: call.status, occupied: occupied(call), limit: definition.limit, outputs: call.outputs, bindings: call.bindings,
		nodes: Object.fromEntries(Object.entries(definition.nodes).map(([id, node]) => {
			const dispatch = own(call.nodes, id);
			if (dispatch) {
				if (dispatch.inputFailure) return [id, { ...dispatch, inputFailure: { message: dispatch.inputFailure.message } }];
				const report = dispatch.latestReportIndex === undefined ? undefined : call.reports[dispatch.latestReportIndex];
				return [id, report === undefined ? dispatch : { ...dispatch, latestReport: report }];
			}
			const dependsOn = node.dependsOn ?? [];
			const { missing } = filesForNode(call, node);
			return [id, { decision: "undispatched", dependsOn, missing, ready: !missing.length && dependsOn.every(id => own(call.nodes, id)?.decision === "completed") }];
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
	const fixed = { version: 6 as const, model: { provider: options.model.provider, modelId: options.model.modelId }, baseExtensions: base.map(extension => extension.name) };
	const { loadMap, resolveNode, startNode, submitNode, closeNode, launchScript, awaitScript, chiefDefinitions, prepareDelegation, authorizeChief, operator, launchTask, readChiefReport } = options;
	if (operator && !authorizeChief) throw new Error("Operator decisions require a chief authority check");
	const changed = sdk.defineSignal({ name: "durable-workflow.reports", version: 1, schema: { type: "boolean" } });
	const answer = sdk.defineSignal({ name: "durable-workflow.approval", version: 1, schema: { type: "boolean" } });
	const ended = sdk.defineSignal({ name: "durable-workflow.ended", version: 1, schema: { type: "boolean" } });
	const document = sdk.defineDoc<WorkflowData>({ kind: "durable-workflow.state", version: 1, scope: "session",
		initial: () => ({ deployment: null, calls: {}, roles: {}, approvals: {}, collections: {}, inputReceipts: {}, launches: {}, taskLaunches: {}, chiefReports: {} }),
		checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64 });
	type ExternalLaunch = { phase: "start" } | ({ phase: "submit" } & LaunchReceipt);
	const externalLaunch = sdk.defineTask<LaunchNodeInput, ExternalLaunch, LaunchReceipt>({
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
					node.execution = { kind: task.input.end ? "end" : "external", agentId };
					return { status: "running", checkpoint: { phase: "submit", agentId } };
				}, callContext);
			},
			async submit(task, runtime, callContext) {
				const { parent } = task.input;
				const { agentId } = task.state.checkpoint;
				try {
					if (!submitNode) return refuse("No external node launcher configured");
					await submitNode({ ...task.input, agentId });
				} catch (error) {
					const message = errorMessage(error);
					await runtime.commit(async tx => {
						if (task.input.end) {
							const state = await tx.doc(document);
							const retryId = error instanceof Error && "retryId" in error ? error.retryId : undefined;
							state.calls[parent.callId].nodes[parent.nodeId].inputFailure = endInputFailure(message, retryId);
						}
						return { status: "terminal", outcome: { status: "failed", error: { message } } };
					}, callContext);
					return;
				}
				await runtime.commit(async tx => {
					if (task.input.end) completeEndInput((await tx.doc(document)).calls[parent.callId], parent.nodeId);
					return { status: "terminal", outcome: { status: "completed", result: { agentId } } };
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
				let args: SubmittedReport;
				try {
					if (!awaitScript) return refuse("No Script Behavior result adapter configured");
					const receipt = await awaitWithContext(awaitScript({ parent }), callContext);
					if (!record(receipt)) return refuse("Invalid Script Behavior result");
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
					if (!launchScript) return refuse("No Script Behavior launcher configured");
					// On replay the host must return the receipt for this attempt without starting another process.
					const receipt = await awaitWithContext(launchScript(task.input), callContext);
					if (!record(receipt) || !Number.isSafeInteger(receipt.pid) || receipt.pid <= 0) return refuse("Expected a positive Script Behavior PID");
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
					const { map, request, definition, conversationId: manager, bindings, files } = state.calls[id];
					conversationId = manager;
					work = { role: "manager", map, request, definition, bindings,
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
						if (call.status !== "finished") return refuse("Cannot return an unfinished Map");
						// A previously finished v5 invocation can still have its original result admission pending.
						const report = call.delivery?.report ?? mapReport(call, call.outputs, origin.outputIds);
						await chief.admit(tx, { type: "input", requestId: call.delivery?.reportId ?? `result:${input.id}`,
							content: `Workflow result:\n${JSON.stringify(report)}` });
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

	async function checkFiles(files: FileBinding[], unique: boolean) {
		if (!files.length) return;
		try { await options.checkFiles({ files, unique }); }
		catch (error) { return refuse(errorMessage(error)); }
	}

	async function prepareFiles(callId: string, work: Invocation) {
		const { definition, files, parameters, origin } = work;
		const errors = parameterErrors(definition.inputs, parameters ?? {});
		if (errors.length) return refuse(errors.join("\n"));
		for (const { id } of files ?? []) {
			const input = definition.inputs.find(input => input.id === id);
			if (!input) return refuse(`input-undeclared: ${id}`);
			if (origin.kind !== "parent" && input.mode !== "file") return refuse(`Expected text for input ${id}`);
		}
		const dockId = origin.kind === "scheduler" ? undefined : origin.dockId;
		try {
			const bindings = await options.prepareFiles({ callId, variables: definition.variables, inputBindings: definition.inputBindings,
				...(dockId === undefined ? {} : { dockId }), ...(files === undefined ? {} : { files }),
				...(parameters === undefined ? {} : { parameters }) });
			if (!fileBindings(bindings)) return refuse("Expected prepared Map file bindings");
			return bindings;
		} catch (error) { return refuse(errorMessage(error)); }
	}

	async function bindFiles(call: MapInvocation, additions: FileBinding[]) {
		if (!additions.length) return;
		const ids = new Set(call.bindings.map(binding => binding.id));
		for (const file of additions) {
			if (ids.has(file.id)) return refuse(`file-binding-conflict: variable ${file.id} is already bound`);
			ids.add(file.id);
		}
		const bindings = call.bindings.concat(additions);
		await checkFiles(bindings, true);
		call.bindings = bindings;
	}

	async function spawn(tx: Tx, state: WorkflowData, id: string, owner: TaskOptions,
		work: { parent: ParentNode; invocation?: Invocation } | { parent?: never; invocation: Invocation },
		manager?: { instructions?: string; thinkingLevel?: WorkflowThinking; cwd?: string; model?: WorkflowModel }) {
		const { parent, invocation } = work;
		const bindings = invocation === undefined ? [] : await prepareFiles(id, invocation);
		const taskId = await tx.createTask(lifetime, { id, ...(parent === undefined ? {} : { parent }) }, owner);
		const { id: conversationId } = await tx.createConversation({ ownership: { kind: "task", taskId } });
		const selected = invocation === undefined ? [...base, nodeExtension] : parent === undefined
			? [managerExtension] : [managerExtension, nodeExtension];
		await sdk.configure(tx, conversationId, { model: manager?.model ?? fixed.model, extensions: selected,
			instructions: manager?.instructions, thinkingLevel: manager?.thinkingLevel, cwd: manager?.cwd });
		state.roles[String(conversationId)] = invocation === undefined ? { parent: work.parent! }
			: { manages: id, ...(parent === undefined ? {} : { parent }) };
		if (invocation !== undefined) {
			state.calls[id] = { id, ...invocation, bindings, taskId, conversationId, status: "active",
				nodes: {}, reports: [], checked: 0, waiter: null, outputs: [] };
		}
		return { taskId, conversationId };
	}

	async function prepareDelegationPlan(args: ChiefDelegateArguments): Promise<PreparedDelegation> {
		if (!prepareDelegation) return refuse("No chief delegation adapter configured");
		return validateDelegationPlan(await prepareDelegation(args), args);
	}

	function validateDelegationPlan(plan: ChiefDelegationPlan, args?: ChiefDelegateArguments): PreparedDelegation {
		if (!record(plan) || !text(plan.title) || !text(plan.message)) {
			return refuse("Invalid chief delegation preview");
		}
		if (plan.kind === "task") {
			if (args?.parameters !== undefined) return refuse("Task delegations do not accept parameters");
			if (!launchTask) return refuse("No chief Task launcher configured");
			return { kind: "task", title: plan.title, message: plan.message };
		}
		if (plan.kind !== "map") return refuse("Invalid chief Map preview");
		const dockId = args?.dockId ?? plan.dockId;
		if (!text(plan.map) || (args ? !text(plan.request) : typeof plan.request !== "string") || !text(dockId)
			|| (plan.dockId !== undefined && plan.dockId !== dockId)
			|| (plan.managerTaskId === undefined ? args?.managerTaskId === undefined : !text(plan.managerTaskId) || (args?.managerTaskId !== undefined && plan.managerTaskId !== args.managerTaskId))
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
		const errors = parameterErrors(definition.inputs, parameters ?? {});
		if (errors.length) return refuse(errors.join("\n"));
		return { kind: "map", title: plan.title, message: plan.message, map, request, definition, dockId,
			...(managerTaskId === undefined ? {} : { managerTaskId }),
			...(parameters === undefined || Object.keys(parameters).length === 0 ? {} : { parameters: copyJson(parameters) as Record<string, string> }),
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
				...(args.dockId === undefined && { dockId: plan.dockId }),
				...(args.managerTaskId === undefined && { managerTaskId: plan.managerTaskId }),
				...(inputs.length === 0 ? {} : { inputs: copyJson(inputs) as MapInput[] }),
				...(plan.parameters === undefined ? {} : { parameters: plan.parameters }) } };
		} catch (error) {
			const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
			return refuse(`${code === "needs-input" ? "needs-input: " : ""}Cannot prepare chief delegation: ${errorMessage(error)}`);
		}
	}

	async function reviewDelegation(approval: ChiefApproval, original: JsonObject, selection: DelegationSelection) {
		if (!operator || selection.kind !== approval.plan.kind || original.kind !== selection.kind || original.behaviorId !== approval.args.behaviorId) {
			return invalidDecision("Expected a selection for the proposed Behavior delegation");
		}
		if ("autoComplete" in selection && (selection.kind !== "task" || typeof selection.autoComplete !== "boolean")) {
			return invalidDecision("Only a Task selection accepts a boolean autoComplete");
		}
		const target = selection.kind === "map" ? "mapFile" : "taskId";
		const selected = selection.kind === "map" ? selection.mapFile : selection.taskId;
		if (!text(selected)) return invalidDecision("Missing delegation target");
		if (selected !== original[target]) return staleDecision();
		const plan = await operator.review({ args: approval.args, original, selection });
		if (!text(plan.digest) || !record(plan.adopted) || plan.kind !== selection.kind
			|| plan.adopted[target] !== original[target] || (plan.kind === "map" && plan.map !== original.mapFile)) return staleDecision();
		if (selection.kind === "task" && (plan.adopted.autoComplete ?? false) !== (selection.autoComplete ?? false)) return staleDecision();
		return { prepared: validateDelegationPlan(plan), digest: plan.digest, adopted: plan.adopted };
	}

	async function delegate(args: ChiefDelegateArguments, api: ToolExecutionApi, callContext: Context) {
		const state = (await api.snapshot(document, callContext))!;
		requireChief(state, api.conversationId);
		const approval = requireGrant(state, "chief_delegate", args, api);
		if (approval.tool !== "chief_delegate") return refuse("No applicable chief approval");
		const { plan, decision } = approval;
		const original = operator?.proposal(plan.message);
		if ((decision || original) && (!original || !decision?.approved)) return refuse("Missing operator review for this delegation");
		const review = decision?.approved && original ? { original, selection: decision.selection, digest: decision.digest } : undefined;
		const choices: JsonObject = decision?.approved && original ? { adopted: decision.adopted,
			changed: Object.keys(decision.adopted).filter(key => !sameConfig(original[key], decision.adopted[key])) } : {};
		const id = `chief:${api.taskId}`;
		if (plan.kind === "map") {
			const existing = own(state.calls, id);
			if (existing) return { callId: id, conversationId: existing.conversationId, ...choices };
			try { await authorizeChief?.(); }
			catch (error) { return refuse(`Cannot authorize chief Map launch: ${errorMessage(error)}`); }
			let prepared: PreparedDelegation;
			try {
				if (review) {
					const current = await reviewDelegation(approval, review.original, review.selection);
					if (current.digest !== review.digest) return refuse("The approved Map launch has changed. Request a new approval.");
					prepared = current.prepared;
				} else {
					prepared = await prepareDelegationPlan({
						...(plan.dockId === undefined ? {} : { dockId: plan.dockId }),
						...(plan.managerTaskId === undefined ? {} : { managerTaskId: plan.managerTaskId }),
						...args, ...(plan.parameters === undefined ? {} : { parameters: plan.parameters }),
					});
				}
			} catch (error) {
				return refuse(`Cannot prepare chief Map launch: ${errorMessage(error)}`);
			}
			if (prepared.kind !== "map") return refuse("Chief Map delegation target changed");
			return api.commit(async tx => {
				const state = await tx.doc(document);
				const existing = own(state.calls, id);
				if (existing) return { callId: id, conversationId: existing.conversationId, ...choices };
				const { map, definition, request, parameters, files } = prepared;
				const origin = { kind: "chief" as const, conversationId: api.conversationId, dockId: prepared.dockId,
					outputIds: args.output_rule?.map(rule => rule.id) ?? [] };
				const child = await spawn(tx, state, id, { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true },
					{ invocation: { map, definition, request, origin, ...(parameters === undefined ? {} : { parameters }),
						...(files === undefined ? {} : { files }) } }, prepared);
				return { callId: id, conversationId: child.conversationId, ...choices };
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
		if (previous?.status === "started") return { ...previous.receipt, ...choices };
		if (previous) return refuse(previous.status === "unconfirmed" ? previous.message : "Task startup was not confirmed. Check for an existing Agent before another delegation.");
		let launch: Exclude<TaskLaunch, { status: "starting" }>;
		try {
			const receipt = copyJson(await launchTask({ delegationId: id, args: approval.args, ...(review && { review }) }));
			if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt) || !text(receipt.launchId) || !text(receipt.stage)) {
				throw new Error("Launcher did not return a startup receipt with a launch ID and stage");
			}
			launch = { status: "started", receipt };
		} catch (error) {
			launch = { status: "unconfirmed", message: `Task startup was not confirmed: ${errorMessage(error)}. Check for an existing Agent before another delegation.` };
		}
		await api.commit(async tx => { (await tx.doc(document)).taskLaunches[id] = launch; }, callContext);
		return launch.status === "started" ? { ...launch.receipt, ...choices } : refuse(launch.message);
	}

	function dispatchable(call: MapInvocation, nodeId: string, attemptId: string) {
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
		let node: NodeDispatch;
		if (preview.existing) node = preview.existing;
		else {
			const { definition } = preview;
			const { files, missing } = filesForNode(call, definition);
			if (missing.length) return refuse(`input-not-bound: ${missing.join(", ")}`);
			await checkFiles(files, false);
			const request = definition.target !== undefined && definition.request !== undefined
				? `${definition.request}\n\nParent Map request:\n${call.request}` : call.request;
			const dockId = call.origin.kind === "scheduler" ? undefined : call.origin.dockId;
			let target: ResolvedNode | undefined;
			if (definition.map !== undefined) target = { kind: "map", map: definition.map };
			else if (definition.target !== undefined) {
				if (!resolveNode) return refuse("No original node resolver configured");
				try {
					target = await resolveNode({ parent, map: call.map, target: definition.target, request, files,
						...(dockId === undefined ? {} : { dockId }) });
					if (!record(target) || (target.kind === "map"
						? !text(target.map) || (target.dockId !== undefined && !text(target.dockId)) || (target.cwd !== undefined && !text(target.cwd))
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
				for (const id of Object.keys(definition.inputBindings)) {
					if (!own(child.inputBindings, id)) return refuse(`input-undeclared: ${id} in child Map ${target.map}`);
				}
				for (const input of child.inputs) {
					if (input.required && !files.some(file => file.id === input.id)
						&& !child.variables.find(variable => variable.id === child.inputBindings[input.id])?.default) {
						return refuse(`input-not-bound: ${input.id} in child Map ${target.map}`);
					}
				}
				if (definition.outputs.some(output => !child.outputs.includes(output))) return refuse(`Child Map does not declare the outputs of ${call.map}/${nodeId}`);
				const childDock = target.dockId ?? dockId;
				invocation = { map: target.map, definition: child, request: definition.request ?? child.request ?? nodeRequest(call, nodeId, definition),
					origin: { kind: "parent", parent, ...(childDock === undefined ? {} : { dockId: childDock }) },
					files };
			} else if ((target?.kind === "external" || target?.kind === "end") && (!startNode || !submitNode)) return refuse("No external node launcher configured");
			else if (target?.kind === "script") {
				if (definition.approval !== "auto") return refuse("Script Behaviors require automatic approval");
				if (!launchScript || !awaitScript) return refuse("No Script Behavior launch and result adapter configured");
			}
			node = await api.commit(async tx => {
				const state = await tx.doc(document);
				const current = managerOf(state, api.conversationId);
				const existing = dispatchable(current, nodeId, attemptId).existing;
				if (existing) return existing;
				const owner: TaskOptions = { ownership: { kind: "task", taskId: current.taskId as TaskId } };
				let taskId: TaskId;
				let execution: NodeDispatch["execution"];
				if (target?.kind === "external" || target?.kind === "script" || target?.kind === "end") {
					const launch = { parent, input: target.input, expectedOutputs: definition.outputs,
						request: target.kind === "external" ? handoffRequest(call, definition, request) : request,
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
				const saved: NodeDispatch = { attemptId, taskId, execution, approved: null, decision: "pending", collected: false, files, outputs: [] };
				current.nodes[nodeId] = saved;
				return saved;
			}, callContext);
		}
		if (node.execution.kind === "native") return { attemptId, conversationId: node.execution.conversationId };
		if (node.execution.kind === "script") {
			if (node.execution.pid !== undefined) return { attemptId, pid: node.execution.pid };
			const { state: { outcome } } = await api.waitForTask(node.taskId as TaskId<ScriptLaunchReceipt>, callContext);
			if (outcome.status !== "completed") return refuse(outcome.error?.message ?? `Script Behavior launch ${outcome.status}`);
			return { attemptId, pid: outcome.result.pid };
		}
		if (node.execution.agentId !== undefined && (node.execution.kind !== "end" || node.decision === "completed")) {
			return { attemptId, agentId: node.execution.agentId };
		}
		const { state: { outcome } } = await api.waitForTask(node.taskId as TaskId<LaunchReceipt>, callContext);
		if (outcome.status !== "completed") return refuse(outcome.error?.message ?? `Node launch ${outcome.status}`);
		return { attemptId, agentId: outcome.result.agentId };
	}

	async function run(tx: Tx, state: WorkflowData, args: Exclude<RunArguments, { action: "dispatch" }>, api: ToolExecutionApi) {
		const call = managerOf(state, api.conversationId);
		const { definition } = call;
		if (args.action === "status") return managerStatus(call);
		if (args.action === "bind_input") {
			const key = String(api.taskId);
			if (own(state.inputReceipts, key)) return { bound: true, id: args.id };
			if (call.status !== "active") return refuse("Map is not active");
			const variable = own(definition.inputBindings, args.id) ?? refuse(`input-undeclared: ${args.id}`);
			const existing = call.bindings.find(file => file.id === variable);
			if (existing) return refuse(`input-already-bound: ${args.id} (${existing.path})`);
			await bindFiles(call, [{ id: variable, path: args.path }]);
			state.inputReceipts[key] = true;
			return { bound: true, id: args.id };
		}
		if (args.action === "finish") {
			if (call.status === "finished") return { status: call.status, outputs: call.outputs };
			if (Object.keys(definition.nodes).some(id => own(call.nodes, id)?.decision !== "completed")) return refuse("Nodes are not complete");
			const outputs: OutputBinding[] = [];
			for (const id of definition.outputs) {
				const binding = call.bindings.find(file => file.id === definition.outputBindings[id]);
				if (binding) outputs.push({ id, path: binding.path });
			}
			const missing = missingOutputs(outputs, definition.outputs);
			if (missing.length) return refuse(`map-outputs-incomplete: ${missing.join(", ")}`);
			await checkFiles(outputs, false);
			const finished: MapInvocation = { ...call, status: "finished", outputs };
			if (call.origin.kind === "chief") {
				const required = call.origin.outputIds;
				const { result, completion } = await deliverOnce({ kind: "map", executionId: call.id, async save(executionId) {
					const report = mapReport(call, outputs, required);
					reportOutputs({ kind: "single", required }, report.outputs);
					return { result: { reportId: `result:${executionId}`, report }, saved: { canComplete: true, missing: [] } };
				} });
				finished.delivery = { ...result, ...completion! };
			}
			state.calls[call.id] = finished;
			if (call.waiter) await tx.signal(call.waiter.taskId as TaskId, changed, call.waiter.key, true);
			const role = state.roles[String(api.conversationId)];
			if (!("parent" in role) || !role.parent) await tx.signal(call.taskId as TaskId, ended, "end", true);
			return { status: "finished", outputs };
		}
		const nodeDefinition = own(definition.nodes, args.nodeId) ?? refuse("Unknown node");
		const node = own(call.nodes, args.nodeId) ?? refuse("Node not dispatched");
		if (node.decision === "completed") return { completed: true };
		if (call.status !== "active") return refuse("Map is not active");
		if (node.execution.kind === "end") return refuse("End node input submission is not confirmed. Wait for the operator.");
		completeExecution(node.approved, node.latestReportIndex === undefined ? undefined : call.reports[node.latestReportIndex]);
		await bindFiles(call, node.outputs.map(file => ({ id: nodeDefinition.outputBindings[file.id], path: file.path })));
		if (node.execution.kind === "native") await tx.signal(node.taskId as TaskId, ended, "end", true);
		call.nodes[args.nodeId] = { ...node, decision: "completed", reason: args.reason };
		return { completed: true };
	}

	type ClosePlan = { callId: string; nodeId: string; attemptId: string; kind: NodeDispatch["execution"]["kind"]; agentId?: string };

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

	function markApproved(node: NodeDispatch, source: ApprovalSource): ApprovalReceipt {
		node.approved ??= source;
		return { approved: true, executionId: node.attemptId, approvalSource: node.approved };
	}

	function approve(state: WorkflowData, api: ToolExecutionApi) {
		const owner = nativeOwner(state, api.conversationId);
		const request = approvalRequest(nodeExecution(owner));
		if (!request) return markApproved(owner.node, owner.node.approved!);
		requireApprovalTarget(state, api.conversationId);
		if (request.source === "manual") {
			const grant = requireGrant(state, "approve", {}, api);
			if (grant.target.kind !== "node" || !sameConfig(grant.target.parent, owner.ref)) return refuse("No applicable operator approval");
		}
		return markApproved(owner.node, request.source);
	}

	async function report(tx: Tx, state: WorkflowData, { ref, parent, node, definition }: NodeOwner, args: SubmittedReport): Promise<ReportReceipt> {
		const { reportId } = args;
		const previous = parent.reports.find(report => report.id === reportId);
		if (previous && (previous.attemptId !== ref.attemptId || (node.execution.kind !== "native"
			&& (previous.body !== args.body || previous.canComplete !== args.canComplete || !sameConfig(previous.outputs, args.outputs))))) {
			return refuse("Report ID already belongs to a different submission");
		}
		return submitReport({ kind: "node", active: parent.status === "active" && node.decision === "pending", previous: previous && reportReceipt(previous) }, async () => {
			let { body, canComplete, outputs: files } = args;
			const childCallId = node.execution.kind === "native" ? node.execution.childCallId : undefined;
			if (childCallId !== undefined) {
				if (files.length) return refuse("Child output override is forbidden");
				const child = state.calls[childCallId];
				if (canComplete) {
					if (child.status !== "finished") return refuse("Child Map must finish before true report");
					files = definition.outputs.map(id => {
						const file = child.outputs.find(file => file.id === id) ?? refuse("Child public output missing");
						return { id: file.id, path: file.path };
					});
				}
			}
			const script = node.execution.kind === "script";
			try {
				const candidates = reportOutputs({ kind: "node", required: definition.outputs, candidates: node.outputs, canComplete, script }, files);
				await checkFiles(files, false);
				if (candidates !== node.outputs) node.outputs = candidates;
			} catch (error) {
				if (!(error instanceof WorkflowRefusal)) throw error;
				if (!script) return refuse(`${error.message}; allowed outputs: ${definition.outputs.join(", ")}`);
				body = `Script result was not confirmed: ${error.message}`;
				canComplete = false;
				files = [];
			}
			if (script && canComplete) markApproved(node, definition.approval);
			const received = { id: reportId, attemptId: node.attemptId, nodeId: ref.nodeId, body, canComplete, outputs: files,
				missing: missingOutputs(node.outputs, definition.outputs) };
			node.latestReportIndex = parent.reports.length;
			parent.reports.push(received);
			return reportReceipt(received);
		}, async () => {
			if (parent.waiter) await tx.signal(parent.waiter.taskId as TaskId, changed, parent.waiter.key, true);
		});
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
				const agentId = node.execution.kind === "external" ? node.execution.agentId : undefined;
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
					if (request.status === "refused" && request.tool === "chief_delegate" && request.decision?.approved === false && request.decision.feedback) {
						return refuse(`Operator refused this operation: ${request.decision.feedback}`);
					}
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
					} else {
						if (!sameConfig(state.deployment, fixed)) throw new Error("Stored workflow deployment differs from the requested deployment");
						requireMigratedDocks(state);
					}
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
			const errors = parameterErrors(definition.inputs, input.parameters === undefined ? {} : input.parameters);
			if (errors.length) throw new TypeError(errors.join("\n"));
			const parameters = input.parameters === undefined ? undefined : { ...input.parameters };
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
			return copyJson({ calls, roles, approvals }) as WorkflowSnapshot;
		},
		async nodeContext(agentId) {
			const owner = externalOwner(await readState(context), agentId);
			if (!owner) return null;
			const { ref, node } = owner;
			return { runId: ref.callId, nodeId: ref.nodeId, ...nodeExecution(owner), approved: node.approved !== null };
		},
		async approveNode(agentId, executionId, source) {
			return activeHarness().commit(async tx => {
				const owner = externalOwner(await tx.doc(document), agentId);
				if (!owner || owner.ref.attemptId !== executionId || owner.parent.status !== "active" || owner.node.decision !== "pending") {
					return refuse("Not an active external node execution");
				}
				if (source !== (approvalRequest(nodeExecution(owner))?.source ?? owner.node.approved)) return refuse("Approval source does not match the frozen node policy");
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
		async recordEndInput({ parent, agentId, retryId, failure }) {
			if (!record(parent) || !text(parent.callId) || !text(parent.nodeId) || !text(agentId) || !text(retryId)
				|| (failure !== undefined && (!record(failure) || typeof failure.message !== "string"))) {
				return refuse("Invalid end node input result");
			}
			return activeHarness().commit(async tx => {
				const state = await tx.doc(document);
				const call = own(state.calls, parent.callId) ?? refuse("Unknown Map invocation");
				const node = own(call.nodes, parent.nodeId);
				if (!node || node.execution.kind !== "end" || node.execution.agentId !== agentId || node.attemptId !== parent.attemptId) {
					return refuse("No matching end node execution");
				}
				const key = `end:${node.taskId}:${retryId}`;
				if (failure === undefined && own(state.inputReceipts, key)) return { conversationId: call.conversationId, changed: false };
				if (call.status !== "active" || node.decision !== "pending" || node.inputFailure?.retryId !== retryId) {
					return refuse("No matching pending end node input retry");
				}
				if (failure !== undefined) node.inputFailure = endInputFailure(failure.message, failure.retryId);
				else {
					completeEndInput(call, parent.nodeId);
					state.inputReceipts[key] = true;
				}
				return { conversationId: call.conversationId, changed: true };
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
		async delegationReceipt(id, requestId) {
			const approval = own((await readState(context)).approvals, id);
			if (approval?.tool !== "chief_delegate" || approval.decision?.requestId !== requestId) return null;
			return approval.decision.approved;
		},
		async decideDelegation(id, input) {
			if (!text(id) || !record(input) || !text(input.requestId) || !/^[a-f0-9]{32}$/.test(input.requestId)
				|| typeof input.approved !== "boolean" || (input.approved
					? !only(input, ["requestId", "approved", "selection"]) || !record(input.selection)
					: !only(input, ["requestId", "approved", "feedback"]) || (input.feedback !== undefined && typeof input.feedback !== "string"))) {
				return invalidDecision("Expected a delegation request ID and either an approved selection or a refusal");
			}
			const decision = copyJson(input) as DelegationDecision;
			const approval = decisionTarget(await readState(context), id, decision);
			if (approval.decision) return approval.decision.approved;
			const original = operator?.proposal(approval.plan.message);
			if (!original || !authorizeChief) return staleDecision();
			await authorizeChief();
			let saved: RecordedDecision;
			if (decision.approved) {
				const { digest, adopted } = await reviewDelegation(approval, original, decision.selection);
				saved = { ...decision, digest, adopted };
			} else saved = decision;
			return activeHarness().commit(async tx => {
				const state = await tx.doc(document);
				const current = decisionTarget(state, id, decision);
				if (current.decision) return current.decision.approved;
				for (const key in state.approvals) {
					const other = state.approvals[key];
					if (other.tool === "chief_delegate" && other.decision?.requestId === decision.requestId) return staleDecision();
				}
				if (!await approvalPending(tx, state, current)) return staleDecision();
				const sent = await tx.signal(current.taskId as TaskId, answer, id, decision.approved);
				if (sent !== "delivered") return staleDecision();
				current.decision = saved;
				current.status = saved.approved ? "approved" : "refused";
				return saved.approved;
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
				if (!approval || (approval.tool === "chief_delegate" && (approval.decision || operator?.proposal(approval.plan.message)))) return false;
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
					approval.plan.parameters = copyJson(parameters) as Record<string, string>;
				}
				const sent = await tx.signal(approval.taskId as TaskId, answer, id, approved);
				if (sent !== "delivered") return false;
				approval.status = decision;
				return true;
			}, context);
		},
	};
}
