import { defineExtension, defineImplementation } from "../../../framework/interface";
import { empty, files, string, execute, type Invoke, WORKFLOW_EXTENSION_IDS } from "./tools";

export function nodeTools(invoke: Invoke) {
	return {
		definition: defineExtension({ id: WORKFLOW_EXTENSION_IDS[2], displayName: "Durable workflow node", prompts: [{
			tag: "role", strategy: "first-enabled-run", content: "Execute only the node in your work input. Use available tools to do the work and produce the required files. Report progress or blockers with can_complete=false. When the work is ready, call approve, then report with can_complete=true and absolute paths under the requested local names. Only ready reports update candidates. Check received and missing. Supply missing files or correct an address in another ready report without repeating approval. Omit outputs when none are requested. A refusal does not complete or fail the node. If you manage a child Map, finish that Map first and omit outputs from your ready report. The parent manager decides whether to complete the node.",
		}] }),
		implementation: defineImplementation({ create: () => invoke, tools: [{
			name: "approve", label: "Approve node outputs",
			description: "Record approval for this dispatch. Manual approval requires an operator answer.", parameters: empty,
			execute: (state, args, delivery) => execute(state, "approve", args, delivery),
		}, {
			name: "report", label: "Report node work",
			description: "Send work, progress, or blockers to this node's manager, with actual named output bindings when available.",
			parameters: { type: "object", properties: { body: string, can_complete: { type: "boolean" }, outputs: files }, required: ["body", "can_complete"], additionalProperties: false },
			execute: (state, args, delivery) => execute(state, "report", args, delivery),
		}] }),
	};
}
