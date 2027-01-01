/**
 * connect-argo's two startup modes at the OMP assembly seam (S1; P2, P3, P4, P6, P15, P16,
 * P18, P19, P23, P26, P33, P34).
 *
 * The extension is driven exactly as the loader drives it: one mode's assembly binds the shared
 * definition against the OMP double, a native session start is delivered as the host delivers it,
 * and the panel is the fake HTTP call at the extension's own client seam. The auto mode's
 * enabling startup policy is the intent; what the panel receives, what the marker area renders,
 * and how the registered value behaves are the observable result.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import connectArgoAuto from "../../entrypoints/omp-auto/connect-argo";
import connectArgoManual from "../../entrypoints/omp/connect-argo";
import {
	EVENTS_PATH,
	type PanelRequest,
	setPanelRequestForTest,
	envelopeOf,
	registered,
	cleanupPanelTest,
} from "./support/panel-protocol";
import { argoSessions } from "../../extensions/connect-argo/shared-logic/session/session";
import { connectArgoOmp } from "../../extensions/connect-argo/harnesses/omp-assembly";
import { AUTOMATIC_STARTUP_POLICY, MANUAL_STARTUP_POLICY } from "../../extensions/connect-argo/harnesses/startup-modes";
import type { OmpCommandContext } from "../../adapters/omp";
import type { HttpRequestOptions, HttpRequestResult } from "../../framework/interface/general/http";
import { ControlledClock } from "./support/controlled-clock";
import { type OmpDouble, ompDouble } from "./support/omp-double";

/** The framework's one marker-area widget, as the OMP adapter owns it. */
const MARKER_AREA_KEY = "semantic-extensions";
const MARKER_AREA_PLACEMENT = "aboveEditor";
/** The extension's marker text: what the area shows while `enabled`. */
const MARKER_TEXT = "⚓ connectArgo";
/** What the operator is told when the panel did not answer as a register. */
const ARM_FAILED = "无法连接 Pi-Argonauts，未启用；HTTP 503，后端拒绝登记，请检查后端日志";
/** What the operator is told when a registered session is connected. */
const CONNECTED = "已接入 Pi-Argonauts 面板（当前 1 个在线会话）";
/** What the operator is told when an explicit off removed the row. */
const DISCONNECTED = "已断开 Pi-Argonauts 面板";
/** What the operator is told when an activation arrives while the unregister is on the wire. */
const DISCONNECTING = "正在断开 Pi-Argonauts 面板，请稍后重试";
/** What a session without a UI is told when an activation is attempted. */
const NO_UI_REFUSAL = "当前模式无 UI，不支持接入面板";
/** The endpoint the extension's own `config.yaml` ships; the file is the only source. */
const ENDPOINT = "http://127.0.0.1:18787";
/** The request budget the same file ships, in milliseconds. */
const SHIPPED_TIMEOUT_MS = 1000;

/** One outbound request the extension made, as the framework's call received it. */
interface Request {
	readonly url: string;
	readonly init: HttpRequestOptions;
}



/** Records every request and answers each one with the registered receipt a live panel answers. */
function panel(): { readonly requests: Request[]; readonly request: PanelRequest } {
	const requests: Request[] = [];
	return {
		requests,
		request: async (url, init = {}) => {
			requests.push({ url, init });
			const kind = envelopeOf({ url, init }).kind;
			return ({ ok: true as const, response: new Response(JSON.stringify(kind === "full" ? registered() : { outcome: "accepted" }),
				{ status: 200 },) });
		},
	};
}

/** Binds one assembly against a fresh double and installs the panel above. */
function bound(assembly: (pi: OmpDouble["api"]) => void, request: PanelRequest): OmpDouble {
	const double = ompDouble();
	assembly(double.api);
	setPanelRequestForTest(request);
	return double;
}

/** One main session's native context, with the facts the panel protocol reads. */
function contextOf(double: OmpDouble, sessionId: string, cwd: string, model: string): OmpCommandContext {
	return double.context({ sessionId, cwd, model, sessionName: sessionId });
}

/** The policy documents this suite wrote, removed after each case. */
const policyDirectories: string[] = [];

/** One startup policy document for connect-argo, in a directory of its own. */
function policyOf(choice: boolean): string {
	return policyWithText(`connect-argo:\n  enabled: ${String(choice)}\n`);
}

/** One policy document written verbatim, for a case that states an illegal shape. */
function policyWithText(text: string): string {
	const directory = mkdtempSync(path.join(tmpdir(), "connect-argo-startup-"));
	policyDirectories.push(directory);
	const file = path.join(directory, "policy.yaml");
	writeFileSync(file, text);
	return file;
}

/** Yields until a condition holds, then reports whether it did within the deadline. */
async function waitFor(condition: () => boolean, timeoutMs = 30_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (condition()) return true;
		if (Date.now() >= deadline) return false;
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** Runs one piece of a test while capturing the non-model channel (stderr). */
function withCapturedStderr<T>(run: () => T): { readonly diagnostics: string; readonly value: T } {
	const chunks: string[] = [];
	const original = process.stderr.write;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as typeof process.stderr.write;
	try {
		const value = run();
		return { diagnostics: chunks.join(""), value };
	} finally {
		process.stderr.write = original;
	}
}

afterEach(cleanupPanelTest);
afterEach(() => {
	for (const directory of policyDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("the manual entrypoint starts off and stays off until its command (P2, P15)", () => {
	test("driving a session and controlled time starts no request, timer or feedback", async () => {
		const { requests, request } = panel();
		const clock = new ControlledClock();
		const double = ompDouble({ timers: { kind: "controlled", clock } });
		connectArgoManual(double.api);
		setPanelRequestForTest(request);
		const ctx = contextOf(double, "startup-manual", "E:/work/manual", "deepseek");

		double.startSession(ctx);
		double.startRun(ctx);
		await double.settleRun(ctx);
		await clock.advanceBy(60_000);

		expect(requests).toEqual([]);
		expect(double.notifications).toEqual([]);
		expect(double.timers).toEqual([]);
		// The start published the area cleared, never a marker line: the declared value stayed off.
		expect(double.widgets[double.widgets.length - 1]?.lines).toBeUndefined();
		expect(double.appended).toEqual([]);
		expect(argoSessions.get("main:startup-manual")).toBeUndefined();

		// The same binding's command remains the way to enable it: the manual entrypoint is not disabled.
		const announced = double.nextNotification();
		double.run("connect-argo", "", ctx);
		await announced;
		expect(requests.map(envelopeOf).map(envelope => envelope.kind)).toEqual(["full", "compact"]);
		expect(double.widgets[double.widgets.length - 1]?.lines).toEqual([MARKER_TEXT]);
	});
});

describe("the selected policy, not the mode's name, decides the startup result (P4)", () => {
	test("each entrypoint's stated target is checked against its own expected result", async () => {
		const manualPanel = panel();
		const manual = bound(connectArgoManual, manualPanel.request);
		const manualCtx = contextOf(manual, "startup-manual-target", "E:/work/manual-target", "deepseek");
		manual.startSession(manualCtx);
		expect(manualPanel.requests).toEqual([]);
		expect(manual.widgets[manual.widgets.length - 1]?.lines).toBeUndefined();

		const automaticPanel = panel();
		const automatic = bound(connectArgoAuto, automaticPanel.request);
		const automaticCtx = contextOf(automatic, "startup-auto-target", "E:/work/auto-target", "deepseek");
		const announced = automatic.nextNotification();
		automatic.startSession(automaticCtx);
		await announced;
		expect(automaticPanel.requests.map(envelopeOf).map(envelope => envelope.kind)).toEqual(["full", "compact"]);
		expect(automatic.widgets[automatic.widgets.length - 1]?.lines).toEqual([MARKER_TEXT]);
	});

	test("a true or false document drives the same assembly to the stated result", async () => {
		const enabledPanel = panel();
		const enabled = bound(connectArgoOmp(policyOf(true)), enabledPanel.request);
		const enabledCtx = contextOf(enabled, "startup-policy-true", "E:/work/true", "deepseek");
		const announced = enabled.nextNotification();
		enabled.startSession(enabledCtx);
		await announced;
		expect(enabledPanel.requests.map(envelopeOf).map(envelope => envelope.kind)).toEqual(["full", "compact"]);

		const disabledPanel = panel();
		const disabled = bound(connectArgoOmp(policyOf(false)), disabledPanel.request);
		const disabledCtx = contextOf(disabled, "startup-policy-false", "E:/work/false", "deepseek");
		disabled.startSession(disabledCtx);
		expect(disabledPanel.requests).toEqual([]);
		expect(disabled.widgets[disabled.widgets.length - 1]?.lines).toBeUndefined();
	});
});

describe("the automatic entrypoint activates without a command (P3, P16, P33)", () => {
	test("the selected startup policy registers this session and then renders its marker", async () => {
		const { requests, request } = panel();
		const double = bound(connectArgoAuto, request);
		const ctx = contextOf(double, "startup-auto", "E:/work/auto", "deepseek");

		const announced = double.nextNotification();
		double.startSession(ctx);
		await announced;

		// Two requests, in order: the register the policy's intent started, then the state report
		// the command path also sends once an arm succeeds.
		expect(requests.map(envelopeOf).map(envelope => envelope.kind)).toEqual(["full", "compact"]);
		expect(requests[0]?.url).toBe(`${ENDPOINT}${EVENTS_PATH}`);
		expect(requests[0]?.init.method).toBe("POST");
		expect(JSON.parse(requests[0]?.init.body ?? "")).toEqual({
			sessionId: "startup-auto",
			kind: "report",
			data: { ready: expect.any(Boolean), timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "idle", roundSequence: 0, cwd: "E:/work/auto", harness: "omp", model: "deepseek", sessionName: "startup-auto", pid: process.pid, business: false, inputPort: expect.any(Number), compactModes: [], forkSources: [{ kind: "unknown", sessionId: "startup-auto", reason: "unreadable" }] },
		});

		// The accepted receipt is what the operator hears, and only then does the area show the line.
		expect(double.notifications).toEqual(["已接入 Pi-Argonauts 面板（当前 1 个在线会话）"]);
		// The start itself published the area cleared (the declared value was off), and the receipt's
		// write published the line: what matters is that the last render is the marker.
		expect(double.widgets[double.widgets.length - 1]).toEqual({
			key: MARKER_AREA_KEY,
			lines: [MARKER_TEXT],
			placement: MARKER_AREA_PLACEMENT,
		});
		// The heartbeat was scheduled by the same success path; nothing was persisted for this
		// memory-persisted extension, and the command registration is still there.
		expect(double.timers).toHaveLength(1);
		expect(double.appended).toEqual([]);
		expect(double.commandNames()).toEqual(["connect-argo"]);

		// The heartbeat the successful startup scheduled really beats: the same cadence and wire
		// envelope the command path uses, not a second post-startup behavior.
		double.timers[0]?.callback();
		expect(await waitFor(() => requests.length === 3)).toBe(true);
		expect(JSON.parse(requests[requests.length - 1]?.init.body ?? "")).toEqual({
			agentId: "test-agent",
			kind: "report",
			data: { ready: false, timestamp: expect.any(Number), compactStatus: "idle", compactSequence: 0, contextUsage: null, value: "idle", roundSequence: 0 },
		});
	});
});

describe("the marker follows the receipt, not the attempt (P18, P19)", () => {
	test("an unanswered register keeps the area off; a refusal stays off; only a valid receipt enables", async () => {
		const requests: Request[] = [];
		const first = Promise.withResolvers<HttpRequestResult>();
		let registers = 0;
		setPanelRequestForTest(async (url, init = {}) => {
			requests.push({ url, init });
			const envelope = envelopeOf({ url, init });
			if (envelope.kind !== "full") {
				return ({ ok: true as const, response: new Response(JSON.stringify({ outcome: "accepted" }), { status: 200 }) });
			}
			registers += 1;
			if (registers === 1) return first.promise;
			return ({ ok: true as const, response: new Response(JSON.stringify(registered()), { status: 200 }) });
		});
		const double = ompDouble();
		connectArgoAuto(double.api);
		const ctx = contextOf(double, "startup-latch", "E:/work/latch", "deepseek");

		const failed = double.nextNotification();
		double.startSession(ctx);
		await waitFor(() => requests.length === 1);

		// The register is on the wire and unanswered: the declared value is still off, so no line,
		// no heartbeat and no state report have happened.
		expect(requests.map(envelopeOf).map(envelope => envelope.kind)).toEqual(["full"]);
		expect(double.widgets[double.widgets.length - 1]?.lines).toBeUndefined();
		expect(double.timers).toEqual([]);
		expect(double.notifications).toEqual([]);

		// The panel refuses this attempt. Nothing is enabled, and the operator hears the existing word.
		first.resolve(({ ok: true as const, response: new Response(JSON.stringify({ error: "refused" }), { status: 503 }) }));
		await failed;
		expect(double.notifications).toEqual([ARM_FAILED]);
		expect(double.widgets[double.widgets.length - 1]?.lines).toBeUndefined();
		expect(double.timers).toEqual([]);
		expect(argoSessions.get("main:startup-latch")).toBeUndefined();

		// A later, valid receipt through the original command enables exactly as if it had always
		// been the command: the declared value, the state report, the marker and the heartbeat.
		const succeeded = double.nextNotification();
		double.run("connect-argo", "", ctx);
		await succeeded;
		expect(requests.map(envelopeOf).map(envelope => envelope.kind)).toEqual(["full", "full", "compact"]);
		expect(double.notifications).toEqual([ARM_FAILED, "已接入 Pi-Argonauts 面板（当前 1 个在线会话）"]);
		expect(double.widgets[double.widgets.length - 1]?.lines).toEqual([MARKER_TEXT]);
		expect(double.timers).toHaveLength(1);
	});
});

describe("automatic activation intent survives native changes without duplicate connect", () => {
	test("native changes readmit once; repeated commands do not add admissions", async () => {
		const { requests, request } = panel();
		const double = bound(connectArgoAuto, request);
		const first = contextOf(double, "startup-once", "E:/work/once", "deepseek");
		const second = contextOf(double, "startup-once-next", "E:/work/once-next", "deepseek");

		const announced = double.nextNotification();
		double.startSession(first);
		await announced;
		expect(requests.filter(sent => envelopeOf(sent).kind === "full")).toHaveLength(1);

		// Observation and navigation in the same process: a run cycle, a tree navigation and a switch
		// to another main session. The startup moment was consumed by the first start.
		double.startRun(first);
		await double.settleRun(first);
		double.navigateTree(first);
		double.switchSession(second, "new");
		await waitFor(() => requests.filter(sent => envelopeOf(sent).kind === "full").length === 2);
		double.run("connect-argo", "", second);
		double.run("connect-argo", "", second);
		expect(requests.filter(sent => envelopeOf(sent).kind === "full").map(sent => envelopeOf(sent).sessionId)).toEqual(["startup-once", "startup-once-next"]);
		expect(requests.filter(sent => envelopeOf(sent).kind === "unregister")).toHaveLength(1);
	});
});

describe("startup keeps the existing refusal rules (P23)", () => {
	test("a session without a UI is refused on stderr with no request or effect", () => {
		const { requests, request } = panel();
		const double = bound(connectArgoAuto, request);
		const ctx = double.context({ sessionId: "startup-no-ui", cwd: "E:/work/headless", hasUI: false });

		const refusal = withCapturedStderr(() => double.startSession(ctx));

		expect(refusal.diagnostics).toBe(`${NO_UI_REFUSAL}\n`);
		expect(requests).toEqual([]);
		expect(double.notifications).toEqual([]);
		expect(double.timers).toEqual([]);
		expect(double.widgets[double.widgets.length - 1]?.lines).toBeUndefined();
	});

	test("a subagent whose owner resolves is not registered independently", () => {
		const { requests, request } = panel();
		const double = bound(connectArgoAuto, request);
		double.agents.set("startup-parent", {
			id: "startup-parent",
			kind: "main",
			session: { sessionManager: { getSessionId: () => "startup-owned" } },
		});
		const ctx = double.context({
			sessionId: "startup-child",
			cwd: "E:/work/child",
			kind: "sub",
			parentId: "startup-parent",
		});

		double.startSession(ctx);

		expect(requests).toEqual([]);
		expect(double.notifications).toEqual([]);
		expect(double.timers).toEqual([]);
		expect(double.widgets).toEqual([]);
	});
});

describe("both startup modes consume the extension's one business configuration (P6)", () => {
	test("the automatic and command paths send to the configured endpoint with the configured budget", async () => {
		// The endpoint and budget are the extension's own `config.yaml`, not the startup policy:
		// each mode's request is checked at the wire, so the mode cannot be carrying a copy.
		const automaticPanel = panel();
		const automatic = bound(connectArgoAuto, automaticPanel.request);
		const automaticCtx = contextOf(automatic, "startup-config-auto", "E:/work/config-auto", "deepseek");
		const automaticNotice = automatic.nextNotification();
		automatic.startSession(automaticCtx);
		await automaticNotice;
		automatic.shutdown(automaticCtx);

		const manualPanel = panel();
		const manual = bound(connectArgoManual, manualPanel.request);
		const manualCtx = contextOf(manual, "startup-config-manual", "E:/work/config-manual", "deepseek");
		manual.startSession(manualCtx);
		// The manual mode starts no request; its command is still the one business path.
		expect(manualPanel.requests).toEqual([]);
		const manualNotice = manual.nextNotification();
		manual.run("connect-argo", "", manualCtx);
		await manualNotice;

		for (const sent of [automaticPanel.requests[0], manualPanel.requests[0]]) {
			expect(sent?.url).toBe(`${ENDPOINT}${EVENTS_PATH}`);
			expect(sent?.init.timeoutMs).toBe(SHIPPED_TIMEOUT_MS);
		}
	});
});

describe("an illegal startup policy refuses the binding before any business effect (P34)", () => {
	test("a non-boolean enabled is reported on the non-model channel and nothing is registered or sent", () => {
		const file = policyWithText('connect-argo:\n  enabled: "yes"\n');
		const { requests, request } = panel();
		const double = ompDouble();
		setPanelRequestForTest(request);

		const { diagnostics } = withCapturedStderr(() => connectArgoOmp(file)(double.api));

		// The failure names the loaded block, its field and the required type, on stderr where the
		// startup's diagnostic goes.
		expect(diagnostics).toContain("connect-argo: configuration error (config)");
		expect(diagnostics).toContain('"enabled" under "connect-argo"');
		expect(diagnostics).toContain("requires a boolean");

		// No command, session subscription or startup activation was registered; driving the
		// session and a round produces no panel request, marker, feedback or heartbeat.
		expect(double.commandNames()).toEqual([]);
		const ctx = contextOf(double, "startup-refused", "E:/work/refused", "deepseek");
		double.startSession(ctx);
		double.startRun(ctx);
		expect(requests).toEqual([]);
		expect(double.notifications).toEqual([]);
		expect(double.widgets).toEqual([]);
		expect(double.timers).toEqual([]);
		expect(double.appended).toEqual([]);
	});
});

/** One controlled way an automatic registration can fail, as the panel seam settles it. */
interface RegisterFailure {
	/** What this controlled failure represents, in the scenario's own words. */
	readonly label: string;
	readonly expected: string;
	/** The answer's status, when the panel answered at all. */
	readonly status?: number;
	/** The answer's body, when the panel answered at all. */
	readonly body?: unknown;
	/** The rejection, when the request itself failed (an unreachable panel or the wait running out). */
	readonly rejection?: Error;
}

/**
 * The four ways a startup register can fail without a valid receipt: a refusal, a 2xx that is
 * not the registered receipt, a registered-shaped body missing its count, and a request that
 * never settles as a response at all.
 */
const REGISTER_FAILURES: readonly RegisterFailure[] = [
	{ label: "a refusal", expected: ARM_FAILED, status: 503, body: { error: "refused" } },
	{ label: "a 2xx answer that is not the registered receipt", expected: "无法连接 Pi-Argonauts，未启用；HTTP 200，登记回执无效，请核对扩展与后端版本", status: 200, body: { outcome: "accepted" } },
	{ label: "a registered-shaped answer without its online count", expected: "无法连接 Pi-Argonauts，未启用；HTTP 200，登记回执无效，请核对扩展与后端版本", status: 200, body: { outcome: "registered" } },
	{ label: "a request the transport rejects (unreachable panel or the wait running out)", expected: "无法连接 Pi-Argonauts，未启用；连接失败，请检查面板地址和监听状态", rejection: new Error("The request timed out") },
];

/**
 * Records every request and fails the first register with the scenario's answer; every later
 * register is the operator's own retry, answered with the valid receipt a working panel sends.
 */
function failingPanel(failure: RegisterFailure): { readonly requests: Request[]; readonly request: PanelRequest } {
	const requests: Request[] = [];
	let registers = 0;
	return {
		requests,
		request: async (url, init = {}) => {
			requests.push({ url, init });
			if (envelopeOf({ url, init }).kind !== "full") {
				return ({ ok: true as const, response: new Response(JSON.stringify({ outcome: "accepted" }), { status: 200 }) });
			}
			registers += 1;
			if (registers > 1) {
				return ({ ok: true as const, response: new Response(JSON.stringify(registered()), { status: 200 }) });
			}
			if (failure.rejection !== undefined) return { ok: false, failure: { kind: "transport", error: failure.rejection } };
			return ({ ok: true as const, response: new Response(JSON.stringify(failure.body), { status: failure.status ?? 200 }) });
		},
	};
}

/** The kinds of the requests sent so far, in wire order. */
function sentKinds(requests: readonly Request[]): string[] {
	return requests.map(sent => envelopeOf(sent).kind);
}

describe("a failed startup registration keeps the existing close and feedback rules (P19)", () => {
	for (const [index, failure] of REGISTER_FAILURES.entries()) {
		/*
		 * Expected: the started session stays off — no marker line, no state report, no heartbeat —
		 * and the operator hears the extension's existing failure text once, at error severity. The
		 * attempt is not retried, and the original command still connects and disconnects as before.
		 *
		 * Independent source: the failure texts and the register/state/heartbeat envelope vocabulary
		 * are the contract's and the shipped extension's (README, feedback table); "a failed arm
		 * leaves the session unarmed" is the pre-existing rule this ticket must preserve.
		 *
		 * The violation this distinguishes: a path that writes enabled before the receipt, schedules
		 * the heartbeat on the attempt, suppresses the failure text, loosens the receipt test, or
		 * retries on its own.
		 */
		test(`a register that ends in ${failure.label} never enables the session or retries`, async () => {
			const { requests, request } = failingPanel(failure);
			const double = bound(connectArgoAuto, request);
			const ctx = contextOf(double, `startup-failure-${index}`, "E:/work/failure", "deepseek");
			const announced = double.nextNotification();

			double.startSession(ctx);
			await announced;

			// The one attempt failed and said exactly what a failed command-path arm says.
			expect(double.notifications).toEqual([failure.expected]);
			expect(double.notificationLevels).toEqual(["error"]);
			expect(sentKinds(requests)).toEqual(["full"]);
			// The startup publication is the area cleared: the declared value never left off.
			expect(double.widgets[double.widgets.length - 1]).toEqual({
				key: MARKER_AREA_KEY,
				lines: undefined,
				placement: MARKER_AREA_PLACEMENT,
			});
			// Nothing was armed, so no heartbeat was scheduled and nothing reports state.
			expect(double.timers).toEqual([]);
			// connect-argo's memory State has no persistence medium: neither the attempt nor the
			// failure writes a connection record.
			expect(double.appended).toEqual([]);

			// A round after the failure changes nothing: the extension has no record to report from
			// and the failed attempt is not retried by observation; a retry would have had to be a
			// scheduled timer, and none was scheduled.
			double.startRun(ctx);
			await double.settleRun(ctx);
			expect(sentKinds(requests)).toEqual(["full"]);
			expect(double.timers).toEqual([]);

			// The existing manual operation remains the way in: the same command arms this session,
			// and its success path is the unchanged one.
			const connected = double.nextNotification();
			double.run("connect-argo", "", ctx);
			await connected;
			// The arm's state report leaves through the owner's outbound queue, so await the push
			// itself rather than assuming it landed in the same microtask as the notification.
			expect(await waitFor(() => sentKinds(requests).includes("compact"))).toBe(true);
			expect(sentKinds(requests)).toEqual(["full", "full", "compact"]);
			expect(double.notifications).toEqual([failure.expected, CONNECTED]);
			expect(double.widgets[double.widgets.length - 1]?.lines).toEqual([MARKER_TEXT]);
			expect(double.timers).toHaveLength(1);

			// And the existing manual operation still turns it off: unregister, cleared area, stopped beat.
			const disconnected = double.nextNotification();
			double.run("connect-argo", "off", ctx);
			await disconnected;
			expect(sentKinds(requests)).toEqual(["full", "full", "compact", "unregister"]);
			expect(double.notifications).toEqual([failure.expected, CONNECTED, DISCONNECTED]);
			expect(double.widgets[double.widgets.length - 1]?.lines).toBeUndefined();
			expect(double.timers.every(timer => timer.cancelled)).toBe(true);
			// Even a successful connection is held in memory only: no session-entry payload exists.
			expect(double.appended).toEqual([]);
		});
	}
});

describe("startup and command admission keep the existing refusal rules (P23)", () => {
	test("a session without a UI is refused on stderr for both entry points, with no request or effect", () => {
		const { requests, request } = panel();
		const double = bound(connectArgoAuto, request);
		const ctx = double.context({ sessionId: "startup-no-ui-admission", cwd: "E:/work/headless", hasUI: false });

		// The startup intent and the operator's command are the two entry points of one activation;
		// neither may bypass the existing no-UI refusal, and neither says anything on a UI channel.
		const refusal = withCapturedStderr(() => {
			double.startSession(ctx);
			double.run("connect-argo", "", ctx);
		});

		expect(refusal.diagnostics).toBe(`${NO_UI_REFUSAL}\n${NO_UI_REFUSAL}\n`);
		expect(requests).toEqual([]);
		expect(double.notifications).toEqual([]);
		expect(double.timers).toEqual([]);
		expect(double.widgets).toEqual([]);
	});

	test("a subagent's start and command stay silent and register nothing", () => {
		const { requests, request } = panel();
		const double = bound(connectArgoAuto, request);
		double.agents.set("startup-admission-parent", {
			id: "startup-admission-parent",
			kind: "main",
			session: { sessionManager: { getSessionId: () => "startup-admission-owned" } },
		});
		const ctx = double.context({
			sessionId: "startup-admission-child",
			cwd: "E:/work/child",
			kind: "sub",
			parentId: "startup-admission-parent",
		});

		const attempt = withCapturedStderr(() => {
			double.startSession(ctx);
			double.run("connect-argo", "", ctx);
		});

		// The deliberate silence is the existing rule, and the inherited session never registers
		// as a connection of its own.
		expect(attempt.diagnostics).toBe("");
		expect(requests).toEqual([]);
		expect(double.notifications).toEqual([]);
		expect(double.timers).toEqual([]);
		expect(double.widgets).toEqual([]);
	});

	test("an activation during the unregister in flight is still refused in an automatic binding", async () => {
		const requests: Request[] = [];
		const unregister = Promise.withResolvers<HttpRequestResult>();
		setPanelRequestForTest(async (url, init = {}) => {
			requests.push({ url, init });
			const kind = envelopeOf({ url, init }).kind;
			if (kind === "unregister") return unregister.promise;
			return ({ ok: true as const, response: new Response(JSON.stringify(kind === "full" ? registered() : { outcome: "accepted" }),
				{ status: 200 },) });
		});
		const double = ompDouble();
		connectArgoAuto(double.api);
		const ctx = contextOf(double, "startup-disconnecting", "E:/work/window", "deepseek");

		const connected = double.nextNotification();
		double.startSession(ctx);
		await connected;
		expect(await waitFor(() => sentKinds(requests).includes("compact"))).toBe(true);

		// The operator's off puts the unregister on the wire; a second activation arriving before it
		// settles is refused rather than queued, exactly as on the command-only path.
		double.run("connect-argo", "off", ctx);
		expect(await waitFor(() => sentKinds(requests).includes("unregister"))).toBe(true);
		const refused = double.nextNotification();
		double.run("connect-argo", "", ctx);
		await refused;
		expect(double.notifications).toEqual([CONNECTED, DISCONNECTING]);
		expect(sentKinds(requests)).toEqual(["full", "compact", "unregister"]);

		unregister.resolve(({ ok: true as const, response: new Response(JSON.stringify({ outcome: "accepted" }), { status: 200 }) }));
		const disconnected = double.nextNotification();
		await disconnected;
		expect(double.notifications).toEqual([CONNECTED, DISCONNECTING, DISCONNECTED]);
		expect(sentKinds(requests)).toEqual(["full", "compact", "unregister"]);
		expect(double.widgets[double.widgets.length - 1]?.lines).toBeUndefined();
	});
});
