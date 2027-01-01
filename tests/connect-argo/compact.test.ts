import { afterEach, expect, test } from "bun:test";
import { setImmediate as nextTask } from "node:timers/promises";
import type { PiExtensionApi, PiExtensionContext } from "../../adapters/pi";
import connectOmp from "../../extensions/connect-argo/harnesses/omp-auto";
import connectPi from "../../extensions/connect-argo/harnesses/pi-auto";
import { boundPiSurface } from "../framework/support/pi-surface-double";
import { sealInput } from "./support/input-peer";
import { ompDouble } from "./support/omp-double";
import { cleanupPanelTest, envelopeOf, registered, setPanelRequestForTest, type WireEnvelope } from "./support/panel-protocol";

afterEach(cleanupPanelTest);

type Options = { mode?: string; onComplete(): void; onError(error: Error): void };
const target = { agentId: "test-agent", sessionId: "current", harness: "omp" };
const idle = { compactStatus: "idle", compactSequence: 0, roundSequence: 0, value: "idle" };

function panel() {
	const reports: WireEnvelope[] = [];
	const connected = Promise.withResolvers<void>();
	let token = "admission";
	setPanelRequestForTest(async (_url, init = {}) => {
		const event = envelopeOf({ init });
		reports.push(event);
		if (event.kind === "compact") connected.resolve();
		return { ok: true, response: Response.json(event.kind === "full" ? registered(1, target.agentId, token) : { outcome: "accepted" }) };
	});
	const registration = () => {
		for (let i = reports.length - 1; i >= 0; i--) {
			if (reports[i].kind === "full") return reports[i].data as { inputPort: number };
		}
		throw new Error("No registration report");
	};
	const port = () => registration().inputPort;
	return {
		connected: connected.promise, reports, registration, port,
		latest: () => reports[reports.length - 1]?.data,
		rotate() { token = "next"; },
		async compact(mode: string, extra = {}) {
			const packet = await sealInput(token, { ...target, mode, ...extra });
			return packet.result(await packet.post(port(), {}, "/compact"));
		},
	};
}

async function omp(compact: (options: Options) => Promise<void>) {
	const peer = panel();
	const host = ompDouble();
	const inputs: string[] = [];
	host.api.sendUserMessage = async text => { inputs.push(text); };
	connectOmp(host.api);
	const ctx = Object.assign(host.context({ sessionId: target.sessionId, cwd: process.cwd() }), { compact });
	host.startSession(ctx);
	await peer.connected;
	await nextTask();
	return { ...peer, ctx, host, inputs };
}

async function pi(compact: (options: Options) => void) {
	const peer = panel();
	const host = boundPiSurface();
	const api = Object.create(host.api) as PiExtensionApi;
	type Listener = (event: unknown, ctx: PiExtensionContext) => unknown;
	const listeners = new Map<string, Listener[]>();
	const on = host.api.on as (event: string, listener: Listener) => () => void;
	api.on = ((event: string, listener: Listener) => {
		const handlers = listeners.get(event) ?? [];
		handlers.push(listener);
		listeners.set(event, handlers);
		return on(event, (delivery, ctx) => listener(delivery, Object.assign(ctx, { cwd: process.cwd(), compact })));
	}) as PiExtensionApi["on"];
	connectPi(api);
	const session = { sessionId: target.sessionId, idle: true, pending: false };
	await host.sessionStarts(session, "startup");
	await peer.connected;
	await nextTask();
	return {
		...peer, session,
		async emit(type: string, data = {}) {
			for (const handler of listeners.get(type) ?? []) await handler({ type, ...data }, host.contextOf(session));
			await nextTask();
		},
		close: () => host.sessionShutsDown(session, "quit"),
	};
}

test("Pi default starts without instructions, rejects overlap and counts lifecycle plus late callbacks once", async () => {
	const calls: Options[] = [];
	const peer = await pi(options => { calls.push(options); });
	try {
		expect(peer.registration()).toMatchObject({ ...idle, compactModes: ["default"] });
		const piTarget = { harness: "pi" };
		expect(await peer.compact("soft", piTarget)).toMatchObject({ status: "rejected" });
		expect(await peer.compact("default", piTarget)).toEqual({ status: "submitted" });
		expect(Object.keys(calls[0]!).sort()).toEqual(["onComplete", "onError"]);
		await peer.emit("session_before_compact", { reason: "manual" });
		expect(peer.latest()).toMatchObject({ ...idle, compactStatus: "compacting" });
		expect(await peer.compact("default", piTarget)).toMatchObject({ status: "rejected" });
		expect(calls).toHaveLength(1);
		await peer.emit("session_compact", { reason: "manual" });
		expect(peer.latest()).toMatchObject({ ...idle, compactSequence: 1 });
		await peer.emit("session_before_compact", { reason: "threshold" });
		calls[0]!.onComplete();
		await nextTask();
		expect(peer.latest()).toMatchObject({ ...idle, compactStatus: "compacting", compactSequence: 1 });
		await peer.emit("session_compact_failed", { reason: "threshold", aborted: true });
		expect(peer.latest()).toMatchObject({ ...idle, compactSequence: 2 });
		await peer.emit("session_compact", { reason: "overflow" });
		await peer.emit("session_before_tree");
		await peer.emit("session_tree");
		expect(peer.latest()).toMatchObject({ ...idle, compactSequence: 3 });
		await peer.emit("session_compact_failed", { reason: "manual", aborted: false });
		expect(peer.latest()).toMatchObject({ ...idle, compactSequence: 4 });
	} finally { await peer.close(); }
});

test("Pi checks live activity and completes cancellation or failure before its callback", async () => {
	const calls: Options[] = [];
	const peer = await pi(options => { calls.push(options); });
	const piTarget = { harness: "pi" };
	try {
		peer.session.pending = true;
		expect(await peer.compact("default", piTarget)).toMatchObject({ status: "rejected" });
		peer.session.pending = false;
		peer.session.idle = false;
		expect(await peer.compact("default", piTarget)).toMatchObject({ status: "rejected" });
		peer.session.idle = true;
		expect(calls).toEqual([]);
		for (const aborted of [true, false]) {
			expect(await peer.compact("default", piTarget)).toEqual({ status: "submitted" });
			await peer.emit("session_before_compact", { reason: "manual" });
			await peer.emit("session_compact_failed", { reason: "manual", aborted });
			calls[calls.length - 1].onError(new Error("private"));
			await nextTask();
			expect(peer.latest()).toMatchObject({ ...idle, compactSequence: aborted ? 1 : 2 });
		}
	} finally { await peer.close(); }
});

test("Pi reports preparation rejection without a start", async () => {
	const peer = await pi(options => options.onError(new Error("Nothing to compact (session too small)")));
	try {
		expect(await peer.compact("default", { harness: "pi" })).toEqual({ status: "rejected", reason: "Nothing to compact (session too small)" });
		expect(peer.latest()).toMatchObject({ ...idle, compactSequence: 1 });
		for (const report of peer.reports) expect(report.data).toMatchObject({ compactStatus: "idle" });
	} finally { await peer.close(); }
});

test.each(["soft", "snapcompact"])("OMP %s acknowledgement precedes completion and never sends input", async mode => {
	const pending = Promise.withResolvers<void>();
	const calls: Options[] = [];
	const peer = await omp(options => { calls.push(options); return pending.promise; });
	try {
		expect(peer.registration()).toMatchObject({ ...idle, compactModes: ["soft", "snapcompact"] });
		expect(await peer.compact(mode)).toEqual({ status: "submitted" });
		expect(calls.map(c => c.mode)).toEqual([mode]);
		expect(peer.latest()).toMatchObject({ ...idle, compactStatus: "compacting" });
		peer.host.timers[0]!.callback();
		await nextTask();
		expect(peer.latest()).toMatchObject({ ...idle, compactStatus: "compacting" });
		expect(await peer.compact(mode)).toMatchObject({ status: "rejected" });
		peer.host.contextEvent("session_compact", peer.ctx);
		calls[0]!.onComplete();
		expect(await peer.compact(mode)).toMatchObject({ status: "rejected" });
		pending.resolve();
		await nextTask();
		expect(peer.latest()).toMatchObject({ ...idle, compactSequence: 1 });
		expect(calls).toHaveLength(1);
		expect(peer.inputs).toEqual([]);
	} finally { pending.resolve(); }
});

test("OMP observes auto compaction independently of rounds and ignores unpaired manual preparation", async () => {
	const { host, ctx, latest, compact } = await omp(async () => { throw new Error("Unexpected invocation"); });
	host.contextEvent("session_before_compact", ctx);
	await nextTask();
	expect(latest()).toMatchObject(idle);
	host.contextEvent("session_compact", ctx);
	await nextTask();
	expect(latest()).toMatchObject({ ...idle, compactSequence: 1 });
	host.startRun(ctx);
	host.contextEvent("auto_compaction_start", ctx);
	await nextTask();
	const working = { value: "working", roundSequence: 1 };
	expect(latest()).toMatchObject({ ...working, compactStatus: "compacting", compactSequence: 1 });
	expect(await compact("soft")).toMatchObject({ status: "rejected" });
	host.contextEvent("session_compact", ctx);
	host.contextEvent("auto_compaction_end", ctx);
	await nextTask();
	expect(latest()).toMatchObject({ ...working, compactStatus: "idle", compactSequence: 2 });
	host.contextEvent("auto_compaction_start", ctx);
	host.contextEvent("auto_compaction_end", ctx);
	await nextTask();
	expect(latest()).toMatchObject({ ...working, compactStatus: "idle", compactSequence: 3 });
});

test("OMP rejects changed native identity, activity, queued input and an existing native compaction at dispatch", async () => {
	const calls: Options[] = [];
	const { host, ctx, compact } = await omp(async options => { calls.push(options); });
	const active = { sessionManager: ctx.sessionManager, isCompacting: true, isBackgroundCompacting: false };
	host.agents.set(ctx.agent.id, { id: ctx.agent.id, kind: "main", session: active });
	expect(await compact("soft")).toMatchObject({ status: "rejected", reason: expect.stringMatching(/compact/i) });
	active.isCompacting = false;
	active.isBackgroundCompacting = true;
	expect(await compact("soft")).toMatchObject({ status: "rejected", reason: expect.stringMatching(/compact/i) });
	active.isBackgroundCompacting = false;
	Object.assign(ctx, { isIdle: () => false });
	expect(await compact("soft")).toMatchObject({ status: "rejected", reason: expect.stringMatching(/busy|working/i) });
	Object.assign(ctx, { isIdle: () => true, hasPendingMessages: () => true });
	expect(await compact("soft")).toMatchObject({ status: "rejected", reason: expect.stringMatching(/pending|queued/i) });
	Object.assign(ctx, { hasPendingMessages: () => false });
	Object.assign(ctx.sessionManager, { getSessionId: () => "moved" });
	expect(await compact("soft")).toMatchObject({ status: "rejected", reason: expect.stringMatching(/session/i) });
	Object.assign(ctx.sessionManager, { getSessionId: () => target.sessionId });
	expect(calls).toEqual([]);
	expect(await compact("soft")).toEqual({ status: "submitted" });
	expect(calls.map(c => c.mode)).toEqual(["soft"]);
});

test("Compact requires its own exact encrypted request and consumes a valid nonce once across the admission", async () => {
	const calls: Options[] = [];
	const peer = await omp(async options => { calls.push(options); });
	const body = { ...target, mode: "snapcompact" };
	const request = await sealInput("admission", body);
	const wrong = await sealInput("stale", body);
	const port = peer.port();
	expect((await wrong.post(port, {}, "/compact")).status).toBe(403);
	expect((await request.post(port, { origin: "https://example.org" }, "/compact")).status).toBe(403);
	for (const override of [{ agentId: "elsewhere" }, { sessionId: "moved" }, { harness: "pi" }, { mode: "default" }, { mode: "steer" }, { input: "/compact" }, { instructions: "do not send" }]) {
		expect(await peer.compact("soft", override)).toMatchObject({ status: "rejected" });
	}
	expect(calls).toEqual([]);
	expect(await request.result(await request.post(port, {}, "/compact"))).toEqual({ status: "submitted" });
	expect(await request.result(await request.post(port, {}, "/compact"))).toMatchObject({ status: "rejected", reason: expect.stringMatching(/repeat/i) });
	expect(await request.result(await request.post(port))).toMatchObject({ status: "rejected", reason: expect.stringMatching(/repeat/i) });
	expect(await peer.compact("snapcompact")).toEqual({ status: "submitted" });
	expect(calls.map(c => c.mode)).toEqual(["snapcompact", "snapcompact"]);
	expect(peer.latest()).toMatchObject({ ...idle, compactSequence: 2 });
	expect(peer.inputs).toEqual([]);
});

test("OMP failure, cancellation and resolution without a callback unlock exactly once without fallback", async () => {
	const pending = Promise.withResolvers<void>();
	const calls: Options[] = [];
	const peer = await omp(options => {
		calls.push(options);
		switch (calls.length) {
			case 1: return pending.promise;
			case 2: throw new Error("private admission and prompt");
			case 3: options.onError(new Error("snapcompact needs a vision-capable model (private model)")); break;
			case 4: return Promise.reject(new Error("Compaction already in progress"));
			case 5: return Promise.reject(new Error("private path, credential and prompt"));
		}
		return Promise.resolve();
	});
	expect(await peer.compact("snapcompact")).toEqual({ status: "submitted" });
	calls[0]!.onError(new Error("cancelled"));
	pending.reject(new Error("cancelled"));
	await nextTask();
	expect(peer.latest()).toMatchObject({ ...idle, compactSequence: 1 });
	expect(await peer.compact("snapcompact")).toEqual({ status: "unknown" });
	expect(await peer.compact("snapcompact")).toEqual({ status: "rejected", reason: "snapcompact needs a vision-capable model" });
	expect(await peer.compact("snapcompact")).toEqual({ status: "rejected", reason: "Compaction already in progress" });
	expect(await peer.compact("snapcompact")).toEqual({ status: "unknown" });
	expect(await peer.compact("snapcompact")).toEqual({ status: "submitted" });
	expect(peer.latest()).toMatchObject({ ...idle, compactSequence: 6 });
	expect(calls.map(c => c.mode)).toEqual(Array(6).fill("snapcompact"));
	expect(peer.inputs).toEqual([]);
});

test("old OMP callbacks and promise settlements cannot end a new admission's Compact for the same session", async () => {
	const pending = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const calls: Options[] = [];
	const peer = await omp(options => { calls.push(options); return pending[calls.length - 1]!.promise; });
	const command = async (args: string) => {
		const notice = peer.host.nextNotification();
		peer.host.run("connect-argo", args, peer.ctx);
		await notice;
	};
	try {
		expect(await peer.compact("soft")).toEqual({ status: "submitted" });
		await command("off");
		peer.rotate();
		await command("");
		expect(peer.registration()).toMatchObject(idle);
		expect(await peer.compact("snapcompact")).toEqual({ status: "submitted" });
		calls[0]!.onComplete();
		pending[0]!.resolve();
		peer.host.timers[peer.host.timers.length - 1].callback();
		await nextTask();
		expect(peer.latest()).toMatchObject({ ...idle, compactStatus: "compacting" });
		pending[1]!.resolve();
		await nextTask();
		expect(peer.latest()).toMatchObject({ ...idle, compactSequence: 1 });
	} finally { for (const call of pending) call.resolve(); }
});
