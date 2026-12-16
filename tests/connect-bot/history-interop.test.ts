import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmdirSync } from "node:fs";
import type { PiExtensionContext } from "../../adapters/pi";
import connectBot from "../../extensions/connect-bot/harnesses/omp";
import connectBotPi from "../../extensions/connect-bot/harnesses/pi";
import { request, type HttpRequestResult } from "../../framework/interface/general/http";
import { boundPiSurface } from "../framework/support/pi-surface-double";
import { ControlledClock } from "./support/controlled-clock";
import { isUpsertData, startHerdrBot } from "./support/herdr-bot";
import { ompDouble } from "./support/omp-double";
import { cleanupPanelTest, envelopeOf, setPanelRequestForTest } from "./support/panel-protocol";

afterEach(cleanupPanelTest);

// Refused persistence cannot start heartbeats. Explicit recovery and reconnect use one record.
test("actual OMP connect recovers from storage refusal and reconnects the same history", async () => {
	const panel = await startHerdrBot();
	try {
		const clock = new ControlledClock();
		const double = ompDouble({ timers: { kind: "controlled", clock } });
		connectBot(double.api);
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
			double.run("connect-bot", args, working);
			const message = await announced;
			await settle();
			return message;
		};
		const monitorWorkingChat = async () => {
			const views = await panel.snapshot();
			const [view] = views;
			if (!view?.chatId) throw new Error("panel omitted the admitted Chat from its snapshot");
			expect(views).toEqual([expect.objectContaining({ sessionId, online: true, state: "working" })]);
			const response = await fetch(`${panel.endpoint}/api/shutdown/monitor`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ chatId: view.chatId, selected: true }),
			});
			expect(response.status).toBe(200);
			return view.chatId;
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
			}, "the current Chat's completion countdown", 5_000);
			expect(countdown.data).toMatchObject({ shutdown: { phase: "counting-down", monitoredChatIds: [] } });
			expect(await fetch(`${panel.endpoint}/api/shutdown/cancel`, { method: "POST" }).then(r => r.status)).toBe(200);
		};

		// Never request shutdown monitoring against a real power-off backend.
		expect(panel.diagnostics.join("\n")).toContain("安全壳");
		mkdirSync(panel.historyFile);
		expect(await runCommand("")).toMatch(/保存失败，未接入/);
		expect(double.notificationLevels).toEqual(["error"]);
		expect(await panel.snapshot()).toEqual([]);
		rmdirSync(panel.historyFile);
		await clock.advanceBy(10_000);
		expect(kinds).toEqual(["register"]);
		expect(await runCommand("")).toContain("已接入");
		const firstChat = await monitorWorkingChat();
		await completeMonitoredRun();

		expect(await runCommand("off")).toBe("已断开 herdr-bot 面板");
		const removal = await panel.waitFor(frame => frame.event === "remove", "the first Chat's removal", 5_000);
		expect(removal.data).toEqual({ chatId: firstChat, agentType: "omp", sessionId });
		expect(await panel.snapshot()).toEqual([]);
		expect(await runCommand("")).toBe("已接入 herdr-bot 面板（当前 1 个在线会话）");
		expect(double.notificationLevels).toEqual(["error", "info", "info", "info"]);
		const secondChat = await monitorWorkingChat();
		expect(secondChat).toBe(firstChat);
		const saved = await fetch(`${panel.endpoint}/api/chats/history`).then(r => r.json());
		expect(saved.sessions).toHaveLength(1);
		expect(saved.sessions[0]).toMatchObject({ chatId: secondChat, records: [{ sessionId, agentType: "omp", sessionName, cwd }] });
		for (const name of ["Renamed while connected", undefined, "Named again"]) {
			Object.assign(working.sessionManager, { getSessionName: () => name });
			await clock.advanceBy(10_000);
			await settle();
			const displayName = name ?? sessionId;
			expect(await panel.snapshot()).toEqual([expect.objectContaining({ sessionId, displayName })]);
			const history = await fetch(`${panel.endpoint}/api/chats/history`).then(r => r.json());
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
	const panel = await startHerdrBot();
	try {
		const surface = boundPiSurface();
		connectBotPi(surface.api);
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
		const command = surface.commands.get("connect-bot")!;
		mkdirSync(panel.historyFile);
		await command.handler("", ctx);
		expect(await refused.promise).toEqual({ message: expect.stringMatching(/保存失败，未接入/), level: "error" });
		expect(await panel.snapshot()).toEqual([]);
		rmdirSync(panel.historyFile);
		await command.handler("", ctx);
		await panel.waitFor(frame => frame.event === "upsert" && isUpsertData(frame.data) &&
			frame.data.session.sessionId === sessionId && frame.data.session.state === "idle", "Pi's initial state", 5_000);
		const views = await panel.snapshot();
		const [view] = views;
		if (!view?.chatId) throw new Error("panel omitted the admitted Pi Chat from its snapshot");
		expect(views).toEqual([expect.objectContaining({ sessionId, online: true, state: "idle" })]);
		await command.handler("off", ctx);
		const removal = await panel.waitFor(frame => frame.event === "remove", "Pi's Chat removal", 5_000);
		expect(removal.data).toEqual({ chatId: view.chatId, agentType: "pi", sessionId });
	} finally {
		await panel.stop();
	}
}, 30_000);
