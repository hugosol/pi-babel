import { reportKind } from "./report";
import { setPanelRequestForTest } from "../../../extensions/connect-argo/shared-logic/panel/client";
import { argoSessions, stopLocalEffects } from "../../../extensions/connect-argo/shared-logic/session/session";
import type { HttpRequestOptions } from "../../../framework/interface/general/http";

export { EVENTS_PATH, setPanelRequestForTest, type PanelRequest } from "../../../extensions/connect-argo/shared-logic/panel/client";

export function registered(onlineCount = 1, agentId = "test-agent", token = "test-token") {
	return { outcome: "registered", onlineCount, agentId, token, historySaved: true };
}

export interface WireEnvelope {
	readonly sessionId?: string;
	readonly agentId?: string;
	readonly kind: string;
	readonly data?: unknown;
}

export function envelopeOf({ init }: { readonly init: HttpRequestOptions; readonly url?: string }): WireEnvelope {
	const wire = JSON.parse(init.body ?? "") as WireEnvelope;
	const event = { ...wire, kind: reportKind(wire) };
	const headers = new Headers(init.headers);
	if (event.kind === "full" || event.kind.startsWith("launch_")) {
		if (!event.sessionId || event.agentId || headers.has("authorization") || headers.has("x-argo-agent-id")) {
			throw new Error("invalid bootstrap envelope");
		}
	} else if (!event.agentId || event.sessionId || headers.get("x-argo-agent-id") !== event.agentId || !headers.get("authorization")?.startsWith("Bearer ")) {
		throw new Error("invalid authenticated Agent envelope");
	}
	return event;
}

// Each case models a separate native process even when Bun runs them in one process.
export function cleanupPanelTest(): void {
	for (const session of argoSessions) stopLocalEffects(session);
	setPanelRequestForTest(null);
}
