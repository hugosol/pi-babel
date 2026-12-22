import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import {
	buildSessionEnv, type CapturedRequest, type CaptureStep, ControlledSession, createRunRoot, listSessionFiles,
	resolveInstalledOmp, type RunRoot, spawnedSessionFiles, startCaptureServer, startSessionDaemon,
} from "..";
import { providerMessages } from "../../workflow-agent/support/prompt-dock";
import { DOCK_CAPTURE_BASE_URL_ENV, DOCK_MODEL_SELECTOR } from "../fixtures/extension-root/provider";
import { VIEWED_CAPTURE_BASE_URL_ENV, VIEWED_PROVIDER } from "../fixtures/viewed-session/provider";

const suite = join(import.meta.dir, "../../../rust-suite");
export const generated = join(suite, "generated");
export const rustModeMarker = "🦀 Rust mode";
export const tool = (name: string, args: object) => ({ toolCall: { name, arguments: JSON.stringify(args) } });
export const read = (path: string) => tool("read", { i: "Reading Rust resource", path });

export function lastTool(request: CapturedRequest) {
	const messages = providerMessages(request);
	const last = messages[messages.length - 1];
	expect(last.role).toBe("tool");
	return last.content;
}

type Answer = CaptureStep | undefined;
type Script = (request: CapturedRequest, step: number) => Answer | Promise<Answer>;
type Model = { model: "viewed-model-a" | "viewed-model-b"; effort: "high" | "low" };
type Launch = { cwd?: string; resume?: string } & (Model | { model?: never });

interface RustDock {
	root: RunRoot;
	env: Record<string, string>;
	save(name: string, data: string): void;
	requests(): readonly CapturedRequest[];
	terminalCommand(resume?: string): string[];
	open(options?: Launch): Promise<ControlledSession>;
	turn(session: ControlledSession, input: string, script?: Script): Promise<CapturedRequest[]>;
	close(session: ControlledSession): Promise<string>;
}

export function useInstalledCargo(env: Record<string, string>) {
	// A rustup shim cannot see installed toolchains after HOME is isolated.
	const rustup = Bun.which("rustup");
	if (!rustup) return;
	const installed = Bun.spawnSync([rustup, "which", "cargo"], { env: { ...process.env, RUSTUP_AUTO_INSTALL: "0" } });
	expect(installed.exitCode, installed.stderr.toString()).toBe(0);
	env.PATH = `${dirname(installed.stdout.toString().trim())}${delimiter}${env.PATH ?? env.Path}`;
}

export function watchCargo({ root, env }: RustDock) {
	const calls = join(root.path, "cargo-calls");
	const windows = process.platform === "win32";
	writeFileSync(join(root.path, windows ? "cargo.cmd" : "cargo"), windows
		? '@echo off\r\necho invoked>>"%CARGO_CALLS%"\r\nexit /b 1\r\n'
		: '#!/bin/sh\necho invoked >> "$CARGO_CALLS"\nexit 1\n', { mode: 0o755 });
	env.CARGO_CALLS = calls;
	env.PATH = `${root.path}${delimiter}${env.PATH ?? env.Path}`;
	return () => {
		expect(existsSync(calls)).toBe(false);
		Bun.spawnSync(["cargo", "--version"], { cwd: root.workDir, env });
		expect(readFileSync(calls, "utf8").trim()).toBe("invoked");
	};
}

async function prepare(label: string, lsp: boolean) {
	const harness = await resolveInstalledOmp();
	const root = createRunRoot(`rust-${label}`);
	const sessions: ControlledSession[] = [];
	const evidence = process.env.RUST_SUITE_EVIDENCE_DIR;
	function save(name: string, data: string) {
		if (!evidence) return;
		const file = join(evidence, label, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, data);
	}
	let respond: ((request: CapturedRequest) => ReturnType<Script>) | undefined;
	const calls: CapturedRequest[] = [];
	const capture = startCaptureServer({ dir: root.captureDir, respond(request) {
		// OMP also checks reasoning support and titles tasks with tool-free requests.
		const body = request.json;
		if (!body || typeof body !== "object" || !("tools" in body) || !Array.isArray(body.tools) || !body.tools.length) return;
		calls.push(request);
		return respond?.(request);
	} });
	const home = root.agentDir;
	const env = buildSessionEnv(Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		/^(path|systemroot|windir|comspec|pathext|temp|tmp|lang)$/i.test(key),
	)), { agentDir: home, extra: {
		HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
		TERM: "xterm-256color", OMP_DAEMON_DIR: join(root.path, "daemon"), OMP_DAEMON_IDLE_GRACE_MS: "3000",
		CARGO_HOME: join(home, "cargo"), CARGO_NET_OFFLINE: "true", RUSTUP_AUTO_INSTALL: "0",
		[DOCK_CAPTURE_BASE_URL_ENV]: capture.baseUrl, [VIEWED_CAPTURE_BASE_URL_ENV]: capture.baseUrl,
	} });
	const stopDaemon = await startSessionDaemon({ harness, runRoot: root }, env);
	const extensions = (provider: string) => [join(import.meta.dir, `../fixtures/${provider}/provider.ts`), join(suite, "omp.ts"), generated];
	writeFileSync(join(home, "config.yml"), JSON.stringify({
		startup: { setupWizard: false, checkUpdate: false }, composer: { predictions: false }, task: { batch: true },
	}));
	function skillArgs(cwd: string) {
		const project = join(cwd, ".omp/rust-skills");
		return ["--no-skills", "--skill", join(generated, "skills"), ...(existsSync(project) ? ["--skill", project] : [])];
	}
	const args = ["--offline", "--no-title", ...(lsp ? [] : ["--no-lsp"])];
	return {
		root, env, save, requests: () => calls,
		terminalCommand(resume?: string) {
			return [harness.path, ...harness.argvPrefix, ...args, ...skillArgs(root.workDir), "--no-extensions",
				...extensions("extension-root").flatMap(ext => ["-e", ext]), "--model", DOCK_MODEL_SELECTOR,
				"--session-dir", root.sessionDir, ...(resume ? ["--resume", resume] : [])];
		},
		async open(options: Launch = {}) {
			const cwd = options.cwd ?? root.workDir;
			const before = calls.length;
			const session = await ControlledSession.start({
				harness, runRoot: { ...root, workDir: cwd }, extensions: extensions(options.model ? "viewed-session" : "extension-root"),
				model: options.model ? `${VIEWED_PROVIDER}/${options.model}` : DOCK_MODEL_SELECTOR,
				env: { ...Object.fromEntries(Object.keys(process.env).map(name => [name, undefined])), ...env },
				extraArgs: [...args, ...skillArgs(cwd), ...(options.model ? ["--thinking", options.effort] : []), ...(options.resume ? ["--resume", options.resume] : [])],
			});
			sessions.push(session);
			const state = await session.request({ type: "get_state" });
			if (options.resume) expect(state.data).toMatchObject({ sessionFile: options.resume });
			expect(calls).toHaveLength(before);
			expect(session.frames().filter(f => f.type === "tool_execution_start" || f.type === "agent_start")).toEqual([]);
			return session;
		},
		async turn(session: ControlledSession, input: string, script?: Script) {
			const offset = calls.length;
			respond = request => script?.(request, calls.length - offset - 1);
			try {
				expect(await session.prompt(input), session.stderr()).toMatchObject({ status: "completed", agentInvoked: true });
				expect(calls.length).toBeGreaterThan(offset);
				return calls.slice(offset);
			} finally { respond = undefined; }
		},
		async close(session: ControlledSession) {
			const { data } = await session.request({ type: "get_state" });
			if (!data || typeof data !== "object" || !("sessionFile" in data) || typeof data.sessionFile !== "string") throw new Error("No native OMP session file");
			expect(await session.stop()).toMatchObject({ exitCode: 0, timedOut: false });
			return data.sessionFile;
		},
		async dispose() {
			try {
				for (const session of sessions) if (!session.exited()) expect(await session.stop()).toMatchObject({ exitCode: 0, timedOut: false });
				if (evidence) {
					save("sessions.json", JSON.stringify({ version: harness.version,
						sessions: sessions.map(s => ({ argv: s.argv, frames: s.frames(), exit: s.exited() })),
						requests: capture.requests().map(r => r.json),
					}, null, 2));
					for (const file of listSessionFiles(root.sessionDir)) {
						save(basename(file), readFileSync(file, "utf8"));
						for (const child of spawnedSessionFiles(file)) save(`${basename(file)}-${basename(child)}`, readFileSync(child, "utf8"));
					}
				}
			} finally {
				capture.stop();
				await stopDaemon?.();
				root.dispose();
			}
		},
	};
}

export async function withRustDock(label: string, exercise: (dock: RustDock) => Promise<void>, options = { lsp: false }) {
	const dock = await prepare(label, options.lsp);
	try { await exercise(dock); } finally { await dock.dispose(); }
}
