import { nativeFiles } from "../tests/workflow-agent/support/native-files";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type Credential, type CredentialStore } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import * as sdk from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createNativeWorkflow } from "../entrypoints/pi-durable/durable-workflow";

const delegation = { behaviorId: "smoke", dockId: "smoke-dock", managerTaskId: "smoke-manager", materials: [], output_rule: [{ id: "result" }],
	input: "Dispatch worker, collect its report, explicitly complete worker after approval and report, then finish this Map without arguments other than action. Do not call produce_artifact yourself." };
const controlled = process.argv.includes("--controlled");
const provider = controlled ? "native-smoke" : process.env.DURABLE_PROVIDER;
const modelId = controlled ? "faux" : process.env.DURABLE_MODEL;
if (!provider || !modelId) throw new Error("Set DURABLE_PROVIDER and DURABLE_MODEL with provider-owned credentials, or use --controlled for mechanical acceptance only.");
const directory = await mkdtemp(join(tmpdir(), "native-workflow-smoke-"));
const artifact = join(directory, "result.txt");
const errors: string[] = [];
let harness: sdk.Harness | undefined;
let writes = 0;
try {
	const authFile = controlled ? undefined : process.env.DURABLE_AUTH_FILE;
	const credentials: CredentialStore | undefined = authFile ? {
		async read(id) {
			if (id !== provider) return undefined;
			const stored = JSON.parse(await readFile(authFile, "utf8")) as Record<string, Credential>;
			if (!stored[id]) throw new Error("Selected provider is missing from DURABLE_AUTH_FILE");
			return stored[id];
		},
		async list() {
			const credential = await this.read(provider);
			return credential ? [{ providerId: provider, type: credential.type }] : [];
		},
		async modify() { throw new Error("DURABLE_AUTH_FILE is read-only; refresh credentials in Pi before running this smoke"); },
		async delete() { throw new Error("DURABLE_AUTH_FILE is read-only"); },
	} : undefined;
	const models = controlled ? createModels() : builtinModels({ credentials });
	if (!controlled) {
		if (!models.getModel(provider, modelId)) throw new Error("Selected provider/model is not registered");
		if (!await models.getAuth(provider)) throw new Error("Selected provider has no configured authentication");
	}
	let selectedModel = { provider, modelId };
	if (controlled) {
		const faux = fauxProvider({ provider, api: provider });
		let managerStep = 0;
		let nodeStep = 0;
		let chiefStep = 0;
		faux.setResponses(Array.from({ length: 30 }, () => ({ messages }) => {
			const names = getCurrentTools(messages).map(tool => tool.name);
			let call: { name: string; args: sdk.JsonObject } | undefined;
			if (names.includes("chief_delegate") && chiefStep++ === 0) call = { name: "chief_delegate", args: delegation };
			else if (names.includes("run")) call = [
				{ name: "run", args: { action: "dispatch", nodeId: "worker" } },
				{ name: "collect", args: {} },
				{ name: "run", args: { action: "complete", nodeId: "worker", reason: "Accepted approved result." } },
				{ name: "run", args: { action: "finish" } },
			][managerStep++];
			else if (names.includes("approve")) call = [
				{ name: "produce_artifact", args: {} },
				{ name: "approve", args: {} },
				{ name: "report", args: { body: "The result file is ready.", can_complete: true, outputs: [{ id: "result", path: artifact }] } },
			][nodeStep++];
			return call ? fauxAssistantMessage(fauxToolCall(call.name, call.args), { stopReason: "toolUse" }) : fauxAssistantMessage("Current work is complete.");
		}));
		models.setProvider(faux.provider);
		selectedModel = { provider, modelId: faux.getModel().id };
	}
	const artifacts = sdk.defineExtension({ name: "native-smoke.artifact", tools: [sdk.defineTool({
		name: "produce_artifact", description: "Write the requested result artifact and return its absolute path. Call once, then approve and report this result.",
		parameters: { type: "object", properties: {}, additionalProperties: false }, replay: "safe",
		async execute() {
			await writeFile(artifact, "native workflow smoke result\n");
			writes++;
			return { output: [{ type: "text", text: JSON.stringify({ id: "result", path: artifact }) }] };
		},
	})] });
	async function loadMap(name: string) {
		if (name !== "smoke") throw new Error(`Unknown Map: ${name}`);
		const ports = { inputBindings: {}, outputBindings: { result: "artifact" }, outputs: ["result"] };
		return { ...ports, variables: [{ id: "artifact" }], inputs: [], limit: 1, nodes: { worker: { ...ports, approval: "auto" as const,
			request: "Call produce_artifact once. Then call approve and report with can_complete=true and the returned result path." } } };
	}
	const runtime = createNativeWorkflow(sdk, context, {
		...nativeFiles(directory),
		model: selectedModel, baseExtensions: [artifacts], loadMap,
		async prepareDelegation({ behaviorId, input }) {
			return { kind: "map", title: "Confirm Behavior delegation", message: input, map: behaviorId, definition: await loadMap(behaviorId), request: input };
		},
	});
	harness = await runtime.open(await openNodeSqliteStorage(join(directory, "workflow.sqlite")), { models, onReport: error => errors.push(String(error)) });
	const chief = await runtime.openChief();
	harness.resume();
	await chief.submit({ type: "input", content: `Delegate the smoke Map once with chief_delegate using ${JSON.stringify(delegation)}. Do not produce the artifact yourself. The isolated acceptance driver will approve this delegation.` }, context);
	const deadline = Date.now() + (controlled ? 5000 : 30000);
	let complete = false;
	while (Date.now() < deadline) {
		for (const approval of await runtime.pendingApprovals()) {
			if (approval.tool !== "chief_delegate") throw new Error("Unexpected manual approval in smoke scenario");
			if (!await runtime.answerApproval(approval.id, true)) throw new Error("Could not answer isolated chief approval");
		}
		const snapshot = await runtime.snapshot();
		const calls = Object.values(snapshot.calls);
		if (calls.length === 1 && calls[0]!.status === "finished") {
			if (calls[0]!.outputs[0]?.path !== artifact) throw new Error("Map finished with the wrong artifact");
			complete = true;
			break;
		}
		await delay(10);
	}
	if (!complete) throw new Error(`Native workflow did not finish: ${JSON.stringify(await runtime.snapshot())}`);
	if (await readFile(artifact, "utf8") !== "native workflow smoke result\n" || writes !== 1) throw new Error("Expected one actual artifact write");
	if (errors.length) throw new Error(errors.join("\n"));
	console.log(JSON.stringify({ status: "PASS", mode: controlled ? "controlled-provider" : "real-provider", entry: "entrypoints/pi-durable/durable-workflow.ts", sqlite: true, backend: false, artifactWrites: writes }));
} finally {
	if (harness) await harness.close(context);
	await rm(directory, { recursive: true, force: true });
}
