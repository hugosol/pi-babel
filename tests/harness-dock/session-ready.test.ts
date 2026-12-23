import { dlopen } from "bun:ffi";
import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { buildSessionEnv, createRunRoot, listSessionFiles, readSessionLog, resolveInstalledOmp, startCaptureServer, writeAgentSettings, type RunRoot } from ".";
import { piVersion, resolvePiCli, startPiRun, type PiCli } from "./pi-session";
import type { InstalledOmp } from "./installed-omp";
import { startSessionDaemon } from "./session";
import { deliver } from "../connect-argo/support/input-peer";
import { awaitFixtureRelease } from "./fixture-release";

const PROBE = path.join(import.meta.dir, "fixtures/session-ready/entrypoint.ts");
const TRACE = "ready-trace.jsonl";
const RELEASE = "release-hook";
const WINDOW = 18_000;

function deployConnectArgo(root: RunRoot, entry: "omp" | "pi-auto", endpoint: string): string {
	const repo = path.resolve(import.meta.dir, "../..");
	const deployment = path.join(root.path, "toolkit");
	mkdirSync(deployment);
	for (const source of ["package.json", "adapters", "framework", "extensions/connect-argo", "extensions/agent-connection.ts", `entrypoints/${entry}`, ...(entry === "pi-auto" ? ["entrypoints/pi"] : []), "entrypoints/startup", "node_modules/yaml"]) {
		cpSync(path.join(repo, source), path.join(deployment, source), {
			recursive: true, dereference: true,
			filter: file => path.basename(file) !== ".runtime",
		});
	}
	writeFileSync(path.join(deployment, "extensions/connect-argo/config.yaml"), `endpoint: "${endpoint}"\nrequestTimeoutMs: 10000\n`);
	return path.join(deployment, `entrypoints/${entry}/connect-argo.ts`);
}

type PanelMessage = { kind: string; sessionId: string; data?: unknown };

function nativeUserMessage(root: RunRoot, marker: string) {
	for (const file of listSessionFiles(root.sessionDir)) {
		const log = readSessionLog(root.sessionDir, file);
		if (log.entries.some(entry => {
			const message = entry.message as { role?: string; content?: unknown } | undefined;
			return entry.type === "message" && message?.role === "user" && JSON.stringify(message.content).includes(marker);
		})) return log;
	}
	return undefined;
}

async function startTerminal(root: RunRoot, cli: InstalledOmp | PiCli, args: readonly string[], extra: Record<string, string> = {}) {
	const harness = "command" in cli ? "pi" : "omp";
	const command = "command" in cli ? cli.command : [cli.path, ...cli.argvPrefix];
	const trace = path.join(root.captureDir, TRACE);
	const home = path.join(root.path, "home");
	mkdirSync(home, { recursive: true });
	const env = buildSessionEnv(Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		/^(path|systemroot|windir|comspec|pathext|temp|tmp|lang)$/i.test(key),
	)), {
		agentDir: root.agentDir,
		extra: {
			HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TERM: "xterm-256color",
			...(harness === "omp" ? { OMP_DAEMON_DIR: path.join(root.path, "daemon"), OMP_DAEMON_IDLE_GRACE_MS: "3000" } : {}),
			DOCK_READY_HARNESS: harness, DOCK_READY_TRACE: trace,
			DOCK_READY_RELEASE: path.join(root.captureDir, RELEASE),
			...extra,
		},
	});
	let output = "";
	const decoder = new TextDecoder();
	const terminal = new Bun.Terminal({ cols: 120, rows: 36, data(_terminal, data) {
		output += decoder.decode(data, { stream: true });
	} });
	let stopDaemon: Awaited<ReturnType<typeof startSessionDaemon>>;
	let child: Bun.Subprocess;
	try {
		if ("argvPrefix" in cli) stopDaemon = await startSessionDaemon({ harness: cli, runRoot: root }, env);
		child = Bun.spawn([...command, "--no-extensions", "--session-dir", root.sessionDir, ...args, "-e", PROBE], {
			cwd: root.workDir, env, terminal,
		});
	} catch (error) {
		terminal.close();
		await stopDaemon?.();
		throw error;
	}
	function observations(): Array<{ kind: string; session?: string; file?: string; cwd: string; sessionCwd?: string; pid: number; parentPid: number }> {
		if (!existsSync(trace)) return [];
		return readFileSync(trace, "utf8").split(/\r?\n/).slice(0, -1).map(line => JSON.parse(line));
	}
	return {
		pid: child.pid,
		observations,
		outputContains(text: string) { return output.includes(text); },
		async until<T>(description: string, observe: () => T | undefined): Promise<T> {
			const deadline = Date.now() + WINDOW;
			while (Date.now() < deadline && child.exitCode === null) {
				const value = observe();
				if (value !== undefined) return value;
				await Bun.sleep(25);
			}
			throw new Error(`${harness}: no ${description} (exit ${child.exitCode}); events: ${JSON.stringify(observations())}; terminal: ${output.slice(-5000)}`);
		},
		type(text: string) { terminal.write(text); },
		async close() {
			try {
				if (child.exitCode === null) {
					terminal.write(harness === "omp" ? "/exit\r" : "\x04");
					const exit = await Promise.race([child.exited, Bun.sleep(2500).then(() => null)]);
					if (exit === null) child.kill();
				}
				return await child.exited;
			} finally {
				terminal.close();
				await stopDaemon?.();
			}
		},
	};
}

// On Windows a launcher can put the interactive runtime in a child process.
// Open its handle while the independent native hook is still held. Never infer
// exit from the launcher's exit code or from the disappearance of a PID.
function trackRuntime(pid: number) {
	const kernel = dlopen("kernel32.dll", {
		OpenProcess: { args: ["u32", "bool", "u32"], returns: "u64" },
		WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
		CloseHandle: { args: ["u64"], returns: "bool" },
	});
	const SYNCHRONIZE = 0x00100000;
	const handle = kernel.symbols.OpenProcess(SYNCHRONIZE, false, pid);
	if (!handle) {
		kernel.close();
		throw new Error("Could not retain the OMP runtime handle");
	}
	return () => {
		try {
			if (kernel.symbols.WaitForSingleObject(handle, 10_000) !== 0) throw new Error("OMP runtime did not exit");
		} finally {
			kernel.symbols.CloseHandle(handle);
			kernel.close();
		}
	};
}

test("AH31 installed OMP keeps a selected cwd despite a live different header", async () => {
	const root = createRunRoot("omp-resume-cwd");
	const messages: PanelMessage[] = [];
	const panel = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		const event = await request.json() as PanelMessage;
		messages.push(event);
		return Response.json(event.kind === "register"
			? { outcome: "registered", agentId: "omp-resume", token: crypto.randomUUID(), onlineCount: 1, historySaved: true }
			: { outcome: "accepted" });
	} });
	try {
		const omp = await resolveInstalledOmp();
		const connectArgo = deployConnectArgo(root, "omp", panel.url.origin);
		writeAgentSettings(root.agentDir, { "startup.setupWizard": false, "startup.checkUpdate": false, "composer.predictions": false });
		const cwd = path.join(root.path, "old project");
		mkdirSync(cwd);
		const id = crypto.randomUUID();
		const file = path.join(root.sessionDir, `${id}.jsonl`);
		writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd }) + "\n");
		writeFileSync(path.join(root.captureDir, RELEASE), "release");
		const run = await startTerminal(root, omp, [
			"-e", connectArgo, "--offline", "--no-lsp", "--no-title", `--cwd=${root.workDir}`, "--resume", file,
		], { PI_ARGONAUTS_LAUNCH_ID: "omp-cwd", PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT: connectArgo });
		let confirmExit: (() => void) | undefined;
		try {
			const native = await run.until("resumed native session", () => run.observations().find(e => e.kind === "native-start-held"));
			if (native.pid !== run.pid && process.platform === "win32") confirmExit = trackRuntime(native.pid);
			expect(native).toMatchObject({ session: id, file, cwd: root.workDir, sessionCwd: root.workDir });
			for (const kind of ["launch_identity", "launch_ready", "register"]) {
				const message = await run.until(kind, () => messages.find(m => m.kind === kind));
				expect(message).toMatchObject({ sessionId: id, data: { pid: native.pid, cwd: root.workDir, sessionFile: file } });
			}
		} finally {
			const exit = await run.close().finally(confirmExit);
			console.log(`OMP ${omp.version}: isolated resume process exited ${exit}`);
			expect(exit).toBe(0);
		}
		expect(readSessionLog(root.sessionDir, file).entries.find(e => e.type === "session")).toMatchObject({ id, cwd });
	} finally {
		await panel.stop(true);
		await awaitFixtureRelease(root.path, root.workDir, path.join(root.path, "daemon"), performance.now() + 10_000);
		root.dispose();
	}
}, 42_000);

// A later native hook stays pending: readiness invites an input attempt without waiting for bootstrap.
test("AH16 AH18 AH30 AH33 installed OMP reports session ready while a later startup hook is pending", async () => {
	const root = createRunRoot("omp-session-ready");
	const capture = startCaptureServer({ dir: root.captureDir });
	const messages: PanelMessage[] = [];
	const panel = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		if (request.method !== "POST" || new URL(request.url).pathname !== "/api/sessions/events") return new Response(null, { status: 404 });
		const event = await request.json() as PanelMessage;
		messages.push(event);
		if (event.kind === "register") return Response.json({ outcome: "registered", agentId: "omp-managed", token: "omp-dock-admission", onlineCount: 1, historySaved: true });
		return Response.json({ outcome: "accepted" });
	} });
	try {
		const omp = await resolveInstalledOmp();
		const connectArgo = deployConnectArgo(root, "omp", `http://127.0.0.1:${panel.port}`);
		const launch = { launchId: "dock-omp-invocation" };
		writeAgentSettings(root.agentDir, { "startup.setupWizard": false, "startup.checkUpdate": false, "composer.predictions": false });
		const run = await startTerminal(root, omp, [
			"-e", path.join(import.meta.dir, "fixtures/extension-root/provider.ts"), "-e", connectArgo,
			"--model", "dock-gateway/dock-model", "--offline", "--no-lsp", "--no-title",
		], { DOCK_CAPTURE_BASE_URL: capture.baseUrl, PI_ARGONAUTS_LAUNCH_ID: launch.launchId, PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT: connectArgo });
		let confirmExit: (() => void) | undefined;
		let exit: number;
		try {
			const native = await run.until("held native startup", () => run.observations().find(event => event.kind === "native-start-held"));
			if (!native.session) throw new Error("The OMP observation carried no native session ID");
			if (native.pid !== run.pid) {
				expect(native.parentPid).toBe(run.pid);
				if (process.platform === "win32") confirmExit = trackRuntime(native.pid);
			}
			const identity = await run.until("production launch identity", () => messages.find(message => message.kind === "launch_identity"));
			const expected = { ...launch, harness: "omp", pid: native.pid, cwd: root.workDir, ...(native.file ? { sessionFile: native.file } : {}) };
			expect(identity).toEqual({ kind: "launch_identity", sessionId: native.session, data: expected });
			const ready = await run.until("public session_ready", () => run.observations().find(event => event.kind === "session_ready"));
			expect(ready.session).toBe(native.session);
			expect(run.observations().some(event => event.kind === "native-hook-released")).toBe(false);
			expect(capture.requests()).toHaveLength(0);
			const reported = await run.until("production launch ready", () => messages.find(message => message.kind === "launch_ready"));
			expect(reported).toEqual({ kind: "launch_ready", sessionId: native.session, data: expected });
			writeFileSync(path.join(root.captureDir, RELEASE), "release");
			await run.until("released native startup", () => run.observations().find(event => event.kind === "native-hook-released"));
			run.type("/dock-ready-input omp-readiness-native-input\r");
			const input = await run.until("native command admission", () => run.observations().find(event => event.kind === "native-command-input"));
			expect(input.session).toBe("omp-readiness-native-input");
			const registration = await run.until("managed admission", () => messages.find(message => message.kind === "register"));
			expect(registration).toMatchObject({ sessionId: native.session, data: { launch, harness: "omp", pid: native.pid } });
			await run.until("confirmed registration", () => messages.find(message => message.kind === "state"));
			const data = registration.data;
			if (!data || typeof data !== "object" || !("inputPort" in data) || typeof data.inputPort !== "number") throw new Error("Missing OMP receiver");
			const marker = "omp-managed-owner-native-input";
			expect(await deliver(data.inputPort, "omp-dock-admission", {
				harness: "omp", agentId: "omp-managed", sessionId: native.session, input: marker,
			})).toEqual({ status: "submitted" });
			await run.until("managed OMP input at provider", () => capture.requests().find(request => request.raw.includes(marker)));
			// A panel state can arrive before the TUI has returned to its composer.
			await run.until("managed OMP round completion", () => messages.find(({ kind, data }) =>
				kind === "state" && data && typeof data === "object" && "value" in data && data.value === "awaiting-input"
				&& "roundSequence" in data && data.roundSequence === 1));
			expect(messages.filter(message => message.kind === "register")).toEqual([registration]);
			expect(messages.filter(message => message.kind === "launch_identity")).toEqual([identity]);
			expect(run.observations().filter(event => event.kind === "session_ready")).toEqual([ready]);
			expect(messages.filter(message => message.kind === "launch_ready")).toEqual([reported]);
			run.type("/connect-argo off\r");
			await run.until("managed OMP unregister", () => messages.find(message => message.kind === "unregister" && "agentId" in message && message.agentId === "omp-managed"));
			await run.until("OMP disconnect receipt", () => run.outputContains("已断开 Pi-Argonauts 面板") || undefined);
		} finally {
			exit = await run.close().finally(confirmExit);
			console.log(`ready dock: OMP ${omp.version} (${[omp.path, ...omp.argvPrefix].join(" ")}); owned process exited ${exit}; controlled loopback provider`);
		}
		expect(exit).toBe(0);
	} finally {
		await panel.stop(true);
		capture.stop();
		await awaitFixtureRelease(root.path, root.workDir, path.join(root.path, "daemon"), performance.now() + 10_000);
		root.dispose();
	}
}, 42_000);

// S2/S3, P18. Observe early native OSC idle while a previous session_start handler is
// still held; a later handler then opens an actual native modal after ready. Neither OSC
// nor the existence of a ready record guarantees admissibility at the next instant.
test("AH16 AH18 AH30 AH31 AH33 installed Pi reports input initialization on first launch and native resume, not permanent input availability", async () => {
	const cli = resolvePiCli();
	const version = await piVersion(cli);
	const { root, capture, selector } = startPiRun(cli, "pi-session-ready", { provider: "readiness-dock", model: "local" });
	// Same journal and terminal correlation, two owned processes. A resumed process
	// must publish its own identity, readiness and registration, never the first tuple.
	const reports: PanelMessage[] = [];
	const panel = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		if (request.method !== "POST" || new URL(request.url).pathname !== "/api/sessions/events") return new Response(null, { status: 404 });
		const event = await request.json() as PanelMessage;
		reports.push(event);
		return Response.json(event.kind === "register"
			? { outcome: "registered", agentId: "pi-resume", token: crypto.randomUUID(), onlineCount: 1, historySaved: true }
			: { outcome: "accepted" });
	} });
	try {
		const connectArgo = deployConnectArgo(root, "pi-auto", panel.url.origin);
		const args = ["-e", connectArgo, "--model", selector, "--no-mcp", "--no-approve", "--tui-mode", "regular"];
		let native: { id: string; file: string } | undefined;
		for (const phase of ["first", "resume"] as const) {
			writeFileSync(path.join(root.captureDir, TRACE), "");
			const mark = reports.length;
			const launch = { launchId: `pi-${phase}` };
			const run = await startTerminal(root, cli, [
				...args, ...(native === undefined ? [] : ["--session", native.file]),
			], {
				PI_PROGRAM_STATUS: "1", DOCK_READY_PI_MODAL: phase === "first" ? "1" : "0",
				PI_ARGONAUTS_LAUNCH_ID: launch.launchId, PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT: connectArgo,
			});
			try {
				if (phase === "first") {
					await run.until("native startup hold", () => run.observations().find(event => event.kind === "pi-hook-before-ready"));
					await run.until("early OSC idle", () => run.outputContains("7501;state=idle") || undefined);
					expect(run.observations().map(event => event.kind)).toEqual(["pi-hook-before-ready"]);
					writeFileSync(path.join(root.captureDir, RELEASE), "release");
				}
				const ready = await run.until("public session_ready", () => run.observations().find(event => event.kind === "session_ready"));
				expect(ready.session).toBe(run.observations().find(event => event.kind === "session_start")?.session);
				if (phase === "first") {
					await run.until("native blocked modal", () => (run.outputContains("Dock startup modal") && run.outputContains("7501;state=blocked")) || undefined);
					expect(capture.requests()).toHaveLength(0);
					run.type("\x1b");
					await run.until("native modal dismissal", () => run.observations().find(event => event.kind === "pi-modal-dismissed"));
				}
				const input = `pi-ready-${phase}-interactive-input`;
				run.type(`${input}\r`);
				await run.until("native model request", () => capture.requests().find(request => request.raw.includes(input)));
				const log = await run.until("persisted native input", () => nativeUserMessage(root, input));
				const id = log.entries.find(entry => entry.type === "session")?.id;
				if (typeof id !== "string" || !id) throw new Error("The Pi journal carried no native session ID");
				expect(ready.session).toBe(id);
				expect(log.unparsed).toEqual([]);
				if (native === undefined) native = { id, file: log.file };
				else expect({ id, file: log.file }).toEqual(native);
				const data = { ...launch, harness: "pi", pid: run.pid, cwd: root.workDir, sessionFile: log.file };
				for (const kind of ["launch_identity", "launch_ready", "register"]) {
					const events = await run.until(kind, () => {
						const matching = reports.slice(mark).filter(event => event.kind === kind);
						return matching.length ? matching : undefined;
					});
					expect(events).toEqual([{ kind, sessionId: id, data: kind === "register"
						? expect.objectContaining({ launch, harness: "pi", pid: run.pid, sessionFile: log.file }) : data }]);
				}
				expect(run.observations().filter(event => event.kind === "session_ready")).toEqual([ready]);
			} finally {
				const exit = await run.close();
				console.log(`ready dock: Pi ${version} (${cli.command.join(" ")}); ${phase} owned process exited ${exit}; controlled loopback provider`);
				expect(exit).toBe(0);
			}
		}
	} finally {
		await panel.stop(true);
		capture.stop();
		rmSync(root.path, { recursive: true, force: true, maxRetries: 5 });
	}
}, 65_000);

test("AH16 AH18 AH34 AH36 installed Pi releases managed admission before registering the replacement native runtime", async () => {
	const cli = resolvePiCli();
	const version = await piVersion(cli);
	const { root, capture, selector } = startPiRun(cli, "pi-launch-reports", { provider: "readiness-dock", model: "local", endpoint: {
		respond: request => request.raw.includes("pi-offline-owner-input") ? { replyText: "offline owner reply" } : undefined,
	} });
	const messages: Array<{ kind: string; sessionId?: string; agentId?: string; data?: unknown }> = [];
	const authenticated: Array<{ kind: string; agentId: string; authorization: string | null }> = [];
	const releaseRegistration = Promise.withResolvers<void>();
	let registrations = 0;
	const panel = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		if (request.method !== "POST" || new URL(request.url).pathname !== "/api/sessions/events") return new Response(null, { status: 404 });
		const report = await request.json() as typeof messages[number];
		messages.push(report);
		if (report.kind === "register") {
			const ordinal = ++registrations;
			await releaseRegistration.promise;
			return Response.json({ outcome: "registered", agentId: `pi-agent-${ordinal}`, token: `pi-test-token-${ordinal}`, onlineCount: 1, historySaved: true });
		}
		if (!report.kind.startsWith("launch_")) {
			const authorization = request.headers.get("authorization");
			if (!report.agentId || report.agentId !== request.headers.get("x-argo-agent-id") || authorization !== `Bearer pi-test-token-${registrations}`) {
				return Response.json({ code: "invalid-agent-credentials" }, { status: 401 });
			}
			authenticated.push({ kind: report.kind, agentId: report.agentId, authorization });
		}
		return Response.json({ outcome: "accepted" });
	} });
	try {
		const connectArgo = deployConnectArgo(root, "pi-auto", `http://127.0.0.1:${panel.port}`);
		const launch = { launchId: "dock-pi-invocation" };
		const ambientManual = path.join(root.path, "toolkit", "entrypoints", "pi", "connect-argo.ts");
		const run = await startTerminal(root, cli, [
			"-e", ambientManual, "-e", connectArgo,
			"--model", selector, "--no-mcp", "--no-approve", "--tui-mode", "regular",
		], { PI_ARGONAUTS_LAUNCH_ID: launch.launchId, PI_ARGONAUTS_CONNECT_ARGO_ENTRYPOINT: connectArgo });
		try {
			const identity = await run.until("production launch identity", () => messages.find(message => message.kind === "launch_identity"));
			const ready = await run.until("production launch ready", () => messages.find(message => message.kind === "launch_ready"));
			const registration = await run.until("held managed registration", () => messages.find(message => message.kind === "register"));
			expect(registration.data).toMatchObject({ launch, business: false });
			expect(messages.some(message => message.kind === "state")).toBe(false);
			releaseRegistration.resolve();
			await run.until("registered Agent state", () => authenticated.find(event => event.kind === "state" && event.agentId === "pi-agent-1"));
			const input = "pi-production-owner-native-input";
			run.type(`${input}\r`);
			const log = await run.until("native history for reported owner", () => nativeUserMessage(root, input));
			const nativeId = log.entries.find(entry => entry.type === "session")?.id;
			if (typeof nativeId !== "string" || !nativeId) throw new Error("The Pi journal carried no native session ID");
			const expected = { ...launch, harness: "pi", pid: run.pid, cwd: root.workDir, sessionFile: log.file };
			expect(identity).toEqual({ kind: "launch_identity", sessionId: nativeId, data: expected });
			expect(ready).toEqual({ kind: "launch_ready", sessionId: nativeId, data: expected });
			await run.until("settled initial Pi request", () => run.outputContains("dock-capture-reply") || undefined);
			run.type("/new\r");
			const replacement = await run.until("replacement owner starts", () => run.observations().find(event => event.kind === "session_start" && event.session !== nativeId));
			const withdrawal = await run.until("production launch withdrawal", () => messages.find(message => message.kind === "launch_ended"));
			expect(withdrawal).toEqual({ kind: "launch_ended", sessionId: nativeId, data: expected });
			expect(messages.filter(message => message.kind.startsWith("launch_")).map(message => message.sessionId)).toEqual([nativeId, nativeId, nativeId]);
			await run.until("replacement admission confirmed", () => authenticated.find(event => event.kind === "state" && event.agentId === "pi-agent-2"));
			const changed = messages.filter(message => message.kind === "register")[1];
			expect(changed).toMatchObject({ sessionId: replacement.session, data: { harness: "pi", pid: run.pid } });
			expect(changed?.data).not.toHaveProperty("launch");
			expect(authenticated).toContainEqual({ kind: "unregister", agentId: "pi-agent-1", authorization: "Bearer pi-test-token-1" });
			expect(messages.filter(message => message.kind === "register" || message.kind === "unregister").map(message => message.kind)).toEqual(["register", "unregister", "register"]);

			run.type("/connect-argo off\r");
			await run.until("authenticated off", () => authenticated.find(event => event.kind === "unregister" && event.agentId === "pi-agent-2"));
			await run.until("local off receipt", () => run.outputContains("已断开 Pi-Argonauts 面板") || undefined);
			run.type("/new\r");
			const disconnectedOwner = await run.until("native owner changes after off", () => run.observations().find(event => event.kind === "session_start" && event.session !== nativeId && event.session !== replacement.session));
			const offlineInput = "pi-offline-owner-input";
			run.type(`${offlineInput}\r`);
			await run.until("native session still accepts input without an Agent", () => run.outputContains("offline owner reply") || undefined);
			expect(registrations).toBe(2);
			run.type("/connect-argo\r");
			await run.until("fresh admission state", () => authenticated.find(event => event.kind === "state" && event.agentId === "pi-agent-3"));
			const next = messages.filter(message => message.kind === "register")[2];
			expect(next?.sessionId).toBe(disconnectedOwner.session);
			expect(next?.data).not.toHaveProperty("launch");
			expect(JSON.stringify(capture.requests())).not.toContain("pi-test-token-1");
			await panel.stop(true);
			const afterStop = "pi-ordinary-input-after-panel-stop";
			run.type(`${afterStop}\r`);
			await run.until("ordinary provider request after panel stops", () => capture.requests().find(request => request.raw.includes(afterStop)));
		} finally {
			releaseRegistration.resolve();
			const exit = await run.close();
			console.log(`ready dock: Pi ${version} (${cli.command.join(" ")}); owned process exited ${exit}; controlled loopback provider`);
			expect(exit).toBe(0);
		}
	} finally {
		await panel.stop(true);
		capture.stop();
		rmSync(root.path, { recursive: true, force: true, maxRetries: 5 });
	}
}, 90_000);
