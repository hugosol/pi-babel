import { contribute, defineFacet, invalid, until } from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	admitBySessionAccess,
	type ConversationId,
	defineDoc,
	defineExtension,
	type EntryId,
	GenerationTask,
	hook,
	type HookApi,
	LiveDoc,
	type SubmissionId,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";
import {
	HarnessPlugins,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { Control, Prompt } from "./contract.ts";
import { codebase } from "./plugin.ts";
import { routing } from "./routing.generated.ts";

const branch = {
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	checkpointWhen: () => true,
} as const;
type Switch = { enabled: boolean };
const Activation = defineDoc<Switch>({
	...branch,
	kind: codebase.id("activation"),
	initial: () => ({ enabled: routing.enabled }),
});
const Progress = defineDoc<{ run?: SubmissionId; lastPrompt?: EntryId }>({
	...branch,
	kind: codebase.id("progress"),
	initial: () => ({}),
});

// A fork owns its switch. Only task ownership (a subagent) follows another conversation.
async function ownerOf(tx: Tx, id: ConversationId) {
	let record = await tx.conversation(id);
	while (record?.owner) record = await tx.conversation(record.owner.conversationId);
	if (!record) throw invalid("args", "找不到会话。");
	return record.id;
}

async function prepare(tx: Tx, api: HookApi) {
	const id = api.conversationId;
	const { run } = await tx.doc(LiveDoc, id);
	if (!run || run.taskId !== api.taskId || !run.inputs.length || run.turns > 0) return;
	const progress = await tx.doc(Progress, id);
	// The first placed input survives steering, retries and generation task changes.
	// Latch even a disabled decision: a click during tools is for the next run.
	if (progress.run === run.inputs[0]) {
		if (!progress.lastPrompt) return;
		const checkpoint = (await tx.task(api.taskId))?.state.checkpoint;
		if (
			!checkpoint ||
			typeof checkpoint !== "object" ||
			Array.isArray(checkpoint) ||
			checkpoint.phase !== "request" ||
			typeof checkpoint.cutoff !== "number"
		)
			return;
		// Recovery at the original cutoff: reuse the committed message, never append twice.
		if (progress.lastPrompt > checkpoint.cutoff) return (await tx.entry(Prompt, progress.lastPrompt))?.model?.[0];
		return;
	}
	const owner = await ownerOf(tx, id);
	const active = await tx.doc(Activation, owner);
	progress.run = run.inputs[0];
	if (!active.enabled || (owner !== id && !routing.follow)) return;
	const { identity, content } = progress.lastPrompt ? routing.next : routing.first;
	const message = { role: "user" as const, content, timestamp: api.now() };
	progress.lastPrompt = (await tx.appendEntry(Prompt, id, { data: { identity }, model: [message] })).id;
	return message;
}

export default defineFacet((host) => {
	contribute(host, codebase.id("agent"), (self) => {
		const session = self.registry(SessionHarness);
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: codebase.id("routing"),
				hooks: [
					hook(GenerationTask, {
						async beforeRequest(request, api, ctx) {
							const open = session.value;
							if (!open || open.closing) return;
							const prompt = await open.durable.commit((tx) => prepare(tx, api), ctx);
							// This request already read history at its cutoff. Later requests see the entry.
							if (prompt) return { messages: [...request.messages, prompt] };
						},
					}),
				],
			}),
		]);
	});

	host.serve(
		Control,
		({ conversation }, principal, _admission, self) => {
			const session = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			const id = conversationId(conversation);
			if (conversationKey(id) !== conversation) throw invalid("args", "无效的对话。");
			const owner = self.follow(session, async (open: OpenHarness, _, ctx) => ({
				value: await open.durable.commit((tx) => ownerOf(tx, id), ctx),
				detach() {},
			}));
			const state = self.follow<OpenHarness, Readonly<Switch>>(session, async (open, observer, ctx) => {
				const target = await until(owner, () => true, ctx);
				await open.durable.commit(async (tx) => {
					await tx.doc(Activation, target);
				}, ctx);
				return (await open.durable.observeDoc(Activation, target, observer, ctx))!;
			});
			return {
				enabled: () => self.derive([state], ([s]) => s.enabled),
				inherited: () => self.derive([owner], ([target]) => target !== id),
				async setEnabled({ enabled }, ctx) {
					if (principal?.kind !== "person") throw invalid("args", "仅支持用户操作。");
					const open = (await until(session, (value) => value !== undefined, ctx))!;
					await open.durable.commit(async (tx) => {
						const target = await ownerOf(tx, id);
						const activation = await tx.doc(Activation, target);
						const current = settings.value;
						if (open.closing || !current?.known || current.ended || current.main !== conversation || target !== id)
							throw invalid("args", "请在当前主对话中切换。");
						activation.enabled = enabled;
					}, ctx);
					return null;
				},
			};
		},
		{ admit: admitBySessionAccess(Control) },
	);
});
