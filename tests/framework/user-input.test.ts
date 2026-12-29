/**
 * The input axis's native mapping at the public adapter seam (S1; contract P1, P2, S1).
 *
 * The harness has exactly one fact about input the user themselves submitted: its own `input`
 * event, published when a submission is admitted to a session — an ordinary prompt, a queued steer,
 * a follow-up and a user-invoked skill alike, because the harness publishes it before it decides
 * what the submission is. What this suite observes is that mapping and nothing about what a
 * consumer does with it: the fact reaches a subscribed group as the session it belongs to, its
 * owner, its UI fact and its feedback channel, an `extension`-sourced submission is not user input
 * and reaches no one, and a definition that observes no input asks the harness for no input event
 * at all.
 *
 * This is the harness-neutral half of the seam: the adapter is the same one the loader binds, and
 * the definition is bound through it exactly as an assembly binds one. What only a real host can
 * answer — that its own submissions really publish this event, for a prompt and for a skill — is
 * the dock's, not this file's.
 */
import { describe, expect, test, vi } from "bun:test";
import type { OmpCommandContext, OmpExtensionApi, OmpSessionContext } from "../../adapters/omp";
import * as frameworkOmp from "../../adapters/omp";
import { joinInputReadiness } from "../../framework/behaviors/input-readiness";
import type { InputReadinessDeclaration } from "../../framework/interface/details/implementation";
import type { UserInputDelivery } from "../../framework/interface/session";
import {
	type ExtensionDefinition,
	type ImplementationEventHandlers,
	defineExtension,
	defineImplementation,
} from "../../framework/interface";

/** The definition under test: a command, so the suite can tell a refused binding from an unbound one. */
const PROBE: ExtensionDefinition = defineExtension({
	id: "input-probe",
	displayName: "inputProbe",
	commands: [{ type: "directed", name: "input-probe", state: "enabled" }],
});

/** One native input event as the loader delivers it. */
type InputHandler = (
	event: { readonly type: "input"; readonly text: string; readonly source: "interactive" | "rpc" | "extension" },
	ctx: OmpSessionContext,
) => void;

/** The native surface a loader hands the factory, recording what the adapter registered. */
interface NativeSurface {
	/** The registrations the adapter made, in call order. */
	readonly registrations: string[];
	/** The semantic input facts the framework dispatched, in call order. */
	readonly observed: UserInputDelivery[];
	/** Whether the adapter subscribed the native input event at all. */
	readonly subscribed: boolean;
	/** What the binding wrote on the process's non-model channel (stderr) while it bound. */
	readonly diagnostic: string;
	/** One submission, as the harness publishes it for one session. */
	submit(options: {
		readonly source: "interactive" | "rpc" | "extension";
		readonly sessionId?: string;
		readonly hasUI?: boolean;
	}): void;
}

/** Builds one bound definition over a recording native surface. */
function boundSurface(
	options: { readonly events?: ImplementationEventHandlers<{}>; readonly refusesInput?: boolean } = {},
): NativeSurface {
	const inputHandlers: InputHandler[] = [];
	const registrations: string[] = [];
	const observed: UserInputDelivery[] = [];

	const contextOf = (sessionId: string, hasUI: boolean): OmpSessionContext => ({
		agent: { kind: "main", id: "Main" },
		sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
		hasUI,
		ui: { notify: () => {}, setWidget: () => {} },
	});

	const api: OmpExtensionApi = {
	registerTool() {},
	setLabel(): void {},
		registerCommand(name): void {
			registrations.push(`command:${name}`);
		},
		appendEntry(): void {},
		on(event: string, handler: never): void {
			if (event !== "input") return;
			// A surface that cannot publish submissions at all refuses the registration, which is the
			// only way a harness states that this fact does not exist here.
			if (options.refusesInput === true) throw new Error("this surface has no input event");
			inputHandlers.push(handler as InputHandler);
		},
}

	const events: ImplementationEventHandlers<{}> =
		options.events ??
		({
			user_input: (_state, delivery: UserInputDelivery) => {
				observed.push(delivery);
			},
		} satisfies ImplementationEventHandlers<{}>);
	const factory = frameworkOmp.ompAdapter(PROBE, {
		implementation: defineImplementation({
			create: () => ({}),
			subscriptions: [{ scope: "session", events }],
			commands: { "input-probe": { run: () => undefined } },
		}),
	});
	// The adapter's own diagnostics go to stderr, because startup precedes any UI: captured here so a
	// case can read what the operator would have been told.
	const chunks: string[] = [];
	const original = process.stderr.write;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as typeof process.stderr.write;
	let bound: boolean;
	try {
		bound = factory(api).bound;
	} finally {
		process.stderr.write = original;
	}
	if (!bound) throw new Error("the input probe definition did not bind");

	return {
		registrations,
		observed,
		subscribed: inputHandlers.length > 0,
		diagnostic: chunks.join(""),
		submit(options) {
			for (const handler of inputHandlers) {
				handler(
					{ type: "input", text: "a submitted prompt", source: options.source },
					contextOf(options.sessionId ?? "session-1", options.hasUI ?? true),
				);
			}
		},
	};
}

// Seam: native OMP input on a production adapter binding. P32 requires that input,
// not only run initiation, await identity. A late prompt-only barrier returns here early.
test("session-identity-fork-groups P32 native input waits for owner initialization", async () => {
	const started = Promise.withResolvers<void>();
	const initialized = Promise.withResolvers<void>();
	const native = new Map<string, (event: { type: string; source?: string; text?: string }, ctx: OmpSessionContext) => unknown>();
	const ctx: OmpSessionContext = {
		agent: { kind: "main", id: "Main" },
		sessionManager: { getSessionId: () => "ready-input-identity", getBranch: () => [] },
		hasUI: false,
		ui: { notify: () => {}, setWidget: () => {} },
	};
	const api: OmpExtensionApi = {
		setLabel() {}, registerTool() {}, registerCommand() {}, appendEntry() {},
		on(event: string, handler: never) { native.set(event, handler); },
	};
	frameworkOmp.ompAdapter(defineExtension({ id: "input-identity", displayName: "Input identity" }), {
		implementation: defineImplementation({
			create: () => ({}),
			initialize: () => { started.resolve(); return initialized.promise; },
		}),
	})(api);
	await native.get("session_start")?.({ type: "session_start" }, ctx);
	await started.promise;
	let admitted = false;
	const input = Promise.resolve(native.get("input")?.({ type: "input", source: "rpc", text: "first input" }, ctx))
		.then(result => { admitted = true; return result; });
	try {
		await Promise.resolve();
		expect(admitted).toBe(false);
	} finally {
		initialized.resolve();
		await input;
		await native.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
	}
	expect(await input).toBeUndefined();
});

// Independent expectation P32: the native seam cannot release while either external
// prerequisite is absent, even though both bindings have initialized successfully.
test("session-identity-fork-groups P32 input waits for admission and then role context across bindings", async () => {
	const host = readinessHost();
	const admitted = Promise.withResolvers<void>();
	const roleRead = Promise.withResolvers<void>();
	const role = Promise.withResolvers<void>();
	host.bind("admission", { stage: "admission", wait: async () => { await admitted.promise; return true; } });
	host.bind("role", { stage: "role", wait: async () => { roleRead.resolve(); await role.promise; return true; } });
	await host.start();
	let released = false;
	const first = host.submit().then(result => { released = true; return result; });
	try {
		await settledTasks();
		expect(released).toBe(false);
		admitted.resolve();
		await roleRead.promise;
		await settledTasks();
		expect(released).toBe(false);
		role.resolve();
		expect(await first).toBeUndefined();
	} finally {
		admitted.resolve();
		role.resolve();
		await host.end();
	}
});

// Seam: OMP native submission and the public readiness handle. The 15s deadline in
// framework/config.yaml must include both stages; changing phase must not restart it.
test.each(["admission", "role"] as const)("session-identity-fork-groups P39/P40 refuses a held %s phase within the original deadline", async phase => {
	vi.useFakeTimers();
	const host = readinessHost();
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<boolean>();
	const admissionStarted = Promise.withResolvers<void>();
	const admission = Promise.withResolvers<boolean>();
	host.bind("admission", { stage: "admission", wait: () => {
		admissionStarted.resolve();
		if (phase === "admission") { reached.resolve(); return release.promise; }
		return admission.promise;
	} });
	host.bind("role", { stage: "role", wait: () => { reached.resolve(); return release.promise; } });
	try {
		await host.start();
		const first = host.submit();
		await admissionStarted.promise;
		if (phase === "role") {
			vi.advanceTimersByTime(14_500);
			admission.resolve(true);
		}
		await reached.promise;
		vi.advanceTimersByTime(phase === "role" ? 500 : 15_000);
		expect(await first).toEqual({ handled: true });
		expect(host.notices).toEqual([expect.stringContaining(phase === "role" ? "role context timed out" : "Agent admission timed out")]);
		release.resolve(true);
		expect(await host.submit()).toEqual({ handled: true });
	} finally {
		admission.resolve(true);
		release.resolve(true);
		await host.end();
		vi.useRealTimers();
	}
});

// Exhaust the original deadline, then complete a distinct input well beyond it without
// resuming the Session. A reused deadline or old input replay changes the outcome.
test("session-identity-fork-groups P41 a timed-out input does not carry over to an explicit retry", async () => {
	vi.useFakeTimers();
	const host = readinessHost();
	const old = Promise.withResolvers<boolean>();
	const oldReached = Promise.withResolvers<void>();
	const next = Promise.withResolvers<boolean>();
	const nextReached = Promise.withResolvers<void>();
	let reads = 0;
	const binding = host.bind("role", { stage: "role", wait: () => {
		if (++reads === 1) { oldReached.resolve(); return old.promise; }
		nextReached.resolve();
		return next.promise;
	} });
	if (!binding.bound) throw new Error("Readiness probe did not bind");
	try {
		await host.start();
		const submitted = host.submit();
		await oldReached.promise;
		vi.advanceTimersByTime(15_000);
		expect(await submitted).toEqual({ handled: true });
		binding.inputReadiness.retry();
		old.resolve(true);
		const newInput = host.submit();
		await nextReached.promise;
		vi.advanceTimersByTime(14_999);
		next.resolve(true);
		expect(await newInput).toBeUndefined();
		expect(await submitted).toEqual({ handled: true });
		expect(host.notices).toHaveLength(1);
	} finally {
		old.resolve(true);
		next.resolve(true);
		await host.end();
		vi.useRealTimers();
	}
});

// A late success or exception from the old session cannot admit either submission.
test.each(["fork", "resume"] as const)("session-identity-fork-groups P33/P42 %s discards the old session's pending role read", async reason => {
	const host = readinessHost();
	const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const answer = [Promise.withResolvers<boolean>(), Promise.withResolvers<{ systemContext: string }>()] as const;
	const identities: string[] = [];
	host.bind("role", { stage: "role", wait: (_state, delivery) => {
		identities.push(delivery.session.sessionId);
		const index = delivery.session.sessionId === "readiness-a" ? 0 : 1;
		entered[index]!.resolve();
		return answer[index].promise;
	} });
	try {
		await host.start();
		const old = host.submit();
		await entered[0]!.promise;
		await host.switch(`readiness-${reason}`, reason);
		expect(await old).toEqual({ handled: true });
		let currentReleased = false;
		const current = host.submit().then(result => { currentReleased = true; return result; });
		await entered[1]!.promise;
		if (reason === "fork") answer[0].resolve(true);
		else answer[0].reject(new Error("late old read failed"));
		await settledTasks();
		expect(currentReleased).toBe(false);
		answer[1].resolve({ systemContext: "current authenticated role" });
		expect(await current).toBeUndefined();
		expect(identities).toEqual(["readiness-a", `readiness-${reason}`]);
		expect(await host.run()).toEqual({ systemPrompt: ["base system prompt", "current authenticated role"] });
		expect(host.notices).toEqual([expect.stringContaining("native session changed")]);
	} finally {
		answer[0].resolve(true);
		answer[1].resolve({ systemContext: "current authenticated role" });
		await host.end();
	}
});

// Exercise management while the public input is actually held at each of the three phases.
// The old input must settle before releasing the old work; only a new submission may succeed.
test.each(["initialization", "admission", "role"] as const)("session-identity-fork-groups P41/P43 retries and closes during %s without replay", async phase => {
	for (const action of ["retry", "close"] as const) {
		const host = readinessHost();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let firstAttempt = true;
		const wait = async () => {
			if (!firstAttempt) return;
			firstAttempt = false;
			reached.resolve();
			await release.promise;
		};
		const binding = phase === "initialization" ? host.bind("initialization", undefined, wait)
			: host.bind(phase, { stage: phase, wait: async () => { await wait(); return true; } });
		if (!binding.bound) throw new Error("Readiness probe did not bind");
		try {
			await host.start();
			const old = host.submit();
			await reached.promise;
			binding.inputReadiness[action]();
			expect(await old).toEqual({ handled: true });
			expect(host.notices).toEqual([expect.stringContaining(`readiness ${action}`)]);
			if (action === "retry" || phase === "initialization") release.resolve();
			expect(await host.submit()).toBeUndefined();
		} finally {
			release.resolve();
			await host.end();
		}
	}
});

// S4: an extension can initiate text at entry, before its own initializer has begun.
// Treating the missing initialization outcome as a failed one would lose this input.
test("AH01 text requested at session start waits for this entry's initialization", async () => {
	const host = readinessHost();
	const initialized = Promise.withResolvers<void>();
	const submitted = Promise.withResolvers<string>();
	const binding = host.bind("entry-sender", undefined, () => initialized.promise, sessionId => {
		if (!binding.bound) throw new Error("Entry sender did not bind");
		void binding.submitText(sessionId, "opening").then(result => submitted.resolve(result.status));
	});
	try {
		await host.start();
		await settledTasks();
		expect(host.sent).toEqual([]);
		initialized.resolve();
		expect(await submitted.promise).toBe("submitted");
		expect(host.sent).toEqual(["opening"]);
	} finally {
		initialized.resolve();
		await host.end();
	}
});

test("AH01 cancellation releases the gate without exposing the caller’s reason or replaying input", async () => {
	const host = readinessHost();
	const checking = Promise.withResolvers<void>();
	const held = Promise.withResolvers<boolean>();
	let first = true;
	const binding = host.bind("cancellable", { stage: "role", wait: () => {
		if (!first) return true;
		first = false;
		checking.resolve();
		return held.promise;
	} });
	if (!binding.bound) throw new Error("Sender did not bind");
	const request = new AbortController();
	const submit = () => binding.submitText("readiness-a", "private input", undefined, request.signal);
	try {
		expect(await submit()).toEqual({ status: "rejected", reason: expect.stringContaining("[ENTRY_MISSING]") });
		await host.start();
		const pending = submit();
		await checking.promise;
		request.abort(new Error("private credential"));
		const cancelled = await pending;
		expect(cancelled).toEqual({ status: "rejected", reason: expect.stringMatching(/\[INPUT_CANCELLED\].*role context/) });
		expect(JSON.stringify(cancelled)).not.toContain("private");
		expect(await submit()).toEqual({ status: "rejected", reason: expect.stringMatching(/\[INPUT_CANCELLED\].*input validation/) });
		expect(await binding.submitText("readiness-a", "fresh")).toEqual({ status: "submitted" });
		held.resolve(true);
		expect(host.sent).toEqual(["fresh"]);
	} finally {
		held.resolve(true);
		await host.end();
	}
});

test.each(["PARTICIPANT_LEFT", "READINESS_CLOSED", "READINESS_RETRIED", "SESSION_ENDED", "INPUT_CANCELLED", "SKILL_PREPARATION_FAILED"] as const)(
	"AH03 %s during Skill preparation cannot dispatch or authorize a retry", async code => {
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const request = new AbortController();
		const facts = { session: { sessionId: "skill-session", kind: "main" as const, unavailable: [] } };
		const scope = {};
		const initialize = async () => ({ status: "ready" as const });
		let calls = 0;
		const entry = joinInputReadiness(scope, facts, {
			initialize, retry: initialize, roleTools: false, isCurrentInputSession: () => true,
			prepareSkill: async () => {
				preparing.resolve();
				await release.promise;
				if (code === "SKILL_PREPARATION_FAILED") throw new Error("private Skill details");
				return () => { calls++; return true; };
			},
		});
		const skill = { name: "private-skill", args: "", instructions: "" };
		const input = entry.readiness.submit(entry.participant, facts.session.sessionId, skill, undefined, request.signal);
		try {
			await preparing.promise;
			switch (code) {
				case "PARTICIPANT_LEFT": entry.leave(); break;
				case "SESSION_ENDED": entry.leave("disposed"); break;
				case "INPUT_CANCELLED": request.abort("private token"); break;
				case "READINESS_CLOSED": entry.readiness.close(); break;
				case "READINESS_RETRIED":
				case "SKILL_PREPARATION_FAILED": entry.readiness.retry(); break;
			}
			release.resolve();
			const result = await input;
			expect(result).toEqual({ status: "rejected", reason: expect.stringContaining(`[${code}]`) });
			if (result.status === "rejected") expect(result.reason).toContain("Skill preparation");
			expect(JSON.stringify(result)).not.toContain("private");
			expect(calls).toBe(0);
		} finally { release.resolve(); entry.leave(); }
	},
);

// S4 / P28: a fresh deadline per phase would admit the expired text after recovery.
// Observe the public native send boundary, not the input event it might later publish.
test.each(["initialization", "admission", "role"] as const)("AH01 proactive text expires during %s within one 15s budget and never replays", async phase => {
	vi.useFakeTimers();
	const host = readinessHost();
	const initialized = Promise.withResolvers<void>();
	const admitted = Promise.withResolvers<boolean>();
	const role = Promise.withResolvers<boolean>();
	const checkingAdmission = Promise.withResolvers<void>();
	const checkingRole = Promise.withResolvers<void>();
	const binding = host.bind("sender");
	if (!binding.bound) throw new Error("Sender did not bind");
	host.bind("admission", { stage: "admission", wait: () => {
		checkingAdmission.resolve();
		return admitted.promise;
	} }, () => initialized.promise);
	host.bind("role", { stage: "role", wait: () => { checkingRole.resolve(); return role.promise; } });
	try {
		await host.start();
		const expired = binding.submitText("readiness-a", "expired");
		vi.advanceTimersByTime(5_000);
		if (phase !== "initialization") {
			initialized.resolve();
			await checkingAdmission.promise;
		}
		vi.advanceTimersByTime(5_000);
		if (phase === "role") {
			admitted.resolve(true);
			await checkingRole.promise;
		}
		vi.advanceTimersByTime(4_999);
		expect(host.sent).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(await expired).toEqual({ status: "rejected", reason: expect.stringMatching(/\[READINESS_TIMEOUT\].*timed out/) });
		initialized.resolve();
		admitted.resolve(true);
		role.resolve(true);
		binding.inputReadiness.retry();
		expect(await binding.submitText("readiness-a", "fresh")).toEqual({ status: "submitted" });
		expect(host.sent).toEqual(["fresh"]);
	} finally {
		initialized.resolve();
		admitted.resolve(true);
		role.resolve(true);
		await host.end();
		vi.useRealTimers();
	}
});

// S4 / P34: returning to the same ID must not let a pending intervention
// follow the current session, even if its original readiness check succeeds.
test("AH02 steer cannot cross a session transfer while waiting for readiness", async () => {
	const host = readinessHost();
	host.ctx.isIdle = () => false;
	const checking = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<boolean>();
	const binding = host.bind("steer-sender", { stage: "admission", wait: () => {
		checking.resolve();
		return ready.promise;
	} });
	if (!binding.bound) throw new Error("Sender did not bind");
	try {
		await host.start();
		const old = binding.submitText("readiness-a", "old", "steer");
		await checking.promise;
		expect(host.sent).toEqual([]);
		await host.switch("readiness-b", "resume");
		expect(await old).toEqual({ status: "rejected", reason: expect.stringMatching(/\[SESSION_CHANGED\].*Agent admission/) });
		expect(await binding.submitText("readiness-a", "wrong target", "steer")).toEqual({
			status: "rejected", reason: expect.stringContaining("[SESSION_MISMATCH]"),
		});
		await host.switch("readiness-a", "resume");
		ready.resolve(true);
		expect(await binding.submitText("readiness-a", "fresh", "steer")).toEqual({ status: "submitted" });
		expect(host.sent).toEqual(["fresh"]);
	} finally {
		ready.resolve(true);
		await host.end();
	}
});

// S4 / P34: an OMP surface without activity or native user delivery cannot
// safely steer. Reject before sending; do not report a fictitious session change.
test.each(["activity", "user delivery"] as const)("AH02 steer explains unavailable native %s without sending", async missing => {
	const host = readinessHost();
	if (missing === "activity") delete host.ctx.isIdle;
	else delete host.api.sendUserMessage;
	const binding = host.bind("steer-sender");
	if (!binding.bound) throw new Error("Sender did not bind");
	try {
		await host.start();
		expect(await binding.submitText("readiness-a", "intervene", "steer")).toMatchObject({
			status: "rejected", reason: expect.stringMatching(/steer.*unavailable/i),
		});
		expect(host.sent).toEqual([]);
	} finally {
		await host.end();
	}
});

function settledTasks(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

function readinessHost() {
	const handlers = new Map<string, ((event: Record<string, unknown>, ctx: OmpSessionContext) => unknown)[]>();
	let sessionId = "readiness-a";
	const sent: string[] = [];
	const notices: string[] = [];
	const ctx: OmpSessionContext = {
		agent: { kind: "main", id: "Main" },
		sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
		hasUI: true,
		ui: { notify: text => { notices.push(text); }, setWidget() {} },
		isIdle: () => true,
		hasPendingMessages: () => false,
	};
	const api: OmpExtensionApi = {
		setLabel() {}, registerTool() {}, registerCommand() {}, appendEntry() {},
		async sendUserMessage(text) { sent.push(text); },
		on(event: string, handler: never) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	};
	const emit = async (type: string, fields: Record<string, unknown> = {}) => {
		for (const handler of handlers.get(type) ?? []) {
			const result = await handler({ type, ...fields }, ctx);
			if (result !== undefined) return result;
		}
	};
	return {
		api, ctx, notices, sent,
		bind(id: string, readiness?: InputReadinessDeclaration<object>, initialize?: () => Promise<void>, enter?: (sessionId: string) => void) {
			return frameworkOmp.ompAdapter(defineExtension({ id, displayName: id }), {
				implementation: defineImplementation({ create: () => ({}),
					...(readiness ? { inputReadiness: readiness } : {}), ...(initialize ? { initialize } : {}),
					subscriptions: enter ? [{ scope: "owner", events: { session_start: (_, delivery) => enter(delivery.session.sessionId) } }] : [],
				}),
			})(api);
		},
		start: () => emit("session_start"),
		end: () => emit("session_shutdown"),
		submit: () => emit("input", { source: "rpc", text: "test submission" }),
		run: () => emit("before_agent_start", { systemPrompt: ["base system prompt"] }),
		switch: (id: string, reason: "fork" | "resume") => { sessionId = id; return emit("session_switch", { reason }); },
	};
}

describe("the harness's own submission reaches a subscribed group as a user input fact (P1, P2)", () => {
	test("a submitted prompt is delivered as this session's user input", () => {
		const surface = boundSurface();

		surface.submit({ source: "rpc", sessionId: "session-main" });

		expect(surface.observed).toHaveLength(1);
		const delivery = surface.observed[0] as UserInputDelivery;
		expect(delivery.event).toEqual({ kind: "user_input" });
		expect(delivery.session.sessionId).toBe("session-main");
		expect(delivery.owner.kind).toBe("owner");
		expect(delivery.hasUI).toBe(true);
		// The feedback channel every subscriber delivery carries, so a consumer that has something to
		// report about a submission has somewhere to report it.
		expect(typeof delivery.feedback.notify).toBe("function");
	});

	test("a user-invoked skill submission is the same fact as an ordinary prompt", () => {
		const surface = boundSurface();

		// The harness publishes one submission event whatever the submission turned out to be: its
		// own skill dispatch reads that same event's text after this mapping, so a skill the user
		// invoked arrives here exactly as a plain prompt does.
		surface.submit({ source: "interactive" });
		surface.submit({ source: "rpc" });

		expect(surface.observed.map(delivery => delivery.session.sessionId)).toEqual(["session-1", "session-1"]);
	});

	test("a submission an extension itself made is not the user's input", () => {
		const surface = boundSurface();

		surface.submit({ source: "extension" });

		expect(surface.observed).toHaveLength(0);
	});
});

describe("the input axis is subscribed only when it is observed (S1)", () => {
	test("a definition that observes no input asks the harness for no input event", () => {
		const surface = boundSurface({ events: { round_start: () => undefined } });

		expect(surface.subscribed).toBe(false);
	});

	test("a surface that publishes no submission event is named on the non-model channel, and the rest of the binding stands", () => {
		const surface = boundSurface({ refusesInput: true });

		// The absence is stated rather than filled in: no input is reported for this binding, because no
		// submission fact exists here to report. The wording names the definition and the fact, and the
		// command the definition declares is registered either way.
		expect(surface.diagnostic).toContain(`${PROBE.id}: this harness publishes no submission event (input)`);
		expect(surface.subscribed).toBe(false);
		expect(surface.observed).toEqual([]);
		expect(surface.registrations).toContain("command:input-probe");

		// And the definition really is bound: an un-subscribed optional fact is not a refused binding.
		surface.submit({ source: "interactive" });
		expect(surface.observed).toEqual([]);
	});
});
