import { appendFileSync } from "node:fs";
import { ompAdapter, type OmpExtensionApi } from "../../../../adapters/omp";
import { defineExtension, defineImplementation } from "../../../../framework/interface";
import dockProvider from "../extension-root/provider";

function record(event: object) {
	appendFileSync(process.env.DOCK_COMMAND_TRACE!, `${JSON.stringify(event)}\n`);
}

const bind = ompAdapter(defineExtension({
	id: "manual-probe",
	displayName: "Manual probe",
	commands: [
		{ type: "toggle", name: "probe-auto", state: "enabled" },
		{ type: "free", name: "probe-local", description: "Read probe cache" },
		{ type: "free", name: "probe-task", description: "Inspect probe item" },
		{ type: "free", name: "new", description: "Conflicting probe" },
	],
	prompts: [{ tag: "automatic", strategy: "every-enabled-run", content: "PROBE-AUTOMATIC-GUIDANCE" }],
}), {
	implementation: defineImplementation({
		create: () => ({}),
		commands: {
			"probe-local"(_, { args, feedback, canAcceptInput }) {
				record({ local: args, idle: canAcceptInput() });
				feedback.notify("info", `Cache lookup: ${args}`);
			},
			"probe-task"(_, { args, feedback }) {
				if (!args.startsWith("inspect ")) return feedback.notify("error", "Usage: /probe-task inspect ITEM");
				record({ task: args });
				return { workflow: `PROBE-INSTRUCTION\n${args}` };
			},
			new() {
				record({ conflict: true });
				return { workflow: "PROBE-CONFLICT" };
			},
		},
	}),
});

export default function workflowProbe(pi: OmpExtensionApi & Parameters<typeof dockProvider>[0]) {
	dockProvider({ registerProvider(name, config) {
		for (const model of config.models) model.cost = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
		pi.registerProvider(name, config);
	} });
	bind(pi);
	for (const event of ["session_start", "session_switch"] as const) {
		pi.on(event, (_, ctx) => record({ session: ctx.sessionManager.getSessionId(), commands: pi.getCommands?.() }));
	}
	pi.on("before_agent_start", (event, ctx) => {
		record({ prompt: event?.prompt, sessionId: ctx.sessionManager.getSessionId() });
	});
	pi.on("input", (event, ctx) => {
		if (event.text === "/probe-local queue") record({ queued: ctx.hasPendingMessages?.() });
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role === "assistant") record({ result: message.stopReason, sessionId: ctx.sessionManager.getSessionId() });
	});
}
