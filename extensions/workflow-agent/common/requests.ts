import type { ImplementationContext } from "../../../framework/interface";
import { request } from "../../../framework/interface/general/http";
import { currentAgentConnection } from "../../agent-connection";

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

	/** Each interaction keeps both its native Session and its original Agent admission. */
	interactionSignal(sessionId: string, signal?: AbortSignal): AbortSignal {
		return this.#prepare(sessionId, signal)?.signal ?? AbortSignal.abort();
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

	async post(sessionId: string, route: string, params: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<WorkflowResponse> {
		const prepared = this.#prepare(sessionId, signal);
		if (!prepared) return this.#refuse(sessionId);
		if (prepared.signal.aborted) return notDispatched("cancelled");
		const { connection } = prepared;
		const config = this.#context.config;
		const headers = connection.headers();
		headers["content-type"] = "application/json";
		const result = await request(`${String(config.endpoint).replace(/\/$/, "")}${route}`, {
			signal: prepared.signal, headers, method: "POST", body: JSON.stringify({ ...params, agentId: connection.agentId }),
			proxy: false, timeoutMs: Number(config.requestTimeoutMs),
		});
		if (!result.ok) {
			return { isError: true, uncertain: true, body: {
				error: { kind: result.failure.kind, message: connection.redact(result.failure.error.message) },
				guidance: "请求未获得确定结果；后端可能已接受，不表示回滚或未生效。不要自动重试，请核实已保存事实。",
			} };
		}
		const text = connection.redact(await result.response.text());
		try {
			return { httpStatus: result.response.status, isError: !result.response.ok, body: JSON.parse(text) };
		} catch {
			return { httpStatus: result.response.status, isError: true, uncertain: true, body: {
				error: { kind: "parse", message: "后端响应不是完整合法 JSON。", body: text },
				guidance: "无法确定动作结果；不表示回滚，不自动重试。",
			} };
		}
	}
}

