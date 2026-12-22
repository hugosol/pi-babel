import { defineExtension, defineImplementation } from "../../../framework/interface";
import { empty, files, string, execute, type Invoke, WORKFLOW_EXTENSION_IDS } from "./tools";

export function managerTools(invoke: Invoke) {
	return {
		definition: defineExtension({ id: WORKFLOW_EXTENSION_IDS[1], displayName: "Durable workflow manager", prompts: [{
			tag: "role", strategy: "first-enabled-run", content: "Manage only the Map in your work input. Use run status to see the current state. Dispatch ready nodes within the Map's limit, then use collect to receive new reports without polling. A true report consumed by collect releases a slot, but does not approve or complete the node. An end node completes when its Agent startup is confirmed; it produces no report and does not consume a slot. Review the latest report and actual output bindings. Once approved and ready, complete the node with your reason. Finish after all nodes are complete. Select public outputs by their declared names and use accepted file paths. If this Map declares no public outputs, finish without outputs. Never send a reason to finish. If you are also a node executor, continue with its approval and report after this Map finishes.",
		}] }),
		implementation: defineImplementation({ create: () => invoke, tools: [{
			name: "run", label: "Manage Map",
			description: "Inspect status, dispatch a ready node, accept a node's reported work, or finish this Map. Omit outputs when the Map declares none.",
			parameters: { type: "object", properties: { action: { type: "string", enum: ["status", "dispatch", "complete", "finish"] }, nodeId: string, reason: string, outputs: files }, required: ["action"], additionalProperties: false },
			execute: (state, args, delivery) => execute(state, "run", args, delivery),
		}, {
			name: "collect", label: "Collect reports",
			description: "Consume new reports. Wait natively if there is work occupying a slot and no new report.", parameters: empty,
			execute: (state, args, delivery) => execute(state, "collect", args, delivery),
		}] }),
	};
}
