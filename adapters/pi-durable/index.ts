import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type * as PiDurable from "@earendil-works/pi-durable";
import type { AgentChange, AnyTask, ConversationId, Cursor, Extension, Harness, HarnessOptions, HookApi, Storage, ToolExecutionApi, ToolRegistration, Tx } from "@earendil-works/pi-durable";
import { createContributionBinding } from "../../framework/behaviors/contributions";
import { cleanupImplementation } from "../../framework/behaviors/lifecycle";
import { findConfigFailure, getConfig } from "../../framework/core/config";
import { findConfigurationViolations } from "../../framework/core/violations";
import type { ExtensionAssembly, ExtensionDefinition } from "../../framework/interface";
import type { ExtensionImplementation } from "../../framework/interface/details/implementation";
import type { SessionCapability } from "../../framework/interface/session";
import type { ToolExecutionDelivery, ToolExecutionResult } from "../../framework/interface/tool";
import type { BoundTool } from "../../framework/runtime/port";
import { createSerialControls } from "./native/serial";

export type DurableSDK = typeof PiDurable;
export type DurableOpenOptions = Omit<HarnessOptions, "registry" | "conversationCreated">;
type DurableToolResult = (ToolExecutionResult & { readonly kind?: never }) | (PiDurable.ToolPark & { readonly content?: never });

export type DurableToolBridge = (
	execute: (params: unknown, delivery: ToolExecutionDelivery) => ToolExecutionResult | Promise<ToolExecutionResult>,
	params: unknown,
	delivery: ToolExecutionDelivery,
	api: ToolExecutionApi,
	context: Context,
) => DurableToolResult | Promise<DurableToolResult>;

export interface DurableExtensionBinder {
	bind(definition: ExtensionDefinition, options: { startupPolicy: string }): Extension;
}

type BindingOptions = {
	startupPolicy?: string;
	implementation?: ExtensionAssembly["implementation"];
	tasks?: readonly AnyTask[];
	executeTool?: DurableToolBridge;
	hooks?: Extension["hooks"];
	replay?: ToolRegistration["replay"];
	prepareTool?: (name: string, params: unknown) => void;
	cancelTool?: (name: string, params: unknown, api: ToolExecutionApi, context: Context) => Promise<void>;
};

function nativeTool(sdk: DurableSDK, tool: BoundTool, { executeTool, replay, prepareTool, cancelTool }: BindingOptions): ToolRegistration {
	return sdk.defineTool({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		executionMode: "sequential",
		callers: ["model"],
		...(replay === undefined ? {} : { replay }),
		...(prepareTool === undefined ? {} : {
			prepareArguments(args: unknown) {
				prepareTool(tool.name, args);
				return args;
			},
		}),
		...(cancelTool === undefined ? {} : {
			cancel(params: unknown, api: ToolExecutionApi, context: Context) {
				return cancelTool(tool.name, params, api, context);
			},
		}),
		async execute(params, api, context) {
			const delivery: ToolExecutionDelivery = {
				sessionId: String(api.conversationId), callId: api.callId, signal: context.abortSignal,
			};
			const result: DurableToolResult = await (executeTool === undefined ? tool.execute(params, delivery) : executeTool(tool.execute, params, delivery, api, context));
			if (result.kind !== undefined) return result;
			return {
				output: [...result.content],
				...(result.isError === undefined ? {} : { isError: result.isError }),
				...(result.details === undefined ? {} : { details: copyJson(result.details) }),
			};
		},
	});
}

export function createPiDurableDeployment(sdk: DurableSDK, context: Context, {
	baseExtensions = [], promptEntryKind = "framework.prompt", configBaseDir,
}: { baseExtensions?: readonly Extension[]; promptEntryKind?: string; configBaseDir?: string } = {}) {
	const extensions = new Map<string, Extension>();
	const implementations = new Map<string, ExtensionImplementation>();
	let harness: Harness;
	let opening = false;
	let delivering = false;
	const serial = createSerialControls(sdk, context, () => {
		if (!delivering) throw new Error("Durable Harness is not open");
		return harness;
	});

	function bind(definition: ExtensionDefinition, options: BindingOptions = {}): Extension {
		const { implementation, tasks, hooks = [] } = options;
		if (opening) throw new Error("Install extensions before opening the Durable Harness");
		if (findConfigurationViolations(definition).length > 0) throw new Error("Invalid durable extension definition");
		const serialInput = options.startupPolicy !== undefined;
		if (!serialInput && (definition.commands?.length || definition.marker || (definition.state !== undefined &&
			(Object.keys(definition.state).some(key => key !== "inheritance") || definition.state.inheritance !== "none")))) {
			throw new Error("Durable controls require a manual input assembly with a startup policy");
		}
		for (const field of ["commands", "subscriptions", "catalog", "initialize", "inputReadiness", "startup"]) {
			if (implementation !== undefined && field in implementation.declaration) {
				throw new Error(`The durable contribution adapter does not support ${field}`);
			}
		}
		const configFailure = findConfigFailure(definition, { baseDir: configBaseDir });
		if (configFailure !== undefined) throw new Error(configFailure);
		const resolved = implementation?.({
			config: definition.config === undefined ? {} : getConfig(definition),
			get session(): SessionCapability {
				throw new Error("The durable contribution adapter does not provide Session capability");
			},
		});
		if (resolved !== undefined) implementations.set(definition.id, resolved);
		const contributions = createContributionBinding(definition, resolved?.tools ?? [], () => delivering);
		if (options.startupPolicy !== undefined) serial.register(definition, options.startupPolicy, contributions.planPrompt);
		const tools: ToolRegistration[] = [];
		contributions.registerTools({ registerTool: tool => { tools.push(nativeTool(sdk, tool, options)); } });

		function preparePrompt(api: HookApi, callContext: Context) {
			return harness.commit(async tx => {
				// A request belongs to an actual run, not to a Generation task lifetime. The first
				// placed submission survives generation handovers, steering, and provider retries.
				const { run } = await tx.doc(sdk.LiveDoc, api.conversationId);
				if (run?.taskId !== api.taskId || run.inputs.length === 0) return undefined;
				const runId = run.inputs[0];
				const checkpoint = (await tx.task(api.taskId))?.state.checkpoint;
				if (checkpoint === null || typeof checkpoint !== "object" || Array.isArray(checkpoint)
					|| checkpoint.phase !== "request" || typeof checkpoint.cutoff !== "number") {
					throw new Error("Durable generation cannot supply its request cutoff");
				}
				const contributed = new Set<string>();
				let cursor: Cursor | undefined;
				do {
					const page = await tx.scanEntries({ conversationId: api.conversationId }, 100, cursor);
					for (const entry of page.items) {
						const data = entry.data;
						if (entry.kind !== promptEntryKind || data === null || typeof data !== "object"
							|| Array.isArray(data) || typeof data.identity !== "string") continue;
						if (data.runId === runId && data.extensionId === definition.id) {
							return entry.id > checkpoint.cutoff ? entry.model?.[0] : undefined;
						}
						contributed.add(data.identity);
					}
					cursor = page.next;
				} while (cursor !== undefined);
				// The native hook runs only for this request's selected extensions.
				const contribution = contributions.planPrompt(contributed);
				if (contribution === undefined) return undefined;
				const message = { role: "user" as const, content: contribution.content, timestamp: api.now() };
				await tx.appendEntry(api.conversationId, { kind: promptEntryKind,
					data: { identity: contribution.identity, extensionId: definition.id, runId }, model: [message] });
				return message;
			}, callContext);
		}

		const extension = sdk.defineExtension({
			name: definition.id,
			tools,
			tasks,
			hooks: !serialInput && definition.prompts?.length ? [sdk.hook(sdk.GenerationTask, {
				async beforeRequest(request, api, callContext) {
					const message = await preparePrompt(api, callContext);
					// This request was read at its cutoff. Add only our contribution; a fresh
					// transcript read could pull queued work or another writer's entries forward.
					return message === undefined ? undefined : { messages: [...request.messages, message] };
				},
			}), ...hooks] : hooks,
		});
		extensions.set(extension.name, extension);
		return extension;
	}

	return {
		bind,
		...serial.host,
		select(tx: Tx, conversationId: ConversationId, selected: readonly Extension[], change: Omit<AgentChange, "extensions"> = {}) {
			return sdk.configure(tx, conversationId, { ...change, extensions: [...baseExtensions, ...selected] });
		},
		async open(storage: Storage, options: DurableOpenOptions): Promise<Harness> {
			if (opening) throw new Error("This Durable deployment already owns a Harness");
			opening = true;
			try {
				const registry = sdk.createRegistry();
				for (const extension of baseExtensions) registry.install(extension);
				for (const extension of extensions.values()) registry.install(extension);
				const { settings } = options;
				harness = await sdk.Harness.open(storage, {
					...options,
					registry,
					settings: typeof settings === "function" ? () => ({ ...settings(), extensions: [] }) : { ...settings, extensions: [] },
					async conversationCreated(tx, record) {
						if (record.parent === undefined && record.owner === undefined) return;
						// AgentDoc has already copied the parent's selection. Preserve unrelated
						// extensions but never inherit a selection owned by this deployment.
						const agent = await tx.doc(sdk.AgentDoc, record.id);
						const selection = agent.extensions;
						if (Array.isArray(selection)) agent.extensions = selection.filter(name => !extensions.has(name));
						else if (selection?.add !== undefined) selection.add = selection.add.filter(name => !extensions.has(name));
					},
				}, context);
			} catch (error) {
				opening = false;
				throw error;
			}
			delivering = true;
			harness.subscribeClose(() => {
				delivering = false;
				serial.close();
				for (const [id, implementation] of implementations) cleanupImplementation(id, implementation, message => console.error(message));
			});
			return harness;
		},
	};
}
