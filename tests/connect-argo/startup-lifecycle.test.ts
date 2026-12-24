/**
 * connect-argo's startup attempt against the owner's own life, at the OMP assembly seam (S1; P20,
 * P21, P25, P27, P7 of the extension-startup-modes contract).
 *
 * The extension is driven exactly as the loader drives it: its real automatic or manual entrypoint
 * binds the shared definition against the OMP double, native session events are delivered the way
 * the host delivers them, and a directed command runs with a doubled session context. The panel is
 * the fake HTTP call at the extension's own client seam, so an attempt can be held on the wire and
 * then interrupted by the operator or by the owner's boundary — no uncontrolled network timing is
 * part of any observation.
 *
 * The race is the subject here, and the expectation is stated as an event order: an invalidated
 * attempt produces no declared value, no state report, no heartbeat and no timer, whatever the
 * panel answers afterwards. The cadence is driven on a controlled clock, so "no later beat" is an
 * exact virtual instant rather than a wait.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import connectArgoAuto from "../../entrypoints/omp-auto/connect-argo";
import {
	type PanelRequest,
	setPanelRequestForTest,
	envelopeOf,
	registered,
	cleanupPanelTest,
} from "./support/panel-protocol";
import { argoSessions } from "../../extensions/connect-argo/shared-logic/session/session";
import { connectArgoOmp } from "../../extensions/connect-argo/harnesses/omp-assembly";
import type { OmpCommandContext } from "../../adapters/omp";
import type { HttpRequestOptions, HttpRequestResult } from "../../framework/interface/general/http";
import { ControlledClock } from "./support/controlled-clock";
import { type OmpDouble, ompDouble } from "./support/omp-double";

/** The connect-argo marker line, as its definition declares it. */
const CONNECT_ARGO_MARKER = "⚓ connectArgo";
/** Arm success, verbatim, for one online session. */
const CONNECTED = "已接入 Pi-Argonauts 面板（当前 1 个在线会话）";
/** The heartbeat period the extension schedules. */
const HEARTBEAT_INTERVAL_MS = 10_000;

/** The owner key the framework resolves for one main session. */
const ownerKey = (sessionId: string) => `main:${sessionId}`;

/** One outbound request the extension made, as the framework's call received it. */
interface Request {
	readonly url: string;
	readonly init: HttpRequestOptions;
}



/** The registered receipt a reachable panel answers a `register` with. */
function registeredHttpRequestResult(onlineCount = 1): HttpRequestResult {
	return ({ ok: true as const, response: new Response(JSON.stringify(registered(onlineCount)), { status: 200 }) });
}

/** A request the test holds on the wire and releases on its own terms. */
function heldRequest(): { readonly promise: Promise<HttpRequestResult>; readonly release: (response: HttpRequestResult) => void } {
	const { promise, resolve } = Promise.withResolvers<HttpRequestResult>();
	return { promise, release: resolve };
}

/**
 * A scripted panel: every request is recorded, and each `register` is answered by the script.
 *
 * A scripted answer may be a promise, so a test can hold the attempt while it interrupts it; the
 * state report and every heartbeat are ordinary accepted pushes.
 */
function panel(
	register: (attempt: number) => HttpRequestResult | Promise<HttpRequestResult>,
): { readonly requests: Request[]; readonly request: PanelRequest } {
	const requests: Request[] = [];
	let registers = 0;
	return {
		requests,
		request: async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			const envelope = envelopeOf(request);
			if (envelope.kind === "register") {
				registers += 1;
				return register(registers);
			}
			return ({ ok: true as const, response: new Response(JSON.stringify({ outcome: "accepted" }), { status: 200 }) });
		},
	};
}

/** Binds one assembly against a fresh double and installs the panel above. */
function bound(
	assembly: (pi: OmpDouble["api"]) => void,
	request: PanelRequest,
	options: { readonly clock?: ControlledClock } = {},
): OmpDouble {
	const double = ompDouble(options.clock === undefined ? {} : { timers: { kind: "controlled", clock: options.clock } });
	assembly(double.api);
	setPanelRequestForTest(request);
	return double;
}

/** One main session's native context, with the facts the panel protocol reads. */
function contextOf(double: OmpDouble, sessionId: string, cwd = "E:/work/lifecycle"): OmpCommandContext {
	return double.context({ sessionId, cwd, model: "deepseek", sessionName: sessionId });
}

/** Yields until a condition holds, then reports whether it did within the deadline. */
async function waitFor(condition: () => boolean, timeoutMs = 30_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (condition()) return true;
		if (Date.now() >= deadline) return false;
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** Lets the promise chains an attempt, a disarm and a flusher started run to their end. */
async function settleAll(): Promise<void> {
	for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
}

/** The lines the marker area rendered last, or `undefined` when it cleared the widget. */
function lastAreaLines(double: OmpDouble): readonly string[] | undefined {
	const write = double.widgets[double.widgets.length - 1];
	return write === undefined ? undefined : write.lines;
}

/** The kinds of the requests sent so far, in order. */
function requestKinds(requests: readonly Request[]): string[] {
	return requests.map(request => envelopeOf(request).kind);
}

/** The policy documents this suite wrote, removed after each case. */
const policyDirectories: string[] = [];

/** One startup policy document for connect-argo, in a directory of its own. */
function policyOf(choice: boolean): string {
	const directory = mkdtempSync(path.join(tmpdir(), "connect-argo-lifecycle-"));
	policyDirectories.push(directory);
	const file = path.join(directory, "policy.yaml");
	writeFileSync(file, `connect-argo:\n  enabled: ${String(choice)}\n`);
	return file;
}

afterEach(cleanupPanelTest);
afterEach(() => {
	for (const directory of policyDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("an off invalidates the startup attempt still on the wire (P20)", () => {
	test("a later valid receipt writes no value, reports no state, schedules no timer and leaves no beat", async () => {
		const held = heldRequest();
		const { requests, request } = panel(attempt => (attempt === 1 ? held.promise : registeredHttpRequestResult()));
		const clock = new ControlledClock();
		const double = bound(connectArgoAuto, request, { clock });
		const ctx = contextOf(double, "startup-off-pending");

		double.startSession(ctx);
		expect(await waitFor(() => requests.length === 1)).toBe(true);
		expect(requestKinds(requests)).toEqual(["register"]);

		// Off retires the attempt now; only a later, acknowledged cleanup can confirm release.
		double.run("connect-argo", "off", ctx);
		held.release(registeredHttpRequestResult());
		await settleAll();
		await clock.advanceBy(HEARTBEAT_INTERVAL_MS * 6);

		// The late receipt authorizes cleanup only. It never arms local effects.
		expect(requestKinds(requests)).toEqual(["register", "unregister"]);
		expect(argoSessions.get(ownerKey("startup-off-pending"))).toBeUndefined();
		expect(double.timers).toEqual([]);
		expect(lastAreaLines(double)).toBeUndefined();
		expect(double.notifications).toEqual(["已断开 Pi-Argonauts 面板"]);

		// The same binding's command is still the way to connect: invalidation is not a disable.
		const announced = double.nextNotification();
		double.run("connect-argo", "", ctx);
		await announced;
		expect(requestKinds(requests)).toEqual(["register", "unregister", "register", "state"]);
		expect(lastAreaLines(double)).toEqual([CONNECT_ARGO_MARKER]);
		expect(double.timers).toHaveLength(1);
	});
});

describe("native owner transfer retires pending Agent admission", () => {
	test("a late registration receipt can only be used for release before the new admission", async () => {
		const held = heldRequest();
		const { requests, request } = panel(attempt => (attempt === 1 ? held.promise : registeredHttpRequestResult()));
		const clock = new ControlledClock();
		const double = bound(connectArgoAuto, request, { clock });
		const oldOwner = contextOf(double, "startup-transfer-old");
		const nextOwner = contextOf(double, "startup-transfer-next");

		double.startSession(oldOwner);
		expect(await waitFor(() => requests.length === 1)).toBe(true);

		double.switchSession(nextOwner, "new");
		held.release(registeredHttpRequestResult());
		await settleAll();
		await clock.advanceBy(HEARTBEAT_INTERVAL_MS);

		expect(requestKinds(requests)).toEqual(["register", "unregister", "register", "state", "heartbeat"]);
		expect(argoSessions.get(ownerKey("startup-transfer-old"))).toBeUndefined();
		expect(argoSessions.get(ownerKey("startup-transfer-next"))?.connection.agentId).toBe("test-agent");
		expect(double.timers.filter(timer => !timer.cancelled)).toHaveLength(1);
		expect(lastAreaLines(double)).toEqual([CONNECT_ARGO_MARKER]);
		expect(double.notifications).toEqual([CONNECTED]);
	});
});

describe("a disposal is the owner's end too, and its pending attempt dies with it (P21, P27)", () => {
	test("the late receipt enables nothing and the disposed binding runs no further command", async () => {
		const held = heldRequest();
		const { requests, request } = panel(attempt => (attempt === 1 ? held.promise : registeredHttpRequestResult()));
		const clock = new ControlledClock();
		const double = bound(connectArgoAuto, request, { clock });
		const ctx = contextOf(double, "startup-disposed");

		double.startSession(ctx);
		expect(await waitFor(() => requests.length === 1)).toBe(true);

		// The process's session is disposed rather than transferred.
		double.shutdown(ctx);
		held.release(registeredHttpRequestResult());
		await settleAll();
		await clock.advanceBy(HEARTBEAT_INTERVAL_MS * 6);

		expect(requestKinds(requests)).toEqual(["register", "unregister"]);
		expect(argoSessions.get(ownerKey("startup-disposed"))).toBeUndefined();
		expect(double.timers).toEqual([]);
		expect(lastAreaLines(double)).toBeUndefined();
		// A disposal says nothing to the operator: the process is going away.
		expect(double.notifications).toEqual([]);

		// The binding's delivery stopped with disposal.
		double.run("connect-argo", "", ctx);
		await settleAll();
		expect(requestKinds(requests)).toEqual(["register", "unregister"]);
	});
});

test("an automatic connection ignores duplicate connect and keeps beating after transfer", async () => {
	const { requests, request } = panel(() => registeredHttpRequestResult());
	const clock = new ControlledClock();
	const double = bound(connectArgoAuto, request, { clock });
	const ctx = contextOf(double, "startup-rearm-old");
	const next = contextOf(double, "startup-rearm-next");
	const connected = double.nextNotification();
	double.startSession(ctx);
	await connected;
	double.run("connect-argo", "", ctx);
	double.switchSession(next, "new");
	await settleAll();
	await clock.advanceBy(HEARTBEAT_INTERVAL_MS);
	expect(requestKinds(requests)).toEqual(["register", "state", "unregister", "register", "state", "heartbeat"]);
	expect(double.timers.filter(timer => !timer.cancelled)).toHaveLength(1);
	expect(lastAreaLines(double)).toEqual([CONNECT_ARGO_MARKER]);
	expect(double.notifications).toEqual([CONNECTED, CONNECTED]);
});

describe("navigation after the first start never applies the entrypoint's startup again (P25)", () => {
	test("session-identity-fork-groups P30: new, resume and fork admit only native identities without replay", async () => {
		const { requests, request } = panel(() => registeredHttpRequestResult());
		const double = bound(connectArgoAuto, request);
		const first = contextOf(double, "startup-nav-first");
		const second = contextOf(double, "startup-nav-new");
		const third = contextOf(double, "startup-nav-resume");
		const fourth = contextOf(double, "startup-nav-fork");

		const connected = double.nextNotification();
		double.startSession(first);
		await connected;
		expect(requestKinds(requests).filter(kind => kind === "register")).toHaveLength(1);
		for (const [destination, reason] of [[second, "new"], [third, "resume"], [fourth, "fork"], [first, "resume"]] as const) {
			const connected = double.nextNotification();
			double.switchSession(destination, reason);
			expect(lastAreaLines(double)).toBeUndefined();
			await connected;
		}
		double.navigateTree(first);
		double.switchSession(first, "resume");
		await settleAll();
		expect(requests.map(envelopeOf).filter(event => event.kind === "register").map(event => event.sessionId)).toEqual([
			"startup-nav-first", "startup-nav-new", "startup-nav-resume", "startup-nav-fork", "startup-nav-first",
		]);
		expect(requestKinds(requests)).toEqual(["register", "state", ...Array.from({ length: 4 }, () => ["unregister", "register", "state"]).flat()]);
		expect(double.appended).toEqual([]);
		expect(double.timers.filter(timer => !timer.cancelled)).toHaveLength(1);
	});
});

describe("the selected policy document is read at binding, not on each observation (P7)", () => {
	test("editing it mid-process changes neither this State nor a later activation choice", async () => {
		const policy = policyOf(true);
		const { requests, request } = panel(() => registeredHttpRequestResult());
		const clock = new ControlledClock();
		const double = bound(connectArgoOmp(policy), request, { clock });
		const first = contextOf(double, "startup-policy-first");
		const next = contextOf(double, "startup-policy-next");

		const connected = double.nextNotification();
		double.startSession(first);
		await connected;
		expect(requestKinds(requests).filter(kind => kind === "register")).toHaveLength(1);
		expect(lastAreaLines(double)).toEqual([CONNECT_ARGO_MARKER]);

		// The document is edited while this process runs. Nothing re-reads it: the armed owner keeps
		// its value, its connection and its beat.
		writeFileSync(policy, "connect-argo:\n  enabled: false\n");
		expect(argoSessions.get(ownerKey("startup-policy-first"))?.sessionId).toBe("startup-policy-first");
		expect(lastAreaLines(double)).toEqual([CONNECT_ARGO_MARKER]);
		await clock.advanceBy(HEARTBEAT_INTERVAL_MS);
		expect(requestKinds(requests).filter(kind => kind === "heartbeat")).toHaveLength(1);

		// A later session in the same process takes the ordinary session rule (no history) rather
		// than either version's default: the startup moment was consumed by the first start.
		double.switchSession(next, "new");
		await settleAll();

		expect(argoSessions.get(ownerKey("startup-policy-first"))).toBeUndefined();
		expect(argoSessions.get(ownerKey("startup-policy-next"))?.connection.agentId).toBe("test-agent");
		expect(lastAreaLines(double)).toEqual([CONNECT_ARGO_MARKER]);
		expect(requestKinds(requests).filter(kind => kind === "register")).toHaveLength(2);
		expect(double.notifications).toEqual([CONNECTED, CONNECTED]);
	});
});
