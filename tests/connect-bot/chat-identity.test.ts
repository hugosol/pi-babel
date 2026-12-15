import { afterEach, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { disposeSessionFiles, sessionFileDir } from "../framework/support/pi-session-files";
import { setImmediate as nextTask } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import connectBotAuto from "../../entrypoints/omp-auto/connect-bot";
import connectBotManual from "../../entrypoints/omp/connect-bot";
import connectBotPi from "../../entrypoints/pi-auto/connect-bot";
import { nativeSessionScope } from "../../framework/behaviors/input-readiness";
import { currentChatConnection } from "../../extensions/chat-connection";
import type { PiExtensionApi, PiExtensionContext } from "../../adapters/pi";
import { boundPiSurface } from "../framework/support/pi-surface-double";
import { ompDouble } from "./support/omp-double";
import { cleanupPanelTest, envelopeOf, registered, setPanelRequestForTest, type WireEnvelope } from "./support/panel-protocol";

afterEach(cleanupPanelTest);
afterEach(disposeSessionFiles);

// A replacement Pi binding recognizes a persisted fork only after reading its real source.
// The replacement must take its own native facts even when its lifecycle delivery follows that await.
test("session-identity-fork-groups P02/P09/P58: Pi reconnects on switching to an existing fork", async () => {
	const files = sessionFileDir();
	const parent = files.path("root.jsonl");
	const sessionFile = files.path("fork.jsonl");
	const header = { type: "session" as const, id: "pi-existing-fork", parentSession: parent };
	files.write("root.jsonl", { type: "session", id: "pi-fork-root" });
	files.write("fork.jsonl", header);
	const history = { type: "message", id: "local-history-entry", timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: "Independently copied native turn" } };
	for (const path of [parent, sessionFile]) appendFileSync(path, JSON.stringify(history) + "\n");

	const observations = panel();
	const left = { sessionId: "pi-unrelated-before-resume", idle: true, pending: false };
	const first = piRuntime();
	await first.sessionStarts(left, "startup");
	await observations.firstState;
	await first.sessionShutsDown(left, "resume");
	await observations.unregistered;

	const fork = { sessionId: header.id, sessionFile, header, idle: true, pending: false };
	const second = piRuntime();
	try {
		await second.sessionStarts(fork, "resume");
		await expect(observations.nextState).resolves.toBeUndefined();
		expect(currentChatConnection(nativeSessionScope(second.contextOf(fork).sessionManager), fork.sessionId)?.sessionId).toBe(fork.sessionId);
		const registrations = observations.events.filter(event => event.kind === "register");
		expect(registrations).toHaveLength(2);
		expect(registrations[1]).toMatchObject({
			sessionId: fork.sessionId,
			data: { cwd: "E:/owned/pi", sessionFile, forkSources: [
				{ kind: "fork", sessionId: fork.sessionId, parentSessionId: "pi-fork-root" },
				{ kind: "root", sessionId: "pi-fork-root" },
			] },
		});
	} finally { await second.sessionShutsDown(fork, "quit"); }
}, 2000);

function panel() {
	const events: WireEnvelope[] = [];
	const firstState = Promise.withResolvers<void>();
	const unregistered = Promise.withResolvers<void>();
	const nextState = Promise.withResolvers<void>();
	let attempts = 0;
	setPanelRequestForTest(async (_url, init = {}) => {
		const event = envelopeOf({ init });
		events.push(event);
		if (event.kind === "register") {
			attempts += 1;
			return { ok: true, response: Response.json(registered(1, "persistent-chat", `token-${attempts}`)) };
		}
		if (event.kind === "state") (attempts === 1 ? firstState : nextState).resolve();
		if (event.kind === "unregister") unregistered.resolve();
		return { ok: true, response: Response.json({ outcome: "accepted" }) };
	});
	return { events, firstState: firstState.promise, unregistered: unregistered.promise, nextState: nextState.promise };
}

test("session-identity-fork-groups P24/P30/P47: managed admission uses launch proof once and reconnects the same record", async () => {
	const previous = { launchId: process.env.HERDR_BOT_LAUNCH_ID, targetId: process.env.HERDR_BOT_LAUNCH_TARGET_ID, entrypoint: process.env.HERDR_BOT_CONNECT_BOT_ENTRYPOINT };
	process.env.HERDR_BOT_LAUNCH_ID = "toolkit-owned-launch";
	process.env.HERDR_BOT_LAUNCH_TARGET_ID = "toolkit-owned-target";
	process.env.HERDR_BOT_CONNECT_BOT_ENTRYPOINT = fileURLToPath(new URL("../../entrypoints/omp/connect-bot.ts", import.meta.url));
	const observations = panel();
	const host = ompDouble();
	let commandRegistrations = 0;
	const registerCommand = host.api.registerCommand.bind(host.api);
	host.api.registerCommand = (name, options) => { commandRegistrations += 1; registerCommand(name, options); };
	connectBotAuto(host.api);
	connectBotManual(host.api);
	const ctx = Object.assign(host.context({ sessionId: "resume-native", cwd: "E:/owned/resume" }), { mode: "tui" as const });
	Object.assign(ctx.sessionManager, { getSessionFile: () => "E:/owned/resume/history.jsonl" });
	try {
		expect(commandRegistrations).toBe(1);
		host.startSession(ctx);
		await observations.firstState;
		expect(observations.events.find(event => event.kind === "register")).toEqual({
			kind: "register", sessionId: "resume-native", data: { agentType: "omp", cwd: "E:/owned/resume", pid: process.pid, business: false, inputPort: expect.any(Number),
				sessionFile: "E:/owned/resume/history.jsonl", forkSources: [{ kind: "unknown", sessionId: "resume-native", reason: "unreadable" }], launch: { launchId: "toolkit-owned-launch", targetId: "toolkit-owned-target" } },
		});
		const old = currentChatConnection(nativeSessionScope(ctx.sessionManager), "resume-native");
		expect(old?.chatId).toBe("persistent-chat");
		host.run("connect-bot", "", ctx);
		const disconnected = host.nextNotification();
		host.run("connect-bot", "off", ctx);
		expect(currentChatConnection(nativeSessionScope(ctx.sessionManager), "resume-native")).toBeUndefined();
		expect(old?.signal.aborted).toBe(true);
		await observations.unregistered;
		await disconnected;
		host.run("connect-bot", "", ctx);
		await observations.nextState;
		expect(currentChatConnection(nativeSessionScope(ctx.sessionManager), "resume-native")?.chatId).toBe("persistent-chat");
		expect(currentChatConnection(nativeSessionScope(ctx.sessionManager), "resume-native")).not.toBe(old);
		expect(JSON.stringify(host.notifications)).not.toContain("token-1");
		expect(host.appended).toEqual([]);
		const registers = observations.events.filter(event => event.kind === "register");
		expect(registers).toHaveLength(2);
		expect(registers[1]?.data).not.toHaveProperty("launch");
	} finally {
		host.shutdown(ctx);
		if (previous.launchId === undefined) delete process.env.HERDR_BOT_LAUNCH_ID;
		else process.env.HERDR_BOT_LAUNCH_ID = previous.launchId;
		if (previous.targetId === undefined) delete process.env.HERDR_BOT_LAUNCH_TARGET_ID;
		else process.env.HERDR_BOT_LAUNCH_TARGET_ID = previous.targetId;
		if (previous.entrypoint === undefined) delete process.env.HERDR_BOT_CONNECT_BOT_ENTRYPOINT;
		else process.env.HERDR_BOT_CONNECT_BOT_ENTRYPOINT = previous.entrypoint;
	}
});

// Public command and HTTP seams: a lookup failure can retain an ungrouped record without granting
// authority; only the user's next connect may submit newly available provenance.
test("session-identity-fork-groups P58: an explicit retry submits newly proven fork ancestry", async () => {
	const host = ompDouble();
	const native = host.context({ sessionId: "leaf", cwd: "E:/owned/provenance" });
	let parent: string | undefined;
	Object.assign(native.sessionManager, {
		getHeader: () => parent === undefined ? undefined : { type: "session", id: "leaf", parentSession: parent },
	});
	Object.assign(host.api.pi!, {
		findSessionFiles: async (id: string) => id === "root-of-leaf" ? ["test-root.jsonl"] : [],
		visitEntriesFromFileStream: async (_file: string, visit: (entry: unknown) => void) => visit({ type: "session", id: "root-of-leaf" }),
	});
	const registrations: unknown[] = [];
	setPanelRequestForTest(async (_url, init = {}) => {
		const event = envelopeOf({ init });
		if (event.kind !== "register") return { ok: true, response: Response.json({ outcome: "accepted" }) };
		registrations.push(event.data);
		return { ok: true, response: registrations.length === 1
			? Response.json({ code: "session-ungrouped" }, { status: 409 })
			: Response.json(registered(1, "recovered-group")) };
	});
	connectBotManual(host.api);
	host.startSession(native);
	try {
		const refused = host.nextNotification();
		host.run("connect-bot", "", native);
		expect(await refused).toContain("未确定 Chat 分组");
		expect(currentChatConnection(nativeSessionScope(native.sessionManager), "leaf")).toBeUndefined();
		expect(registrations).toEqual([expect.objectContaining({ forkSources: [{ kind: "unknown", sessionId: "leaf", reason: "unreadable" }] })]);
		parent = "root-of-leaf";
		const admitted = host.nextNotification();
		host.run("connect-bot", "", native);
		await admitted;
		expect(registrations).toHaveLength(2);
		expect(registrations[1]).toMatchObject({ forkSources: [
			{ kind: "fork", sessionId: "leaf", parentSessionId: "root-of-leaf" }, { kind: "root", sessionId: "root-of-leaf" },
		] });
		expect(currentChatConnection(nativeSessionScope(native.sessionManager), "leaf")?.chatId).toBe("recovered-group");
	} finally { host.shutdown(native); }
});

function piRuntime() {
	const surface = boundPiSurface();
	const api = Object.create(surface.api) as PiExtensionApi;
	const on = surface.api.on as (event: string, listener: (event: unknown, ctx: PiExtensionContext) => unknown) => () => void;
	api.on = ((event: string, listener: (event: unknown, ctx: PiExtensionContext) => unknown) =>
		on(event, (delivery, ctx) => listener(delivery, Object.assign(ctx, { cwd: "E:/owned/pi" })))) as PiExtensionApi["on"];
	connectBotPi(api);
	return surface;
}

// P26 / Pi's public runtime boundary: a replacement may begin after the release already settled.
// A transport failure must not turn into a confirmed release merely because no request is pending.
test("session-identity-fork-groups P26: a later Pi binding retains unconfirmed release", async () => {
	const events: string[] = [];
	const firstState = Promise.withResolvers<void>();
	const lost = Promise.withResolvers<void>();
	setPanelRequestForTest(async (_url, init = {}) => {
		const { kind } = envelopeOf({ init });
		events.push(kind);
		if (kind === "register") return { ok: true, response: Response.json(registered()) };
		if (kind === "unregister") {
			lost.resolve();
			return { ok: false, failure: { kind: "transport", error: new Error("lost release response") } };
		}
		firstState.resolve();
		return { ok: true, response: Response.json({ outcome: "accepted" }) };
	});
	const left = { sessionId: "pi-lost-left", idle: true, pending: false };
	const entered = { sessionId: "pi-lost-next", idle: true, pending: false };
	const first = piRuntime();
	first.sessionStarts(left, "startup");
	await firstState.promise;
	await first.sessionShutsDown(left, "new");
	await lost.promise;
	await nextTask();
	const second = piRuntime();
	try {
		second.sessionStarts(entered, "new");
		await nextTask();
		expect(second.notices).toContainEqual({ level: "error", message: "已在本地断开 herdr-bot；远端注销未确认" });
		expect(events).toEqual(["register", "state", "unregister"]);
	} finally { await second.sessionShutsDown(entered, "quit"); }
});

test("session-identity-fork-groups P30/P58: Pi replacement reuses Chat with fresh admission and never replays", async () => {
	const observations = panel();
	const first = piRuntime();
	const original = { sessionId: "pi-original-native", idle: true, pending: false };
	const fork = { sessionId: "pi-fork-native", idle: true, pending: false };
	first.sessionStarts(original, "startup");
	await observations.firstState;
	const authority = currentChatConnection(nativeSessionScope(first.contextOf(original).sessionManager), original.sessionId);
	expect(authority?.chatId).toBe("persistent-chat");
	await first.sessionShutsDown(original, "fork");
	const second = piRuntime();
	try {
		second.sessionStarts(fork, "fork");
		await observations.nextState;
		const replacement = currentChatConnection(nativeSessionScope(second.contextOf(fork).sessionManager), fork.sessionId);
		expect(replacement).not.toBe(authority);
		expect(replacement?.chatId).toBe("persistent-chat");
		expect(authority?.signal.aborted).toBe(true);
		expect(second.widgets[second.widgets.length - 1]?.content).toEqual(["◐ connectBot"]);
		expect(observations.events.map(event => [event.kind, event.sessionId ?? event.chatId])).toEqual([
			["register", "pi-original-native"], ["state", "persistent-chat"],
			["unregister", "persistent-chat"], ["register", "pi-fork-native"], ["state", "persistent-chat"],
		]);
	} finally {
		await second.sessionShutsDown(fork, "quit");
	}
	expect(currentChatConnection(nativeSessionScope(second.contextOf(fork).sessionManager), fork.sessionId)).toBeUndefined();
});
