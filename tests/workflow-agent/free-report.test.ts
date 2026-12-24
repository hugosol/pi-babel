import { expect, test } from "bun:test";
import { nativeSessionScope } from "../../framework/behaviors/input-readiness";
import { ompAdapter } from "../../adapters/omp";
import { NODE_AGENT } from "../../extensions/workflow-agent/node-agent/definition";
import { NODE_IMPLEMENTATION } from "../../extensions/workflow-agent/node-agent/shared-logic/implementation";
import { NODE_TOOLS } from "../../extensions/workflow-agent/node-agent/shared-logic/tools";
import { businessRoles } from "./support/business-roles";
import connectArgo from "../../extensions/connect-argo/harnesses/omp";
import { ompDouble } from "../connect-argo/support/omp-double";
import { cleanupPanelTest, envelopeOf, registered, setPanelRequestForTest } from "../connect-argo/support/panel-protocol";
import { ControlledClock } from "../connect-argo/support/controlled-clock";
import type { HttpRequestResult } from "../../framework/interface/general/http";

// P47 / public report tool: a response that echoes Authorization must not echo it into tool feedback.
test("session-identity-fork-groups P47: report failure feedback redacts the live credential", async () => {
	const served: string[] = [];
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
		const auth = request.headers.get("authorization") ?? "missing";
		served.push(new URL(request.url).pathname);
		return new URL(request.url).pathname.endsWith("/report")
			? Response.json({ code: "non-retryable", message: `Peer said ${auth}` }, { status: 403 })
			: Response.json({ code: "unexpected" }, { status: 500 });
	} });
	const roles = businessRoles(server.url.origin);
	try {
		const result = await NODE_TOOLS.find(tool => tool.name === "report")!.execute({ operations: roles.node }, { body: "progress", can_complete: false }, {
			sessionId: roles.sessionId, callId: "redacted-report-error",
		});
		expect(result).toMatchObject({ isError: true });
		expect(JSON.stringify(result)).toContain("non-retryable");
		expect(JSON.stringify(result)).not.toContain("business-test-token");
		expect(served).toEqual(["/api/workflow/node/report"]);
	} finally { roles.close(); server.stop(true); }
});

// P24/P25 / public command and report tool: a held revoke must not keep the old
// heartbeat or business transport alive. On reconnect the backend still controls the role.
test("session-identity-fork-groups P24/P25: off stops business immediately; reconnection preserves role authorization", async () => {
	const clock = new ControlledClock();
	const host = ompDouble({ timers: { kind: "controlled", clock } });
	connectArgo(host.api);
	const panelEvents: string[] = [];
	const released = Promise.withResolvers<HttpRequestResult>();
	let token = "";
	let admissions = 0;
	setPanelRequestForTest(async (_url, init = {}) => {
		const { kind } = envelopeOf({ init });
		panelEvents.push(kind);
		if (kind === "register") {
			token = `role-lease-${++admissions}`;
			return { ok: true, response: Response.json(registered(1, "persistent-node-role", token)) };
		}
		if (kind === "unregister") return released.promise;
		return { ok: true, response: Response.json({ outcome: "accepted" }) };
	});
	const reports: unknown[] = [];
	let allowReport = true;
	const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		if (new URL(request.url).pathname !== "/api/workflow/node/report") return new Response(null, { status: 404 });
		reports.push(await request.json());
		if (!allowReport || request.headers.get("authorization") !== `Bearer ${token}`) return Response.json({ code: "node-unassociated" }, { status: 403 });
		return Response.json({ saved: true });
	} });
	const sessionId = "connected-report-native";
	const ctx = host.context({ sessionId, cwd: "E:/owned/work" });
	expect(ompAdapter(NODE_AGENT, { implementation: NODE_IMPLEMENTATION })(host.api).bound).toBe(true);
	const roles = businessRoles(peer.url.origin, { scope: nativeSessionScope(ctx.sessionManager), sessionId });
	const report = (body: string) => NODE_TOOLS.find(tool => tool.name === "report")!.execute({ operations: roles.node }, { body, can_complete: false }, {
		sessionId: roles.sessionId, callId: body,
	});
	host.startSession(ctx);
	try {
		const joined = host.nextNotification();
		host.run("connect-argo", "", ctx);
		await joined;
		expect(await report("before off")).toMatchObject({ isError: false });
		await clock.advanceBy(10_000);
		expect(panelEvents).toEqual(["register", "state", "heartbeat"]);
		const detached = host.nextNotification();
		host.run("connect-argo", "off", ctx);
		await clock.advanceBy(30_000);
		expect(await report("must not transmit")).toMatchObject({ isError: true, details: { body: { error: { kind: "agent-unavailable" } } } });
		expect(panelEvents).toEqual(["register", "state", "heartbeat", "unregister"]);
		expect(reports).toEqual([{ agentId: "persistent-node-role", body: "before off", canComplete: false }]);
		released.resolve({ ok: true, response: Response.json({ outcome: "accepted" }) });
		await detached;
		const rejoined = host.nextNotification();
		host.run("connect-argo", "", ctx);
		await rejoined;
		allowReport = false;
		expect(await report("backend still decides")).toMatchObject({ isError: true, details: { httpStatus: 403, body: { code: "node-unassociated" } } });
		allowReport = true;
		expect(await report("same role again")).toMatchObject({ isError: false });
		expect(reports).toEqual(["before off", "backend still decides", "same role again"].map(body => ({ agentId: "persistent-node-role", body, canComplete: false })));
	} finally {
		released.resolve({ ok: true, response: Response.json({ outcome: "accepted" }) });
		host.shutdown(ctx);
		cleanupPanelTest();
		roles.close();
		peer.stop(true);
	}
});

// P38 replacement at approved tool seam: reporting is orthogonal to result approval.
// Violation: retaining a context/policy gate or native report confirmation. Reject all
// non-report HTTP and count confirmations without any approval prerequisite.
test("node report sends progress failure questions and handoff without approval or confirmation", async () => {
	const calls: unknown[] = [];
	let confirmations = 0;
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		if (new URL(request.url).pathname !== "/api/workflow/node/report") return Response.json({ error: "report must not query approval" }, { status: 503 });
		calls.push(await request.json());
		return Response.json({ saved: true, notification: { status: "submitted" } });
	} });
	const roles = businessRoles(server.url.origin);
	try {
		for (const [body, can_complete] of [["progress", false], ["failure", false], ["question", false], ["handoff", true]] as const) {
			const result = await NODE_TOOLS.find(tool => tool.name === "report")!.execute({ operations: roles.node }, { body, can_complete }, {
				sessionId: roles.sessionId, callId: body, confirm: async () => { confirmations++; return false; },
			});
			expect(result).toMatchObject({ isError: false, details: { body: { saved: true } } });
		}
		expect(confirmations).toBe(0);
		expect(calls).toEqual([
			{ agentId: roles.agentId, body: "progress", canComplete: false },
			{ agentId: roles.agentId, body: "failure", canComplete: false },
			{ agentId: roles.agentId, body: "question", canComplete: false },
			{ agentId: roles.agentId, body: "handoff", canComplete: true },
		]);
	} finally { roles.close(); server.stop(true); }
});
