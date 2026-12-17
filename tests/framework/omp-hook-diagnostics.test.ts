import { afterEach, describe, expect, test, spyOn } from "bun:test";
import { createOmpPort } from "../../adapters/omp/port";
import { createProviderFacts } from "../../adapters/omp/native/config/model-registry";
import { defineExtension } from "../../framework/interface";
import type { OmpExtensionApi, OmpSessionContext } from "../../adapters/omp";

type Hook = (event: never, context: OmpSessionContext) => unknown;
const definition = defineExtension({ id: "diagnostic-probe", displayName: "Diagnostic probe" });
const restorers: (() => void)[] = [];
afterEach(() => { for (const restore of restorers.splice(0)) restore(); });

for (const kind of ["input", "before_agent_start", "command", "tool"] as const) {
	describe(`${kind} exception diagnostics`, () => {
		for (const hasUI of [true, false]) {
			for (const asynchronous of [false, true]) {
				test(`retains the stack and original exception (${hasUI ? "UI" : "headless"}, ${asynchronous ? "async" : "sync"})`, async () => {
					let hook: Hook | undefined;
					const diagnostic: string[] = [];
					const notifications: { message: string; level: string | undefined }[] = [];
					const write = spyOn(process.stderr, "write").mockImplementation(chunk => {
						diagnostic.push(String(chunk));
						return true;
					});
					restorers.push(() => write.mockRestore());
					const api = {
						on: (event: string, handler: Hook) => { if (event === kind) hook = handler; },
						appendEntry() {}, setLabel() {},
						registerCommand(_name: string, command: { handler: (args: string, ctx: OmpSessionContext) => unknown }) {
							if (kind === "command") hook = (_event, ctx) => command.handler("", ctx);
						},
						registerTool(tool: { execute: (id: string, args: object, signal: undefined, update: undefined, ctx: OmpSessionContext) => unknown }) {
							if (kind === "tool") hook = (_event, ctx) => tool.execute("probe", {}, undefined, undefined, ctx);
						},
					} as unknown as OmpExtensionApi;
					const context: OmpSessionContext = {
						agent: { kind: "main", id: "Main" },
						sessionManager: { getSessionId: () => "diagnostic-probe", getBranch: () => [] },
						hasUI,
						ui: { notify: (message, level) => { notifications.push({ message, level }); }, setWidget() {} },
					};
					const port = createOmpPort(api, definition, { providerFacts: createProviderFacts() });
					const error = new TypeError("Invalid URL");
					error.stack = "TypeError: Invalid URL\n    at extensionInput (extension-probe.ts:12:3)";
					const handler = (): never | Promise<never> => {
						if (asynchronous) return Promise.reject(error);
						throw error;
					};
					if (kind === "input") port.onUserInput(handler);
					else if (kind === "before_agent_start") port.onRunInitiation(handler);
					else if (kind === "command") port.registerCommand({ type: "actions", name: "stack-probe", run: handler });
					else port.registerTool!({ name: "stack-probe", label: "Stack probe", description: "Stack probe", parameters: { type: "object", properties: {} }, execute: handler });
					const invoke = () => hook!({ source: "interactive", text: "probe", systemPrompt: [] } as never, context);
					if (asynchronous || kind === "tool") {
						await expect(invoke()).rejects.toBe(error);
					} else {
						let caught: unknown;
						try { invoke(); } catch (failure) { caught = failure; }
						expect(caught).toBe(error);
					}
					const diagnosticCount = hasUI && (kind === "command" || kind === "tool") ? 0 : 1;
					expect(diagnostic).toHaveLength(diagnosticCount);
					if (diagnosticCount) expect(diagnostic[0]).toContain("at extensionInput (extension-probe.ts:12:3)");
					if (hasUI) {
						expect(notifications).toEqual([{ message: expect.stringContaining(error.stack), level: "error" }]);
					} else {
						expect(notifications).toEqual([]);
					}
				});
			}
		}
	});
}
