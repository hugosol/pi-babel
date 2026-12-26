import type { BoundTool } from "../../../../../framework/runtime/port";
import { defineAdapterDelivery } from "../../../../../framework/runtime/adapter-authoring";
import { toolConfirmation } from "../../../../../framework/runtime/tool-confirmation";
import { toolOutputComponent } from "../../../../tool-output";
import { checkRecordedArguments } from "../../../../tool-arguments";
import type { PiExtensionApi } from "./types";

export function registerPiTool(pi: PiExtensionApi): (tool: BoundTool) => void {
	const register = pi.registerTool;
	return tool => {
		const display = tool.displayOutput;
		const renderResult: Parameters<typeof register>[0]["renderResult"] = display &&
			((result, options) => toolOutputComponent(display(result.details), result, options));
		register.call(pi, {
			name: tool.name, label: tool.label, description: tool.description,
			parameters: tool.parameters,
			...(tool.directOnly || tool.requireExactArguments ? { exposure: "model-only" as const } : {}),
			...(renderResult && { renderResult }),
			async execute(callId, params, signal, onUpdate, ctx) {
				if (tool.requireExactArguments) {
					const refusal = checkRecordedArguments(ctx.sessionManager.getBranch(), tool, callId, params, "pi");
					if (refusal) return refusal;
				}
				const result = await tool.execute(params, defineAdapterDelivery("tool", {
					callId, sessionId: ctx.sessionManager.getSessionId(), ...(signal === undefined ? {} : { signal }),
					...(onUpdate === undefined ? {} : { onUpdate: (details: unknown) => onUpdate({ content: [], details }) }),
					confirm: toolConfirmation(
						ctx.hasUI && typeof ctx.ui.confirm === "function" ? ctx.ui.confirm.bind(ctx.ui) : undefined,
						signal,
						(active, label) => pi.events?.emit("herdr:blocked", { active, label }),
					),
				}));
				return result;
			},
		});
	};
}

