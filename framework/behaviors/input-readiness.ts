import { inputReadinessTimeoutMs } from "../core/initialization-config";
import type { InputReadinessDelivery, InputReadinessResult, InputSubmission, SkillInvocation, WorkingInputMode } from "../interface/details/implementation";
import type { SessionEndReason } from "../interface/session";
import type { InitializationOutcome, SessionDelivery } from "../runtime/port";

type Stage = "initialization" | "admission" | "role";
type Phase = Stage | "entry" | "submission" | "skill";
const context: Record<Phase, string> = {
	initialization: "session initialization",
	admission: "Agent admission",
	role: "role context",
	entry: "input validation",
	submission: "native submission",
	skill: "Skill preparation",
};

export interface ReadinessParticipant {
	readonly initialize: () => Promise<InitializationOutcome>;
	readonly retry: () => Promise<InitializationOutcome>;
	/** True only for a binding with registered tools and a role-stage check. */
	readonly roleTools: boolean;
	readonly isCurrentInputSession?: SessionDelivery["isCurrentInputSession"];
	readonly submitText?: SessionDelivery["submitText"];
	readonly prepareSkill?: SessionDelivery["prepareSkill"];
	readonly check?: {
		readonly stage: Exclude<Stage, "initialization">;
		readonly wait: (delivery: InputReadinessDelivery) => InputReadinessResult | Promise<InputReadinessResult>;
	};
}

type Ready = Exclude<InputReadinessResult, boolean>;
const outcomes = { READINESS_TIMEOUT: "timed out", READINESS_FAILED: "failed", READINESS_DENIED: "is not ready", INITIALIZATION_CANCELLED: "was cancelled" };
const reasons = {
	...outcomes,
	INPUT_CANCELLED: "The input request was cancelled. Check the original connection.",
	SESSION_MISMATCH: "The requested native session does not match this entry. Check the input target.",
	SESSION_CHANGED: "The native session changed. Check the input target.",
	SESSION_UNAVAILABLE: "The native session could not be verified. Check the input target.",
	SESSION_ENDED: "The native session ended. Check the input target.",
	ENTRY_MISSING: "No session is open for input. Check that the original session is active.",
	PARTICIPANT_ADDED: "An extension joined the session. Wait for initialization to finish.",
	PARTICIPANT_LEFT: "An extension left the session. Check that the required extensions are active.",
	READINESS_RETRIED: "A readiness retry cancelled the pending input. Wait for the new check to finish.",
	READINESS_CLOSED: "Input readiness closed. Enable readiness before submitting input.",
	READINESS_BUSY: "Another input is waiting for readiness. Wait for it to finish.",
	READINESS_EXPIRED: "The readiness check expired. Check the original connection.",
	READINESS_CONFIGURATION: "The readiness time limit is invalid. Check the configuration.",
	BUSINESS_ADMISSION_REQUIRED: "Business admission is not ready. Check the original connection.",
	ROLE_CONTEXT_REQUIRED: "Role context is not ready. Check the assigned role.",
	SKILL_UNAVAILABLE: "Skill invocation is unavailable in this session. Check the selected Skill.",
	SKILL_PREPARATION_FAILED: "Skill preparation failed. Check the Skill definition.",
	STEER_UNAVAILABLE: "Native steer input is unavailable in this session.",
	FOLLOW_UP_UNAVAILABLE: "Native followUp input is unavailable in this session.",
};
type Code = keyof typeof reasons;
type Failure = { code: Code; phase: Phase };
type Interruption = "PARTICIPANT_ADDED" | "PARTICIPANT_LEFT" | "SESSION_CHANGED" | "SESSION_ENDED" | "READINESS_RETRIED" | "READINESS_CLOSED";
interface Attempt {
	phase: Stage;
	interrupt(code: Interruption | "INPUT_CANCELLED"): void;
}

// The reason is also the persisted receipt. Never interpolate identifiers, input, abort reasons or exception text.
export function rejectInput(code: Code, phase: Phase = "entry"): Extract<InputSubmission, { status: "rejected" }> {
	const detail = code in outcomes
		? `${context[phase]} ${reasons[code]}. Retry readiness before submitting input.`
		: `${reasons[code]} (${context[phase]})`;
	return { status: "rejected", reason: `[${code}] Input refused: ${detail}` };
}

function expiredPhase(results: Map<ReadinessParticipant, Ready>): Stage | undefined {
	for (const [participant, result] of results) if (result.validWhile?.aborted) return participant.check!.stage;
}

/** One deadline and one admission decision shared by all bindings serving this native entry. */
export class InputReadiness {
	readonly #participants = new Set<ReadinessParticipant>();
	readonly #facts: Omit<InputReadinessDelivery, "signal">;
	#active: Attempt | undefined;
	#failure: Failure | undefined;
	// A completed check can be invalidated before its caller resumes or finishes preparing a Skill.
	#epoch: { interruption?: Interruption } = {};
	#closed = false;
	#ready: Map<ReadinessParticipant, Ready> | undefined;

	#roleTools = { present: false, lifetime: new AbortController() };

	constructor(readonly nativeScope: object, facts: Omit<InputReadinessDelivery, "signal">) { this.#facts = facts; }

	roleTools(sessionId: string) {
		if (this.#facts.session.sessionId !== sessionId) return undefined;
		return { nativeScope: this.nativeScope, present: this.#roleTools.present, changed: this.#roleTools.lifetime.signal };
	}

	#updateRoleTools(): void {
		let present = false;
		for (const participant of this.#participants) {
			if (participant.roleTools) { present = true; break; }
		}
		if (present === this.#roleTools.present) return;
		const previous = this.#roleTools.lifetime;
		this.#roleTools = { present, lifetime: new AbortController() };
		previous.abort();
	}

	get empty(): boolean { return this.#participants.size === 0; }

	join(participant: ReadinessParticipant): void {
		if (this.#participants.size) this.#invalidate("PARTICIPANT_ADDED");
		this.#participants.add(participant);
		this.#updateRoleTools();
	}

	leave(participant: ReadinessParticipant, reason?: SessionEndReason): void {
		if (!this.#participants.delete(participant)) return;
		this.#invalidate(reason === "transferred" ? "SESSION_CHANGED" : reason === "disposed" ? "SESSION_ENDED" : "PARTICIPANT_LEFT");
		this.#updateRoleTools();
	}

	retry(): void {
		this.#closed = false;
		this.#invalidate("READINESS_RETRIED");
		for (const participant of this.#participants) void participant.retry();
	}

	close(): void {
		this.#closed = true;
		this.#invalidate("READINESS_CLOSED");
	}

	#invalidate(code: Interruption): void {
		this.#epoch.interruption = code;
		this.#epoch = {};
		this.#failure = undefined;
		this.#ready = undefined;
		this.#active?.interrupt(code);
	}

	isReady(): boolean {
		if (!this.#ready) return false;
		for (const result of this.#ready.values()) if (result.validWhile?.aborted) return false;
		return true;
	}

	prompt(participant: ReadinessParticipant): string | undefined {
		return this.isReady() ? this.#ready?.get(participant)?.systemContext : undefined;
	}

	// Only pre-call interruptions can reach this check. A cached session ID alone cannot authorize a retry.
	#preflight(participant: ReadinessParticipant, signal: AbortSignal | undefined, phase: Phase, code?: Code) {
		if (signal?.aborted) return rejectInput("INPUT_CANCELLED", phase);
		if (code === "SESSION_CHANGED" || code === "SESSION_ENDED") return rejectInput(code, phase);
		if (!this.#participants.has(participant)) return rejectInput("PARTICIPANT_LEFT", phase);
		if (this.#closed) return rejectInput("READINESS_CLOSED", phase);
		if (!code && phase !== "entry" && !this.isReady()) code = "READINESS_EXPIRED";
		if (!code) return;
		if (participant.isCurrentInputSession && (code === "READINESS_BUSY" || code === "PARTICIPANT_ADDED" || code === "READINESS_EXPIRED")) {
			try {
				if (!participant.isCurrentInputSession()) return rejectInput("SESSION_CHANGED", phase);
			} catch { return rejectInput("SESSION_UNAVAILABLE", phase); }
			return { ...rejectInput(code, phase), retryable: true as const };
		}
		return rejectInput(code, phase);
	}

	async submit(participant: ReadinessParticipant, sessionId: string, input: string | SkillInvocation, mode: WorkingInputMode = "followUp", signal?: AbortSignal): Promise<InputSubmission> {
		if (this.#facts.session.sessionId !== sessionId) return rejectInput("SESSION_MISMATCH");
		const blocked = this.#preflight(participant, signal, "entry");
		if (blocked) return blocked;
		const epoch = this.#epoch;
		const failure = await this.admit(signal);
		const refusal = this.#preflight(participant, signal, failure?.phase ?? "submission", failure?.code ?? epoch.interruption);
		if (refusal) return refusal;
		// Local dialogue can proceed before registration or when discovery found no role.
		// A role-bearing extension must not use that decision to initiate a business turn.
		if (this.#roleTools.present) {
			let admitted = false;
			let hasContext = true;
			for (const member of this.#participants) {
				const result = this.#ready?.get(member);
				if (member.check?.stage === "admission" && result?.businessAdmission && result.validWhile) admitted = true;
				if (member.roleTools && !result?.systemContext) hasContext = false;
			}
			if (!admitted) return rejectInput("BUSINESS_ADMISSION_REQUIRED", "admission");
			if (!hasContext) return rejectInput("ROLE_CONTEXT_REQUIRED", "role");
		}
		try {
			if (typeof input !== "string") {
				if (!participant.prepareSkill) return rejectInput("SKILL_UNAVAILABLE", "skill");
				const admission = this.#ready;
				const { name, args, instructions } = input;
				const tail = args && instructions ? args + "\n\n" + instructions : args || instructions;
				input = tail ? `/skill:${name} ${tail}` : `/skill:${name}`;
				let prepared;
				try { prepared = await participant.prepareSkill(input); }
				catch { return rejectInput(signal?.aborted ? "INPUT_CANCELLED" : "SKILL_PREPARATION_FAILED", "skill"); }
				if (prepared === "unavailable") return rejectInput(signal?.aborted ? "INPUT_CANCELLED" : "SKILL_UNAVAILABLE", "skill");
				const interrupted = this.#preflight(participant, signal, "skill", epoch.interruption ?? (this.#ready !== admission ? "READINESS_EXPIRED" : undefined));
				if (interrupted) return interrupted;
				if (prepared) return prepared() ? { status: "submitted" } : rejectInput("SESSION_CHANGED", "submission");
			}
			const result = participant.submitText?.(input, mode);
			if (result === "submitted") return { status: "submitted" };
			if (result === "session-changed") return rejectInput("SESSION_CHANGED", "submission");
			return rejectInput(mode === "steer" ? "STEER_UNAVAILABLE" : "FOLLOW_UP_UNAVAILABLE", "submission");
		} catch {
			return { status: "unknown" };
		}
	}

	admit(request?: AbortSignal): Failure | undefined | Promise<Failure | undefined> {
		if (this.isReady()) return undefined;
		if (this.#failure) return this.#failure;
		if (this.#active) return { code: "READINESS_BUSY", phase: this.#active.phase };

		let timeout: number;
		try { timeout = inputReadinessTimeoutMs(); }
		catch { return (this.#failure = { code: "READINESS_CONFIGURATION", phase: "entry" }); }
		const stop = new AbortController();
		const { signal } = stop;
		const settled = Promise.withResolvers<Failure | undefined>();
		const attempt: Attempt = {
			phase: "initialization",
			interrupt: code => finish({ code, phase: attempt.phase }),
		};
		this.#active = attempt;
		const cancel = () => attempt.interrupt("INPUT_CANCELLED");
		const finish = (failure?: Failure, results?: Map<ReadinessParticipant, Ready>) => {
			if (this.#active !== attempt) return;
			clearTimeout(timer);
			request?.removeEventListener("abort", cancel);
			this.#active = undefined;
			this.#ready = results;
			settled.resolve(failure);
			if (failure) stop.abort(failure.code);
		};
		// A failed check requires an explicit readiness retry. Interruptions do not poison the next input.
		const refuse = (code: keyof typeof outcomes) => {
			this.#failure = { code, phase: attempt.phase };
			finish(this.#failure);
		};
		const deadline = performance.now() + timeout;
		const timer = setTimeout(() => refuse("READINESS_TIMEOUT"), timeout);
		request?.addEventListener("abort", cancel, { once: true });
		const withinBudget = () => {
			if (signal.aborted) return false;
			if (performance.now() < deadline) return true;
			refuse("READINESS_TIMEOUT");
			return false;
		};
		void (async () => {
			// A session_start handler can submit synchronously. Let its binding install
			// the initialization record before reading it, inside the same deadline.
			await Promise.resolve();
			if (!withinBudget()) return;
			const initializations = await Promise.all(Array.from(this.#participants, participant => participant.initialize()));
			if (!withinBudget()) return;
			if (initializations.some(outcome => outcome.status !== "ready")) {
				if (initializations.some(outcome => outcome.status === "cancelled")) refuse("INITIALIZATION_CANCELLED");
				else refuse(initializations.some(outcome => outcome.status === "failed" && outcome.reason === "timeout") ? "READINESS_TIMEOUT" : "READINESS_FAILED");
				return;
			}
			const results = new Map<ReadinessParticipant, Ready>();
			const delivery = { ...this.#facts, signal };
			for (const phase of ["admission", "role"] as const) {
				if (this.#closed) break;
				attempt.phase = phase;
				const work: Promise<void>[] = [];
				for (const participant of this.#participants) {
					if (participant.check?.stage !== phase) continue;
					work.push(Promise.resolve(participant.check.wait(delivery)).then(result => {
						if (typeof result !== "boolean") results.set(participant, result);
						if (result === false && !signal.aborted) refuse("READINESS_DENIED");
					}));
				}
				if (work.length) await Promise.all(work);
				if (!withinBudget()) return;
			}
			const expired = expiredPhase(results);
			if (expired) finish({ code: "READINESS_EXPIRED", phase: expired });
			else finish(undefined, results);
		})().catch(() => { if (!signal.aborted) refuse("READINESS_FAILED"); });
		return settled.promise;
	}
}

// A harness may load each extension in its own module loader. Use the actual native session
// manager (weakly held), not a process-wide current session or a key merged by display name.
const SLOT: unique symbol = Symbol.for("pi-babel.input-readiness");
const processScope = globalThis as typeof globalThis & { [SLOT]?: {
	readonly tokens: WeakMap<object, object>;
	readonly scopes: WeakMap<object, Map<string, InputReadiness>>;
} };
const { tokens, scopes } = (processScope[SLOT] ??= { tokens: new WeakMap(), scopes: new WeakMap() });

/** Give bindings a shared runtime identity without exposing the native session manager. */
export function nativeSessionScope(manager: object): object {
	let token = tokens.get(manager);
	if (token === undefined) {
		token = Object.freeze({});
		tokens.set(manager, token);
	}
	return token;
}

export interface InputReadinessEntry {
	readonly readiness: InputReadiness;
	readonly participant: ReadinessParticipant;
	leave(reason?: SessionEndReason): void;
}

export function joinInputReadiness(scope: object, facts: Omit<InputReadinessDelivery, "signal">, participant: ReadinessParticipant): InputReadinessEntry {
	const sessions = scopes.get(scope) ?? new Map<string, InputReadiness>();
	scopes.set(scope, sessions);
	const id = facts.session.sessionId;
	const readiness = sessions.get(id) ?? new InputReadiness(scope, facts);
	sessions.set(id, readiness);
	readiness.join(participant);
	return { readiness, participant, leave: reason => {
		readiness.leave(participant, reason);
		if (readiness.empty) sessions.delete(id);
	} };
}
