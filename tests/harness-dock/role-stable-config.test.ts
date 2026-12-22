import { expect, test } from "bun:test";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { promptDock } from "../workflow-agent/support/prompt-dock";
import { nativeIdentity, roleCall } from "../workflow-agent/support/role-tools";

test("P7 node uses the deployment endpoint and request budget, not cwd or ID-derived configuration", async () => {
	const fallbackCalls: string[] = [];
	const wrong = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) { fallbackCalls.push(request.url); return Response.json({ wrong: true }); } });
	const calls: { path: string; body: unknown }[] = [];
	const sockets = new Set<Socket>();
	const heldClosed = Promise.withResolvers<number>();
	let holding = false;
	const reportReply = { independent: "explicit-deployment-endpoint", saved: true };
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		calls.push({ path: request.url!, body: JSON.parse(Buffer.concat(chunks).toString()) });
		response.writeHead(200, { "content-type": "application/json" });
		response.flushHeaders();
		if (holding) {
			const started = performance.now();
			response.once("close", () => heldClosed.resolve(performance.now() - started));
			return;
		}
		// The OMP process owns the real deadline; a delayed body rejects the 1 ms fallback.
		await Bun.sleep(90);
		response.end(JSON.stringify(reportReply));
	});
	server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
	const ready = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", ready.resolve);
	await ready.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No explicit endpoint");
	try {
		const budgets = "reportConfirmationTimeoutMs: 20000\napproveConfirmationTimeoutMs: 60000\ncollectTimeoutMs: 1600\n";
		const config = `endpoint: http://127.0.0.1:${address.port}\nrequestTimeoutMs: 700\n${budgets}`;
		const misleadingConfig = `endpoint: http://127.0.0.1:${wrong.port}\nrequestTimeoutMs: 1\n${budgets}`;
		const node = await promptDock("node", { config, misleadingConfig });
		try {
			const nodeId = await nativeIdentity(node);
			expect((await roleCall(node, "report", { body: "P7 explicit config", can_complete: false })).body).toMatchObject(reportReply);
			holding = true;
			expect(await roleCall(node, "report", { body: "P7 ordinary budget", can_complete: false })).toMatchObject({ isError: true, body: { error: { kind: "timeout" } } });
			const elapsed = await heldClosed.promise;
			expect(elapsed).toBeGreaterThanOrEqual(350);
			expect(elapsed).toBeLessThan(3000);
			expect(fallbackCalls).toEqual([]);
			expect(calls).toEqual(["P7 explicit config", "P7 ordinary budget"].map(body => ({
				path: "/api/workflow/node/report", body: { agentId: `fixture-agent-${nodeId}`, body, canComplete: false },
			})));
		} finally { await node.close(); }
	} finally {
		wrong.stop(true);
		for (const socket of sockets) socket.destroy();
		const closed = Promise.withResolvers<void>();
		server.close(error => error ? closed.reject(error) : closed.resolve());
		await closed.promise;
	}
}, 300_000);
