import { approveWork } from "../../common/approval";
import type { ToolExecutionDelivery } from "../../../../framework/interface/tool";
import { WorkflowRequests, type WorkflowResponse } from "../../common/requests";
import { workflowReportResult } from "../../common/report-result";

type ReportResult = WorkflowResponse & { readonly message?: string };

/** Node report protocol; saving a report is distinct from auxiliary notification. */
export class NodeReports {
	constructor(private readonly requests: WorkflowRequests) {}

	async approve(sessionId: string, params: unknown, signal?: AbortSignal, confirm?: ToolExecutionDelivery["confirm"]): Promise<WorkflowResponse> {
		if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length) {
			return { isError: true, body: { error: "approve 不接受参数；执行身份由当前 Agent 接入与后端确定。" } };
		}
		return approveWork(this.requests, sessionId, signal, confirm);
	}

	async report(sessionId: string, params: unknown, signal?: AbortSignal): Promise<ReportResult> {
		if (!params || typeof params !== "object" || Array.isArray(params)
			|| !("body" in params) || typeof params.body !== "string"
			|| !("can_complete" in params) || typeof params.can_complete !== "boolean"
			|| Object.keys(params).some(key => !["body", "can_complete", "outputs"].includes(key))) {
			return { body: null, message: "report 只接受字符串 body、必填 boolean can_complete 和可选命名 outputs，不接受身份或归属字段。", isError: true };
		}
		if ("outputs" in params) {
			const ids = new Set<string>();
			let duplicate: string | undefined;
			if (!Array.isArray(params.outputs) || params.outputs.some(output => {
				if (!output || typeof output !== "object" || Array.isArray(output)
					|| typeof output.id !== "string" || !output.id.trim() || typeof output.path !== "string"
					|| Object.keys(output).some(key => !["id", "path"].includes(key))) return true;
				if (ids.has(output.id)) { duplicate = output.id; return true; }
				ids.add(output.id);
				return false;
			})) {
				if (duplicate) return { body: null, message: `report-output-duplicate: ${duplicate} 在同一份报告中重复，请只提交一次。`, isError: true };
				return { body: null, message: "report outputs 必须是 {id,path} 数组；id 必须非空且不重复，path 必须是文件绝对地址字符串。", isError: true };
			}
		}
		// Capture report content before the first await; later caller mutations cannot alter the send.
		const payload = {
			body: params.body, canComplete: params.can_complete,
			...("outputs" in params ? { outputs: (params.outputs as { id: string; path: string }[]).map(({ id, path }) => ({ id, path })) } : {}),
		};
		const result = workflowReportResult(await this.requests.post(sessionId, "/api/workflow/node/report", payload, signal));
		const receipt = result.body;
		if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return result;
		if (!result.isError && "saved" in receipt && receipt.saved === true) {
			const guidance = "missing" in receipt && Array.isArray(receipt.missing)
				? receipt.missing.length ? "报告已保存。请按 missing 中的本地成果名补交文件，也可以更正候选地址。" : "报告已保存，没有缺项。节点仍需管理者确认完成。"
				: "报告已保存；通知结果见 notification。";
			const report = "report" in receipt && receipt.report && typeof receipt.report === "object" ? receipt.report : {};
			const submitted = {
				...("canComplete" in receipt || "canComplete" in report ? {} : { canComplete: payload.canComplete }),
				...("outputs" in receipt || "outputs" in report ? {} : { outputCount: payload.outputs?.length ?? 0 }),
			};
			return { ...result, body: { ...receipt, guidance,
				...(!("submitted" in receipt) && Object.keys(submitted).length ? { submitted } : {}),
			} };
		}
		if (result.uncertain) {
			return { ...result, body: { ...receipt, guidance: "无法确认报告是否已保存；请先核实实际结果。" } };
		}
		return result;
	}
}
