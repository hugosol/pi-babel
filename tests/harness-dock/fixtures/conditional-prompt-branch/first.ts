import { ompAdapter } from "../../../../adapters/omp";
import { defineExtension, defineImplementation } from "../../../../framework/interface";

export const first = { customType: "dock-first:primer", content: "DOCK-FIRST-GUIDANCE" };

export default ompAdapter(defineExtension({
	id: "dock-first",
	displayName: "Dock first",
	commands: [{ type: "toggle", name: "dock-first", state: "enabled" }],
	prompts: [{ tag: "primer", strategy: "first-enabled-run", condition: "eligible", content: first.content }],
}), {
	implementation: defineImplementation({
		create: () => ({}),
		promptConditions: {
			eligible(input: string) {
				if (input.includes("fault")) throw new Error("DOCK-THROWN-SECRET");
				return input.includes("first");
			},
		},
	}),
});
