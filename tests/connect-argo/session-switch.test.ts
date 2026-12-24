/**
 * The session boundary's cleanup at the OMP extension seam (E13, E14; P34, P35, P15, P40).
 *
 * The extension is driven exactly as the loader drives it: its own OMP assembly binds the
 * definition against the double, the native session lifecycle events the harness delivers are
 * handed to that same binding, and the command the framework registered arms a session. The panel
 * is a fake HTTP call injected through the extension's own seam, so the `unregister` a boundary
 * sends is observed without a network.
 *
 * What a boundary promises is an order, and the order is observed rather than assumed: a switch
 * stops everything this extension runs for the session being left — its heartbeat, its queue, its
 * record — synchronously, tells the operator through the one channel an ending owner can still
 * speak on, and only then asks the panel to remove the row that session left behind. A disposal
 * stops locally and says nothing, leaving the row to the panel's own expiry. A navigation that
 * keeps the session's identity is not a boundary at all.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import type { OmpCommandContext } from "../../adapters/omp";
import {
	type PanelRequest,
	type WireEnvelope,
	setPanelRequestForTest,
	envelopeOf,
	registered,
	cleanupPanelTest,
} from "./support/panel-protocol";
import type { HttpRequestOptions, HttpRequestResult } from "../../framework/interface/general/http";
import { connectArgoConfig } from "../../extensions/connect-argo/shared-logic/panel/config";
import { argoSessions } from "../../extensions/connect-argo/shared-logic/session/session";
import connectArgo from "../../extensions/connect-argo/harnesses/omp";
import { type OmpDouble, ompDouble } from "./support/omp-double";

/** The owner key the framework resolves for one main session. */
const ownerKey = (sessionId: string) => `main:${sessionId}`;
/** Arm success, verbatim, for one online session. */
const CONNECTED = "已接入 Pi-Argonauts 面板（当前 1 个在线会话）";

/** One outbound request the extension made, as the framework's call received it. */
interface Request {
	readonly url: string;
	readonly init: HttpRequestOptions;
}

/** The panel's answer to one request. */
const panelAnswer = (status: number, body: unknown): HttpRequestResult =>
	({ ok: true as const, response: new Response(JSON.stringify(body), { status }) });



/**
 * Records every request, answering the arm path's own two — the register, with its receipt, and the
 * state report that follows it — the way a live panel answers them, and handing every other kind to
 * `background`.
 *
 * Every test here arms a session first, so the arming itself must succeed as it does against a
 * reachable panel; what a boundary sends is then the only thing left for `background` to answer.
 */
function panel(
	background: (kind: string) => HttpRequestResult | Promise<HttpRequestResult> = () => panelAnswer(200, { outcome: "accepted" }),
): { readonly requests: Request[]; readonly request: PanelRequest } {
	const requests: Request[] = [];
	return {
		requests,
		request: async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			const kind = envelopeOf(request).kind;
			if (kind === "register") return panelAnswer(200, registered(1));
			if (kind === "state") return panelAnswer(200, {});
			return background(kind);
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

/** Lets a promise chain — the arm effect, the flusher's drain, a rejected request — run to its end. */
async function settleAll(): Promise<void> {
	for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
}

/**
 * Arms one session the way a real run reaches an armed session: the harness loads it first (the
 * native `session_start`), and the command arms it.
 *
 * The framework never awaits an injected command implementation, so the arm's own notice is what
 * this waits for, and the state report sent behind the register is then let settle — every test
 * below starts from a connection whose queue is drained and whose one beat is already scheduled.
 */
async function arm(double: OmpDouble, sessionId: string): Promise<OmpCommandContext> {
	const ctx = double.context({ sessionId, cwd: "E:/work/switch" });
	double.startSession(ctx);
	const announced = double.nextNotification();
	double.run("connect-argo", "", ctx);
	await announced;
	await settleAll();
	return ctx;
}

afterEach(cleanupPanelTest);

/** Fake timers are per-file state: a case must not leave them installed for the next. */
afterEach(() => {
	jest.useRealTimers();
});

// A readiness request in flight still belongs to the originating native owner.
test("launch evidence retires with the originating native owner without blocking ordinary registration", async () => {
	jest.useFakeTimers();
	const previousId = process.env.PI_ARGONAUTS_LAUNCH_ID;
	process.env.PI_ARGONAUTS_LAUNCH_ID = "dock-launch-first-owner";
	const readyResponse = Promise.withResolvers<HttpRequestResult>();
	const peer = panel(kind => kind === "launch_ready" ? readyResponse.promise : panelAnswer(200, {}));
	const host = bound(peer.request);
	const original = host.context({ sessionId: "native-origin", cwd: "E:/work/launch", idle: true });
	const file = "E:/owned/sessions/native-origin.jsonl";
	const active: OmpCommandContext = {
		...original,
		mode: "tui",
		sessionManager: { ...original.sessionManager, ...{ getSessionFile: () => file } },
		ui: original.ui,
	};
	const replacement: OmpCommandContext = {
		...host.context({ sessionId: "native-other", cwd: "E:/work/replacement", idle: true }),
		mode: "tui", ui: active.ui,
	};
	const events = () => peer.requests.map(envelopeOf);
	try {
		host.startSession(active);
		jest.advanceTimersByTime(100);
		await settleAll();
		const launchData = {
			launchId: "dock-launch-first-owner", harness: "omp", pid: process.pid,
			sessionFile: "E:/owned/sessions/native-origin.jsonl", cwd: "E:/work/launch",
		};
		expect(events()).toEqual([
			{ sessionId: "native-origin", kind: "launch_identity", data: launchData },
			{ sessionId: "native-origin", kind: "launch_ready", data: launchData },
		]);
		jest.advanceTimersByTime(100);
		await settleAll();
		expect(events().slice(-1)[0]).toEqual({ sessionId: "native-origin", kind: "launch_ready", data: launchData });
		host.switchSession(replacement, "new");
		const sentReady = peer.requests.find(request => envelopeOf(request).kind === "launch_ready");
		expect(sentReady?.init.signal?.aborted).toBe(true);
		readyResponse.resolve(panelAnswer(200, {}));
		jest.advanceTimersByTime(100);
		await settleAll();
		expect(events().slice(-1)[0]).toEqual({ sessionId: "native-origin", kind: "launch_ended", data: launchData });
		const notified = host.nextNotification();
		host.run("connect-argo", "", replacement);
		await notified;
		await settleAll();
		expect(events().map(({ kind, sessionId, agentId }) => [kind, sessionId ?? agentId])).toEqual([
			["launch_identity", "native-origin"], ["launch_ready", "native-origin"], ["launch_ended", "native-origin"],
			["register", "native-other"], ["state", "test-agent"],
		]);
		host.shutdown(replacement);
		const reloaded = bound(peer.request);
		reloaded.startSession(active);
		jest.advanceTimersByTime(100);
		await settleAll();
		// Reopening the original native ID in a replacement binding is still not this launch.
		expect(events().filter(event => event.kind.startsWith("launch_")).map(event => event.kind)).toEqual([
			"launch_identity", "launch_ready", "launch_ended",
		]);
		reloaded.shutdown(active);

		process.env.PI_ARGONAUTS_LAUNCH_ID = "dock-launch-terminates-before-ready";
		const terminating = bound(peer.request);
		terminating.startSession(active);
		terminating.shutdown(active);
		jest.advanceTimersByTime(100);
		await settleAll();
		const terminated = events().slice(-2);
		expect(terminated.map(event => [event.kind, event.sessionId, (event.data as typeof launchData).launchId])).toEqual([
			["launch_identity", "native-origin", "dock-launch-terminates-before-ready"],
			["launch_ended", "native-origin", "dock-launch-terminates-before-ready"],
		]);
	} finally {
		readyResponse.resolve(panelAnswer(200, {}));
		if (previousId === undefined) delete process.env.PI_ARGONAUTS_LAUNCH_ID;
		else process.env.PI_ARGONAUTS_LAUNCH_ID = previousId;
	}
});

describe("another identity takes the session's place (E13, P34, P15)", () => {
	// P58/P30 / public OMP extensions: hold the old unregister, then observe the successor's only request.
	test("session-identity-fork-groups P58/P30: a native switch releases before fresh admission without replay", async () => {
		let releaseUnregister!: () => void;
		// What the extension's own state is at the moment the removal is on the wire — the one
		// observation that separates "local first" from "stop it whenever the answer comes back".
		let atRemoval: { record: unknown; beatCancelled: boolean | undefined } | undefined;
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			const kind = envelopeOf(request).kind;
			if (kind === "register") {
				const entered = envelopeOf(request).sessionId === "switch-new";
				return panelAnswer(200, registered(1, entered ? "entered-agent" : "left-agent", entered ? "entered-token" : "left-token"));
			}
			if (kind === "state") return panelAnswer(200, {});
			atRemoval = {
				record: argoSessions.get(ownerKey("switch-old")),
				beatCancelled: double.timers[0]?.cancelled,
			};
			// The panel is reachable but slow: the answer is held until the test releases it.
			return new Promise<HttpRequestResult>(resolve => {
				releaseUnregister = () => resolve(panelAnswer(200, { outcome: "accepted" }));
			});
		});
		await arm(double, "switch-old");
		expect(argoSessions.get(ownerKey("switch-old"))?.sessionId).toBe("switch-old");
		expect(double.timers).toHaveLength(1);

		// The native switch: another session identity takes this one's place. The whole local half
		// happens inside that dispatch, so nothing has to be awaited to observe it.
		const successor = { sessionId: "switch-new", cwd: "E:/work/switch", sessionName: "Before release" };
		double.switchSession(double.context(successor), "new");
		successor.sessionName = "After switch";

		expect(double.timers[0]?.cancelled).toBe(true);
		expect(double.timers).toHaveLength(1);
		expect(argoSessions.get(ownerKey("switch-old"))).toBeUndefined();
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state", "unregister"]);
		expect(new Headers(requests[2]!.init.headers).get("authorization")).toBe("Bearer left-token");
		expect(atRemoval).toEqual({ record: undefined, beatCancelled: true });

		releaseUnregister();
		await settleAll();
		expect(requests.map(envelopeOf).map(event => [event.kind, event.sessionId ?? event.agentId])).toEqual([
			["register", "switch-old"], ["state", "left-agent"], ["unregister", "left-agent"],
			["register", "switch-new"], ["state", "entered-agent"],
		]);
		expect(envelopeOf(requests[3]!).data).toMatchObject({ sessionName: "After switch" });
		expect(new Headers(requests[4]!.init.headers).get("authorization")).toBe("Bearer entered-token");
		expect(double.appended).toEqual([]);
	});

	// The peer has admitted a competing claimant between release and the fork's request.
	test("session-identity-fork-groups P58: fork evidence grants no priority over a competing admission", async () => {
		const seen: WireEnvelope[] = [];
		const host = bound(async (_url, init = {}) => {
			const event = envelopeOf({ init });
			seen.push(event);
			if (event.kind === "register") return event.sessionId === "competing-root"
				? panelAnswer(200, registered(1, "occupied-group"))
				: panelAnswer(409, { code: "session-occupied" });
			return panelAnswer(200, { outcome: "accepted" });
		});
		Object.assign(host.api.pi!, {
			findSessionFiles: async (id: string) => id === "competing-root" ? ["competing-root.jsonl"] : [],
			visitEntriesFromFileStream: async (_file: string, visit: (entry: unknown) => void) => visit({ type: "session", id: "competing-root" }),
		});
		await arm(host, "competing-root");
		const fork = host.context({ sessionId: "contending-fork", cwd: "E:/work/switch" });
		Object.assign(fork.sessionManager, { getHeader: () => ({ type: "session", id: "contending-fork", parentSession: "competing-root" }) });
		const refused = host.nextNotification();
		host.switchSession(fork, "fork");
		expect(await refused).toContain("已被占用");
		await settleAll();
		expect(seen.map(({ kind }) => kind)).toEqual(["register", "state", "unregister", "register"]);
		expect(seen[3]).toMatchObject({ sessionId: "contending-fork", data: { forkSources: [
			{ kind: "fork", sessionId: "contending-fork", parentSessionId: "competing-root" },
			{ kind: "root", sessionId: "competing-root" },
		] } });
		expect(host.widgets[host.widgets.length - 1]?.lines).toBeUndefined();
		host.shutdown(fork);
	});

	test("the entered native session arms its own marker and heartbeat", async () => {
		const { requests, request } = panel();
		const double = bound(request);
		await arm(double, "switch-left");

		double.switchSession(double.context({ sessionId: "switch-entered", cwd: "E:/work/switch" }), "new");
		await settleAll();

		expect(argoSessions.get(ownerKey("switch-entered"))?.connection.agentId).toBe("test-agent");
		expect(argoSessions.get(ownerKey("switch-left"))).toBeUndefined();
		expect(double.timers.filter(timer => !timer.cancelled)).toHaveLength(1);
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state", "unregister", "register", "state"]);
		expect(double.widgets[double.widgets.length - 1]?.lines).toEqual(["⚓ connectArgo"]);
	});

	test("session-identity-fork-groups P26: a switch with no release receipt does not request fresh authority", async () => {
		jest.useFakeTimers();
		const requests: Request[] = [];
		const double = bound((url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			const kind = envelopeOf(request).kind;
			if (kind === "register") return Promise.resolve(panelAnswer(200, registered(1)));
			if (kind === "state") return Promise.resolve(panelAnswer(200, {}));
			return new Promise<HttpRequestResult>((resolve) => {
				// A panel that is gone never answers: the unregister is abandoned when the wait it
				// declared runs out, on this file's own fake clock, advanced by exactly that below.
				setTimeout(() => resolve({ ok: false, failure: { kind: "timeout", error: new Error("unregister budget exceeded") } }), init.timeoutMs);
			});
		});
		await arm(double, "switch-silent-old");

		double.switchSession(double.context({ sessionId: "switch-silent-new", cwd: "E:/work/switch" }), "new");
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state", "unregister"]);

		// The request's own budget: the extension's configured value, advanced to rather than waited out.
		jest.advanceTimersByTime(connectArgoConfig().requestTimeoutMs);
		await settleAll();

		expect(requests[2]?.init.timeoutMs).toBe(connectArgoConfig().requestTimeoutMs);
		expect(double.notifications).toEqual([CONNECTED, "已在本地断开 Pi-Argonauts；远端注销未确认"]);
		expect(argoSessions.get(ownerKey("switch-silent-new"))).toBeUndefined();
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state", "unregister"]);
	});

	test("a beat and a capability that outlive the boundary write nothing back", async () => {
		const { requests, request } = panel();
		const double = bound(request);
		await arm(double, "switch-late");
		const beat = double.timers[0]!;
		const capability = argoSessions.get(ownerKey("switch-late"))!.capability;

		double.switchSession(double.context({ sessionId: "switch-late-next", cwd: "E:/work/switch" }), "new");
		await settleAll();
		const widgetsAtTheBoundary = double.widgets.length;

		// The record a beat reads at beat time is gone, so a callback the harness still delivers —
		// a cancelled timer's, or one already in flight — finds nothing to report.
		beat.callback();
		await settleAll();
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state", "unregister", "register", "state"]);

		// And the capability the arm kept for that owner is inert: the declared value is not written
		// back into the retired cell, the area is not republished, and no notice speaks for a session
		// that is gone.
		capability.state.write(true);
		capability.feedback.notify("error", "迟到的回调");
		expect(double.widgets.length).toBe(widgetsAtTheBoundary);
		expect(double.notifications).toEqual([CONNECTED, CONNECTED]);
	});

	test("a session that is not its own owner never reaches this extension's cleanup", async () => {
		const { requests, request } = panel();
		const double = bound(request);
		await arm(double, "owner-scope");
		const record = argoSessions.get(ownerKey("owner-scope"));
		// The registry the adapter walks: this child resolves to the main session it follows, so its
		// boundary is the owner's, not its own.
		double.agents.set("Main", {
			id: "Main",
			kind: "main",
			session: { sessionManager: { getSessionId: () => "owner-scope" } },
		});
		const child = double.context({
			sessionId: "owner-scope-child",
			cwd: "E:/work/switch",
			kind: "sub",
			parentId: "Main",
		});

		// A subagent's own navigation and switch: the framework resolves the owner it follows, and the
		// effect body this extension drives belongs to the session that armed — never to one moving
		// beside it.
		double.switchSession(child, "new");
		double.navigateTree(child);
		await settleAll();

		expect(argoSessions.get(ownerKey("owner-scope"))).toBe(record);
		expect(double.timers[0]?.cancelled).toBe(false);
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state"]);
		expect(double.notifications).toEqual([CONNECTED]);
	});
});

describe("the session is disposed rather than transferred (E14, P35)", () => {
	test("a shutdown stops everything local and says nothing: the row is the panel's expiry to clean up", async () => {
		const { requests, request } = panel();
		const double = bound(request);
		const ctx = await arm(double, "dispose-1");

		double.shutdown(ctx);

		// Synchronously, inside the dispatch: a disposal's whole reaction is local, and it has already
		// happened by the time the delivery returns.
		expect(double.timers[0]?.cancelled).toBe(true);
		expect(argoSessions.get(ownerKey("dispose-1"))).toBeUndefined();

		await settleAll();

		expect(double.timers).toHaveLength(1);
		// Nothing is sent and nothing is said: the process is going away, so there is no operator to
		// tell and no row this extension could still name on its way out.
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state"]);
		expect(double.notifications).toEqual([CONNECTED]);
	});

	test("a disposal schedules nothing that could expire the session itself", async () => {
		const { request } = panel();
		const double = bound(request);
		const ctx = await arm(double, "dispose-2");

		double.shutdown(ctx);
		await settleAll();

		// The panel judges 在线/离线 from its own window (P30, E9); this extension never implements a
		// second copy of it, so the disposal leaves one timer in total and it is the cancelled beat.
		expect(double.timers).toHaveLength(1);
		expect(double.timers[0]?.cancelled).toBe(true);
	});
});

describe("a navigation that keeps the session's identity is not a boundary (E13, P34)", () => {
	test("a tree jump, a reload, a clear, a same-file resume and a branch leave the connection alone", async () => {
		const { requests, request } = panel();
		const double = bound(request);
		const session = await arm(double, "navigate-1");
		const record = argoSessions.get(ownerKey("navigate-1"));
		const beat = double.timers[0]!;

		// The navigations that keep this session's identity, each delivered the way the harness
		// delivers it: a jump inside the tree (`/tree`), the startup signal for the session this
		// binding already serves (`/reload`), an in-place context reset (`/clear`), a same-file resume
		// and a TUI branch.
		double.navigateTree(session);
		double.startSession(session);
		double.switchSession(session, "new");
		double.switchSession(session, "resume");
		double.branchSession(session, "branch");
		await settleAll();

		// Not one of them is a boundary: nothing was sent, nothing was said, the record is the one the
		// arm created and the beat is still scheduled.
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state"]);
		expect(double.notifications).toEqual([CONNECTED]);
		expect(argoSessions.get(ownerKey("navigate-1"))).toBe(record);
		expect(beat.cancelled).toBe(false);
		expect(double.timers).toHaveLength(1);

		// And the connection is untouched, not merely unreported: the next beat still reaches the
		// panel as it would have with no event at all.
		beat.callback();
		await settleAll();
		expect(requests.map(request => envelopeOf(request).kind).filter(kind => kind === "heartbeat")).toEqual(["heartbeat"]);
	});
});
