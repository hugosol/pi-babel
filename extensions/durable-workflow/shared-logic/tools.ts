import type { ToolExecutionDelivery, ToolExecutionResult, ToolParameterSchema } from "../../../framework/interface/tool";
import { WorkflowRefusal } from "../../workflow-agent/common/delivery";
import { only, record, refuse, text } from "./model";
import type { OutputBinding } from "./model";
import { chiefArgumentErrors, isChiefDefinitionsArguments, isChiefDelegateArguments, isChiefReadReportArguments } from "../../workflow-agent/common/chief-tool-contract";
import type { ChiefDefinitionsArguments, ChiefDelegateArguments } from "../../workflow-agent/common/chief-tool-contract";

export type RunArguments = { action: "status" }
	| { action: "dispatch"; nodeId: string }
	| { action: "complete"; nodeId: string; reason: string }
	| { action: "bind_input"; id: string; path: string }
	| { action: "finish" };
export type ReportArguments = { body: string; canComplete: boolean; outputs: OutputBinding[] };
export type WorkflowCommand = { tool: "chief_delegate"; args: ChiefDelegateArguments }
	| { tool: "chief_definitions"; args: ChiefDefinitionsArguments }
	| { tool: "chief_read_report"; args: { id: string } }
	| { tool: "run"; args: RunArguments }
	| { tool: "report"; args: ReportArguments }
	| { tool: "approve" | "collect"; args: Record<string, never> };
export type WorkflowToolName = WorkflowCommand["tool"];

export type Invoke = (command: WorkflowCommand, delivery: ToolExecutionDelivery) => Promise<ToolExecutionResult>;

export function result(value: unknown, isError = false): ToolExecutionResult {
	return { content: [{ type: "text", text: JSON.stringify(value) }], ...(isError ? { isError } : {}) };
}

function outputs(value: unknown): OutputBinding[] {
	if (!Array.isArray(value)) return refuse("Expected {id,path} output bindings");
	return Array.from(value, file => {
		if (!record(file) || !only(file, ["id", "path"]) || !text(file.id) || !text(file.path)) {
			return refuse("Invalid output binding");
		}
		return { id: file.id, path: file.path };
	});
}

export function parseDelegate(input: unknown): ChiefDelegateArguments {
	return isChiefDelegateArguments(input) ? input : refuse(chiefArgumentErrors.delegate);
}

function parseRun(input: Record<string, unknown>): RunArguments {
	switch (input.action) {
		case "status":
			if (only(input, ["action"])) return { action: "status" };
			break;
		case "dispatch":
			if (only(input, ["action", "nodeId"]) && text(input.nodeId)) return { action: "dispatch", nodeId: input.nodeId };
			break;
		case "complete":
			if (only(input, ["action", "nodeId", "reason"]) && text(input.nodeId) && text(input.reason)) {
				return { action: "complete", nodeId: input.nodeId, reason: input.reason };
			}
			break;
		case "bind_input":
			if (only(input, ["action", "id", "path"]) && text(input.id) && text(input.path)) {
				return { action: "bind_input", id: input.id, path: input.path };
			}
			break;
		case "finish":
			if (input.reason !== undefined) return refuse("finish does not accept reason; use complete with a node reason");
			if (input.outputs !== undefined) return refuse("finish does not accept outputs; public outputs are selected by the Map");
			if (only(input, ["action"])) return { action: "finish" };
			break;
	}
	return refuse("Invalid run action arguments");
}

function parseReport(input: Record<string, unknown>): ReportArguments {
	if (!only(input, ["body", "can_complete", "outputs"]) || !text(input.body) || typeof input.can_complete !== "boolean") {
		return refuse("Expected a nonempty report body and boolean can_complete");
	}
	return { body: input.body, canComplete: input.can_complete, outputs: Object.prototype.hasOwnProperty.call(input, "outputs") ? outputs(input.outputs) : [] };
}

export type SubmittedReport = ReportArguments & { reportId: string };

export function parseExternalReport(input: unknown): SubmittedReport {
	if (!record(input) || !only(input, ["reportId", "body", "canComplete", "outputs"]) || !text(input.reportId)
		|| !text(input.body) || typeof input.canComplete !== "boolean") return refuse("Invalid external node report");
	return { reportId: input.reportId, body: input.body, canComplete: input.canComplete, outputs: input.outputs === undefined ? [] : outputs(input.outputs) };
}

export function parseEmpty(input: unknown): Record<string, never> {
	if (!record(input) || Object.keys(input).length !== 0) return refuse("Unexpected tool arguments");
	return {};
}

export function parseWorkflowCommand(name: string, input: unknown): WorkflowCommand {
	if (name === "chief_delegate") return { tool: name, args: parseDelegate(input) };
	if (name === "chief_definitions") return isChiefDefinitionsArguments(input) ? { tool: name, args: input } : refuse(chiefArgumentErrors.definitions);
	if (name === "chief_read_report") return isChiefReadReportArguments(input) ? { tool: name, args: input } : refuse(chiefArgumentErrors.readReport);
	if (name === "approve" || name === "collect") return { tool: name, args: parseEmpty(input) };
	if (!record(input)) return refuse("Expected tool arguments as an object");
	if (name === "run") return { tool: name, args: parseRun(input) };
	if (name === "report") return { tool: name, args: parseReport(input) };
	throw new Error(`Unknown native workflow tool: ${name}`);
}

export const string = { type: "string" } as const;
export const empty: ToolParameterSchema = { type: "object", properties: {}, additionalProperties: false };
export const files: ToolParameterSchema = { type: "array", items: {
	type: "object", properties: { id: string, path: string }, required: ["id", "path"], additionalProperties: false,
} };

export const WORKFLOW_EXTENSION_IDS = ["durable-workflow-chief", "durable-workflow-manager", "durable-workflow-node"] as const;
export const WORKFLOW_TOOL_NAMES: readonly WorkflowToolName[] = ["chief_definitions", "chief_delegate", "chief_read_report", "run", "collect", "approve", "report"];

export async function execute(invoke: Invoke, name: WorkflowToolName, args: unknown, delivery: ToolExecutionDelivery): Promise<ToolExecutionResult> {
	try {
		return await invoke(parseWorkflowCommand(name, args), delivery);
	} catch (error) {
		if (!(error instanceof WorkflowRefusal)) throw error;
		return result({ error: error.message }, true);
	}
}
