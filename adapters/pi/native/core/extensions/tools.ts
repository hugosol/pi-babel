import type { ToolParameterSchema } from "../../../../../framework/interface/tool";
import type { BoundTool } from "../../../../../framework/runtime/port";
import { defineAdapterDelivery } from "../../../../../framework/runtime/adapter-authoring";
import { toolConfirmation } from "../../../../../framework/runtime/tool-confirmation";
import { toolOutputComponent } from "../../../../tool-output";
import type { PiExtensionApi } from "./types";

/** Pi coerces typed scalar/array values. Leave those raw for the shared business guards. */
export function piToolParameters(schema: ToolParameterSchema): unknown {
	const description = schema.description === undefined ? {} : { description: schema.description };
	if ("anyOf" in schema) return { ...description, anyOf: schema.anyOf.map(piToolParameters) };
	// Keep open mappings as raw as scalars; native coercion must not repair null to {}.
	if (schema.type === "object" && schema.additionalProperties === true && Object.keys(schema.properties).length === 0) return description;
	if (schema.type === "object") return {
		...description, type: "object",
		properties: Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, piToolParameters(value)])),
		...(schema.required === undefined ? {} : { required: [...schema.required] }),
		additionalProperties: true,
	};
	// Enum checks do not coerce without a type. Other values must reach business validation unchanged.
	return { ...description, ...(schema.type === "string" && schema.enum !== undefined ? { enum: [...schema.enum] } : {}) };
}

export function registerPiTool(pi: PiExtensionApi): (tool: BoundTool) => void {
	const register = pi.registerTool;
	return tool => {
		const display = tool.displayOutput;
		const renderResult: Parameters<typeof register>[0]["renderResult"] = display &&
			((result, options) => toolOutputComponent(display(result.details), result, options));
		register.call(pi, {
			name: tool.name, label: tool.label, description: tool.description,
			parameters: piToolParameters(tool.parameters),
			...(tool.directOnly ? { exposure: "model-only" as const } : {}),
			...(renderResult && { renderResult }),
			async execute(callId, params, signal, onUpdate, ctx) {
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
