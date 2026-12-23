/**
 * The panel session registration module's interruption rules, at the OMP extension seam (E7, E8;
 * P28, P29, P36).
 *
 * The extension is driven exactly as the loader drives it: its own OMP assembly binds the
 * definition against the double, and the command the framework registered runs with a doubled
 * session context. The panel is a fake HTTP call injected through the extension's own seam, so a
 * test can hold a `register` on the wire and then interrupt it — with an `off`, with a session
 * boundary, or with a second command.
 *
 * These are the rules the registration module owns and the reason it exists: an attempt
 * invalidated by a stop or by its owner's end can never create effects, a valid repeat is
 * serialized rather than merged, and a new activation is refused — not queued — while an
 * unregister is still in flight.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	type PanelRequest,
	setPanelRequestForTest,
	envelopeOf,
	registered,
	cleanupPanelTest,
} from "./support/panel-protocol";
import type { HttpRequestOptions, HttpRequestResult } from "../../framework/interface/general/http";
import { argoSessions } from "../../extensions/connect-argo/shared-logic/session/session";
import connectArgo from "../../extensions/connect-argo/harnesses/omp";
import { type OmpDouble, ompDouble } from "./support/omp-double";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ompAdapter } from "../../adapters/omp";
import { defineExtension } from "../../framework/interface";
import { NODE_AGENT } from "../../extensions/workflow-agent/node-agent/definition";
import { NODE_IMPLEMENTATION } from "../../extensions/workflow-agent/node-agent/shared-logic/implementation";

afterEach(cleanupPanelTest);

/** The extension's marker text: what the area shows while `enabled`. */
const MARKER_TEXT = "⚓ connectArgo";
/** The owner key the framework resolves for one main session. */
const ownerKey = (sessionId: string) => `main:${sessionId}`;

/** Arm success, verbatim, for the online count the panel reported. */
const CONNECTED = (onlineCount: number) => `已接入 Pi-Argonauts 面板（当前 ${onlineCount} 个在线会话）`;
/** A new activation refused while the unregister the operator asked for is still on the wire. */
const DISCONNECTING = "正在断开 Pi-Argonauts 面板，请稍后重试";
/** Off with the panel reachable. */
const DISCONNECTED = "已断开 Pi-Argonauts 面板";

/** One outbound request the extension made, as the framework's call received it. */
interface Request {
	readonly url: string;
	readonly init: HttpRequestOptions;
}

/** The panel's answer to one request. */
const panelAnswer = (status: number, body: unknown): HttpRequestResult =>
	({ ok: true as const, response: new Response(JSON.stringify(body), { status }) });



/** Binds the extension against a fresh double and injects one panel. */
function bound(request: PanelRequest): OmpDouble {
	const double = ompDouble();
	connectArgo(double.api);
	setPanelRequestForTest(request);
	return double;
}

/** Lets a promise chain — the attempt, the flusher's drain — run to its end. */
async function settleAll(): Promise<void> {
	for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
}

/** A request the test holds on the wire and releases on its own terms. */
function heldRequest(): { readonly promise: Promise<HttpRequestResult>; readonly release: (response: HttpRequestResult) => void } {
	const { promise, resolve } = Promise.withResolvers<HttpRequestResult>();
	return { promise, release: resolve };
}

/** Whether the marker area currently shows this extension's marker. */
function markerShown(double: OmpDouble): boolean {
	return double.widgets.some(write => write.lines?.includes(MARKER_TEXT) ?? false);
}

let roleFixture = 0;
function nodeRole(host: OmpDouble, associated = () => false) {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
		if (request.method !== "POST" || new URL(request.url).pathname !== "/api/workflow/node/context") return new Response(null, { status: 404 });
		if (associated()) return Response.json({ runId: "run-active", nodeId: "node-active", executionId: "exec-active" });
		return Response.json({ code: "node-unassociated" }, { status: 403 });
	} });
	const root = mkdtempSync(join(tmpdir(), "connect-argo-role-"));
	const path = join(root, "config.yaml");
	writeFileSync(path, `endpoint: ${JSON.stringify(server.url.origin)}\nrequestTimeoutMs: 2000\ncollectTimeoutMs: 2000\nreportConfirmationTimeoutMs: 2000\napproveConfirmationTimeoutMs: 2000\n`);
	const definition = defineExtension({ ...NODE_AGENT, id: `connect-argo-node-fixture-${++roleFixture}`, config: { ...NODE_AGENT.config!, path } });
	expect(ompAdapter(definition, { implementation: NODE_IMPLEMENTATION })(host.api).bound).toBe(true);
	return () => { server.stop(true); rmSync(root, { recursive: true, force: true }); };
}

// Seam: actual panel assembly through native input; a register receipt is not an
// authenticated state acknowledgement. Keep the latter pending after registration.
test("session-identity-fork-groups P32 waits for the current panel credential to be acknowledged", async () => {
	const stateArrived = Promise.withResolvers<void>();
	const state = heldRequest();
	const host = bound(async (_url, init = {}) => {
		const { kind } = envelopeOf({ init });
		if (kind === "register") return panelAnswer(200, registered());
		if (kind !== "state") return panelAnswer(200, { outcome: "accepted" });
		stateArrived.resolve();
		return state.promise;
	});
	const closeRole = nodeRole(host);
	const ctx = host.context({ sessionId: "input-confirmed-panel", cwd: "E:/work/registration" });
	try {
		host.startSession(ctx);
		await host.submit("/connect-argo", ctx);
		await stateArrived.promise;
		let released = false;
		const input = host.submit("held until acknowledged", ctx).then(result => { released = true; return result; });
		await settleAll();
		expect(released).toBe(false);
		state.release(panelAnswer(200, { outcome: "accepted" }));
		expect(await input).toBe(true);
	} finally {
		state.release(panelAnswer(200, { outcome: "accepted" }));
		host.shutdown(ctx);
		closeRole();
		await settleAll();
	}
});

// Seam: the native input and slash-command callbacks of the actual panel assembly.
// S3/S4: a cached local conversation decision is not a business admission or a role grant.
test.each(["default", "steer"] as const)("AH01 AH02 %s proactive node text requires both a live business receipt and a confirmed role", async delivery => {
	const mode = delivery === "steer" ? delivery : undefined;
	const host = bound(async (_url, init = {}) => panelAnswer(200,
		envelopeOf({ init }).kind === "register" ? registered() : { outcome: "accepted" }));
	const sent: string[] = [];
	host.api.sendUserMessage = async text => { sent.push(text); };
	let associated = false;
	const closeRole = nodeRole(host, () => associated);
	const sender = ompAdapter(defineExtension({ id: "text-sender", displayName: "Text sender" }))(host.api);
	if (!sender.bound) throw new Error("Sender did not bind");
	const sessionId = `node-text-${delivery}`;
	const ctx = host.context({ sessionId, cwd: "E:/work/registration", idle: mode === undefined });
	host.startSession(ctx);
	try {
		expect(await host.submit("local before registration", ctx)).toBe(true);
		expect(await sender.submitText(sessionId, "no admission", mode)).toMatchObject({ status: "rejected", reason: expect.stringContaining("admission") });
		const connected = host.nextNotification();
		host.run("connect-argo", "", ctx);
		await connected;
		expect(await host.submit("local before role assignment", ctx)).toBe(true);
		expect(await sender.submitText(sessionId, "no role", mode)).toMatchObject({ status: "rejected", reason: expect.stringContaining("Role context") });
		// AH03: node Skill input must not bypass role admission or send instructions
		// as ordinary text when this native surface cannot resolve authorized skills.
		const skill = { name: "review", args: "node", instructions: "do not send separately" };
		expect(await sender.submitSkill(sessionId, skill)).toMatchObject({ status: "rejected", reason: expect.stringContaining("Role context") });
		expect(sent).toEqual([]);
		associated = true;
		host.run("connect-argo", "", ctx);
		expect(await sender.submitSkill(sessionId, skill)).toMatchObject({ status: "rejected", reason: expect.stringContaining("unavailable") });
		expect(await sender.submitText(sessionId, "authorized", mode)).toEqual({ status: "submitted" });
		expect(sent).toEqual(["authorized"]);
		expect((await host.prepareModel(ctx)).join("\n")).toContain("exec-active");
	} finally {
		host.shutdown(ctx);
		closeRole();
	}
});

// A refused register may not silently turn a managed input into ordinary conversation;
// retry and off must reach their commands even while a subsequent registration is held.
test("session-identity-fork-groups P40/P41/P43 panel commands bypass a pending admission without replay", async () => {
	const arrived = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const receipt = [heldRequest(), heldRequest()];
	let attempts = 0;
	const host = bound(async (_url, init = {}) => {
		if (envelopeOf({ init }).kind === "register") {
			const index = attempts++;
			arrived[index]!.resolve();
			return receipt[index]!.promise;
		}
		return panelAnswer(200, { outcome: "accepted" });
	});
	const closeRole = nodeRole(host);
	const ctx = host.context({ sessionId: "input-panel-retry", cwd: "E:/work/registration" });
	try {
		host.startSession(ctx);
		await host.submit("/connect-argo", ctx);
		await arrived[0]!.promise;
		const first = host.submit("first input must be refused", ctx);
		receipt[0]!.release(panelAnswer(409, { code: "agent-occupied", diagnostic: "fixture-private-data" }));
		expect(await first).toBe(false);
		expect(host.notifications).toContainEqual(expect.stringContaining("Agent admission is not ready"));
		await host.submit("/connect-argo", ctx);
		await arrived[1]!.promise;
		const interrupted = host.submit("second pending input must be refused", ctx);
		await settleAll();
		await host.submit("/connect-argo off", ctx);
		expect(await interrupted).toBe(false);
		expect(await host.submit("new ordinary input after close", ctx)).toBe(true);
		expect(JSON.stringify(host.notifications)).not.toContain("fixture-private-data");
		expect(attempts).toBe(2);
	} finally {
		for (const hold of receipt) hold.release(panelAnswer(409, { code: "agent-occupied" }));
		host.shutdown(ctx);
		closeRole();
		await settleAll();
	}
});

test.each(["unavailable", "history-save-failed", "session-occupied"] as const)("ordinary input handles panel registration %s without losing native lifecycle", async failure => {
	const arrived = Promise.withResolvers<void>();
	const receipt = heldRequest();
	const host = bound(async (_url, init = {}) => {
		if (envelopeOf({ init }).kind !== "register") return panelAnswer(200, { outcome: "accepted" });
		arrived.resolve();
		return receipt.promise;
	});
	const ctx = host.context({ sessionId: `ordinary-${failure}`, cwd: "E:/work/registration" });
	host.startSession(ctx);
	try {
		const settled = host.nextNotification();
		host.run("connect-argo", "", ctx);
		await arrived.promise;
		expect(await host.submit("cache a turn while the panel has not answered", ctx)).toBe(true);
		receipt.release(failure === "unavailable"
			? { ok: false, failure: { kind: "transport", error: new Error("peer unavailable") } }
			: panelAnswer(409, { code: failure }));
		await settled;
		expect(await host.submit("input after registration result", ctx)).toBe(failure !== "session-occupied");
		if (failure === "session-occupied") {
			expect(await host.submit("still a duplicate", ctx)).toBe(false);
			host.run("connect-argo", "off", ctx);
			expect(await host.submit("new ordinary input after explicit off", ctx)).toBe(true);
		}
	} finally { receipt.release(panelAnswer(409, { code: failure })); host.shutdown(ctx); }
});

test.each([false, true])("a settled heartbeat outage gates only protected business input (business=%s)", async business => {
	let unavailable = false;
	const observed = Promise.withResolvers<unknown>();
	const host = bound(async (_url, init = {}) => {
		const event = envelopeOf({ init });
		if (event.kind === "register") {
			observed.resolve(event.data);
			return panelAnswer(200, registered());
		}
		return unavailable ? { ok: false, failure: { kind: "transport", error: new Error("peer stopped") } }
			: panelAnswer(200, { outcome: "accepted" });
	});
	const closeRole = business ? nodeRole(host) : undefined;
	const ctx = host.context({ sessionId: `outage-scope-${business}`, cwd: "E:/work/registration" });
	host.startSession(ctx);
	try {
		const armed = host.nextNotification();
		host.run("connect-argo", "", ctx);
		expect(await observed.promise).toMatchObject({ business });
		await armed;
		expect(await host.submit("turn while healthy", ctx)).toBe(true);
		await settleAll();
		unavailable = true;
		const outage = host.nextNotification();
		host.timers[0]!.callback();
		expect(await outage).toContain("连接中断");
		const submission = host.submit("turn after the outage", ctx);
		if (business) {
			let admitted = false;
			void submission.then(result => { admitted = result; });
			await settleAll();
			expect(admitted).toBe(false);
			host.run("connect-argo", "off", ctx);
			expect(await submission).toBe(false);
		} else expect(await submission).toBe(true);
	} finally { host.shutdown(ctx); closeRole?.(); }
});

test("late role bindings replace ordinary admission only for their native owner, and never survive a switch", async () => {
	const registrations: Array<{ sessionId: string | undefined; data: unknown }> = [];
	const peer: PanelRequest = async (_url, init = {}) => {
		const event = envelopeOf({ init });
		if (event.kind !== "register") return panelAnswer(200, { outcome: "accepted" });
		registrations.push({ sessionId: event.sessionId, data: event.data });
		const data = event.data as { business: boolean };
		return data.business
			? { ok: false, failure: { kind: "transport", error: new Error("business registration unavailable") } }
			: panelAnswer(200, registered(1, "shared-agent", `toolkit-scope-token-${registrations.length}`));
	};
	const host = bound(peer);
	const neighbor = bound(peer);
	const role = ompDouble();
	const closeRole = nodeRole(role);
	const left = host.context({ sessionId: "scope-left", cwd: "E:/work/registration" });
	const ordinary = neighbor.context({ sessionId: "scope-neighbor", cwd: "E:/work/registration" });
	const replacement = host.context({ sessionId: "scope-replacement", cwd: "E:/work/registration" });
	host.startSession(left);
	neighbor.startSession(ordinary);
	try {
		const armed = host.nextNotification();
		host.run("connect-argo", "", left);
		await armed;
		expect(await host.submit("cache an ordinary turn", left)).toBe(true);
		const refused = host.nextNotification();
		role.startSession(left);
		expect(await refused).toContain("无法连接");
		expect(await host.submit("stale ordinary admission must not pass", left)).toBe(false);
		const admitted = neighbor.nextNotification();
		neighbor.run("connect-argo", "", ordinary);
		await admitted;
		expect(await neighbor.submit("unrelated ordinary input", ordinary)).toBe(true);
		const restored = host.nextNotification();
		role.shutdown(left);
		await restored;
		expect(await host.submit("input after the role tools unbind", left)).toBe(true);
		const switched = host.nextNotification();
		host.switchSession(replacement, "new");
		await switched;
		expect(await host.submit("new ordinary owner", replacement)).toBe(true);
		expect(registrations).toEqual([
			{ sessionId: "scope-left", data: expect.objectContaining({ business: false }) },
			{ sessionId: "scope-left", data: expect.objectContaining({ business: true }) },
			{ sessionId: "scope-neighbor", data: expect.objectContaining({ business: false }) },
			{ sessionId: "scope-left", data: expect.objectContaining({ business: false }) },
			{ sessionId: "scope-replacement", data: expect.objectContaining({ business: false }) },
		]);
	} finally {
		role.shutdown(left);
		host.shutdown(replacement);
		neighbor.shutdown(ordinary);
		closeRole();
		await settleAll();
	}
});

describe("an invalidated registration attempt never creates effects (E7, P28)", () => {
	test("an off invalidates a register still in flight", async () => {
		const held = heldRequest();
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			return envelopeOf(request).kind === "register" ? held.promise : panelAnswer(200, { outcome: "accepted" });
		});
		const ctx = double.context({ sessionId: "interrupted-off", cwd: "E:/work/registration" });
		double.startSession(ctx);
		double.run("connect-argo", "", ctx);
		await settleAll();
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register"]);

		// The operator asks off before the panel has answered: the attempt is invalidated now, and
		// the successful receipt that follows it is not allowed to arm anything.
		double.run("connect-argo", "off", ctx);
		held.release(panelAnswer(200, registered(1)));
		await settleAll();

		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "unregister"]);
		expect(envelopeOf(requests[1]!)).toEqual({ kind: "unregister", agentId: "test-agent" });
		expect(argoSessions.get(ownerKey("interrupted-off"))).toBeUndefined();
		expect(double.timers).toEqual([]);
		expect(markerShown(double)).toBe(false);
		expect(double.notifications).toEqual([DISCONNECTED]);
	});

	test("session-identity-fork-groups P30: a native switch and return retire the late admission without replay", async () => {
		const held = heldRequest();
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			if (envelopeOf(request).kind !== "register") return panelAnswer(200, { outcome: "accepted" });
			return requests.length === 1 ? held.promise : panelAnswer(200, registered(1, "test-agent", "fresh-test-token"));
		});
		const ctx = double.context({ sessionId: "interrupted-switch", cwd: "E:/work/registration" });
		double.startSession(ctx);
		double.run("connect-argo", "", ctx);

		await settleAll();
		// Another identity takes the session's place while the register is unanswered, and the
		// session then returns: the attempt still belongs to the life that ended.
		double.switchSession(double.context({ sessionId: "interrupted-next", cwd: "E:/work/registration" }), "new");
		double.switchSession(ctx, "resume");
		held.release(panelAnswer(200, registered(1)));
		await settleAll();

		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "unregister", "register", "state"]);
		expect(envelopeOf(requests[2]!).sessionId).toBe("interrupted-switch");
		expect(new Headers(requests[3]!.init.headers).get("authorization")).toBe("Bearer fresh-test-token");
		expect(double.appended).toEqual([]);
		expect(argoSessions.get(ownerKey("interrupted-switch"))?.connection.agentId).toBe("test-agent");
		expect(double.timers.filter(timer => !timer.cancelled)).toHaveLength(1);
		expect(markerShown(double)).toBe(true);
		expect(double.notifications).toEqual([CONNECTED(1)]);
	});
});

describe("one registration may be pending for the process", () => {
	test("a second activation sends no request while the first is pending", async () => {
		const first = heldRequest();
		let registerCount = 0;
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			if (envelopeOf(request).kind !== "register") return panelAnswer(200, { outcome: "accepted" });
			registerCount += 1;
			return registerCount === 1 ? first.promise : panelAnswer(200, registered(2));
		});
		const ctx = double.context({ sessionId: "serialized", cwd: "E:/work/registration" });
		double.startSession(ctx);

		const announced = double.nextNotification();
		double.run("connect-argo", "", ctx);
		double.run("connect-argo", "", ctx);
		await settleAll();
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register"]);
		first.release(panelAnswer(200, registered(1)));
		await announced;
		await settleAll();
		expect(requests.map(request => envelopeOf(request).kind)).toEqual(["register", "state"]);
		expect(double.timers).toHaveLength(1);
		expect(double.notifications).toEqual([CONNECTED(1)]);
		expect(argoSessions.get(ownerKey("serialized"))?.sessionId).toBe("serialized");
	});
});

describe("registration completion failures stay owned", () => {
	test.each(["feedback", "state"] as const)("a failed %s completion diagnoses once and continues queued and future registrations", async failure => {
		const first = heldRequest();
		let registerCount = 0;
		const double = bound(async (_url, init = {}) => {
			if (envelopeOf({ url: "", init }).kind !== "register") return panelAnswer(200, { outcome: "accepted" });
			registerCount += 1;
			return registerCount === 1 ? first.promise : panelAnswer(200, registered(registerCount));
		});
		const ctx = double.context({ sessionId: `completion-${failure}`, cwd: "E:/work/registration" });
		double.startSession(ctx);
		const notify = ctx.ui.notify;
		let fail = true;
		ctx.ui.notify = (message, level) => {
			if (failure === "feedback" && fail) {
				fail = false;
				throw new Error("injected feedback completion failure");
			}
			notify(message, level);
		};
		ctx.isIdle = () => {
			if (failure === "state" && fail) {
				fail = false;
				throw new Error("injected state completion failure");
			}
			return true;
		};
		const diagnostics = spyOn(process.stderr, "write").mockImplementation(() => true);
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => { unhandled.push(error); };
		process.on("unhandledRejection", onUnhandled);
		try {
			double.run("connect-argo", "", ctx);
			double.run("connect-argo", "", ctx);
			// The feedback fault also covers the continuation after a failed HTTP request.
			first.release(failure === "feedback"
				? { ok: false, failure: { kind: "transport", error: new Error("panel unavailable") } }
				: panelAnswer(200, registered(1)));
			await settleAll();
			expect(registerCount).toBe(1);
			expect(double.notifications).toEqual([]);
			expect(diagnostics).toHaveBeenCalledTimes(1);
			expect(String(diagnostics.mock.calls[0]?.[0])).toMatch(/connect-argo.*registration.*failed/i);
			expect(String(diagnostics.mock.calls[0]?.[0])).not.toContain(`injected ${failure} completion failure`);

			double.run("connect-argo", "", ctx);
			await settleAll();
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			expect(registerCount).toBe(2);
			expect(double.notifications).toEqual([CONNECTED(2)]);
			expect(argoSessions.get(ownerKey(`completion-${failure}`))?.sessionId).toBe(`completion-${failure}`);
			expect(diagnostics).toHaveBeenCalledTimes(1);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			diagnostics.mockRestore();
		}
	});

	test("an unregister feedback failure diagnoses once, clears disconnecting and permits reactivation", async () => {
		const unregister = heldRequest();
		let registerCount = 0;
		const double = bound(async (_url, init = {}) => {
			const kind = envelopeOf({ url: "", init }).kind;
			if (kind === "register") return panelAnswer(200, registered(++registerCount));
			return kind === "unregister" ? unregister.promise : panelAnswer(200, { outcome: "accepted" });
		});
		const ctx = double.context({ sessionId: "off-completion-failure", cwd: "E:/work/registration" });
		double.startSession(ctx);
		double.run("connect-argo", "", ctx);
		await settleAll();
		const notify = ctx.ui.notify;
		ctx.ui.notify = (message, level) => {
			if (message === DISCONNECTED) throw new Error("injected unregister completion failure");
			notify(message, level);
		};
		const diagnostics = spyOn(process.stderr, "write").mockImplementation(() => true);
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => { unhandled.push(error); };
		process.on("unhandledRejection", onUnhandled);
		try {
			double.run("connect-argo", "off", ctx);
			unregister.release(panelAnswer(200, { outcome: "accepted" }));
			await settleAll();
			expect(argoSessions.get(ownerKey("off-completion-failure"))).toBeUndefined();
			expect(diagnostics).toHaveBeenCalledTimes(1);
			expect(String(diagnostics.mock.calls[0]?.[0])).toMatch(/connect-argo.*unregister.*failed/i);
			expect(String(diagnostics.mock.calls[0]?.[0])).not.toContain("injected unregister completion failure");

			double.run("connect-argo", "", ctx);
			await settleAll();
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			expect(registerCount).toBe(2);
			expect(double.notifications).toEqual([CONNECTED(1), CONNECTED(2)]);
			expect(argoSessions.get(ownerKey("off-completion-failure"))).toBeDefined();
			expect(diagnostics).toHaveBeenCalledTimes(1);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			diagnostics.mockRestore();
		}
	});
});

describe("the disconnecting window refuses a new activation and then reopens (E7, P28)", () => {
	test("an activation during an unregister is refused, not queued, and works after it settles", async () => {
		const unregister = heldRequest();
		let registerCount = 0;
		const requests: Request[] = [];
		const double = bound(async (url, init = {}) => {
			const request = { url, init };
			requests.push(request);
			const kind = envelopeOf(request).kind;
			if (kind === "register") {
				registerCount += 1;
				return panelAnswer(200, registered(registerCount));
			}
			return kind === "unregister" ? unregister.promise : panelAnswer(200, { outcome: "accepted" });
		});
		const ctx = double.context({ sessionId: "window", cwd: "E:/work/registration" });
		double.startSession(ctx);

		const connected = double.nextNotification();
		double.run("connect-argo", "", ctx);
		await connected;
		await settleAll();

		// Off stops locally at once and leaves its unregister on the wire.
		double.run("connect-argo", "off", ctx);
		// A new activation in that window is refused and not queued: no second register goes out.
		double.run("connect-argo", "", ctx);
		expect(double.notifications).toEqual([CONNECTED(1), DISCONNECTING]);
		expect(requests.filter(request => envelopeOf(request).kind === "register")).toHaveLength(1);
		expect(argoSessions.get(ownerKey("window"))).toBeUndefined();

		// The unregister settles: the window reopens and the operator may connect again.
		const disconnected = double.nextNotification();
		unregister.release(panelAnswer(200, { outcome: "accepted" }));
		await disconnected;
		await settleAll();
		expect(double.notifications).toEqual([CONNECTED(1), DISCONNECTING, DISCONNECTED]);

		const reconnected = double.nextNotification();
		double.run("connect-argo", "", ctx);
		await reconnected;
		await settleAll();
		expect(double.notifications).toEqual([CONNECTED(1), DISCONNECTING, DISCONNECTED, CONNECTED(2)]);
		expect(requests.filter(request => envelopeOf(request).kind === "register")).toHaveLength(2);
	});
});
