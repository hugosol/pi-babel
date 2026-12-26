import { isDeepStrictEqual } from "node:util";
import type { ToolExecutionResult, ToolParameterSchema } from "../framework/interface/tool";
import type { BoundTool } from "../framework/runtime/port";

type Entry = { readonly type?: string; readonly message?: { readonly role?: string } };

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function kind(value: unknown): string {
	return value === undefined ? "missing" : value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

// Report only declared field names and types. Never echo a model-provided key, path or value.
function difference(schema: ToolParameterSchema, requested: unknown, effective: unknown, field = "$"): object {
	if ("type" in schema && schema.type === "object" && object(requested) && object(effective)) {
		for (const [key, child] of Object.entries(schema.properties)) {
			if (!isDeepStrictEqual(requested[key], effective[key])) return difference(child, requested[key], effective[key], `${field}.${key}`);
		}
		if (Object.keys(requested).some(key => !(key in effective))) return { field, change: "removed-field" };
		if (Object.keys(effective).some(key => !(key in requested))) return { field, change: "added-field" };
	} else if ("type" in schema && schema.type === "array" && Array.isArray(requested) && Array.isArray(effective)) {
		for (let index = 0; index < Math.max(requested.length, effective.length); index++) {
			if (!isDeepStrictEqual(requested[index], effective[index])) return difference(schema.items, requested[index], effective[index], `${field}[${index}]`);
		}
	}
	const requestedType = kind(requested);
	const effectiveType = kind(effective);
	return { field, change: requestedType === effectiveType ? "value" : "type", requestedType, effectiveType };
}

/** Never substitute a transcript value for approved execution input. Only the latest assistant call can attest it. */
export function checkRecordedArguments(branch: readonly Entry[], tool: BoundTool, callId: string, params: unknown, host: "omp" | "pi"): ToolExecutionResult | undefined {
	let requested: unknown;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "message" || entry.message?.role === "toolResult") continue;
		const message = entry.message;
		if (message?.role !== "assistant" || !("content" in message) || !Array.isArray(message.content)) break;
		for (const part of message.content) {
			if (part.type !== "toolCall" || part.id !== callId || part.name !== tool.name) continue;
			requested = part.arguments;
			break;
		}
		break;
	}
	const schema = tool.parameters;
	if (host === "omp" && object(requested) && "i" in requested && "type" in schema && schema.type === "object" && !("i" in schema.properties)) {
		const { i: _, ...business } = requested;
		requested = business;
	}
	if (requested !== undefined && isDeepStrictEqual(requested, params)) return;
	const body = {
		code: "invalid-parameters", sent: false,
		...(requested === undefined
			? { message: "无法核对本轮调用参数。未执行操作。请直接调用工具。" }
			: { message: "调用记录与执行参数不一致。未执行操作。请按工具要求更正参数。", difference: difference(tool.parameters, requested, params) }),
	};
	return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }], details: { body } };
}
