import { afterEach, expect, spyOn, test } from "bun:test";
import { setImmediate as nextTask } from "node:timers/promises";
import { Server } from "node:http";
import { ompAdapter } from "../../adapters/omp";
import { defineExtension, defineImplementation } from "../../framework/interface";
import connectArgo from "../../extensions/connect-argo/harnesses/omp";
import { deliver, sealInput } from "./support/input-peer";
import { ompDouble } from "./support/omp-double";
import { cleanupPanelTest, envelopeOf, registered, setPanelRequestForTest, type WireEnvelope } from "./support/panel-protocol";

afterEach(cleanupPanelTest);

const target = { agentId: "agent", sessionId: "native", harness: "omp" };
function fixture(setup?: (host: ReturnType<typeof ompDouble>) => void) {
	const host = ompDouble();
	const calls: unknown[] = [];
	const events: WireEnvelope[] = [];
	const pending = Promise.withResolvers<void>();
	host.api.sendUserMessage = (text, options) => {
		calls.push({ text, options });
		return pending.promise;
	};
	connectArgo(host.api);
	setup?.(host);
	const ctx = host.context({ sessionId: target.sessionId, cwd: process.cwd(), idle: false });
	host.startSession(ctx);
	let token = "";
	let revoked = false;
	let transferred: (() => void) | undefined;
	setPanelRequestForTest(async (_url, init = {}) => {
		const event = envelopeOf({ init });
		events.push(event);
		if (event.kind === "compact") transferred?.();
		if (revoked && event.kind === "compact") {
			return { ok: true, response: Response.json({ code: "invalid-agent-credentials" }, { status: 403 }) };
		}
		const result = event.kind === "full" ? registered(1, target.agentId, token) : { outcome: "accepted" };
		return { ok: true, response: Response.json(result) };
	});
	async function command(args: string) {
		const notice = host.nextNotification();
		host.run("connect-argo", args, ctx);
		await notice;
	}
	return { host, ctx, events, calls, pending, command, async transfer(sessionId: string, secret: string) {
		token = secret;
		const reported = Promise.withResolvers<void>();
		transferred = reported.resolve;
		host.switchSession(host.context({ sessionId, cwd: process.cwd(), idle: false }), "new");
		await reported.promise;
		const registration = events.filter(e => e.kind === "full").pop()!;
		expect(registration.sessionId).toBe(sessionId);
		const data = registration.data as { inputPort: number };
		return data.inputPort;
	}, revoke() { revoked = true; host.timers[0]!.callback(); }, async connect(secret: string) {
		revoked = false;
		token = secret;
		await command("");
		const registrations = events.filter(e => e.kind === "full");
		const registration = registrations[registrations.length - 1];
		return (registration?.data as { inputPort: number }).inputPort;
	} };
}

// S3/P23: denying the real bind must not cut off status or invent a callback address.
test("AH04 bind denied leaves an ordinary registration reporting rounds and heartbeats", async () => {
	const peer = fixture();
	const listen = spyOn(Server.prototype, "listen").mockImplementationOnce(() => { throw Object.assign(new Error("denied"), { code: "EACCES" }); });
	try {
		expect(await peer.connect("ordinary")).toBeUndefined();
	} finally { listen.mockRestore(); }
	await nextTask();
	peer.host.startRun(peer.ctx);
	peer.host.timers[0]!.callback();
	await nextTask();
	expect(peer.events.map(e => [e.kind, e.data])).toEqual([
		["full", expect.objectContaining({ business: false })],
		["compact", { value: "working", roundSequence: 0, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }],
		["compact", { value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }],
		["compact", { value: "working", roundSequence: 1, ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null }],
	]);
});

test("a host without Compact can still receive ordinary input", async () => {
	const peer = fixture();
	const port = await peer.connect("ordinary");
	const packet = await sealInput("ordinary", { ...target, mode: "soft" });
	try {
		expect(peer.events[0]?.data).toMatchObject({ compactModes: [] });
		expect(await packet.result(await packet.post(port, {}, "/compact"))).toMatchObject({ status: "unavailable" });
		expect(peer.calls).toEqual([]);
		expect(await deliver(port, "ordinary", { ...target, input: "reply" })).toEqual({ status: "submitted" });
		expect(peer.calls).toMatchObject([{ text: "reply" }]);
	} finally { peer.pending.resolve(); }
});

// S3/P22, P27: possessing the port, a different admission or a replay must not authorize input.
test("AH04 binds each one-shot request to its admission, exact target and explicit mode", async () => {
	const peer = fixture();
	const port = await peer.connect("current");
	const body = { ...target, input: "intervene", mode: "steer" };
	const valid = await sealInput("current", body);
	try {
		const wrongKey = await sealInput("old", body);
		expect((await wrongKey.post(port)).status).toBe(403);
		expect((await valid.post(port, { origin: "https://example.org" })).status).toBe(403);
		for (const wrong of [{ agentId: "other" }, { harness: "pi" }, { sessionId: "other" }, { mode: "unsupported" }]) {
			const reason = "sessionId" in wrong ? expect.stringContaining("[SESSION_MISMATCH]")
				: "mode" in wrong ? expect.stringContaining("mode") : expect.stringContaining("[TARGET_MISMATCH]");
			expect(await deliver(port, "current", { ...body, ...wrong })).toEqual({ status: "rejected", reason });
		}
		expect(peer.calls).toEqual([]);
		expect(await valid.result(await valid.post(port))).toEqual({ status: "submitted" });
		expect(await valid.result(await valid.post(port))).toMatchObject({ status: "rejected" });
		expect(peer.calls).toEqual([{ text: "intervene", options: { attribution: "user", deliverAs: "steer" } }]);
	} finally { peer.pending.resolve(); }
});

// P29: hold a real authenticated POST inside readiness. A later OK from the old
// session must not submit it, even when the same native ID is current again.
test.each(["switch", "A-B-A", "shutdown", "revoke"] as const)("AH12 %s while waiting invalidates old input but admits a fresh request", async boundary => {
	const checking = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<boolean>();
	const peer = fixture(host => {
		const gate = defineImplementation({
			create: () => ({}),
			inputReadiness: { stage: "role", wait: () => { checking.resolve(); return ready.promise; } },
		});
		const definition = defineExtension({ id: "delivery-check", displayName: "Delivery check" });
		expect(ompAdapter(definition, { implementation: gate })(host.api).bound).toBe(true);
	});
	let current = peer;
	let sessionId = target.sessionId;
	let port = await peer.connect("previous");
	const stale = await sealInput("previous", { ...target, input: "old" });
	const old = stale.post(port).then(stale.result, () => undefined);
	try {
		await checking.promise;
		expect(peer.calls).toEqual([]);
		if (boundary === "shutdown") {
			peer.host.shutdown(peer.ctx);
			current = fixture();
			port = await current.connect("fresh");
		} else if (boundary === "revoke") {
			const notice = peer.host.nextNotification();
			peer.revoke();
			await notice;
			port = await peer.connect("fresh");
		} else {
			for (const id of boundary === "switch" ? ["other"] : ["other", target.sessionId]) {
				sessionId = id;
				port = await peer.transfer(id, "fresh-" + id);
			}
		}
		ready.resolve(true);
		const result = await old;
		if (result) expect(result).toEqual({ status: "rejected", reason: expect.any(String) });
		expect((await stale.post(port)).status).toBe(403);
		const token = boundary === "switch" || boundary === "A-B-A" ? "fresh-" + sessionId : "fresh";
		expect(await deliver(port, token, { ...target, sessionId, input: "new" })).toEqual({ status: "submitted" });
		if (current !== peer) expect(peer.calls).toEqual([]);
		expect(current.calls).toEqual([{ text: "new", options: { attribution: "user", deliverAs: "followUp" } }]);
	} finally {
		ready.resolve(true);
		peer.pending.resolve();
		current.pending.resolve();
	}
});

// A panel revocation can occur without /off, while an ordinary session is still
// preparing input. Even a successful late readiness decision cannot authorize it.
test("AH04 revocation during readiness stops the listener and cancels unsubmitted input", async () => {
	const checking = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<boolean>();
	const peer = fixture(host => {
		const gate = defineImplementation({
			create: () => ({}),
			inputReadiness: { stage: "role", wait: () => { checking.resolve(); return ready.promise; } },
		});
		const definition = defineExtension({ id: "receiver-check", displayName: "Receiver check" });
		expect(ompAdapter(definition, { implementation: gate })(host.api).bound).toBe(true);
	});
	const port = await peer.connect("expires");
	const body = { ...target, input: "old input" };
	const request = await sealInput("expires", body);
	const old = request.post(port).then(request.result, () => undefined);
	try {
		await checking.promise;
		const notice = peer.host.nextNotification();
		peer.revoke();
		await notice;
		ready.resolve(true);
		const result = await old;
		expect(peer.calls).toEqual([]);
		if (result) expect(result).toEqual({ status: "rejected", reason: expect.any(String) });
		await expect(request.post(port)).rejects.toThrow();
	} finally { ready.resolve(true); peer.pending.resolve(); }
});

test("a concurrent readiness wait refuses before submission and explicitly allows a fresh attempt", async () => {
	const checking = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<boolean>();
	const peer = fixture(host => {
		const implementation = defineImplementation({
			create: () => ({}),
			inputReadiness: { stage: "role", wait: () => { checking.resolve(); return ready.promise; } },
		});
		ompAdapter(defineExtension({ id: "input-contention", displayName: "Input contention" }), { implementation })(host.api);
	});
	const port = await peer.connect("busy");
	const first = deliver(port, "busy", { ...target, input: "first" });
	try {
		await checking.promise;
		expect(await deliver(port, "busy", { ...target, input: "second" })).toEqual({
			status: "rejected", reason: expect.stringMatching(/\[READINESS_BUSY\].*role context/), retryable: true,
		});
		expect(peer.calls).toEqual([]);
		ready.resolve(true);
		expect(await first).toEqual({ status: "submitted" });
		expect(await deliver(port, "busy", { ...target, input: "second" })).toEqual({ status: "submitted" });
		expect(peer.calls).toMatchObject([{ text: "first" }, { text: "second" }]);
	} finally { ready.resolve(true); peer.pending.resolve(); await first; }
});

test("AH04 an extension joining during readiness permits a fresh request only on the same connection", async () => {
	const checking = Promise.withResolvers<void>();
	const held = Promise.withResolvers<boolean>();
	const peer = fixture(host => {
		const implementation = defineImplementation({
			create: () => ({}),
			inputReadiness: { stage: "role", wait: () => { checking.resolve(); return held.promise; } },
		});
		ompAdapter(defineExtension({ id: "input-join", displayName: "Input join" }), { implementation })(host.api);
	});
	const port = await peer.connect("private-token");
	const request = deliver(port, "private-token", { ...target, input: "private input" });
	try {
		await checking.promise;
		const late = ompAdapter(defineExtension({ id: "late-binding", displayName: "Late binding" }))(peer.host.api);
		expect(late.bound).toBe(true);
		peer.host.startSession(peer.ctx);
		const result = await request;
		expect(result).toEqual({ status: "rejected", reason: expect.stringMatching(/\[PARTICIPANT_ADDED\].*role context/), retryable: true });
		expect(JSON.stringify(result)).not.toContain("private");
		held.resolve(true);
		expect(peer.calls).toEqual([]);
		expect(await deliver(port, "private-token", { ...target, input: "fresh" })).toEqual({ status: "submitted" });
		expect(peer.calls).toMatchObject([{ text: "fresh" }]);
	} finally { held.resolve(true); peer.pending.resolve(); await request; }
});

test("AH04 a structured Skill reaches the native availability check, never a text fallback", async () => {
	const peer = fixture();
	const port = await peer.connect("skill");
	const input = { name: "missing", args: "--target", instructions: "do not send separately" };
	expect(await deliver(port, "skill", { ...target, input })).toEqual({ status: "rejected", reason: expect.stringContaining("Skill invocation is unavailable") });
	expect(await deliver(port, "skill", { ...target, input, mode: "steer" })).toMatchObject({ status: "rejected", reason: expect.stringContaining("steer") });
	expect(peer.calls).toEqual([]);
});

test("AH04 a native throw after entering the call reports unknown without replay", async () => {
	let calls = 0;
	const peer = fixture(host => {
		host.api.sendUserMessage = () => { calls++; throw new Error("lost after entry"); };
	});
	const port = await peer.connect("throwing");
	expect(await deliver(port, "throwing", { ...target, input: "once" })).toEqual({ status: "unknown" });
	expect(calls).toBe(1);
});

test("AH04 reconnecting the same native identity cannot reuse credentials or pending requests", async () => {
	const peer = fixture();
	const first = await peer.connect("previous");
	const body = { ...target, input: "new input" };
	const stale = await sealInput("previous", body);
	try {
		await peer.command("off");
		await expect(stale.post(first)).rejects.toThrow();
		const current = await peer.connect("next");
		expect((await stale.post(current)).status).toBe(403);
		expect(peer.calls).toEqual([]);
		expect(await deliver(current, "next", body)).toEqual({ status: "submitted" });
		expect(peer.calls).toHaveLength(1);
	} finally { peer.pending.resolve(); }
});

// S3 -> S4: a listener or a 200 alone does not prove the requested native handoff.
test("AH04 a direct request hands off literal text once, without awaiting native completion", async () => {
	const peer = fixture();
	const port = await peer.connect("first");
	expect(port).toBeGreaterThan(0);
	const input = "/skill:literal 中文\n next ";
	try {
		expect(await deliver(port, "first", { ...target, input })).toEqual({ status: "submitted" });
		expect(peer.calls).toEqual([{ text: input, options: { attribution: "user", deliverAs: "followUp" } }]);
	} finally { peer.pending.resolve(); }
});
