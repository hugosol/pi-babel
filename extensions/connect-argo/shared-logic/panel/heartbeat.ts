import type { AgentConnection } from "../../../agent-connection";
import type { ManagedTimers, TimerCancel } from "../managed-timer";
import type { ContextUsage, SessionFacts } from "../session/session";
import type { SessionState } from "../session/session-state";
import { eventAccepted, eventRejection, PanelRequestError, pushEvent, readRegisterOutcome, type PushOutcome } from "./client";
import type { ConnectArgoConfig } from "./config";
import { Compaction } from "./compaction";

const HEARTBEAT_INTERVAL_MS = 10_000;
const STARTUP_REQUEST_MS = 3_000;
const RETRY_MS = 500;

type Result = PushOutcome | PanelRequestError;
type RetryError = "timeout" | "transport" | "http" | "invalid-receipt";

function retryError(result: Result): RetryError | undefined {
	if (result instanceof PanelRequestError) return result.kind === "timeout" || result.kind === "transport" ? result.kind : undefined;
	if (result.ok) return "invalid-receipt";
	if (eventRejection(result) === "history-save-failed") return undefined;
	return result.status === 408 || result.status === 429 || result.status >= 500 ? "http" : undefined;
}

function waitForRetry(timers: ManagedTimers, signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const done = () => {
		cancel();
		signal.removeEventListener("abort", done);
		resolve();
	};
	const cancel = timers.every(RETRY_MS, done);
	signal.addEventListener("abort", done, { once: true });
	return promise;
}

/** One live snapshot per admission. Only the full receipt can start authenticated reporting. */
export class SessionReports {
	readonly compaction = new Compaction(this);
	roundSequence = 0;
	#timestamp = -1;
	#confirmedName: string | null | undefined;
	#readContextUsage: SessionFacts["readContextUsage"];
	#contextUsage: ContextUsage | null;
	#authenticated: { connection: AgentConnection; observe: (outcome: PushOutcome | undefined) => void } | undefined;
	#sending = false;
	#dirty = false;

	constructor(
		readonly facts: SessionFacts,
		readonly timers: ManagedTimers,
		readonly config: ConnectArgoConfig,
		public state: SessionState,
		public ready: boolean,
		private deadline: number | undefined,
	) {
		this.#readContextUsage = facts.readContextUsage;
		this.#contextUsage = this.#readContextUsage();
	}

	contextChanged(read = this.#readContextUsage): void {
		this.#readContextUsage = read;
		const usage = read();
		if (usage?.tokens === this.#contextUsage?.tokens && usage?.contextWindow === this.#contextUsage?.contextWindow &&
			usage?.provider === this.#contextUsage?.provider) return;
		this.#contextUsage = usage;
		this.publish();
	}

	full(data: Record<string, unknown>, signal: AbortSignal) {
		return this.#send(signal, data);
	}

	start(connection: AgentConnection, observe: (outcome: PushOutcome | undefined) => void): TimerCancel {
		const unwatch = this.facts.onModelChange?.(() => this.contextChanged());
		if (unwatch) connection.signal.addEventListener("abort", unwatch, { once: true });
		this.#contextUsage = this.#readContextUsage();
		this.#authenticated = { connection, observe };
		const stop = this.timers.every(HEARTBEAT_INTERVAL_MS, () => {
			this.#contextUsage = this.#readContextUsage();
			this.publish();
		});
		this.publish();
		return stop;
	}

	publish(): void {
		const peer = this.#authenticated;
		if (!peer || peer.connection.signal.aborted) return;
		if (this.#sending) { this.#dirty = true; return; }
		this.#sending = true;
		void this.#send(peer.connection.signal).then(({ result }) => {
			this.#sending = false;
			if (peer.connection.signal.aborted) return;
			peer.observe(result instanceof PanelRequestError ? undefined : result);
			if (this.#dirty) this.publish();
		});
	}

	async #send(signal: AbortSignal, registration?: Record<string, unknown>) {
		const { endpoint, requestTimeoutMs } = this.config;
		const connection = this.#authenticated?.connection;
		let lastError: RetryError | undefined;
		let retryCount = 0;
		for (;;) {
			const now = performance.now();
			// The server ignores equal timestamps. Break clock ties by one microsecond.
			const timestamp = this.#timestamp = Math.max(now, this.#timestamp + 0.001);
			const remaining = this.deadline === undefined ? undefined : Math.floor(this.deadline - now);
			if (remaining !== undefined && remaining < 1) {
				this.deadline = undefined;
				this.#dirty = false;
				return { result: new PanelRequestError("timeout"), timeoutMs: STARTUP_REQUEST_MS };
			}
			const timeoutMs = remaining === undefined ? requestTimeoutMs : Math.min(STARTUP_REQUEST_MS, remaining);
			this.#dirty = false;
			const name = this.facts.readSessionName();
			const data = {
				...registration, value: this.state, roundSequence: this.roundSequence, ready: this.ready, timestamp,
				contextUsage: this.#contextUsage,
				compactStatus: this.compaction.status, compactSequence: this.compaction.sequence,
				...(name !== this.#confirmedName && name !== undefined ? { sessionName: name } : {}),
				...(lastError ? { retryCount, lastError } : {}),
			};
			// A late full receipt still owns a row that must be released on off or transfer.
			const request = connection
				? pushEvent(endpoint, { kind: "report", agentId: connection.agentId, data }, timeoutMs, connection, signal)
				: pushEvent(endpoint, { kind: "report", sessionId: this.facts.sessionId, data }, timeoutMs);
			const result = await request.catch(error => error instanceof PanelRequestError ? error : new PanelRequestError("transport"));
			const outcome = result instanceof PanelRequestError ? undefined : result;
			const receipt = !connection && outcome ? readRegisterOutcome(outcome) : undefined;
			if (connection ? eventAccepted(outcome) : receipt) {
				if (name !== undefined) this.#confirmedName = name;
				if (connection && data.ready) this.deadline = undefined;
				return { result, timeoutMs, receipt };
			}
			// A lost response may hide a rename, including one reverted before the next send.
			if (data.sessionName !== undefined) this.#confirmedName = undefined;
			lastError = retryError(result);
			if (!lastError || signal.aborted || this.deadline === undefined || performance.now() + RETRY_MS >= this.deadline) {
				this.deadline = undefined;
				return { result, timeoutMs };
			}
			await waitForRetry(this.timers, signal);
			if (signal.aborted) return { result, timeoutMs };
			retryCount++;
		}
	}
}
