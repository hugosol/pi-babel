import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "../../harness-dock/baseline";
import { createRunRoot, type RunRoot } from "../../harness-dock/run-root";
import { admittedFixtureChat, setNativeRegistrationFile } from "./native-chat-fixture";

export interface WorkflowBackendFixture {
	readonly endpoint: string;
	readonly receiveInput: import("node:http").RequestListener;
	readonly root: RunRoot;
	readonly output: string[];
	chatId(nativeId: string): string;
	agentResponse(route: string, nativeId: string, body?: Record<string, unknown>): Promise<Response>;
	agentPost(route: string, nativeId: string, body?: Record<string, unknown>): Promise<any>;
	post(route: string, body: unknown): Promise<any>;
	behavior(nativeId: string, cwd: string, failPrompt?: boolean): void;
	close(): Promise<void>;
}

/** Real herdr-bot routes/storage, controlled external Herdr CLI; never a production process/data. */
export async function workflowBackend(collectWaitSeconds = 1): Promise<WorkflowBackendFixture> {
	const source = process.env.HERDR_BOT_REPO ?? resolve(REPO_ROOT, "../herdr-bot");
	// Match Cargo's target selection so paired read-only checkouts can use isolated builds.
	const target = process.env.CARGO_TARGET_DIR ? resolve(source, process.env.CARGO_TARGET_DIR) : join(source, "backend/target");
	const binary = join(target, "debug/examples", process.platform === "win32" ? "safe_shutdown_shell.exe" : "safe_shutdown_shell");
	const fixture = join(target, "debug", process.platform === "win32" ? "herdr-fixture.exe" : "herdr-fixture");
	for (const file of [binary, fixture]) if (!existsSync(file)) throw new Error(`Real backend interop requires ${file}; set HERDR_BOT_REPO and build safe_shutdown_shell plus herdr-fixture in that checkout.`);
	// Use the paired Herdr fixture's authenticated input peer, not terminal prompt emulation.
	const { launchReceiver } = await import(pathToFileURL(join(source, "frontend/browser-tests/support/launchReceiver.ts")).href);
	const root = createRunRoot("workflow-backend");
	const cli = join(root.path, basename(fixture));
	copyFileSync(fixture, cli);
	for (const dir of ["maps", "bots", "runs"]) mkdirSync(join(root.path, dir));
	const catalog = readFileSync(join(source, "meta-data/task-options.toml"), "utf8");
	// All catalog file-existence checks target the actual delivered node entrypoint; the controlled
	// Herdr fixture does not load these files or pretend to be the manager extension.
	writeFileSync(join(root.path, "options.toml"), catalog.replace(/^entrypoint = .*$/gm, `entrypoint = '${join(REPO_ROOT, "entrypoints/omp-auto/node-chat.ts")}'`));
	const tomlPath = (value: string) => JSON.stringify(value.replace(/\\/g, "/"));
	const config = join(root.path, "herdr-bot.toml");
	const node = Bun.which("node");
	if (!node) throw new Error("Node.js is required for the isolated chief");
	const peer = join(root.path, "pi-durable/dist/cli.mjs");
	mkdirSync(join(root.path, "pi-durable/dist"), { recursive: true });
	copyFileSync(join(import.meta.dir, "refusing-chief.mjs"), peer);
	writeFileSync(join(root.path, "auth.json"), "{}");
	writeFileSync(config, [
		`core.roots.project = ${tomlPath(root.path)}`,
		`core.chat.pi-durable.node = ${tomlPath(node)}`,
		`core.chat.pi-durable.auth_file = ${tomlPath(join(root.path, "auth.json"))}`,
		`core.chat.pi-durable.data_directory = ${tomlPath(join(root.path, "durable"))}`,
		`core.chat.pi-durable.native_workflow = { module = ${tomlPath(peer)} }`,
		"[core.server]", 'listen_addr = "127.0.0.1:0"',
		"[core.herdr]", `workspace_name = '${basename(root.path)}'`, `executable = ${tomlPath(cli)}`,
		"[tasks]", `metadata_file = ${tomlPath(join(root.path, "options.toml"))}`, `storage_file = ${tomlPath(join(root.path, "tasks.json"))}`,
		"[zones]", `registry_file = ${tomlPath(join(root.path, "zones.json"))}`,
		"[sessions]", `history_file = ${tomlPath(join(root.path, "session-history.json"))}`,
		"[scheduler]", ...["map_directory", "bot_directory", "run_directory"].map((key, index) => `${key} = ${tomlPath(join(root.path, ["maps", "bots", "runs"][index]!))}`),
		`run_instructions = ${tomlPath(join(source, "docs/workflow-runtime.md"))}`, `collect_wait_seconds = ${collectWaitSeconds}`,
		"[operations.start]", "script = 'unused.bat'", "working_directory = '.'",
		"[operations.stop]", "script = 'unused.bat'", "working_directory = '.'", "[mdns]", "enabled = false", "",
	].join("\n"));
	writeFileSync(join(root.path, "workspaces.json"), JSON.stringify([{ workspace_id: "w-node-dock", label: basename(root.path) }]));
	const child = Bun.spawn([binary, "--config", config], { cwd: root.path, env: { ...process.env, HERDR_FIXTURE_DIR: root.path }, stdout: "pipe", stderr: "pipe" });
	const listening = Promise.withResolvers<string>();
	const output: string[] = [];
	async function pump(stream: ReadableStream<Uint8Array>) {
		const decoder = new TextDecoder();
		for await (const chunk of stream) {
			const text = decoder.decode(chunk, { stream: true }); output.push(text);
			const match = output.join("").match(/监听：http:\/\/127\.0\.0\.1:(\d+)\//);
			if (match) listening.resolve(`http://127.0.0.1:${match[1]}`);
		}
	}
	const readers = [pump(child.stdout), pump(child.stderr)];
	void child.exited.then(code => listening.reject(new Error(`Backend exited ${code}: ${output.join("")}`)));
	const timer = setTimeout(() => listening.reject(new Error(`Backend did not bind: ${output.join("")}`)), 20_000);
	let endpoint: string;
	try {
		endpoint = await listening.promise;
		if (!output.join("").includes("安全壳已启动")) throw new Error("Not the safe backend shell");
		// The controlled CLI emits correlated launch identity/ready to this owned backend.
		writeFileSync(join(root.path, "launch_endpoint.txt"), new URL(endpoint).host);
	} catch (error) { child.kill(); await child.exited; await Promise.all(readers); root.dispose(); throw error; }
	finally { clearTimeout(timer); }
	const registrationFile = join(root.path, "chat-registrations.jsonl");
	setNativeRegistrationFile(endpoint, registrationFile);
	function admission(nativeId: string) {
		const registered = admittedFixtureChat(registrationFile, nativeId);
		if (!registered) throw new Error(`No managed fixture Chat admission for native session ${nativeId}`);
		return registered;
	}
	function agentResponse(route: string, nativeId: string, body: Record<string, unknown> = {}) {
		const { chatId, token } = admission(nativeId);
		return fetch(`${endpoint}${route}`, { method: "POST", headers: {
			"content-type": "application/json", "x-herdr-chat-id": chatId, authorization: `Bearer ${token}`,
		}, body: JSON.stringify({ ...body, chatId }) });
	}
	return {
		endpoint, root, output, agentResponse, receiveInput: launchReceiver(root.path),
		chatId(nativeId: string) { return admission(nativeId).chatId; },
		async agentPost(route: string, nativeId: string, body: Record<string, unknown> = {}) {
			const response = await agentResponse(route, nativeId, body);
			const json = await response.json();
			if (!response.ok) throw new Error(`${route}: ${response.status} ${JSON.stringify(json)}`);
			return json;
		},
		behavior(sessionId: string, cwd: string, failPrompt = false) {
			writeFileSync(join(root.path, "behavior.json"), JSON.stringify({ native_session: { source: "herdr:omp", agent: "omp", kind: "id", value: sessionId }, native_cwd: cwd, fail_prompt: failPrompt }));
		},
		async post(route: string, body: unknown) {
			const response = await fetch(`${endpoint}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
			const json = await response.json();
			if (!response.ok) throw new Error(`${route}: ${response.status} ${JSON.stringify(json)}`);
			return json;
		},
		async close() { setNativeRegistrationFile(endpoint, undefined); child.kill(); await child.exited; await Promise.all(readers); root.dispose(); },
	};
}
