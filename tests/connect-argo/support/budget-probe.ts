import { probeKind } from "./report";
/**
 * The isolated process one request-budget run happens in (P13, P15–P21).
 *
 * A validated configuration is recorded once per extension per process, so a budget other than
 * the one the repository ships can only be observed in a process of its own: this program is that
 * process. It is started by `tests/connect-argo/request-timeout.test.ts` for the budget scenarios
 * and by `tests/connect-argo/budget-regression.test.ts` for the cadence, follow-up and interop
 * ones — once per scenario — and it drives the extension exactly as the loader does: the
 * extension's own OMP assembly binds the definition, the command the framework registered runs,
 * the native session events the harness delivers are handed to that binding, and the outbound
 * dependency is the framework's own request, made to the real panel the run was given.
 *
 * Nothing here reaches inside the extension: the budget under test is the one the configuration
 * file this run names carries, the waits it produces are read off the wire (each request's own
 * send and settle times), and the outcome is the operator's notice and the extension's own record
 * for the session. The process prints one JSON report line and exits; the suite asserts on it.
 *
 * A scenario that needs controlled time (`cadence`, the `*-follow-up` ones, `beat-*`) has the
 * double schedule the extension's interval on a {@link ControlledClock} this run advances by exact
 * virtual milliseconds, and reports each request's virtual send time beside its real one. The
 * `interop` scenario is the one run that uses the harness's own interval: it arms against the
 * actual pi-argonauts panel the suite started and lets two real beats go, so the period this extension
 * asks the harness for is recorded in wall-clock time as well.
 *
 * Usage: `bun budget-probe.ts <configFile> <scenario> [rewrite-to-ms]`
 *   scenarios: `register`, `register-after-rewrite`, `register-timeout-follow-up`, `off`,
 *              `off-timeout-follow-up`, `session-end-transferred`, `session-end-disposed`,
 *              `switch-timeout-follow-up`, `heartbeat`, `cadence`, `beat-failure-sequence`,
 *              `beat-timeout-follow-up`, `interop`
 */
import { writeFileSync } from "node:fs";
import { ompAdapter } from "../../../adapters/omp";
import type { ExtensionDefinition } from "../../../framework/interface/details/definition";
import { CONNECT_ARGO } from "../../../extensions/connect-argo/definition";
import { connectArgoConfig } from "../../../extensions/connect-argo/shared-logic/panel/config";
import { setPanelRequestForTest } from "../../../extensions/connect-argo/shared-logic/panel/client";
import { type HttpRequestOptions, type HttpRequestResult, request } from "../../../framework/interface/general/http";
import connectArgo from "../../../extensions/connect-argo/harnesses/omp";
import { argoSessions } from "../../../extensions/connect-argo/shared-logic/session/session";
import type { OmpCommandContext } from "../../../adapters/omp";
import { ControlledClock } from "./controlled-clock";
import { ompDouble, type ContextOptions, type TimerMode } from "./omp-double";

/** One outbound request this run made, as the framework's own call saw it. */
interface SentRequest {
	kind: string;
	url: string;
	/** Milliseconds from this process starting the request to the request settling. */
	elapsedMs: number;
	/**
	 * Milliseconds from this run's own start to the moment this request went out: the wall-clock
	 * record a real-timer run reads its cadence from (the `interop` scenario's two beats).
	 */
	readonly atMs: number;
	/**
	 * This request's virtual send time, in the controlled-clock scenarios: the instant the
	 * extension's own timer produced it, so a period that changed with the request budget would
	 * move this number and a cancelled timer would produce no entry at all.
	 */
	readonly virtualMs?: number;
	/** `timed-out` when the request's own budget ran out, `failed` on any other rejection. */
	outcome: "answered" | "timed-out" | "failed";
	status?: number;
	/** The request's own shape, as the extension built it: the protocol's method, headers and proxy policy. */
	readonly method: string;
	readonly headers: Readonly<Record<string, string>>;
	/** The selection the request declared: `false` for the direct connection, else the entry's name. */
	readonly proxy: false | string;
	/** The exact request body the extension sent, for the wire-shape comparisons. */
	readonly requestBody: string;
	/** The panel's own answer body, parsed; `undefined` when the request never settled or answered JSON of no shape. */
	answerBody?: unknown;
	/**
	 * What the extension's own local state was when this request went out: whether a record was
	 * still held for the session (the connection this extension claims) and how many of its
	 * heartbeat timers were still running. A path that promises to disconnect locally first must
	 * show both at their stopped values here, while the request is on the wire.
	 */
	readonly stateWhenSent: { readonly armed: boolean; readonly beatsRunning: number };
}

/** The facts one run reports; the suite reads them (never a path or a value re-derived here). */
interface ProbeReport {
	readonly pid: number;
	readonly scenario: string;
	readonly configuration: { readonly endpoint: string; readonly requestTimeoutMs: number };
	readonly notifications: readonly string[];
	readonly notificationLevels: readonly string[];
	readonly markerShown: boolean;
	readonly armed: boolean;
	readonly sent: readonly SentRequest[];
}

const [configFile, scenario, rewriteTo] = process.argv.slice(2);
if (configFile === undefined || scenario === undefined) {
	throw new Error("budget-probe: <configFile> <scenario> [rewrite-to-ms] are required");
}

/**
 * Records this process's one configuration read for connect-argo as the file this run names.
 *
 * The framework validates an extension's configuration at its first binding in a process and
 * hands every later binding those same values; that is what makes a changed file take effect with
 * the next process rather than in this one. An absolute declaration path is used as declared, so
 * a definition carrying nothing but the file this run was given records exactly those values under
 * the extension's own id — and the assembly below then reads them, as a deployment that ships a
 * different file would.
 */
function recordConfigurationFrom(path: string): void {
	const declaration: ExtensionDefinition = {
		id: CONNECT_ARGO.id,
		displayName: `${CONNECT_ARGO.id} configuration`,
		config: { path, fields: CONNECT_ARGO.config?.fields },
	} as unknown as ExtensionDefinition;
	ompAdapter(declaration)(ompDouble().api);
}

function eventKind(body: string): string {
	const parsed: unknown = JSON.parse(body);
	if (parsed === null || typeof parsed !== "object" || !("kind" in parsed) || typeof parsed.kind !== "string") {
		throw new Error("budget-probe: the envelope carries no event kind");
	}
	return probeKind(parsed, sent[sent.length - 1]?.kind);
}

/** Whether one call's failure was the wait it declared running out rather than a transport failure. */
function ranOutOfBudget(error: unknown): boolean {
	// The framework's module rejects a budget that ran out with the wait's own reason, whose name is
	// the platform's `TimeoutError`; a refused connection or an unreadable body is neither.
	return error instanceof Error && error.name === "TimeoutError";
}

/** Lets every pending microtask of an effect run to its end. */
async function settleAll(): Promise<void> {
	for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
}

/** Waits real time, for the one effect nothing awaits (a boundary's best-effort unregister). */
async function wait(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

recordConfigurationFrom(configFile);

/** The heartbeat period this run advances controlled time by: the panel's own 30s window over three beats. */
const HEARTBEAT_PERIOD_MS = 10_000;

/** The scenarios whose whole observation is a cadence or a follow-up window, so time is theirs to advance. */
const CONTROLLED_SCENARIOS = new Set([
	"cadence",
	"register-timeout-follow-up",
	"off-timeout-follow-up",
	"switch-timeout-follow-up",
	"beat-failure-sequence",
	"beat-timeout-follow-up",
]);

const clock = new ControlledClock();

/** The timer mode this scenario drives the extension's interval with. */
function timerModeFor(scenarioName: string): TimerMode {
	// The one scenario that must record a cadence in wall-clock time runs on the harness's own
	// interval; every other scenario keeps the double's own pacing, or advances a virtual clock.
	if (scenarioName === "interop") return { kind: "real" };
	return CONTROLLED_SCENARIOS.has(scenarioName) ? { kind: "controlled", clock } : { kind: "manual" };
}

/** Milliseconds since this run began driving the extension; every request's own report time. */
const runStartedAt = performance.now();
const timerMode = timerModeFor(scenario);
const double = ompDouble({ timers: timerMode });
const virtualClock = timerMode.kind === "controlled" ? timerMode.clock : undefined;
const sent: SentRequest[] = [];
/** Every request this run has started and that has not settled yet. */
const inFlight = new Set<Promise<void>>();

connectArgo(double.api);
// The extension's one outbound call is the framework's own general HTTP request; this run stands a
// recording wrapper in its place, so every request below is a real HTTPS/HTTP request to the panel
// this run was given, made by the framework's own client under the extension's own configured
// budget, with its body and answer recorded beside the times it took.
setPanelRequestForTest(async (url: string, options: HttpRequestOptions = {}): Promise<HttpRequestResult> => {
	const kind = eventKind(options.body ?? "");
	const entry: SentRequest = {
		kind,
		url,
		elapsedMs: 0,
		atMs: performance.now() - runStartedAt,
		...(virtualClock === undefined ? {} : { virtualMs: virtualClock.now() }),
		outcome: "failed",
		method: options.method ?? "GET",
		headers: options.headers?.authorization ? { ...options.headers, authorization: "Bearer [redacted]" } : options.headers ?? {},
		// The extension states the direct connection it means; the selection is recorded as declared,
		// so a regression that stopped naming one — or named a proxy — is visible here.
		proxy: options.proxy ?? false,
		requestBody: options.body ?? "",
		stateWhenSent: {
			armed: argoSessions.size !== 0,
			beatsRunning: double.timers.filter(timer => !timer.cancelled).length,
		},
	};
	sent.push(entry);
	const settling = Promise.withResolvers<void>();
	inFlight.add(settling.promise);
	const startedAt = performance.now();
	try {
		const result = await request(url, options);
		if (!result.ok) {
			entry.elapsedMs = performance.now() - startedAt;
			entry.outcome = result.failure.kind === "timeout" ? "timed-out" : "failed";
			return result;
		}
		const response = result.response;
		entry.elapsedMs = performance.now() - startedAt;
		entry.outcome = "answered";
		entry.status = response.status;
		// Read a copy for the report so the extension consumes the unmodified panel receipt.
		try {
			const answer = await response.clone().json();
			if (kind === "full" && answer && typeof answer === "object") delete answer.token;
			entry.answerBody = answer;
		} catch {
			entry.answerBody = undefined;
		}
		return result;
	} catch (error) {
		entry.elapsedMs = performance.now() - startedAt;
		entry.outcome = ranOutOfBudget(error) ? "timed-out" : "failed";
		return { ok: false, failure: { kind: "transport", error: error instanceof Error ? error : new Error(String(error)) } };
	} finally {
		inFlight.delete(settling.promise);
		settling.resolve();
	}
});

/**
 * Waits until this run's effects have finished sending.
 *
 * A queued push is dispatched asynchronously and a request settles on the network's own time, so
 * a scenario that has observed its operator notice still has a request in flight: reporting before
 * it settles would describe it as a failure that never happened. Nothing here reaches into the
 * extension — this waits on the requests the recording call itself performed.
 */
async function settleRequests(): Promise<void> {
	// A queued push may not be on the wire yet, so "nothing is in flight" is only conclusive once
	// it has held for a stretch of real time: three quiet turns in a row.
	for (let quiet = 0, turn = 0; turn < 200 && quiet < 3; turn += 1) {
		await wait(10);
		quiet = inFlight.size === 0 ? quiet + 1 : 0;
	}
}

/**
 * Advances this run's controlled clock one heartbeat period and lets everything the beat it
 * produced went through settle, so the next period starts from a quiet run: the request is on the
 * wire (and recorded at its own virtual instant) before the clock moves again.
 */
async function advancePeriod(): Promise<void> {
	await clock.advanceBy(HEARTBEAT_PERIOD_MS);
	await settleAll();
	await settleRequests();
}

/** Waits until `count` beats have gone, so a real-timer run can read their wall-clock cadence. */
async function waitForBeats(count: number, timeoutMs: number): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline && sent.filter(request => request.kind === "heartbeat").length < count) {
		await wait(25);
	}
}

/**
 * Arms one session the way a run reaches an armed session: the native load, then the command. The
 * context is returned because a scenario that then acts on the session — a round edge, an `off` —
 * acts in the same session it armed.
 */
async function arm(
	sessionId: string,
	facts: Partial<ContextOptions> = {},
): Promise<OmpCommandContext> {
	const ctx = double.context({ ...facts, sessionId, cwd: facts.cwd ?? "E:/work/budget" });
	Object.assign(ctx.sessionManager, { getHeader: () => ({ type: "session", id: sessionId }) });
	double.startSession(ctx);
	const announced = double.nextNotification();
	double.run("connect-argo", "", ctx);
	await announced;
	await settleAll();
	if (argoSessions.get(`main:${sessionId}`) === undefined) {
		throw new Error(`budget-probe: scenario requires successful registration: ${JSON.stringify({ notifications: double.notifications, sent })}`);
	}
	return ctx;
}

async function runScenario(): Promise<void> {
	const sessionId = `budget-${scenario}`;
	switch (scenario) {
		case "register":
		case "register-after-rewrite": {
			const ctx = double.context({ sessionId, cwd: "E:/work/budget" });
			double.startSession(ctx);
			// The rewrite happens with this process already holding the values it read: a budget
			// this run keeps. The write is not a restart, and nothing here discards process state.
			if (rewriteTo !== undefined) writeFileSync(configFile!, `endpoint: ${connectArgoConfig().endpoint}\nrequestTimeoutMs: ${rewriteTo}\n`);
			const announced = double.nextNotification();
			double.run("connect-argo", "", ctx);
			await announced;
			await settleAll();
			return;
		}
		case "off": {
			await arm(sessionId);
			const announced = double.nextNotification();
			double.run("connect-argo", "off", double.context({ sessionId, cwd: "E:/work/budget" }));
			await announced;
			await settleAll();
			return;
		}
		case "session-end-transferred": {
			await arm(sessionId);
			await settleRequests();
			double.switchSession(double.context({ sessionId: `${sessionId}-next`, cwd: "E:/work/budget" }), "new");
			await settleRequests();
			await settleAll();
			return;
		}
		case "heartbeat": {
			await arm(sessionId);
			// The loaded extension's own periodic effect, fired as the harness fires it: the managed
			// interval the arm path asked the harness for, one period in. The beat then leaves through
			// the ordinary background path — no internal client is called here, and how long it waits
			// is decided by the budget this run's configuration carries.
			const beat = double.timers.find(timer => !timer.cancelled);
			if (beat === undefined) throw new Error("budget-probe: the armed session scheduled no heartbeat");
			beat.callback();
			await settleAll();
			return;
		}
		case "session-end-disposed": {
			await arm(sessionId);
			double.shutdown(double.context({ sessionId, cwd: "E:/work/budget" }));
			await wait(1600);
			await settleAll();
			return;
		}
		case "cadence": {
			await arm(sessionId);
			// Three full periods of controlled time after the arm: one beat at each virtual instant
			// its period says, and nothing at all in between.
			for (let period = 0; period < 3; period += 1) await advancePeriod();
			const announced = double.nextNotification();
			double.run("connect-argo", "off", double.context({ sessionId, cwd: "E:/work/budget" }));
			await announced;
			await settleAll();
			await settleRequests();
			// Two further periods after the stop: the interval the stop cancelled fires nothing, so a
			// cancelled beat would show up here as a request that should not exist.
			await advancePeriod();
			await advancePeriod();
			return;
		}
		case "register-timeout-follow-up": {
			const ctx = double.context({ sessionId, cwd: "E:/work/budget" });
			double.startSession(ctx);
			const announced = double.nextNotification();
			double.run("connect-argo", "", ctx);
			await announced;
			await settleAll();
			await settleRequests();
			// The attempt did not arm this session, and three periods of controlled time follow it: a
			// retry, a backoff or any compensation would appear as a request inside this window, and
			// nothing but the one attempt is scheduled in the first place.
			for (let period = 0; period < 3; period += 1) await advancePeriod();
			return;
		}
		case "off-timeout-follow-up": {
			await arm(sessionId);
			const announced = double.nextNotification();
			double.run("connect-argo", "off", double.context({ sessionId, cwd: "E:/work/budget" }));
			await announced;
			await settleAll();
			await settleRequests();
			for (let period = 0; period < 3; period += 1) await advancePeriod();
			return;
		}
		case "switch-timeout-follow-up": {
			await arm(sessionId);
			await settleRequests();
			// Advance later heartbeat windows after release times out; no old beat or retry is allowed.
			double.switchSession(double.context({ sessionId: `${sessionId}-next`, cwd: "E:/work/budget" }), "new");
			await settleAll();
			await settleRequests();
			for (let period = 0; period < 3; period += 1) await advancePeriod();
			return;
		}
		case "beat-failure-sequence": {
			await arm(sessionId);
			// Six periods against whatever sequence the panel answers background pushes with, then two
			// more after it: whichever beat the failure budget ends the connection on, nothing — not
			// another beat, not an unregister — follows it.
			for (let period = 0; period < 6; period += 1) await advancePeriod();
			await advancePeriod();
			await advancePeriod();
			return;
		}
		case "beat-timeout-follow-up": {
			await arm(sessionId);
			// The panel answers every background push after this run's budget has run out, so each beat
			// fails as a request that never completed; two periods show one beat each and nothing else,
			// which is what tells a dropped push apart from a retried one — and leave the count short of
			// the failure budget, so what ends a connection is not this scenario's subject.
			for (let period = 0; period < 2; period += 1) await advancePeriod();
			return;
		}
		case "interop": {
			const ctx = await arm(sessionId, { cwd: "E:/work/interop", model: "interop-model", sessionName: "interop" });
			// The actual pi-argonauts panel the suite started, reached through the framework's own request:
			// two real beats from the harness's own interval, then one round edge pair, then the
			// disconnect the panel answers. Nothing awaits the disconnect's own notice — a session that
			// was never armed publishes none, and this report has to describe whatever really happened
			// rather than wait for a word that may never come.
			await waitForBeats(2, 25_000);
			await settleAll();
			await settleRequests();
			double.startRun(ctx);
			await double.settleRun(ctx);
			await settleAll();
			await settleRequests();
			double.run("connect-argo", "off", ctx);
			await settleAll();
			await settleRequests();
			return;
		}
		default:
			throw new Error(`budget-probe: unknown scenario "${scenario}"`);
	}
}

await runScenario();
// Nothing is reported until every request this run started has settled: an effect's own notice
// resolves before its queued push has been answered, and a report that described such a request
// as it stood mid-flight would read as a failure the panel never gave.
await settleRequests();

const report: ProbeReport = {
	pid: process.pid,
	scenario,
	configuration: connectArgoConfig(),
	notifications: [...double.notifications],
	notificationLevels: [...double.notificationLevels],
	markerShown: double.widgets[double.widgets.length - 1]?.lines !== undefined,
	armed: argoSessions.size !== 0,
	sent,
};
process.stdout.write(`${JSON.stringify(report)}\n`, () => process.exit(0));
