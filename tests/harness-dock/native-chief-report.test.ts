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
const route = "/api/chief/delivery";
const context = { executionId: "independent-1", autoApproved: false, approved: false, approvalSource: null, autoClose: false, completed: false };
const grant = { executionId: context.executionId, approved: true, approvalSource: "manual" };
const body = {
	background: "Create a reusable invoice capability; do not execute invoices.",
	execution: "Capability creation Behavior / independent Task",
	summary: "Template saved as requested.",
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
			expect(names.filter(name => name === "approve_and_report" || name === "chief_report" || name === "chief_resend_report")).toEqual([]);
			for (const message of providerMessages(capture)) {
				expect(message.content).not.toContain("approve_and_report");
			}
		} finally { try { await dock.close(); } finally { peer.stop(true); } }
	}, 300_000);

	// Plausible violation: agent/finished business grants approval, or loading tools
	// fabricates sender eligibility. Only native decisions and the external peer vary.
	test(`${host} chief report refuses denial dismissal cancellation and headless approval`, async () => {
		const sent: unknown[] = [];
		const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
			if (request.method === "POST" && new URL(request.url).pathname === route + "/context") return Response.json(context);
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
			sent.push(new URL(request.url).pathname); return Response.json({ code: "chief-report-unassociated" }, { status: 403 }); } });
		const dock = await roleContractDock(host, peer.url.origin, "chief-report");
		let pending: Promise<void> | undefined;
		try {
			for (const invalid of [
				{ body, sessionId: "other-same-task-agent" }, { body, delegationId: "forged" }, { body, to: "chief" },
				{ body, model: "same-model" }, { body, task: "chief-task" }, { body: "truncated node report" },
				{ body: { ...body, background: " " } }, { body: { ...body, result: "success" } }, { body: { ...body, result: "blocked" } },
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
			await dock.call({ body });
			expect(dock.lastResult()).toMatchObject({ isError: true, details: { httpStatus: 403, body: { code: "chief-report-unassociated" } } });
			expect(sent).toEqual([route + "/context"]);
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
			if (request.url === route + "/context") { response.end(JSON.stringify(context)); return; }
			if (request.url === route + "/approve") { response.end(JSON.stringify(grant)); return; }
			if (request.method !== "POST" || request.url !== route + "/report") { response.writeHead(404).end(); return; }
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
		let answer: unknown = { saved: true, completed: true, report: { id: "immutable-15", body: { ...body, result: "success" } }, notification: { status: "failed", reason: "input refused" } };
		let malformed = false;
		let status = 200;
		let count = 0;
		const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === route + "/context") return Response.json(context);
			if (path === route + "/approve") return Response.json(grant);
			if (request.method !== "POST" || path !== route + "/report") return new Response(null, { status: 404 });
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
				answer = { saved: true, completed: true, report: { id: "immutable-15", body: { ...body, result: "success" } }, notification: { status: notification } };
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

	for (const autoApproved of [false, true]) test(`${host} single Task delivery and completed readback, auto: ${autoApproved}`, async () => {
		const sent: { path: string; body: unknown }[] = [];
		const task = autoApproved ? body : { ...body, outputs: [{ id: "work-product", path: "E:/owned/report.md" }] };
		const receipt = { saved: true, completed: true, report: { id: "owned-report", body: { ...task, result: "success" } }, notification: { status: "submitted" } };
		const source = autoApproved ? "auto" : "manual";
		let completed = false;
		const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
			const path = new URL(request.url).pathname;
			sent.push({ path, body: await request.json() });
			if (path === route + "/context") return Response.json({ ...context, autoApproved, autoClose: autoApproved, completed,
				...(completed && { approved: true, approvalSource: source, reportId: receipt.report.id }) });
			if (path === route + "/approve") return Response.json({ ...grant, approvalSource: source });
			if (path !== route + "/report") return new Response(null, { status: 404 });
			completed = true;
			return Response.json(receipt);
		} });
		let dock: RoleContractDock | undefined;
		let pending: Promise<void> | undefined;
		try {
			dock = await roleContractDock(host, peer.url.origin, "chief-report");
			const data = (await dock.state()).data;
			if (!data || typeof data !== "object" || !("sessionId" in data) || typeof data.sessionId !== "string") throw new Error("Native Session identity missing");
			const agentId = `fixture-agent-${data.sessionId}`;
			const read = { path: route + "/context", body: { agentId } };
			pending = dock.call({ body: task });
			if (!autoApproved) {
				const dialog = await dock.confirmation();
				expect(dialog.message).toBe("当前会话的成果是否已达到预期，可以交接并推进后续流程？");
				expect(sent).toEqual([read]);
				dock.answerConfirmation(String(dialog.id), true);
			}
			await pending; pending = undefined;
			expect(dock.lastResult()).toMatchObject({ details: { body: { ...receipt, guidance: expect.stringContaining("可靠接收") } } });
			const capture = dock.capture.requests()[0]!;
			const names = nativeToolNames(capture);
			expect(names.filter(name => name === "approve_and_report")).toHaveLength(1);
			for (const forbidden of ["report", "approve", "run", "collect", "chief_report", "chief_resend_report"]) expect(names).not.toContain(forbidden);
			const { tools } = capture.json as { tools: { function: { name: string; parameters: unknown } }[] };
			const schema = tools.find(t => t.function.name === "approve_and_report")?.function.parameters;
			expect(schema).toMatchObject({ properties: { body: {
				properties: {
					background: { type: "string" }, execution: { type: "string" }, summary: { type: "string" },
					deliverables: { type: "array", items: { type: "string" } }, pendingDecisions: { type: "array", items: { type: "string" } },
					outputs: { type: "array", items: { type: "object", required: ["id", "path"], properties: { id: { type: "string" }, path: { type: "string" } } } },
				},
			} } });
			expect(schema).not.toHaveProperty("properties.body.properties.result");
			const next = providerMessages(dock.capture.requests()[1]!).find(message => message.role === "tool");
			const visible = JSON.parse(next!.content);
			expect(visible.report).toEqual(receipt.report);
			expect(visible).not.toHaveProperty("submitted");
			const guide = roleGuidance(capture, "chief-report");
			expect(guide).toContain("进度、失败或受阻时不交付");
			expect(guide).toContain("通知失败不撤销交付");
			await dock.call({ body: { ...task, summary: "Changed after completion" } });
			expect(dock.lastResult()).toMatchObject({ details: { body: { completed: true, reportId: receipt.report.id, sent: false } } });
			expect(sent).toEqual([read,
				{ path: route + "/approve", body: { agentId, executionId: context.executionId, source } },
				{ path: route + "/report", body: { agentId, executionId: context.executionId, body: receipt.report.body } }, read]);
		} finally {
			try { if (pending) { await dock?.cancel(); await pending; } }
			finally { try { await dock?.close(); } finally { peer.stop(true); } }
		}
	}, 300_000);
}
