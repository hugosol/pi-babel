import { probeKind } from "./support/report";
/**
 * The connection semantics the unified request budget must not have rewritten (P20, P21, P22, P23).
 *
 * This suite is the regression owner of four promises about behavior the budget unification moved
 * under: the beat is still the extension's own 10s cadence and is still cancelled by the stop; a
 * failed or timed-out request is still dropped rather than retried, backed off or compensated for;
 * the background push still ends the connection on the third consecutive failure and still resets
 * on a success; and the command and lifecycle paths still send the panel's own protocol, verified
 * by the actual pi-argonauts receiving a whole session.
 *
 * Two kinds of evidence are kept apart, because they answer different questions. The controlled
 * runs (`support/budget-probe.ts`) drive the extension as the loader does in a process of its own
 * — a budget other than the shipped one can only be observed there — with the harness's timer
 * standing on a {@link ControlledClock} the run advances by exact virtual milliseconds, so a beat's
 * *period* is what produces it and a cancelled interval produces nothing; the panel behind them is
 * a real local HTTP service whose own receipt record and answer bodies are read off the wire. The
 * interop run drives the same extension at the actual pi-argonauts panel, whose own read side is where
 * the registered row, its states and its removal are read back.
 *
 * Nothing here re-states a constant. The cadence is proven by advancing exactly one period and
 * counting what came out; the failure rules are proven by an independently scripted sequence of
 * answers; and the protocol is proven by what the real panel recorded, not by an echo of what this
 * suite sent. The shipped 1000ms budget is read through the framework's configuration interface
 * (P13), never repeated as a literal.
 *
 * The outbound queue's own policy — one flusher, one event at a time, the bound that drops the
 * oldest heartbeat — is not restated or redefined here: it keeps the regression coverage it already
 * has (`launch-reports.test.ts` and `heartbeat.test.ts`), and this suite only observes
 * that a configured budget did not change how many events a session sends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { CONNECT_ARGO } from "../../extensions/connect-argo/definition";
import { readConfig } from "../../framework/core/config";
import { REPO_ROOT } from "../harness-dock/baseline";
import { type PiArgonautsPanel, publishedViews, startPiArgonauts } from "./support/pi-argonauts";
import { cleanupPanelTest, registered } from "./support/panel-protocol";
import { createRunRoot, type ProbeReport, type SentRequest, runProbe } from "./support/probe-run";

afterEach(cleanupPanelTest);

/** The request budget the repository's own `config.yaml` ships, as the framework's read of it reports it. */
const SHIPPED_BUDGET_MS = readConfig(path.join(REPO_ROOT, "extensions", "connect-argo", "config.yaml"), {
	fields: CONNECT_ARGO.config?.fields,
}).requestTimeoutMs as number;
/** A budget other than the shipped one: the cadence must not move when the file's value does. */
const LARGER_BUDGET_MS = 2000;
/**
 * A budget far shorter than the panel's fixed delay, so a request reliably runs out of it. The
 * contract explicitly allows a shorter budget to make the same delay fail sooner; what is under
 * test is the follow-up after the failure, never the number.
 */
const TIGHT_BUDGET_MS = 120;
/** The fixed response delay the failure scenarios' panel answers after, in milliseconds. */
const PANEL_DELAY_MS = 600;
/** Healthy setup uses the shipped budget; only the request under test is held beyond it. */
const HELD_RESPONSE_DELAY_MS = SHIPPED_BUDGET_MS + PANEL_DELAY_MS;
/**
 * The heartbeat period this suite advances controlled time by — the panel's own three-beat window
 * (30s) over three beats. Advancing exactly this must produce exactly one beat; the extension's
 * requested period is what that observable rests on, not a constant this suite asserts.
 */
const HEARTBEAT_PERIOD_MS = 10_000;
/** The one session-event route the protocol fixes, as the panel receives it. */
const EVENTS_PATH = "/api/sessions/events";
/** Arm success, verbatim, for one online session: what the panel's registered receipt produces. */
const CONNECTED = "已接入 Pi-Argonauts 面板（当前 1 个在线会话）";
/** Arm failure: the panel's answer never registered this session. */
const ARM_FAILED = `无法连接 Pi-Argonauts，未启用；登记请求超时（${TIGHT_BUDGET_MS}ms），请检查后端响应；远端登记结果未确认`;
/** The `off` that happened locally while the panel never answered its unregister. */
const PANEL_SILENT = "已在本地断开 Pi-Argonauts；远端注销未确认";
/** The `off` the panel answered. */
const DISCONNECTED = "已断开 Pi-Argonauts 面板";
/** The first failure of an outage, verbatim from the frozen baseline. */
const FIRST_FAILURE = "与 Pi-Argonauts 面板连接中断；若持续失败将自动断开";
/** The budget running out, verbatim from the frozen baseline. */
const AUTO_DISARM = "与 Pi-Argonauts 连接中断，已断开；重新执行 /connect-argo 可重连";

/** One request the local panel received: what it was and when it arrived. */
interface PanelRequest {
	readonly method: string;
	readonly path: string;
	readonly kind: string;
	readonly sessionId?: string | undefined;
	readonly agentId?: string | undefined;
	readonly body: string;
	readonly receivedAt: number;
}

/** The envelope fields this suite reads off one request body, narrowed before anything is read. */
interface WireEnvelope {
	readonly sessionId?: string | undefined;
	readonly agentId?: string | undefined;
	readonly kind: string;
}

/** Registration names the native session; subsequent events name the admitted Agent. */
function envelopeOf(body: string, previous?: string): WireEnvelope {
	const parsed: unknown = JSON.parse(body);
	if (parsed === null || typeof parsed !== "object") throw new Error("the body is not an envelope");
	if (!("kind" in parsed) || typeof parsed.kind !== "string") throw new Error("the envelope carries no kind");
	const sessionId = "sessionId" in parsed && typeof parsed.sessionId === "string" ? parsed.sessionId : undefined;
	const agentId = "agentId" in parsed && typeof parsed.agentId === "string" ? parsed.agentId : undefined;
	const kind = probeKind(parsed, previous);
	if (kind === "full" ? !sessionId || agentId !== undefined : !agentId || sessionId !== undefined) throw new Error("the envelope carries the wrong identity");
	return { ...(sessionId ? { sessionId } : {}), ...(agentId ? { agentId } : {}), kind };
}

/**
 * The local panel a controlled run talks to: a real HTTP service with scripted answers.
 *
 * A delay here is real wall-clock time on purpose: the request budget under test is realized by the
 * harness's own `AbortSignal` over a genuine socket in the probe's process, so a deterministic
 * clock in this suite could not produce the late answer the failure scenarios need. The delay is
 * short (below a couple of hundred milliseconds), the panel is local, and the client abandons the
 * request at its own budget without waiting for it — so the wall time a case costs is its budget,
 * not its delay.
 */
interface Panel {
	readonly endpoint: string;
	readonly requests: PanelRequest[];
	stop(): void;
}

/** What the local panel does with a request; `accepted` is an ordinary 2xx answer. */
interface PanelScript {
	/** A fixed delay before answering the named kind, in milliseconds. */
	readonly delayMs?: Partial<Record<"full" | "unregister" | "heartbeat", number>>;
	/** What each background push is answered with, in beat order; the last answer repeats. */
	readonly beatAnswers?: readonly ("accepted" | "rejected")[];
}

/**
 * Starts the panel one controlled run sends to: loopback, an ephemeral port, every request
 * recorded with its own body, and answers scripted per kind — a register that reports one online
 * session, an accepted answer for everything else, and for the beats exactly the sequence the case
 * under test names. A `rejected` beat simulates temporary service unavailability, not revocation
 * of the Agent's credentials, which would disconnect immediately.
 */
function startPanel(script: PanelScript = {}): Panel {
	const requests: PanelRequest[] = [];
	let answeredBeats = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = await request.text();
			const envelope = envelopeOf(body, requests[requests.length - 1]?.kind);
			requests.push({
				method: request.method,
				path: new URL(request.url).pathname,
				kind: envelope.kind,
				sessionId: envelope.sessionId,
				agentId: envelope.agentId,
				body,
				receivedAt: performance.now(),
			});
			const delayed =
				envelope.kind === "full" || envelope.kind === "unregister" || envelope.kind === "heartbeat"
					? script.delayMs?.[envelope.kind]
					: undefined;
			if (delayed !== undefined) await Bun.sleep(delayed);
			if (envelope.kind === "full") {
				return Response.json(registered(1, "budget-agent", "budget-test-token"));
			}
			if (envelope.kind === "heartbeat") {
				const scripted = script.beatAnswers ?? [];
				const answer = scripted[Math.min(answeredBeats, scripted.length - 1)] ?? "accepted";
				answeredBeats += 1;
				if (answer === "rejected") {
					return new Response(null, { status: 503 });
				}
			}
			return Response.json({ outcome: "accepted" });
		},
	});
	return {
		endpoint: `http://127.0.0.1:${server.port}`,
		requests,
		stop: () => void server.stop(true),
	};
}

/** The kinds of request one run made, in order. */
const kindsOf = (report: ProbeReport) => report.sent.map(request => request.kind);

/** The requests one run made of one kind, in the order it made them. */
const ofKind = (report: ProbeReport, kind: string) => report.sent.filter(request => request.kind === kind);

/** The envelope each request carried, parsed from the body the extension itself built. */
const envelopesOf = (report: ProbeReport) => report.sent.map(request => JSON.parse(request.requestBody) as unknown);

/** The panel's own record of one kind, in arrival order. */
const received = (panel: Panel, kind: string) => panel.requests.filter(request => request.kind === kind);

/** The panels and run directories of the case at hand, all disposed together. */
const running: Array<{ dispose(): void | Promise<void> }> = [];
function track<T extends { dispose(): void | Promise<void> }>(value: T): T {
	running.push(value);
	return value;
}

function panelFor(script?: PanelScript): Panel {
	const panel = startPanel(script);
	track({ dispose: () => panel.stop() });
	return panel;
}

async function panelAt(): Promise<PiArgonautsPanel> {
	const panel = await startPiArgonauts();
	running.push({ dispose: () => panel.stop() });
	return panel;
}

afterEach(async () => {
	for (const resource of running.splice(0)) await resource.dispose();
});

describe("the beat is the extension's own 10s cadence, whatever the request budget is (P21)", () => {
	test("three periods of controlled time produce exactly one beat each, and the stop cancels the beat", async () => {
		const panel = panelFor();
		const root = track(createRunRoot("cadence-shipped", panel.endpoint, SHIPPED_BUDGET_MS));

		const report = await runProbe(root.configFile, "cadence");

		// One beat per period and nothing else, at the virtual instant each period names: the beat is
		// produced by advancing exactly 10s, so a cadence that had been reinterpreted as a retry
		// period, or shifted by the request budget, could not land here.
		expect(kindsOf(report)).toEqual(["full", "compact", "heartbeat", "heartbeat", "heartbeat", "unregister"]);
		expect(ofKind(report, "heartbeat").map(beat => beat.virtualMs)).toEqual([
			HEARTBEAT_PERIOD_MS,
			2 * HEARTBEAT_PERIOD_MS,
			3 * HEARTBEAT_PERIOD_MS,
		]);

		// The stop cancelled the interval: two further periods after it produced nothing at all, so
		// the cancelled beat is not merely silent but gone.
		expect(report.sent).toHaveLength(6);
		expect(report.armed).toBe(false);
		expect(report.notifications).toEqual([CONNECTED, DISCONNECTED]);
		expect(report.notificationLevels).toEqual(["info", "info"]);

		// The panel's own receipts, read off the wire: the same one request per event, answered as
		// the protocol answers it, with each beat carrying the state the session holds.
		expect(panel.requests.map(request => request.kind)).toEqual(kindsOf(report));
		expect(envelopesOf(report).slice(1)).toEqual([
			{ agentId: "budget-agent", kind: "report", data: { ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "idle", roundSequence: 0 } },
			{ agentId: "budget-agent", kind: "report", data: { ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "idle", roundSequence: 0 } },
			{ agentId: "budget-agent", kind: "report", data: { ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "idle", roundSequence: 0 } },
			{ agentId: "budget-agent", kind: "report", data: { ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "idle", roundSequence: 0 } },
			{ agentId: "budget-agent", kind: "unregister" },
		]);
		expect(ofKind(report, "full")[0]?.answerBody).toEqual({ outcome: "registered", onlineCount: 1, agentId: "budget-agent", historySaved: true });
		expect(ofKind(report, "heartbeat").map(beat => beat.answerBody)).toEqual([
			{ outcome: "accepted" },
			{ outcome: "accepted" },
			{ outcome: "accepted" },
		]);
	});

	test("a changed request budget leaves the cadence exactly where it was", async () => {
		const panel = panelFor();
		const root = track(createRunRoot("cadence-larger", panel.endpoint, LARGER_BUDGET_MS));

		const report = await runProbe(root.configFile, "cadence");

		// The run really waited with the larger budget, and the beat's period did not move with it:
		// the request wait and the cadence are different facts about this extension.
		expect(report.configuration.requestTimeoutMs).toBe(LARGER_BUDGET_MS);
		expect(kindsOf(report)).toEqual(["full", "compact", "heartbeat", "heartbeat", "heartbeat", "unregister"]);
		expect(ofKind(report, "heartbeat").map(beat => beat.virtualMs)).toEqual([
			HEARTBEAT_PERIOD_MS,
			2 * HEARTBEAT_PERIOD_MS,
			3 * HEARTBEAT_PERIOD_MS,
		]);
		expect(report.sent).toHaveLength(6);
	});
});

describe("a failed or timed-out request is never retried, backed off or compensated (P20)", () => {
	test("a register the panel answers too late is attempted once, and nothing follows it", async () => {
		const panel = panelFor({ delayMs: { full: PANEL_DELAY_MS } });
		const root = track(createRunRoot("register-follow-up", panel.endpoint, TIGHT_BUDGET_MS));

		const report = await runProbe(root.configFile, "register-timeout-follow-up");

		// One attempt, abandoned at the configured budget; the panel did receive it and answered too
		// late — the run's own outcome and the panel's record are different facts, and both hold.
		expect(kindsOf(report)).toEqual(["full"]);
		expect(report.sent[0]?.outcome).toBe("timed-out");
		// Three further periods of controlled time produced nothing: no immediate retry, no backoff,
		// no compensating request, and no beat — a failed register never armed this session.
		expect(report.sent).toHaveLength(1);
		expect(report.armed).toBe(false);
		expect(report.notifications).toEqual([ARM_FAILED]);
		expect(received(panel, "full")).toHaveLength(1);
	});

	test("an unregister the panel answers too late is asked once, and nothing follows it", async () => {
		const panel = panelFor({ delayMs: { unregister: HELD_RESPONSE_DELAY_MS } });
		const root = track(createRunRoot("off-follow-up", panel.endpoint, SHIPPED_BUDGET_MS));

		const report = await runProbe(root.configFile, "off-timeout-follow-up");

		expect(kindsOf(report)).toEqual(["full", "compact", "unregister"]);
		const unregister = report.sent[2];
		expect(unregister?.outcome).toBe("timed-out");
		// The local half was already complete when the request left, and the three periods after it
		// produced nothing: the one unregister is not repeated and no compensation replaces it.
		expect(unregister?.stateWhenSent).toEqual({ armed: false, beatsRunning: 0 });
		expect(report.sent).toHaveLength(3);
		expect(report.notifications).toEqual([CONNECTED, PANEL_SILENT]);
		expect(received(panel, "unregister")).toHaveLength(1);
	});

	test("a transfer whose release timed out never retries or resumes the old heartbeat", async () => {
		const panel = panelFor({ delayMs: { unregister: HELD_RESPONSE_DELAY_MS } });
		const root = track(createRunRoot("switch-follow-up", panel.endpoint, SHIPPED_BUDGET_MS));
		const report = await runProbe(root.configFile, "switch-timeout-follow-up");
		expect(kindsOf(report)).toEqual(["full", "compact", "unregister"]);
		expect(report.sent[2]?.outcome).toBe("timed-out");
		expect(report.sent[2]?.stateWhenSent).toEqual({ armed: false, beatsRunning: 0 });
		expect(report.notifications).toEqual([CONNECTED, PANEL_SILENT]);
		expect(received(panel, "unregister").map(event => event.agentId)).toEqual(["budget-agent"]);
	});

	test("a beat the panel answers too late is dropped, and the next beat is a new event one period later", async () => {
		const panel = panelFor({ delayMs: { heartbeat: HELD_RESPONSE_DELAY_MS } });
		const root = track(createRunRoot("beat-follow-up", panel.endpoint, SHIPPED_BUDGET_MS));

		const report = await runProbe(root.configFile, "beat-timeout-follow-up");

		// Two beats, one period apart, each its own request: the beat that ran out of budget was not
		// retried between the periods, and the following beat is a new event of the same protocol
		// kind, not the same event sent again.
		expect(kindsOf(report)).toEqual(["full", "compact", "heartbeat", "heartbeat"]);
		const beats = ofKind(report, "heartbeat");
		expect(beats.map(beat => beat.virtualMs)).toEqual([HEARTBEAT_PERIOD_MS, 2 * HEARTBEAT_PERIOD_MS]);
		expect(beats.map(beat => beat.outcome)).toEqual(["timed-out", "timed-out"]);
		expect(beats.map(beat => beat.answerBody)).toEqual([undefined, undefined]);
		// Two failures are short of the budget: the connection is still up, with one notice for the
		// outage — and no compensating unregister for the pushes that could not be delivered.
		expect(report.notifications).toEqual([CONNECTED, FIRST_FAILURE]);
		expect(report.armed).toBe(true);
		expect(kindsOf(report)).not.toContain("unregister");
		expect(panel.requests.map(request => request.kind)).toEqual(["full", "compact", "heartbeat", "heartbeat"]);
	});
});

describe("the background push still ends the connection on the third consecutive failure (P22)", () => {
	test("two failures do not exhaust the budget, a success resets it, and the third consecutive failure ends the connection", async () => {
		// The sequence is specified here and nowhere derived: two failures, a push the panel takes,
		// then three more failures — so the segment that ends the connection is the second one.
		const panel = panelFor({ beatAnswers: ["rejected", "rejected", "accepted", "rejected", "rejected", "rejected"] });
		const root = track(createRunRoot("beat-sequence", panel.endpoint, SHIPPED_BUDGET_MS));

		const report = await runProbe(root.configFile, "beat-failure-sequence");

		// One beat per period, each a real request answered by the panel's own script.
		expect(kindsOf(report)).toEqual(["full", "compact", "heartbeat", "heartbeat", "heartbeat", "heartbeat", "heartbeat", "heartbeat"]);
		expect(ofKind(report, "heartbeat").map(beat => beat.virtualMs)).toEqual([
			HEARTBEAT_PERIOD_MS,
			2 * HEARTBEAT_PERIOD_MS,
			3 * HEARTBEAT_PERIOD_MS,
			4 * HEARTBEAT_PERIOD_MS,
			5 * HEARTBEAT_PERIOD_MS,
			6 * HEARTBEAT_PERIOD_MS,
		]);
		expect(ofKind(report, "heartbeat").map(beat => beat.status)).toEqual([503, 503, 200, 503, 503, 503]);

		// The sequence of notices is the whole rule: the first failure of each outage is announced,
		// the failure between them is counted silently, the accepted push is what closes the first
		// outage — and the third consecutive failure of the second one announces the end. An
		// implementation that ended the connection on the second failure, or that failed to reset the
		// count on the accepted push, could not produce this list.
		expect(report.notifications).toEqual([CONNECTED, FIRST_FAILURE, FIRST_FAILURE, AUTO_DISARM]);
		expect(report.notificationLevels).toEqual(["info", "error", "error", "error"]);

		// The connection ended locally: the record is gone, the marker left the area, and the two
		// periods that followed the third failure produced no request and no word at all — no beat,
		// no reconnect and no unregister asked of the panel.
		expect(report.armed).toBe(false);
		expect(report.markerShown).toBe(false);
		expect(report.sent).toHaveLength(8);
		expect(kindsOf(report)).not.toContain("unregister");
		expect(panel.requests.map(request => request.kind)).toEqual(kindsOf(report));
	});
});

describe("the protocol the actual pi-argonauts panel receives is the frozen one (P23)", () => {
	test(
		"a whole session — register, beats, state moves, unregister — is what the real panel records and answers",
		async () => {
			const panel = await panelAt();
			const root = track(createRunRoot("interop", panel.endpoint, SHIPPED_BUDGET_MS));

			const report = await runProbe(root.configFile, "interop");

			// The operator's words are the panel's own answers: the registered receipt carried the real
			// online count, the two real beats were each accepted, and the unregister was answered —
			// none of which a stand-in panel could stand in for.
			expect(report.notifications).toEqual([CONNECTED, DISCONNECTED]);
			expect(report.notificationLevels).toEqual(["info", "info"]);

			// The one route, the one method and the one request shape, on every request this session
			// sent — the panel's protocol, as the extension built it.
			expect(report.sent.map(request => request.url)).toEqual(report.sent.map(() => `${panel.endpoint}${EVENTS_PATH}`));
			expect(report.sent.map(request => request.method)).toEqual(report.sent.map(() => "POST"));
			const receipt = report.sent[0]?.answerBody;
			if (!receipt || typeof receipt !== "object" || !("agentId" in receipt) || typeof receipt.agentId !== "string") throw new Error("panel omitted Agent identity in register receipt");
			const { agentId } = receipt;
			expect(report.sent[0]?.headers).toEqual({ "content-type": "application/json" });
			expect(report.sent.slice(1).map(request => request.headers)).toEqual(report.sent.slice(1).map(() => ({ "content-type": "application/json", "x-argo-agent-id": agentId, authorization: "Bearer [redacted]" })));
			expect(report.sent.map(request => request.proxy)).toEqual(report.sent.map(() => false));

			// The envelopes: the register carrying the session facts the harness read, the arm's own
			// state report, two beats carrying the state in force, the two round edges' reports and the
			// unregister that names the row.
			expect(envelopesOf(report)).toEqual([
				{
					sessionId: "budget-interop",
					kind: "report",
					data: {
						ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "idle", roundSequence: 0,
						cwd: "E:/work/interop", harness: "omp", sessionName: "interop", model: "interop-model", pid: report.pid, business: false, inputPort: expect.any(Number), compactModes: [],
						forkSources: [{ kind: "root", sessionId: "budget-interop" }],
					},
				},
				{ agentId, kind: "report", data: { ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "idle", roundSequence: 0 } },
				{ agentId, kind: "report", data: { ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "idle", roundSequence: 0 } },
				{ agentId, kind: "report", data: { ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "idle", roundSequence: 0 } },
				{ agentId, kind: "report", data: { ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "working", roundSequence: 1 } },
				{ agentId, kind: "report", data: { ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "awaiting-input", roundSequence: 1 } },
				{ agentId, kind: "unregister" },
			]);

			// The panel's receipts, as the real server wrote them.
			expect(report.sent[0]?.status).toBe(200);
			expect(report.sent[0]?.answerBody).toEqual({ outcome: "registered", onlineCount: 1, agentId, historySaved: true });
			expect(report.sent.slice(1).map(request => request.answerBody)).toEqual(
				report.sent.slice(1).map(() => ({ outcome: "accepted" })),
			);

			// The panel's own record of that session: the row the register built with the facts it was
			// given, the state each report moved it to, and the removal the unregister performed. The
			// beat-driven frames are absent because a beat that changes nothing publishes nothing — the
			// panel is the one judging what is visible, exactly as the protocol says. The removal is
			// awaited first, because the panel's frames are published asynchronously and this connection
			// reads them from the live stream.
			await panel.waitFor(frame => frame.event === "remove", "the removal the unregister performed");
			expect(panel.frames.map(frame => frame.event)).toEqual(["snapshot", "upsert", "upsert", "upsert", "remove"]);
			const views = publishedViews(panel);
			expect(views[0]).toMatchObject({
				agentId,
				sessionId: "budget-interop",
				sessionName: "interop",
				harness: "omp",
				cwd: "E:/work/interop",
				model: "interop-model",
				online: true,
			});
			expect(views.map(view => view.state)).toEqual(["idle", "working", "awaiting-input"]);
			const frames = panel.frames;
			expect(frames[frames.length - 1]?.data).toEqual({ agentId, harness: "omp", sessionId: "budget-interop" });
			expect(await panel.snapshot()).toEqual([]);

			// The cadence in wall-clock time, from the harness's own interval: the two beats the real
			// panel received are one period apart. This is the record the controlled runs' virtual
			// clock is mapped against — the same period, timed by the wall clock instead.
			const beats = ofKind(report, "heartbeat");
			expect(beats).toHaveLength(2);
			expect((beats[1]?.atMs ?? 0) - (beats[0]?.atMs ?? 0)).toBeGreaterThanOrEqual(HEARTBEAT_PERIOD_MS - 1_000);
			expect((beats[1]?.atMs ?? 0) - (beats[0]?.atMs ?? 0)).toBeLessThan(HEARTBEAT_PERIOD_MS + 2_000);

			// And the session was one request per event, in the order the protocol fixes: seven events,
			// no retry, no compensation, and the panel answered every one of them.
			expect(report.sent).toHaveLength(7);
			expect(report.sent.map(request => request.status)).toEqual(report.sent.map(() => 200));
		},
		120_000,
	);
});
