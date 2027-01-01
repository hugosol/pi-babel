import { afterEach, expect, test } from "bun:test";
import { setImmediate as nextTask } from "node:timers/promises";
import type { PiExtensionApi, PiExtensionContext } from "../../adapters/pi";
import connectOmp from "../../extensions/connect-argo/harnesses/omp-auto";
import connectPi from "../../extensions/connect-argo/harnesses/pi-auto";
import { boundPiSurface } from "../framework/support/pi-surface-double";
import { ompDouble } from "./support/omp-double";
import { cleanupPanelTest, envelopeOf, registered, setPanelRequestForTest, type WireEnvelope } from "./support/panel-protocol";

afterEach(cleanupPanelTest);

function panel() {
	const events: WireEnvelope[] = [];
	const connected = Promise.withResolvers<void>();
	setPanelRequestForTest(async (_url, init = {}) => {
		const event = envelopeOf({ init });
		events.push(event);
		if (event.kind === "compact") connected.resolve();
		return { ok: true, response: Response.json(event.kind === "full" ? registered() : { outcome: "accepted" }) };
	});
	const current = () => {
		const data = events[events.length - 1]?.data;
		if (!data || typeof data !== "object" || !("contextUsage" in data)) throw new Error("No context reading in report");
		return data.contextUsage;
	};
	return { events, connected: connected.promise, current };
}

test("Pi reports native counts without estimating or retaining the pre-compaction reading", async () => {
	const { events, connected, current } = panel();
	const host = boundPiSurface();
	const api = Object.create(host.api) as PiExtensionApi;
	type Listener = (event: unknown, ctx: PiExtensionContext) => unknown;
	const listeners = new Map<string, Listener[]>();
	const on = host.api.on as (event: string, listener: Listener) => () => void;
	api.on = ((event: string, listener: Listener) => {
		const handlers = listeners.get(event) ?? [];
		handlers.push(listener);
		listeners.set(event, handlers);
		return on(event, (delivery, ctx) => listener(delivery, Object.assign(ctx, { cwd: process.cwd() })));
	}) as PiExtensionApi["on"];
	connectPi(api);
	const native = { sessionId: "pi-context", idle: true, pending: false, context: { tokens: 0, contextWindow: 32000, percent: 42 } };
	await host.sessionStarts(native, "startup");
	try {
		await connected;
		expect(events[0]?.data).toMatchObject({ contextUsage: { tokens: 0, contextWindow: 32000 } });
		const emit = async (type: string, tokens: number | null, contextWindow: number, provider?: string) => {
			const ctx = Object.assign(host.contextOf(native), {
				hasUI: false, getContextUsage: () => ({ tokens, contextWindow, percent: 42 }),
				...(provider && { model: { provider } }),
			});
			for (const handle of listeners.get(type) ?? []) await handle({ type, message: { role: "user" } }, ctx);
			await nextTask();
			expect(current()).toEqual(tokens === null ? null : { tokens, contextWindow, ...(provider && { provider }) });
		};
		await emit("message_end", 800, 32000);
		await emit("turn_end", 850, 32000);
		await emit("agent_end", 870, 32000);
		await emit("session_compact", null, 32000);
		await emit("agent_settled", 120, 32000);
		await emit("model_select", 120, 128000, "openai-codex");
		await emit("model_select", 120, 128000, "deepseek");
		await emit("model_select", 120, 128000);
	} finally {
		await host.sessionShutsDown(native, "quit");
	}
});

test("OMP reports changes from the active native session, including the SDK model switch", async () => {
	const { events, connected, current } = panel();
	const host = ompDouble();
	const native = { sessionId: "omp-context", cwd: process.cwd() };
	let usage = { tokens: 1234, contextWindow: 8000 };
	const ctx = Object.assign(host.context(native), { getContextUsage: () => usage });
	const listeners = new Set<(event: { type: string }) => void>();
	host.agents.set(ctx.agent.id, { id: ctx.agent.id, kind: "main", session: {
		sessionManager: ctx.sessionManager,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	} });
	connectOmp(host.api);
	host.startSession(ctx);
	await connected;
	await nextTask();
	expect(events[0]?.data).toMatchObject({ contextUsage: { tokens: 1234, contextWindow: 8000 } });
	const before = events.length;
	host.contextEvent("message_end", ctx);
	expect(events).toHaveLength(before);
	Object.assign(ctx, { model: { provider: "deepseek" } });
	for (const listener of listeners) listener({ type: "model_changed" });
	await nextTask();
	expect(current()).toEqual({ tokens: 1234, contextWindow: 8000, provider: "deepseek" });
	Object.assign(ctx, { model: undefined });
	usage = { tokens: 1234, contextWindow: 16000 };
	for (const listener of listeners) listener({ type: "model_changed" });
	await nextTask();
	expect(current()).toEqual({ tokens: 1234, contextWindow: 16000 });
	usage = { tokens: 1350, contextWindow: 16000 };
	host.contextEvent("message_end", ctx);
	await nextTask();
	expect(current()).toEqual({ tokens: 1350, contextWindow: 16000 });
	usage = { tokens: 1380, contextWindow: 16000 };
	host.contextEvent("turn_end", ctx);
	await nextTask();
	expect(current()).toEqual({ tokens: 1380, contextWindow: 16000 });
	usage = { tokens: 1420, contextWindow: 16000 };
	await host.settleRun(ctx, { willContinue: true });
	expect(current()).toEqual({ tokens: 1420, contextWindow: 16000 });
	usage = { tokens: 200, contextWindow: 16000 };
	host.contextEvent("session_compact", ctx);
	await nextTask();
	expect(current()).toEqual({ tokens: 200, contextWindow: 16000 });
	usage = { tokens: 150, contextWindow: 16000 };
	host.contextEvent("auto_compaction_end", ctx);
	await nextTask();
	expect(current()).toEqual({ tokens: 150, contextWindow: 16000 });

	const moved = host.nextNotification();
	const replacement = host.context({ ...native, sessionId: "omp-next" });
	host.switchSession(replacement, "new");
	await moved;
	await nextTask();
	expect(current()).toBeNull();
	expect(listeners.size).toBe(0);
	const count = events.length;
	host.contextEvent("message_end", ctx);
	expect(events).toHaveLength(count);
	const disconnected = host.nextNotification();
	host.run("connect-argo", "off", replacement);
	await disconnected;
	host.contextEvent("turn_end", Object.assign(replacement, { getContextUsage: () => usage }));
	await nextTask();
	expect(events[events.length - 1]?.kind).toBe("unregister");
});

test("unavailable and invalid host readings clear usage without breaking the heartbeat", async () => {
	const { events, connected } = panel();
	const host = ompDouble();
	connectOmp(host.api);
	const ctx = host.context({ sessionId: "unknown-context", cwd: process.cwd() });
	host.startSession(ctx);
	await connected;
	expect(events[0]?.data).toMatchObject({ contextUsage: null });
	for (const read of [
		() => undefined,
		() => ({ tokens: 12 }),
		() => ({ tokens: 12, contextWindow: 0 }),
		() => ({ tokens: -1, contextWindow: 1000 }),
		() => ({ tokens: 1.5, contextWindow: 1000 }),
		() => { throw new Error("no live context"); },
	]) {
		Object.assign(ctx, { getContextUsage: () => ({ tokens: 1200, contextWindow: 1000 }) });
		host.contextEvent("message_end", ctx);
		await nextTask();
		expect(events[events.length - 1]?.data).toMatchObject({ contextUsage: { tokens: 1200, contextWindow: 1000 } });
		Object.assign(ctx, { getContextUsage: read });
		host.contextEvent("turn_end", ctx);
		await nextTask();
		expect(events[events.length - 1]?.data).toMatchObject({ contextUsage: null });
	}
	expect(host.timers).toHaveLength(1);
	const count = events.length;
	host.timers[0]!.callback();
	await nextTask();
	expect(events[count]?.data).toMatchObject({ contextUsage: null });
	host.shutdown(ctx);
});
