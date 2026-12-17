import { ompAdapter } from "../../../../adapters/omp";
import { defineExtension, defineImplementation } from "../../../../framework/interface";

export const repeat = { customType: "dock-repeat:note", content: "DOCK-REPEATING-GUIDANCE" };

export default ompAdapter(defineExtension({
	id: "dock-repeat",
	displayName: "Dock repeat",
	commands: [{ type: "toggle", name: "dock-repeat", state: "enabled" }],
	prompts: [{ tag: "note", strategy: "every-enabled-run", condition: "eligible", content: repeat.content }],
}), {
	implementation: defineImplementation({
		create: () => ({}),
		promptConditions: { eligible: (input: string) => input.includes("repeat") },
	}),
});
