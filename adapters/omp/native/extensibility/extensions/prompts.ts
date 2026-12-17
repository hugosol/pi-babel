/**
 * OMP run initiation: the native `before_agent_start` hook, mapped to the framework's prompt
 * contribution delivery.
 *
 * The framework fixes a contribution's visibility, position and attribution; this adapter only
 * writes them into the native payload the loader commits. A handler waiting for a one-time
 * initialization returns a promise, and the harness awaits this hook before issuing the model
 * request, so the promise is handed back rather than settled here.
 */
import type { OwnerReference } from "../../../../../framework/interface/state";
import { defineAdapterDelivery } from "../../../../../framework/runtime/adapter-authoring";
import type { HarnessPort, MarkerTransport, RunPreparation } from "../../../../../framework/runtime/port";
import { contributionIdentitiesOf } from "../../session/session-manager";
import type { OmpExtensionApi, OmpRunInitiationResult, OmpSessionContext } from "./types";

/** The per-delivery references one run initiation resolves before the handler runs. */
export interface RunInitiationContext {
	/** Records the delivery's context and hands it back. */
	readonly record: (ctx: OmpSessionContext) => OmpSessionContext;
	readonly owner: (ctx: OmpSessionContext) => OwnerReference;
	readonly markers: (ctx: OmpSessionContext) => MarkerTransport;
	readonly reportDiagnostic: (message: string) => void;
}

/** Subscribes the native run-initiation hook once for this binding. */
export function observeRunInitiation(
	pi: OmpExtensionApi,
	handler: Parameters<HarnessPort["onRunInitiation"]>[0],
	context: RunInitiationContext,
): void {
	const fail = (error: unknown): never => {
		context.reportDiagnostic(`pi-pidgin: before_agent_start handler failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
		throw error;
	};
	pi.on("before_agent_start", (event, ctx) => {
		try {
			const recorded = context.record(ctx);
			const contribution = handler(defineAdapterDelivery("run", {
				owner: context.owner(recorded),
				input: event?.reason === "revive" ? undefined : event?.prompt,
				contributionIdentities: contributionIdentitiesOf(ctx),
				markers: context.markers(ctx),
			}));
			const commit = (planned: RunPreparation | undefined): OmpRunInitiationResult | undefined => {
				if (planned === undefined) return undefined;
				const { contribution, systemContext } = planned;
				return {
					...(contribution === undefined ? {} : { message: {
						customType: contribution.identity, content: contribution.content,
						display: contribution.display, attribution: contribution.attribution,
					} }),
					...(systemContext === undefined || event?.systemPrompt === undefined ? {} : {
						systemPrompt: [...event.systemPrompt, systemContext],
					}),
				};
			};
			return contribution instanceof Promise ? contribution.then(commit).catch(fail) : commit(contribution);
		} catch (error) {
			return fail(error);
		}
	});
}
