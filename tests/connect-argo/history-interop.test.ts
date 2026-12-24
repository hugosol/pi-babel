import { afterEach, expect, test } from "bun:test";
import type { PiExtensionContext } from "../../adapters/pi";
import connectArgo from "../../extensions/connect-argo/harnesses/omp";
import connectArgoPi from "../../extensions/connect-argo/harnesses/pi";
import { request, type HttpRequestResult } from "../../framework/interface/general/http";
import { boundPiSurface } from "../framework/support/pi-surface-double";
import { ControlledClock } from "./support/controlled-clock";
import { isUpsertData, startPiArgonauts } from "./support/pi-argonauts";
import { ompDouble } from "./support/omp-double";
import { cleanupPanelTest, envelopeOf, setPanelRequestForTest } from "./support/panel-protocol";

afterEach(cleanupPanelTest);

// Refused persistence cannot start heartbeats. Explicit recovery and reconnect use one record.
test("actual OMP connect recovers from storage refusal and reconnects the same history", async () => {
	const panel = await startPiArgonauts();
	try {
		const clock = new ControlledClock();
		const double = ompDouble({ timers: { kind: "controlled", clock } });
		connectArgo(double.api);
		const kinds: string[] = [];
		const pending = new Set<Promise<HttpRequestResult>>();
		setPanelRequestForTest((url, options = {}) => {
			kinds.push(envelopeOf({ url, init: options }).kind);
			const sending = request(`${panel.endpoint}${new URL(url).pathname}`, options).then(async result => {
				if (result.ok) await result.response.clone().text();
				return result;
			});
			pending.add(sending);
			void sending.finally(() => pending.delete(sending));
			return sending;
		});
		const sessionId = "actual-connect-history-id";
		const cwd = "C:/literal/interop";
		const sessionName = "Original native";
		const working = double.context({ sessionId, cwd, sessionName, idle: false });
		const idle = double.context({ sessionId, cwd, sessionName, idle: true });
		Object.assign(working.sessionManager, { getHeader: () => ({ type: "session", id: sessionId }) });
		double.startSession(working);
		const settle = async () => {
			for (let i = 0; i < 20; i++) await Promise.all([...pending]);
		};
		const runCommand = async (args: string) => {
			const announced = double.nextNotification();
			double.run("connect-argo", args, working);
			const message = await announced;
			await settle();
			return message;
		};
		const monitorWorkingAgent = async () => {
			const views = await panel.snapshot();
			const [view] = views;
			if (!view?.agentId) throw new Error("panel omitted the admitted Agent from its snapshot");
			expect(views).toEqual([expect.objectContaining({ sessionId, online: true, state: "working" })]);
			const response = await fetch(`${panel.endpoint}/api/shutdown/monitor`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ agentId: view.agentId, selected: true }),
			});
			expect(response.status).toBe(200);
			return view.agentId;
		};
		const completeMonitoredRun = async () => {
			const beforeCompletion = panel.frames.length;
			double.startRun(working);
			await settle();
			await double.settleRun(idle);
			await settle();
			const countdown = await panel.waitFor(frame => {
				if (panel.frames.indexOf(frame) < beforeCompletion || frame.event !== "shutdown") return false;
				const data = frame.data as { shutdown?: { phase?: string } } | null;
				return data?.shutdown?.phase === "counting-down";
			}, "the current Agent's completion countdown", 5_000);
			expect(countdown.data).toMatchObject({ shutdown: { phase: "counting-down", monitoredAgentIds: [] } });
			expect(await fetch(`${panel.endpoint}/api/shutdown/cancel`, { method: "POST" }).then(r => r.status)).toBe(200);
		};

		// Never request shutdown monitoring against a real power-off backend.
		expect(panel.diagnostics.join("\n")).toContain("安全壳");
		await panel.withHistoryInsertBlocked(async () => {
			expect(await runCommand("")).toMatch(/保存失败，未接入/);
			expect(double.notificationLevels).toEqual(["error"]);
			expect(await panel.snapshot()).toEqual([]);
		});
		await clock.advanceBy(10_000);
		expect(kinds).toEqual(["register"]);
		expect(await runCommand("")).toContain("已接入");
		const firstAgent = await monitorWorkingAgent();
		await completeMonitoredRun();

		expect(await runCommand("off")).toBe("已断开 Pi-Argonauts 面板");
		const removal = await panel.waitFor(frame => frame.event === "remove", "the first Agent's removal", 5_000);
		expect(removal.data).toEqual({ agentId: firstAgent, harness: "omp", sessionId });
		expect(await panel.snapshot()).toEqual([]);
		expect(await runCommand("")).toBe("已接入 Pi-Argonauts 面板（当前 1 个在线会话）");
		expect(double.notificationLevels).toEqual(["error", "info", "info", "info"]);
		const secondAgent = await monitorWorkingAgent();
		expect(secondAgent).toBe(firstAgent);
		const saved = await fetch(`${panel.endpoint}/api/agents/history`).then(r => r.json());
		expect(saved.sessions).toHaveLength(1);
		expect(saved.sessions[0]).toMatchObject({ agentId: secondAgent, records: [{ sessionId, harness: "omp", sessionName, cwd }] });
		for (const name of ["Renamed while connected", undefined, "Named again"]) {
			Object.assign(working.sessionManager, { getSessionName: () => name });
			await clock.advanceBy(10_000);
			await settle();
			const displayName = name ?? sessionId;
			expect(await panel.snapshot()).toEqual([expect.objectContaining({ sessionId, displayName })]);
			const history = await fetch(`${panel.endpoint}/api/agents/history`).then(r => r.json());
			expect(history.sessions[0]).toMatchObject({ title: displayName, records: [{ sessionId, displayName, sessionName: name ?? null }] });
		}
		await completeMonitoredRun();
		expect(double.timers.filter(timer => !timer.cancelled)).toHaveLength(1);
		await runCommand("off");
	} finally {
		await panel.stop();
	}
}, 30_000);

// The Pi UI distinguishes an actual storage refusal from a healthy admission.
test("actual Pi connect refuses admission until history storage is restored", async () => {
	const panel = await startPiArgonauts();
	try {
		const surface = boundPiSurface();
		connectArgoPi(surface.api);
		setPanelRequestForTest((url, options = {}) => {
			envelopeOf({ url, init: options });
			return request(`${panel.endpoint}${new URL(url).pathname}`, options);
		});
		const sessionId = "actual-pi-history-id";
		const refused = Promise.withResolvers<{ message: string; level: string }>();
		const native = { sessionId, name: "Pi original", header: { type: "session" as const, id: sessionId }, idle: true, pending: false };
		await surface.sessionStarts(native, "startup");
		const ctx = {
			cwd: "C:/literal/pi", hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
			sessionManager: surface.contextOf(native).sessionManager,
			ui: { notify: (message: string, level: string) => refused.resolve({ message, level }), setWidget: () => {} },
		} as unknown as PiExtensionContext;
		const command = surface.commands.get("connect-argo")!;
		await panel.withHistoryInsertBlocked(async () => {
			await command.handler("", ctx);
			expect(await refused.promise).toEqual({ message: expect.stringMatching(/保存失败，未接入/), level: "error" });
			expect(await panel.snapshot()).toEqual([]);
		});
		await command.handler("", ctx);
		await panel.waitFor(frame => frame.event === "upsert" && isUpsertData(frame.data) &&
			frame.data.session.sessionId === sessionId && frame.data.session.state === "idle", "Pi's initial state", 5_000);
		const views = await panel.snapshot();
		const [view] = views;
		if (!view?.agentId) throw new Error("panel omitted the admitted Pi Agent from its snapshot");
		expect(views).toEqual([expect.objectContaining({ sessionId, online: true, state: "idle" })]);
		await command.handler("off", ctx);
		const removal = await panel.waitFor(frame => frame.event === "remove", "Pi's Agent removal", 5_000);
		expect(removal.data).toEqual({ agentId: view.agentId, harness: "pi", sessionId });
	} finally {
		await panel.stop();
	}
}, 30_000);
