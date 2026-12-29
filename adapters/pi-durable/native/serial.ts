import type { Context } from "@earendil-works/chord/context";
import type {
	AgentState, ConversationId, Harness, Observation, Observer, Submission, Tx, UserInput,
} from "@earendil-works/pi-durable";
import { toggleActivation } from "../../../framework/behaviors/control";
import { orderedMarkerLines } from "../../../framework/behaviors/marker";
import { readsOwnerState } from "../../../framework/behaviors/state-scope";
import { activationField, statePersistence } from "../../../framework/core/definition";
import { startupChoiceOf } from "../../../framework/core/startup";
import type { ExtensionDefinition } from "../../../framework/interface";
import type { FeedbackTransport } from "../../../framework/interface/feedback";
import type { PromptContribution } from "../../../framework/runtime/port";
import type { DurableSDK } from "..";
import { composeInput, getVisibleContent } from "./input";

type Binding = {
	definition: ExtensionDefinition;
	command: { name: string; description?: string };
	key: string;
	plan(contributed: ReadonlySet<string>): PromptContribution | undefined;
};
type Controls = { values: Record<string, boolean>; contributed: string[] };
type Feedback = FeedbackTransport["notify"];

// A fork's parent supplies history, never authority. Only task ownership leads to another Owner.
async function ownerOf(tx: Tx, id: ConversationId): Promise<ConversationId> {
	let record = await tx.conversation(id);
	while (record?.owner) record = await tx.conversation(record.owner.conversationId);
	if (!record) throw new Error(`Unknown Durable conversation or owner: ${id}`);
	return record.id;
}

export function createSerialControls(sdk: DurableSDK, context: Context, harness: () => Harness) {
	const bindings = new Map<string, Binding>();
	const feedback = new Map<ConversationId, Set<Feedback>>();
	const controls = sdk.defineDoc<Controls>({
		kind: "pi-babel.controls", version: 1, scope: "conversation", history: "rewindable", fork: "asOf",
		initial: () => ({ values: {}, contributed: [] }),
		checkpointWhen: () => true,
	});

	function register(definition: ExtensionDefinition, policy: string, plan: Binding["plan"]) {
		const command = definition.commands?.[0];
		if (definition.commands?.length !== 1 || command?.type !== "toggle" || command.state !== activationField(definition)
			|| statePersistence(definition) !== "session-entry" || definition.prompts?.some(slot => slot.condition !== undefined)) {
			throw new Error("Durable serial input requires one persisted toggle and unconditional prompt slots");
		}
		if (startupChoiceOf(definition, policy) !== false) throw new Error("Durable serial input requires manual startup");
		bindings.set(definition.id, {
			definition, command: { name: command.name, description: command.description },
			key: `${definition.id}:${command.state}`, plan,
		});
	}

	// The deployment opens the Harness with an empty default selection. Resolve the stored
	// selection in the same transaction as input admission, not from an earlier agent snapshot.
	function selected(agent: Readonly<AgentState>): Binding[] {
		const selection = agent.extensions;
		const names = Array.isArray(selection) ? selection : selection?.add ?? [];
		const removed = Array.isArray(selection) ? undefined : selection?.remove;
		const active: Binding[] = [];
		for (const name of names) {
			const binding = bindings.get(name);
			if (binding && !removed?.includes(name) && !active.includes(binding)) active.push(binding);
		}
		return active;
	}

	function enabled(binding: Binding, state: Readonly<Controls>, inherited: boolean) {
		return readsOwnerState(binding.definition, inherited ? "inherited" : "owner") && state.values[binding.key] === true;
	}

	async function listCommands(id: ConversationId) {
		return harness().commit(async tx => {
			if (await ownerOf(tx, id) !== id) return [];
			return selected(await tx.doc(sdk.AgentDoc, id)).map(binding => ({ ...binding.command }));
		}, context);
	}

	async function executeCommand(id: ConversationId, name: string, _args = ""): Promise<void> {
		const notice = await harness().commit(async tx => {
			if (await ownerOf(tx, id) !== id) return;
			const matches = selected(await tx.doc(sdk.AgentDoc, id)).filter(binding => binding.command.name === name);
			if (matches.length !== 1) throw new Error(`Unknown or ambiguous Durable command: ${name}`);
			const [binding] = matches;
			const state = await tx.doc(controls, id);
			const next = toggleActivation(binding.definition, enabled(binding, state, false));
			state.values[binding.key] = next.value;
			return next;
		}, context);
		if (!notice) return;
		const listeners = feedback.get(id);
		if (!listeners) process.stderr.write(`${notice.message}\n`);
		else for (const listener of listeners) listener(notice.level, notice.message);
	}

	function subscribeFeedback(id: ConversationId, listener: Feedback) {
		harness();
		const listeners = feedback.get(id) ?? new Set<Feedback>();
		listeners.add(listener);
		feedback.set(id, listeners);
		return () => {
			listeners.delete(listener);
			if (!listeners.size) feedback.delete(id);
		};
	}

	async function subscribeMarkers(id: ConversationId, listener: (lines: readonly string[]) => void) {
		const host = harness();
		const owner = await host.commit(async tx => {
			const owner = await ownerOf(tx, id);
			await tx.doc(controls, owner);
			return owner;
		}, context);
		let agent: Readonly<AgentState> | undefined;
		let state: Readonly<Controls> | undefined;
		let previous: readonly string[] | undefined;
		let closed = false;
		function publish() {
			if (closed || !state || !agent) return;
			const lines = [];
			for (const binding of selected(agent)) {
				const { id: extensionId, marker } = binding.definition;
				if (marker && enabled(binding, state, id !== owner)) lines.push({ id: extensionId, text: marker.text });
			}
			const next = orderedMarkerLines(lines);
			if (previous && previous.length === next.length && previous.every((line, i) => line === next[i])) return;
			previous = next;
			listener(next);
		}
		// Durable observers only capture committed facts on the Session line. Client callbacks
		// must run outside it, and advances may arrive before observeDoc resolves.
		function observe<T>(set: (value: Readonly<T>) => void): Observer<Readonly<T>> {
			return {
				advance(call) {
					if (call.kind !== "value") return;
					set(call.value);
					queueMicrotask(publish);
				},
				end() { closed = true; },
			};
		}
		const selection = await host.observeDoc(sdk.AgentDoc, id, observe<AgentState>(value => { agent = value; }), context);
		if (!selection) throw new Error(`Missing agent for conversation ${id}`);
		agent ??= selection.value;
		let activation: Observation<Readonly<Controls>> | undefined;
		const detach = () => {
			closed = true;
			selection.detach();
			activation?.detach();
		};
		try {
			activation = await host.observeDoc(controls, owner, observe<Controls>(value => { state = value; }), context);
			if (!activation) throw new Error(`Missing controls for owner ${owner}`);
			state ??= activation.value;
			publish();
			return detach;
		} catch (error) {
			detach();
			throw error;
		}
	}

	async function submitInput(id: ConversationId, input: UserInput): Promise<Submission> {
		const host = harness();
		const conversation = await host.conversation(id, context);
		if (!conversation) throw new Error(`Unknown Durable conversation: ${id}`);
		const submissionId = await conversation.commit(async tx => {
			// whenBusy alone still admits queued work left behind by a failed run.
			if ((await tx.doc(sdk.LiveDoc, id)).run || (await tx.doc(sdk.InboxDoc, id)).items.length) {
				throw new sdk.ConversationBusy(id);
			}
			const owner = await ownerOf(tx, id);
			const state = await tx.doc(controls, owner);
			const branch = id === owner ? state : await tx.doc(controls, id);
			const seen = new Set(branch.contributed);
			const prompts: PromptContribution[] = [];
			for (const binding of selected(await tx.doc(sdk.AgentDoc, id))) {
				if (!enabled(binding, state, id !== owner)) continue;
				const prompt = binding.plan(seen);
				if (!prompt) continue;
				prompts.push(prompt);
				if (!seen.has(prompt.identity)) branch.contributed.push(prompt.identity);
			}
			return conversation.admit(tx, composeInput(input, prompts));
		}, context);
		host.resume();
		const submission = await host.submission(submissionId, context);
		if (!submission) throw new Error(`Missing committed submission: ${submissionId}`);
		return submission;
	}

	return {
		register,
		close: () => feedback.clear(),
		host: { listCommands, executeCommand, subscribeFeedback, subscribeMarkers, submitInput, getVisibleContent },
	};
}
