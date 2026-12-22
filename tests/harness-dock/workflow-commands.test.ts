import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSessionEnv, createRunRoot, resolveInstalledOmp, startCaptureServer, startSessionDaemon, writeAgentSettings } from ".";
import { providerMessages } from "../workflow-agent/support/prompt-dock";
import { DOCK_CAPTURE_BASE_URL_ENV, DOCK_MODEL_SELECTOR } from "./fixtures/extension-root/provider";

interface Observation {
	session?: string;
	commands?: { name: string; description: string; source: string }[];
	local?: string;
	idle?: boolean;
	sessionId?: string;
	task?: string;
	result?: string;
	conflict?: boolean;
	prompt?: string;
	queued?: boolean;
}

test("installed OMP lists free commands and keeps local, busy, cancelled, completed and refused requests distinct", async () => {
	const harness = await resolveInstalledOmp();
	const runRoot = createRunRoot("workflow-commands");
	const trace = join(runRoot.captureDir, "commands.jsonl");
	const cancelled = Promise.withResolvers<void>();
	const running = Promise.withResolvers<void>();
	const capture = startCaptureServer({
		dir: runRoot.captureDir, usage: { input: 200, output: 10 },
		async respond({ index }) {
			if (index === 1) await cancelled.promise;
			if (index === 2) await running.promise;
			return { replyText: `PROBE-ANSWER-${index}` };
		},
	});
	const env = buildSessionEnv(Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		/^(path|systemroot|windir|comspec|pathext|temp|tmp|lang)$/i.test(key),
	)), { agentDir: runRoot.agentDir, extra: {
		HOME: runRoot.agentDir, USERPROFILE: runRoot.agentDir, APPDATA: runRoot.agentDir, LOCALAPPDATA: runRoot.agentDir,
		TERM: "xterm-256color", OMP_DAEMON_DIR: join(runRoot.path, "daemon"), OMP_DAEMON_IDLE_GRACE_MS: "3000",
		DOCK_COMMAND_TRACE: trace, [DOCK_CAPTURE_BASE_URL_ENV]: capture.baseUrl,
	} });
	const observations = (): Observation[] => existsSync(trace)
		? readFileSync(trace, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line)) : [];
	const sessions = () => observations().filter(event => event.session);
	let output = "";
	const decoder = new TextDecoder();
	const terminal = new Bun.Terminal({ cols: 150, rows: 40, data(_, bytes) { output += decoder.decode(bytes, { stream: true }); } });
	let child: Bun.Subprocess | undefined;
	let stopDaemon: (() => Promise<void>) | undefined;
	async function until(label: string, ready: () => boolean) {
		const deadline = Date.now() + 12_000;
		while (!ready()) {
			if (Date.now() >= deadline || child?.exitCode != null) {
				throw new Error(`Missing ${label}: ${JSON.stringify(observations())}\n${Bun.stripANSI(output).slice(-3000)}`);
			}
			await Bun.sleep(20);
		}
	}
	async function enter(command: string, notice: string) {
		const offset = output.length;
		terminal.write(`${command}\r`);
		await until(notice, () => Bun.stripANSI(output.slice(offset)).includes(notice));
	}
	try {
		writeAgentSettings(runRoot.agentDir, { "startup.setupWizard": false, "startup.checkUpdate": false, "composer.predictions": false });
		stopDaemon = await startSessionDaemon({ harness, runRoot }, env);
		child = Bun.spawn([harness.path, ...harness.argvPrefix, "--offline", "--no-lsp", "--no-title", "--no-extensions",
			"-e", join(import.meta.dir, "fixtures/workflow-commands/entrypoint.ts"), "--model", DOCK_MODEL_SELECTOR,
			"--session-dir", runRoot.sessionDir, "--max-cost", "0.0001"], { env, cwd: runRoot.workDir, terminal });
		await until("native catalog", () => sessions().length === 1);
		const first = sessions()[0]!;
		expect(first.commands).toContainEqual(expect.objectContaining({ name: "probe-task", description: "Inspect probe item", source: "extension" }));
		expect(first.commands?.some(cmd => cmd.name === "new" && cmd.source === "extension")).toBe(false);
		await until("visible reserved-name conflict", () => Bun.stripANSI(output).includes("/new unavailable"));
		terminal.write("/probe-task inspect CANCEL-ME\r");
		await until("accepted request", () => capture.requests().length === 1);
		expect(capture.requests()[0]!.raw).toContain("CANCEL-ME");
		terminal.write("\x1b");
		await until("cancelled assistant", () => observations().some(event => event.result === "aborted"));
		cancelled.resolve();
		await until("restored cancelled input", () => /╰─\s*PROBE-INSTRUCTION/.test(Bun.stripANSI(output)));
		terminal.write("\x03");
		terminal.write("/new\r");
		await until("native new session", () => sessions().length === 2);
		const second = sessions()[1]!;
		expect(second.session).not.toBe(first.session);
		await enter("/probe-auto", "Manual probe enabled");
		await enter("/probe-auto", "Manual probe disabled");
		const input = 'CrAte  "C:\\源码\\My App" & echo INJECTED > unexpected.txt ; echo FAIL';
		await enter(`/probe-local ${input}`, "Cache lookup:");
		expect(observations()).toContainEqual({ local: input, idle: true });
		await enter("/probe-task wrong", "Usage: /probe-task inspect ITEM");
		expect(observations().filter(event => event.task)).toEqual([{ task: "inspect CANCEL-ME" }]);
		expect(capture.requests()).toHaveLength(1);
		terminal.write("/probe-task inspect Item-42\r");
		await until("current workflow", () => capture.requests().length === 2);
		const request = capture.requests()[1]!;
		expect(providerMessages(request).filter(m => m.role === "user" && m.content.includes("PROBE-INSTRUCTION\ninspect Item-42"))).toHaveLength(1);
		expect(request.raw).not.toMatch(/CANCEL-ME|PROBE-AUTOMATIC-GUIDANCE/);
		await enter("/probe-local active", "Cache lookup: active");
		expect(observations()).toContainEqual({ local: "active", idle: false });
		await enter("/probe-task inspect NEVER-QUEUE", "retry when idle");
		await enter("/probe-local queue", "Cache lookup: queue");
		expect(observations()).toContainEqual({ queued: false });
		expect(capture.requests()).toHaveLength(2);
		running.resolve();
		await until("original result", () => Bun.stripANSI(output).includes("PROBE-ANSWER-2"));
		await until("assistant completion", () => observations().some(event => event.result === "stop"));
		const beforeRefusal = output.length;
		await enter("/probe-task inspect REFUSE-ME", "/probe-task failed: Cost cap reached");
		await until("restored refused input", () => Bun.stripANSI(output.slice(beforeRefusal)).includes("inspect REFUSE-ME"));
		terminal.write("\x03");
		await enter("/probe-auto", "Manual probe enabled");
		terminal.write("/exit\r");
		await until("native exit", () => child?.exitCode != null);
		expect(await child.exited).toBe(0);
		expect(observations().filter(event => event.prompt)).toEqual([
			{ prompt: "PROBE-INSTRUCTION\ninspect CANCEL-ME", sessionId: first.session },
			{ prompt: "PROBE-INSTRUCTION\ninspect Item-42", sessionId: second.session },
		]);
		expect(observations().filter(event => event.result)).toEqual([
			{ result: "aborted", sessionId: first.session }, { result: "stop", sessionId: second.session },
		]);
		expect(observations().some(event => event.conflict)).toBe(false);
		expect(capture.requests()).toHaveLength(2);
		expect(existsSync(join(runRoot.workDir, "unexpected.txt"))).toBe(false);
	} finally {
		cancelled.resolve();
		running.resolve();
		if (child?.exitCode === null) { child.kill(); await child.exited; }
		terminal.close();
		capture.stop();
		await stopDaemon?.();
		if (process.env.WORKFLOW_COMMAND_EVIDENCE) {
			writeFileSync(join(process.env.WORKFLOW_COMMAND_EVIDENCE, "terminal.txt"), Bun.stripANSI(output));
			writeFileSync(join(process.env.WORKFLOW_COMMAND_EVIDENCE, "observations.json"), JSON.stringify({ version: harness.version, events: observations() }, null, 2));
		}
		runRoot.dispose();
	}
}, 60_000);
