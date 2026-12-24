import { describe, expect, test, vi } from "bun:test";
import { registerPiTool } from "../../adapters/pi/native/core/extensions/tools";
import type { PiExtensionApi, PiExtensionContext } from "../../adapters/pi/native/core/extensions/types";
import { registerOmpTool } from "../../adapters/omp/native/extensibility/extensions/tools";
import type { OmpExtensionApi, OmpSessionContext } from "../../adapters/omp/native/extensibility/extensions/types";
import type { ToolExecutionDelivery } from "../../framework/interface/tool";

const request = { title: "Submit report?", message: "Task: child-17\nComplete report:\nFirst line\nLast line" };
type NativeConfirm = NonNullable<PiExtensionContext["ui"]["confirm"]>;

// The seam is the host-registered tool: only the external host/UI is controlled.
for (const host of ["pi", "omp"] as const) {
	describe(`${host} registered tool user confirmation`, () => {
		function registered(confirm?: NativeConfirm, hasUI = true, lifetimeSignal?: AbortSignal, notifyOnWait = false) {
			const emissions: { channel: string; data: unknown }[] = [];
			const events = { on: () => () => {}, emit: (channel: string, data: unknown) => { emissions.push({ channel, data }); } };
			let invoke!: (signal?: AbortSignal) => Promise<unknown>;
			const ctx = {
				sessionManager: { getSessionId: () => "confirm-session" }, hasUI,
				ui: { notify() {}, setWidget() {}, ...(confirm === undefined ? {} : { confirm }) },
			} as unknown as PiExtensionContext & OmpSessionContext;
			let approval: boolean | undefined;
			const tool = {
				name: "confirmation_probe", label: "Confirm", description: "Confirm native user approval",
				parameters: { type: "object" as const, properties: {} },
				async execute(_params: unknown, delivery: ToolExecutionDelivery) {
					approval = await delivery.confirm?.({ ...request, notifyOnWait, ...(lifetimeSignal === undefined ? {} : { signal: lifetimeSignal }) });
					return { content: [{ type: "text" as const, text: String(approval) }] };
				},
			};
			if (host === "pi") {
				const api: PiExtensionApi = {
					events, on() { return () => {}; }, registerCommand() {}, appendEntry() {},
					registerTool(native) { invoke = signal => native.execute("confirm-call", {}, signal, undefined, ctx); },
				};
				registerPiTool(api)(tool);
			} else {
				const api: OmpExtensionApi = {
					events, on() {}, registerCommand() {}, appendEntry() {}, setLabel() {},
					registerTool(native) { invoke = signal => native.execute("confirm-call", {}, signal, undefined, ctx); },
				};
				registerOmpTool(api)(tool);
			}
			return { invoke, emissions, approval: () => approval };
		}

		for (const ending of ["yes", "no", "cancel", "session-end", "error"] as const) {
			test(`untimed wait keeps attention until ${ending} and ignores late answers`, async () => {
				const answer = Promise.withResolvers<boolean>();
				const lifetime = new AbortController();
				const controller = new AbortController();
				let dialog: Parameters<NativeConfirm> | undefined;
				const probe = registered((...args) => { dialog = args; return answer.promise; }, true, lifetime.signal, true);
				vi.useFakeTimers();
				try {
					const pending = probe.invoke(controller.signal);
					vi.advanceTimersByTime(10 * 60_000);
					await Promise.resolve();
					expect(dialog).toEqual([request.title, request.message, { signal: expect.any(AbortSignal) }]);
					expect(dialog?.[2]?.signal?.aborted).toBe(false);
					expect(probe.approval()).toBeUndefined();
					expect(probe.emissions).toEqual([{ channel: "herdr:blocked", data: { active: true, label: request.title } }]);
					if (ending === "cancel") controller.abort();
					else if (ending === "session-end") lifetime.abort();
					else if (ending === "error") answer.reject(new Error("closed UI"));
					else answer.resolve(ending === "yes");
					await pending;
					if (ending === "cancel" || ending === "session-end") expect(dialog?.[2]?.signal?.aborted).toBe(true);
					expect(controller.signal.aborted).toBe(ending === "cancel");
					answer.resolve(true);
					await Promise.resolve();
					expect(probe.approval()).toBe(ending === "yes");
					expect(probe.emissions).toEqual([
						{ channel: "herdr:blocked", data: { active: true, label: request.title } },
						{ channel: "herdr:blocked", data: { active: false, label: request.title } },
					]);
				} finally { vi.useRealTimers(); controller.abort(); answer.resolve(false); }
			});
		}

		test("ordinary confirmations and absent UI do not publish waiting attention", async () => {
			for (const [hasUI, notify] of [[true, false], [false, true]] as const) {
				const probe = registered(async () => true, hasUI, undefined, notify);
				await probe.invoke();
				expect(probe.emissions).toEqual([]);
				expect(probe.approval()).toBe(hasUI);
			}
		});

		test("no UI, unavailable confirmation, dismissal, throws, rejection and nonboolean answers fail closed", async () => {
			let openedWithoutUI = false;
			for (const probe of [
				registered(async () => { openedWithoutUI = true; return true; }, false),
				registered(), registered(async () => false),
				registered(() => { throw new Error("UI failed"); }),
				registered(async () => { throw new Error("UI rejected"); }),
				registered(async () => "yes" as unknown as boolean),
			]) {
				await probe.invoke();
				expect(probe.approval()).toBe(false);
			}
			expect(openedWithoutUI).toBe(false);
		});

		test("cancellation during native startup cannot leave attention active or accept Yes", async () => {
			const controller = new AbortController();
			const probe = registered(async () => { controller.abort(); return true; }, true, undefined, true);
			await probe.invoke(controller.signal);
			expect(probe.approval()).toBe(false);
			expect(probe.emissions).toEqual([]);
		});

		test("an already cancelled call does not open a dialog", async () => {
			let opened = false;
			const probe = registered(async () => { opened = true; return true; });
			const controller = new AbortController();
			controller.abort();
			await probe.invoke(controller.signal);
			expect(opened).toBe(false);
			expect(probe.approval()).toBe(false);
		});
	});
}
