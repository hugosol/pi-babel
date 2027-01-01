/**
 * The session-state machine at the OMP extension seam (E12, P33, P6): the value a session reports
 * once it is armed, the semantic round edges that move it, and when a move is worth reporting.
 *
 * The extension is driven exactly as the loader drives it: its OMP assembly binds the definition
 * against the double, the command the framework registered arms a session, and the native run
 * events the harness would deliver are handed to the same binding. Nothing here calls the machine
 * directly — what the panel receives is the whole of what a test observes, so the edge synthesis,
 * the owner scope and the state machine are exercised together, at the seam they compose at.
 *
 * The terminal labels below document consumers of one normalized, quiescent settle; they do not
 * supply four distinct native terminal stimuli. Native adapter continuation/quiescence mapping
 * is guarded by `tests/framework/round.test.ts`, while `tests/harness-dock/round-facts.test.ts`
 * observes an ordinary tool continuation on the real host. Neither establishes the four labeled
 * host terminal paths individually, nor abort-before-message behavior; this suite claims none of
 * those host-path proofs. Subagent owner isolation is exercised separately below.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import type { OmpCommandContext } from "../../adapters/omp";
import {
	type PanelRequest,
	EVENTS_PATH,
	setPanelRequestForTest,
	envelopeOf,
	registered,
	cleanupPanelTest,
} from "./support/panel-protocol";
import type { HttpRequestOptions, HttpRequestResult } from "../../framework/interface/general/http";
import { connectArgoConfig } from "../../extensions/connect-argo/shared-logic/panel/config";
import { CONNECT_ARGO } from "../../extensions/connect-argo/definition";
import connectArgo from "../../extensions/connect-argo/harnesses/omp";
import { argoSessions } from "../../extensions/connect-argo/shared-logic/session/session";
import { type OmpDouble, ompDouble } from "./support/omp-double";

/** The endpoint the extension's own `config.yaml` ships; the file is the only source. */
const ENDPOINT = "http://127.0.0.1:18787";
/** The owner key the framework resolves for one main session. */
const ownerKey = (sessionId: string) => `main:${sessionId}`;

/** One outbound request the extension made, as the framework's call received it. */
interface Request {
	readonly url: string;
	readonly init: HttpRequestOptions;
}

/** The panel's answer to one request. */
const panelAnswer = (status: number, body: unknown): HttpRequestResult =>
	({ ok: true as const, response: new Response(JSON.stringify(body), { status }) });


/** Exact state payloads in wire order. */
function statePushes(requests: readonly Request[]): unknown[] {
	return requests.map(envelopeOf).filter(event => event.kind === "compact").map(event => event.data);
}

function lastState(requests: readonly Request[]): unknown {
	const states = statePushes(requests);
	return states[states.length - 1];
}

/** Records every request and answers each of them as soon as it arrives. */
function panel(): { readonly requests: Request[]; readonly request: PanelRequest } {
	const requests: Request[] = [];
	return {
		requests,
		request: async (url, init = {}) => {
			requests.push({ url, init });
			return envelopeOf({ url, init }).kind === "full" ? panelAnswer(200, registered(1)) : panelAnswer(200, { outcome: "accepted" });
		},
	};
}

/** Binds the extension against a fresh double and injects one panel. */
function bound(request: PanelRequest): OmpDouble {
	const double = ompDouble();
	connectArgo(double.api);
	// A real binding sends through the framework's own request; the fake takes its place.
	setPanelRequestForTest(request);
	return double;
}

/** Lets an unawaited promise chain — the arm effect, the flusher's drain — run to its end. */
async function settleAll(): Promise<void> {
	for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
}

/**
 * Arms one session and returns the double, the panel's requests and the context it ran in.
 *
 * The framework never awaits an injected command implementation, so the arm effect's own
 * completion is what this waits for — and then one settled turn, so the state report that follows
 * the register has left the owner's queue the way any other queued event does.
 */
async function armed(
	sessionId: string,
	idle: boolean,
): Promise<{ readonly double: OmpDouble; readonly requests: Request[]; readonly ctx: OmpCommandContext }> {
	const { requests, request } = panel();
	const double = bound(request);
	const ctx = double.context({ sessionId, cwd: "E:/work/state", idle });
	double.startSession(ctx);
	const announced = double.nextNotification();
	double.run("connect-argo", "", ctx);
	await announced;
	await settleAll();
	return { double, requests, ctx };
}

afterEach(cleanupPanelTest);

/** Fake timers are per-file state: a failure case must not leave them installed for the next. */
afterEach(() => {
	jest.useRealTimers();
});

describe("arming reports the state the idle fact answers (E12, P33, story 74)", () => {
	test("an arm that can take input reports 空闲, on the owner's own queue behind the register", async () => {
		const { requests } = await armed("state-idle", true);

		// Two events, in order, both on the protocol's fixed route: the register the panel answered,
		// then the state the arm path reports unconditionally.
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["full", "compact"]);
		expect(requests[1]?.url).toBe(`${ENDPOINT}${EVENTS_PATH}`);
		expect(requests[1]?.init.method).toBe("POST");
		expect(requests[1]?.init.proxy).toBe(false);
		// A queued push declares the extension's own configured budget — never an endless one; the
		// wait's real length is established in `request-timeout.test.ts`.
		expect(requests[1]?.init.timeoutMs).toBe(connectArgoConfig().requestTimeoutMs);
		expect(JSON.parse(requests[1]?.init.body ?? "")).toEqual({
			agentId: "test-agent",
			kind: "report",
			data: { value: "idle", roundSequence: 0, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
		});
	});

	test("an arm while the agent is working reports 工作中 rather than a 空闲 it never was", async () => {
		const { requests } = await armed("state-busy", false);

		expect(statePushes(requests)).toEqual([{ value: "working", roundSequence: 0, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }]);
	});

	test("repeat connect does not republish the initial state", async () => {
		const { double, requests, ctx } = await armed("state-rearm", true);
		double.run("connect-argo", "", ctx);
		await settleAll();
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["full", "compact"]);
		expect(statePushes(requests)).toEqual([{ value: "idle", roundSequence: 0, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }]);
	});
});

describe("the round edges move the state (E12, P33, story 74)", () => {
	test("round_start reports 工作中 and round_end reports 等待用户输入", async () => {
		const { double, requests, ctx } = await armed("state-edges", true);

		double.startRun(ctx);
		await settleAll();
		expect(lastState(requests)).toEqual({ value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null });

		await double.settleRun(ctx);
		await settleAll();
		expect(lastState(requests)).toEqual({ value: "awaiting-input", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null });

		// The whole trace: the arm's own report, then one report per real transition — and nothing
		// repeated for the transitions that never happened between them.
		expect(statePushes(requests)).toEqual([
			{ value: "idle", roundSequence: 0, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
			{ value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
			{ value: "awaiting-input", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
		]);
	});

	test("a start advances the sequence even while working; repeated ends are silent", async () => {
		const steady = await armed("state-steady", false);
		steady.double.startRun(steady.ctx);
		await settleAll();

		expect(statePushes(steady.requests)).toEqual([{ value: "working", roundSequence: 0, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }, { value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }]);
		steady.double.shutdown(steady.ctx);

		// And the same value arriving twice in a row is one report: the settle that follows a
		// reported end leaves 等待用户输入 where it already is.
		const again = await armed("state-repeat", true);
		again.double.startRun(again.ctx);
		await again.double.settleRun(again.ctx);
		await again.double.settleRun(again.ctx);
		await settleAll();

		expect(statePushes(again.requests)).toEqual([
			{ value: "idle", roundSequence: 0, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
			{ value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
			{ value: "awaiting-input", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
		]);
	});

	test("a settle that already scheduled its continuation is not a round end", async () => {
		const { double, requests, ctx } = await armed("state-continue", true);
		double.startRun(ctx);
		await settleAll();

		// The agent has already scheduled its own next piece of work: an automatic retry, a recovery
		// turn or a queued drain is a pause inside the round, not the operator's turn to speak.
		await double.settleRun(ctx, { willContinue: true });
		await settleAll();
		expect(lastState(requests)).toEqual({ value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null });

		// The real settle, once nothing is left to continue, is the round's end.
		await double.settleRun(ctx);
		await settleAll();
		expect(lastState(requests)).toEqual({ value: "awaiting-input", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null });
	});

	test("a settle that cannot establish quiescence leaves the value where it was", async () => {
		const { double, requests, ctx } = await armed("state-busy-settle", true);
		double.startRun(ctx);
		await settleAll();

		// The session still reports itself busy when the run settles — a fact this harness states per
		// delivery. An unestablished quiescence closes no round, so no edge arrives and nothing here
		// invents a 等待用户输入 the session did not reach.
		await double.settleRun(double.context({ sessionId: "state-busy-settle", cwd: "E:/work/state", idle: false }));
		await settleAll();

		expect(statePushes(requests)).toEqual([
			{ value: "idle", roundSequence: 0, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
			{ value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
		]);
	});
});

describe("the normalized quiescent settle used by terminal consumers (E12)", () => {
	/**
	 * Retain each terminal-consumer row for traceability, without claiming its native cause was
	 * stimulated: every row supplies the same no-continuation, quiescent native settle. The
	 * observable contract here is that this normalized settle cannot strand the card in 工作中.
	 */
	const terminalShapes = [
		"尾消息仍带 toolCall",
		"skip-post-turn-maintenance",
		"successful yield",
		"compaction deferredHandoff / automaticContinuationBlocked",
	];

	for (const [index, label] of terminalShapes.entries()) {
		test(`normalized settle for ${label} lands on 等待用户输入 (not native-path evidence)`, async () => {
			const { double, requests, ctx } = await armed(`state-terminal-${index}`, true);
			double.startRun(ctx);
			await double.settleRun(ctx);
			await settleAll();

			expect(lastState(requests), label).toEqual({ value: "awaiting-input", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null });
		});
	}

	test("a subagent's round edges never move the main session's state", async () => {
		const { double, requests, ctx } = await armed("state-main", true);
		double.startRun(ctx);
		await double.settleRun(ctx);
		await settleAll();
		expect(lastState(requests)).toEqual({ value: "awaiting-input", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null });

		// The subagent follows the armed session: its owner resolves to the very same owner key, so
		// nothing but the framework's owner scope keeps its rounds from driving this record.
		double.agents.set("Main", {
			id: "Main",
			kind: "main",
			session: { sessionManager: { getSessionId: () => "state-main" } },
		});
		double.agents.set("0-Explore", { id: "0-Explore", kind: "sub", parentId: "Main" });
		const subagent = double.context({ sessionId: "state-main-sub", cwd: "E:/work/state", kind: "sub", parentId: "Main" });

		double.startRun(subagent);
		await settleAll();
		await double.settleRun(subagent);
		await settleAll();

		expect(statePushes(requests)).toEqual([
			{ value: "idle", roundSequence: 0, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
			{ value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
			{ value: "awaiting-input", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
		]);
		expect(argoSessions.get(ownerKey("state-main"))?.reports.state).toBe("awaiting-input");
	});
});

describe("the heartbeat carries the state and never moves it (E12, story 76)", () => {
	test("P37 completed rounds advance the next heartbeat, repeated beats never advance the sequence", async () => {
		const { double, requests, ctx } = await armed("sequence", false);
		const beat = double.timers[0]!.callback;
		for (let round = 0; round < 2; round++) {
			double.startRun(ctx);
			await double.settleRun(double.context({ sessionId: "sequence", cwd: "E:/work/state", idle: true }));
		}
		const mark = requests.length;
		beat();
		beat();
		await settleAll();
		expect(requests.slice(mark).map(envelopeOf).map(event => event.data)).toEqual([
			{ value: "awaiting-input", roundSequence: 2, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
			{ value: "awaiting-input", roundSequence: 2, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
		]);
		expect(lastState(requests)).toEqual({ value: "awaiting-input", roundSequence: 2, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null });
	});

	test("a beat repeats the latest compact state", async () => {
		jest.useFakeTimers();
		const { double, requests, ctx } = await armed("state-beat", true);
		double.startRun(ctx);
		await settleAll();

		double.timers[0]?.callback();
		await settleAll();
		const first = requests.slice(3).filter(request => envelopeOf(request).kind === "compact");
		expect(first).toHaveLength(1);
		expect(JSON.parse(first[0]?.init.body ?? "")).toEqual({
			agentId: "test-agent",
			kind: "report",
			data: { value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null },
		});

		// A standing-still session beats the same value again and migrates nothing: the beat repeats
		// the record verbatim and never becomes a second report of the same state.
		double.timers[0]?.callback();
		await settleAll();
		expect(requests.slice(3).filter(request => envelopeOf(request).kind === "compact")).toHaveLength(2);
		expect(statePushes(requests).slice(1)).toEqual(Array(3).fill({ value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }));
		expect(argoSessions.get(ownerKey("state-beat"))?.reports.state).toBe("working");
	});
});

describe("the tri-state lives in the extension's own record (P6)", () => {
	test("the framework's State declaration is one value, and the three-valued state is not in it", async () => {
		// The definition is where a second current value would have to be declared, and there is
		// exactly one: `enabled`, in memory, not inherited.
		expect(CONNECT_ARGO.state).toEqual({ field: "enabled", persistence: "memory", inheritance: "none" });

		const { double, requests, ctx } = await armed("state-owner", true);
		double.startRun(ctx);
		await double.settleRun(ctx);
		await settleAll();

		// The value the panel is told lives in the owner's own record, reported on the wire's own
		// `state` event — never as a framework State field, which is why nothing about the session
		// was persisted for it and why the tri-state survives with no declared cell behind it.
		expect(argoSessions.get(ownerKey("state-owner"))?.reports.state).toBe("awaiting-input");
		expect(double.appended).toEqual([]);
		expect(statePushes(requests)).toEqual([{ value: "idle", roundSequence: 0, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }, { value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }, { value: "awaiting-input", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }]);
	});
});
