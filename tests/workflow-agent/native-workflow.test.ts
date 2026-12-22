import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { contentText, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createNativeWorkflow, type ChiefDelegateArguments, type MapDefinition, type NativeWorkflow, type NativeWorkflowOptions, type ResolvedNode, type ScriptResult } from "../../entrypoints/pi-durable/durable-workflow";

type Maps = Readonly<Record<string, MapDefinition>>;
type Reply = { callId: string; conversationId: sdk.ConversationId; attemptId: string; agentId?: string; reportId: string; approved: boolean; approvalSource: string; occupied: number; reason: string; outputs: { id: string; path: string }[]; reports: { id: string; body: string; canComplete: boolean }[] };
type Command = { id: string; submissionId: sdk.SubmissionId; conversationId: sdk.ConversationId };

const maps: Maps = {
	outer: { limit: 4, outputs: ["result"], request: "Manage outer invocation.", nodes: {
		nested: { map: "middle", approval: "manual", outputs: ["result"] },
		a: { approval: "auto", outputs: [] },
		b: { approval: "manual", outputs: [] },
		c: { approval: "auto", outputs: [] },
		overflow: { approval: "auto", outputs: [] },
	} },
	middle: { limit: 1, outputs: ["result"], nodes: {
		nested: { map: "inner", approval: "auto", outputs: ["result"] },
	} },
	inner: { limit: 1, outputs: ["result"], nodes: {
		worker: { approval: "auto", outputs: ["result"], request: "Produce the result artifact." },
	} },
};

async function until<T>(get: () => T | undefined | Promise<T | undefined>, label: string): Promise<T> {
	const deadline = Date.now() + 2500;
	while (Date.now() < deadline) {
		const value = await get();
		if (value !== undefined) return value;
		await delay(5);
	}
	throw new Error(`Did not observe ${label}`);
}

type SceneAdapter = Pick<NativeWorkflowOptions, "resolveNode" | "startNode" | "submitNode" | "closeNode" | "launchScript" | "awaitScript" | "prepareDelegation" | "launchTask" | "chiefDefinitions" | "authorizeChief" | "readChiefReport">;

async function scene(definitions: Maps = maps, now = Date.now, adapter: SceneAdapter = {}, startChief = true) {
	const directory = await mkdtemp(join(tmpdir(), "native-workflow-"));
	const filename = join(directory, "workflow.sqlite");
	const artifact = join(directory, "result.txt");
	const models = createModels();
	const provider = fauxProvider({ provider: "native-workflow-test", api: "native-workflow-test", models: [{ id: "faux" }, { id: "manager", reasoning: true }] });
	const requests: TranscriptContext["messages"][] = [];
	const commands = new Map<string, { tool: string; args: sdk.JsonObject }>();
	const answered = new Set<string>();
	const errors: string[] = [];
	let sequence = 0;
	let artifacts = 0;
	let prepares = 0;
	provider.setResponses(Array.from({ length: 500 }, () => ({ messages }: TranscriptContext) => {
		requests.push(structuredClone(messages));
		const text = messages.filter(message => message.role === "user").map(message => contentText(message.content)).reverse().find(value => value.startsWith("native-command:"));
		const id = text?.slice("native-command:".length);
		const command = id === undefined ? undefined : commands.get(id);
		if (id !== undefined && command !== undefined && !answered.has(id)) {
			answered.add(id);
			return fauxAssistantMessage(fauxToolCall(command.tool, command.args, { id }), { stopReason: "toolUse" });
		}
		return fauxAssistantMessage("Observed the current workflow request.");
	}));
	models.setProvider(provider.provider);
	const tools = sdk.defineExtension({ name: "test.native-artifact", tools: [sdk.defineTool({
		name: "produce_artifact", description: "Write the requested result file.",
		parameters: { type: "object", properties: {}, additionalProperties: false }, replay: "safe",
		async execute() {
			await writeFile(artifact, "native worker result\n");
			artifacts++;
			return { output: [{ type: "text", text: JSON.stringify({ path: artifact }) }] };
		},
	})] });
	const loaded: string[] = [];
	async function loadMap(name: string) {
		loaded.push(name);
		if (!Object.prototype.hasOwnProperty.call(definitions, name)) throw new Error(`Unknown Map: ${name}`);
		return definitions[name];
	}
	const options: NativeWorkflowOptions = {
		loadMap,
		async prepareDelegation(args) {
			prepares++;
			return { kind: "map", title: "Confirm Bot delegation", message: args.input, map: args.botId,
				definition: await loadMap(args.botId), request: args.input,
				...(args.parameters === undefined ? {} : { parameters: args.parameters }) };
		},
		...adapter,
		model: { provider: provider.provider.id, modelId: provider.getModel().id }, baseExtensions: [tools],
	};
	let runtime: NativeWorkflow;
	let harness: sdk.Harness;
	async function open(resume = true) {
		runtime = createNativeWorkflow(sdk, context, options);
		harness = await runtime.open(await openNodeSqliteStorage(filename), { models, now, onReport: error => errors.push(String(error)) });
		const chief = startChief ? await runtime.openChief() : undefined;
		if (resume) harness.resume();
		return chief;
	}
	const chief = await open();
	async function send(conversationId: sdk.ConversationId, tool: string, args: sdk.JsonObject = {}): Promise<Command> {
		const conversation = await harness.conversation(conversationId, context);
		const id = `command-${++sequence}`;
		commands.set(id, { tool, args });
		const submission = await conversation!.submit({ type: "input", requestId: id, content: `native-command:${id}` }, context);
		return { id, submissionId: submission.id, conversationId };
	}
	function settle<T = Reply>(command: Command): Promise<T>;
	function settle(command: Command, isError: true): Promise<string>;
	async function settle(command: Command, isError = false): Promise<unknown> {
		const submission = await harness.submission(command.submissionId, context);
		expect((await submission!.wait(context)).status).toBe("done");
		const conversation = await harness.conversation(command.conversationId, context);
		const entries = await conversation!.entries({}, 500, undefined, context);
		const result = entries.items.flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult" && message.toolCallId === command.id);
		if (result?.role !== "toolResult") throw new Error(`Missing tool result for ${command.id}`);
		expect(Boolean(result.isError), contentText(result.content)).toBe(isError);
		if (isError) return contentText(result.content);
		return JSON.parse(contentText(result.content));
	}
	function invoke<T = Reply>(conversation: sdk.ConversationId, tool: string, args?: sdk.JsonObject): Promise<T>;
	function invoke(conversation: sdk.ConversationId, tool: string, args: sdk.JsonObject, isError: true): Promise<string>;
	async function invoke(conversation: sdk.ConversationId, tool: string, args: sdk.JsonObject = {}, isError = false): Promise<unknown> {
		const command = await send(conversation, tool, args);
		return isError ? settle(command, true) : settle(command);
	}
	const pending = (conversation: sdk.ConversationId) => until(async () => (await runtime.pendingApprovals()).find(item => item.conversationId === conversation), "pending approval");
	function mapArguments(map: string, input = `Execute the ${map} Map and deliver its declared outputs.`): ChiefDelegateArguments {
		return { botId: map, dockId: "operator-dock", input, materials: [], managerTaskId: "test-manager",
			output_rule: definitions[map]?.outputs.map(id => ({ id })) ?? [] };
	}
	async function delegate(map: string, request?: string) {
		if (!chief) throw new Error("This scene has no chief");
		const command = await send(chief.id, "chief_delegate", mapArguments(map, request));
		const approval = await pending(chief.id);
		expect(await runtime.answerApproval(approval.id, true)).toBe(true);
		return settle(command);
	}
	async function parked(taskId: number) {
		return until(async () => {
			const task = await harness.commit(tx => tx.task(taskId as sdk.TaskId), context);
			return task?.state.status === "sleeping" ? task : undefined;
		}, "native parked task");
	}
	return {
		get runtime() { return runtime; }, get harness() { return harness; }, get prepares() { return prepares; },
		get chief() { if (!chief) throw new Error("This scene has no chief"); return chief; }, artifact, errors, requests, loaded,
		get artifacts() { return artifacts; }, send, settle, invoke, pending, delegate, mapArguments, parked,
		async reopen(resume = true) { await harness.close(context); return open(resume); },
		async close() { await harness.close(context); await rm(directory, { recursive: true, force: true }); },
	};
}

async function managerWorkInput(harness: sdk.Harness, conversationId: sdk.ConversationId) {
	return until(async () => {
		const conversation = (await harness.conversation(conversationId, context))!;
		const message = (await conversation.entries({}, 50, undefined, context)).items.flatMap(entry => entry.model ?? [])
			.find(message => message.role === "user" && contentText(message.content).startsWith("Workflow work input:"));
		return message?.role === "user"
			? JSON.parse(contentText(message.content).slice("Workflow work input:\n".length)) as { files?: unknown; parameters?: unknown }
			: undefined;
	}, "manager work input");
}

test("finish treats omitted outputs as empty only for a Map without public outputs", async () => {
	const s = await scene({}, Date.now, {}, false);
	try {
		const empty = { launchId: "empty-finish-omitted", map: "empty.json", request: "Empty Map.",
			definition: { limit: 1, outputs: [], nodes: {} } };
		const receipt = await s.runtime.openMap(empty);
		expect(await s.invoke(receipt.conversationId as sdk.ConversationId, "run", { action: "finish", reason: "done" }, true))
			.toContain("finish does not accept reason");
		expect(await s.invoke(receipt.conversationId as sdk.ConversationId, "run",
			{ action: "finish", outputs: [{ id: "other", path: "other.txt" }] }, true))
			.toContain("Map declares no public outputs");
		expect(await s.invoke<{ status: string; outputs: { id: string; path: string }[] }>(
			receipt.conversationId as sdk.ConversationId, "run", { action: "finish" }))
			.toEqual({ status: "finished", outputs: [] });
	} finally { await s.close(); }
});

test("scheduler admission freezes its approved Map and preserves its identity across concurrent admission and reopen", async () => {
	const s = await scene({}, Date.now, {}, false);
	try {
		const input = { launchId: "approved-launch", map: "approved.json", request: "Operator launch input",
			definition: { limit: 1, outputs: [], nodes: {} }, instructions: "Original manager Task prompt", thinkingLevel: "high" as const };
		const [receipt, repeated] = await Promise.all([s.runtime.openMap(input), s.runtime.openMap(structuredClone(input))]);
		expect(repeated).toEqual(receipt);
		expect(receipt.conversationId).not.toBe(receipt.anchorConversationId);
		expect(await s.runtime.mapLaunch("missing-launch")).toBeNull();
		expect(s.loaded).toEqual([]);
		expect(await s.runtime.pendingApprovals()).toEqual([]);
		const snapshot = await s.runtime.snapshot();
		expect(Object.keys(snapshot.calls)).toEqual([receipt.callId]);
		expect(snapshot.calls[receipt.callId]).toMatchObject({ map: input.map, request: input.request, definition: input.definition,
			origin: { kind: "scheduler", launchId: input.launchId } });
		expect(snapshot.roles[String(receipt.anchorConversationId)]).toBeUndefined();
		expect(await s.harness.snapshot(sdk.AgentDoc, receipt.conversationId as sdk.ConversationId, context))
			.toMatchObject({ instructions: input.instructions, thinkingLevel: "high" });
		await expect(s.runtime.openChief()).rejects.toThrow("chief");
		await expect(s.runtime.receiveChiefReport({ reportId: taskReport.id, report: taskReport })).rejects.toThrow("Not chief");
		for (const changed of [{ request: "Changed input" }, { map: "other.json" }, { definition: { ...input.definition, limit: 2 } },
			{ instructions: "Changed Task prompt" }, { thinkingLevel: "off" as const }]) {
			await expect(s.runtime.openMap({ ...input, ...changed })).rejects.toThrow("different input");
		}
		const detached = (await s.runtime.mapLaunch(input.launchId))!;
		detached.callId = "tampered-return";
		expect(await s.runtime.mapLaunch(input.launchId)).toEqual(receipt);
		await s.invoke(receipt.conversationId as sdk.ConversationId, "run", { action: "finish", outputs: [] });
		await until(async () => {
			const task = await s.harness.commit(tx => tx.task(snapshot.calls[receipt.callId]!.taskId as sdk.TaskId), context);
			return task?.state.status === "terminal" ? true : undefined;
		}, "standalone Map lifetime completion");
		await s.reopen();
		expect(await s.runtime.mapLaunch(input.launchId)).toEqual(receipt);
		expect(await s.runtime.openMap(input)).toEqual(receipt);
		expect((await s.runtime.snapshot()).calls[receipt.callId]).toMatchObject({ status: "finished", outputs: [] });
		const anchor = (await s.harness.conversation(receipt.anchorConversationId as sdk.ConversationId, context))!;
		expect((await anchor.entries({}, 20, undefined, context)).items.flatMap(entry => entry.model ?? [])).toEqual([]);
		expect(s.loaded).toEqual([]);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("scheduler resolves only each node's mapped parameter values after reopening", async () => {
	const resolved = new Map<string, unknown>();
	const s = await scene({}, Date.now, {
		async resolveNode(input) {
			resolved.set(input.parent.nodeId, input.parameters);
			throw new Error("Stop at node input resolution");
		},
	}, false);
	try {
		const mapped = { approval: "auto" as const, target: { botId: "worker" }, outputs: [] };
		const input = {
			launchId: "named-parameters", map: "parameter-sources.json", request: "Unchanged request",
			parameters: { source: { owner: "original", depth: 1 }, unrelated: "not mapped" },
			definition: { limit: 1, outputs: [], nodes: {
				first: { ...mapped, parameterBindings: { request: "source" } },
				second: { ...mapped, parameterBindings: { seed: "source" } },
				unmapped: mapped,
				missing: { ...mapped, parameterBindings: { required: "optional" } },
			} },
		};
		const receipt = await s.runtime.openMap(input);
		expect(await s.runtime.openMap(structuredClone(input))).toEqual(receipt);
		input.parameters.source.owner = "edited";
		await s.reopen();
		await expect(s.runtime.openMap(input)).rejects.toThrow("different input");
		for (const nodeId of ["first", "second", "unmapped", "missing"]) {
			await s.invoke(receipt.conversationId as sdk.ConversationId, "run", { action: "dispatch", nodeId }, true);
		}
		expect([...resolved]).toEqual([
			["first", { request: { owner: "original", depth: 1 } }],
			["second", { seed: { owner: "original", depth: 1 } }],
			["unmapped", undefined],
		]);
	} finally { await s.close(); }
});

const scriptMap: MapDefinition = { limit: 1, outputs: ["registered_dock"], nodes: {
	W1: { approval: "auto", target: { bot: "github-clone" }, parameterBindings: { clone_request: "clone_request" }, outputs: ["cloned_repository"] },
	W2: { approval: "auto", target: { bot: "register-dock" }, dependsOn: ["W1"], outputs: ["registered_dock"] },
} };

test("native Script Bots return their PID before delivery and hand readable W1 outputs to W2 after explicit completion", async () => {
	const clone = Promise.withResolvers<void>();
	const cloneWait = Promise.withResolvers<void>();
	const launches: string[] = [];
	const waits: string[] = [];
	const results = new Map<string, Promise<ScriptResult>>();
	const cloneRequest = { github_url: "https://github.com/example/project", parent_directory: "fixture-workspace" };
	const s = await scene({}, Date.now, {
		async resolveNode({ parent, parameters, dependencies }): Promise<ResolvedNode> {
			if (parent.nodeId === "W1") return { kind: "script", input: { clone_request: parameters?.clone_request ?? null } };
			return { kind: "script", input: { repository: dependencies[0]?.outputs[0]?.path ?? null } };
		},
		async launchScript({ parent, input, expectedOutputs }) {
			launches.push(parent.attemptId);
			if (parent.nodeId === "W1") {
				expect(expectedOutputs).toEqual(["cloned_repository"]);
				await writeFile(`${s.artifact}.clone-request.json`, JSON.stringify(input.clone_request));
				results.set(parent.attemptId, clone.promise.then(async () => {
					const request = JSON.parse(await readFile(`${s.artifact}.clone-request.json`, "utf8"));
					const path = `${s.artifact}.cloned-repository.json`;
					await writeFile(path, JSON.stringify({ path: `${request.parent_directory}/project`, url: request.github_url }));
					return { body: "Repository cloned.", canComplete: true, outputs: [{ id: "cloned_repository", path }] };
				}));
				return { pid: 311 };
			}
			expect(expectedOutputs).toEqual(["registered_dock"]);
			if (typeof input.repository !== "string") throw new Error("Missing repository material");
			const repository = JSON.parse(await readFile(input.repository, "utf8"));
			const path = `${s.artifact}.registered-dock.json`;
			await writeFile(path, JSON.stringify({ id: "fixture-dock", cwd: repository.path }));
			// The host can already have the result by the time it acknowledges launch.
			results.set(parent.attemptId, Promise.resolve({ body: "Dock registered.", canComplete: true, outputs: [{ id: "registered_dock", path }] }));
			return { pid: 322 };
		},
		async awaitScript({ parent }) {
			waits.push(parent.attemptId);
			const execution = (await s.runtime.snapshot()).calls[parent.callId]?.nodes[parent.nodeId]?.execution;
			expect(execution).toEqual({ kind: "script", pid: parent.nodeId === "W1" ? 311 : 322 });
			const result = results.get(parent.attemptId);
			if (!result) throw new Error("Result requested before launch acknowledgement");
			if (parent.nodeId === "W1") cloneWait.resolve();
			return result;
		},
	}, false);
	try {
		const root = await s.runtime.openMap({ launchId: "github-scripts", map: "github-repository-exploration.json", definition: scriptMap,
			request: "Explore the repository.", parameters: { clone_request: cloneRequest } });
		const manager = root.conversationId as sdk.ConversationId;
		const dispatch = (nodeId: string) => s.invoke<{ attemptId: string; pid: number }>(manager, "run", { action: "dispatch", nodeId });
		const w1 = await dispatch("W1");
		expect(w1).toEqual({ attemptId: expect.any(String), pid: 311 });
		await cloneWait.promise;
		expect(JSON.parse(await readFile(`${s.artifact}.clone-request.json`, "utf8"))).toEqual(cloneRequest);
		const state = (await s.runtime.snapshot()).calls[root.callId]!;
		expect(state.reports).toEqual([]);
		expect(state.nodes.W1!.approved).toBeNull();
		expect(await s.runtime.pendingApprovals()).toEqual([]);
		expect(await s.runtime.nodeContext(String(w1.pid))).toBeNull();
		await expect(s.runtime.approveNode(String(w1.pid), w1.attemptId, "auto")).rejects.toThrow("Not an active external node execution");
		await expect(s.runtime.reportNode(String(w1.pid), { reportId: "forged", body: "Forged result", canComplete: true, outputs: [] }))
			.rejects.toThrow("No matching external node execution");
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "W1" }, true);
		await s.invoke(manager, "report", { body: "Forged result", can_complete: true }, true);
		await s.invoke(manager, "run", { action: "complete", nodeId: "W1", reason: "No result yet." }, true);
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "W2" }, true);
		const collecting = await s.send(manager, "collect");
		const waiter = await until(async () => (await s.runtime.snapshot()).calls[root.callId]?.waiter ?? undefined, "script collect waiter");
		await s.parked(waiter.taskId);
		await s.reopen();
		await s.parked(waiter.taskId);
		await until(() => waits.length === 2 ? true : undefined, "script result observation after reopen");
		clone.resolve();
		const cloned = { id: "cloned_repository", path: `${s.artifact}.cloned-repository.json` };
		expect(await s.settle(collecting)).toMatchObject({ occupied: 0, reports: [
			{ nodeId: "W1", attemptId: w1.attemptId, body: "Repository cloned.", canComplete: true, outputs: [cloned] },
		] });
		expect(JSON.parse(await readFile(cloned.path, "utf8"))).toEqual({ path: "fixture-workspace/project", url: cloneRequest.github_url });
		const delivered = (await s.runtime.snapshot()).calls[root.callId]!;
		expect(delivered.nodes.W1).toMatchObject({ approved: "auto", decision: "pending", outputs: [cloned] });
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "W2" }, true);
		await s.invoke(manager, "run", { action: "complete", nodeId: "W1", reason: "Accepted the cloned repository." });
		const w2 = await dispatch("W2");
		expect(w2).toEqual({ attemptId: expect.any(String), pid: 322 });
		const registered = { id: "registered_dock", path: `${s.artifact}.registered-dock.json` };
		expect(await s.invoke(manager, "collect")).toMatchObject({ occupied: 0, reports: [
			{ nodeId: "W2", attemptId: w2.attemptId, body: "Dock registered.", canComplete: true, outputs: [registered] },
		] });
		expect(JSON.parse(await readFile(registered.path, "utf8"))).toEqual({ id: "fixture-dock", cwd: "fixture-workspace/project" });
		await s.invoke(manager, "run", { action: "finish", outputs: [registered] }, true);
		await s.invoke(manager, "run", { action: "complete", nodeId: "W2", reason: "Accepted the registered Dock." });
		expect(await s.invoke<{ status: string; outputs: Reply["outputs"] }>(manager, "run", { action: "finish", outputs: [registered] }))
			.toEqual({ status: "finished", outputs: [registered] });
		await s.reopen();
		expect((await s.invoke(manager, "collect")).reports).toEqual([]);
		expect((await s.runtime.snapshot()).calls[root.callId]!.reports.map(report => report.nodeId)).toEqual(["W1", "W2"]);
		expect(launches).toEqual([w1.attemptId, w2.attemptId]);
		expect(waits).toEqual([w1.attemptId, w1.attemptId, w2.attemptId]);
		expect(s.errors).toEqual([]);
	} finally {
		clone.resolve();
		await Promise.allSettled(results.values());
		await s.close();
	}
});

test.each(["failure", "missing output", "duplicate output", "result wait error"] as const)("native Script Bot %s is reported without releasing dependents", async outcome => {
	let launches = 0;
	const s = await scene({}, Date.now, {
		async resolveNode() { return { kind: "script", input: {} }; },
		async launchScript() { launches++; return { pid: 411 }; },
		async awaitScript() {
			if (outcome === "result wait error") throw new Error("Result connection closed");
			if (outcome === "failure") return { body: "Script exited with an error.", canComplete: false, outputs: [] };
			const output = { id: "cloned_repository", path: s.artifact };
			return { body: "Claimed success.", canComplete: true, outputs: outcome === "missing output" ? [] : [output, output] };
		},
	}, false);
	try {
		const root = await s.runtime.openMap({ launchId: "failed-script", map: "github-repository-exploration.json", definition: scriptMap,
			request: "Explore the repository.", parameters: { clone_request: {} } });
		const manager = root.conversationId as sdk.ConversationId;
		const w1 = await s.invoke<{ attemptId: string; pid: number }>(manager, "run", { action: "dispatch", nodeId: "W1" });
		expect(w1.pid).toBe(411);
		const delivery = await s.invoke(manager, "collect");
		expect(delivery).toMatchObject({ occupied: 1, reports: [
			{ nodeId: "W1", attemptId: w1.attemptId, canComplete: false, outputs: [], body: outcome === "failure"
				? "Script exited with an error." : expect.stringContaining("Script result was not confirmed") },
		] });
		await s.invoke(manager, "run", { action: "complete", nodeId: "W1", reason: "The work is not deliverable." }, true);
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "W2" }, true);
		await s.reopen();
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "W1" }, true);
		const call = (await s.runtime.snapshot()).calls[root.callId]!;
		expect(call.nodes.W1).toMatchObject({ approved: null, decision: "pending", outputs: [] });
		expect(call.nodes.W2).toBeUndefined();
		expect(call.reports).toHaveLength(1);
		expect(launches).toBe(1);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test.each(["manual approval", "invalid PID", "uncertain startup"] as const)("native Script Bot %s cannot deliver or start a dependent", async outcome => {
	let launches = 0;
	let deliveries = 0;
	const s = await scene({}, Date.now, {
		async resolveNode() { return { kind: "script", input: {} }; },
		async launchScript() {
			launches++;
			if (outcome === "uncertain startup") throw new Error("Launch connection closed before acknowledgement");
			return { pid: 0 };
		},
		async awaitScript() {
			deliveries++;
			throw new Error("No start receipt");
		},
	}, false);
	try {
		const definition: MapDefinition = outcome !== "manual approval" ? scriptMap : {
			...scriptMap, nodes: { ...scriptMap.nodes, W1: { ...scriptMap.nodes.W1, approval: "manual" } },
		};
		const root = await s.runtime.openMap({ launchId: "nonstarted-script", map: "github-repository-exploration.json", definition,
			request: "Explore the repository.", parameters: { clone_request: {} } });
		const manager = root.conversationId as sdk.ConversationId;
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "W1" }, true);
		await s.reopen();
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "W1" }, true);
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "W2" }, true);
		const call = (await s.runtime.snapshot()).calls[root.callId]!;
		if (outcome === "manual approval") expect(call.nodes.W1).toBeUndefined();
		else expect(call.nodes.W1).toMatchObject({ approved: null, decision: "pending", execution: { kind: "script" } });
		expect(call.nodes.W2).toBeUndefined();
		expect(call.reports).toEqual([]);
		expect(launches).toBe(outcome === "manual approval" ? 0 : 1);
		expect(deliveries).toBe(0);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("chief freezes named parameters for the root manager and node mapping", async () => {
	const inputs = [{ id: "clone", required: true, schema: {
		type: "object" as const,
		properties: { github_url: { type: "string" as const }, parent_directory: { type: "string" as const } },
		required: ["github_url", "parent_directory"],
		additionalProperties: false,
	} }];
	const definitions: Record<string, MapDefinition> = { "chief-parameters.json": { limit: 1, outputs: [], inputs, nodes: {
		first: { approval: "auto", target: { botId: "worker" }, outputs: [], parameterBindings: { request: "clone" } },
	} } };
	const resolved: unknown[] = [];
	const s = await scene(definitions, Date.now, {
		async resolveNode(input) {
			resolved.push(input.parameters);
			throw new Error("Stop at node input resolution");
		},
	});
	try {
		const parameters = { clone: { github_url: "git@github.com:example/repo.git", parent_directory: "/work/repos" } };
		const command = await s.send(s.chief.id, "chief_delegate", { ...s.mapArguments("chief-parameters.json"), parameters });
		const approval = await s.pending(s.chief.id);
		const plan = approval.tool === "chief_delegate" ? approval.plan : undefined;
		expect(plan).toMatchObject({ kind: "map", inputs, parameters });
		expect(plan).not.toHaveProperty("definition");
		const edited = { clone: { ...parameters.clone, parent_directory: "/work/edited" } };
		await expect(s.runtime.answerApproval(approval.id, true, { clone: { github_url: 1, parent_directory: "/work/repos" } })).rejects.toThrow(/github_url/);
		expect((await s.runtime.pendingApprovals()).some(item => item.id === approval.id && item.status === "pending")).toBe(true);
		expect(await s.runtime.answerApproval(approval.id, true, edited)).toBe(true);
		const launch = await s.settle(command);
		expect(s.prepares).toBe(2);
		const call = (await s.runtime.snapshot()).calls[launch.callId]!;
		expect(call.parameters).toEqual(edited);
		expect(call.definition.inputs).toEqual(inputs);
		const manager = (await s.harness.conversation(launch.conversationId, context))!;
		await manager.waitForIdle(context);
		const work = (await manager.entries({}, 50, undefined, context)).items.flatMap(entry => entry.model ?? [])
			.find(message => message.role === "user" && contentText(message.content).startsWith("Workflow work input:"));
		if (work?.role !== "user") throw new Error("Missing manager work input");
		const input = JSON.parse(contentText(work.content).slice("Workflow work input:\n".length));
		expect(input.parameters).toEqual(edited);
		await s.invoke(launch.conversationId, "run", { action: "dispatch", nodeId: "first" }, true);
		expect(resolved).toEqual([{ request: structuredClone(edited.clone) }]);
	} finally { await s.close(); }
});

test("scheduler and child Map persist file bindings and expose them to managers", async () => {
	const childDefinition: MapDefinition = { limit: 1, outputs: [], nodes: {} };
	const files = [{ id: "brief", path: "/tmp/parent-brief.txt", dockId: "operator-dock" }];
	const childFiles = [{ id: "request", path: "/tmp/child-brief.txt", dockId: "operator-dock" }];
	const seen: unknown[] = [];
	const s = await scene({ "child.json": childDefinition }, Date.now, {
		async resolveNode(input) { seen.push(input.files); return { kind: "map", map: "child.json", files: childFiles }; },
	}, false);
	try {
		const definition: MapDefinition = { limit: 1, outputs: [], nodes: {
			nested: { target: { bot: "child" }, approval: "auto", outputs: [] },
		} };
		const input = { launchId: "file-launch", map: "root.json", definition, request: "Read the brief", files };
		const root = await s.runtime.openMap(input);
		expect(await s.runtime.openMap(structuredClone(input))).toEqual(root);
		await expect(s.runtime.openMap({ ...input, files: [{ ...files[0]!, path: "/tmp/other.txt" }] })).rejects.toThrow("different input");
		await expect(s.runtime.openMap({ ...input, launchId: "bad-files", files: [{ id: "brief" }] as unknown as typeof files }))
			.rejects.toThrow("file bindings");
		expect((await s.runtime.snapshot()).calls[root.callId]!.files).toEqual(files);
		expect((await managerWorkInput(s.harness, root.conversationId as sdk.ConversationId)).files).toEqual(files);
		const child = await s.invoke(root.conversationId as sdk.ConversationId, "run", { action: "dispatch", nodeId: "nested" });
		expect(seen).toEqual([files]);
		expect((await s.runtime.snapshot()).calls[child.attemptId]!.files).toEqual(childFiles);
		expect((await managerWorkInput(s.harness, child.conversationId)).files).toEqual(childFiles);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("Map Bot and static child Maps persist bound parameters and pass them to their nodes", async () => {
	const childDefinition: MapDefinition = { limit: 1, outputs: [], inputs: [{ id: "brief", required: true }], nodes: {
		worker: { target: { botId: "worker" }, approval: "auto", outputs: [], parameterBindings: { request: "brief" } },
	} };
	const resolved: unknown[] = [];
	const s = await scene({ child: childDefinition, leaf: { limit: 1, outputs: [], nodes: {} } }, Date.now, {
		async resolveNode(input) {
			if (input.map === "root") return { kind: "map", map: "child", parameters: input.parameters };
			resolved.push(input.parameters);
			return { kind: "map", map: "leaf" };
		},
	}, false);
	try {
		const node = { approval: "auto" as const, outputs: [] };
		const staticChild = { ...node, map: "child" };
		const definition: MapDefinition = { limit: 2, outputs: [], inputs: [{ id: "source", required: true }, { id: "optional", required: false }], nodes: {
			bot: { ...node, target: { botId: "child-map" }, parameterBindings: { brief: "source" } },
			static: { ...staticChild, parameterBindings: { brief: "source" } },
			missingSource: { ...staticChild, parameterBindings: { brief: "optional" } },
			missingInput: staticChild,
			undeclaredInput: { ...staticChild, parameterBindings: { brief: "source", extra: "source" } },
		} };
		const root = await s.runtime.openMap({ launchId: "child-parameters", map: "root", definition,
			request: "Review the brief", parameters: { source: { topic: "Nested Map parameters" } } });
		const manager = root.conversationId as sdk.ConversationId;
		for (const [nodeId, detail] of [
			["missingSource", "Missing Map parameter optional for input brief"],
			["missingInput", "brief 缺少必填参数"],
			["undeclaredInput", "不允许的参数：extra"],
		] as const) {
			expect(await s.invoke(manager, "run", { action: "dispatch", nodeId }, true)).toContain(detail);
		}
		const children = [];
		const childParameters = { brief: { topic: "Nested Map parameters" } };
		for (const nodeId of ["bot", "static"]) {
			const child = await s.invoke(manager, "run", { action: "dispatch", nodeId });
			children.push(child);
			expect((await managerWorkInput(s.harness, child.conversationId)).parameters).toEqual(childParameters);
		}
		await s.reopen();
		const snapshot = await s.runtime.snapshot();
		for (const child of children) {
			expect(snapshot.calls[child.attemptId]?.parameters).toEqual(childParameters);
			await s.invoke(child.conversationId, "run", { action: "dispatch", nodeId: "worker" });
		}
		expect(resolved).toEqual([{ request: { topic: "Nested Map parameters" } }, { request: { topic: "Nested Map parameters" } }]);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("a saved Map with an unmigrated Dock cannot resume without its approved execution location", async () => {
	const s = await scene();
	try {
		const { callId } = await s.delegate("inner");
		const stored = sdk.defineDoc<{ calls: Record<string, { origin: sdk.JsonObject }> }>({
			kind: "durable-workflow.state", version: 1, scope: "session",
			initial: () => ({ calls: {} }), checkpointWhen: () => false,
		});
		await s.harness.commit(async tx => {
			const origin = (await tx.doc(stored)).calls[callId]!.origin;
			origin.zoneId = origin.dockId!;
			delete origin.dockId;
		}, context);
		await expect(s.reopen()).rejects.toThrow(`Migrate the stored Dock bindings for Map call ${callId}`);
	} finally { await s.close(); }
});

test("chief Map launch reuses the defaults shown for approval", async () => {
	let defaults = { dockId: "approved-dock", managerTaskId: "approved-manager" };
	const requests: ChiefDelegateArguments[] = [];
	const s = await scene({}, Date.now, {
		async prepareDelegation(args) {
			requests.push(args);
			const dockId = args.dockId ?? defaults.dockId;
			const managerTaskId = args.managerTaskId ?? defaults.managerTaskId;
			return { kind: "map", title: "Confirm Bot delegation", message: `${managerTaskId} in ${dockId}`, map: "child.json",
				definition: { limit: 1, outputs: [], nodes: {} }, request: args.input, dockId, managerTaskId };
		},
	});
	try {
		const args = { botId: "child.json", input: "Approved work", materials: [] };
		const command = await s.send(s.chief.id, "chief_delegate", args);
		const approval = await s.pending(s.chief.id);
		expect(approval).toMatchObject({ plan: { message: "approved-manager in approved-dock" } });
		defaults = { dockId: "changed-dock", managerTaskId: "changed-manager" };
		expect(await s.runtime.answerApproval(approval.id, true)).toBe(true);
		const launch = await s.settle(command);
		const call = (await s.runtime.snapshot()).calls[launch.callId]!;
		expect(call.request).toBe(args.input);
		expect(call.origin).toMatchObject({ kind: "chief", dockId: "approved-dock" });
		expect(requests).toEqual([args, { ...args, dockId: "approved-dock", managerTaskId: "approved-manager" }]);
	} finally { await s.close(); }
});

test("chief delegation freezes prepared file bindings", async () => {
	const files = [{ id: "brief", path: "/tmp/chief-brief.txt", dockId: "operator-dock" }];
	const s = await scene({}, Date.now, {
		async prepareDelegation({ input }) {
			return { kind: "map", title: "Confirm Bot delegation", message: input, map: "child.json",
				definition: { limit: 1, outputs: [], nodes: {} }, request: input, files };
		},
	});
	try {
		const command = await s.send(s.chief.id, "chief_delegate", s.mapArguments("child.json"));
		const approval = await s.pending(s.chief.id);
		expect(await s.runtime.answerApproval(approval.id, true)).toBe(true);
		const launch = await s.settle(command);
		expect((await s.runtime.snapshot()).calls[launch.callId]!.files).toEqual(files);
		expect((await managerWorkInput(s.harness, launch.conversationId)).files).toEqual(files);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("chief rejects array parameters before preparing a Map delegation", async () => {
	const s = await scene();
	try {
		await s.invoke(s.chief.id, "chief_delegate", { ...s.mapArguments("inner"), parameters: [] }, true);
		expect(await s.runtime.pendingApprovals()).toEqual([]);
	} finally { await s.close(); }
});

test("chief receives needs-input when Map parameters are incomplete", async () => {
	const s = await scene({}, Date.now, {
		async prepareDelegation() {
			throw Object.assign(new Error("缺少 Map 参数：clone。"), { code: "needs-input" });
		},
	});
	try {
		const command = await s.send(s.chief.id, "chief_delegate", s.mapArguments("inner"));
		const submission = await s.harness.submission(command.submissionId, context);
		expect((await submission!.wait(context)).status).toBe("done");
		const conversation = await s.harness.conversation(command.conversationId, context);
		const result = (await conversation!.entries({}, 50, undefined, context)).items.flatMap(entry => entry.model ?? [])
			.find(message => message.role === "toolResult" && message.toolCallId === command.id);
		expect(result?.role === "toolResult" && result.isError).toBe(true);
		expect(result?.role === "toolResult" ? contentText(result.content) : "").toContain("needs-input:");
		expect(await s.runtime.pendingApprovals()).toEqual([]);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("scheduler root receives nested external-node results without a chief or delegated approval", async () => {
	const definitions: Record<string, MapDefinition> = { "child.json": { limit: 1, outputs: ["result"], nodes: {
		worker: { approval: "manual", target: { task: "original-task", suite: "original-suite" }, outputs: ["result"] },
	} } };
	const s = await scene(definitions, Date.now, {
		async resolveNode(input) { return { kind: "external", input: input.target }; },
		async startNode() { return { agentId: "scheduler-external-agent" }; },
		async submitNode() {},
	}, false);
	try {
		const definition: MapDefinition = { limit: 1, outputs: ["result"], nodes: {
			nested: { map: "child.json", approval: "auto", outputs: ["result"] },
		} };
		const root = await s.runtime.openMap({ launchId: "nested-launch", map: "root.json", definition, request: "Deliver from the original host." });
		const manager = root.conversationId as sdk.ConversationId;
		const child = await s.invoke(manager, "run", { action: "dispatch", nodeId: "nested" });
		const external = await s.invoke(child.conversationId, "run", { action: "dispatch", nodeId: "worker" });
		expect(external.agentId).toBe("scheduler-external-agent");
		expect(external.conversationId).toBeUndefined();
		expect(await s.runtime.pendingApprovals()).toEqual([]);
		delete definitions["child.json"];
		await s.reopen();
		expect(await s.runtime.nodeContext(external.agentId!)).toMatchObject({ runId: child.attemptId, executionId: external.attemptId, approved: false });
		await expect(s.runtime.approveNode(external.agentId!, external.attemptId, "auto")).rejects.toThrow();
		await s.runtime.approveNode(external.agentId!, external.attemptId, "manual");
		await writeFile(s.artifact, "external scheduler mechanism result\n");
		const outputs = [{ id: "result", path: s.artifact }];
		await s.runtime.reportNode(external.agentId!, { reportId: "scheduler-result", body: "External result ready.", canComplete: true, outputs });
		await s.invoke(child.conversationId, "collect");
		await s.invoke(child.conversationId, "run", { action: "complete", nodeId: "worker", reason: "Accepted external result." });
		await s.invoke(child.conversationId, "run", { action: "finish", outputs });
		await s.invoke(child.conversationId, "approve");
		await s.invoke(child.conversationId, "report", { body: "Nested Map finished.", can_complete: true });
		await s.invoke(manager, "collect");
		await s.invoke(manager, "run", { action: "complete", nodeId: "nested", reason: "Accepted child output." });
		await s.invoke(manager, "run", { action: "finish", outputs });
		const snapshot = await s.runtime.snapshot();
		expect(snapshot.calls[root.callId]).toMatchObject({ status: "finished", outputs, reports: [expect.objectContaining({ body: "Nested Map finished." })] });
		expect(snapshot.calls[child.attemptId]).toMatchObject({ status: "finished", origin: { kind: "parent", parent: { callId: root.callId } } });
		expect(Object.values(snapshot.roles).some(role => "origin" in role)).toBe(false);
		expect(s.loaded).toEqual(["child.json"]);
		expect(await readFile(s.artifact, "utf8")).toBe("external scheduler mechanism result\n");
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 10000);

test("scheduler admission cannot reuse a chief deployment", async () => {
	const s = await scene();
	try {
		await expect(s.runtime.openMap({ launchId: "wrong-entry", map: "empty.json", definition: { limit: 1, outputs: [], nodes: {} }, request: "" }))
			.rejects.toThrow("chief deployment");
		expect(await s.runtime.mapLaunch("wrong-entry")).toBeNull();
		expect((await s.runtime.snapshot()).calls).toEqual({});
	} finally { await s.close(); }
});

test("native approval survives the former deadline and SQLite reopen without polling or dispatching twice", async () => {
	let now = Date.now();
	const s = await scene(maps, () => now);
	try {
		const launching = await s.send(s.chief.id, "chief_delegate", s.mapArguments("inner", "Keep this approved request."));
		const request = await s.pending(s.chief.id);
		await s.parked(request.taskId);
		const modelRequests = s.requests.length;
		expect(s.harness.wake().at).toBeUndefined();
		now += 61_000;
		expect(await s.runtime.pendingApprovals()).toEqual([request]);
		await s.reopen();
		await s.parked(request.taskId);
		expect(await s.runtime.pendingApprovals()).toEqual([request]);
		expect(s.requests).toHaveLength(modelRequests);

		await s.reopen(false);
		expect(await s.runtime.answerApproval(request.id, true)).toBe(true);
		expect(await s.runtime.answerApproval(request.id, true)).toBe(true);
		expect(await s.runtime.answerApproval(request.id, false)).toBe(false);
		expect((await s.runtime.snapshot()).calls).toEqual({});
		await s.reopen();
		const launch = await s.settle(launching);
		const manager = (await s.harness.conversation(launch.conversationId, context))!;
		await until(async () => (await manager.entries({}, 20, undefined, context)).items
			.find(entry => entry.model?.some(message => message.role === "user" && contentText(message.content).includes("Keep this approved request."))), "original manager request");
		await manager.waitForIdle(context);

		await s.reopen();
		expect(await s.runtime.pendingApprovals()).toEqual([]);
		expect(await s.runtime.answerApproval(request.id, true)).toBe(true);
		expect(await s.runtime.answerApproval(request.id, false)).toBe(false);
		const snapshot = await s.runtime.snapshot();
		expect(snapshot.approvals[request.id]).toEqual({ ...request, status: "approved" });
		expect(Object.keys(snapshot.calls)).toEqual([launch.callId]);
		expect(s.requests.filter(messages => messages.some(message => message.role === "user"
			&& contentText(message.content).startsWith("Workflow work input:")))).toHaveLength(1);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("native approval rejects cancelled and stale calls and preserves a refusal", async () => {
	const s = await scene();
	try {
		await s.send(s.chief.id, "chief_delegate", s.mapArguments("outer"));
		const cancelled = await s.pending(s.chief.id);
		await s.parked(cancelled.taskId);
		await s.reopen(false);
		await s.harness.abortTask(cancelled.taskId as sdk.TaskId, context);
		expect(await s.runtime.pendingApprovals()).toEqual([]);
		expect(await s.runtime.answerApproval(cancelled.id, true)).toBe(false);
		expect((await s.harness.waitForTask(cancelled.taskId as sdk.TaskId, context)).state.outcome.status).toBe("aborted");
		expect((await s.runtime.snapshot()).approvals[cancelled.id]?.status).toBe("closed");

		const denied = await s.send(s.chief.id, "chief_delegate", s.mapArguments("outer"));
		const refusal = await s.pending(s.chief.id);
		expect(refusal.id).not.toBe(cancelled.id);
		expect(await s.runtime.answerApproval(cancelled.id, true)).toBe(false);
		expect(await s.runtime.answerApproval(cancelled.id, false)).toBe(false);
		expect(await s.runtime.answerApproval("unknown-approval", true)).toBe(false);
		expect(await s.runtime.pendingApprovals()).toEqual([refusal]);
		expect(await s.runtime.answerApproval(refusal.id, false)).toBe(true);
		await s.settle(denied, true);
		await s.reopen();
		expect(await s.runtime.answerApproval(refusal.id, false)).toBe(true);
		expect(await s.runtime.answerApproval(refusal.id, true)).toBe(false);
		const snapshot = await s.runtime.snapshot();
		expect(snapshot.approvals[refusal.id]).toEqual({ ...refusal, status: "refused" });
		expect(snapshot.calls).toEqual({});
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

const taskArguments: ChiefDelegateArguments = {
	botId: "delivery-bot", dockId: "delivery-dock", input: "Deliver the revised result.",
	materials: [{ id: "seed", dockId: "input-dock", path: "seed.txt" }], output_rule: [{ id: "result" }],
};
const taskPreview = { kind: "task", title: "确认 Bot 委派启动", message: "Start an independent Task Agent." } as const;

const taskReport = {
	id: "saved-task-report", from: "task-agent", delegationId: "task-delegation", at: 1_000,
	body: { background: "Operator requested a revision.", execution: "Updated the requested result.", result: "success",
		summary: "Delivered the revised result.", deliverables: ["Result file"], pendingDecisions: [],
		outputs: [{ id: "result", path: "/delivery/result.txt" }] },
};

test("chief lists registered Docks without accepting an ID filter", async () => {
	const s = await scene({}, Date.now, {
		async chiefDefinitions({ kind }) {
			if (kind !== "docks") throw new Error("Unexpected definition request");
			return [{ id: "project", path: "/work/project" }];
		},
	});
	try {
		await s.invoke(s.chief.id, "chief_definitions", { kind: "docks", id: "project" }, true);
		expect(await s.invoke<unknown>(s.chief.id, "chief_definitions", { kind: "docks" })).toEqual([{ id: "project", path: "/work/project" }]);
	} finally { await s.close(); }
});

test("chief rejects malformed or identity-bearing calls and does not launch a refused Task", async () => {
	const previews: ChiefDelegateArguments[] = [];
	const launches: string[] = [];
	const definitions: unknown[] = [];
	const reads: string[] = [];
	const s = await scene({}, Date.now, {
		async prepareDelegation(args) { previews.push(args); return taskPreview; },
		async launchTask({ delegationId }) { launches.push(delegationId); return { launchId: "task-launch", stage: "starting" }; },
		async chiefDefinitions(args) { definitions.push(args); return { taskId: "deliver", kind: "tasks", description: "Actual Task definition" }; },
		async readChiefReport({ id }) { reads.push(id); return taskReport; },
	});
	try {
		const chief = s.chief.id;
		const invalidArguments: sdk.JsonObject[] = [
			{ map: "legacy.json", request: "legacy" }, { ...taskArguments, agentId: "some-other-chief" },
			{ ...taskArguments, approved: true }, { ...taskArguments, input: " " },
			{ ...taskArguments, materials: [{ id: "seed", dockId: "input-dock", path: "seed.txt", sessionId: "forged" }] },
			{ ...taskArguments, output_rule: [{ id: "result", path: "forged.txt" }] },
		];
		for (const args of invalidArguments) await s.invoke(chief, "chief_delegate", args, true);
		await s.invoke(chief, "chief_definitions", { kind: "bots", id: "not-allowed" }, true);
		await s.invoke(chief, "chief_definitions", { kind: "tasks", id: 42 }, true);
		await s.invoke(chief, "chief_read_report", { id: taskReport.id, delegationId: "forged" }, true);
		await s.invoke(chief, "chief_read_report", { id: " " }, true);
		expect(await s.invoke<unknown>(chief, "chief_definitions", { kind: "tasks", id: "deliver" }))
			.toEqual({ taskId: "deliver", kind: "tasks", description: "Actual Task definition" });
		expect((await s.runtime.snapshot()).approvals).toEqual({});
		expect(definitions).toEqual([{ kind: "tasks", id: "deliver" }]);
		expect(reads).toEqual([]);
		expect(previews).toEqual([]);
		const denied = await s.send(chief, "chief_delegate", taskArguments);
		const approval = await s.pending(chief);
		expect(await s.runtime.answerApproval(approval.id, false)).toBe(true);
		await s.settle(denied, true);
		await s.reopen();
		expect(await s.runtime.answerApproval(approval.id, false)).toBe(true);
		expect(await s.runtime.answerApproval(approval.id, true)).toBe(false);
		expect(previews).toEqual([taskArguments]);
		expect(launches).toEqual([]);
		expect((await s.runtime.snapshot()).calls).toEqual({});
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 10000);

test("approved Task starts once, returns before its report, and the chief can explicitly read the saved report", async () => {
	const launches: (Parameters<NonNullable<NativeWorkflowOptions["launchTask"]>>[0] & { currentTask: string })[] = [];
	const reads: string[] = [];
	let currentTask = "Original Task content";
	let savedReport: typeof taskReport | undefined;
	const s = await scene({}, Date.now, {
		async prepareDelegation() { return taskPreview; },
		async launchTask(input) { launches.push({ ...input, currentTask }); return { launchId: "task-launch", stage: "starting" }; },
		async readChiefReport({ id }) {
			reads.push(id);
			if (savedReport?.id !== id) throw new Error("Report not saved");
			return savedReport;
		},
	});
	try {
		const chief = s.chief.id;
		const delegating = await s.send(chief, "chief_delegate", taskArguments);
		const approval = await s.pending(chief);
		expect(approval).toMatchObject({ args: taskArguments });
		if (approval.tool !== "chief_delegate") throw new Error("Expected chief approval");
		expect(approval.plan).toEqual(taskPreview);
		await s.parked(approval.taskId);
		await s.reopen(false);
		expect(launches).toEqual([]);
		currentTask = "Edited Task content";
		expect(await Promise.all([s.runtime.answerApproval(approval.id, true), s.runtime.answerApproval(approval.id, true)])).toEqual([true, true]);
		await s.reopen();
		expect(await s.settle<unknown>(delegating)).toEqual({ launchId: "task-launch", stage: "starting" });
		expect(launches).toEqual([{ delegationId: expect.any(String), args: taskArguments, currentTask: "Edited Task content" }]);
		expect((await s.runtime.snapshot()).calls).toEqual({});
		const report = { ...taskReport, delegationId: launches[0]!.delegationId };
		savedReport = report;
		const receive = { reportId: report.id, report };
		await expect(s.runtime.receiveChiefReport({ ...receive, reportId: "another-report" })).rejects.toThrow("mismatched report ID");
		await expect(s.runtime.receiveChiefReport({ ...receive, report: { ...report, body: { summary: "incomplete" } } })).rejects.toThrow("Invalid chief report");
		const receipts = await Promise.all([s.runtime.receiveChiefReport(receive), s.runtime.receiveChiefReport(receive)]);
		expect(receipts).toContainEqual({ received: true, process: true });
		expect(receipts).toContainEqual({ received: true, process: false });
		await (await s.harness.conversation(chief, context))!.waitForIdle(context);
		await s.reopen();
		expect(await s.runtime.answerApproval(approval.id, true)).toBe(true);
		expect(await s.runtime.receiveChiefReport(receive)).toEqual({ received: true, process: false });
		expect(launches).toHaveLength(1);
		expect(reads).toEqual([]);
		expect(await s.invoke<unknown>(chief, "chief_read_report", { id: report.id })).toEqual(report);
		expect(reads).toEqual([report.id]);
		const conversation = (await s.harness.conversation(chief, context))!;
		const messages = (await conversation.entries({}, 100, undefined, context)).items.flatMap(entry => entry.model ?? []);
		const admissions = messages.filter(message => message.role === "user").map(message => contentText(message.content))
			.filter(value => value.startsWith("Chief report\n"));
		expect(admissions).toEqual([`Chief report\nReport: ${report.id}\n\n${JSON.stringify(report)}`]);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 10000);

test("a Task startup without a reliable receipt returns an error and is not repeated", async () => {
	const launches: string[] = [];
	const s = await scene({}, Date.now, {
		async prepareDelegation() { return taskPreview; },
		async launchTask({ delegationId }) { launches.push(delegationId); return { launchId: "task-launch", stage: "" }; },
	});
	try {
		const launch = await s.send(s.chief.id, "chief_delegate", taskArguments);
		const approval = await s.pending(s.chief.id);
		expect(await s.runtime.answerApproval(approval.id, true)).toBe(true);
		await s.settle(launch, true);
		await s.reopen();
		expect(await s.runtime.answerApproval(approval.id, true)).toBe(true);
		expect(launches).toHaveLength(1);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("native workflow separates report collection, approval and three-level handoff through the shipped candidate entry", async () => {
	const s = await scene();
	try {
		const launch = await s.delegate("outer");
		const manager = launch.conversationId;
		const nodes: Record<string, Reply> = {};
		for (const nodeId of ["nested", "a", "b", "c"]) nodes[nodeId] = await s.invoke(manager, "run", { action: "dispatch", nodeId });
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "overflow" }, true);
		const outer = (await s.runtime.snapshot()).calls[launch.callId]!;
		const native = await s.harness.commit(async tx => ({
			outer: await tx.task(outer.taskId as sdk.TaskId),
			nested: await tx.task(outer.nodes.nested!.taskId as sdk.TaskId),
			conversation: await tx.conversation(nodes.nested!.conversationId),
		}), context);
		expect(native.outer?.background).toBe(true);
		expect(native.nested?.owner).toBe(outer.taskId as sdk.TaskId);
		expect(native.conversation?.owner?.taskId).toBe(outer.nodes.nested!.taskId as sdk.TaskId);

		const a = nodes.a!.conversationId;
		await s.invoke(a, "report", { body: "a progressing", can_complete: false });
		const progress = await s.invoke(manager, "collect");
		expect(progress.occupied).toBe(4);
		expect(progress.reports.some(report => report.body === "a progressing")).toBe(true);
		const waiting = await s.send(manager, "collect");
		const waiter = await until(async () => (await s.runtime.snapshot()).calls[launch.callId]?.waiter ?? undefined, "collect waiter");
		await s.parked(waiter.taskId);
		const managerRequests = s.requests.filter(messages => getCurrentTools(messages).some(tool => tool.name === "collect")).length;
		await s.reopen();
		await s.parked(waiter.taskId);
		expect(s.requests.filter(messages => getCurrentTools(messages).some(tool => tool.name === "collect")).length).toBe(managerRequests);
		await s.invoke(a, "report", { body: "a ready before approval", can_complete: true });
		const released = await s.settle(waiting);
		expect(released.occupied).toBe(3);
		expect(released.reports.some(report => report.body === "a ready before approval")).toBe(true);
		const stateAfterReport = (await s.runtime.snapshot()).calls[launch.callId]!.nodes.a!;
		expect(stateAfterReport.approved).toBeNull();
		expect(stateAfterReport.decision).toBe("pending");
		await s.invoke(manager, "run", { action: "complete", nodeId: "a", reason: "not approved" }, true);
		const aTask = await s.harness.commit(tx => tx.task(stateAfterReport.taskId as sdk.TaskId), context);
		expect(aTask?.state.status).not.toBe("terminal");
		nodes.overflow = await s.invoke(manager, "run", { action: "dispatch", nodeId: "overflow" });
		await s.invoke(a, "report", { body: "a ready before approval", can_complete: true });
		expect((await s.invoke(manager, "collect")).occupied).toBe(4);
		await s.invoke(a, "approve");

		const b = nodes.b!.conversationId;
		const manual = await s.send(b, "approve");
		const approval = await s.pending(b);
		await s.parked(approval.taskId);
		await s.reopen();
		expect(await s.runtime.answerApproval(approval.id, true)).toBe(true);
		expect((await s.settle(manual)).approvalSource).toBe("manual");
		const firstTrue = await s.invoke(b, "report", { body: "b ready", can_complete: true });
		await s.invoke(b, "report", { body: "b still needs work", can_complete: false });
		await s.invoke(manager, "run", { action: "complete", nodeId: "b", reason: "latest false" }, true);
		const secondTrue = await s.invoke(b, "report", { body: "b ready", can_complete: true });
		expect(secondTrue.reportId).not.toBe(firstTrue.reportId);

		const middle = nodes.nested!.conversationId;
		await s.invoke(middle, "approve", {}, true);
		await s.invoke(middle, "report", { body: "unfinished child", can_complete: true }, true);
		await s.invoke(middle, "report", { body: "child progressing", can_complete: false });
		const inner = await s.invoke(middle, "run", { action: "dispatch", nodeId: "nested" });
		const worker = await s.invoke(inner.conversationId, "run", { action: "dispatch", nodeId: "worker" });
		await s.invoke(worker.conversationId, "produce_artifact");
		expect(await readFile(s.artifact, "utf8")).toBe("native worker result\n");
		expect(s.artifacts).toBe(1);
		await s.invoke(worker.conversationId, "approve");
		await s.invoke(worker.conversationId, "report", { body: "artifact ready", can_complete: true, outputs: [{ id: "result", path: s.artifact }] });
		await s.invoke(inner.conversationId, "collect");
		await s.invoke(inner.conversationId, "run", { action: "complete", nodeId: "worker", reason: "accepted worker" });
		await s.invoke(inner.conversationId, "run", { action: "finish", outputs: [{ id: "result", path: s.artifact }] });
		await s.invoke(middle, "run", { action: "complete", nodeId: "nested", reason: "finish is not approval" }, true);
		await s.invoke(inner.conversationId, "approve");
		await s.invoke(inner.conversationId, "report", { body: "override child output", can_complete: true, outputs: [{ id: "result", path: "different" }] }, true);
		await s.invoke(inner.conversationId, "report", { body: "inner ready", can_complete: true });
		await s.invoke(middle, "collect");
		await s.invoke(middle, "run", { action: "complete", nodeId: "nested", reason: "accepted inner" });
		await s.invoke(middle, "run", { action: "finish", outputs: [{ id: "result", path: s.artifact }] });
		const approveMiddle = await s.send(middle, "approve");
		const middleRequest = await s.pending(middle);
		expect(await s.runtime.answerApproval(middleRequest.id, true)).toBe(true);
		await s.settle(approveMiddle);
		await s.invoke(middle, "report", { body: "middle ready", can_complete: true });
		for (const id of ["c", "overflow"]) {
			await s.invoke(nodes[id]!.conversationId, "approve");
			await s.invoke(nodes[id]!.conversationId, "report", { body: `${id} ready`, can_complete: true });
		}
		expect((await s.invoke(manager, "collect")).occupied).toBe(0);
		expect((await s.invoke(manager, "collect")).reason).toBe("no-running");
		for (const nodeId of Object.keys(nodes)) await s.invoke(manager, "run", { action: "complete", nodeId, reason: `accepted ${nodeId}` });
		const finish = await s.invoke(manager, "run", { action: "finish", outputs: [{ id: "result", path: s.artifact }] });
		expect(finish.outputs).toEqual([{ id: "result", path: s.artifact }]);
		expect((await s.invoke(manager, "run", { action: "finish", outputs: [] })).outputs).toEqual(finish.outputs);
		const before = (await s.runtime.snapshot()).calls;
		expect(Object.keys(before)).toHaveLength(3);
		const chiefResults = async () => {
			const chief = (await s.harness.conversation(s.chief.id, context))!;
			return (await chief.entries({}, 100, undefined, context)).items.flatMap(entry => entry.model ?? [])
				.filter(message => message.role === "user" && contentText(message.content).startsWith("Workflow result:"));
		};
		await until(async () => (await chiefResults()).length === 1 ? true : undefined, "chief result admission");
		await (await s.harness.conversation(s.chief.id, context))!.waitForIdle(context);
		const delivered = JSON.parse(contentText((await chiefResults())[0]!.content).split("\n").slice(1).join("\n"));
		expect(delivered).toMatchObject({ callId: launch.callId, map: "outer", outputs: finish.outputs });
		expect(delivered.reports).toContainEqual({ nodeId: "nested", body: "middle ready" });
		await s.reopen();
		expect(await chiefResults()).toHaveLength(1);
		expect(await s.runtime.answerApproval(approval.id, true)).toBe(true);
		expect(await s.runtime.answerApproval(approval.id, false)).toBe(false);
		const reopened = await s.runtime.snapshot();
		expect(reopened.calls).toEqual(before);
		expect(reopened.approvals[approval.id]).toEqual({ ...approval, status: "approved" });
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 15000);

test("frozen dependencies require explicit completion even after report collection releases capacity", async () => {
	const definitions = { steps: { limit: 1, outputs: [], nodes: {
		first: { approval: "auto" as const, outputs: [] },
		second: { approval: "auto" as const, outputs: [], dependsOn: ["first"] },
	} } };
	const s = await scene(definitions);
	try {
		const launch = await s.delegate("steps");
		definitions.steps.nodes.second.dependsOn = [];
		await s.invoke(launch.conversationId, "run", { action: "dispatch", nodeId: "second" }, true);
		const first = await s.invoke(launch.conversationId, "run", { action: "dispatch", nodeId: "first" });
		await s.invoke(first.conversationId, "report", { body: "first ready", can_complete: true });
		expect((await s.invoke(launch.conversationId, "collect")).occupied).toBe(0);
		await s.invoke(launch.conversationId, "run", { action: "dispatch", nodeId: "second" }, true);
		await s.invoke(first.conversationId, "approve");
		await s.invoke(launch.conversationId, "run", { action: "complete", nodeId: "first", reason: "accepted first" });
		const second = await s.invoke(launch.conversationId, "run", { action: "dispatch", nodeId: "second" });
		expect(second.conversationId).not.toBe(first.conversationId);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("chief Map starts only with current authority and preserves manager settings and child Dock", async () => {
	const rootDefinition: MapDefinition = { limit: 1, outputs: ["result", "trace"], nodes: {
		nested: { target: { bot: "nested-bot" }, approval: "auto", outputs: ["result", "trace"] },
	} };
	const childDefinition: MapDefinition = { limit: 1, outputs: ["result", "trace"], nodes: {
		worker: { target: { bot: "worker-bot" }, approval: "auto", outputs: ["result", "trace"] },
	} };
	const rootCwd = tmpdir();
	const childCwd = process.cwd();
	const model = { provider: "native-workflow-test", modelId: "manager" };
	const childManager = { provider: "native-workflow-test", modelId: "manager" };
	const docks: (string | undefined)[] = [];
	let chiefActive = true;
	const s = await scene({ "child.json": childDefinition }, Date.now, {
		async prepareDelegation({ input }) {
			return { kind: "map", title: "Confirm Bot delegation", message: `Manager request: ${input}`, map: "root.json", definition: rootDefinition,
				request: input, cwd: rootCwd, model, instructions: "Original manager Task instructions", thinkingLevel: "high" };
		},
		async authorizeChief() { if (!chiefActive) throw new Error("Chief authority ended"); },
		async resolveNode(input) {
			docks.push(input.dockId);
			return input.map === "root.json" ? { kind: "map", map: "child.json", dockId: "child-dock", cwd: childCwd,
				model: childManager, instructions: "Child manager Task instructions", thinkingLevel: "low" }
				: { kind: "external", input: input.target };
		},
		async startNode() { return { agentId: "external-result" }; },
		async submitNode() {},
	});
	try {
		const chief = s.chief.id;
		const args = { ...s.mapArguments("root-bot"), output_rule: [{ id: "result" }] };
		const stale = await s.send(chief, "chief_delegate", args);
		const staleApproval = await s.pending(chief);
		await s.parked(staleApproval.taskId);
		chiefActive = false;
		expect(await s.runtime.answerApproval(staleApproval.id, true)).toBe(false);
		expect(await s.runtime.answerApproval(staleApproval.id, false)).toBe(false);
		expect(await s.runtime.pendingApprovals()).toEqual([staleApproval]);
		await s.reopen(false);
		chiefActive = true;
		expect(await s.runtime.answerApproval(staleApproval.id, true)).toBe(true);
		chiefActive = false;
		await s.reopen();
		await s.settle(stale, true);
		expect(await s.runtime.answerApproval(staleApproval.id, true)).toBe(true);
		expect((await s.runtime.snapshot()).calls).toEqual({});
		chiefActive = true;
		const authorized = await s.send(chief, "chief_delegate", args);
		const approval = await s.pending(chief);
		await s.parked(approval.taskId);
		await s.reopen();
		chiefActive = true;
		expect(await s.runtime.answerApproval(approval.id, true)).toBe(true);
		const root = await s.settle(authorized);
		expect(await s.harness.snapshot(sdk.AgentDoc, root.conversationId, context))
			.toMatchObject({ model, cwd: rootCwd, instructions: "Original manager Task instructions", thinkingLevel: "high" });
		const child = await s.invoke(root.conversationId, "run", { action: "dispatch", nodeId: "nested" });
		expect(await s.harness.snapshot(sdk.AgentDoc, child.conversationId, context)).toMatchObject({ cwd: childCwd,
			model: childManager, instructions: "Child manager Task instructions", thinkingLevel: "low" });
		const worker = await s.invoke(child.conversationId, "run", { action: "dispatch", nodeId: "worker" });
		expect(docks).toEqual(["operator-dock", "child-dock"]);
		const outputs = [{ id: "result", path: s.artifact }, { id: "trace", path: join(childCwd, "trace.txt") }];
		await s.runtime.approveNode(worker.agentId!, worker.attemptId, "auto");
		await s.runtime.reportNode(worker.agentId!, { reportId: "worker-report", body: "Both files are ready.", canComplete: true, outputs });
		await s.invoke(child.conversationId, "run", { action: "complete", nodeId: "worker", reason: "Accepted both files." });
		await s.invoke(child.conversationId, "run", { action: "finish", outputs });
		await s.invoke(child.conversationId, "approve");
		await s.invoke(child.conversationId, "report", { body: "Child Map finished.", can_complete: true });
		await s.invoke(root.conversationId, "run", { action: "complete", nodeId: "nested", reason: "Accepted the child Map outputs." });
		expect((await s.invoke(root.conversationId, "run", { action: "finish", outputs })).outputs).toEqual(outputs);
		const conversation = (await s.harness.conversation(chief, context))!;
		const delivered = await until(async () => (await conversation.entries({}, 100, undefined, context)).items.flatMap(entry => entry.model ?? [])
			.filter(message => message.role === "user").map(message => contentText(message.content))
			.find(value => value.startsWith("Workflow result:\n")), "requested chief Map outputs");
		expect(JSON.parse(delivered.slice("Workflow result:\n".length)).outputs).toEqual([outputs[0]!]);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 10000);

test("chief approval re-reads its Map at delegation and each child dispatch loads a fresh definition", async () => {
	const definitions: Record<string, MapDefinition> = {
		"root.json": { limit: 2, outputs: [], nodes: {
			first: { target: { bot: "nested" }, approval: "auto", outputs: [] },
			second: { map: "child.json", approval: "auto", outputs: [] },
			missing: { map: "absent.json", approval: "auto", outputs: [] },
		} },
		"child.json": { limit: 1, request: "Never dispatched.", outputs: [], nodes: {} },
	};
	const s = await scene(definitions, Date.now, { async resolveNode() { return { kind: "map", map: "child.json" }; } });
	try {
		expect(s.loaded).toEqual([]);
		const delegating = await s.send(s.chief.id, "chief_delegate", s.mapArguments("root.json"));
		const approval = await s.pending(s.chief.id);
		if (approval.tool !== "chief_delegate" || approval.plan.kind !== "map") throw new Error("Expected a Map delegation approval");
		await s.parked(approval.taskId);
		expect(s.loaded).toEqual(["root.json"]);
		definitions["root.json"] = { ...definitions["root.json"], limit: 3 };
		await s.reopen();
		expect(await s.runtime.pendingApprovals()).toEqual([approval]);
		await s.runtime.answerApproval(approval.id, true);
		const root = await s.settle(delegating);
		const rootCall = (await s.runtime.snapshot()).calls[root.callId]!;
		expect(rootCall.definition.limit).toBe(3);
		expect(rootCall.definition.nodes).toHaveProperty("first");

		definitions["child.json"] = { limit: 1, request: "The first child request.", outputs: [], nodes: {} };
		const first = await s.invoke(root.conversationId, "run", { action: "dispatch", nodeId: "first" });
		definitions["child.json"] = { limit: 2, request: "The second child request.", outputs: [], nodes: {} };
		const second = await s.invoke(root.conversationId, "run", { action: "dispatch", nodeId: "second" });
		await s.invoke(first.conversationId, "run", { action: "finish", outputs: [] });
		await s.invoke(first.conversationId, "report", { body: "First child finished.", can_complete: true });
		await s.invoke(root.conversationId, "collect");
		await s.invoke(root.conversationId, "run", { action: "dispatch", nodeId: "missing" }, true);
		delete definitions["root.json"];
		delete definitions["child.json"];
		await s.reopen();
		const { calls } = await s.runtime.snapshot();
		expect(calls[first.attemptId]).toMatchObject({ request: "The first child request.", definition: { limit: 1 }, status: "finished" });
		expect(calls[second.attemptId]).toMatchObject({ request: "The second child request.", definition: { limit: 2 }, status: "active" });
		expect(calls[root.callId]!.nodes.missing).toBeUndefined();
		expect(s.loaded).toEqual(["root.json", "root.json", "child.json", "child.json", "absent.json"]);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("trusted external Agent approval and reports drive the same native Map handoff", async () => {
	const definitions: Maps = { "external.json": { limit: 1, outputs: ["result"], nodes: {
		prepare: { approval: "auto", outputs: ["seed"] },
		worker: { approval: "manual", target: { bot: "source-worker", task: "original-task" }, outputs: ["result"], dependsOn: ["prepare"], request: "Use the seed." },
	} } };
	const resolved: Parameters<NonNullable<NativeWorkflowOptions["resolveNode"]>>[0][] = [];
	const launched: Parameters<NonNullable<NativeWorkflowOptions["startNode"]>>[0][] = [];
	const submitted: Parameters<NonNullable<NativeWorkflowOptions["submitNode"]>>[0][] = [];
	const s = await scene(definitions, Date.now, {
		async resolveNode(input) {
			resolved.push(input);
			return { kind: "external", input: { suite: "original-suite", task: input.target.task } };
		},
		async startNode(input) {
			launched.push(input);
			const { calls } = await s.runtime.snapshot();
			expect(calls[input.parent.callId]?.nodes[input.parent.nodeId]?.attemptId).toBe(input.parent.attemptId);
			return { agentId: "original-agent" };
		},
		async submitNode(input) {
			submitted.push(input);
			const { calls } = await s.runtime.snapshot();
			expect(calls[input.parent.callId]?.nodes[input.parent.nodeId]?.execution).toEqual({ kind: "external", agentId: "original-agent" });
		},
	});
	try {
		const root = await s.delegate("external.json", "Ship the artifact requested by the operator.");
		const manager = root.conversationId;
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "worker" }, true);
		const prepare = await s.invoke(manager, "run", { action: "dispatch", nodeId: "prepare" });
		const seed = { id: "seed", path: s.artifact };
		await s.invoke(prepare.conversationId, "produce_artifact");
		await s.invoke(prepare.conversationId, "approve");
		await s.invoke(prepare.conversationId, "report", { body: "Seed ready.", can_complete: true, outputs: [seed] });
		await s.invoke(manager, "collect");
		await s.invoke(manager, "run", { action: "complete", nodeId: "prepare", reason: "Seed accepted." });

		const dispatch = await s.invoke(manager, "run", { action: "dispatch", nodeId: "worker" });
		const parent = { callId: root.callId, nodeId: "worker", attemptId: dispatch.attemptId };
		expect(dispatch).toEqual(expect.objectContaining({ agentId: "original-agent" }));
		expect(dispatch.conversationId).toBeUndefined();
		const status = await s.invoke<{ nodes: Record<string, { execution: unknown }> }>(manager, "run", { action: "status" });
		expect(status.nodes.worker.execution).toEqual({ kind: "external", agentId: "original-agent" });
		const request = "Use the seed.\n\nParent Map request:\nShip the artifact requested by the operator.";
		expect(resolved).toEqual([{ parent, map: "external.json", target: { bot: "source-worker", task: "original-task" }, request, dependencies: [{ nodeId: "prepare", outputs: [seed] }], dockId: "operator-dock" }]);
		expect(launched).toEqual([{ parent, input: { suite: "original-suite", task: "original-task" }, request, expectedOutputs: ["result"] }]);
		expect(submitted).toEqual([{ parent, input: { suite: "original-suite", task: "original-task" }, request, expectedOutputs: ["result"], agentId: "original-agent" }]);
		const waiting = await s.send(manager, "collect");
		const waiter = await until(async () => (await s.runtime.snapshot()).calls[root.callId]?.waiter ?? undefined, "external collect waiter");
		await s.parked(waiter.taskId);
		await s.reopen();
		expect(await s.runtime.nodeContext("unrelated-agent")).toBeNull();
		expect(await s.runtime.nodeContext("original-agent")).toEqual({ runId: root.callId, nodeId: "worker", executionId: dispatch.attemptId,
			autoApproved: false, approved: false, approvalSource: null });
		await expect(s.runtime.approveNode("unrelated-agent", dispatch.attemptId, "manual")).rejects.toThrow();
		await expect(s.runtime.approveNode("original-agent", prepare.attemptId, "manual")).rejects.toThrow();
		await expect(s.runtime.approveNode("original-agent", dispatch.attemptId, "auto")).rejects.toThrow();
		const output = { id: "result", path: s.artifact };
		const report = { reportId: "external-delivery-id", body: "Original Agent completed the work.", canComplete: true, outputs: [output] };
		await expect(s.runtime.reportNode("unrelated-agent", report)).rejects.toThrow();
		await expect(s.runtime.reportNode("original-agent", { ...report, outputs: [seed] })).rejects.toThrow();
		expect(await s.runtime.reportNode("original-agent", report)).toEqual({ saved: true, reportId: report.reportId });
		expect(await s.settle(waiting)).toMatchObject({ occupied: 0, reports: [{ id: report.reportId, body: report.body }] });
		await s.invoke(manager, "run", { action: "complete", nodeId: "worker", reason: "Not approved yet." }, true);
		expect(await s.runtime.approveNode("original-agent", dispatch.attemptId, "manual")).toEqual({ approved: true, executionId: dispatch.attemptId, approvalSource: "manual" });
		await s.invoke(manager, "run", { action: "complete", nodeId: "worker", reason: "Accepted the original Agent's work." });
		expect((await s.invoke(manager, "run", { action: "finish", outputs: [output] })).outputs).toEqual([output]);
		expect(await s.runtime.reportNode("original-agent", report)).toEqual({ saved: true, reportId: report.reportId });
		await expect(s.runtime.reportNode("original-agent", { ...report, body: "Changed body" })).rejects.toThrow();
		expect((await s.invoke(manager, "collect")).reports).toEqual([]);
		expect(launched).toHaveLength(1);
		expect(s.loaded).toEqual(["external.json", "external.json"]);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 10000);

test("native workflow keeps role tools isolated and cancels only the current collect", async () => {
	const s = await scene();
	try {
		const launch = await s.delegate("inner");
		const worker = await s.invoke(launch.conversationId, "run", { action: "dispatch", nodeId: "worker" });
		await s.invoke(worker.conversationId, "report", { body: "invalid identity field", can_complete: true, nodeId: "somebody-else" }, true);
		await s.invoke(worker.conversationId, "report", { body: "invalid boolean", can_complete: "true" }, true);
		expect((await s.runtime.snapshot()).calls[launch.callId]!.reports).toEqual([]);
		const collecting = await s.send(launch.conversationId, "collect");
		const waiter = await until(async () => (await s.runtime.snapshot()).calls[launch.callId]?.waiter ?? undefined, "collect waiter");
		await s.parked(waiter.taskId);
		await (await s.harness.conversation(launch.conversationId, context))!.abort(context);
		await (await s.harness.submission(collecting.submissionId, context))!.wait(context);
		const state = (await s.runtime.snapshot()).calls[launch.callId]!;
		expect(state.status).toBe("active");
		expect(state.waiter).toBeNull();
		const workerTask = await s.harness.commit(tx => tx.task(state.nodes.worker!.taskId as sdk.TaskId), context);
		expect(workerTask?.state.status).not.toBe("terminal");
		await s.invoke(worker.conversationId, "produce_artifact");
		await s.invoke(worker.conversationId, "report", { body: "survived cancellation", can_complete: true, outputs: [{ id: "result", path: s.artifact }] });
		expect((await s.invoke(launch.conversationId, "collect")).reports.some(report => report.body === "survived cancellation")).toBe(true);
		const roleSets = new Set(s.requests.map(messages => getCurrentTools(messages).map(tool => tool.name).filter(name => name !== "produce_artifact").sort().join(",")));
		expect(roleSets.has("chief_definitions,chief_delegate,chief_read_report")).toBe(true);
		expect(roleSets.has("collect,run")).toBe(true);
		expect(roleSets.has("approve,report")).toBe(true);
		const unauthorized = await s.harness.conversation(launch.conversationId, context);
		const entries = await unauthorized!.entries({}, 100, undefined, context);
		const fork = await unauthorized!.fork(entries.items[0]!.id, { ownership: { kind: "ownerless" } }, context);
		await (await fork.submit({ type: "input", content: "What role tools can I use?" }, context)).wait(context);
		expect(getCurrentTools(s.requests[s.requests.length - 1]!).map(tool => tool.name).filter(name => name !== "produce_artifact")).toEqual([]);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
});

test("end node dispatch completes on startup, produces no report, and does not occupy a slot", async () => {
	const definitions: Maps = { "end.json": { limit: 1, outputs: [], nodes: {
		prepare: { approval: "auto", outputs: [] },
		finish: { approval: "auto", outputs: [], target: { bot: "end-bot" }, dependsOn: ["prepare"], end: true },
	} } };
	const resolved: Parameters<NonNullable<NativeWorkflowOptions["resolveNode"]>>[0][] = [];
	const launched: Parameters<NonNullable<NativeWorkflowOptions["startNode"]>>[0][] = [];
	const s = await scene(definitions, Date.now, {
		async resolveNode(input) {
			resolved.push(input);
			return { kind: "end", input: { bot: input.target.bot } };
		},
		async startNode(input) {
			launched.push(input);
			return { agentId: "end-agent" };
		},
		async submitNode() {},
	});
	try {
		const root = await s.delegate("end.json", "Explore the repository.");
		const manager = root.conversationId;
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "finish" }, true);
		const prepare = await s.invoke(manager, "run", { action: "dispatch", nodeId: "prepare" });
		await s.invoke(prepare.conversationId, "approve");
		await s.invoke(prepare.conversationId, "report", { body: "Prepared.", can_complete: true, outputs: [] });
		await s.invoke(manager, "run", { action: "complete", nodeId: "prepare", reason: "Prepared." });
		const before = (await s.invoke<{ occupied: number }>(manager, "run", { action: "status" })).occupied;
		expect(before).toBe(1);
		const dispatch = await s.invoke<{ attemptId: string; agentId?: string }>(manager, "run", { action: "dispatch", nodeId: "finish" });
		expect(dispatch).toEqual(expect.objectContaining({ agentId: "end-agent" }));
		expect(launched).toEqual([expect.objectContaining({ end: true, expectedOutputs: [] })]);
		const call = (await s.runtime.snapshot()).calls[root.callId]!;
		expect(call.nodes.finish).toEqual(expect.objectContaining({ decision: "completed",
			execution: { kind: "end", agentId: "end-agent" } }));
		expect(call.nodes.finish!.latestReportIndex).toBeUndefined();
		expect(call.reports.filter(report => report.nodeId === "finish")).toEqual([]);
		expect((await s.invoke<{ occupied: number }>(manager, "run", { action: "status" })).occupied).toBe(before);
		expect(await s.runtime.nodeContext("end-agent")).toBeNull();
		await expect(s.runtime.approveNode("end-agent", dispatch.attemptId, "auto")).rejects.toThrow();
		await expect(s.runtime.reportNode("end-agent", { reportId: "end-report", body: "not a node", canComplete: true, outputs: [] })).rejects.toThrow();
		await s.invoke(manager, "collect");
		await s.send(manager, "run", { action: "finish", outputs: [] });
		expect(await until(async () => (await s.runtime.snapshot()).calls[root.callId]?.status === "finished" ? true : undefined, "finished Map")).toBe(true);
		expect(resolved[0]?.parent.nodeId).toBe("finish");
		expect(launched).toHaveLength(1);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 10000);

test("unconfirmed end node startup leaves a pending dispatch, blocks finish, and is not retried", async () => {
	const definitions: Maps = { "end.json": { limit: 1, outputs: [], nodes: {
		finish: { approval: "auto", outputs: [], target: { bot: "end-bot" }, end: true },
	} } };
	let launches = 0;
	const s = await scene(definitions, Date.now, {
		async resolveNode() { return { kind: "end", input: { bot: "end-bot" } }; },
		async startNode() { launches++; throw new Error("startup lost"); },
		async submitNode() {},
	});
	try {
		const root = await s.delegate("end.json", "Explore the repository.");
		const manager = root.conversationId;
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "finish" }, true);
		const call = (await s.runtime.snapshot()).calls[root.callId]!;
		expect(call.nodes.finish).toEqual(expect.objectContaining({ decision: "pending", execution: { kind: "end" } }));
		expect((await s.invoke<{ occupied: number }>(manager, "run", { action: "status" })).occupied).toBe(0);
		expect((await s.invoke<{ reports: unknown[] }>(manager, "collect")).reports).toEqual([]);
		await s.invoke(manager, "run", { action: "finish", outputs: [] }, true);
		await s.invoke(manager, "run", { action: "dispatch", nodeId: "finish" }, true);
		expect(launches).toBe(1);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 10000);

test("auto_close closes the completed external dispatch once and leaves other nodes alone", async () => {
	const definitions: Maps = { "close.json": { limit: 1, outputs: [], nodes: {
		worker: { target: { bot: "worker-bot" }, approval: "auto", outputs: [], autoClose: true, request: "Do the work." },
		kept: { target: { bot: "kept-bot" }, approval: "auto", outputs: [], request: "Stay open." },
	} } };
	const closes: { parent: { callId: string; nodeId: string; attemptId: string }; agentId: string }[] = [];
	const s = await scene(definitions, Date.now, {
		async resolveNode(input) { return { kind: "external", input: { bot: input.target!.bot } }; },
		async startNode(input) { return { agentId: `agent-${input.parent.nodeId}` }; },
		async submitNode() {},
		async closeNode(input) { closes.push(input); },
	});
	try {
		const root = await s.delegate("close.json");
		const manager = root.conversationId;
		const worker = await s.invoke<{ attemptId: string; agentId?: string }>(manager, "run", { action: "dispatch", nodeId: "worker" });
		await s.runtime.approveNode(worker.agentId!, worker.attemptId, "auto");
		await s.runtime.reportNode(worker.agentId!, { reportId: "close-report", body: "Ready.", canComplete: true, outputs: [] });
		const completed = await s.invoke<{ completed: boolean; autoClose?: { status: string } }>(manager, "run",
			{ action: "complete", nodeId: "worker", reason: "Accepted." });
		expect(completed).toMatchObject({ completed: true, autoClose: { status: "closed" } });
		expect(closes).toEqual([{ parent: { callId: root.callId, nodeId: "worker", attemptId: worker.attemptId }, agentId: "agent-worker" }]);
		await s.reopen();
		const replayed = await s.invoke<{ completed: boolean; autoClose?: { status: string } }>(manager, "run",
			{ action: "complete", nodeId: "worker", reason: "Accepted." });
		expect(replayed).toMatchObject({ completed: true, autoClose: { status: "closed" } });
		expect(closes).toHaveLength(1);
		await s.invoke(manager, "collect");
		const kept = await s.invoke<{ attemptId: string; agentId?: string }>(manager, "run", { action: "dispatch", nodeId: "kept" });
		await s.runtime.approveNode(kept.agentId!, kept.attemptId, "auto");
		await s.runtime.reportNode(kept.agentId!, { reportId: "kept-report", body: "Ready.", canComplete: true, outputs: [] });
		expect(await s.invoke<{ completed: boolean }>(manager, "run", { action: "complete", nodeId: "kept", reason: "Accepted." })).toEqual({ completed: true });
		expect(closes).toHaveLength(1);
		expect((await s.runtime.snapshot()).calls[root.callId]!.nodes.kept!.autoClose).toBeUndefined();
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 10000);

test("a failed auto_close is recorded without blocking completion or finish", async () => {
	const definitions: Maps = { "fail.json": { limit: 1, outputs: [], nodes: {
		worker: { target: { bot: "worker-bot" }, approval: "auto", outputs: [], autoClose: true, request: "Do the work." },
	} } };
	let attempts = 0;
	const s = await scene(definitions, Date.now, {
		async resolveNode(input) { return { kind: "external", input: { bot: input.target!.bot } }; },
		async startNode() { return { agentId: "fail-agent" }; },
		async submitNode() {},
		async closeNode() { attempts++; throw Object.assign(new Error("Host refused the close"), { code: "tab-close-failed" }); },
	});
	try {
		const root = await s.delegate("fail.json");
		const manager = root.conversationId;
		const worker = await s.invoke<{ attemptId: string; agentId?: string }>(manager, "run", { action: "dispatch", nodeId: "worker" });
		await s.runtime.approveNode(worker.agentId!, worker.attemptId, "auto");
		await s.runtime.reportNode(worker.agentId!, { reportId: "fail-report", body: "Ready.", canComplete: true, outputs: [] });
		const completed = await s.invoke<{ completed: boolean; autoClose?: { status: string; code?: string; message?: string } }>(manager, "run",
			{ action: "complete", nodeId: "worker", reason: "Accepted." });
		expect(completed).toMatchObject({ completed: true, autoClose: { status: "failed", code: "tab-close-failed", message: "Host refused the close" } });
		expect(await s.invoke<{ status: string; outputs: unknown[] }>(manager, "run", { action: "finish", outputs: [] })).toEqual({ status: "finished", outputs: [] });
		await s.reopen();
		await s.invoke(manager, "run", { action: "complete", nodeId: "worker", reason: "Accepted." });
		expect(attempts).toBe(1);
		expect((await s.runtime.snapshot()).calls[root.callId]!.nodes.worker!.autoClose).toMatchObject({ status: "failed", code: "tab-close-failed" });
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 10000);

test("auto_close on a child Map dispatch is recorded as skipped, not closed", async () => {
	const definitions: Maps = {
		"parent.json": { limit: 1, outputs: [], nodes: {
			child: { map: "leaf.json", approval: "auto", outputs: [], autoClose: true },
		} },
		"leaf.json": { limit: 1, outputs: [], nodes: {} },
	};
	let closes = 0;
	const s = await scene(definitions, Date.now, { async closeNode() { closes++; } });
	try {
		const root = await s.delegate("parent.json");
		const manager = root.conversationId;
		const child = await s.invoke<{ conversationId: sdk.ConversationId }>(manager, "run", { action: "dispatch", nodeId: "child" });
		await s.invoke(child.conversationId, "run", { action: "finish", outputs: [] });
		await s.invoke(child.conversationId, "approve");
		await s.invoke(child.conversationId, "report", { body: "Child Map finished.", can_complete: true, outputs: [] });
		await s.invoke(manager, "collect");
		const completed = await s.invoke<{ completed: boolean; autoClose?: { status: string; reason?: string } }>(manager, "run",
			{ action: "complete", nodeId: "child", reason: "Accepted." });
		expect(completed).toMatchObject({ completed: true, autoClose: { status: "skipped" } });
		expect(closes).toBe(0);
		expect(s.errors).toEqual([]);
	} finally { await s.close(); }
}, 10000);
