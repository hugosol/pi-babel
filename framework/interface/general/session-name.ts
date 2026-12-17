/** A successful empty read is null. An unavailable reader or a different owner yields undefined. */
export function readSessionName(
	source: { getSessionId(): string; getSessionName?(): string | undefined },
	ownerSessionId?: string,
): string | null | undefined {
	try {
		if (ownerSessionId !== undefined && source.getSessionId() !== ownerSessionId) return undefined;
		if (!source.getSessionName) return undefined;
		const name = source.getSessionName();
		return name?.trim() ? name : null;
	} catch {
		return undefined;
	}
}
