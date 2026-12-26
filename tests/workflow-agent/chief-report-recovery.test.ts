import { expect, test, vi } from "bun:test";
import { defineExtension } from "../../framework/interface";
import { agentCredentials, openAgentConnection } from "../../extensions/agent-connection";
import { WorkflowRequests } from "../../extensions/workflow-agent/common/requests";
import { CHIEF_REPORT_TOOL, CHIEF_RESEND_REPORT_TOOL } from "../../extensions/workflow-agent/common/chief-report";
import { portDouble } from "../framework/support/harness-port-double";
import type { ToolExecutionDelivery } from "../../framework/interface/tool";

const report = { id: "original/report-18", from: "sender-native-18", delegationId: "delegation-18", at: 1700000000000,
	body: { background: "Invoice capability", execution: "Create Task Bot", result: "blocked", summary: "Draft saved; publication blocked", deliverables: ["draft.md"], pendingDecisions: ["Approve publication?"], outputs: [{ id: "publication-audit", path: "E:/owned/audit.md" }] } };
let fixture = 0;
function scene(peer: (request: Request) => Promise<Response>) {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: peer });
	const port = portDouble();
	let requests: WorkflowRequests | undefined;
	const binding = port.bind(defineExtension({ id: `recovery-protocol-${++fixture}`, displayName: "Recovery protocol", config: { fields: { endpoint: "non-empty-string", requestTimeoutMs: "milliseconds", collectTimeoutMs: "milliseconds" } } }), {
		factory: context => { requests = new WorkflowRequests(context); return {}; },
		config: { reader: () => `endpoint: ${server.url.origin}\nrequestTimeoutMs: 2000\ncollectTimeoutMs: 3000\n` },
	});
	if (!binding.bound || !requests) { server.stop(true); throw new Error("Fixture binding unavailable"); }
	const sessionId = "sender-native-18";
	port.deliverSession({ kind: "owner", key: "recovery-test" }, { session: { sessionId, kind: "main", unavailable: [] } });
	const lifetime = new AbortController();
	const nativeScope = {};
	requests.enter(nativeScope, sessionId, lifetime.signal);
	const authority = openAgentConnection(nativeScope, sessionId, agentCredentials("sender-agent-18", "sender-test-token"), { business: true, roleReadiness: "transport-only" });
	return { requests, sessionId, disconnect: authority.close, endSession: () => lifetime.abort(), close() { authority.close(); lifetime.abort(); server.stop(true); } };
}

// S3: the approved body keeps textual deliverables independent of named files.
// Violation: it drops outputs, infers them from text, or gates a fileless Map result.
test("chief report previews and submits structured Task files and fileless Map outcomes unchanged", async () => {
	const calls: unknown[] = [];
	const s = scene(async request => {
		expect(new URL(request.url).pathname).toBe("/api/chief/reports");
		calls.push(await request.json());
		return Response.json({ saved: true, notification: { status: "failed", reason: "input refused" } });
	});
	try {
		const task = { background: "Check the invoice", execution: "Invoice Task", result: "success", summary: "Audit saved",
			deliverables: ["Printed copy supplied separately"], pendingDecisions: [], outputs: [{ id: "audit", path: "E:/results/audit.md" }] };
		const map = { background: "Check the invoice", execution: "Invoice Map", summary: "No file exchange", deliverables: [], pendingDecisions: [] };
		const cases = [task, { ...map, result: "failure" }, { ...map, result: "blocked" }, { ...map, result: "success" }];
		for (const [index, body] of cases.entries()) {
			const wire = { body, agentId: "sender-agent-18" };
			const result = await CHIEF_REPORT_TOOL.execute({ requests: s.requests }, { body }, {
				sessionId: s.sessionId, callId: `chief-output-${index}`, confirm: async preview => {
					expect(preview.message).toContain(JSON.stringify(wire, null, 2));
					expect(preview).not.toHaveProperty("timeoutMs");
					expect(calls).toHaveLength(index);
					return true;
				},
			});
			expect(result).toMatchObject({ isError: false, details: { body: { saved: true, notification: { status: "failed", reason: "input refused" } } } });
			const visible = JSON.parse(result.content[0]!.text);
			expect(visible.submitted).toEqual({ result: body.result, outputCount: index === 0 ? 1 : 0 });
			expect(result.content[0]!.text).not.toContain("E:/results/audit.md");
			expect(calls).toHaveLength(index + 1);
			expect(calls[index]).toEqual(wire);
		}
		for (const body of [{ ...task, outputs: [{ id: "audit", path: 123 }] }, { ...task, can_complete: true }]) {
			const result = await CHIEF_REPORT_TOOL.execute({ requests: s.requests }, { body }, { sessionId: s.sessionId, callId: "invalid-chief-result", confirm: async () => { throw new Error("Must not ask for approval"); } });
			expect(result).toMatchObject({ isError: true, details: { body: { code: "invalid-parameters" } } });
		}
		expect(calls).toHaveLength(4);
	} finally { s.close(); }
});

for (const decision of ["yes", "disconnect"] as const) {
	test(`chief report waits without sending until ${decision}`, async () => {
		const calls: unknown[] = [];
		const s = scene(async request => {
			calls.push(await request.json());
			return Response.json({ saved: true, notification: { status: "submitted" } });
		});
		const answer = Promise.withResolvers<boolean>();
		const shown = Promise.withResolvers<AbortSignal | undefined>();
		vi.useFakeTimers();
		try {
			const pending = CHIEF_REPORT_TOOL.execute({ requests: s.requests }, { body: report.body }, {
				sessionId: s.sessionId, callId: "held-report", confirm: preview => {
					shown.resolve(preview.signal);
					return answer.promise;
				},
			});
			const signal = await shown.promise;
			vi.advanceTimersByTime(10 * 60_000);
			vi.useRealTimers();
			expect(signal?.aborted).toBe(false);
			expect(calls).toEqual([]);
			if (decision === "disconnect") s.disconnect();
			answer.resolve(true);
			const result = await pending;
			if (decision === "disconnect") {
				expect(signal?.aborted).toBe(true);
				expect(result).toMatchObject({ details: { body: { sent: false, saved: false } } });
				expect(calls).toEqual([]);
			} else {
				expect(result).toMatchObject({ details: { body: { saved: true } } });
				expect(calls).toEqual([{ body: report.body, agentId: "sender-agent-18" }]);
			}
		} finally { vi.useRealTimers(); answer.resolve(false); s.close(); }
	});
}

// S3 public model-callable tool seam; the native companion checks registration/UI.
// Ticket 18 oracle: resend previews the saved ID AND original content, never caller
// replacements. Violation: creating a new report or sending without another approval.
test("manual resend previews the immutable original and sends only its ID after fresh approval", async () => {
	const calls: { method: string; path: string; body?: unknown }[] = [];
	const approval = Promise.withResolvers<boolean>();
	const shown = Promise.withResolvers<Parameters<NonNullable<ToolExecutionDelivery["confirm"]>>[0]>();
	const s = scene(async request => {
		calls.push({ method: request.method, path: new URL(request.url).pathname, ...(request.method === "POST" ? { body: await request.json() } : {}) });
		return Response.json(request.method === "GET" ? report : { saved: true, report, received: true, receipt: { reportId: report.id }, notification: { status: "not-attempted", reason: "already received" } });
	});
	try {
		const tool = CHIEF_RESEND_REPORT_TOOL;
		const pending = tool!.execute({ requests: s.requests }, { id: report.id }, { sessionId: s.sessionId, callId: "resend", confirm: async preview => { shown.resolve(preview); return approval.promise; } });
		const preview = await shown.promise;
		expect(preview).not.toHaveProperty("timeoutMs");
		expect(preview.message).toContain(JSON.stringify(report, null, 2));
		expect(calls).toEqual([{ method: "GET", path: "/api/tools/chief/reports/original%2Freport-18" }]);
		approval.resolve(true);
		expect(await pending).toMatchObject({ details: { body: { saved: true, report, received: true } } });
		expect(calls).toEqual([{ method: "GET", path: "/api/tools/chief/reports/original%2Freport-18" }, { method: "POST", path: "/api/chief/reports/original%2Freport-18/resend", body: { agentId: "sender-agent-18" } }]);
	} finally { approval.resolve(false); s.close(); }
});

test("resend rejects changed content and sends nothing without renewed approval", async () => {
	const methods: string[] = [];
	const s = scene(async request => { methods.push(request.method); return Response.json(report); });
	try {
		for (const params of [{ id: report.id, body: { ...report.body, summary: "Changed" } }, { id: report.id, sessionId: "forged" }, { id: report.id, approved: true }]) {
			expect(await CHIEF_RESEND_REPORT_TOOL.execute({ requests: s.requests }, params, { sessionId: s.sessionId, callId: "forged", confirm: async () => true })).toMatchObject({ isError: true });
		}
		expect(methods).toEqual([]);
		for (const confirm of [undefined, async () => false, async () => { throw new Error("Native UI unavailable"); }]) {
			expect(await CHIEF_RESEND_REPORT_TOOL.execute({ requests: s.requests }, { id: report.id }, { sessionId: s.sessionId, callId: "not-approved", confirm })).toMatchObject({ details: { body: { saved: true, sent: false } } });
		}
		expect(methods).toEqual(["GET", "GET", "GET"]);
	} finally { s.close(); }
});

// The original GET establishes a saved immutable report. Unlike a new submit,
// refusing a resend must not report saved=false (which would erase that fact).
test("refusing a resend retains the original without locking a later freshly confirmed request", async () => {
	const methods: string[] = [];
	const s = scene(async request => {
		methods.push(request.method);
		return Response.json(request.method === "GET" ? report : { saved: true, report, notification: { status: "submitted" } });
	});
	try {
		expect(await CHIEF_RESEND_REPORT_TOOL.execute({ requests: s.requests }, { id: report.id }, { sessionId: s.sessionId, callId: "refused-original", confirm: async () => false })).toMatchObject({ details: { body: { saved: true, report, sent: false } } });
		expect(methods).toEqual(["GET"]);
		let confirmed = 0;
		expect(await CHIEF_RESEND_REPORT_TOOL.execute({ requests: s.requests }, { id: report.id }, { sessionId: s.sessionId, callId: "new-user-request", confirm: async preview => {
			confirmed++;
			expect(preview.message).toContain(JSON.stringify(report, null, 2));
			expect(methods).toEqual(["GET", "GET"]);
			return true;
		} })).toMatchObject({ details: { body: { saved: true, report, notification: { status: "submitted" } } } });
		expect(confirmed).toBe(1);
		expect(methods).toEqual(["GET", "GET", "POST"]);
	} finally { s.close(); }
});

test("ending the sender Session invalidates a pending resend approval", async () => {
	const methods: string[] = [];
	const shown = Promise.withResolvers<void>();
	const approval = Promise.withResolvers<boolean>();
	const s = scene(async request => { methods.push(request.method); return Response.json(report); });
	try {
		const pending = CHIEF_RESEND_REPORT_TOOL.execute({ requests: s.requests }, { id: report.id }, { sessionId: s.sessionId, callId: "ending", confirm: async () => { shown.resolve(); return approval.promise; } });
		await shown.promise;
		s.endSession(); approval.resolve(true);
		expect(await pending).toMatchObject({ details: { body: { sent: false, saved: true } } });
		expect(methods).toEqual(["GET"]);
	} finally { approval.resolve(false); s.close(); }
});

test("ending a Session after resend submission never claims the external effect was undone", async () => {
	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let submitted = 0;
	const s = scene(async request => {
		if (request.method === "GET") return Response.json(report);
		await request.json(); submitted++; arrived.resolve(); await release.promise;
		return Response.json({ saved: true, report, received: false, notification: { status: "submitted" } });
	});
	try {
		const pending = CHIEF_RESEND_REPORT_TOOL.execute({ requests: s.requests }, { id: report.id }, { sessionId: s.sessionId, callId: "submitted", confirm: async () => true });
		await arrived.promise; s.endSession();
		expect(await pending).toMatchObject({ isError: true, details: { body: { guidance: expect.stringContaining("不表示回滚或未生效") } } });
		expect(submitted).toBe(1);
	} finally { release.resolve(); s.close(); }
});

test("resend preserves the backend refusal for an unassociated sender after approval", async () => {
	const calls: string[] = [];
	const s = scene(async request => {
		calls.push(`${request.method} ${new URL(request.url).pathname}`);
		return request.method === "GET" ? Response.json(report) : Response.json({ code: "chief-report-unassociated", message: "Only the original delegated Agent can resend" }, { status: 403 });
	});
	try {
		expect(await CHIEF_RESEND_REPORT_TOOL.execute({ requests: s.requests }, { id: report.id }, { sessionId: s.sessionId, callId: "unassociated", confirm: async () => true })).toMatchObject({ isError: true, details: { httpStatus: 403, body: { code: "chief-report-unassociated" } } });
		expect(calls).toEqual(["GET /api/tools/chief/reports/original%2Freport-18", "POST /api/chief/reports/original%2Freport-18/resend"]);
	} finally { s.close(); }
});

// The preview must be the complete original report, not an ID-only or truncated
// backend answer that could get approval for contents the user never saw.
test("resend refuses an incomplete original before offering approval", async () => {
	let approvals = 0;
	const calls: string[] = [];
	const s = scene(async request => { calls.push(request.method); return Response.json({ ...report, body: {} }); });
	try {
		expect(await CHIEF_RESEND_REPORT_TOOL.execute({ requests: s.requests }, { id: report.id }, { sessionId: s.sessionId, callId: "truncated", confirm: async () => { approvals++; return true; } })).toMatchObject({ isError: true });
		expect({ calls, approvals }).toEqual({ calls: ["GET"], approvals: 0 });
	} finally { s.close(); }
});

