import { inputReadinessTimeoutMs } from "../core/initialization-config";
import type { InputReadinessDelivery, InputReadinessResult, InputSubmission, SkillInvocation, WorkingInputMode } from "../interface/details/implementation";
import type { InitializationOutcome, SessionDelivery } from "../runtime/port";

type Stage = "initialization" | "admission" | "role";
const stageLabel: Record<Stage, string> = {
	initialization: "session initialization",
	admission: "Agent admission",
	role: "role context",
};

export interface ReadinessParticipant {
	readonly initialize: () => Promise<InitializationOutcome>;
	readonly retry: () => Promise<InitializationOutcome>;
	/** True only for a binding with registered tools and a role-stage check. */
	readonly roleTools: boolean;
	readonly submitText?: SessionDelivery["submitText"];
	readonly prepareSkill?: SessionDelivery["prepareSkill"];
	readonly check?: {
		readonly stage: Exclude<Stage, "initialization">;
		readonly wait: (delivery: InputReadinessDelivery) => InputReadinessResult | Promise<InputReadinessResult>;
	};
}

type Ready = Exclude<InputReadinessResult, boolean>;
interface Attempt {
	readonly stop: AbortController;
	readonly result: Promise<string | undefined>;
}

const SESSION_CHANGED = "Input cancelled: the native session changed. Submit a new input in the current session.";
const RETRIED = "Input cancelled by a readiness retry. Submit a new input; this input will not be replayed.";
const CLOSED = "Input cancelled by a readiness close. Submit a new input to continue.";
const BUSY = "Input refused: another submission is waiting for readiness. Submit again after it completes.";

/** One deadline and one admission decision shared by all bindings serving this native entry. */
export class InputReadiness {
	readonly #participants = new Set<ReadinessParticipant>();
	readonly #facts: Omit<InputReadinessDelivery, "signal">;
	#active: Attempt | undefined;
	#failure: string | undefined;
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
		if (this.#participants.size) this.#invalidate(SESSION_CHANGED);
		this.#participants.add(participant);
		this.#updateRoleTools();
	}

	leave(participant: ReadinessParticipant): void {
		this.#invalidate(SESSION_CHANGED);
		this.#participants.delete(participant);
		this.#updateRoleTools();
	}

	retry(): void {
		this.#closed = false;
		this.#invalidate(RETRIED);
		for (const participant of this.#participants) void participant.retry();
	}

	close(): void {
		this.#closed = true;
		this.#invalidate(CLOSED);
	}

	#invalidate(reason: string): void {
		const active = this.#active;
		this.#active = undefined;
		this.#failure = undefined;
		this.#ready = undefined;
		active?.stop.abort(reason);
	}

	isReady(): boolean {
		if (!this.#ready) return false;
		for (const result of this.#ready.values()) if (result.validWhile?.aborted) return false;
		return true;
	}

	prompt(participant: ReadinessParticipant): string | undefined {
		return this.isReady() ? this.#ready?.get(participant)?.systemContext : undefined;
	}

	async submit(participant: ReadinessParticipant, sessionId: string, input: string | SkillInvocation, mode: WorkingInputMode = "followUp", signal?: AbortSignal): Promise<InputSubmission> {
		if (signal?.aborted || this.#facts.session.sessionId !== sessionId) {
			return { status: "rejected", reason: SESSION_CHANGED };
		}
		if (this.#active) return { status: "rejected", reason: BUSY, retryable: true };
		const refusal = await this.admit();
		if (refusal) return { status: "rejected", reason: refusal };
		if (signal?.aborted || this.#closed || !this.#participants.has(participant) || !this.isReady()) {
			return { status: "rejected", reason: SESSION_CHANGED };
		}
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
			if (!admitted) return { status: "rejected", reason: "Business admission is not ready." };
			if (!hasContext) return { status: "rejected", reason: "Role context is not ready." };
		}
		try {
			if (typeof input !== "string") {
				if (!participant.prepareSkill) return { status: "rejected", reason: "Skill invocation is unavailable in this session." };
				const admission = this.#ready;
				const { name, args, instructions } = input;
				const tail = args && instructions ? args + "\n\n" + instructions : args || instructions;
				input = tail ? `/skill:${name} ${tail}` : `/skill:${name}`;
				const prepared = await participant.prepareSkill(input).catch(() => "Skill definition is unavailable.");
				if (typeof prepared === "string") return { status: "rejected", reason: prepared };
				if (signal?.aborted || this.#ready !== admission || !this.isReady()) return { status: "rejected", reason: SESSION_CHANGED };
				if (prepared) return prepared() ? { status: "submitted" } : { status: "rejected", reason: SESSION_CHANGED };
			}
			const result = participant.submitText?.(input, mode);
			if (result === "submitted") return { status: "submitted" };
			if (result === "session-changed") return { status: "rejected", reason: SESSION_CHANGED };
			return { status: "rejected", reason: `Native ${mode} input is unavailable for this session.` };
		} catch {
			return { status: "unknown" };
		}
	}

	admit(): string | undefined | Promise<string | undefined> {
		if (this.isReady()) return undefined;
		if (this.#failure) return this.#failure;
		if (this.#active) return BUSY;

		let timeout: number;
		try { timeout = inputReadinessTimeoutMs(); }
		catch { return (this.#failure = "Input refused: the readiness budget configuration is invalid."); }
		const stop = new AbortController();
		const { signal } = stop;
		const settled = Promise.withResolvers<string | undefined>();
		const attempt = { stop, result: settled.promise };
		this.#active = attempt;
		let stage: Stage = "initialization";
		const refuse = (detail: string) => `Input refused: ${stageLabel[stage]} ${detail}. Retry readiness and submit a new input.`;
		const finish = (failure?: string, results?: Map<ReadinessParticipant, Ready>) => {
			clearTimeout(timer);
			if (this.#active === attempt) {
				this.#active = undefined;
				this.#failure = failure;
				this.#ready = results;
			}
			settled.resolve(failure);
			if (failure && !signal.aborted) stop.abort(failure);
		};
		const deadline = performance.now() + timeout;
		const timer = setTimeout(() => finish(refuse("timed out")), timeout);
		signal.addEventListener("abort", () => finish(String(signal.reason)), { once: true });
		const withinBudget = () => {
			if (signal.aborted) return false;
			if (performance.now() < deadline) return true;
			finish(refuse("timed out"));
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
				finish(refuse(initializations.some(outcome => outcome.status === "failed" && outcome.reason === "timeout") ? "timed out" : "failed"));
				return;
			}
			const results = new Map<ReadinessParticipant, Ready>();
			const delivery = { ...this.#facts, signal };
			for (const phase of ["admission", "role"] as const) {
				if (this.#closed) break;
				stage = phase;
				const work: Promise<void>[] = [];
				for (const participant of this.#participants) {
					if (participant.check?.stage !== phase) continue;
					work.push(Promise.resolve(participant.check.wait(delivery)).then(result => {
						if (typeof result !== "boolean") results.set(participant, result);
						if (result === false && !signal.aborted) finish(refuse("is not ready"));
					}));
				}
				if (work.length) await Promise.all(work);
				if (!withinBudget()) return;
			}
			if ([...results.values()].some(result => result.validWhile?.aborted)) finish(refuse("became unavailable"));
			else finish(undefined, results);
		})().catch(() => { if (!signal.aborted) finish(refuse("failed")); });
		return attempt.result;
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
	leave(): void;
}

export function joinInputReadiness(scope: object, facts: Omit<InputReadinessDelivery, "signal">, participant: ReadinessParticipant): InputReadinessEntry {
	const sessions = scopes.get(scope) ?? new Map<string, InputReadiness>();
	scopes.set(scope, sessions);
	const id = facts.session.sessionId;
	const readiness = sessions.get(id) ?? new InputReadiness(scope, facts);
	sessions.set(id, readiness);
	readiness.join(participant);
	return { readiness, participant, leave: () => {
		readiness.leave(participant);
		if (readiness.empty) sessions.delete(id);
	} };
}

export { SESSION_CHANGED as inputSessionChanged };
