import { nativeFiles } from "./native-files";
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { contentText, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createNativeWorkflow } from "../../../entrypoints/pi-durable/durable-workflow";

export type FaultPoint = "wait-before" | "wait-after" | "report-after" | "consume-after";
export type Command = { id: string; conversationId: sdk.ConversationId; tool: string; args: sdk.JsonObject };
export type Submitted = Command & { submissionId: sdk.SubmissionId };
export type Operation = "arm" | "snapshot" | "approvals" | "approve" | "idle" | "task" | "send" | "settle" | "close";
export type Message = { id?: number; event?: "ready" | "fault" | "error"; result?: unknown; error?: string };
export type Fault = {
	point: FaultPoint;
	committed: boolean;
	operations: ReadonlyArray<readonly [string, ReadonlyArray<string | number>, ...unknown[]]>;
};

const directory = process.argv[2]!;
let armed: FaultPoint | undefined;
function publish(message: Message): void { process.send!(message); }
// A parent test failure must not leave a parked fixture process behind.
process.on("disconnect", () => process.exit(1));
const models = createModels();
const provider = fauxProvider({ provider: "collect-crash", api: "collect-crash" });
provider.setResponses(Array.from({ length: 200 }, () => ({ messages }) => {
	appendFileSync(join(directory, "requests.jsonl"), JSON.stringify({ manager: getCurrentTools(messages).some(tool => tool.name === "collect"), messages }) + "\n");
	const input = messages.filter(message => message.role === "user").map(message => contentText(message.content)).reverse().find(text => text.startsWith("crash-command:"));
	if (input) {
		const command = JSON.parse(input.slice("crash-command:".length)) as Command;
		const issued = messages.some(message => message.role === "assistant" && message.content.some(part => part.type === "toolCall" && part.id === command.id));
		if (!issued) return fauxAssistantMessage(fauxToolCall(command.tool, command.args, { id: command.id }), { stopReason: "toolUse" });
	}
	return fauxAssistantMessage("Observed.");
}));
models.setProvider(provider.provider);
const storage = await openNodeSqliteStorage(join(directory, "workflow.sqlite"));
const commit = storage.commit.bind(storage);
storage.commit = async (batches, receive, ctx) => {
	const changes = batches.flat().filter(write => write.type === "document.change");
	const operations = changes.flatMap(write => write.content.kind === "delta" ? write.content.ops : []) as Fault["operations"];
	const point = armed;
	const hit = point && operations.some(([operation, path, value]) => {
		if (point.startsWith("wait-")) return operation === "s" && path[path.length - 1] === "waiter" && value !== null;
		if (point === "report-after") return operation === "p" && path[path.length - 1] === "reports";
		return operation === "s" && path[0] === "collections";
	});
	if (!hit) return commit(batches, receive, ctx);
	armed = undefined;
	if (point !== "wait-before") {
		// Withhold runtime acknowledgement only after the actual SQLite COMMIT succeeds.
		const result = await commit(batches, () => {}, ctx);
		assert.equal(result.kind, "stored");
		assert.equal(result.stored, batches.length);
	}
	const fault: Fault = { point, committed: point !== "wait-before", operations };
	writeFileSync(join(directory, "fault.json"), JSON.stringify({ ...fault, batches }, null, 2));
	publish({ event: "fault", result: fault });
	return await new Promise<never>(() => {});
};
async function loadMap(name: string) {
	if (name !== "sample") throw new Error(`Unknown Map: ${name}`);
	const ports = { inputBindings: {}, outputBindings: {}, outputs: [] };
	return { ...ports, limit: 1, variables: [], inputs: [], nodes: {
		worker: { ...ports, approval: "auto" as const }, next: { ...ports, approval: "auto" as const },
	} };
}
const runtime = createNativeWorkflow(sdk, context, {
	...nativeFiles(directory),
	loadMap,
	async prepareDelegation({ behaviorId, input }) {
		return { kind: "map", title: "Confirm Behavior delegation", message: input, map: behaviorId, definition: await loadMap(behaviorId), request: input };
	},
	model: { provider: provider.provider.id, modelId: provider.getModel().id },
});
const harness = await runtime.open(storage, { models, onReport: error => publish({ event: "error", error: String(error) }) });
const chief = await runtime.openChief();
harness.resume();
process.on("message", async (message: { id: number; op: Operation; data: unknown }) => {
	const { id, op, data } = message;
	try {
		let result: unknown;
		switch (op) {
			case "arm": armed = data as FaultPoint; result = true; break;
			case "snapshot": result = await runtime.snapshot(); break;
			case "approvals": result = await runtime.pendingApprovals(); break;
			case "approve": result = await runtime.answerApproval(data as string, true); break;
			case "idle": await (await harness.conversation(data as sdk.ConversationId, context))!.waitForIdle(context); result = true; break;
			case "task": result = await harness.commit(tx => tx.task(data as sdk.TaskId), context); break;
			case "send": {
				const command = data as Command;
				const conversation = (await harness.conversation(command.conversationId, context))!;
				const submission = await conversation.submit({ type: "input", requestId: command.id, content: "crash-command:" + JSON.stringify(command) }, context);
				result = { ...command, submissionId: submission.id } satisfies Submitted;
				break;
			}
			case "settle": {
				const command = data as Submitted;
				const submission = (await harness.submission(command.submissionId, context))!;
				assert.equal((await submission.wait(context)).status, "done");
				const conversation = (await harness.conversation(command.conversationId, context))!;
				const entries = await conversation.entries({}, 500, undefined, context);
				const results = entries.items.flatMap(entry => entry.model ?? []).filter(message => message.role === "toolResult" && message.toolCallId === command.id);
				assert.equal(results.length, 1, "one tool result for the original call");
				const output = results[0]!;
				assert.equal(output.role, "toolResult");
				assert.ok(!output.isError, contentText(output.content));
				result = JSON.parse(contentText(output.content));
				break;
			}
			case "close":
				await harness.close(context);
				process.send!({ id, result: true }, () => process.exit(0));
				return;
		}
		publish({ id, result });
	} catch (error) { publish({ id, error: error instanceof Error ? error.stack : String(error) }); }
});
publish({ event: "ready", result: chief.id });
