import { setTimeout as delay } from "node:timers/promises";
import type { InputReadinessDelivery, InputReadinessResult } from "../../../framework/interface";
import { executionRoutes } from "./approval";
import type { WorkflowRequests } from "./requests";

type Role = keyof typeof executionRoutes;
const NO_ASSOCIATION = { node: "node-unassociated", delegated: "chief-report-unassociated" } as const;
const object = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Publish only the role identifiers. Never replay launch input or expose connection credentials. */
function contextFor(role: Role, value: unknown): string | undefined {
	const body = object(value);
	const id = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
	if (!body || !id(body.executionId)) return undefined;
	if (role === "delegated") return `当前会话的已确认角色：chief 委派 ${JSON.stringify(body.executionId)} 的 Task 执行者。${body.completed === true ? "本次委派已完成，不要再次交付。" : ""}`;
	return id(body.runId) && id(body.nodeId)
		? `当前会话的已确认角色：Run ${JSON.stringify(body.runId)} 的节点执行者，节点 ${JSON.stringify(body.nodeId)}，执行 ${JSON.stringify(body.executionId)}。` : undefined;
}

export async function waitForRole(requests: WorkflowRequests, role: Role, delivery: InputReadinessDelivery): Promise<InputReadinessResult> {
	const sessionId = delivery.session.sessionId;
	const connection = requests.businessConnection(sessionId);
	if (!connection || connection.roleReadiness === "transport-only") return true;
	const signal = AbortSignal.any([delivery.signal, connection.signal]);
	while (!signal.aborted) {
		const result = await requests.post(sessionId, `${executionRoutes[role]}/context`, {}, signal);
		if (signal.aborted) return false;
		if (!result.isError) {
			const context = contextFor(role, result.body);
			if (context !== undefined) return { validWhile: connection.signal, systemContext: connection.redact(context) };
		}
		const body = object(result.body);
		const unassociated = result.isError && (body?.code ?? object(body?.error)?.kind) === NO_ASSOCIATION[role];
		if (unassociated && connection.roleReadiness === "discover") return { validWhile: connection.signal };
		if (!unassociated && body?.code !== "agent-offline") return false;
		// Registration can precede the authoritative role write.
		try { await delay(100, undefined, { signal }); } catch { return false; }
	}
	return false;
}
