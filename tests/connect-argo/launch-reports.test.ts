import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { setImmediate as nextTask } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import connectArgo from "../../entrypoints/omp/connect-argo";
import type { HttpRequestResult } from "../../framework/interface/general/http";
import { ControlledClock } from "./support/controlled-clock";
import { ompDouble } from "./support/omp-double";
import { cleanupPanelTest, registered, setPanelRequestForTest } from "./support/panel-protocol";

afterEach(cleanupPanelTest);
afterEach(() => jest.useRealTimers());

const accepted = () => ({ ok: true as const, response: Response.json({ outcome: "accepted" }) });
const receipt = () => ({ ok: true as const, response: Response.json(registered()) });
const dropped = (): HttpRequestResult => ({ ok: false, failure: { kind: "timeout", error: new Error("private transport detail") } });

type Report = { kind: string; sessionId?: string; agentId?: string; data: { timestamp: number; ready: boolean; inputPort?: number; value: string; roundSequence: number; compactStatus: "idle" | "compacting"; compactSequence: number; contextUsage: { tokens: number; contextWindow: number } | null } };
function managed(id: string, answer: (event: Report, index: number) => HttpRequestResult | Promise<HttpRequestResult>) {
	const clock = new ControlledClock();
	const host = ompDouble({ timers: { kind: "controlled", clock } });
	const previous = [process.env.PI_ARGONAUTS_LAUNCH_ID, process.env.PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT];
	try {
		process.env.PI_ARGONAUTS_LAUNCH_ID = id;
		process.env.PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT = fileURLToPath(new URL("../../entrypoints/omp/connect-argo.ts", import.meta.url));
		connectArgo(host.api);
	} finally {
		if (previous[0] === undefined) delete process.env.PI_ARGONAUTS_LAUNCH_ID;
		else process.env.PI_ARGONAUTS_LAUNCH_ID = previous[0];
		if (previous[1] === undefined) delete process.env.PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT;
		else process.env.PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT = previous[1];
	}
	const ctx = { ...host.context({ sessionId: id, cwd: process.cwd() }), mode: "tui" as const };
	const events: Report[] = [];
	const budgets: (number | undefined)[] = [];
	const authenticated: boolean[] = [];
	const first = Promise.withResolvers<void>();
	setPanelRequestForTest(async (_url, options = {}) => {
		const event: Report = JSON.parse(options.body!);
		if (event.kind === "launch_ended" || event.kind === "unregister") return accepted();
		budgets.push(options.timeoutMs);
		const headers = new Headers(options.headers);
		authenticated.push(headers.get("authorization") === "Bearer test-token" && headers.get("x-argo-agent-id") === event.agentId);
		events.push(event);
		first.resolve();
		return answer(event, events.length);
	});
	host.startSession(ctx);
	return { host, ctx, events, budgets, authenticated, clock, first: first.promise };
}

test("a dropped full report retries the latest snapshot, then proves the issued credential", async () => {
	const peer = managed("dropped-full", (event, n) => n === 1 ? dropped() : event.sessionId ? receipt() : accepted());
	try {
		await peer.first;
		await nextTask();
		expect(peer.events[0]).toMatchObject({ kind: "report", sessionId: "dropped-full", data: {
			launch: { launchId: "dropped-full" }, harness: "omp", pid: process.pid, inputPort: expect.any(Number), value: "idle", roundSequence: 0,
		} });
		peer.host.startRun(peer.ctx);
		await peer.clock.advanceBy(499);
		expect(peer.events).toHaveLength(1);
		await peer.clock.advanceBy(1);
		expect(peer.events[1]).toMatchObject({ sessionId: "dropped-full", data: { retryCount: 1, lastError: "timeout", value: "working", roundSequence: 1, inputPort: peer.events[0]!.data.inputPort } });
		expect(peer.events[2]).toMatchObject({ kind: "report", agentId: "test-agent", data: { value: "working", roundSequence: 1 } });
		expect(peer.budgets).toEqual([3000, 3000, 3000]);
		expect(peer.authenticated).toEqual([false, false, true]);
		expect(JSON.stringify(peer.events)).not.toContain("private transport detail");
		for (const [i, event] of peer.events.entries()) expect(event.data.timestamp).toBeGreaterThanOrEqual(peer.events[i - 1]?.data.timestamp ?? 0);
	} finally { peer.host.shutdown(peer.ctx); }
});

test("early session readiness survives a held full response and an unchanged clock tick", async () => {
	jest.useFakeTimers();
	const time = spyOn(performance, "now").mockReturnValue(120);
	const pending = Promise.withResolvers<HttpRequestResult>();
	const peer = managed("early-ready", e => e.sessionId ? pending.promise : accepted());
	try {
		jest.advanceTimersByTime(10);
		await peer.first;
		expect(peer.events[0]).toMatchObject({ sessionId: "early-ready", data: { ready: true } });
		peer.host.startRun(peer.ctx);
		await nextTask();
		expect(peer.events).toHaveLength(1);
		pending.resolve(receipt());
		await nextTask();
		expect(peer.events[1]).toMatchObject({ agentId: "test-agent", data: { ready: true, value: "working", roundSequence: 1 } });
		expect(peer.events[1]!.data.timestamp).toBeGreaterThan(peer.events[0]!.data.timestamp);
	} finally { time.mockRestore(); pending.resolve(receipt()); peer.host.shutdown(peer.ctx); }
});

test("delayed ready and round changes wait for the in-flight compact and coalesce", async () => {
	jest.useFakeTimers();
	const pending = Promise.withResolvers<HttpRequestResult>();
	const peer = managed("late-ready", (e, n) => e.sessionId ? receipt() : n === 2 ? pending.promise : accepted());
	try {
		await peer.first;
		await nextTask();
		expect(peer.events.map(event => [event.kind, event.data.ready])).toEqual([["report", false], ["report", false]]);
		jest.advanceTimersByTime(10);
		peer.host.startRun(peer.ctx);
		await peer.clock.advanceBy(10_000);
		expect(peer.events).toHaveLength(2);
		pending.resolve(accepted());
		await nextTask();
		expect(peer.events.slice(2)).toEqual([{ kind: "report", agentId: "test-agent", data: { ready: true, value: "working", roundSequence: 1, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null } }]);
		await peer.clock.advanceBy(10_000);
		expect(peer.events[3]?.data.ready).toBe(true);
		expect(peer.budgets[3]).toBe(1000);
	} finally { pending.resolve(accepted()); peer.host.shutdown(peer.ctx); }
});

test("ready alone publishes immediately, and a 2xx without accepted is not confirmation", async () => {
	jest.useFakeTimers();
	const peer = managed("ready-only", (event, n) => {
		if (event.sessionId) return receipt();
		if (n === 3) return { ok: true, response: Response.json({ outcome: "other" }) };
		return accepted();
	});
	try {
		await peer.first;
		await nextTask();
		expect(peer.events.map(e => e.data.ready)).toEqual([false, false]);
		jest.advanceTimersByTime(10);
		await nextTask();
		expect(peer.events[2]).toMatchObject({ agentId: "test-agent", data: { ready: true, roundSequence: 0 } });
		await peer.clock.advanceBy(499);
		expect(peer.events).toHaveLength(3);
		await peer.clock.advanceBy(1);
		expect(peer.events[3]).toMatchObject({ agentId: "test-agent", data: { ready: true, retryCount: 1, lastError: "invalid-receipt" } });
		await peer.clock.advanceBy(500);
		expect(peer.events).toHaveLength(4);
	} finally { peer.host.shutdown(peer.ctx); }
});

test("compact retry keeps the credential and retires with its owner", async () => {
	const peer = managed("compact-retry", e => {
		if (e.sessionId === "replacement") return { ok: true, response: Response.json(registered(1, "replacement-agent")) };
		if (e.agentId === "replacement-agent") return accepted();
		return e.sessionId ? receipt() : dropped();
	});
	try {
		await peer.first;
		await nextTask();
		expect(peer.events[1]?.agentId).toBe("test-agent");
		await peer.clock.advanceBy(500);
		expect(peer.events[2]).toMatchObject({ agentId: "test-agent", data: { retryCount: 1, lastError: "timeout" } });
		expect(peer.authenticated).toEqual([false, true, true]);
		peer.host.switchSession(peer.host.context({ sessionId: "replacement", cwd: process.cwd() }), "new");
		await nextTask();
		await peer.clock.advanceBy(30_000);
		expect(peer.events.filter(e => e.agentId === "test-agent")).toHaveLength(2);
		expect(peer.events.filter(e => e.agentId === "replacement-agent")).toHaveLength(4);
		expect(peer.events[3]).toMatchObject({ sessionId: "replacement" });
		expect(peer.events[3]?.data).not.toHaveProperty("launch");
	} finally { peer.host.shutdown(peer.ctx); }
});

test("a duplicate after a lost receipt never recovers credentials from public identity", async () => {
	const peer = managed("lost-receipt", (_event, n) => n === 1 ? dropped() : { ok: true, response: Response.json({ code: "session-occupied" }, { status: 409 }) });
	try {
		await peer.first;
		await nextTask();
		await peer.clock.advanceBy(31_000);
		expect(peer.events.map(e => [e.kind, e.sessionId])).toEqual([["report", "lost-receipt"], ["report", "lost-receipt"]]);
		expect(peer.authenticated).toEqual([false, false]);
		expect(peer.host.notifications).toHaveLength(1);
	} finally { peer.host.shutdown(peer.ctx); }
});

test("the startup deadline bounds both the final request and further retries", async () => {
	let now = 0;
	const time = spyOn(performance, "now").mockImplementation(() => now);
	const peer = managed("expired-startup", (event, n) => n <= 2 ? dropped() : event.sessionId ? receipt() : accepted());
	try {
		await peer.first;
		await nextTask();
		now = 29_900;
		await peer.clock.advanceBy(500);
		now = 30_000;
		await peer.clock.advanceBy(60_000);
		expect(peer.budgets).toEqual([3000, 100]);
		const notice = peer.host.nextNotification();
		peer.host.run("connect-argo", "", peer.ctx);
		await notice;
		expect(peer.events.slice(2)).toMatchObject([
			{ sessionId: "expired-startup", data: { launch: { launchId: "expired-startup" } } },
			{ agentId: "test-agent" },
		]);
	} finally { time.mockRestore(); peer.host.shutdown(peer.ctx); }
});
