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
const body = { background: "Private summary requested; publishing forbidden.", execution: "Brief Bot / actual independent Agent",
	result: "blocked", summary: "Draft exists; publication permission missing.", deliverables: ["C:/owned/draft.md"], pendingDecisions: ["Does the draft meet requirements?"] };
for (const host of ["omp", "pi"] as const) test(`AH14 ${host} P22 real backend distinguishes save failure notification failure and post-commit response loss`, async () => {
	const backend = await workflowBackend();
	let dock: RoleContractDock | undefined;
	let chief: { agentId: string; runId: string } | undefined;
	let pending: Promise<void> | undefined;
	const sockets = new Set<Socket>();
	let drop = false;
	const wire: unknown[] = [];
	const proxy = createServer(async (request, response) => {
		try {
			if (request.url === "/input") return await backend.receiveInput(request, response);
			if (request.method !== "POST" || request.url !== "/api/chief/reports") { response.writeHead(404).end(); return; }
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(Buffer.from(chunk));
			const payload = Buffer.concat(chunks).toString();
			const upstream = await fetch(backend.endpoint + request.url, { method: request.method,
				headers: { "content-type": "application/json", authorization: String(request.headers.authorization ?? ""), "x-herdr-agent-id": String(request.headers["x-herdr-agent-id"] ?? "") }, body: payload });
			const actual = await upstream.text();
			wire.push({ path: request.url, request: JSON.parse(payload), status: upstream.status, response: JSON.parse(actual), dropped: drop });
			if (drop) { request.socket.destroy(); return; }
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
		dock = await roleContractDock(host, proxyEndpoint, 2000, "chief-report");
		const data = (await dock.state()).data;
		if (!data || typeof data !== "object" || !("sessionId" in data) || typeof data.sessionId !== "string") throw new Error("Native sender identity unavailable");
		const nativeId = data.sessionId;
		await backend.post("/api/docks", { id: "owned", path: dock.root.workDir });
		const tasks: Record<string, string> = {};
		for (const [name, taskType, harness] of [["chief", "chief", "pi-durable"], ["sender", "normal", host]]) {
			const result = await backend.post("/api/tasks", { name, taskType, harness, ...(harness === "pi-durable" ? { model: "gpt-6.2-sol", thinking: "high" } : { model: "default" }), prompt: "" });
			tasks[name!] = result.tasks.find((task: { name: string }) => task.name === name).id;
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
		chief = await backend.post("/api/agents/console", { dockId: "owned", taskId: tasks.chief, purpose: "chief" });
		writeFileSync(join(backend.root.path, "bots/sender.json"), JSON.stringify({ id: "sender", name: "sender", when: "", description: "", input_rule: "", output_rule: "", task_id: tasks.sender }));
		const nativeFile = join(backend.root.path, "native-sender.jsonl");
		writeFileSync(nativeFile, JSON.stringify({ type: "session", version: 3, id: nativeId, cwd: dock.root.workDir }) + "\n");
		writeFileSync(join(backend.root.path, "behavior.json"), JSON.stringify({ native_session: { source: `herdr:${host}`, agent: host, kind: "path", value: nativeFile }, native_cwd: dock.root.workDir, input_port: address.port }));
		const operation = { type: "nativeLaunchTask", delegationId: "chief:1", args: { botId: "sender", dockId: "owned", input: "Summarize only", materials: [] } };
		await backend.post(`/api/agents/console/${chief!.agentId}/input`, { runId: chief!.runId, requestId: "delegate", text: JSON.stringify(operation) });
		const receipt = join(dock.root.workDir, "operation.json");
		const updates = watch(dock.root.workDir);
		const signal = AbortSignal.timeout(20_000);
		try {
			while (!existsSync(receipt)) await once(updates, "change", { signal });
		} finally {
			updates.close();
		}
		const launched = JSON.parse(readFileSync(receipt, "utf8"));
		expect(launched).toMatchObject({ ok: true, value: { stage: "starting" } });
		expect(launched.value.launchId).toBeString();
		expect((await terminal(launched.value.launchId)).inputSubmitted).toBe(true);
		const inputs = readFileSync(join(backend.root.path, "calls.jsonl"), "utf8").trim().split("\n")
			.map(line => JSON.parse(line)).filter(call => call.kind === "connect_input");
		expect(inputs).toMatchObject([{ harness: host, sessionId: nativeId, agentId: backend.agentId(nativeId), input: expect.stringContaining("Summarize only") }]);
		const reports = () => fetch(backend.endpoint + "/api/chief/reports").then(r => r.json());
		const notifications = join(dock.root.workDir, "notifications.jsonl");
		const calls = () => existsSync(notifications) ? readFileSync(notifications, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
		async function approved() {
			pending = dock!.call({ body });
			const dialog = await dock!.confirmation();
			expect(dialog.message).toContain(JSON.stringify({ body, agentId: backend.agentId(nativeId) }, null, 2));
			const before = wire.length;
			dock!.answerConfirmation(String(dialog.id), true); await pending; pending = undefined;
			expect(wire).toHaveLength(before + 1);
			return dock!.lastResult();
		}
		const journal = join(backend.root.path, "session-history.chief-reports.jsonl");
		mkdirSync(journal); // Actual durable destination cannot be opened as a file.
		const notificationsBefore = calls().length;
		const failed = await approved();
		expect(failed).toMatchObject({ isError: true, details: { body: { saved: false, code: "report-save-failed", notification: { status: "not-attempted" } } } });
		expect(calls()).toHaveLength(notificationsBefore);
		rmSync(journal, { recursive: true });
		expect((await reports()).reports).toEqual([]);
		const saved = await approved();
		expect(saved).toMatchObject({ details: { body: { saved: true, notification: { status: "failed" }, guidance: expect.stringContaining("不代表可靠接收") } } });
		const first = (await reports()).reports;
		expect(first).toHaveLength(1); expect(calls()).toEqual([first[0].id]); expect(first[0].body).toEqual({ ...body, outputs: [] });
		drop = true;
		const uncertain = await approved();
		expect(uncertain).toMatchObject({ isError: true, details: { body: { guidance: expect.stringContaining("不表示回滚或未生效") } } });
		const after = (await reports()).reports;
		expect(after).toHaveLength(2); expect(after[0]).toEqual(first[0]); expect(after[1].body).toEqual({ ...body, outputs: [] });
		const observed = wire.length;
		expect(calls()).toEqual(after.map((report: { id: string }) => report.id));
		// Actual configured confirmation budget, no model/business retry by the driver.
		await Bun.sleep(2100);
		expect(wire).toHaveLength(observed); expect(calls()).toHaveLength(2); expect((await reports()).reports).toEqual(after);
		console.log(JSON.stringify({ host, body, failed, saved, uncertain, wire, reports: after, confirmationMs: 2000, observationMs: 2100 }));
	} finally {
		setNativeRegistrationFile(proxyEndpoint, undefined);
		const evidence = process.env.CHIEF_REPORTS_EVIDENCE_DIR;
		if (evidence) { mkdirSync(evidence, { recursive: true }); writeFileSync(join(evidence, `P22-${host}.json`), JSON.stringify({ host, wire, nativeRequests: dock?.capture.requests(),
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
