import { expect, test } from "bun:test";
import { promptDock } from "../workflow-agent/support/prompt-dock";
import { nativeIdentity, roleCall } from "../workflow-agent/support/role-tools";

// Fault only OMP's tool context. The ordinary native Session observation still has a real ID.
test("P6 node refuses missing native tool identity without guessing name, Owner or cwd", async () => {
	const calls: unknown[] = [];
	const endpoint = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) { calls.push(await request.json()); return Response.json({ unexpectedFallback: true }); } });
	try {
		const dock = await promptDock("node", { missingNativeIdentity: true, config: `endpoint: http://127.0.0.1:${endpoint.port}\nrequestTimeoutMs: 3000\nreportConfirmationTimeoutMs: 20000\napproveConfirmationTimeoutMs: 60000\ncollectTimeoutMs: 6000\n` });
		try {
			const actualId = await nativeIdentity(dock);
			await dock.session.request({ type: "set_session_name", name: "tempting-display-name-not-an-id" });
			expect(actualId).not.toBe(dock.root.workDir);
			expect(await roleCall(dock, "report", { body: "no-identity-must-not-send", can_complete: false })).toMatchObject({ isError: true, body: { error: { kind: "session-unavailable", message: "公共 Session 未提供活动原生身份；未发送请求。" } } });
			expect(calls).toEqual([]);
		} finally { await dock.close(); }
	} finally { endpoint.stop(true); }
}, 300_000);
