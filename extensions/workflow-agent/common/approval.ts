import type { ToolExecutionDelivery } from "../../../framework/interface/tool";
import { approvalRequest, deliverOnce, type Approval, type Execution } from "./delivery";
import type { WorkflowRequests, WorkflowResponse } from "./requests";

export const executionRoutes = { node: "/api/workflow/node", delegated: "/api/chief/delivery" } as const;

type TaskReport = (executionId: string, signal: AbortSignal) => Promise<WorkflowResponse>;

function executionContext(body: unknown): body is Execution & { approved: boolean } {
	return !!body && typeof body === "object" && "executionId" in body && typeof body.executionId === "string" && !!body.executionId.trim()
		&& "autoApproved" in body && typeof body.autoApproved === "boolean" && "approved" in body && "approvalSource" in body
		&& (body.approved === true ? body.approvalSource === (body.autoApproved ? "auto" : "manual") : body.approved === false && body.approvalSource === null);
}

function protocol(response: unknown): WorkflowResponse {
	return { isError: true, uncertain: true, body: { error: { kind: "protocol", response }, guidance: "无法核实本次执行的批准或完成事实；请核实后端记录，不声称成功或回滚，不自动重试。" } };
}

const approving = new WeakSet<object>();

/** A second tool call must not open another dialog or borrow an in-flight decision. */
export async function approveWork(requests: WorkflowRequests, sessionId: string, signal?: AbortSignal,
	confirm?: ToolExecutionDelivery["confirm"], report?: TaskReport): Promise<WorkflowResponse> {
	const connection = requests.businessConnection(sessionId);
	if (connection && approving.has(connection)) return { isError: true, notSent: true, body: {
		code: "approval-pending", sent: false, guidance: "本次执行正在处理批准。请先核实原调用结果，不要重复提交。",
	} };
	if (connection) approving.add(connection);
	try {
		return await approvedOperation(requests, sessionId, requests.interactionSignal(sessionId, signal), confirm, report);
	} finally {
		if (connection) approving.delete(connection);
	}
}

async function approvedOperation(requests: WorkflowRequests, sessionId: string, pending: AbortSignal,
	confirm?: ToolExecutionDelivery["confirm"], report?: TaskReport): Promise<WorkflowResponse> {
	const route = report ? executionRoutes.delegated : executionRoutes.node;
	const context = await requests.post(sessionId, `${route}/context`, {}, pending);
	if (context.isError) return context;
	const execution = context.body;
	if (!executionContext(execution)) return protocol(execution);

	async function approve(request: Approval): Promise<WorkflowResponse> {
		if (request.source === "manual") {
			let approved = false;
			try {
				if (!pending.aborted) approved = await confirm?.({ title: "成果批准", message: "当前会话的成果是否已达到预期，可以交接并推进后续流程？",
					notifyOnWait: true, signal: pending }) === true;
			} catch { /* Closing or losing the native dialog is not approval. */ }
			if (!approved || pending.aborted) return { isError: false, notSent: true, body: {
				sent: false, approved: false, ...(report && { saved: false }),
				guidance: "本次未批准，不表示执行失败。等待用户明确要求后再申请，不自动重试或重复询问。",
			} };
		}
		const result = await requests.post(sessionId, `${route}/approve`, request, pending);
		if (result.isError) return result;
		const receipt = result.body;
		if (!receipt || typeof receipt !== "object" || !("approved" in receipt) || receipt.approved !== true
			|| !("executionId" in receipt) || receipt.executionId !== request.executionId
			|| !("approvalSource" in receipt) || receipt.approvalSource !== request.source) return protocol(receipt);
		return result;
	}

	if (!report) {
		const request = approvalRequest(execution);
		return request ? approve(request) : context;
	}
	if (!("completed" in execution) || typeof execution.completed !== "boolean" || !("autoClose" in execution) || typeof execution.autoClose !== "boolean"
		|| (execution.completed && !execution.approved)) return protocol(execution);
	const { result } = await deliverOnce<WorkflowResponse>({ kind: "task", execution,
		previous: execution.completed ? { ...context, body: { ...execution, saved: true, sent: false, guidance: "本次委派已完成，未重复提交或通知。" } } : undefined,
		async approve(request) {
			const response = await approve(request);
			return response.isError || response.notSent ? response : undefined;
		},
		async save(executionId) {
			const result = await report(executionId, pending);
			if (result.isError) return { result };
			const body = result.body;
			if (!body || typeof body !== "object" || !("completed" in body) || body.completed !== true) return { result: protocol(body) };
			return { result, saved: { canComplete: body.completed, missing: [] } };
		},
	});
	return result;
}
