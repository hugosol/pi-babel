import type { ToolDeclaration } from "../../../framework/interface/tool";
import { approveWork, executionRoutes } from "./approval";
import type { WorkflowRequests } from "./requests";
import { workflowReportResult } from "./report-result";
import { workflowToolResult } from "./tool-result";
import { WorkflowRefusal, reportOutputs, type OutputBinding } from "./delivery";

type ReportState = { readonly requests: WorkflowRequests };
type TaskBody = {
	background: string;
	execution: string;
	summary: string;
	deliverables: string[];
	pendingDecisions: string[];
	outputs?: OutputBinding[];
};

interface ChiefReport {
	readonly id: string;
	readonly from: string;
	readonly delegationId: string;
	readonly at: number;
	readonly body: TaskBody & { result: "success" | "failure" | "blocked" };
}

const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");

function isTaskBody(value: unknown): value is TaskBody {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const body = value as Record<string, unknown>;
	return text(body.background) && text(body.execution) && text(body.summary)
		&& strings(body.deliverables) && strings(body.pendingDecisions)
		&& (!("outputs" in body) || (Array.isArray(body.outputs) && body.outputs.every(file =>
			file && typeof file === "object" && !Array.isArray(file) && Object.keys(file).length === 2 && text(file.id) && text(file.path))));
}

/** The reader also accepts historical failure and blocked reports. */
export function isChiefReport(value: unknown): value is ChiefReport {
	if (!value || typeof value !== "object" || !("id" in value) || !text(value.id)
		|| !("from" in value) || !text(value.from) || !("delegationId" in value) || !text(value.delegationId)
		|| !("at" in value) || typeof value.at !== "number" || !Number.isFinite(value.at)
		|| !("body" in value) || !isTaskBody(value.body) || !("result" in value.body)) return false;
	return value.body.result === "success" || value.body.result === "failure" || value.body.result === "blocked";
}

const reportProperties = {
	background: { type: "string", description: "需求背景，使没有原委派上下文的 chief 也能理解。" },
	execution: { type: "string", description: "实际执行对象与范围。" },
	summary: { type: "string", description: "实际成果与限制。" },
	deliverables: { type: "array", items: { type: "string" }, description: "文字交付说明，不替代结构化文件绑定。" },
	pendingDecisions: { type: "array", items: { type: "string" }, description: "待用户判断事项。" },
	outputs: { type: "array", description: "一次交齐本次要求的文件 ID 和绝对路径。未声明文件输出时省略。", items: {
		type: "object", properties: {
			id: { type: "string", description: "本次声明的输出 ID。" },
			path: { type: "string", description: "实际成果文件的绝对地址。" },
		}, required: ["id", "path"], additionalProperties: false,
	} },
} as const;

export const APPROVE_AND_REPORT_TOOL: ToolDeclaration<ReportState> = {
	name: "approve_and_report", label: "Approve and report",
	description: "本次 Task 成功后取得成果批准并一次交付给 chief。失败、受阻或进度更新不调用。",
	requireExactArguments: true,
	parameters: { type: "object", properties: { body: { type: "object", properties: reportProperties,
		required: ["background", "execution", "summary", "deliverables", "pendingDecisions"], additionalProperties: false,
	} }, required: ["body"], additionalProperties: false },
	async execute({ requests }, params, delivery) {
		if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length !== 1
			|| !("body" in params) || !isTaskBody(params.body) || Object.keys(params.body).some(key => !["background", "execution", "summary", "deliverables", "pendingDecisions", "outputs"].includes(key))) {
			return workflowToolResult({ isError: true, body: { code: "invalid-parameters", message: "只接受完整 body，不能指定结果、批准方式、执行身份或收件人。" } });
		}
		const body = { ...structuredClone(params.body), result: "success" };
		try {
			if (body.outputs) reportOutputs({ kind: "single" }, body.outputs);
		} catch (error) {
			if (!(error instanceof WorkflowRefusal)) throw error;
			return workflowToolResult({ isError: true, body: { code: "invalid-parameters", message: error.message } });
		}
		const result = await approveWork(requests, delivery.sessionId, delivery.signal, delivery.confirm, async (executionId, signal) => {
			const response = workflowReportResult(await requests.post(delivery.sessionId, `${executionRoutes.delegated}/report`, { executionId, body }, signal));
			const receipt = response.body;
			if (!receipt || typeof receipt !== "object") return response;
			if ("saved" in receipt && receipt.saved === true) {
				const report = "report" in receipt ? receipt.report : undefined;
				const hasBody = report && typeof report === "object" && "body" in report && isTaskBody(report.body);
				return { ...response, body: { ...receipt,
					...(!hasBody && !("submitted" in receipt) ? { submitted: { result: body.result, outputCount: body.outputs?.length ?? 0 } } : {}),
					guidance: "报告已保存，通知失败不撤销保存，不要重复提交。submitted 不代表可靠接收、呈现、已读或验收。",
				} };
			}
			if (response.uncertain) return { ...response, body: { ...receipt,
				guidance: "无法确认报告是否已保存；请先核实原执行。不表示未发送，也不表示回滚或未生效。不自动重投。",
			} };
			return response;
		});
		return workflowToolResult(result);
	},
};
