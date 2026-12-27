import { afterAll, beforeAll, expect, test } from "bun:test";
import { beginHarnessAcceptance, type HarnessAcceptanceRun } from "../../scripts/support/harness-acceptance";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../harness-dock/baseline";
import { startCaptureServer } from "../harness-dock/capture-server";
import { createRunRoot } from "../harness-dock/run-root";
import { type PiCli, PiSession, resolvePiCli, writePiModels } from "../harness-dock/pi-session";

let cli: PiCli;
let acceptance: HarnessAcceptanceRun | undefined;
const check = "Pi node: native tools, first Prompt identity, strict parameters and original results";
let status: "blocked" | "failed" | "passed" = "blocked";
beforeAll(async () => {
	cli = resolvePiCli();
	acceptance = await beginHarnessAcceptance("pi", "workflow-agent", cli);
}, 20_000);
afterAll(async () => {
	await acceptance?.finish({
		status, checks: status === "passed" ? [check] : [], complete: status === "passed",
		detail: status === "passed" ? undefined : "The native node check did not pass (failed, filtered or interrupted run).",
	});
}, 20_000);

test(check, async () => {
	status = "failed";
	const root = createRunRoot("workflow-pi-node");
	const deployment = join(root.path, "deployment");
	const calls: { path: string; body: Record<string, unknown> }[] = [];
	const sessionEvents: Record<string, unknown>[] = [];
	const initialState = Promise.withResolvers<void>();
	const agentId = "pi-workflow-agent";
	let registration = 0;
	let token: string | undefined;
	let answer: unknown;
	let responseStatus = 200;
	const backend = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		const path = new URL(request.url).pathname;
		const payload = await request.json() as Record<string, unknown>;
		if (path === "/api/sessions/events" && payload.kind === "report" && payload.sessionId) {
			sessionEvents.push(payload);
			token = `pi-workflow-test-token-${++registration}`;
			return Response.json({ outcome: "registered", onlineCount: 1, agentId, token, historySaved: true });
		}
		if (!token || payload.agentId !== agentId || request.headers.get("x-argo-agent-id") !== agentId || request.headers.get("authorization") !== `Bearer ${token}` || "sessionId" in payload) {
			return Response.json({ code: "invalid-agent-credentials" }, { status: 401 });
		}
		if (path === "/api/sessions/events") {
			sessionEvents.push(payload);
			if (payload.kind === "report") initialState.resolve();
			return Response.json({ outcome: "accepted" });
		}
		if (path === "/api/workflow/node/context") return Response.json({ runId: "fixture-role-run", nodeId: "fixture-node", executionId: "fixture-execution" });
		calls.push({ path, body: payload });
		return Response.json(answer, { status: responseStatus });
	} });
	let next: { name: string; arguments: string } | undefined;
	const capture = startCaptureServer({ dir: root.captureDir, respond() {
		const toolCall = next; next = undefined;
		return toolCall ? { toolCall } : { replyText: "Controlled completion." };
	} });
	let session: PiSession | undefined;
	try {
		for (const tree of ["framework", "adapters", "extensions/workflow-agent", "extensions/connect-argo", "extensions/agent-connection.ts", "entrypoints"]) {
			cpSync(join(REPO_ROOT, tree), join(deployment, tree), { recursive: true, filter: candidate => candidate !== join(REPO_ROOT, "framework/.runtime") });
		}
		cpSync(join(REPO_ROOT, "node_modules/yaml"), join(deployment, "node_modules/yaml"), { recursive: true, dereference: true });
		const endpoint = `http://127.0.0.1:${backend.port}`;
		writeFileSync(join(deployment, "extensions/workflow-agent/config.yaml"), `endpoint: ${endpoint}\nrequestTimeoutMs: 500\ncollectTimeoutMs: 5000\n`);
		writeFileSync(join(deployment, "extensions/connect-argo/config.yaml"), `endpoint: ${endpoint}\nrequestTimeoutMs: 1000\n`);
		writePiModels(root.agentDir, { "workflow-fixture": {
			baseUrl: capture.baseUrl, api: "openai-completions", apiKey: "controlled-not-a-secret",
			models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 32000, maxTokens: 1024,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		} });
		const running = session = await PiSession.start({ cli, runRoot: root,
			entrypoint: [join(deployment, "entrypoints/pi-auto/connect-argo.ts"), join(deployment, "entrypoints/pi-auto/node-agent.ts")],
			selector: "workflow-fixture/fixture", env: { PI_ARGONAUTS_LAUNCH_ID: undefined, PI_ARGONAUTS_LAUNCH_TARGET_ID: undefined } });
		const readinessDeadline = Promise.withResolvers<never>();
		const deadline = setTimeout(() => readinessDeadline.reject(new Error(`Pi connect-argo did not publish authenticated state: ${running.diagnostics()}`)), 2500);
		try { await Promise.race([initialState.promise, readinessDeadline.promise]); }
		finally { clearTimeout(deadline); }
		const history = async () => readFileSync(await running.sessionFile(), "utf8");
		async function report(params: unknown) {
			next = { name: "report", arguments: JSON.stringify(params) };
			const mark = running.frameMark();
			await running.run("Execute the selected report call.");
			const frame = running.frames().slice(mark).reverse().find(item => item.type === "tool_execution_end");
			expect(frame).toBeDefined();
			return frame as { result: { details: { httpStatus?: number; body: unknown } }; isError: boolean };
		}
		const valid = { body: "  original report\n", can_complete: false, outputs: [{ id: "draft", path: "E:/external/pi-draft.txt" }] };
		const savedReport = { saved: true, notification: { ok: false, error: "notification unavailable" }, diagnostic: { ok: false } };
		answer = savedReport;
		const first = await report(valid);
		expect(first.result.details).toEqual({ httpStatus: 200, body: { ...savedReport, submitted: { canComplete: false, outputCount: 1 }, guidance: "报告已保存；通知结果见 notification。" } });
		expect(first.isError).toBe(false);
		expect(calls).toEqual([{ path: "/api/workflow/node/report", body: { body: valid.body, canComplete: false, outputs: valid.outputs, agentId } }]);
		const state = await running.request({ type: "get_state" });
		if (!state.data || typeof state.data !== "object" || !("sessionId" in state.data)) throw new Error("Pi get_state did not publish sessionId");
		expect(sessionEvents.find(event => event.kind === "report" && event.sessionId)?.sessionId).toBe(state.data.sessionId);
		const visible = capture.requests()[0]!.json as { tools: { function: { name: string } }[] };
		expect(visible.tools.map(tool => tool.function.name)).toContain("report");
		const prompt = "正常成果准备好后，调用 approve";
		expect(capture.requests()[0]!.raw).toContain(prompt);
		const firstHistory = await history();
		expect(firstHistory).toContain('"role":"toolResult"');
		expect(firstHistory).toContain(prompt);
		for (const params of [{ ...valid, sessionId: "forged" }, { body: 123, can_complete: true }, { body: "old shape" }, { body: "wrong boolean", can_complete: "false" },
			{ ...valid, outputs: null }, { ...valid, outputs: [{ id: "draft", path: "E:/a.txt" }, { id: "draft", path: "E:/b.txt" }] }, { ...valid, outputs: "E:/path.txt" }, { ...valid, outputs: { draft: 123 } }]) {
			expect((await report(params)).isError).toBe(true);
			expect(calls).toHaveLength(1);
		}
		expect((await report({ body: "", can_complete: true, outputs: [] })).isError).toBe(false);
		expect(calls[1]!.body).toEqual({ body: "", canComplete: true, outputs: [], agentId });
		answer = { saved: false, error: { kind: "save", message: "disk failed" } };
		expect((await report(valid)).isError).toBe(true);
		answer = { error: { kind: "conflict" }, retained: true };
		responseStatus = 409;
		const rejected = await report(valid);
		expect(rejected.result.details).toEqual({ httpStatus: 409, body: answer });
		expect(rejected.isError).toBe(true);
		expect((await history()).split(prompt)).toHaveLength(2);
	} finally {
		try {
			if (session) {
				const outcome = await session.stop();
				expect(outcome.timedOut).toBe(false);
				expect(outcome.exitCode, outcome.stderr).toBe(0);
			}
		} finally { capture.stop(); backend.stop(true); root.dispose(); }
	}
	status = "passed";
}, 180_000);
