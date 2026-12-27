import { expect, test } from "bun:test";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControlledSession, createRunRoot, readSessionLog, resolveInstalledOmp, startCaptureServer } from ".";
import { deliver, sealInput } from "../connect-argo/support/input-peer";
import { REPO_ROOT } from "./baseline";
import { DOCK_MODEL_SELECTOR } from "./fixtures/extension-root/provider";
import { PiSession, piVersion, resolvePiCli } from "./pi-session";

async function until(label: string, check: () => boolean) {
	const deadline = performance.now() + 10_000;
	while (!check()) {
		if (performance.now() >= deadline) throw new Error("Missing " + label);
		await Bun.sleep(15);
	}
}

function deploy(base: string, host: string, endpoint: string) {
	for (const tree of ["framework", "adapters", "entrypoints", "extensions/agent-connection.ts", "extensions/connect-argo"]) {
		cpSync(join(REPO_ROOT, tree), join(base, tree), { recursive: true, filter: path => path !== join(REPO_ROOT, "framework/.runtime") });
	}
	cpSync(join(REPO_ROOT, "node_modules/yaml"), join(base, "node_modules/yaml"), { recursive: true, dereference: true });
	writeFileSync(join(base, "extensions/connect-argo/config.yaml"), `endpoint: ${endpoint}\nrequestTimeoutMs: 2000\n`);
	return join(base, "entrypoints", host + "-auto", "connect-argo.ts");
}

// S3/S4/S6: start the production extension, not a probe which calls submit on its behalf.
// Verify literal and expanded user input at the provider and revoke via the actual command.
test.each(["pi", "omp"] as const)("AH04 AH11 AH12 AH35 installed %s accepts one-shot local input only while connected", async host => {
	const root = createRunRoot("receiver-" + host);
	const token = crypto.randomUUID();
	const agentId = "receiver-agent";
	let registration: { sessionId: string; data: { inputPort: number; pid: number; harness: string } } | undefined;
	let released = false;
	const states: { value: string; roundSequence: number }[] = [];
	const panel = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		if (new URL(request.url).pathname !== "/api/sessions/events") return new Response(null, { status: 404 });
		const event = await request.json() as { kind: string; sessionId: string; data: { inputPort: number; pid: number; harness: string; value: string; roundSequence: number } };
		if (event.kind === "report" && event.sessionId) {
			registration = event;
			return Response.json({ outcome: "registered", agentId, token, onlineCount: 1, historySaved: true });
		}
		if (request.headers.get("authorization") !== "Bearer " + token || request.headers.get("x-argo-agent-id") !== agentId) return new Response(null, { status: 403 });
		if (event.kind === "report") states.push(event.data);
		if (event.kind === "unregister") released = true;
		return Response.json({ outcome: "accepted" });
	} });
	const reply = Promise.withResolvers<void>();
	const resumeTool = Promise.withResolvers<void>();
	writeFileSync(join(root.workDir, "steer.txt"), "AH12-TOOL-RESULT");
	const capture = startCaptureServer({ dir: root.captureDir, respond: async ({ index }) => {
		await reply.promise;
		if (index === 3) {
			await resumeTool.promise;
			return { toolCall: { name: "read", arguments: JSON.stringify({ path: "steer.txt" }) } };
		}
		return { replyText: "DONE" };
	} });
	let session: PiSession | ControlledSession | undefined;
	try {
		const skill = { name: "dock-review", args: "--review AH04", instructions: "AH04-EXTRA" };
		const folder = join(root.agentDir, "skills", skill.name);
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "SKILL.md"), "---\nname: dock-review\ndescription: Review selected material.\n---\n\nAH04-SKILL-BODY\n");
		const home = join(root.path, "home");
		mkdirSync(home);
		const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, DOCK_CAPTURE_BASE_URL: capture.baseUrl };
		const extensions = [join(import.meta.dir, "fixtures/extension-root/provider.ts"), deploy(join(root.path, "deployment"), host, panel.url.origin)];
		if (host === "pi") {
			const cli = resolvePiCli();
			console.log(`AH04 Pi ${await piVersion(cli)}: ${cli.command.join(" ")}`);
			session = await PiSession.start({ cli, runRoot: root, selector: DOCK_MODEL_SELECTOR, entrypoint: extensions, env });
		} else {
			const harness = await resolveInstalledOmp();
			console.log(`AH04 OMP ${harness.version}: ${harness.path} ${harness.argvPrefix.join(" ")}`);
			session = await ControlledSession.start({ harness, runRoot: root, model: DOCK_MODEL_SELECTOR, extensions, env, extraArgs: ["--offline"] });
		}
		await until("initial state", () => states.length > 0);
		const { sessionId, data } = registration!;
		expect(data.harness).toBe(host);
		expect(data.inputPort).toBeGreaterThan(0);
		if (process.platform === "win32") {
			const query = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
				`(Get-NetTCPConnection -State Listen -OwningProcess ${Number(data.pid)} -LocalPort ${Number(data.inputPort)}).LocalAddress`]);
			const address = await new Response(query.stdout).text();
			expect(await query.exited).toBe(0);
			expect(address.trim()).toBe("127.0.0.1");
		}
		const target = { sessionId, harness: host, agentId };
		const send = (input: string | typeof skill) => deliver(data.inputPort, token, { ...target, input });

		const text = "/skill:dock-review literal 雪\nAH04-TEXT";
		expect(await send(text)).toEqual({ status: "submitted" });
		await until("held model request", () => capture.requests().length === 1);
		const first = capture.requests()[0]!;
		expect(first.raw).toContain(JSON.stringify(text).slice(1, -1));
		expect(first.raw).not.toContain("AH04-SKILL-BODY");
		reply.resolve();
		const settled = (n: number) => states.some(s => s.roundSequence === n && s.value === "awaiting-input");
		await until("first round", () => settled(1));
		expect(await send(skill)).toEqual({ status: "submitted" });
		await until("second round", () => settled(2));
		expect(capture.requests()).toHaveLength(2);
		const { messages } = capture.requests()[1]!.json as { messages: { role: string; content: unknown }[] };
		for (const marker of ["AH04-SKILL-BODY", skill.args, skill.instructions]) {
			expect(messages.filter(m => JSON.stringify(m.content).includes(marker)).map(m => m.role)).toEqual(["user"]);
		}
		// S3 -> S4: an accidental followUp would miss the next tool continuation.
		expect(await send("AH12 start work")).toEqual({ status: "submitted" });
		await until("held third round", () => capture.requests().length === 3);
		const steer = "AH12 intervene";
		expect(await deliver(data.inputPort, token, { ...target, input: steer, mode: "steer" })).toEqual({ status: "submitted" });
		expect(capture.requests()).toHaveLength(3);
		resumeTool.resolve();
		await until("steered round completion", () => settled(3));
		expect(capture.requests()).toHaveLength(4);
		const continuation = capture.requests()[3]!;
		expect(continuation.raw).toContain("AH12-TOOL-RESULT");
		const next = continuation.json as { messages: { role: string; content: unknown }[] };
		expect(next.messages.filter(m => JSON.stringify(m.content).includes(steer)).map(m => m.role)).toEqual(["user"]);
		const missing = { name: "not-installed", args: "", instructions: "AH04-MISSING" };
		expect(await send(missing)).toEqual({ status: "submitted" });
		await until("unregistered command", () => settled(4));
		expect(capture.requests()).toHaveLength(5);
		const last = capture.requests()[4]!.json as typeof next;
		expect(last.messages.filter(m => JSON.stringify(m.content).includes("/skill:not-installed AH04-MISSING")).map(m => m.role)).toEqual(["user"]);
		expect(capture.requests().some(r => r.raw.includes(token))).toBe(false);
		expect(JSON.stringify(readSessionLog(root.sessionDir).entries).includes(token)).toBe(false);
		if (session instanceof PiSession) await session.request({ type: "prompt", message: "/connect-argo off" });
		else await session.prompt("/connect-argo off");
		await until("authenticated release", () => released);
		const stale = await sealInput(token, { ...target, input: "STALE" });
		await expect(stale.post(data.inputPort)).rejects.toThrow();
		console.log(`AH04 ${host}: literal and user Skill consumed, rounds 1/2, AH12 steer consumed before tool continuation, listener revoked`);
	} finally {
		reply.resolve();
		resumeTool.resolve();
		try {
			if (session) {
				const exit = await session.stop();
				console.log(`AH04 ${host}: exit ${exit.exitCode}, timeout ${exit.timedOut}`);
				expect(exit).toMatchObject({ exitCode: 0, timedOut: false });
			}
		} finally {
			panel.stop(true);
			capture.stop();
			root.dispose();
		}
	}
}, 45_000);
