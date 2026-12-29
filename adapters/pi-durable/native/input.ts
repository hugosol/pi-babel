import type { EntryRecord, InputSubmissionDraft, UserInput } from "@earendil-works/pi-durable";
import type { PromptContribution } from "../../../framework/runtime/port";

const inputKind = "pi-babel.input";

export function composeInput(input: UserInput, contributions: readonly PromptContribution[]): InputSubmissionDraft {
	if (contributions.length === 0) return { type: "input", content: input, whenBusy: "reject" };

	const content: UserInput = typeof input === "string" ? [{ type: "text", text: input }] : [...input];
	const visibleBlocks = content.length;
	const hiddenIdentities: string[] = [];
	for (const contribution of contributions) {
		content.push({ type: "text", text: contribution.content });
		hiddenIdentities.push(contribution.identity);
	}
	return {
		type: "input",
		content,
		whenBusy: "reject",
		entry: {
			kind: inputKind,
			data: { originalShape: typeof input === "string" ? "string" : "blocks", visibleBlocks, hiddenIdentities },
		},
	};
}

export function getVisibleContent(entry: EntryRecord): UserInput | undefined {
	if (entry.model?.length !== 1) return undefined;
	const [message] = entry.model;
	if (message?.role !== "user") return undefined;
	const { content } = message;
	const { kind, data } = entry;
	if (kind === "pi.user") return data === undefined ? content : undefined;
	if (kind !== inputKind || !Array.isArray(content) || !data || typeof data !== "object" || Array.isArray(data)) {
		return undefined;
	}

	// Each hidden identity accounts for one trailing text block. Never display an unverified prefix.
	const { originalShape, visibleBlocks, hiddenIdentities } = data;
	if (!Array.isArray(hiddenIdentities) || hiddenIdentities.length === 0
		|| visibleBlocks !== content.length - hiddenIdentities.length || visibleBlocks < 0) return undefined;
	for (const [index, identity] of hiddenIdentities.entries()) {
		if (typeof identity !== "string" || identity.length === 0 || content[visibleBlocks + index]?.type !== "text") {
			return undefined;
		}
	}
	if (originalShape === "blocks") return content.slice(0, visibleBlocks);
	const [first] = content;
	if (originalShape === "string" && visibleBlocks === 1 && first?.type === "text") return first.text;
	return undefined;
}
