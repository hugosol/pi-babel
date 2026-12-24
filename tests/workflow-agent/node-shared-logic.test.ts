import { expect, test } from "bun:test";
import { businessRoles } from "./support/business-roles";

// Approved seam: NodeReports, not native tool registration/schema. Only the external
// backend HTTP response is controlled; validation and report outcome classification stay real.
test("node shared logic rejects extra and identity fields before sending a report", async () => {
	let requests = 0;
	const saved = { saved: true, report: { id: "report-valid", body: "E:/handoff.txt；只读，尚未验收。" }, notification: { status: "not-attempted" } };
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
		requests++;
		return Response.json(saved);
	} });
	const roles = businessRoles(`http://127.0.0.1:${server.port}`);
	try {
		for (const extra of [
			{ sessionId: "forged-session" }, { runId: "forged-run" },
			{ executionId: "forged-execution" }, { nodeId: "other-node" },
			{ recipient: "forged-recipient" }, { unexpected: true }, { from: {} }, { to: {} },
		]) {
			const result = await roles.node.report(roles.sessionId, { body: saved.report.body, can_complete: false, ...extra });
			expect(result.isError).toBe(true);
		}
		for (const input of [null, {}, { body: 123 }, { body: ["not a string"] }]) {
			expect((await roles.node.report(roles.sessionId, input)).isError).toBe(true);
		}
		expect(requests).toBe(0);
		expect(await roles.node.report(roles.sessionId, { body: saved.report.body, can_complete: false })).toMatchObject({ body: saved, httpStatus: 200, isError: false });
		expect(requests).toBe(1);
	} finally { roles.close(); server.stop(true); }
});

test("node reports return the actual receipt and ask for missing files without implying completion", async () => {
	const receipt = { saved: true, reportId: "partial", received: ["plan"], missing: ["summary"] };
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(receipt) });
	const roles = businessRoles(`http://127.0.0.1:${server.port}`);
	try {
		const result = await roles.node.report(roles.sessionId, { body: "Plan ready", can_complete: true, outputs: [{ id: "plan", path: "E:/plan.txt" }] });
		expect(result).toMatchObject({ isError: false, body: { ...receipt, guidance: expect.stringContaining("补交") } });
	} finally { roles.close(); server.stop(true); }
});

test("node shared logic validates output IDs atomically and preserves ordered actual paths", async () => {
	const calls: unknown[] = [];
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		calls.push(await request.json());
		return Response.json({ saved: true });
	} });
	const roles = businessRoles(`http://127.0.0.1:${server.port}`);
	try {
		for (const outputs of [
			{ draft: "E:/draft.txt" }, null, "E:/draft.txt", [null],
			[{ id: "draft" }], [{ id: "", path: "E:/draft.txt" }],
			[{ id: "draft", path: 123 }], [{ id: "draft", path: "E:/draft.txt", extra: true }],
			[{ id: "draft", path: "E:/a.txt" }, { id: "draft", path: "E:/b.txt" }],
		]) {
			expect((await roles.node.report(roles.sessionId, { body: "unchanged", can_complete: false, outputs })).isError).toBe(true);
		}
		expect(calls).toEqual([]);
		const outputs = [{ id: "second", path: "E:/actual-b.txt" }, { id: "first", path: "E:/actual-a.txt" }];
		expect((await roles.node.report(roles.sessionId, { body: "  unchanged\n", can_complete: false, outputs })).isError).toBe(false);
		expect(calls).toEqual([{ agentId: roles.agentId, body: "  unchanged\n", canComplete: false, outputs }]);
		expect((await roles.node.report(roles.sessionId, { body: "", can_complete: true, outputs: [] })).isError).toBe(false);
		expect(calls[1]).toEqual({ agentId: roles.agentId, body: "", canComplete: true, outputs: [] });
	} finally { roles.close(); server.stop(true); }
});

// The public report consumer must reject a syntactically valid but unusable receipt.
// A 200 response is not proof of saved=false, rollback, or success (ticket criterion 3).
for (const receipt of [null, [], {}, { saved: "true" }, { sent: false }]) {
	test(`node report preserves uncertainty for malformed receipt ${JSON.stringify(receipt)}`, async () => {
		let sent = 0;
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
			sent++;
			return Response.json(receipt);
		} });
		const roles = businessRoles(`http://127.0.0.1:${server.port}`);
		try {
			const result = await roles.node.report(roles.sessionId, { body: "May already be saved", can_complete: false });
			expect(result.isError).toBe(true);
			expect(result.body).toMatchObject({ error: { kind: "protocol", response: receipt }, guidance: "无法确认报告是否已保存；请先核实实际结果。" });
			expect(result.body).not.toHaveProperty("saved", false);
			expect(result.body).not.toHaveProperty("sent", false);
			expect(sent).toBe(1);
		} finally { roles.close(); server.stop(true); }
	});
}

// Independent stage results from the report protocol distinguish the actual failure
// condition from the plausible bug "HTTP 200 always succeeds" or "notification failure
// means the report was not saved". No internal collaborator supplies that classification.
for (const scenario of [
	{
		name: "saved=false is a report failure even when HTTP succeeds",
		status: 200,
		body: { code: "report-save-failed", saved: false, error: "messages.jsonl: access denied", notification: { status: "not-attempted" } },
		isError: true,
	},
	{
		name: "saved=true remains successful when auxiliary notification fails",
		status: 200,
		body: { saved: true, report: { id: "report-saved-91", body: "E:/handoff.txt；只读，尚未验收。" }, notification: { status: "failed", reason: "Herdr target unavailable" }, diagnostic: { status: "written" }, guidance: "报告已保存，不要仅因通知失败重新 report。" },
		isError: false,
	},
	{
		name: "saved=true remains successful when the auxiliary diagnostic fails",
		status: 200,
		body: { saved: true, report: { id: "report-saved-92", body: "E:/handoff.txt" }, notification: { status: "sent" }, diagnostic: { status: "failed", reason: "diagnostic directory is read-only" } },
		isError: false,
	},
	{
		name: "an HTTP refusal remains a failure even if the body says saved=true",
		status: 503,
		body: { saved: true, report: { id: "report-saved-93", body: "E:/handoff.txt" }, error: { kind: "parse", message: "backend could not parse its own diagnostic after save" }, guidance: "backend-specific recovery", uncertain: true },
		isError: true,
	},
]) {
	test(`node shared logic ${scenario.name}`, async () => {
		let requests = 0;
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
			requests++;
			return Response.json(scenario.body, { status: scenario.status });
		} });
		const roles = businessRoles(`http://127.0.0.1:${server.port}`);
		try {
			const result = await roles.node.report(roles.sessionId, { body: "E:/handoff.txt；只读，尚未验收。", can_complete: false });
			const expected = scenario.isError ? scenario.body : { ...scenario.body, guidance: "报告已保存；通知结果见 notification。" };
			expect(result).toMatchObject({ body: expected, httpStatus: scenario.status, isError: scenario.isError });
			expect(result.message).toBeUndefined();
			expect(requests).toBe(1);
		} finally { roles.close(); server.stop(true); }
	});
}
