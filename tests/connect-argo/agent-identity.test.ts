import { afterEach, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { disposeSessionFiles, sessionFileDir } from "../framework/support/pi-session-files";
import { setImmediate as nextTask } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import connectArgoAuto from "../../entrypoints/omp-auto/connect-argo";
import connectArgoManual from "../../entrypoints/omp/connect-argo";
import connectArgoPi from "../../entrypoints/pi-auto/connect-argo";
import { nativeSessionScope } from "../../framework/behaviors/input-readiness";
import { currentAgentConnection } from "../../extensions/agent-connection";
import type { PiExtensionApi, PiExtensionContext } from "../../adapters/pi";
import { boundPiSurface } from "../framework/support/pi-surface-double";
import { ompDouble } from "./support/omp-double";
import { cleanupPanelTest, envelopeOf, registered, setPanelRequestForTest, type WireEnvelope } from "./support/panel-protocol";
import { ompAdapter } from "../../adapters/omp";
import { defineExtension, defineImplementation } from "../../framework/interface";
import { deliver, sealInput } from "./support/input-peer";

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
		expect(currentAgentConnection(nativeSessionScope(second.contextOf(fork).sessionManager), fork.sessionId)?.sessionId).toBe(fork.sessionId);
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
	const launchReady = Promise.withResolvers<void>();
	const unregistered = Promise.withResolvers<void>();
	const nextState = Promise.withResolvers<void>();
	let attempts = 0;
	setPanelRequestForTest(async (_url, init = {}) => {
		const event = envelopeOf({ init });
		events.push(event);
		if (event.kind === "register") {
			attempts += 1;
			return { ok: true, response: Response.json(registered(1, "persistent-agent", `token-${attempts}`)) };
		}
		if (event.kind === "launch_ready") launchReady.resolve();
		if (event.kind === "state") (attempts === 1 ? firstState : nextState).resolve();
		if (event.kind === "unregister") unregistered.resolve();
		return { ok: true, response: Response.json({ outcome: "accepted" }) };
	});
	return { events, launchReady: launchReady.promise, firstState: firstState.promise, unregistered: unregistered.promise, nextState: nextState.promise };
}

test("session-identity-fork-groups P24/P30/P47: managed admission uses launch proof once and reconnects the same record", async () => {
	const previous = { launchId: process.env.PI_ARGONAUTS_LAUNCH_ID, entrypoint: process.env.PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT };
	process.env.PI_ARGONAUTS_LAUNCH_ID = "toolkit-owned-launch";
	process.env.PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT = fileURLToPath(new URL("../../entrypoints/omp/connect-argo.ts", import.meta.url));
	const observations = panel();
	const host = ompDouble();
	let commandRegistrations = 0;
	const registerCommand = host.api.registerCommand.bind(host.api);
	host.api.registerCommand = (name, options) => { commandRegistrations += 1; registerCommand(name, options); };
	connectArgoAuto(host.api);
	connectArgoManual(host.api);
	const ctx = Object.assign(host.context({ sessionId: "resume-native", cwd: "E:/owned/resume" }), { mode: "tui" as const });
	Object.assign(ctx.sessionManager, { getSessionFile: () => "E:/owned/resume/history.jsonl" });
	try {
		expect(commandRegistrations).toBe(1);
		host.startSession(ctx);
		await observations.firstState;
		expect(observations.events.find(event => event.kind === "register")).toEqual({
			kind: "register", sessionId: "resume-native", data: { harness: "omp", cwd: "E:/owned/resume", pid: process.pid, business: false, inputPort: expect.any(Number),
				sessionFile: "E:/owned/resume/history.jsonl", sessionName: null, forkSources: [{ kind: "unknown", sessionId: "resume-native", reason: "unreadable" }], launch: { launchId: "toolkit-owned-launch" } },
		});
		const old = currentAgentConnection(nativeSessionScope(ctx.sessionManager), "resume-native");
		expect(old?.agentId).toBe("persistent-agent");
		host.run("connect-argo", "", ctx);
		const disconnected = host.nextNotification();
		host.run("connect-argo", "off", ctx);
		expect(currentAgentConnection(nativeSessionScope(ctx.sessionManager), "resume-native")).toBeUndefined();
		expect(old?.signal.aborted).toBe(true);
		await observations.unregistered;
		await disconnected;
		host.run("connect-argo", "", ctx);
		await observations.nextState;
		expect(currentAgentConnection(nativeSessionScope(ctx.sessionManager), "resume-native")?.agentId).toBe("persistent-agent");
		expect(currentAgentConnection(nativeSessionScope(ctx.sessionManager), "resume-native")).not.toBe(old);
		expect(JSON.stringify(host.notifications)).not.toContain("token-1");
		expect(host.appended).toEqual([]);
		const registers = observations.events.filter(event => event.kind === "register");
		expect(registers).toHaveLength(2);
		expect(registers[1]?.data).not.toHaveProperty("launch");
	} finally {
		host.shutdown(ctx);
		if (previous.launchId === undefined) delete process.env.PI_ARGONAUTS_LAUNCH_ID;
		else process.env.PI_ARGONAUTS_LAUNCH_ID = previous.launchId;
		if (previous.entrypoint === undefined) delete process.env.PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT;
		else process.env.PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT = previous.entrypoint;
	}
});

// S3: two invocations can open the same native history. Reading the environment at
// session_start would give the delayed first binding the second invocation's proof.
function bindLaunch<T>(entry: "omp" | "pi-auto", launchId: string, bind: () => T): T {
	const env = {
		PI_ARGONAUTS_LAUNCH_ID: launchId,
		PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT: fileURLToPath(new URL(`../../entrypoints/${entry}/connect-argo.ts`, import.meta.url)),
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	try {
		Object.assign(process.env, env);
		return bind();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

test("AH16 late shutdown and receipt for the same OMP identity retire only the first launch", async () => {
	const events: WireEnvelope[] = [];
	const pending = Promise.withResolvers<void>();
	const firstWrite = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<void>();
	const secondState = Promise.withResolvers<void>();
	let writes = 0;
	setPanelRequestForTest(async (_url, init = {}) => {
		const event = envelopeOf({ init });
		events.push(event);
		if (event.kind === "register") {
			const ordinal = ++writes;
			if (ordinal === 1) {
				firstWrite.resolve();
				await pending.promise;
			}
			return { ok: true, response: Response.json(registered(1, `agent-${ordinal}`)) };
		}
		if (event.kind === "unregister") released.resolve();
		if (event.kind === "state") secondState.resolve();
		if (event.kind === "launch_ready" && event.data && typeof event.data === "object" && "launchId" in event.data && event.data.launchId === "second-omp") ready.resolve();
		return { ok: true, response: Response.json({ outcome: "accepted" }) };
	});
	const first = ompDouble();
	const second = ompDouble();
	bindLaunch("omp", "first-omp", () => connectArgoManual(first.api));
	bindLaunch("omp", "second-omp", () => connectArgoManual(second.api));
	const native = { sessionId: "same-native", cwd: "E:/owned/resume" };
	const a = { ...first.context(native), mode: "tui" as const };
	const b = { ...second.context(native), mode: "tui" as const };
	const reports = (kind: string) => events.filter(e => e.kind === kind).map(e => e.data);
	const facts = { harness: "omp", pid: process.pid, cwd: native.cwd };
	try {
		first.startSession(a);
		expect(reports("launch_identity")).toEqual([{ ...facts, launchId: "first-omp" }]);
		await firstWrite.promise;
		second.startSession(b);
		first.shutdown(a);
		await Promise.all([secondState.promise, ready.promise]);
		pending.resolve();
		await released.promise;
		expect(reports("launch_identity")).toEqual([{ ...facts, launchId: "first-omp" }, { ...facts, launchId: "second-omp" }]);
		expect(reports("launch_ready")).toContainEqual({ ...facts, launchId: "second-omp" });
		expect(reports("launch_ended")).toEqual([{ ...facts, launchId: "first-omp" }]);
		expect(reports("register")).toEqual([
			expect.objectContaining({ launch: { launchId: "first-omp" } }),
			expect.objectContaining({ launch: { launchId: "second-omp" } }),
		]);
		expect(events.filter(e => e.agentId).map(e => [e.kind, e.agentId])).toEqual([["state", "agent-2"], ["unregister", "agent-1"]]);
		second.shutdown(b);
		expect(reports("launch_ended")).toEqual([{ ...facts, launchId: "first-omp" }, { ...facts, launchId: "second-omp" }]);
	} finally { pending.resolve(); }
});

// S3 -> S4: hold a real request at a public readiness gate. A child cannot claim
// the launch, and releasing the gate after transfer must not deliver the old text.
test("AH16 OMP child and late shutdown cannot advance or cancel the current input owner", async () => {
	const host = ompDouble();
	const calls: string[] = [];
	host.api.sendUserMessage = async text => { calls.push(text); };
	const checking = Promise.withResolvers<void>();
	const permit = Promise.withResolvers<boolean>();
	const observations = panel();
	bindLaunch("omp", "transfer-omp", () => connectArgoManual(host.api));
	const gate = defineImplementation({
		create: () => ({}),
		inputReadiness: { stage: "role", wait: () => { checking.resolve(); return permit.promise; } },
	});
	expect(ompAdapter(defineExtension({ id: "launch-input", displayName: "Launch input" }), { implementation: gate })(host.api).bound).toBe(true);
	const cwd = "E:/owned/switch";
	const original = { ...host.context({ sessionId: "original", cwd }), mode: "tui" as const };
	const next = { ...host.context({ sessionId: "next", cwd }), mode: "tui" as const };
	host.agents.set("Main", { id: "Main", kind: "main", session: { sessionManager: original.sessionManager } });
	const child = { ...host.context({ sessionId: "child", kind: "sub", parentId: "Main", cwd }), mode: "tui" as const };
	const port = (sessionId: string) => {
		const data = observations.events.find(e => e.kind === "register" && e.sessionId === sessionId)?.data;
		if (!data || typeof data !== "object" || !("inputPort" in data) || typeof data.inputPort !== "number") throw new Error(`Missing receiver for ${sessionId}`);
		return data.inputPort;
	};
	try {
		host.startSession(child);
		host.startSession(original);
		expect(observations.events.filter(e => e.kind === "launch_identity").map(e => e.sessionId)).toEqual(["original"]);
		host.shutdown(child);
		await Promise.all([observations.firstState, observations.launchReady]);
		const target = { harness: "omp", agentId: "persistent-agent" };
		const request = await sealInput("token-1", { ...target, sessionId: "original", input: "never transfer" });
		const stale = request.post(port("original")).then(request.result, () => undefined);
		expect(await Promise.race([checking.promise.then(() => "checking"), stale])).toBe("checking");
		host.switchSession(next, "new");
		await observations.nextState;
		host.shutdown(original);
		permit.resolve(true);
		const result = await stale;
		if (result) expect(result.status).toBe("rejected");
		expect(await deliver(port("next"), "token-2", { ...target, sessionId: "next", input: "fresh request" })).toEqual({ status: "submitted" });
		expect(calls).toEqual(["fresh request"]);
		const registrations = observations.events.filter(e => e.kind === "register");
		expect(registrations.map(e => e.sessionId)).toEqual(["original", "next"]);
		expect(registrations[0]?.data).toMatchObject({ launch: { launchId: "transfer-omp" } });
		expect(registrations[1]?.data).not.toHaveProperty("launch");
		expect(observations.events.filter(e => e.kind.startsWith("launch_")).map(e => [e.kind, e.sessionId])).toEqual([
			["launch_identity", "original"], ["launch_ready", "original"], ["launch_ended", "original"],
		]);
	} finally { permit.resolve(true); host.shutdown(next); }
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
	connectArgoManual(host.api);
	host.startSession(native);
	try {
		const refused = host.nextNotification();
		host.run("connect-argo", "", native);
		expect(await refused).toContain("未确定 Agent 分组");
		expect(currentAgentConnection(nativeSessionScope(native.sessionManager), "leaf")).toBeUndefined();
		expect(registrations).toEqual([expect.objectContaining({ forkSources: [{ kind: "unknown", sessionId: "leaf", reason: "unreadable" }] })]);
		parent = "root-of-leaf";
		const admitted = host.nextNotification();
		host.run("connect-argo", "", native);
		await admitted;
		expect(registrations).toHaveLength(2);
		expect(registrations[1]).toMatchObject({ forkSources: [
			{ kind: "fork", sessionId: "leaf", parentSessionId: "root-of-leaf" }, { kind: "root", sessionId: "root-of-leaf" },
		] });
		expect(currentAgentConnection(nativeSessionScope(native.sessionManager), "leaf")?.agentId).toBe("recovered-group");
	} finally { host.shutdown(native); }
});

function piRuntime() {
	const surface = boundPiSurface();
	const api = Object.create(surface.api) as PiExtensionApi;
	const on = surface.api.on as (event: string, listener: (event: unknown, ctx: PiExtensionContext) => unknown) => () => void;
	api.on = ((event: string, listener: (event: unknown, ctx: PiExtensionContext) => unknown) =>
		on(event, (delivery, ctx) => listener(delivery, Object.assign(ctx, { cwd: "E:/owned/pi", mode: "tui" })))) as PiExtensionApi["on"];
	connectArgoPi(api);
	return surface;
}

// A recovered Pi context can retain the native file header's cwd even when
// the launcher selected another directory for the new process.
test("AH31 managed Pi reports the process cwd, not the resumed session header", async () => {
	const observations = panel();
	const native = { sessionId: "pi-other-directory", idle: true, pending: false };
	const host = bindLaunch("pi-auto", "resumed-cwd", piRuntime);
	try {
		await host.sessionStarts(native, "startup");
		await Promise.all([observations.firstState, observations.launchReady]);
		for (const kind of ["launch_identity", "launch_ready", "register"]) {
			expect(observations.events.filter(e => e.kind === kind)).toMatchObject([
				{ sessionId: native.sessionId, data: { harness: "pi", pid: process.pid, cwd: process.cwd() } },
			]);
		}
	} finally { await host.sessionShutsDown(native, "quit"); }
});

// S3: Pi replaces its binding on /new. If the handoff is process-global rather than
// launch-scoped, a second launch will consume the transfer and register without proof.
test("AH16 Pi keeps an interrupted transfer with its launch when the same native history reopens", async () => {
	const observations = panel();
	const native = { sessionId: "pi-reopened", idle: true, pending: false };
	const first = bindLaunch("pi-auto", "first-pi", piRuntime);
	await first.sessionStarts(native, "startup");
	await observations.firstState;
	await first.sessionShutsDown(native, "new");
	await observations.unregistered;
	const second = bindLaunch("pi-auto", "second-pi", piRuntime);
	try {
		await second.sessionStarts(native, "startup");
		await observations.nextState;
		expect(observations.events.filter(e => e.kind === "register")).toMatchObject([
			{ sessionId: native.sessionId, data: { launch: { launchId: "first-pi" } } },
			{ sessionId: native.sessionId, data: { launch: { launchId: "second-pi" } } },
		]);
		const replacement = bindLaunch("pi-auto", "first-pi", piRuntime);
		const next = { ...native, sessionId: "pi-replacement" };
		const resumed = panel();
		try {
			await replacement.sessionStarts(next, "new");
			await resumed.firstState;
			expect(resumed.events.map(e => e.kind)).toEqual(["register", "state"]);
			expect(resumed.events[0]?.sessionId).toBe(next.sessionId);
			expect(resumed.events[0]?.data).not.toHaveProperty("launch");
		} finally { await replacement.sessionShutsDown(next, "quit"); }
	} finally { await second.sessionShutsDown(native, "quit"); }
});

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
		expect(second.notices).toContainEqual({ level: "error", message: "已在本地断开 Pi-Argonauts；远端注销未确认" });
		expect(events).toEqual(["register", "state", "unregister"]);
	} finally { await second.sessionShutsDown(entered, "quit"); }
});

test("session-identity-fork-groups P30/P58: Pi replacement reuses Agent with fresh admission and never replays", async () => {
	const observations = panel();
	const first = piRuntime();
	const original = { sessionId: "pi-original-native", idle: true, pending: false };
	const fork = { sessionId: "pi-fork-native", idle: true, pending: false };
	first.sessionStarts(original, "startup");
	await observations.firstState;
	const authority = currentAgentConnection(nativeSessionScope(first.contextOf(original).sessionManager), original.sessionId);
	expect(authority?.agentId).toBe("persistent-agent");
	await first.sessionShutsDown(original, "fork");
	const second = piRuntime();
	try {
		second.sessionStarts(fork, "fork");
		await observations.nextState;
		const replacement = currentAgentConnection(nativeSessionScope(second.contextOf(fork).sessionManager), fork.sessionId);
		expect(replacement).not.toBe(authority);
		expect(replacement?.agentId).toBe("persistent-agent");
		expect(authority?.signal.aborted).toBe(true);
		expect(second.widgets[second.widgets.length - 1]?.content).toEqual(["⚓ connectArgo"]);
		expect(observations.events.map(event => [event.kind, event.sessionId ?? event.agentId])).toEqual([
			["register", "pi-original-native"], ["state", "persistent-agent"],
			["unregister", "persistent-agent"], ["register", "pi-fork-native"], ["state", "persistent-agent"],
		]);
	} finally {
		await second.sessionShutsDown(fork, "quit");
	}
	expect(currentAgentConnection(nativeSessionScope(second.contextOf(fork).sessionManager), fork.sessionId)).toBeUndefined();
});
