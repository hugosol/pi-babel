import { expect, test } from "bun:test";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../harness-dock/baseline";
import { PiSession, resolvePiCli, startPiRun } from "../harness-dock/pi-session";
import { startCaptureServer } from "../harness-dock/capture-server";
import { DOCK_CAPTURE_BASE_URL_ENV, DOCK_MODEL_SELECTOR } from "../harness-dock/fixtures/extension-root/provider";
import { resolveInstalledOmp } from "../harness-dock/installed-omp";
import { createRunRoot } from "../harness-dock/run-root";
import { ControlledSession } from "../harness-dock/session";

// Seam: Pi's actual RPC prompt, with separately attributed loopback provider traffic. Seed a
// real journal above the threshold with auto-compaction off. Turning it back on must not let
// an input rejected by the production adapter trigger either transport. The admitted control
// then proves the seeded history really would have compacted on input, not just on an idle timer.
test("session-identity-fork-groups P44/P57 Pi refuses before ordinary requests and actual input-triggered auto-compaction", async () => {
	const run = startPiRun(resolvePiCli(), "input-compaction", {
		provider: "readiness-test", model: "capture", contextWindow: 32_768, maxTokens: 1024,
		endpoint: { usage: { input: 28_000, output: 32 }, replyText: "Background facts preserved for this isolated compaction fixture. ".repeat(12) },
	});
	let session: PiSession | undefined;
	try {
		const deployment = join(run.root.path, "deployment");
		mkdirSync(deployment, { recursive: true });
		for (const tree of ["adapters", "framework", "node_modules/yaml"]) {
			cpSync(join(REPO_ROOT, tree), join(deployment, tree), { recursive: true, dereference: true,
				filter: path => path !== join(REPO_ROOT, "framework", ".runtime") });
		}
		writeFileSync(join(run.root.agentDir, "settings.json"), JSON.stringify({
			compaction: { enabled: false, reserveTokens: 8192, keepRecentTokens: 64 },
		}));
		const gate = join(deployment, "allow-input");
		writeFileSync(gate, "ready");
		const entry = join(deployment, "readiness.ts");
		writeFileSync(entry, `import { readFileSync } from "node:fs";
import { piAdapter } from "./adapters/pi/index.ts";
import { defineExtension, defineImplementation } from "./framework/interface/index.ts";
export default function(api) {
	const binding = piAdapter(defineExtension({ id: "readiness-probe", displayName: "Readiness probe" }), {
		implementation: defineImplementation({ create: () => ({}), inputReadiness: {
			stage: "role", wait: () => readFileSync(${JSON.stringify(gate)}, "utf8") === "ready",
		} }),
	})(api);
	api.registerCommand("readiness-retry", { handler: async () => { if (binding.bound) binding.inputReadiness.retry(); } });
}
`);
		session = await PiSession.start({ cli: run.cli, runRoot: run.root, entrypoint: entry, selector: run.selector,
			env: { HOME: run.root.path, USERPROFILE: run.root.path, APPDATA: run.root.path, LOCALAPPDATA: run.root.path } });
		await session.request({ type: "set_auto_compaction", enabled: false });
		for (const label of ["first", "second", "third"]) {
			await session.run(`Seed ${label} historical turn: ${"isolate test facts ".repeat(32)}`);
		}
		const baseline = run.capture.requests().length;
		expect(baseline).toBe(3);
		await session.request({ type: "set_auto_compaction", enabled: true });
		writeFileSync(gate, "hold");
		await session.run("/readiness-retry");
		const mark = session.frameMark();
		expect(await session.run("must not reach the provider")).toBe("handled");
		expect(session.notificationsSince(mark)).toEqual([expect.stringContaining("role context is not ready")]);
		expect(run.capture.requests()).toHaveLength(baseline);

		writeFileSync(gate, "ready");
		await session.run("/readiness-retry");
		await session.run("this new submission is admitted");
		const tail = run.capture.requests().slice(baseline);
		const ordinary = tail.findIndex(request => !request.raw.includes("You are a context summarization assistant."));
		expect(ordinary).toBeGreaterThan(0);
		expect(tail.slice(0, ordinary).every(request => !request.raw.includes("this new submission is admitted"))).toBe(true);
		expect(tail[ordinary]?.raw).toContain("this new submission is admitted");
		expect(tail.some(request => request.raw.includes("must not reach the provider"))).toBe(false);
	} finally {
		try {
			if (session) {
				const exit = await session.stop();
				if (exit.exitCode !== 0 || exit.timedOut) throw new Error(`Pi compaction fixture did not stop cleanly (${exit.exitCode})`);
			}
		} finally { run.capture.stop(); run.root.dispose(); }
	}
}, 25_000);

// Native OMP RPC with the shipped panel and manager assemblies. A refused role read must
// not invoke the agent; explicit retry admits only freshly submitted input, and a hostile
// response echoing the token must not put that token in the provider prompt or feedback.
test("session-identity-fork-groups P40/P44/P47 OMP refuses failed input and sends only current credential-free role context", async () => {
	const root = createRunRoot("omp-input-readiness");
	const capture = startCaptureServer({ dir: root.captureDir });
	const token = "fixture-omp-readiness-token-2026";
	const panelReady = Promise.withResolvers<void>();
	let rolesReady = false;
	let roleReads = 0;
	const backend = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		const route = new URL(request.url).pathname;
		if (route !== "/api/sessions/events" && route !== "/api/workflow/node/context") return new Response(null, { status: 404 });
		const body = await request.json();
		if (body.kind === "register") return Response.json({ outcome: "registered", historySaved: true, agentId: "omp-input-agent", onlineCount: 1, token });
		if (body.agentId !== "omp-input-agent" || request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
		if (route === "/api/sessions/events") {
			if (body.kind === "state") panelReady.resolve();
			return Response.json({ outcome: "accepted" });
		}
		roleReads++;
		return rolesReady ? Response.json({ runId: "isolated-node-run", nodeId: "isolated-node", executionId: "isolated-execution", token })
			: Response.json({ code: "role-read-failed", message: token }, { status: 503 });
	} });
	let session: ControlledSession | undefined;
	try {
		const deployment = join(root.path, "deployment");
		mkdirSync(deployment, { recursive: true });
		for (const tree of ["adapters", "framework", "node_modules/yaml", "extensions/agent-connection.ts", "extensions/connect-argo", "extensions/workflow-agent", "entrypoints"]) {
			cpSync(join(REPO_ROOT, tree), join(deployment, tree), { recursive: true, dereference: true,
				filter: path => path !== join(REPO_ROOT, "framework", ".runtime") });
		}
		const endpoint = `endpoint: "${backend.url.origin}"\nrequestTimeoutMs: 2000\n`;
		writeFileSync(join(deployment, "extensions/connect-argo/config.yaml"), endpoint);
		writeFileSync(join(deployment, "extensions/workflow-agent/config.yaml"), `${endpoint}collectTimeoutMs: 2000\nreportConfirmationTimeoutMs: 2000\napproveConfirmationTimeoutMs: 2000\n`);
		session = await ControlledSession.start({ harness: await resolveInstalledOmp(), runRoot: root,
			extensions: [join(REPO_ROOT, "tests/harness-dock/fixtures/extension-root/provider.ts"),
				join(deployment, "entrypoints/omp-auto/node-agent.ts"), join(deployment, "entrypoints/omp-auto/connect-argo.ts")],
			model: DOCK_MODEL_SELECTOR, env: { [DOCK_CAPTURE_BASE_URL_ENV]: capture.baseUrl }, promptTimeoutMs: 5000 });
		await session.request({ type: "negotiate_protocol", protocolVersion: 2 });
		const refused = await session.request({ type: "prompt", message: "OMP must not send this input" });
		expect(refused.data).toEqual({ agentInvoked: false });
		await panelReady.promise;
		expect(session.frames()).toContainEqual(expect.objectContaining({ method: "notify", message: expect.stringContaining("role context is not ready") }));
		expect(capture.requests()).toHaveLength(0);
		rolesReady = true;
		await session.request({ type: "prompt", message: "/connect-argo" });
		expect(capture.requests()).toHaveLength(0);
		expect((await session.prompt("new OMP input after retry")).agentInvoked).toBe(true);
		expect(roleReads).toBe(2);
		expect(capture.requests()).toHaveLength(1);
		const wire = capture.requests()[0]!.raw;
		expect(wire).toContain("new OMP input after retry");
		expect(wire).toContain("isolated-node-run");
		expect(wire.includes(token)).toBe(false);
		expect(JSON.stringify(session.frames()).includes(token)).toBe(false);
		expect(wire).not.toContain("OMP must not send this input");
	} finally {
		try {
			if (session) {
				const exit = await session.stop();
				if (exit.exitCode !== 0 || exit.timedOut) throw new Error(`OMP readiness fixture did not stop cleanly (${exit.exitCode})`);
			}
		} finally { backend.stop(true); capture.stop(); root.dispose(); }
	}
}, 25_000);
