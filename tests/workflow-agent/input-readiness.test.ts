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
import { ompDouble } from "../connect-bot/support/omp-double";

// Seam: shipped node implementation through the native OMP adapter, with only HTTP and
// the host loader doubled. A register receipt exists before the backend publishes the node
// association; interpreting that temporary absence as readiness, or copying the backend's
// response into the provider prompt, fails this scenario.
test("session-identity-fork-groups P32/P47 requires authenticated node readback and keeps credentials out of the native prompt", async () => {
	const directory = mkdtempSync(join(tmpdir(), "role-readiness-"));
	const token = "fixture-role-secret-9b88";
	const sessionId = "node-readiness-native";
	const agentId = "ready-node-agent";
	const held = Promise.withResolvers<void>();
	const arrived = Promise.withResolvers<void>();
	const authenticated: boolean[] = [];
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		if (new URL(request.url).pathname !== "/api/workflow/node/context") return new Response(null, { status: 404 });
		const authorized = request.headers.get("authorization") === `Bearer ${token}`;
		authenticated.push(authorized);
		if (!authorized || request.headers.get("x-herdr-agent-id") !== agentId || (await request.json()).agentId !== agentId) return new Response(null, { status: 400 });
		if (authenticated.length === 1) return Response.json({ code: "node-unassociated", message: token }, { status: 403 });
		arrived.resolve();
		await held.promise;
		return Response.json({ runId: "current-run-56", nodeId: "current-node-56", executionId: "current-execution-56", initialInput: "do not replay initial input", token });
	} });
	const config = join(directory, "workflow.yaml");
	writeFileSync(config, `endpoint: "${server.url.origin}"\nrequestTimeoutMs: 2000\ncollectTimeoutMs: 2000\nreportConfirmationTimeoutMs: 2000\napproveConfirmationTimeoutMs: 2000\n`);
	const host = ompDouble();
	const ctx = host.context({ sessionId, cwd: directory });
	const lease = openAgentConnection(nativeSessionScope(ctx.sessionManager), sessionId, agentCredentials(agentId, token), { business: true, roleReadiness: "required" });
	try {
		const definition = defineExtension({ ...NODE_AGENT, id: "node-role-readiness-fixture", config: { ...NODE_AGENT.config!, path: config } });
		const binding = ompAdapter(definition, { implementation: NODE_IMPLEMENTATION })(host.api);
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
		expect(prompt).toContain("current-run-56");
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
