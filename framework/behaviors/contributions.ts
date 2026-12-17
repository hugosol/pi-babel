import { BOUND_PROMPT_STRATEGIES } from "../core/definition";
import type { ExtensionDefinition } from "../interface/details/definition";
import type { ExtensionImplementation } from "../interface/details/implementation";
import type { BoundTool, HarnessPort, PromptContribution } from "../runtime/port";

/** Tool registration and Prompt planning share the extension binding's delivery lifetime. */
export function createContributionBinding(
	definition: ExtensionDefinition,
	tools: readonly BoundTool[],
	delivering: () => boolean,
	conditions?: {
		readonly predicates: NonNullable<ExtensionImplementation["promptConditions"]>;
		readonly reportDiagnostic: HarnessPort["reportDiagnostic"];
	},
) {
	return {
		registerTools(port: Pick<HarnessPort, "registerTool">) {
			for (const tool of tools) {
				port.registerTool?.({ ...tool, execute: (params, delivery) => {
					if (!delivering()) throw new Error("Tool implementation is disposed");
					return tool.execute(params, delivery);
				} });
			}
		},
		planPrompt(contributed: ReadonlySet<string>, input?: string): PromptContribution | undefined {
			if (!delivering() || !definition.prompts) return undefined;
			// Try pending first slots before evaluating any repeating conditions.
			for (const strategy of BOUND_PROMPT_STRATEGIES) {
				for (const slot of definition.prompts) {
					if (slot.strategy !== strategy) continue;
					const identity = `${definition.id}:${slot.tag}`;
					if (strategy === "first-enabled-run" && contributed.has(identity)) continue;
					if (slot.condition !== undefined) {
						if (!input || !conditions) continue;
						try {
							if (!conditions.predicates[slot.condition](input)) continue;
						} catch {
							// Extension errors can embed the input or prompt text.
							conditions.reportDiagnostic(`${identity}: prompt condition failed`);
							continue;
						}
					}
					return { identity, content: slot.content, display: false, attribution: "agent" };
				}
			}
			return undefined;
		},
	};
}
