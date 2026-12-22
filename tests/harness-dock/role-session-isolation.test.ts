import { expect, test } from "bun:test";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { promptDock } from "../workflow-agent/support/prompt-dock";
import { beginRoleCall, lastRoleResult, nativeIdentity, roleCall } from "../workflow-agent/support/role-tools";

test("P3 overlapping node Sessions cancel independently and can both report again", async () => {
	const calls: { path: string; body: unknown }[] = [];
	const sockets = new Set<Socket>();
	const leftReceived = Promise.withResolvers<void>();
	const rightReceived = Promise.withResolvers<void>();
	const leftClosed = Promise.withResolvers<void>();
	const releaseRight = Promise.withResolvers<void>();
	let rightClosed = false;
	const reply = { saved: true, report: { id: "independent-report-3" }, notification: { status: "submitted" } };
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString());
		calls.push({ path: request.url!, body });
		response.writeHead(200, { "content-type": "application/json" });
		if (body.body === "held left report") {
			response.flushHeaders();
			response.once("close", leftClosed.resolve);
			leftReceived.resolve();
			return;
		}
		if (body.body === "held right report") {
			response.flushHeaders();
			response.once("close", () => { rightClosed = true; });
			rightReceived.resolve();
			await releaseRight.promise;
		}
		response.end(JSON.stringify(reply));
	});
	server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
	const ready = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", ready.resolve);
	await ready.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No isolated endpoint");
	const cleanup: (() => Promise<void>)[] = [async () => {
		releaseRight.resolve();
		for (const socket of sockets) socket.destroy();
		const closed = Promise.withResolvers<void>();
		server.close(error => error ? closed.reject(error) : closed.resolve());
		await closed.promise;
	}];
	try {
		const config = `endpoint: http://127.0.0.1:${address.port}\nrequestTimeoutMs: 10000\nreportConfirmationTimeoutMs: 20000\napproveConfirmationTimeoutMs: 60000\ncollectTimeoutMs: 10000\n`;
		const left = await promptDock("node", { config }); cleanup.unshift(() => left.close());
		const right = await promptDock("node", { config }); cleanup.unshift(() => right.close());
		const leftId = await nativeIdentity(left);
		const rightId = await nativeIdentity(right);
		expect(leftId).not.toBe(rightId);
		const reportCall = (id: string, body: string, canComplete: boolean) => ({
			path: "/api/workflow/node/report", body: { agentId: `fixture-agent-${id}`, body, canComplete },
		});
		const leftPending = beginRoleCall(left, "report", { body: "held left report", can_complete: false });
		const rightPending = beginRoleCall(right, "report", { body: "held right report", can_complete: false });
		await Promise.all([leftReceived.promise, rightReceived.promise]);
		expect(calls).toEqual(expect.arrayContaining([reportCall(leftId, "held left report", false), reportCall(rightId, "held right report", false)]));
		expect((await left.session.request({ type: "abort" })).success).toBe(true);
		await leftPending;
		await leftClosed.promise;
		expect(lastRoleResult(left)).toMatchObject({ isError: true, body: { error: { kind: "cancelled" } } });
		expect(rightClosed).toBe(false);
		releaseRight.resolve();
		expect((await rightPending).status).toBe("completed");
		expect(lastRoleResult(right).body).toMatchObject(reply);
		expect((await roleCall(left, "report", { body: "next left report", can_complete: true })).body).toMatchObject(reply);
		expect((await roleCall(right, "report", { body: "next right report", can_complete: true })).body).toMatchObject(reply);
		expect(calls.slice(2)).toEqual([reportCall(leftId, "next left report", true), reportCall(rightId, "next right report", true)]);
	} finally {
		releaseRight.resolve();
		for (const close of cleanup) await close();
	}
}, 300_000);
