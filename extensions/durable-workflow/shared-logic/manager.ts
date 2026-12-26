import { defineExtension, defineImplementation } from "../../../framework/interface";
import { empty, string, execute, type Invoke, WORKFLOW_EXTENSION_IDS } from "./tools";

export function managerTools(invoke: Invoke) {
	return {
		definition: defineExtension({ id: WORKFLOW_EXTENSION_IDS[1], displayName: "Durable workflow manager", prompts: [{
			tag: "role", strategy: "first-enabled-run", content: "Manage only the Map in your work input. Use run status to see the current state. Dispatch ready nodes within the Map's limit, then use collect to receive new reports without polling. A true report consumed by collect releases a slot, but does not approve or complete the node. An end node completes when its Agent startup is confirmed; it produces no report and does not consume a slot. Use run bind_input with a public input id and absolute file path to supply an unbound input. This cannot replace a file. Check missing inputs and cumulative candidates in status. Once approved and ready, complete the node with a reason to bind all its outputs. After all nodes complete, use run finish with only the action. The Map selects public outputs automatically. For a direct chief delegation, finish also approves and delivers the result once. Do not send another report to the chief. If you are also a node executor, continue with its approval and report after this Map finishes.",
		}] }),
		implementation: defineImplementation({ create: () => invoke, tools: [{
			name: "run", label: "Manage Map",
			description: "Inspect status, bind one missing public input with id and path, dispatch a ready node, complete a node with a reason, or finish with no other arguments.",
			parameters: { type: "object", properties: { action: { type: "string", enum: ["status", "bind_input", "dispatch", "complete", "finish"] }, id: string, path: string, nodeId: string, reason: string }, required: ["action"], additionalProperties: false },
			execute: (state, args, delivery) => execute(state, "run", args, delivery),
		}, {
			name: "collect", label: "Collect reports",
			description: "Consume new reports. Wait natively if there is work occupying a slot and no new report.", parameters: empty,
			execute: (state, args, delivery) => execute(state, "collect", args, delivery),
		}] }),
	};
}
