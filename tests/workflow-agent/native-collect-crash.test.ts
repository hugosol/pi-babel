import { afterAll, beforeAll, expect, test } from "bun:test";
import { fork } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { setTimeout, clearTimeout } from "node:timers";
import type { ConversationId, JsonObject, TaskId } from "@earendil-works/pi-durable";
import type { Collection, PendingApproval, WorkflowSnapshot } from "../../extensions/durable-workflow/shared-logic/model";
import type { Fault, FaultPoint, Message, Operation, Submitted } from "./support/collect-crash-worker";

type Dispatch = { callId: string; conversationId: ConversationId; attemptId: string };
type Waiter = { taskId: TaskId; key: string };
type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void };
type Exit = { code: number | null; signal: NodeJS.Signals | null };
const buildDirectory = mkdtempSync(join(tmpdir(), "native-collect-build-"));
const entry = join(buildDirectory, "collect-crash-worker.js");
beforeAll(async () => {
	const build = await Bun.build({ entrypoints: [join(import.meta.dir, "support/collect-crash-worker.ts")], outdir: buildDirectory, target: "node", format: "esm" });
	if (!build.success) throw new Error(`Could not build collect crash fixture: ${build.logs.map(String).join("\n")}`);
});
afterAll(() => rmSync(buildDirectory, { recursive: true, force: true }));

function deferred<T>(): Deferred<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	void promise.catch(() => {});
	return { promise, resolve, reject };
}

function worker(directory: string) {
	const child = fork(entry, [directory], { execPath: "node", execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
	const ready = deferred<ConversationId>();
	const fault = deferred<Fault>();
	const pending = new Map<number, Deferred<unknown>>();
	let sequence = 0;
	let failure: Error | undefined;
	let stderr = "";
	function fail(error: Error) {
		failure ??= error;
		ready.reject(failure);
		fault.reject(failure);
		for (const request of pending.values()) request.reject(failure);
		pending.clear();
	}
	child.stdout!.on("data", chunk => appendFileSync(join(directory, "process.log"), chunk));
	child.stderr!.on("data", chunk => { stderr += String(chunk); appendFileSync(join(directory, "process.log"), chunk); });
	child.on("error", fail);
	child.on("message", (message: Message) => {
		if (message.event === "ready") ready.resolve(message.result as ConversationId);
		else if (message.event === "fault") fault.resolve(message.result as Fault);
		else if (message.event === "error") fail(new Error(message.error));
		else {
			const request = pending.get(message.id!);
			if (!request) return;
			pending.delete(message.id!);
			if (message.error) request.reject(new Error(message.error));
			else request.resolve(message.result);
		}
	});
	const exited = Promise.withResolvers<Exit>();
	const exit = exited.promise;
	child.on("close", (code, signal) => {
		fail(new Error(`Collect worker exited ${code}/${signal}`));
		exited.resolve({ code, signal });
	});
	let stopping: Promise<Exit> | undefined;
	function stop() {
		stopping ??= (async () => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			return exit;
		})();
		return stopping;
	}
	async function bounded<T>(operation: Promise<T>, label: string): Promise<T> {
		// Real child-process deadlines cannot use the parent test clock. Fault placement uses IPC, not time.
		const expired = Promise.withResolvers<never>();
		const timer = setTimeout(() => expired.reject(new Error(`Collect worker timed out: ${label}`)), 2500);
		try {
			return await Promise.race([operation, expired.promise]);
		} catch (error) {
			await stop();
			throw new Error(`${String(error)}\n${stderr}`, { cause: error });
		} finally { clearTimeout(timer); }
	}
	return {
		pid: child.pid!, stop,
		ready: () => bounded(ready.promise, "ready"),
		fault: () => bounded(fault.promise, "fault boundary"),
		exit: () => bounded(exit, "exit"),
		async rpc<T>(op: Operation, data?: unknown): Promise<T> {
			if (failure) throw failure;
			const id = ++sequence;
			const request = deferred<unknown>();
			pending.set(id, request);
			child.send({ id, op, data }, error => { if (error) fail(error); });
			return await bounded(request.promise, op) as T;
		},
	};
}

async function until<T>(get: () => Promise<T | undefined>, label: string): Promise<T> {
	const deadline = Date.now() + 2500;
	while (Date.now() < deadline) {
		const value = await get();
		if (value !== undefined) return value;
		await setImmediate();
	}
	throw new Error(`Did not observe ${label}`);
}

for (const point of ["wait-before", "wait-after", "report-after", "consume-after"] satisfies FaultPoint[]) {
	test(`collect resumes its original call after a forced crash at ${point}`, async () => {
		const evidence = process.env.NATIVE_COLLECT_EVIDENCE_DIR;
		if (evidence) mkdirSync(evidence, { recursive: true });
		const directory = mkdtempSync(join(evidence ?? tmpdir(), `native-collect-${point}-`));
		let processHandle = worker(directory);
		const rpc = <T>(op: Operation, data?: unknown) => processHandle.rpc<T>(op, data);
		const snapshot = () => rpc<WorkflowSnapshot>("snapshot");
		let sequence = 0;
		const send = (conversationId: ConversationId, tool: string, args: JsonObject = {}) => rpc<Submitted>("send", { id: `command-${++sequence}`, conversationId, tool, args });
		const invoke = async <T>(conversationId: ConversationId, tool: string, args: JsonObject = {}) => rpc<T>("settle", await send(conversationId, tool, args));
		const managerRequests = () => readFileSync(join(directory, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { manager: boolean }).filter(row => row.manager).length;
		const parked = (callId: string) => until(async () => {
			const waiter = (await snapshot()).calls[callId]!.waiter as Waiter | null;
			if (!waiter) return undefined;
			const task = await rpc<{ id: TaskId; state: { status: string } }>("task", waiter.taskId);
			return task.state.status === "sleeping" ? { waiter, task } : undefined;
		}, "original collect sleeping");
		try {
			const chief = await processHandle.ready();
			const delegation = await send(chief, "chief_delegate", { behaviorId: "sample", dockId: "test-dock", input: "Execute the sample Map", materials: [], managerTaskId: "test-manager" });
			const approval = await until(async () => (await rpc<PendingApproval[]>("approvals"))[0], "delegation approval");
			expect(await rpc<boolean>("approve", approval.id)).toBe(true);
			const launch = await rpc<Dispatch>("settle", delegation);
			const manager = launch.conversationId;
			await rpc("idle", manager);
			const dispatch = await invoke<Dispatch>(manager, "run", { action: "dispatch", nodeId: "worker" });
			await rpc("idle", dispatch.conversationId);
			let waiting: Submitted;
			if (point.startsWith("wait-")) {
				await rpc("arm", point);
				waiting = await send(manager, "collect");
			} else {
				waiting = await send(manager, "collect");
				await parked(launch.callId);
				await rpc("arm", point);
				await send(dispatch.conversationId, "report", { body: "crash-ready-report", can_complete: true });
			}
			const fault = await processHandle.fault();
			expect(fault.point).toBe(point);
			expect(fault.committed).toBe(point !== "wait-before");
			const beforeRequests = managerRequests();
			const originalPid = processHandle.pid;
			const killed = await processHandle.stop();
			expect(killed.code).not.toBe(0);
			expect(() => process.kill(originalPid, 0)).toThrow();
			processHandle = worker(directory);
			expect(await processHandle.ready()).toBe(chief);
			if (point.startsWith("wait-")) {
				const restored = await parked(launch.callId);
				const originalWaiter = fault.operations.find(([, path]) => path[path.length - 1] === "waiter")![2] as Waiter;
				expect(restored.waiter).toEqual(originalWaiter);
				expect(restored.task.id).toBe(restored.waiter.taskId);
				expect(managerRequests()).toBe(beforeRequests);
				await invoke(dispatch.conversationId, "report", { body: "crash-ready-report", can_complete: true });
			}
			const receipt = await rpc<Collection>("settle", waiting);
			expect(receipt.reason).toBe("notification");
			expect(receipt.occupied).toBe(0);
			expect(receipt.reports.map(report => [report.body, report.canComplete])).toEqual([["crash-ready-report", true]]);
			const state = (await snapshot()).calls[launch.callId]!;
			expect(state.conversationId).toBe(manager);
			expect(state.nodes.worker!.attemptId).toBe(dispatch.attemptId);
			expect(state.nodes.worker!.collected).toBe(true);
			expect(state.nodes.worker!.approved).toBeNull();
			expect(state.nodes.worker!.decision).toBe("pending");
			expect(state.checked).toBe(1);
			expect(state.reports).toEqual(receipt.reports);
			if (point === "consume-after") {
				const saved = fault.operations.find(([, path]) => path[0] === "collections")![2] as Omit<Collection, "reports"> & { from: number; through: number };
				const { from, through, ...summary } = saved;
				expect(receipt).toEqual({ ...summary, reports: state.reports.slice(from, through) });
			}
			const empty = await invoke<Collection>(manager, "collect");
			expect(empty.reports).toEqual([]);
			expect(empty.occupied).toBe(0);
			await invoke(manager, "run", { action: "dispatch", nodeId: "next" });
			await invoke(dispatch.conversationId, "report", { body: "later-ready-report", can_complete: true });
			const later = await invoke<Collection>(manager, "collect");
			expect(later.occupied).toBe(1);
			expect(later.reports.map(report => report.body)).toEqual(["later-ready-report"]);
			await rpc("close");
			expect((await processHandle.exit()).code).toBe(0);
			writeFileSync(join(directory, "result.json"), JSON.stringify({ point, killed, originalCollect: waiting, beforeRequests, receipt, state }, null, 2));
		} catch (error) {
			writeFileSync(join(directory, "failure.txt"), String(error));
			throw error;
		} finally {
			await processHandle.stop();
			expect(() => process.kill(processHandle.pid, 0)).toThrow();
			if (!evidence) rmSync(directory, { recursive: true, force: true });
		}
	}, 10000);
}
