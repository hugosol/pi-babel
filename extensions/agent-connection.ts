const SLOT: unique symbol = Symbol.for("pi-pidgin.herdr-agent-connection");

/** Transport-only credentials issued for one admission. */
export interface AgentCredentials {
	readonly agentId: string;
	headers(): Record<string, string>;
	redact(text: string): string;
}

export type AgentScope = { readonly business: false } | {
	readonly business: true;
	/** Managed launch expects the roles loaded by the launcher; later entries discover current roles. */
	readonly roleReadiness: "required" | "discover" | "transport-only";
};

export type AgentConnection = AgentCredentials & AgentScope & {
	readonly sessionId: string;
	readonly signal: AbortSignal;
};

export function agentCredentials(agentId: string, token: string): AgentCredentials {
	return {
		agentId,
		headers: () => ({ "x-herdr-agent-id": agentId, authorization: `Bearer ${token}` }),
		redact: text => text.includes(token) ? text.split(token).join("[redacted]") : text,
	};
}

type ProcessScope = typeof globalThis & { [SLOT]?: WeakMap<object, Map<string, AgentConnection>> };
const connections = ((globalThis as ProcessScope)[SLOT] ??= new WeakMap());

export function currentAgentConnection(nativeScope: object, sessionId: string): AgentConnection | undefined {
	const connection = connections.get(nativeScope)?.get(sessionId);
	return connection?.signal.aborted ? undefined : connection;
}

export interface AgentConnectionLease {
	readonly connection: AgentConnection;
	close(): void;
}

export function openAgentConnection(nativeScope: object, sessionId: string, credentials: AgentCredentials, scope: AgentScope, scopeChanged?: AbortSignal): AgentConnectionLease {
	const sessions = connections.get(nativeScope) ?? new Map<string, AgentConnection>();
	if (sessions.has(sessionId)) throw new Error("Agent connection is already active for this native session");
	connections.set(nativeScope, sessions);
	const lifetime = new AbortController();
	const signal = scopeChanged ? AbortSignal.any([lifetime.signal, scopeChanged]) : lifetime.signal;
	const connection: AgentConnection = { ...credentials, ...scope, sessionId, signal };
	sessions.set(sessionId, connection);
	return {
		connection,
		close() {
			if (sessions.get(sessionId) === connection) sessions.delete(sessionId);
			lifetime.abort();
		},
	};
}
