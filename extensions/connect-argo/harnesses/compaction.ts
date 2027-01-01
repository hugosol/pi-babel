import type { CompactBinding } from "../shared-logic/panel/compaction";
import type { PanelRegistrations } from "../shared-logic/panel/registration";

export interface NativeCompactContext {
	readonly compact?: CompactBinding["compact"];
}

interface NativeContext extends NativeCompactContext {
	readonly sessionManager: { getSessionId(): string };
	isIdle?(): boolean;
	hasPendingMessages?(): boolean;
}

export function compactBinding(ctx: NativeContext, sessionId: string, isCompacting?: () => boolean): CompactBinding | undefined {
	if (typeof ctx.compact !== "function" || !ctx.isIdle || !ctx.hasPendingMessages) return;
	return {
		check() {
			if (ctx.sessionManager.getSessionId() !== sessionId) return "changed";
			if (isCompacting?.()) return "compacting";
			if (!ctx.isIdle!()) return "busy";
			if (ctx.hasPendingMessages!()) return "pending";
		},
		compact: ctx.compact.bind(ctx),
	};
}

export function observeCompaction(
	subscribe: (event: string, handler: (event: unknown, ctx: NativeContext) => void) => void,
	registrations: PanelRegistrations,
	harness: "pi" | "omp",
): void {
	const current = (ctx: NativeContext) => registrations.reportsForSession(ctx.sessionManager.getSessionId())?.compaction;
	subscribe("session_compact", (_, ctx) => current(ctx)?.committed());
	if (harness === "pi") {
		subscribe("session_before_compact", (_, ctx) => current(ctx)?.started());
		subscribe("session_compact_failed", (_, ctx) => current(ctx)?.ended());
	} else {
		// OMP's session_before_compact has no matching failure hook and disables speculative compaction.
		subscribe("auto_compaction_start", (_, ctx) => current(ctx)?.started());
		subscribe("auto_compaction_end", (_, ctx) => current(ctx)?.ended());
	}
}
