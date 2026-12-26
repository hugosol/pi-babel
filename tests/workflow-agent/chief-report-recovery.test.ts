import { expect, test } from "bun:test";
import { APPROVE_AND_REPORT_TOOL } from "../../extensions/workflow-agent/common/chief-report";
import type { ToolExecutionDelivery } from "../../framework/interface/tool";
import { businessRoles } from "./support/business-roles";

const task = { background: "Invoice capability", execution: "Template Task", summary: "Draft saved", deliverables: ["draft.md"], pendingDecisions: [] };
const files = [{ id: "audit", path: "E:/owned/audit.md" }];
const grant = { executionId: "delegation-18", approved: true, approvalSource: "manual" };
const context = { ...grant, autoApproved: false, approved: false, approvalSource: null, autoClose: false, completed: false };
const saved = { saved: true, completed: true, notification: { status: "failed", reason: "input refused" } };
const route = "/api/chief/delivery";

type Confirm = NonNullable<ToolExecutionDelivery["confirm"]>;
function scene(respond: (path: string) => unknown) {
	const calls: { path: string; body: unknown }[] = [];
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		if (request.method !== "POST" || request.headers.get("x-argo-agent-id") !== "business-agent"
			|| request.headers.get("authorization") !== "Bearer business-test-token") return new Response(null, { status: 401 });
		const path = new URL(request.url).pathname;
		calls.push({ path, body: await request.json() });
		const answer = await respond(path);
		return answer instanceof Response ? answer : Response.json(answer);
	} });
	const roles = businessRoles(server.url.origin);
	return {
		calls, roles,
		call(confirm?: Confirm, params: unknown = { body: task }, signal?: AbortSignal) {
			return APPROVE_AND_REPORT_TOOL.execute({ requests: roles.requests }, params, { sessionId: roles.sessionId, callId: "task-delivery", confirm, signal });
		},
		close() { roles.close(); server.stop(true); },
	};
}

test("manual delivery freezes files, asks once and uses the saved grant after a failed report", async () => {
	let approved = false;
	let completed = false;
	let submissions = 0;
	const s = scene(path => {
		if (path.endsWith("/context")) return { ...context, ...(approved && grant), ...(completed && { completed, reportId: "final" }) };
		if (path.endsWith("/approve")) { approved = true; return grant; }
		if (++submissions === 1) return { saved: false, code: "file-unreadable" };
		completed = true;
		return saved;
	});
	try {
		let prompts = 0;
		const original = { ...task, outputs: structuredClone(files) };
		const yes: Confirm = async dialog => {
			prompts++;
			expect(dialog.message).toBe("当前会话的成果是否已达到预期，可以交接并推进后续流程？");
			expect(dialog.notifyOnWait).toBe(true);
			expect(dialog).not.toHaveProperty("timeoutMs");
			original.outputs[0]!.path = "E:/mutated.md";
			return true;
		};
		expect(await s.call(yes, { body: original })).toMatchObject({ isError: true, details: { body: { code: "file-unreadable" } } });
		const corrected = { ...task, outputs: [{ id: "audit", path: "E:/owned/revision.md" }] };
		const result = await s.call(yes, { body: corrected });
		expect(result).toMatchObject({ isError: false, details: { body: { ...saved, submitted: { result: "success", outputCount: 1 } } } });
		expect(result.content[0]!.text).not.toContain("E:/owned/");
		expect(await s.call(yes, { body: { ...task, summary: "Cannot replace" } })).toMatchObject({ details: { body: { completed: true, reportId: "final", sent: false } } });
		expect(prompts).toBe(1);
		const agentId = "business-agent", executionId = "delegation-18";
		const read = { path: `${route}/context`, body: { agentId } };
		expect(s.calls).toEqual([read,
			{ path: `${route}/approve`, body: { agentId, executionId, source: "manual" } },
			{ path: `${route}/report`, body: { agentId, executionId, body: { ...task, outputs: files, result: "success" } } }, read,
			{ path: `${route}/report`, body: { agentId, executionId, body: { ...corrected, result: "success" } } }, read,
		]);
	} finally { s.close(); }
});

test("an automatic fileless Task still requests approval and checks completion, not chief reception", async () => {
	let response: unknown = { saved: true, notification: { status: "submitted" } };
	const s = scene(path => path.endsWith("/context") ? { ...context, autoApproved: true, autoClose: true }
		: path.endsWith("/approve") ? { ...grant, approvalSource: "auto" } : response);
	try {
		expect(await s.call()).toMatchObject({ isError: true, details: { body: { error: { kind: "protocol" } } } });
		expect(s.calls[1]?.body).toEqual({ agentId: "business-agent", executionId: grant.executionId, source: "auto" });
		expect(s.calls[2]?.body).toEqual({ agentId: "business-agent", executionId: grant.executionId, body: { ...task, result: "success" } });
		response = saved;
		expect(await s.call()).toMatchObject({ isError: false, details: { body: saved } });
	} finally { s.close(); }
});

for (const stop of ["decline", "unavailable", "abort", "session", "disconnect"] as const) {
	test(`manual Task ${stop} cannot authorize a late submission`, async () => {
		const s = scene(() => context);
		const abort = new AbortController();
		try {
			const result = await s.call(stop === "unavailable" ? undefined : async dialog => {
				if (stop === "session") s.roles.endSession();
				if (stop === "disconnect") s.roles.disconnect();
				if (stop === "abort") abort.abort();
				if (stop !== "decline") expect(dialog.signal?.aborted).toBe(true);
				return stop !== "decline";
			}, undefined, abort.signal);
			expect(result).toMatchObject({ details: { body: { sent: false, saved: false, approved: false } } });
			expect(s.calls.map(call => call.path)).toEqual([`${route}/context`]);
		} finally { s.close(); }
	});
}

test("overlapping submissions do not open a second dialog or borrow approval", async () => {
	const shown = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<boolean>();
	const s = scene(path => path.endsWith("/context") ? context : path.endsWith("/approve") ? grant : saved);
	try {
		const first = s.call(async () => { shown.resolve(); return answer.promise; });
		await shown.promise;
		expect(await s.call(async () => true)).toMatchObject({ isError: true, details: { body: { code: "approval-pending" } } });
		answer.resolve(true);
		expect(await first).toMatchObject({ details: { body: saved } });
		expect(s.calls.map(call => call.path)).toEqual([`${route}/context`, `${route}/approve`, `${route}/report`]);
	} finally { answer.resolve(false); s.close(); }
});

test("wrong execution or approval source cannot advance to the report, even on HTTP success", async () => {
	let answer: unknown;
	const s = scene(path => path.endsWith("/context") ? context : answer);
	try {
		for (answer of [null, { ...grant, executionId: "other" }, { ...grant, approvalSource: "auto" }, { ...grant, approved: false }]) {
			expect(await s.call(async () => true)).toMatchObject({ isError: true, details: { body: { error: { kind: "protocol" } } } });
		}
		expect(s.calls.some(call => call.path.endsWith("/report"))).toBe(false);
	} finally { s.close(); }
});

test("a malformed context cannot authorize a Task delivery", async () => {
	let answer: unknown;
	const s = scene(() => answer);
	try {
		for (answer of [null, {}, { ...context, autoApproved: "true" }, { ...context, approved: true }, { ...context, completed: true }, { ...context, approvalSource: "auto" }]) {
			expect(await s.call(async () => true)).toMatchObject({ isError: true });
		}
		expect(s.calls.every(call => call.path === `${route}/context`)).toBe(true);
	} finally { s.close(); }
});

test("the tool refuses model-supplied result, policy, recipient or identity before asking", async () => {
	const s = scene(() => context);
	try {
		for (const extra of [{ result: "success" }, { result: "blocked" }, { result: "failure" }, { approvalSource: "auto" }, { autoComplete: true }, { to: "chief" }, { executionId: "forged" }, { outputs: [...files, ...files] }]) {
			expect(await s.call(undefined, { body: { ...task, ...extra } })).toMatchObject({ isError: true, details: { body: { code: "invalid-parameters" } } });
		}
		expect(s.calls).toEqual([]);
	} finally { s.close(); }
});

test("ending the session after submission does not imply rollback", async () => {
	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const s = scene(async path => {
		if (path.endsWith("/context")) return { ...context, ...grant };
		arrived.resolve(); await release.promise; return saved;
	});
	try {
		const pending = s.call();
		await arrived.promise;
		s.roles.endSession();
		expect(await pending).toMatchObject({ isError: true, details: { body: { guidance: expect.stringContaining("不表示回滚或未生效") } } });
		expect(s.calls.map(call => call.path)).toEqual([`${route}/context`, `${route}/report`]);
	} finally { release.resolve(); s.close(); }
});
