import type { ImplementationContext } from "../../../framework/interface";
import type { ToolExecutionDelivery } from "../../../framework/interface/tool";
import { request } from "../../../framework/interface/general/http";
import { currentAgentConnection, type AgentConnection } from "../../agent-connection";

export interface WorkflowResponse {
	readonly httpStatus?: number;
	readonly body: unknown;
	readonly isError: boolean;
	/** Local evidence only; never inferred from an HTTP response body. */
	readonly notSent?: true;
	/** No usable response; never inferred from an HTTP response body. */
	readonly uncertain?: true;
}

const localMessages = {
	"session-unavailable": "公共 Session 未提供活动原生身份；未发送请求。",
	"agent-unavailable": "当前原生会话没有可用的 pi-argonauts Agent 接入；未发送请求。",
	cancelled: "请求已取消；未发送请求。",
};

function notDispatched(kind: keyof typeof localMessages): WorkflowResponse {
	return { isError: true, notSent: true, body: { error: { kind, message: localMessages[kind] } } };
}

/** Business-neutral requests use the framework's attempt lifetime for the entered Session. */
export class WorkflowRequests {
	readonly #context: ImplementationContext;
	#entry: { readonly nativeScope: object; readonly sessionId: string; readonly signal: AbortSignal } | undefined;

	constructor(context: ImplementationContext) { this.#context = context; }

	enter(nativeScope: object, sessionId: string, signal: AbortSignal): void {
		const entry = { nativeScope, sessionId, signal };
		this.#entry = entry;
		signal.addEventListener("abort", () => {
			if (this.#entry === entry) this.#entry = undefined;
		}, { once: true });
	}

	get reportConfirmationTimeoutMs(): number { return Number(this.#context.config.reportConfirmationTimeoutMs); }
	get approveConfirmationTimeoutMs(): number { return Number(this.#context.config.approveConfirmationTimeoutMs); }

	/** Each interaction keeps both its native Session and its original Agent admission. */
	interactionSignal(sessionId: string, signal?: AbortSignal): AbortSignal {
		return this.interaction(sessionId, signal)?.signal ?? AbortSignal.abort();
	}

	interaction(sessionId: string, signal?: AbortSignal): { readonly agentId: string; readonly signal: AbortSignal } | undefined {
		const prepared = this.#prepare(sessionId, signal);
		if (!prepared) return undefined;
		return { agentId: prepared.connection.agentId, signal: prepared.signal };
	}

	#nativeLifetime(sessionId: string): AbortSignal | undefined {
		const entry = this.#entry;
		return entry?.sessionId === sessionId && this.#context.session.observations.read(sessionId)?.session?.sessionId
			? entry.signal : undefined;
	}

	#refuse(sessionId: string): WorkflowResponse {
		return notDispatched(this.#nativeLifetime(sessionId) ? "agent-unavailable" : "session-unavailable");
	}

	businessConnection(sessionId: string) {
		const entry = this.#entry;
		const connection = entry?.sessionId === sessionId ? currentAgentConnection(entry.nativeScope, sessionId) : undefined;
		return connection?.business ? connection : undefined;
	}

	#prepare(sessionId: string, signal?: AbortSignal) {
		const lifetime = this.#nativeLifetime(sessionId);
		const connection = this.businessConnection(sessionId);
		if (!lifetime || !connection) return undefined;
		return {
			connection,
			signal: AbortSignal.any(signal ? [signal, lifetime, connection.signal] : [lifetime, connection.signal]),
		};
	}

	/** One native approval, tied to the same active Session as the send. */
	async postConfirmed(sessionId: string, route: string, params: Readonly<Record<string, unknown>>, preview: {
		readonly title: string;
		readonly message: string;
		/** Show the wire payload by default; a tool with its own approval summary can omit it. */
		readonly includePayload?: boolean;
		readonly timeoutMs?: number;
		readonly notifyOnWait?: boolean;
	}, signal?: AbortSignal, confirm?: ToolExecutionDelivery["confirm"]): Promise<WorkflowResponse> {
		const prepared = this.#prepare(sessionId, signal);
		const notSent = (reason: string): WorkflowResponse => ({ isError: false, notSent: true, body: {
			sent: false, reason,
			guidance: "请求未发送。结束本轮，等待用户重新要求执行；不要自动重试、补发、反复询问或绕过原生确认。",
		} });
		if (!prepared) return this.#refuse(sessionId);
		if (prepared.signal.aborted || !confirm) return notSent("confirmation-unavailable");
		const body = JSON.stringify({ ...params, agentId: prepared.connection.agentId });
		let approved = false;
		try {
			approved = await confirm({
				...preview,
				message: preview.includePayload === false ? preview.message : `${preview.message}\n\n完整 HTTP JSON 载荷：\n${JSON.stringify(JSON.parse(body), null, 2)}\n\n只有明确选择“是”才会发送。`,
				timeoutMs: preview.timeoutMs ?? this.reportConfirmationTimeoutMs,
				signal: prepared.signal,
			}) === true;
		} catch { /* Failed or unavailable native interaction never grants approval. */ }
		if (!approved || prepared.signal.aborted) return notSent("confirmation-not-approved");
		return this.#request(route, prepared, body);
	}

	async post(sessionId: string, route: string, params: Readonly<Record<string, unknown>>, signal?: AbortSignal, collect = false): Promise<WorkflowResponse> {
		const prepared = this.#prepare(sessionId, signal);
		if (!prepared) return this.#refuse(sessionId);
		if (prepared.signal.aborted) return notDispatched("cancelled");
		return this.#request(route, prepared, JSON.stringify({ ...params, agentId: prepared.connection.agentId }), collect);
	}

	async get(sessionId: string, route: string, signal?: AbortSignal): Promise<WorkflowResponse> {
		const prepared = this.#prepare(sessionId, signal);
		if (!prepared) return this.#refuse(sessionId);
		if (prepared.signal.aborted) return notDispatched("cancelled");
		return this.#request(route, prepared);
	}

	async #request(route: string, { connection, signal }: { readonly connection: AgentConnection; readonly signal: AbortSignal }, body?: string, collect = false): Promise<WorkflowResponse> {
		if (signal.aborted) return notDispatched("cancelled");
		const config = this.#context.config;
		const headers = connection.headers();
		if (body !== undefined) headers["content-type"] = "application/json";
		const result = await request(`${String(config.endpoint).replace(/\/$/, "")}${route}`, {
			signal, headers, method: body === undefined ? "GET" : "POST", ...(body === undefined ? {} : { body }),
			proxy: false,
			timeoutMs: Number(collect ? config.collectTimeoutMs : config.requestTimeoutMs),
		});
		if (!result.ok) {
			return { isError: true, uncertain: true, body: {
				error: { kind: result.failure.kind, message: connection.redact(result.failure.error.message) },
				guidance: "请求未获得确定结果；后端可能已接受，不表示回滚或未生效。不要自动重试，请核实已保存事实。",
			} };
		}
		const text = connection.redact(await result.response.text());
		try {
			const response: unknown = JSON.parse(text);
			// Collect may commit HTTP 200 headers before losing online Agent authority.
			const denied = collect && response !== null && typeof response === "object" && "code" in response
				&& (response.code === "invalid-agent-credentials" || response.code === "agent-offline");
			return { httpStatus: result.response.status, isError: !result.response.ok || denied, body: response };
		} catch {
			return { httpStatus: result.response.status, isError: true, uncertain: true, body: {
				error: { kind: "parse", message: "后端响应不是完整合法 JSON。", body: text },
				guidance: "无法确定动作结果；不表示回滚，不自动重试。",
			} };
		}
	}
}
