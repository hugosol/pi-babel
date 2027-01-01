import type { PanelRegistrations } from "../shared-logic/panel/registration";
import type { SessionFacts } from "../shared-logic/session/session";

interface NativeContext {
	readonly sessionManager: { getSessionId(): string };
	readonly model?: { readonly provider?: string };
	getContextUsage?(): { readonly tokens?: number | null; readonly contextWindow?: number } | undefined;
}

export function contextReader(ctx: NativeContext, sessionId: string): SessionFacts["readContextUsage"] {
	return () => {
		try {
			if (ctx.sessionManager.getSessionId() !== sessionId) return null;
			const usage = ctx.getContextUsage?.();
			const tokens = usage?.tokens;
			const contextWindow = usage?.contextWindow;
			if (tokens == null || !Number.isSafeInteger(tokens) || tokens < 0 ||
				contextWindow === undefined || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return null;
			const provider = ctx.model?.provider?.trim();
			return provider ? { tokens, contextWindow, provider } : { tokens, contextWindow };
		} catch {
			// A host can lose its live context while switching sessions.
			return null;
		}
	};
}

// The framework's session_context omits the native window and skips unknown readings.
export function observeContextUsage(
	subscribe: (event: string, handler: (event: unknown, ctx: NativeContext) => void) => void,
	registrations: PanelRegistrations,
	extraEvents: readonly string[],
): void {
	const collect = (_event: unknown, ctx: NativeContext) => {
		const sessionId = ctx.sessionManager.getSessionId();
		registrations.reportsForSession(sessionId)?.contextChanged(contextReader(ctx, sessionId));
	};
	for (const event of ["message_end", "turn_end", "agent_end", "session_compact", ...extraEvents]) subscribe(event, collect);
}
