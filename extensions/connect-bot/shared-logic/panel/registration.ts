import { setImmediate as nextTask } from "node:timers/promises";
import type { SessionRoleTools } from "../../../../framework/interface";
import type { CommandDelivery, CanAcceptInput } from "../../../../framework/interface/command";
import type { FeedbackTransport } from "../../../../framework/interface/feedback";
import { reportDiagnostic } from "../../../../framework/interface/general/diagnostics";
import type { SessionCapability, SessionEventDelivery } from "../../../../framework/interface/session";
import type { OwnerCapabilityHandle, OwnerReference } from "../../../../framework/interface/state";
import { chatCredentials, openChatConnection, type ChatConnection, type ChatCredentials } from "../../../chat-connection";
import { publishFeedback, type RegistrationFailure } from "../feedback";
import type { ManagedTimers } from "../managed-timer";
import { botSessions, type BotSession, type SessionFacts, stopLocalEffects } from "../session/session";
import { applyRoundEdge, reportState, type RoundEdge } from "../session/state-machine";
import { eventRejection, PanelRequestError, pushEvent, readRegisterOutcome } from "./client";
import { connectBotConfig } from "./config";
import { disarmLocally } from "./disarm";
import { initialHealth, pushResultObserver } from "./failure-budget";
import { listenForInput, type InputBinding } from "./input";
import { startHeartbeat } from "./heartbeat";
import { Outbox, OutboxFlusher } from "./outbox";

function registerData(facts: SessionFacts, business: boolean): Record<string, unknown> {
	const data: Record<string, unknown> = { cwd: facts.cwd, agentType: facts.agentType, pid: process.pid, business };
	if (facts.sessionFile) data.sessionFile = facts.sessionFile;
	if (facts.sessionName) data.sessionName = facts.sessionName;
	if (facts.model) data.model = facts.model;
	return data;
}

type Source =
	| { readonly kind: "root"; readonly sessionId: string }
	| { readonly kind: "fork"; readonly sessionId: string; readonly parentSessionId: string }
	| { readonly kind: "unknown"; readonly sessionId: string; readonly reason: "unreadable" | "queryFailed" };

/** Carry native evidence, not a locally resolved group. The backend checks existing assignments first. */
async function readSources(read: SessionCapability["forkSource"], sessionId: string, signal: AbortSignal): Promise<Source[]> {
	const evidence: Source[] = [];
	const visited = new Set<string>();
	const deadline = Promise.withResolvers<undefined>();
	const interrupt = () => deadline.resolve(undefined);
	signal.addEventListener("abort", interrupt, { once: true });
	try {
		// Match the backend's maximum number of identities in one source traversal.
		while (!signal.aborted && visited.size < 64 && !visited.has(sessionId)) {
			visited.add(sessionId);
			try {
				const source = await Promise.race([read(sessionId), deadline.promise]);
				if (source?.kind === "fork") {
					evidence.push({ kind: "fork", sessionId, parentSessionId: source.sessionId });
					sessionId = source.sessionId;
					continue;
				}
				evidence.push(source?.kind === "root" ? { kind: "root", sessionId }
					: { kind: "unknown", sessionId, reason: source ? "unreadable" : "queryFailed" });
			} catch {
				evidence.push({ kind: "unknown", sessionId, reason: "queryFailed" });
			}
			break;
		}
		return evidence;
	} finally {
		signal.removeEventListener("abort", interrupt);
	}
}

export type LaunchAdmission = { readonly launchId: string; readonly targetId: string };

export interface ActivationDelivery {
	readonly input: InputBinding;
	readonly roleTools: () => SessionRoleTools | undefined;
	readonly launch?: LaunchAdmission;
	readonly feedback: FeedbackTransport;
	readonly capability: OwnerCapabilityHandle;
	readonly canAcceptInput: CanAcceptInput;
	readonly readSource: SessionCapability["forkSource"];
}

// No receipt is owed if no write was sent or the backend definitely rejected admission.
export type ReleaseResult = "accepted" | "unconfirmed" | "not-needed";

interface Attempt {
	readonly ownerKey: string;
	readonly stopped: AbortController;
	readonly finished: Promise<ReleaseResult>;
}

/** One binding's admission intent. Native entries never share a credential. */
export class PanelRegistrations {
	#attempt: Attempt | undefined;
	#record: BotSession | undefined;

	#activeRecord(ownerKey: string) {
		const record = this.#record;
		return record?.ownerKey === ownerKey && botSessions.has(record) ? record : undefined;
	}

	roundEdge(owner: OwnerReference, edge: RoundEdge): void {
		if (owner.kind === "owner") applyRoundEdge(this.#activeRecord(owner.key), owner, edge);
	}
	#input = { required: false, lifetime: new AbortController() };
	#duplicate = false;
	#confirmed: AdmissionHealth | undefined;
	#scopeWatch: AbortController | undefined;

	#setRequired(required: boolean): void {
		if (this.#input.required === required) return;
		this.#input.lifetime.abort();
		this.#scopeWatch?.abort();
		this.#scopeWatch = undefined;
		this.#input = { required, lifetime: new AbortController() };
		this.#duplicate = false;
	}

	/** Admission is a live receipt for this session, not the command's enabled intent. */
	async waitForInput(sessionId: string, signal: AbortSignal, roleTools: SessionRoleTools | undefined) {
		const intent = this.#input;
		if (!intent.required) return { validWhile: intent.lifetime.signal };
		if (this.#duplicate || !roleTools) return false;
		const validity = AbortSignal.any([intent.lifetime.signal, roleTools.changed]);
		// Ordinary input never waits for the panel. A definitive duplicate invalidates this lease.
		if (!roleTools.present) return { validWhile: validity };
		const waiting = AbortSignal.any([signal, validity]);
		const interrupted = Promise.withResolvers<false>();
		const stop = () => interrupted.resolve(false);
		waiting.addEventListener("abort", stop, { once: true });
		try {
			if (waiting.aborted) return false;
			if (!this.#confirmed && this.#attempt) await Promise.race([this.#attempt.finished, interrupted.promise]);
			const confirmed = this.#confirmed;
			if (waiting.aborted || confirmed?.connection.sessionId !== sessionId) return false;
			const { lease, acknowledged } = confirmed;
			if (!(await Promise.race([acknowledged.promise, interrupted.promise]))) return false;
			const validWhile = AbortSignal.any([validity, confirmed.connection.signal, lease.signal]);
			return !waiting.aborted && !validWhile.aborted ? { validWhile, businessAdmission: true } : false;
		} finally { waiting.removeEventListener("abort", stop); }
	}
	#launch: { readonly ownerKey: string; readonly admission: LaunchAdmission } | undefined;
	#retiring: Promise<ReleaseResult> | undefined;
	#transfer: { readonly renew: boolean; readonly release: Promise<ReleaseResult> } | undefined;

	get transferring(): boolean { return this.#transfer !== undefined; }

	ownerEntered(delivery: SessionEventDelivery): Promise<ReleaseResult> | undefined {
		const transfer = this.#transfer;
		this.#transfer = undefined;
		if (transfer?.renew) return transfer.release;
		// An explicit off may have started before the previous owner was retired.
		if (transfer) this.#reportRelease(transfer.release, delivery.capability.feedback);
		return undefined;
	}

	activate(delivery: ActivationDelivery, ownerKey: string, facts: SessionFacts, timers: ManagedTimers, previousRelease?: Promise<ReleaseResult>): void {
		this.#setRequired(true);
		this.#duplicate = false;
		if (this.#activeRecord(ownerKey) !== undefined || this.#attempt !== undefined) return;
		if (this.#retiring && !previousRelease) {
			publishFeedback(delivery.feedback, { trigger: "disconnecting" });
			return;
		}
		this.#scopeWatch?.abort();
		if (delivery.launch) this.#launch = { ownerKey, admission: delivery.launch };
		const stopped = new AbortController();
		const { promise: finished, resolve } = Promise.withResolvers<ReleaseResult>();
		const attempt: Attempt = { ownerKey, stopped, finished };
		this.#attempt = attempt;
		void this.#register(attempt, delivery, facts, timers, previousRelease).then(resolve, () => {
			reportDiagnostic("[connect-bot] Registration completion failed");
			resolve("unconfirmed");
		}).finally(() => { if (this.#attempt === attempt) this.#attempt = undefined; });
	}

	deactivate(delivery: CommandDelivery, ownerKey: string): void {
		this.#setRequired(false);
		const record = this.#activeRecord(ownerKey);
		if (this.#launch?.ownerKey === ownerKey) this.#launch = undefined;
		const attempt = this.#stopAttempt(ownerKey);
		disarmLocally(delivery.capability.state, record);
		this.#record = undefined;
		const completion = record ? releaseRow(record.connection) : attempt?.finished;
		if (!completion) return;
		this.#reportRelease(this.#trackRelease(completion), delivery.capability.feedback);
	}

	ownerEnded(delivery: SessionEventDelivery): void {
		if (delivery.event.kind !== "session_end" || delivery.owner.kind !== "owner" || delivery.session.kind !== "main") return;
		const ownerKey = delivery.owner.key;
		const renew = this.#input.required;
		this.#setRequired(false);
		const record = this.#activeRecord(ownerKey);
		if (this.#launch?.ownerKey === ownerKey) this.#launch = undefined;
		const attempt = this.#stopAttempt(ownerKey);
		stopLocalEffects(record);
		this.#record = undefined;
		if (delivery.event.reason !== "transferred") return;
		const release = record ? this.#trackRelease(releaseRow(record.connection))
			: this.#retiring ?? (attempt && this.#trackRelease(attempt.finished));
		if (release || renew) this.#transfer = { renew, release: release ?? Promise.resolve("not-needed") };
	}

	#reportRelease(completion: Promise<ReleaseResult>, feedback: FeedbackTransport): void {
		void completion.then(release => {
			if (release !== "not-needed") publishFeedback(feedback, { trigger: "off", enabledBefore: true, releaseConfirmed: release === "accepted" });
		}).catch(() => reportDiagnostic("[connect-bot] Unregister completion failed"));
	}

	#stopAttempt(ownerKey: string): Attempt | undefined {
		const attempt = this.#attempt;
		if (attempt?.ownerKey !== ownerKey) return undefined;
		this.#attempt = undefined;
		attempt.stopped.abort();
		return attempt;
	}

	#trackRelease(completion: Promise<ReleaseResult>): Promise<ReleaseResult> {
		this.#retiring = completion;
		void completion.then(() => {
			if (this.#retiring === completion) this.#retiring = undefined;
		});
		return completion;
	}

	#watchScope(roleTools: SessionRoleTools, attempt: Attempt, delivery: ActivationDelivery, facts: SessionFacts, timers: ManagedTimers): void {
		const intent = this.#input;
		const watch = new AbortController();
		this.#scopeWatch = watch;
		roleTools.changed.addEventListener("abort", () => queueMicrotask(() => {
			if (watch.signal.aborted || this.#input !== intent || this.#duplicate || !delivery.roleTools()) return;
			const record = this.#activeRecord(attempt.ownerKey);
			const pending = this.#stopAttempt(attempt.ownerKey);
			if (record) disarmLocally(delivery.capability.state, record);
			this.#record = undefined;
			const release = record ? this.#trackRelease(releaseRow(record.connection)) : pending?.finished ?? this.#retiring;
			const { launch: _launch, ...renewal } = delivery;
			this.activate(renewal, attempt.ownerKey, facts, timers, release);
		}), { once: true, signal: watch.signal });
	}

	async #register(
		attempt: Attempt,
		delivery: ActivationDelivery,
		facts: SessionFacts,
		timers: ManagedTimers,
		previousRelease: Promise<ReleaseResult> | undefined,
	): Promise<ReleaseResult> {
		const { ownerKey, stopped: { signal } } = attempt;
		const intent = this.#input;
		if (previousRelease) {
			const release = await previousRelease;
			if (signal.aborted || this.#duplicate) return release;
			if (release === "unconfirmed") {
				this.#attempt = undefined;
				publishFeedback(delivery.capability.feedback, { trigger: "off", enabledBefore: true, releaseConfirmed: false });
				return "not-needed";
			}
		}
		const { endpoint, requestTimeoutMs } = connectBotConfig();
		const forkSources = await readSources(delivery.readSource, facts.sessionId, AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]));
		if (signal.aborted) return "not-needed";
		// Let all native start handlers join before choosing the immutable wire scope.
		if (this.#launch?.ownerKey === ownerKey) await nextTask();
		const roleTools = delivery.roleTools();
		if (signal.aborted || !roleTools) return "not-needed";
		this.#watchScope(roleTools, attempt, delivery, facts, timers);
		const business = roleTools.present;
		const data = registerData(facts, business);
		data.forkSources = forkSources;
		const launch = this.#launch?.ownerKey === ownerKey ? this.#launch.admission : undefined;
		if (launch) data.launch = launch;
		const receiver = listenForInput(signal);
		const port = await receiver.port;
		if (signal.aborted) return "not-needed";
		if (port) data.inputPort = port;
		// Do not abort this write on leave. A late successful receipt is needed for unregister.
		const result = await pushEvent(endpoint, { sessionId: facts.sessionId, kind: "register", data }, requestTimeoutMs)
			.catch(error => error instanceof PanelRequestError ? error : new PanelRequestError("transport"));
		const outcome = result instanceof PanelRequestError ? undefined : result;
		const receipt = outcome && readRegisterOutcome(outcome);
		if (receipt === undefined) {
			receiver.close();
			const code = outcome && eventRejection(outcome);
			if (outcome?.status === 409 && code === "session-occupied" && this.#input === intent) {
				this.#duplicate = true;
				this.#input.lifetime.abort();
				this.#input = { required: true, lifetime: new AbortController() };
				if (this.#attempt === attempt) this.#attempt = undefined;
				publishFeedback(delivery.capability.feedback, { trigger: "session-occupied" });
			} else if (!signal.aborted && !roleTools.changed.aborted) {
				this.#attempt = undefined;
				if (code === "session-ungrouped") publishFeedback(delivery.capability.feedback, { trigger: "ungrouped" });
				else if (code === "chat-occupied") publishFeedback(delivery.capability.feedback, { trigger: "occupied" });
				else if (code === "history-save-failed") publishFeedback(delivery.capability.feedback, { trigger: "history-unavailable" });
				else {
					const failure: RegistrationFailure = result instanceof PanelRequestError
						? result.kind === "timeout" ? { kind: "timeout", timeoutMs: requestTimeoutMs } : { kind: result.kind }
						: result.ok ? { kind: "invalid-receipt", status: result.status } : { kind: "http", status: result.status, code };
					publishFeedback(delivery.capability.feedback, { trigger: "arm-failed", failure });
				}
			}
			return outcome && outcome.status >= 400 && outcome.status < 500 ? "not-needed" : "unconfirmed";
		}
		const { chatId, token, ...feedback } = receipt;
		const credentials = chatCredentials(chatId, token);
		if (signal.aborted || roleTools.changed.aborted) {
			receiver.close();
			return releaseRow(credentials);
		}
		this.#launch = undefined;

		let acceptsInput: boolean | undefined;
		try {
			acceptsInput = delivery.canAcceptInput();
		} catch (error) {
			receiver.close();
			await releaseRow(credentials);
			throw error;
		}
		const state = acceptsInput === true ? "idle" : "working";
		const authority = openChatConnection(roleTools.nativeScope, facts.sessionId, credentials,
			business ? { business: true, roleReadiness: launch ? "required" : "discover" } : { business: false }, roleTools.changed);
		if (port) receiver.admit(authority.connection, token, facts.agentType, delivery.input);
		const admission = business ? new AdmissionHealth(authority.connection) : undefined;
		this.#confirmed = admission;
		authority.connection.signal.addEventListener("abort", () => {
			admission?.acknowledged.resolve(false);
			if (this.#confirmed === admission) this.#confirmed = undefined;
		}, { once: true });
		const observeHealth = pushResultObserver(() => record);
		const record: BotSession = {
			ownerKey, sessionId: facts.sessionId, capability: delivery.capability, state, roundSequence: 0,
			connection: authority.connection, closeConnection: authority.close,
			health: initialHealth(), outbox: new OutboxFlusher(
				new Outbox(),
				queued => pushEvent(endpoint, queued, requestTimeoutMs, authority.connection, authority.connection.signal),
				outcome => {
					admission?.observe(outcome?.ok === true && (outcome.body as { outcome?: unknown } | null | undefined)?.outcome === "accepted");
					observeHealth(outcome);
				},
			),
		};
		this.#record = record;
		botSessions.add(record);
		try {
			record.heartbeat = startHeartbeat(timers, record);
			delivery.capability.state.write(true);
			reportState(record, state);
		} catch (error) {
			stopLocalEffects(record);
			await releaseRow(credentials);
			throw error;
		}
		this.#attempt = undefined;
		publishFeedback(delivery.capability.feedback, { trigger: "arm", register: feedback });
		return "not-needed";
	}
}

/** A settled panel outage invalidates business readiness without disarming ordinary input. */
class AdmissionHealth {
	lease = new AbortController();
	acknowledged = Promise.withResolvers<boolean>();
	#healthy = false;

	constructor(readonly connection: ChatConnection) {}

	observe(healthy: boolean): void {
		if (healthy) this.acknowledged.resolve(true);
		else if (this.#healthy) {
			this.lease.abort();
			this.lease = new AbortController();
			this.acknowledged = Promise.withResolvers<boolean>();
		}
		this.#healthy = healthy;
	}
}

async function releaseRow(connection: ChatCredentials): Promise<ReleaseResult> {
	const { endpoint, requestTimeoutMs } = connectBotConfig();
	try {
		const result = await pushEvent(endpoint, { chatId: connection.chatId, kind: "unregister" }, requestTimeoutMs, connection);
		return result.ok && (result.body as { outcome?: unknown } | null | undefined)?.outcome === "accepted" ? "accepted" : "unconfirmed";
	} catch {
		return "unconfirmed";
	}
}
