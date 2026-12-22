import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type CapturedRequest, type CaptureServer, type CaptureServerOptions, ControlledSession, createRunRoot, customMessages,
	resolveInstalledOmp, spawnedSessionFiles, startCaptureServer, writeAgentSettings, writeBlockingAgent,
} from ".";
import { providerMessages } from "../workflow-agent/support/prompt-dock";
import { guidance } from "./fixtures/conditional-prompt-input/entrypoint";
import { DOCK_CAPTURE_BASE_URL_ENV, DOCK_MODEL_SELECTOR } from "./fixtures/extension-root/provider";

async function withSession(
	label: string,
	respond: NonNullable<CaptureServerOptions["respond"]>,
	exercise: (session: ControlledSession, capture: CaptureServer, cwd: string) => Promise<void>,
) {
	const harness = await resolveInstalledOmp();
	const runRoot = createRunRoot(label);
	const capture = startCaptureServer({ dir: runRoot.captureDir, respond });
	let session: ControlledSession | undefined;
	try {
		writeBlockingAgent(runRoot.agentDir);
		writeAgentSettings(runRoot.agentDir, {
			"task.batch": true, "task.maxRecursionDepth": 2, "task.enableEffort": true, "task.agentIdleTtlMs": 50,
		});
		session = await ControlledSession.start({
			harness, runRoot, model: DOCK_MODEL_SELECTOR, extraArgs: ["--offline"],
			extensions: [join(import.meta.dir, "fixtures/extension-root/provider.ts"), join(import.meta.dir, "fixtures/conditional-prompt-input/entrypoint.ts")],
			env: { [DOCK_CAPTURE_BASE_URL_ENV]: capture.baseUrl, HOME: runRoot.agentDir, USERPROFILE: runRoot.agentDir },
		});
		expect(await session.prompt("/dock-input")).toMatchObject({ agentInvoked: false, status: "completed" });
		await exercise(session, capture, runRoot.workDir);
	} finally {
		try {
			if (session) expect(await session.stop()).toMatchObject({ exitCode: 0, timedOut: false });
		} finally {
			capture.stop();
			runRoot.dispose();
		}
	}
}

async function until(session: ControlledSession, label: string, ready: () => boolean) {
	// The RPC child writes stderr and sends HTTP requests outside the test clock.
	const deadline = performance.now() + 15_000;
	while (!ready()) {
		if (performance.now() >= deadline) throw new Error(`Missing ${label}: ${session.diagnostics()}`);
		await Bun.sleep(15);
	}
}

function copies(request: CapturedRequest) {
	return request.raw.split(guidance).length - 1;
}

function notes(session: ControlledSession, file?: string) {
	return customMessages(session.sessionLog(file).entries, "dock-input:note");
}

test("P2 P7 installed OMP matches the merged queue, not tool output or prior input", async () => {
	const release = Promise.withResolvers<void>();
	await withSession("conditional-queue", async ({ index }) => {
		if (index === 1) return { toolCall: { name: "read", arguments: JSON.stringify({ path: "input.txt" }) } };
		if (index === 3) await release.promise;
		return { replyText: `answer-${index}` };
	}, async (session, capture, cwd) => {
		writeFileSync(join(cwd, "input.txt"), "TOOL-RESULT ROUTE-KEY");
		const first = "ROUTE-KEY read the file";
		expect((await session.prompt(first)).status).toBe("completed");
		expect(capture.requests().map(copies)).toEqual([1, 1]);
		expect(providerMessages(capture.requests()[1]!).some(m => m.role === "tool" && m.content.includes("TOOL-RESULT ROUTE-KEY"))).toBe(true);
		const original = notes(session);
		expect(original).toHaveLength(1);

		await session.request({ type: "set_follow_up_mode", mode: "all" });
		const ordinary = session.prompt("plain question");
		try {
			await until(session, "ordinary request", () => capture.requests().length === 3);
			const request = capture.requests()[2]!;
			expect(request.raw).toContain("plain question");
			expect(request.raw).toContain("TOOL-RESULT ROUTE-KEY");
			expect(copies(request)).toBe(1);
			expect(notes(session)).toEqual(original);
			await session.request({ type: "follow_up", message: "batch-left" });
			await session.request({ type: "follow_up", message: "batch-right" });
		} finally {
			release.resolve();
			expect((await ordinary).status).toBe("completed");
		}
		await session.awaitFrame(frame => frame.type === "message_end" && JSON.stringify(frame.message).includes("answer-4"), "batch answer");
		await session.stop();
		expect(capture.requests().map(copies)).toEqual([1, 1, 1, 2]);
		const batch = capture.requests()[3]!;
		expect(batch.raw).toContain("batch-left");
		expect(batch.raw).toContain("batch-right");
		const merged = session.stderr().match(/dock-start \S+ prompt ("batch-left.*batch-right")/);
		expect(merged).not.toBeNull();
		expect(session.stderr()).toContain(`dock-match ${merged![1]}`);
		expect(notes(session).map(note => note.content)).toEqual([guidance, guidance]);
	});
}, 90_000);

test("P8 installed OMP revives a parked child without reusing its previous input", async () => {
	const assignment = "ROUTE-KEY answer the child assignment";
	const wake = "answer the peer message";
	const delegate = "ROUTE-KEY delegate to a worker";
	const send = "send the worker a message";
	const opening = (request: CapturedRequest) => providerMessages(request).find(m => m.role === "user")?.content ?? "";
	// OMP may also send the assignment to its title model, outside the child session.
	const childRequest = (request: CapturedRequest) => {
		const text = opening(request);
		return text.includes(assignment) && text.includes("current working directory:");
	};
	await withSession("conditional-revive", request => {
		const messages = providerMessages(request);
		const last = messages[messages.length - 1];
		if (last?.role !== "user") return { replyText: "done" };
		if (!messages.some(m => m.role === "assistant") && messages.some(m => m.role === "user" && m.content.includes(delegate))) {
			return { toolCall: { name: "task", arguments: JSON.stringify({
				context: "Reply with one word.",
				tasks: [{ name: "dock-child", agent: "dock-worker", task: assignment, solutionSpace: "one fixed answer", effort: "lo" }],
			}) } };
		}
		if (last.content.includes(send)) return { toolCall: { name: "write", arguments: JSON.stringify({ path: "agent://dock-child", content: wake }) } };
		return { replyText: "done" };
	}, async (session, capture) => {
		expect((await session.prompt(delegate)).status).toBe("completed");
		expect(capture.requests().filter(request => opening(request).includes(delegate)).map(copies), session.stderr()).toEqual([1, 1]);
		expect(capture.requests().filter(childRequest).map(copies), session.stderr()).toEqual([1]);
		// Parking disposes the native binding. Wait for that event, not the idle timer.
		const shutdowns = () => session.stderr().split("dock-shutdown dock-child").length - 1;
		await until(session, "child parking", () => shutdowns() === 1);
		const main = session.sessionLog().file;
		const children = spawnedSessionFiles(main);
		expect(children).toHaveLength(1);
		const before = notes(session, children[0]);
		expect(before).toHaveLength(1);
		const matches = () => session.stderr().split("\n").filter(line => line.startsWith("dock-match "));
		const initial = matches();
		expect(initial).toHaveLength(2);

		expect((await session.prompt(send)).status).toBe("completed");
		await until(session, "revived child completion", () => shutdowns() === 2);
		expect(session.stderr()).toContain('dock-start dock-child revive ""');
		const child = capture.requests().filter(childRequest);
		expect(child.map(copies)).toEqual([1, 1]);
		expect(child[1]!.raw).toContain(wake);
		const resumed = session.sessionLog(children[0]);
		expect(customMessages(resumed.entries, "irc:incoming").map(message => message.content).join("")).toContain(wake);
		expect(customMessages(resumed.entries, "dock-input:note")).toEqual(before);

		expect((await session.prompt("ordinary question after revival")).status).toBe("completed");
		await session.stop();
		const requests = capture.requests();
		const next = requests[requests.length - 1]!;
		expect(next.raw).toContain("ordinary question after revival");
		expect(copies(next)).toBe(1);
		expect(notes(session, main)).toHaveLength(1);
		expect(matches()).toEqual(initial);
	});
}, 120_000);
