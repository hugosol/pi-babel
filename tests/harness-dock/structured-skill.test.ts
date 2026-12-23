import { expect, test } from "bun:test";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControlledSession, createRunRoot, readSessionLog, resolveInstalledOmp, startCaptureServer } from ".";
import { REPO_ROOT } from "./baseline";
import { DOCK_MODEL_SELECTOR } from "./fixtures/extension-root/provider";
import { PiSession, piVersion, resolvePiCli } from "./pi-session";

function install(base: string, name: string, body: string, flags = "") {
	const dir = join(base, name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "SKILL.md");
	writeFileSync(path, `---\nname: ${name}\ndescription: Inspect selected material.\n${flags}---\n\n${body}\n`);
}

function nodePanel() {
	let admitted = false;
	return Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		const { pathname } = new URL(request.url);
		const envelope = await request.json() as { kind?: string; data?: { business?: boolean } };
		if (pathname === "/api/sessions/events" && envelope.kind === "register") {
			admitted = envelope.data?.business === true;
			return Response.json({ outcome: "registered", agentId: "skill-node", token: "fixture-token", onlineCount: 1, historySaved: true });
		}
		if (!admitted || request.headers.get("authorization") !== "Bearer fixture-token" || request.headers.get("x-argo-agent-id") !== "skill-node") {
			return new Response(null, { status: 401 });
		}
		if (pathname === "/api/workflow/node/context") return Response.json({ runId: "skill-run", nodeId: "skill-node", executionId: "AH03-execution" });
		return pathname === "/api/sessions/events" ? Response.json({ outcome: "accepted" }) : new Response(null, { status: 404 });
	} });
}

function deployNode(base: string, host: string, endpoint: string) {
	for (const tree of ["framework", "adapters", "entrypoints", "extensions/agent-connection.ts", "extensions/connect-argo", "extensions/workflow-agent", "tests/harness-dock/fixtures/active-input"]) {
		cpSync(join(REPO_ROOT, tree), join(base, tree), { recursive: true, filter: path => path !== join(REPO_ROOT, "framework/.runtime") });
	}
	cpSync(join(REPO_ROOT, "node_modules/yaml"), join(base, "node_modules/yaml"), { recursive: true, dereference: true });
	const config = `endpoint: ${endpoint}\nrequestTimeoutMs: 2000\n`;
	writeFileSync(join(base, "extensions/connect-argo/config.yaml"), config);
	writeFileSync(join(base, "extensions/workflow-agent/config.yaml"), config + "collectTimeoutMs: 2000\nreportConfirmationTimeoutMs: 2000\napproveConfirmationTimeoutMs: 2000\n");
	return ["node-agent", "connect-argo"].map(name => join(base, "entrypoints", host + "-auto", name + ".ts"));
}

// S4 / P35: a receipt or a correct transcript chip cannot establish the model's role.
// Distinguish the selected skill from a same-named resource outside this session.
for (const role of ["Task", "external node"]) test.each(["pi", "omp"] as const)(`AH03 ${role === "Task" ? "AH13 AH29 AH32" : "AH14"} installed %s consumes ${role} Skill as user input`, async host => {
	const root = createRunRoot(`skill-${host}`);
	const capture = startCaptureServer({ dir: root.captureDir, respond: () => ({ replyText: "DONE" }) });
	let session: PiSession | ControlledSession | undefined;
	let panel: ReturnType<typeof nodePanel> | undefined;
	try {
		const selected = `SELECTED-${host}-${role}-BODY`;
		const skill = { name: role === "Task" ? "dock-review" : "dock-private", args: `--target "${host} two words" α`, instructions: `EXTRA-${host}\n核对结果 help://eval/browser ^abc` };
		install(join(root.path, "unselected"), skill.name, "WRONG-SAME-NAME");
		const skills = join(root.agentDir, "skills");
		const flags = host === "pi" ? "disable-model-invocation: true\n" : "hide: true\n";
		install(skills, skill.name, selected, role === "Task" ? flags : "");
		const home = join(root.path, "home");
		mkdirSync(home);
		const env = {
			HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
			DOCK_INPUT_HOST: host, DOCK_SKILL: JSON.stringify(skill),
			DOCK_CAPTURE_BASE_URL: capture.baseUrl,
		};
		const extensions = [join(import.meta.dir, "fixtures/extension-root/provider.ts")];
		const deployment = role === "Task" ? REPO_ROOT : join(root.path, "deployment");
		if (role === "external node") {
			panel = nodePanel();
			extensions.push(...deployNode(deployment, host, panel.url.origin));
		}
		extensions.push(join(deployment, "tests/harness-dock/fixtures/active-input/skill.ts"));
		if (host === "pi") {
			const cli = resolvePiCli();
			console.log(`AH03 Pi ${await piVersion(cli)}: ${cli.command.join(" ")}`);
			session = await PiSession.start({ cli, runRoot: root, selector: DOCK_MODEL_SELECTOR, entrypoint: extensions, env });
		} else {
			const harness = await resolveInstalledOmp();
			console.log(`AH03 OMP ${harness.version}: ${harness.path} ${harness.argvPrefix.join(" ")}`);
			session = await ControlledSession.start({ harness, runRoot: root, model: DOCK_MODEL_SELECTOR, extensions, env, extraArgs: ["--offline"] });
		}
		const expected = "dock-skill:submitted";
		// Both handoff and settlement are published on a separate native process clock.
		const deadline = performance.now() + 10_000;
		while (!session.stderr().includes("dock-skill:settled") || !session.stderr().includes(expected)) {
			if (session.stderr().includes("dock-skill:rejected") || performance.now() >= deadline) throw new Error(session.diagnostics());
			await Bun.sleep(15);
		}
		console.log(session.stderr().split("\n").filter(line => line.startsWith("dock-skill:")).join("\n"));
		expect(session.stderr()).not.toContain("dock-skill:command");
		const history = JSON.stringify(readSessionLog(root.sessionDir).entries);
		expect(history).not.toContain("model_mention");
		expect(capture.requests()).toHaveLength(1);
		const request = capture.requests()[0]!;
		const { messages } = request.json as { messages: { role: string; content: unknown }[] };
		for (const marker of [selected, skill.args, skill.instructions]) {
			const matches = messages.filter(m => JSON.stringify(m.content).includes(JSON.stringify(marker).slice(1, -1)));
			expect(matches.map(m => m.role)).toEqual(["user"]);
		}
		expect(request.raw).not.toContain("WRONG-SAME-NAME");
		if (panel) expect(request.raw).toContain("AH03-execution");
	} finally {
		try {
			if (session) {
				const exit = await session.stop();
				console.log(`AH03 ${host}: ${capture.requests().length} controlled requests; exit ${exit.exitCode}, timeout ${exit.timedOut}`);
				expect(exit).toMatchObject({ exitCode: 0, timedOut: false });
			}
		} finally {
			panel?.stop(true);
			capture.stop();
			root.dispose();
		}
	}
}, 45_000);
