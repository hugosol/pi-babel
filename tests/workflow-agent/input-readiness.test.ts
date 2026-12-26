import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ompAdapter } from "../../adapters/omp";
import { nativeSessionScope } from "../../framework/behaviors/input-readiness";
import { defineExtension } from "../../framework/interface";
import { agentCredentials, openAgentConnection } from "../../extensions/agent-connection";
import { NODE_AGENT } from "../../extensions/workflow-agent/node-agent/definition";
import { NODE_IMPLEMENTATION } from "../../extensions/workflow-agent/node-agent/shared-logic/implementation";
import { CHIEF_REPORT } from "../../extensions/workflow-agent/chief-report/definition";
import { CHIEF_REPORT_IMPLEMENTATION } from "../../extensions/workflow-agent/chief-report/shared-logic/implementation";
import { ompDouble } from "../connect-argo/support/omp-double";

// Seam: shipped role implementations through the native OMP adapter, with only HTTP and
// the host loader doubled. A register receipt exists before the backend publishes the role
// association; interpreting that temporary absence as readiness, or copying the backend's
// response into the provider prompt, fails this scenario.
for (const role of ["node", "delegated"] as const) test(`session-identity-fork-groups P32/P47 requires authenticated ${role} readback and keeps credentials out of the native prompt`, async () => {
	const node = role === "node";
	const route = node ? "/api/workflow/node/context" : "/api/chief/delivery/context";
	const directory = mkdtempSync(join(tmpdir(), "role-readiness-"));
	const token = "fixture-role-secret-9b88";
	const sessionId = "node-readiness-native";
	const agentId = "ready-node-agent";
	const held = Promise.withResolvers<void>();
	const arrived = Promise.withResolvers<void>();
	const authenticated: boolean[] = [];
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		if (request.method !== "POST" || new URL(request.url).pathname !== route) return new Response(null, { status: 404 });
		const authorized = request.headers.get("authorization") === `Bearer ${token}`;
		authenticated.push(authorized);
		if (!authorized || request.headers.get("x-argo-agent-id") !== agentId || (await request.json()).agentId !== agentId) return new Response(null, { status: 400 });
		if (authenticated.length === 1) return Response.json({ code: node ? "node-unassociated" : "chief-report-unassociated", message: token }, { status: 403 });
		arrived.resolve();
		await held.promise;
		return Response.json({ ...(node ? { runId: "current-run-56", nodeId: "current-node-56" } : { autoApproved: true, autoClose: true, approved: false, completed: false, approvalSource: null }), executionId: "current-execution-56", initialInput: "do not replay initial input", token });
	} });
	const config = join(directory, "workflow.yaml");
	writeFileSync(config, `endpoint: "${server.url.origin}"\nrequestTimeoutMs: 2000\ncollectTimeoutMs: 2000\n`);
	const host = ompDouble();
	const ctx = host.context({ sessionId, cwd: directory });
	const lease = openAgentConnection(nativeSessionScope(ctx.sessionManager), sessionId, agentCredentials(agentId, token), { business: true, roleReadiness: "required" });
	try {
		const entry = node ? NODE_AGENT : CHIEF_REPORT;
		const definition = defineExtension({ ...entry, id: role + "-role-readiness-fixture", config: { ...entry.config!, path: config } });
		const binding = node ? ompAdapter(definition, { implementation: NODE_IMPLEMENTATION })(host.api)
			: ompAdapter(definition, { implementation: CHIEF_REPORT_IMPLEMENTATION })(host.api);
		expect(binding.bound).toBe(true);
		host.startSession(ctx);
		let allowed = false;
		const input = host.submit("new business input", ctx).then(result => { allowed = result; return result; });
		const arm = await Promise.race([arrived.promise.then(() => "role read pending"), input.then(() => "input escaped")]);
		expect(arm).toBe("role read pending");
		expect(allowed).toBe(false);
		held.resolve();
		expect(await input).toBe(true);
		expect(authenticated).toEqual([true, true]);
		const prompt = JSON.stringify(await host.prepareModel(ctx));
		expect(prompt).toContain("current-execution-56");
		expect(prompt).toContain(node ? "current-run-56" : "Task 执行者");
		expect(prompt).not.toContain(token);
		expect(prompt).not.toContain("do not replay initial input");
		expect(JSON.stringify(host.notifications)).not.toContain(token);
	} finally {
		held.resolve();
		host.shutdown(ctx);
		lease.close();
		server.stop(true);
		rmSync(directory, { recursive: true, force: true });
	}
});
