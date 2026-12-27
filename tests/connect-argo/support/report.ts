/** Distinguish the two report shapes when scripting responses and recording requests. */
export function reportKind(event: { kind?: unknown; sessionId?: unknown; agentId?: unknown; data?: unknown }): string {
	if (event.kind === "unregister" || event.kind === "launch_ended") return event.kind;
	if (event.kind !== "report" || !!event.sessionId === !!event.agentId) throw new Error("Invalid session event");
	if (!event.data || typeof event.data !== "object" || !("ready" in event.data) || !("timestamp" in event.data)
		|| !("roundSequence" in event.data) || !("value" in event.data)) throw new Error("Missing report snapshot");
	const { ready, timestamp, roundSequence, value } = event.data;
	if (typeof ready !== "boolean" || typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp < 0
		|| !Number.isSafeInteger(roundSequence) || typeof value !== "string") throw new Error("Invalid report snapshot");
	return event.sessionId ? "full" : "compact";
}

/** The timing scenarios have no round changes until after the measured idle beats. */
export function probeKind(event: Parameters<typeof reportKind>[0], previous: string | undefined): string {
	const kind = reportKind(event);
	const data = event.data;
	return kind === "compact" && previous !== "full" && data && typeof data === "object" && "roundSequence" in data && data.roundSequence === 0 ? "heartbeat" : kind;
}
