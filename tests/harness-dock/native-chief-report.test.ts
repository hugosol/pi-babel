import { expect, test } from "bun:test";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { roleContractDock, type RoleContractDock } from "../workflow-agent/support/role-contract-dock";
import { headlessTool } from "../workflow-agent/support/headless-tool";
import { providerMessages, roleGuidance } from "../workflow-agent/support/prompt-dock";
import type { CapturedRequest } from "./capture-server";

function nativeToolNames(capture: CapturedRequest): string[] {
	const request = capture.json;
	if (!request || typeof request !== "object" || !("tools" in request) || !Array.isArray(request.tools)) throw new Error("Missing native role tools");
	return request.tools.map(tool => {
		if (!tool || typeof tool !== "object" || !tool.function || typeof tool.function.name !== "string") throw new Error("Invalid native tool declaration");
		return tool.function.name;
	});
}

// Approved S3: real installed hosts, role entries, Session, confirmation and HTTP.
// Controlled provider/HTTP peer prove protocol only, not GPT-6-luna role behavior.
// Independent ticket 15/14 contract: only the complete approved body with actual
// Session reaches /api/chief/reports; a node-policy lookup or truncated body violates it.
const body = {
	background: "Create a reusable invoice capability; do not execute invoices.",
	execution: "Capability creation Bot / independent Task",
	result: "blocked", summary: "Template saved; publication permission is missing.",
	deliverables: ["E:/owned/template.md"], pendingDecisions: ["Approve publication access?"],
};
for (const host of ["omp", "pi"] as const) {
	test(`${host} node alone does not offer chief report tools or guidance`, async () => {
		const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
			if (request.method === "POST" && new URL(request.url).pathname === "/api/workflow/node/report") return Response.json({ saved: true });
			return new Response(null, { status: 404 });
		} });
		const dock = await roleContractDock(host, peer.url.origin).catch(error => { peer.stop(true); throw error; });
		try {
			await dock.call({ body: "Node progress", can_complete: false });
			const capture = dock.capture.requests()[0]!;
			const names = nativeToolNames(capture);
			for (const required of ["report", "approve"]) expect(names).toContain(required);
			const next = providerMessages(dock.capture.requests()[1]!).find(message => message.role === "tool");
			expect(JSON.parse(next!.content)).toMatchObject({ saved: true, submitted: { canComplete: false, outputCount: 0 } });
			expect(names.filter(name => name === "chief_report" || name === "chief_resend_report")).toEqual([]);
			for (const message of providerMessages(capture)) {
				expect(message.content).not.toContain("需要交接结果或报告失败、受阻情况时");
				expect(message.content).not.toContain("用户要求重发已有报告时使用 chief_resend_report");
			}
		} finally { try { await dock.close(); } finally { peer.stop(true); } }
	}, 300_000);

	// Plausible violation: agent/finished business grants approval, or loading tools
	// fabricates sender eligibility. Only native decisions and the external peer vary.
	test(`${host} chief report refuses denial dismissal cancellation and headless approval`, async () => {
		const sent: unknown[] = [];
		const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/api/chief/reports") return new Response(null, { status: 404 });
			sent.push(await request.json()); return Response.json({ saved: true }); } });
		let dock: RoleContractDock | undefined;
		let pending: Promise<void> | undefined;
		try {
			expect(await headlessTool(host, peer.url.origin, "chief-report", { body })).toMatchObject({ details: { body: { sent: false, saved: false } } });
			dock = await roleContractDock(host, peer.url.origin, "chief-report");
			for (const decision of ["denied", "dismissed", "cancelled", "session-end"] as const) {
				pending = dock.call({ body });
				const dialog = await dock.confirmation();
				if (decision === "denied") dock.answerConfirmation(String(dialog.id), false);
				else if (decision === "dismissed") dock.answerConfirmation(String(dialog.id));
				else if (decision === "cancelled") await dock.cancel();
				else if (decision === "session-end") await dock.endSession();
				await pending; pending = undefined;
				if (decision !== "cancelled" && decision !== "session-end") expect(dock.lastResult()).toMatchObject({ details: { body: { sent: false, saved: false } } });
				dock.answerConfirmation(String(dialog.id), true);
				await Bun.sleep(600);
				expect({ decision, sent }).toEqual({ decision, sent: [] });
			}
		} finally {
			try { if (pending) { await dock?.cancel(); await pending; } }
			finally { try { await dock?.close(); } finally { peer.stop(true); } }
		}
	}, 300_000);

	test(`${host} chief report rejects forged attribution and incomplete reports and preserves backend refusal`, async () => {
		const sent: unknown[] = [];
		const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/api/chief/reports") return new Response(null, { status: 404 });
			sent.push(await request.json()); return Response.json({ code: "chief-report-unassociated" }, { status: 403 }); } });
		const dock = await roleContractDock(host, peer.url.origin, "chief-report");
		let pending: Promise<void> | undefined;
		try {
			for (const invalid of [
				{ body, sessionId: "other-same-task-agent" }, { body, delegationId: "forged" }, { body, to: "chief" },
				{ body, model: "same-model" }, { body, task: "chief-task" }, { body: "truncated node report" },
				{ body: { ...body, background: " " } }, { body: { ...body, result: "completed" } },
				{ body: { ...body, deliverables: null } }, { body: { ...body, deliverables: [123] } },
				{ body: { ...body, deliverables: "file", pendingDecisions: [] } },
				{ body: { ...body, deliverables: "file", pendingDecisions: "无" } },
				{ body: { ...body, outputs: [{ id: "file", path: "E:/owned/file", to: "another" }] } },
				{ body: { ...body, pendingDecisions: "none" } }, { body: { ...body, from: "forged" } },
			]) {
				await dock.call(invalid);
				expect(dock.lastResult()).toMatchObject({ content: expect.arrayContaining([
					expect.objectContaining({ text: expect.stringMatching(/invalid-parameters|Validation failed/) }),
				]) });
				expect(sent).toEqual([]);
			}
			pending = dock.call({ body });
			const dialog = await dock.confirmation(); dock.answerConfirmation(String(dialog.id), true);
			await pending; pending = undefined;
			expect(dock.lastResult()).toMatchObject({ isError: true, details: { httpStatus: 403, body: { code: "chief-report-unassociated" } } });
			expect(sent).toHaveLength(1);
		} finally {
			try { if (pending) { await dock.cancel(); await pending; } }
			finally { try { await dock.close(); } finally { peer.stop(true); } }
		}
	}, 300_000);

	// The peer consumes the actual approved request then drops its response. Missing
	// acknowledgement cannot prove no save, and must not cause a second submission.
	test(`${host} chief report keeps uncertainty when the response is lost after send`, async () => {
		let count = 0;
		const sockets = new Set<Socket>();
		const peer = createServer(async (request, response) => {
			if (request.method !== "POST" || request.url !== "/api/chief/reports") { response.writeHead(404).end(); return; }
			for await (const _chunk of request) { /* consume before dropping acknowledgement */ }
			count++; request.socket.destroy();
		});
		peer.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
		const listening = Promise.withResolvers<void>();
		peer.listen(0, "127.0.0.1", listening.resolve); await listening.promise;
		const address = peer.address();
		if (!address || typeof address === "string") throw new Error("Missing owned HTTP port");
		const dock = await roleContractDock(host, `http://127.0.0.1:${address.port}`, "chief-report").catch(async error => {
			for (const socket of sockets) socket.destroy();
			const closed = Promise.withResolvers<void>();
			peer.close(failure => failure ? closed.reject(failure) : closed.resolve());
			try { await closed.promise; } catch (cleanup) { throw new Error(`Native dock startup failed: ${String(error)}; peer cleanup failed: ${String(cleanup)}`); }
			throw error;
		});
		let pending: Promise<void> | undefined;
		try {
			pending = dock.call({ body }); const dialog = await dock.confirmation();
			dock.answerConfirmation(String(dialog.id), true); await pending; pending = undefined;
			expect(dock.lastResult()).toMatchObject({ isError: true, details: { body: { guidance: expect.stringContaining("不表示回滚或未生效") } } });
			await Bun.sleep(600); expect(count).toBe(1);
		} finally {
			try { if (pending) { await dock.cancel(); await pending; } }
			finally {
				try { await dock.close(); }
				finally {
					for (const socket of sockets) socket.destroy();
					const closed = Promise.withResolvers<void>();
					peer.close(error => error ? closed.reject(error) : closed.resolve());
					await closed.promise;
				}
			}
		}
	}, 300_000);

	// Existing common gate handles failures; observe actual native result and HTTP.
	// A successful HTTP status without saved, or an ambiguous notification, must not
	// become a rollback, reliable receipt, or a second submission.
	test(`${host} chief report separates save notification and uncertain outcomes without retry`, async () => {
		let answer: unknown = { saved: true, report: { id: "immutable-15", body }, notification: { status: "failed", reason: "input refused" } };
		let malformed = false;
		let status = 200;
		let count = 0;
		const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/api/chief/reports") return new Response(null, { status: 404 });
			count++; return malformed ? new Response("{broken") : Response.json(answer, { status });
		} });
		const dock = await roleContractDock(host, peer.url.origin, "chief-report");
		let pending: Promise<void> | undefined;
		async function approved() {
			pending = dock.call({ body });
			const dialog = await dock.confirmation(); dock.answerConfirmation(String(dialog.id), true);
			await pending; pending = undefined;
		}
		try {
			for (const notification of ["failed", "uncertain", "not-attempted", "submitted"]) {
				answer = { saved: true, report: { id: "immutable-15", body }, notification: { status: notification } };
				await approved();
				expect(dock.lastResult()).toMatchObject({ details: { body: {
					saved: true, notification: { status: notification }, guidance: expect.stringContaining("不代表可靠接收"),
				} } });
			}
			answer = { saved: false, notification: { status: "not-attempted" }, code: "report-save-failed" }; status = 500;
			await approved(); expect(dock.lastResult()).toMatchObject({ isError: true, details: { body: answer } });
			status = 200; answer = { notification: { status: "submitted" } };
			await approved(); expect(dock.lastResult()).toMatchObject({ isError: true, details: { body: { guidance: expect.stringContaining("不表示未发送") } } });
			malformed = true;
			await approved(); expect(dock.lastResult()).toMatchObject({ isError: true, details: { body: { guidance: expect.stringContaining("不表示回滚") } } });
			const settled = count;
			await Bun.sleep(600);
			expect(count).toBe(settled); expect(count).toBe(7);
		} finally {
			try { if (pending) { await dock.cancel(); await pending; } }
			finally { try { await dock.close(); } finally { peer.stop(true); } }
		}
	}, 300_000);

	test(`${host} chief report sends full approved Task and fileless report payloads`, async () => {
		const sent: { path: string; body: unknown }[] = [];
		const reports = [
			{ ...body, execution: "Independent Task", result: "success", outputs: [{ id: "work-product", path: "E:/owned/report.md" }] },
			{ ...body, execution: "Direct Map manager", result: "success" },
			{ ...body, execution: "Direct Map manager", result: "blocked" },
		];
		const receipts = reports.map((submitted, index) => ({ saved: true, report: { id: `report-owned-${index}`, body: index === 1
			? { ...submitted, outputs: [{ id: "public-result", path: "E:/isolated/run/out.md" }] } : submitted }, notification: { status: "submitted" } }));
		const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/api/chief/reports") return new Response(null, { status: 404 });
			const receipt = receipts[sent.length];
			sent.push({ path: new URL(request.url).pathname, body: await request.json() });
			return Response.json(receipt);
		} });
		let dock: RoleContractDock | undefined;
		let pending: Promise<void> | undefined;
		try {
			for (const [index, body] of reports.entries()) {
				const receipt = receipts[index]!;
				dock = await roleContractDock(host, peer.url.origin, "chief-report");
				const state = await dock.state();
				const data = state.data;
				if (!data || typeof data !== "object" || !("sessionId" in data) || typeof data.sessionId !== "string") throw new Error("Native Session identity missing");
				const agentId = `fixture-agent-${data.sessionId}`;
				const before = sent.length;
				pending = dock.call({ body });
				const dialog = await dock.confirmation();
				expect(dialog.message).toContain(JSON.stringify({ body, agentId }, null, 2));
				expect(sent).toHaveLength(before);
				dock.answerConfirmation(String(dialog.id), true);
				await pending; pending = undefined;
				expect(sent.slice(before)).toEqual([{ path: "/api/chief/reports", body: { body, agentId } }]);
				expect(dock.lastResult()).toMatchObject({ details: { body: { ...receipt,
					guidance: expect.stringContaining("可靠接收"),
				} } });
				const capture = dock.capture.requests()[0]!;
				const names = nativeToolNames(capture);
				for (const name of ["chief_report", "chief_resend_report"]) expect(names.filter(tool => tool === name)).toHaveLength(1);
				const { tools } = capture.json as { tools: { function: { name: string; parameters: unknown } }[] };
				expect(tools.find(t => t.function.name === "chief_report")?.function.parameters).toMatchObject({ properties: { body: {
					properties: {
						background: { type: "string" }, execution: { type: "string" }, summary: { type: "string" },
						deliverables: { type: "array", items: { type: "string" } },
						pendingDecisions: { type: "array", items: { type: "string" } },
						outputs: { type: "array", items: { type: "object", required: ["id", "path"],
							properties: { id: { type: "string" }, path: { type: "string" } } } },
					},
				} } });
				expect(tools.find(t => t.function.name === "chief_resend_report")?.function.parameters).toMatchObject({ properties: { id: { type: "string" } } });
				const next = providerMessages(dock.capture.requests()[1]!).find(message => message.role === "tool");
				const visible = JSON.parse(next!.content);
				expect(visible.report).toEqual(receipt.report);
				expect(visible).not.toHaveProperty("submitted");
				const guide = roleGuidance(capture, "chief-report");
				expect(guide).toContain("Map 文件地址由系统从已完成 Run 的公开成果取得");
				expect(guide).toContain("通知失败不意味着需要重做业务或重复提交");
				expect(guide).toContain("用户要求重发已有报告时使用 chief_resend_report");
				for (const forbidden of ["report", "approve", "run", "collect"]) expect(names).not.toContain(forbidden);
				await dock.close(); dock = undefined;
			}
		} finally {
			try { if (pending) { await dock?.cancel(); await pending; } }
			finally { try { await dock?.close(); } finally { peer.stop(true); } }
		}
	}, 300_000);
}
