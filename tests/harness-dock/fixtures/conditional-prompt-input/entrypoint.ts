import { ompAdapter, type OmpExtensionApi } from "../../../../adapters/omp";
import { defineExtension, defineImplementation } from "../../../../framework/interface";

export const guidance = "DOCK-CURRENT-INPUT-GUIDANCE";
const bind = ompAdapter(defineExtension({
	id: "dock-input",
	displayName: "Dock input",
	state: { inheritance: "follow" },
	commands: [{ type: "toggle", name: "dock-input", state: "enabled" }],
	prompts: [{ tag: "note", strategy: "every-enabled-run", condition: "matches", content: guidance }],
}), {
	implementation: defineImplementation({
		create: () => ({}),
		promptConditions: {
			matches(input: string) {
				if (!input.includes("ROUTE-KEY") && !(input.includes("batch-left") && input.includes("batch-right"))) return false;
				process.stderr.write(`dock-match ${JSON.stringify(input)}\n`);
				return true;
			},
		},
	}),
});

export default function observeInput(pi: OmpExtensionApi): void {
	pi.on("before_agent_start", (event, ctx) => {
		process.stderr.write(`dock-start ${ctx.agent.id} ${event?.reason} ${JSON.stringify(event?.prompt)}\n`);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		process.stderr.write(`dock-shutdown ${ctx.agent.id}\n`);
	});
	bind(pi);
}
