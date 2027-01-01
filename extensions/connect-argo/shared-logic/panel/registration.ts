import { setImmediate as nextTask } from "node:timers/promises";
import type { SessionRoleTools } from "../../../../framework/interface";
import type { CommandDelivery, CanAcceptInput } from "../../../../framework/interface/command";
import type { FeedbackTransport } from "../../../../framework/interface/feedback";
import { reportDiagnostic } from "../../../../framework/interface/general/diagnostics";
import type { SessionCapability, SessionEventDelivery } from "../../../../framework/interface/session";
import type { OwnerCapabilityHandle, OwnerReference } from "../../../../framework/interface/state";
import { agentCredentials, openAgentConnection, type AgentConnection, type AgentCredentials } from "../../../agent-connection";
import { publishFeedback, type RegistrationFailure } from "../feedback";
import type { ManagedTimers } from "../managed-timer";
import { argoSessions, type ArgoSession, type SessionFacts, stopLocalEffects } from "../session/session";
import { applyRoundEdge, type RoundEdge } from "../session/state-machine";
import { eventAccepted, eventRejection, PanelRequestError, pushEvent } from "./client";
import { connectArgoConfig } from "./config";
import { disarmLocally } from "./disarm";
import { initialHealth, pushResultObserver } from "./failure-budget";
import { listenForInput, type InputBinding } from "./input";
import { SessionReports } from "./heartbeat";
import type { LaunchReports } from "./launch-reports";

function registerData(facts: SessionFacts, business: boolean): Record<string, unknown> {
	const data: Record<string, unknown> = { cwd: facts.cwd, harness: facts.harness, pid: process.pid, business };
	if (facts.sessionFile) data.sessionFile = facts.sessionFile;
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

export interface ActivationDelivery {
	readonly input: InputBinding;
	readonly roleTools: () => SessionRoleTools | undefined;
	readonly launch?: LaunchReports;
	readonly feedback: FeedbackTransport;
	readonly capability: OwnerCapabilityHandle;
	readonly canAcceptInput: CanAcceptInput;
	readonly readSource: SessionCapability["forkSource"];
}

// No receipt is owed if no write was sent or the backend definitely rejected admission.
export type ReleaseResult = "accepted" | "unconfirmed" | "not-needed";

export interface RegistrationTransfer {
	readonly renew: boolean;
	readonly release: Promise<ReleaseResult>;
}

interface Attempt {
	readonly ownerKey: string;
	readonly stopped: AbortController;
	reports?: SessionReports;
	readonly finished: Promise<ReleaseResult>;
}

/** One binding's admission intent. Native entries never share a credential. */
export class PanelRegistrations {
	#attempt: Attempt | undefined;
	#record: ArgoSession | undefined;
	#readyOwner: string | undefined;

	#reports(ownerKey: string) {
		return this.#attempt?.ownerKey === ownerKey ? this.#attempt.reports : this.#activeRecord(ownerKey)?.reports;
	}

	reportsForSession(sessionId: string): SessionReports | undefined {
		const record = this.#record;
		const reports = this.#attempt?.reports ?? (record && argoSessions.has(record) ? record.reports : undefined);
		return reports?.facts.sessionId === sessionId ? reports : undefined;
	}

	ready(delivery: SessionEventDelivery): void {
		if (delivery.owner.kind !== "owner" || delivery.session.kind !== "main") return;
		this.#readyOwner = delivery.owner.key;
		const reports = this.#reports(delivery.owner.key);
		if (reports && !reports.ready && reports.facts.sessionId === delivery.session.sessionId) {
			reports.ready = true;
			reports.publish();
		}
	}

	#activeRecord(ownerKey: string) {
		const record = this.#record;
		return record?.ownerKey === ownerKey && argoSessions.has(record) ? record : undefined;
	}

	roundEdge(owner: OwnerReference, edge: RoundEdge): void {
		if (owner.kind !== "owner") return;
		const reports = this.#reports(owner.key);
		if (reports) applyRoundEdge(reports, edge);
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
	#launch: LaunchReports | undefined;
	#retiring: Promise<ReleaseResult> | undefined;
	#transfer: RegistrationTransfer | undefined;

	takeTransfer(): RegistrationTransfer | undefined {
		const transfer = this.#transfer;
		this.#transfer = undefined;
		return transfer;
	}

	ownerEntered(delivery: SessionEventDelivery, transfer = this.takeTransfer()): Promise<ReleaseResult> | undefined {
		if (transfer && this.#retiring !== transfer.release) this.#trackRelease(transfer.release);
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
		if (delivery.launch) this.#launch = delivery.launch;
		const stopped = new AbortController();
		const { promise: finished, resolve } = Promise.withResolvers<ReleaseResult>();
		const attempt: Attempt = { ownerKey, stopped, finished };
		this.#attempt = attempt;
		void this.#register(attempt, delivery, facts, timers, previousRelease).then(resolve, () => {
			reportDiagnostic("[connect-argo] Registration completion failed");
			resolve("unconfirmed");
		}).finally(() => { if (this.#attempt === attempt) this.#attempt = undefined; });
	}

	deactivate(delivery: CommandDelivery, ownerKey: string): void {
		this.#setRequired(false);
		const record = this.#activeRecord(ownerKey);
		this.#launch = undefined;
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
		if (this.#readyOwner === ownerKey) this.#readyOwner = undefined;
		const renew = this.#input.required;
		this.#setRequired(false);
		const record = this.#activeRecord(ownerKey);
		this.#launch = undefined;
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
		}).catch(() => reportDiagnostic("[connect-argo] Unregister completion failed"));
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
		const config = connectArgoConfig();
		const { requestTimeoutMs } = config;
		const managed = this.#launch?.registration(ownerKey, facts.sessionId);
		// A user retry retains the original correlation, not the exhausted automatic retry window.
		const deadline = delivery.launch || previousRelease ? managed?.deadline : undefined;
		const reports = new SessionReports(facts, timers, config, delivery.canAcceptInput() === true ? "idle" : "working",
			this.#readyOwner === ownerKey, deadline);
		attempt.reports = reports;
		const forkSources = await readSources(delivery.readSource, facts.sessionId, AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]));
		if (signal.aborted) return "not-needed";
		// Let all native start handlers join before choosing the immutable wire scope.
		if (this.#launch) await nextTask();
		const roleTools = delivery.roleTools();
		if (signal.aborted || !roleTools) return "not-needed";
		this.#watchScope(roleTools, attempt, delivery, facts, timers);
		const business = roleTools.present;
		const data = registerData(facts, business);
		data.forkSources = forkSources;
		const launch = managed?.launch;
		if (launch) data.launch = launch;
		const receiver = listenForInput(signal);
		const port = await receiver.port;
		if (signal.aborted) return "not-needed";
		if (port) data.inputPort = port;
		data.compactModes = port ? reports.compaction.modes : [];
		const { result, timeoutMs, receipt } = await reports.full(data, signal);
		const outcome = result instanceof PanelRequestError ? undefined : result;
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
				else if (code === "agent-occupied") publishFeedback(delivery.capability.feedback, { trigger: "occupied" });
				else if (code === "history-save-failed") publishFeedback(delivery.capability.feedback, { trigger: "history-unavailable" });
				else {
					const failure: RegistrationFailure = result instanceof PanelRequestError
						? result.kind === "timeout" ? { kind: "timeout", timeoutMs } : { kind: result.kind }
						: result.ok ? { kind: "invalid-receipt", status: result.status } : { kind: "http", status: result.status, code };
					publishFeedback(delivery.capability.feedback, { trigger: "arm-failed", failure });
				}
			}
			return outcome && outcome.status >= 400 && outcome.status < 500 ? "not-needed" : "unconfirmed";
		}
		const { agentId, token, ...feedback } = receipt;
		const credentials = agentCredentials(agentId, token);
		if (signal.aborted || roleTools.changed.aborted) {
			receiver.close();
			return releaseRow(credentials);
		}
		this.#launch = undefined;

		const authority = openAgentConnection(roleTools.nativeScope, facts.sessionId, credentials,
			business ? { business: true, roleReadiness: launch ? "required" : "discover" } : { business: false }, roleTools.changed);
		if (port) receiver.admit(authority.connection, token, facts.harness, delivery.input, reports.compaction);
		const admission = business ? new AdmissionHealth(authority.connection) : undefined;
		this.#confirmed = admission;
		authority.connection.signal.addEventListener("abort", () => {
			admission?.acknowledged.resolve(false);
			if (this.#confirmed === admission) this.#confirmed = undefined;
		}, { once: true });
		const observeHealth = pushResultObserver(() => record);
		const record: ArgoSession = {
			ownerKey, sessionId: facts.sessionId, capability: delivery.capability, reports,
			connection: authority.connection, closeConnection: authority.close, health: initialHealth(),
		};
		this.#record = record;
		argoSessions.add(record);
		try {
			delivery.capability.state.write(true);
			record.heartbeat = reports.start(authority.connection, outcome => {
				admission?.observe(eventAccepted(outcome));
				observeHealth(outcome);
			});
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

	constructor(readonly connection: AgentConnection) {}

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

async function releaseRow(connection: AgentCredentials): Promise<ReleaseResult> {
	const { endpoint, requestTimeoutMs } = connectArgoConfig();
	try {
		const result = await pushEvent(endpoint, { agentId: connection.agentId, kind: "unregister" }, requestTimeoutMs, connection);
		return eventAccepted(result) ? "accepted" : "unconfirmed";
	} catch {
		return "unconfirmed";
	}
}
