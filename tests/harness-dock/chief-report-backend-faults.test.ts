import { expect, test } from "bun:test";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { watch } from "node:fs";
import { once } from "node:events";
import { workflowBackend } from "../workflow-agent/support/backend";
import { roleContractDock, type RoleContractDock } from "../workflow-agent/support/role-contract-dock";
import { nativeRegistrationFile, setNativeRegistrationFile } from "../workflow-agent/support/native-agent-fixture";

// S2/S3: installed native tools, actual backend/storage, controlled external
// Herdr, refusing durable chief and provider. P22 oracle: storage failure has no report/notification;
// definite notification failure preserves the saved fact; losing the response
// AFTER backend commit cannot prove absence or rollback. No internal mock is used.
const body = { background: "Private summary requested; publishing forbidden.", execution: "Brief Behavior / actual independent Agent",
	summary: "The requested private summary is ready.", deliverables: ["C:/owned/draft.md"], pendingDecisions: ["Does the draft meet requirements?"] };
for (const host of ["omp", "pi"] as const) for (const automatic of [false, true]) test(`AH14 ${host} P22 real backend (auto: ${automatic}) distinguishes save failure notification failure and post-commit response loss`, async () => {
	const backend = await workflowBackend();
	let dock: RoleContractDock | undefined;
	let chief: { agentId: string; runId: string } | undefined;
	let pending: Promise<void> | undefined;
	const sockets = new Set<Socket>();
	let drop = false;
	const wire: { path: string; request: unknown; status: number; response: unknown; dropped: boolean }[] = [];
	const proxy = createServer(async (request, response) => {
		try {
			if (request.url === "/input") return await backend.receiveInput(request, response);
			if (request.method !== "POST" || !request.url?.startsWith("/api/chief/delivery/")) { response.writeHead(404).end(); return; }
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(Buffer.from(chunk));
			const payload = Buffer.concat(chunks).toString();
			const upstream = await fetch(backend.endpoint + request.url, { method: request.method,
				headers: { "content-type": "application/json", authorization: String(request.headers.authorization ?? ""), "x-argo-agent-id": String(request.headers["x-argo-agent-id"] ?? "") }, body: payload });
			const actual = await upstream.text();
			const dropped = drop && request.url.endsWith("/report");
			wire.push({ path: request.url, request: JSON.parse(payload), status: upstream.status, response: JSON.parse(actual), dropped });
			if (dropped) { request.socket.destroy(); return; }
			response.writeHead(upstream.status, { "content-type": "application/json" }); response.end(actual);
		} catch (error) { response.destroy(error instanceof Error ? error : new Error(String(error))); }
	});
	proxy.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
	const listening = Promise.withResolvers<void>(); proxy.listen(0, "127.0.0.1", listening.resolve); await listening.promise;
	const address = proxy.address();
	if (!address || typeof address === "string") throw new Error("Owned proxy did not bind");
	const proxyEndpoint = `http://127.0.0.1:${address.port}`;
	setNativeRegistrationFile(proxyEndpoint, nativeRegistrationFile(backend.endpoint));
	try {
		dock = await roleContractDock(host, proxyEndpoint, "chief-report");
		const data = (await dock.state()).data;
		if (!data || typeof data !== "object" || !("sessionId" in data) || typeof data.sessionId !== "string") throw new Error("Native sender identity unavailable");
		const nativeId = data.sessionId;
		await backend.post("/api/docks", { id: "owned", path: dock.root.workDir });
		const tasks: Record<string, { id: string; harness: string; suite?: string; model: string; thinking: string; skill?: string }> = {};
		for (const [name, taskType, harness] of [["chief", "chief", "pi-durable"], ["sender", "normal", host]]) {
			const result = await backend.post("/api/tasks", { name, taskType, harness, ...(harness === "pi-durable" ? { model: "gpt-6.2-sol", thinking: "high" } : { model: "default" }), prompt: "" });
			tasks[name!] = result.tasks.find((task: { name: string }) => task.name === name);
		}
		async function terminal(launchId: string) {
			const deadline = Date.now() + 20_000;
			while (Date.now() < deadline) {
				const response = await fetch(backend.endpoint + "/api/agents/" + encodeURIComponent(launchId));
				if (!response.ok) throw new Error(`Launch lookup failed: ${response.status} ${await response.text()}`);
				const result = await response.json();
				if (result.stage === "failed") throw new Error(JSON.stringify(result));
				if (result.stage === "succeeded") return result;
				await Bun.sleep(25);
			}
			throw new Error("Owned Agent did not finish startup");
		}
		chief = await backend.post("/api/agents/console", { dockId: "owned", taskId: tasks.chief.id, purpose: "chief" });
		writeFileSync(join(backend.root.path, "behaviors/sender.json"), JSON.stringify({ id: "sender", name: "sender", when: "", description: "", input_rule: "", output_rule: "", task_id: tasks.sender.id }));
		const nativeFile = join(backend.root.path, "native-sender.jsonl");
		writeFileSync(nativeFile, JSON.stringify({ type: "session", version: 3, id: nativeId, cwd: dock.root.workDir }) + "\n");
		writeFileSync(join(backend.root.path, "behavior.json"), JSON.stringify({ native_session: { source: `herdr:${host}`, agent: host, kind: "path", value: nativeFile }, native_cwd: dock.root.workDir, input_port: address.port }));
		const workDir = dock.root.workDir;
		async function operation(requestId: string, input: unknown) {
			const receipt = join(workDir, "operation.json");
			const updates = watch(workDir);
			try {
				await backend.post(`/api/agents/console/${chief!.agentId}/input`, { runId: chief!.runId, requestId, text: JSON.stringify(input) });
				const signal = AbortSignal.timeout(20_000);
				while (!existsSync(receipt)) await once(updates, "change", { signal });
				const result = JSON.parse(readFileSync(receipt, "utf8"));
				rmSync(receipt);
				expect(result).toMatchObject({ ok: true, operationId: requestId });
				return result;
			} finally { updates.close(); }
		}
		const args = { behaviorId: "sender", dockId: "owned", input: "Summarize only", materials: [] };
		const original = (await operation("proposal", { type: "nativePrepareDelegation", args })).value.delegation;
		const task = tasks.sender;
		const selection = { kind: "task", taskId: task.id, expectedTask: task, dock: "owned", userInput: original.userInput,
			quickTitle: "", harness: task.harness, suite: task.suite ?? null, model: task.model, thinking: task.thinking,
			skill: task.skill ?? null, skillArgs: "", fileInputs: [], outputRule: original.outputRule, ...(automatic && { autoComplete: true }) };
		const { digest } = (await operation("review", { type: "nativeReviewDelegation", args, original, selection })).value;
		const launch = { type: "nativeLaunchTask", delegationId: "chief:1", args, review: { original, selection, digest } };
		const launched = await operation("delegate", launch);
		expect(launched).toMatchObject({ ok: true, value: { stage: "starting" } });
		expect(launched.value.launchId).toBeString();
		expect((await terminal(launched.value.launchId)).inputSubmitted).toBe(true);
		expect((await operation("reconcile", launch)).value.launchId).toBe(launched.value.launchId);
		const inputs = readFileSync(join(backend.root.path, "calls.jsonl"), "utf8").trim().split("\n")
			.map(line => JSON.parse(line)).filter(call => call.kind === "connect_input");
		expect(inputs).toMatchObject([{ harness: host, sessionId: nativeId, agentId: backend.agentId(nativeId), input: expect.stringContaining("Summarize only") }]);
		const reports = () => fetch(backend.endpoint + "/api/chief/reports").then(r => r.json());
		const notifications = join(dock.root.workDir, "notifications.jsonl");
		const calls = () => existsSync(notifications) ? readFileSync(notifications, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
		const journal = join(backend.root.path, "session-history.chief-reports.jsonl");
		const notificationsBefore = calls().length;
		const closed = join(backend.root.path, "closed.jsonl");
		mkdirSync(journal);
		pending = dock.call({ body });
		if (!automatic) {
			const dialog = await dock.confirmation();
			expect(dialog.message).toBe("当前会话的成果是否已达到预期，可以交接并推进后续流程？");
			dock.answerConfirmation(String(dialog.id), true);
		}
		await pending; pending = undefined;
		expect(wire[0]?.response).toMatchObject({ executionId: launched.value.launchId, autoApproved: automatic, autoClose: automatic, approved: false, completed: false });
		expect(wire[1]?.response).toMatchObject({ executionId: launched.value.launchId, approved: true, approvalSource: automatic ? "auto" : "manual" });
		expect(existsSync(closed)).toBe(false);
		const failed = dock.lastResult();
		expect(failed).toMatchObject({ isError: true, details: { body: { saved: false, code: "report-save-failed", notification: { status: "not-attempted" } } } });
		expect(calls()).toHaveLength(notificationsBefore);
		rmSync(journal, { recursive: true });
		expect((await reports()).reports).toEqual([]);
		drop = true;
		await dock.call({ body });
		const uncertain = dock.lastResult();
		expect(uncertain).toMatchObject({ isError: true, details: { body: { guidance: expect.stringContaining("不表示回滚或未生效") } } });
		const after = (await reports()).reports;
		expect(after).toHaveLength(1);
		expect(after[0].body).toEqual({ ...body, result: "success", outputs: [] });
		expect(wire[wire.length - 1]).toMatchObject({ dropped: true, response: { saved: true, completed: true, notification: { status: "failed" } } });
		await dock.call({ body: { ...body, summary: "Replacement refused" } });
		if (automatic) {
			expect(dock.lastResult()).toMatchObject({ isError: true, details: { httpStatus: 401, body: { code: "invalid-agent-credentials" } } });
			expect(readFileSync(closed, "utf8").trim().split("\n")).toHaveLength(1);
		} else {
			expect(dock.lastResult()).toMatchObject({ details: { body: { reportId: after[0].id, completed: true, sent: false } } });
			expect(existsSync(closed)).toBe(false);
		}
		expect(wire.map(row => row.path)).toEqual(["context", "approve", "report", "context", "report", "context"].map(step => `/api/chief/delivery/${step}`));
		expect(calls()).toEqual([after[0].id]); expect((await reports()).reports).toEqual(after);
		console.log(JSON.stringify({ host, body, failed, uncertain, wire, reports: after }));
	} finally {
		setNativeRegistrationFile(proxyEndpoint, undefined);
		const evidence = process.env.CHIEF_REPORTS_EVIDENCE_DIR;
		if (evidence) { mkdirSync(evidence, { recursive: true }); writeFileSync(join(evidence, `P22-${host}-${automatic ? "auto" : "manual"}.json`), JSON.stringify({ host, wire, nativeRequests: dock?.capture.requests(),
			backendCalls: existsSync(join(backend.root.path, "calls.jsonl")) ? readFileSync(join(backend.root.path, "calls.jsonl"), "utf8") : null }, null, 2)); }
		try {
			if (pending) { await dock?.cancel(); await pending; }
			if (chief) await backend.post(`/api/agents/console/${chief.agentId}/release`, { runId: chief.runId });
		}
		finally { try { await dock?.close(); } finally {
			for (const socket of sockets) socket.destroy();
			const closed = Promise.withResolvers<void>(); proxy.close(error => error ? closed.reject(error) : closed.resolve());
			try { await closed.promise; } finally { await backend.close(); }
		} }
	}
}, 300_000);
