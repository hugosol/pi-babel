import { AsyncLocalStorage } from "node:async_hooks";
import { setInterval, clearInterval } from "node:timers";
import { piAdapter, type PiExtensionApi, type PiExtensionContext } from "../../../adapters/pi";
import { readSessionName } from "../../../framework/interface/general/session-name";
import { defineImplementation } from "../../../framework/interface";
import type { DirectedCommandImplementation } from "../../../framework/interface/command";
import { CONNECT_ARGO } from "../definition";
import type { InputBinding } from "../shared-logic/panel/input";
import { createConnectArgoCommand, type ConnectArgoActivation } from "../shared-logic/command/command";
import type { ManagedTimers } from "../shared-logic/managed-timer";
import type { InputReadinessHandle } from "../../../framework/interface";
import { PanelRegistrations, type RegistrationTransfer, type ReleaseResult } from "../shared-logic/panel/registration";
import { LaunchReports } from "../shared-logic/panel/launch-reports";
import type { SessionFacts } from "../shared-logic/session/session";
import { contextReader, observeContextUsage } from "./context-usage";
import { compactBinding, observeCompaction, type NativeCompactContext } from "./compaction";
import { EXTENSION_REPOSITORY_ROOT, connectArgoStartupMode } from "./startup-modes";

/** Pi's native context also publishes the working directory and model display name. */
type ConnectArgoPiContext = PiExtensionContext & NativeCompactContext & {
	readonly cwd: string;
	readonly sessionManager: { getSessionFile?(): string | undefined };
	readonly model?: { readonly name?: string };
};

function sessionFactsOf(ctx: ConnectArgoPiContext, managed = false): SessionFacts {
	const sessionId = ctx.sessionManager.getSessionId();
	return {
		harness: "pi",
		sessionId,
		readSessionName: () => readSessionName(ctx.sessionManager, sessionId),
		readContextUsage: contextReader(ctx, sessionId),
		compact: compactBinding(ctx, sessionId),
		sessionFile: ctx.sessionManager.getSessionFile?.(),
		// Pi may keep the saved session header's cwd in ctx after Resume.
		// Managed proof must describe the process that the launcher owns.
		cwd: managed ? process.cwd() : ctx.cwd,
		model: ctx.model?.name,
	};
}

/** Attribute native facts to their delivery, including an asynchronous source lookup on Resume. */
function observeSessionContext(pi: PiExtensionApi) {
	const delivery = new AsyncLocalStorage<ConnectArgoPiContext>();
	const api = Object.create(pi) as PiExtensionApi;
	api.registerCommand = (name, options) => pi.registerCommand(name, {
		...options,
		handler: (args, ctx) => delivery.run(ctx as ConnectArgoPiContext, () => options.handler(args, ctx)),
	});
	type Subscribe = (event: string, handler: (event: unknown, ctx: PiExtensionContext) => unknown) => () => void;
	const subscribe = pi.on.bind(pi) as Subscribe;
	api.on = ((event: string, handler: (event: unknown, ctx: PiExtensionContext) => unknown) =>
		subscribe(event, (nativeEvent, ctx) => delivery.run(ctx as ConnectArgoPiContext, () => handler(nativeEvent, ctx)))) as PiExtensionApi["on"];
	return {
		api,
		current: () => {
			const current = delivery.getStore();
			if (current === undefined) throw new Error("connect-argo: the session context is read outside a delivery");
			return current;
		},
	};
}

// A replacement Pi binding inherits activation intent and the previous release barrier,
// never authority for the new native session.
const TRANSFER: unique symbol = Symbol.for("pi-babel.connect-argo.pi-transfer");
type Transfers = Map<string | undefined, RegistrationTransfer>;
const processScope = globalThis as typeof globalThis & { [TRANSFER]?: Transfers };
const transfers = processScope[TRANSFER] ??= new Map();

/** Both discovery modes share this assembly; only their startup policy differs. */
export function connectArgoPi(startupPolicy: string, entrypoint?: string): (pi: PiExtensionApi) => void {
	return pi => {
		const launch = new LaunchReports();
		const mode = connectArgoStartupMode(entrypoint, launch.launchId);
		if (mode === "skip") return;
		const observed = observeSessionContext(pi);
		const registrations = new PanelRegistrations();
		let readiness: InputReadinessHandle | undefined;
		let input: InputBinding;
		const managedTimers: ManagedTimers = {
			every: (intervalMs, callback) => {
				const timer = setInterval(callback, intervalMs).unref();
				return () => clearInterval(timer);
			},
		};
		const implementation = defineImplementation<{
			readonly registrations: PanelRegistrations;
			readonly launch: LaunchReports;
			readonly command: DirectedCommandImplementation;
			readonly enable: (delivery: ConnectArgoActivation, admission?: LaunchReports, priorRelease?: Promise<ReleaseResult>) => void;
		}>({
			create: context => {
				const command = createConnectArgoCommand({
					sessionFacts: () => sessionFactsOf(observed.current()),
					readSource: context.session.forkSource,
					input: () => input,
					roleTools: sessionId => readiness?.roleTools(sessionId),
					managedTimers: () => managedTimers,
				}, registrations);
				return {
					registrations,
					launch,
					command: command.command,
					enable: (delivery, admission, priorRelease) => {
						const ctx = observed.current();
						command.enable(delivery, {
							sessionFacts: sessionFactsOf(ctx, admission !== undefined),
							managedTimers,
							canAcceptInput: () => ctx.isIdle() && !ctx.hasPendingMessages(),
							launch: admission,
							...(priorRelease ? { priorRelease } : {}),
						});
					},
				};
			},
			subscriptions: [{
				scope: "owner",
				events: {
					session_start: (state, delivery) => {
						const ctx = observed.current();
						const facts = sessionFactsOf(ctx, mode === "managed");
						const transfer = transfers.get(launch.launchId);
						transfers.delete(launch.launchId);
						const priorRelease = state.registrations.ownerEntered(delivery, transfer);
						if (priorRelease) state.enable(delivery, undefined, priorRelease);
						state.launch.started(delivery, () => ctx.mode === "tui" ? facts : undefined);
						if (mode === "managed") {
							const admission = state.launch.admission;
							if (admission) state.enable(delivery, admission);
						}
					},
					session_ready: (state, delivery) => state.registrations.ready(delivery),
					session_end: (state, delivery) => {
						state.launch.ended(delivery);
						state.registrations.ownerEnded(delivery);
						const transfer = state.registrations.takeTransfer();
						if (transfer) transfers.set(launch.launchId, transfer);
					},
					round_start: (state, delivery) => state.registrations.roundEdge(delivery.owner, "round_start"),
					round_end: (state, delivery) => state.registrations.roundEdge(delivery.owner, "round_end"),
				},
			}],
			inputReadiness: { stage: "admission", wait: (state, delivery) => state.registrations.waitForInput(delivery.session.sessionId, delivery.signal, readiness?.roleTools(delivery.session.sessionId)) },
			commands: {
				"connect-argo": {
					run: (state, directive, delivery) => {
						state.command.run(directive, delivery);
						if (delivery.owner.kind !== "owner" || !delivery.hasUI) return;
						if (directive.kind === "deactivate") readiness?.close();
						else readiness?.retry();
					},
					unrecognized: (state, argument, delivery) => state.command.unrecognized?.(argument, delivery),
				},
			},
			startup: (state, delivery) => {
				if (mode === "normal") state.enable(delivery, state.launch.admission);
			},

		});
		// connect-argo observes and controls only its owner; it declares no child integration.
		const binding = piAdapter(CONNECT_ARGO, {
			configBaseDir: EXTENSION_REPOSITORY_ROOT,
			...(mode === "normal" ? { startupPolicy } : {}),
			implementation,
		})(observed.api);
		if (binding.bound) {
			readiness = binding.inputReadiness;
			input = binding;
			observeCompaction(pi.on.bind(pi) as Parameters<typeof observeCompaction>[0], registrations, "pi");
			observeContextUsage(pi.on.bind(pi) as Parameters<typeof observeContextUsage>[0], registrations, ["model_select", "agent_settled"]);
		}
	};
}
