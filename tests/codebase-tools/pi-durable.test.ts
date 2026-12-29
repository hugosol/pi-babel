import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, type TranscriptContext } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { createPiDurableDeployment } from "../../adapters/pi-durable";
import codebaseTools from "../../entrypoints/pi-durable/codebase-tools";
import { INIT_PROMPT, REMINDER_PROMPT } from "../../extensions/codebase-tools/shared-logic/prompts";

const marker = ["◈ codeBaseTools"];
const blocks = (...values: string[]) => values.map(text => ({ type: "text" as const, text }));

async function open(storage: sdk.Storage = new sdk.MemoryStorage(), maxRetries = 0) {
	const deployment = createPiDurableDeployment(sdk, context);
	const extension = codebaseTools(deployment);
	const models = createModels();
	const faux = fauxProvider({ provider: "durable-codebase-test", api: "durable-codebase-test" });
	models.setProvider(faux.provider);
	const agent = { model: { provider: faux.provider.id, modelId: faux.getModel().id }, extensions: [extension] };
	const harness = await deployment.open(storage, { models, settings: { retry: { maxRetries, baseDelayMs: 1 }, afterFailedRun: "keep" } });
	const root = await harness.root(context, { agent });
	const toggle = async (conversation = root) => deployment.executeCommand(conversation.id, "codebase-tools", "");
	async function turn(input: sdk.UserInput, conversation = root) {
		let request!: TranscriptContext["messages"];
		faux.setResponses([({ messages }) => {
			request = structuredClone(messages);
			return fauxAssistantMessage("Answered.");
		}]);
		const result = await (await deployment.submitInput(conversation.id, input)).wait(context);
		expect(result).toMatchObject({ type: "input", status: "done" });
		const users = request.flatMap(message => message.role === "user" ? [message.content] : []);
		return { entry: result.entry!, request, users, lastUser: users[users.length - 1] };
	}
	async function visible(conversation = root) {
		const { entries } = await conversation.context(context);
		return entries.map(entry => deployment.getVisibleContent(entry)).filter(content => content !== undefined);
	}
	return { deployment, harness, root, agent, faux, toggle, turn, visible };
}

test("manual toggles publish current markers and feedback, and hide only appended prompt blocks", async () => {
	const { deployment, harness, root, toggle, turn, visible } = await open();
	try {
		const unselected = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		expect(await deployment.listCommands(unselected.id)).toEqual([]);
		expect((await deployment.listCommands(root.id)).map(command => command.name)).toEqual(["codebase-tools"]);
		let lines: readonly string[] | undefined;
		const feedback: [string, string][] = [];
		const stopMarkers = await deployment.subscribeMarkers(root.id, current => { lines = current; });
		const stopFeedback = deployment.subscribeFeedback(root.id, (level, message) => feedback.push([level, message]));
		expect(lines).toEqual([]);
		const off = await turn("off");
		await toggle();
		expect(lines).toEqual(marker);
		const first = await turn(INIT_PROMPT);
		const original = blocks("Keep these blocks", REMINDER_PROMPT);
		const next = await turn(original);
		await toggle();
		expect(lines).toEqual([]);
		const disabled = await turn("off again");
		stopMarkers();
		stopFeedback();
		await toggle();
		const resumed = await turn("back on");
		expect(lines).toEqual([]);
		expect(feedback).toEqual([["info", "codeBaseTools enabled"], ["info", "codeBaseTools disabled"]]);
		expect(resumed.users).toEqual([
			"off", blocks(INIT_PROMPT, INIT_PROMPT), blocks("Keep these blocks", REMINDER_PROMPT, REMINDER_PROMPT),
			"off again", blocks("back on", REMINDER_PROMPT),
		]);
		expect(await visible()).toEqual(["off", INIT_PROMPT, original, "off again", "back on"]);
		for (const [before, after] of [[off, first], [first, next], [next, disabled], [disabled, resumed]] as const) {
			expect(after.request.slice(0, before.request.length)).toEqual(before.request);
		}
	} finally { await harness.close(context); }
});

test("reopen restores activation and progress; an ownerless fork takes both at its input cutoff", async () => {
	const directory = await mkdtemp(join(tmpdir(), "codebase-durable-"));
	try {
		const before = await open(await openNodeJsonlStorage(directory, context));
		let cutoff: sdk.EntryId;
		try {
			await before.toggle();
			cutoff = (await before.turn("original")).entry;
		} finally { await before.harness.close(context); }

		const { deployment, harness, root, agent, toggle, turn, visible } = await open(await openNodeJsonlStorage(directory, context));
		try {
			let lines: readonly string[] | undefined;
			const stop = await deployment.subscribeMarkers(root.id, current => { lines = current; });
			expect(lines).toEqual(marker);
			stop();
			expect((await turn("after restart")).users).toEqual([blocks("original", INIT_PROMPT), blocks("after restart", REMINDER_PROMPT)]);
			await toggle();
			const fork = await root.fork(cutoff, { ownership: { kind: "ownerless" }, agent }, context);
			expect((await turn("branch", fork)).users).toEqual([blocks("original", INIT_PROMPT), blocks("branch", REMINDER_PROMPT)]);
			expect(await visible(fork)).toEqual(["original", "branch"]);
			expect((await turn("source")).lastUser).toBe("source");
			await toggle(fork);
			await toggle();
			expect((await turn("branch off", fork)).lastUser).toBe("branch off");
			expect((await turn("source on")).lastUser).toEqual(blocks("source on", REMINDER_PROMPT));
		} finally { await harness.close(context); }
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test("a task-owned child follows its owner, cannot toggle it and consumes its own init", async () => {
	const { deployment, harness, root, agent, faux, toggle, turn } = await open();
	const release = Promise.withResolvers<void>();
	try {
		await toggle();
		faux.setResponses([async () => { await release.promise; return fauxAssistantMessage("Delegated."); }]);
		const active = await deployment.submitInput(root.id, "delegate");
		const live = await harness.snapshot(sdk.LiveDoc, root.id, context);
		const child = await harness.createConversation({ ownership: { kind: "task", taskId: live!.run!.taskId }, agent }, context);
		release.resolve();
		expect((await active.wait(context)).status).toBe("done");

		let childLines: readonly string[] | undefined;
		const stop = await deployment.subscribeMarkers(child.id, current => { childLines = current; });
		expect(childLines).toEqual(marker);
		expect(await deployment.listCommands(child.id)).toEqual([]);
		await toggle(child);
		expect((await turn("child", child)).users).toEqual([blocks("child", INIT_PROMPT)]);
		expect((await turn("owner")).lastUser).toEqual(blocks("owner", REMINDER_PROMPT));
		await toggle();
		expect(childLines).toEqual([]);
		expect((await turn("disabled", child)).lastUser).toBe("disabled");
		await toggle();
		expect(childLines).toEqual(marker);
		expect((await turn("enabled", child)).lastUser).toEqual(blocks("enabled", REMINDER_PROMPT));
		stop();
	} finally {
		release.resolve();
		await harness.close(context);
	}
});

test("selection changes preserve State and retries replay the same combined input", async () => {
	const { deployment, harness, root, agent, faux, toggle } = await open(undefined, 1);
	try {
		const frames: (readonly string[])[] = [];
		const stop = await deployment.subscribeMarkers(root.id, lines => frames.push(lines));
		await toggle();
		await root.configure({ extensions: [] }, context);
		expect(await deployment.listCommands(root.id)).toEqual([]);
		await root.configure({ extensions: agent.extensions }, context);
		expect(frames).toEqual([[], marker, [], marker]);
		stop();
		const sent: TranscriptContext["messages"][] = [];
		faux.setResponses([
			({ messages }) => {
				sent.push(structuredClone(messages));
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });
			},
			({ messages }) => {
				sent.push(structuredClone(messages));
				return fauxAssistantMessage("Done");
			},
		]);
		const submission = await deployment.submitInput(root.id, "review");
		expect((await submission.wait(context)).status).toBe("done");
		expect(sent[0][sent[0].length - 1].content).toEqual(blocks("review", INIT_PROMPT));
		expect(sent[1]).toEqual(sent[0]);
	} finally { await harness.close(context); }
});

test("serial input rejects a busy run and an idle inbox without consuming init or changing the queue", async () => {
	const { deployment, harness, root, faux, toggle, turn } = await open();
	const release = Promise.withResolvers<void>();
	try {
		await toggle();
		faux.setResponses([async () => {
			await release.promise;
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Model failed" });
		}]);
		const active = await root.submit({ type: "input", content: "native" }, context);
		await expect(deployment.submitInput(root.id, "busy")).rejects.toBeInstanceOf(sdk.ConversationBusy);
		const queued = await root.submit({ type: "input", content: "queued", whenBusy: "followUp" }, context);
		release.resolve();
		expect(await active.wait(context)).toMatchObject({ status: "unanswered", reason: "model_error" });
		await root.waitForIdle(context);
		expect((await queued.status(context)).status).toBe("queued");
		await expect(deployment.submitInput(root.id, "pending")).rejects.toBeInstanceOf(sdk.ConversationBusy);
		expect((await harness.inspect(context)).submissions.map(item => item.id)).toEqual([queued.id]);
		expect(await queued.abort(context)).toBe("aborted");
		expect((await turn("accepted")).lastUser).toEqual(blocks("accepted", INIT_PROMPT));
	} finally {
		release.resolve();
		await harness.close(context);
	}
});
