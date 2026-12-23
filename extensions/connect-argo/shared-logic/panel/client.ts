/**
 * The wire client of connect-argo: the extension's only outbound dependency, and the one place
 * the panel protocol's constants live.
 *
 * The protocol is frozen and never configuration: one route, one envelope shape, one request
 * shape. The call that performs a request is the framework's own general HTTP interface
 * (`framework/interface/general/http.ts`), imported here rather than installed by the harness assembly: the
 * extension states the direct connection it means (`proxy: false`) and its own configured wait
 * (`timeoutMs`), and the framework's client makes the connection and imposes the budget. The
 * extension therefore carries no transport of its own, and a suite replaces the framework's one
 * call with a fake of the same interface to observe the production URL, request options and
 * response parsing without touching `globalThis`.
 */
import { type HttpRequestFailure, type HttpRequestOptions, type HttpRequestResult, request } from "../../../../framework/interface/general/http";

import type { AgentCredentials } from "../../../agent-connection";

export type PushKind = PushEnvelope["kind"];

export type BootstrapEvent = {
	readonly kind: "register" | "launch_identity" | "launch_ready" | "launch_ended";
	readonly sessionId: string;
	readonly data: Record<string, unknown>;
};

export type AgentEvent = {
	readonly kind: "heartbeat" | "state" | "unregister";
	readonly agentId: string;
	readonly data?: Record<string, unknown>;
};

export type PushEnvelope = BootstrapEvent | AgentEvent;

/** The single session-event route. Protocol constant, never configuration. */
export const EVENTS_PATH = "/api/sessions/events";

/**
 * The framework's public HTTP call, as this extension names it: one request and the platform's
 * own response. The extension never writes its own transport, so a suite stands in an
 * implementation of exactly this interface.
 */
export type PanelRequest = (url: string, options?: HttpRequestOptions) => Promise<HttpRequestResult>;

/** The call every panel request goes through: the framework's own, until a suite stands in one. */
let panelRequest: PanelRequest = request;

/**
 * Test seam: the request a suite wants in effect instead of the framework's own; `null` puts
 * the framework's back.
 */
export function setPanelRequestForTest(next: PanelRequest | null): void {
	panelRequest = next ?? request;
}

export class PanelRequestError extends Error {
	constructor(readonly kind: HttpRequestFailure["kind"]) {
		super("Panel request failed");
	}
}

/** Result of one push attempt. */
export interface PushOutcome {
	/** True for a 2xx response. */
	readonly ok: boolean;
	/** HTTP status, kept for a path where any answer means the panel is reachable. */
	readonly status: number;
	/** Parsed JSON body, or `undefined` when the body was empty or not JSON. */
	readonly body: unknown;
}

export function eventAccepted(outcome: PushOutcome | undefined): boolean {
	return outcome?.ok === true && (outcome.body as { outcome?: unknown } | null | undefined)?.outcome === "accepted";
}

export function eventRejection(outcome: PushOutcome): string | undefined {
	const body = outcome.body;
	return !outcome.ok && body !== null && typeof body === "object" && "code" in body && typeof body.code === "string" ? body.code : undefined;
}

/**
 * POST one event. Resolves for any HTTP response, whatever its status; rejects only when the
 * request itself fails or exceeds `timeoutMs`. No retry: a failed event is dropped.
 *
 * The direct connection and the wait budget are the request's own declaration: the framework's
 * module connects to the target and imposes the budget on the whole exchange, the body read
 * included. The framework returns an already-buffered response for parsing here.
 */
export function pushEvent(endpoint: string, envelope: BootstrapEvent, timeoutMs: number, signal?: AbortSignal): Promise<PushOutcome>;
export function pushEvent(endpoint: string, envelope: AgentEvent, timeoutMs: number, connection: AgentCredentials, signal?: AbortSignal): Promise<PushOutcome>;
export async function pushEvent(
	endpoint: string,
	envelope: PushEnvelope,
	timeoutMs: number,
	authority?: AgentCredentials | AbortSignal,
	signal = "agentId" in envelope ? undefined : authority as AbortSignal | undefined,
): Promise<PushOutcome> {
	const headers = { "content-type": "application/json" };
	const result = await panelRequest(`${endpoint}${EVENTS_PATH}`, {
		method: "POST",
		headers: "agentId" in envelope ? { ...headers, ...(authority as AgentCredentials).headers() } : headers,
		body: JSON.stringify(envelope),
		timeoutMs,
		...(signal === undefined ? {} : { signal }),
		// The panel is reached directly: never through an ambient or configured proxy.
		proxy: false,
	});
	if (!result.ok) throw new PanelRequestError(result.failure.kind);
	const response = result.response;
	let body: unknown;
	try {
		body = JSON.parse(await response.text());
	} catch {
		body = undefined;
	}
	return { ok: response.status >= 200 && response.status < 300, status: response.status, body };
}

/**
 * Read a `register` success receipt, `{ outcome: "registered", onlineCount: N }` (N includes
 * this session). `undefined` for anything else — a non-2xx answer, or a 2xx answer whose body
 * is not the registered receipt. HTTP rejection and invalid receipts keep distinct diagnostics.
 */
export function readRegisterOutcome(outcome: PushOutcome): { readonly agentId: string; readonly token: string; readonly onlineCount: number } | undefined {
	if (!outcome.ok || outcome.body === null || typeof outcome.body !== "object") return undefined;
	const { outcome: kind, agentId, token, onlineCount, historySaved } = outcome.body as Record<string, unknown>;
	if (kind !== "registered" || typeof agentId !== "string" || !agentId || typeof token !== "string" || !token || typeof onlineCount !== "number" || historySaved !== true) return undefined;
	return { agentId, token, onlineCount };
}
