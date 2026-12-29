/**
 * pi's session axis: the native start, shutdown, rename and input facts, mapped to one delivery
 * each, plus the disposal registration pi awaits at a session's own exit.
 *
 * Which session a binding serves, when one owner is transferred to another, and what a session's
 * own end closes stay here. The facts and Owner are read from the same session position.
 */
import type {
	SessionEndReason,
	SessionEvent,
	SessionFacts,
	SessionStartReason,
} from "../../../../../framework/interface/session";
import type { OwnerReference } from "../../../../../framework/interface/state";
import { defineAdapterDelivery } from "../../../../../framework/runtime/adapter-authoring";
import type { HarnessPort } from "../../../../../framework/runtime/port";
import { feedbackTransport, markerTransport, noticeTransport } from "./ui";
import type { PiExtensionContext, PiSessionShutdownReason, PiSessionStartReason } from "./types";
import type { PiPortContext } from "../../../port";
import type { PiSessionPosition } from "../session-manager/positions";
import { piStatePayloadsOf } from "../session-manager/state";

const START_REASON: Record<PiSessionStartReason, SessionStartReason> = {
	startup: "initial", reload: "initial", new: "new", resume: "resume", fork: "fork",
};
const END_REASON: Record<PiSessionShutdownReason, SessionEndReason> = {
	quit: "disposed", reload: "disposed", new: "transferred", resume: "transferred", fork: "transferred",
};

/** Operations paired with the native session transitions, before their semantic delivery. */
export interface PiSessionLifecycle {
	starting(sessionId: string): void;
	ending(sessionId: string): void;
}

/** The native session axis; callers pair its transitions with any cross-source operations. */
export function observePiSession(context: PiPortContext, lifecycle: PiSessionLifecycle): NonNullable<HarnessPort["onSession"]> {
	return (handler, observeReady) => {
		const deliver = (
			event: SessionEvent,
			owner: OwnerReference,
			ctx: PiExtensionContext,
			session: SessionFacts,
			processStart?: boolean,
		): void => {
			if (event.kind !== "session_ready") context.catalogued(ctx);
			const feedback = feedbackTransport(ctx);
			handler(defineAdapterDelivery("session", {
				inputScope: ctx.sessionManager,
				...(event.kind === "session_start" ? {
					isCurrentInputSession: () => ctx.sessionManager.getSessionId() === session.sessionId,
					async prepareSkill(draft) {
						const { pi } = context;
						if (!pi.sendUserMessage) return "unavailable" as const;
						return () => {
							if (ctx.sessionManager.getSessionId() !== session.sessionId) return false;
							pi.sendUserMessage!(draft, { expandPromptTemplates: true, deliverAs: "followUp" });
							return true;
						};
					},
					submitText(text, mode) {
						if (ctx.sessionManager.getSessionId() !== session.sessionId) return "session-changed";
						if (!context.pi.sendUserMessage) return "unavailable";
						// Pi uses deliverAs only if streaming, even if a run starts during preflight.
						context.pi.sendUserMessage(text, { expandPromptTemplates: false, deliverAs: mode });
						return "submitted";
					},
				} : {}),
				event, session, owner,
				...(processStart === undefined ? {} : { processStart }),
				statePayloads: event.kind === "session_ready" ? [] : piStatePayloadsOf(ctx, context.stateEntryType),
				persist: context.statePersistence.persist,
				hasUI: ctx.hasUI,
				feedback,
				notices: noticeTransport(ctx),
				markers: markerTransport(ctx),
			}));
		};
		context.keepSubscription(context.pi.on("session_start", (event, ctx) => {
			const reason = START_REASON[event.reason];
			const start = (position: PiSessionPosition): void => {
				const owner = context.resolvedOwner(position.owner, ctx);
				const session = context.sessionFactsAt(position, ctx, reason);
				if (position.kind === "main" || context.state.currentSession === undefined) {
					context.state.currentSession = { id: session.sessionId, manager: ctx.sessionManager };
				}
				const deliverStart = (): void => {
					deliver({ kind: "session_start", reason }, owner, ctx, session, event.reason === "startup");
					// Interactive Pi installs the normal editor submit handler before this lifecycle hook.
					if (observeReady && ctx.hasUI && ctx.mode === "tui") {
						deliver({ kind: "session_ready" }, owner, ctx, context.sessionFactsAt(position, ctx));
					}
				};
				if (owner.kind !== "owner") {
					const ended = context.state.activeOwner;
					if (position.kind === "main" && ended !== undefined && ended.session.sessionId !== session.sessionId) {
						context.state.activeOwner = undefined;
						context.state.servingSessionId = undefined;
						lifecycle.ending(ended.session.sessionId);
						deliver({ kind: "session_end", reason: "transferred" }, { kind: "owner", key: ended.key }, ctx, ended.session);
					}
					lifecycle.starting(session.sessionId);
					deliverStart();
					return;
				}
				if (owner.key === context.state.activeOwner?.key) return;

				const ended = context.state.activeOwner;
				lifecycle.starting(session.sessionId);
				context.state.servingSessionId = session.sessionId;
				context.state.activeOwner = { key: owner.key, session };
				if (ended !== undefined) {
					lifecycle.ending(ended.session.sessionId);
					deliver({ kind: "session_end", reason: "transferred" }, { kind: "owner", key: ended.key }, ctx, ended.session);
				}
				deliverStart();
			};
			const position = context.startPosition(ctx, reason);
			return position instanceof Promise ? position.then(start) : start(position);
		}));
		context.keepSubscription(context.pi.on("session_shutdown", async (event, ctx) => {
			const session = context.sessionFactsOf(ctx);
			// The session's own end, recorded before anything else reads this delivery: it is what
			// the round axis's late re-checks answer from once pi has spent the context, and it is
			// a fact about this session rather than about the owner this binding serves.
			context.endedSessions.add(session.sessionId);
			// Pair the session's own end before close-out and before the owner's end delivery.
			lifecycle.ending(session.sessionId);
			// A session really going away, reported where the host waits for it: pi awaits this
			// handler, so what the framework's close-out owes — the round this session left behind,
			// and the settlement of everything that edge reaches — is done before pi lets the
			// session go and long before its process leaves. It is reported *before* the session
			// axis's own end below, which is what stops this binding from delivering at all: a round
			// edge reported after that end would never reach a subscriber.
			//
			// A session the host left for another one is no such fact — the reason states which of
			// the two this delivery is — and it closes nothing.
			const ended = context.state.activeOwner;
			if (END_REASON[event.reason] === "disposed" && context.state.reportDisposal !== undefined) {
				const feedback = feedbackTransport(ctx);
				await context.state.reportDisposal(defineAdapterDelivery("disposal", {
					session,
					owner: context.resolveOwner(context.catalogued(ctx)),
					hasUI: ctx.hasUI,
					feedback,
				}));
			}
			if (context.state.currentSession?.id === session.sessionId) context.state.currentSession = undefined;
			// Only the owner session this binding serves ends here, by its own identity: a sub
			// session this process ran is not the owner the extension serves, and its end is not
			// the owner's end.
			if (ended === undefined || ended.session.sessionId !== session.sessionId) return;
			context.state.activeOwner = undefined;
			context.state.servingSessionId = undefined;
			deliver({ kind: "session_end", reason: END_REASON[event.reason] }, { kind: "owner", key: ended.key }, ctx, session);
		}));
		// pi's own name-change fact: the session's current facts as they now stand, delivered
		// where the rename happened rather than at the renamed session's next boundary.
		context.keepSubscription(context.pi.on("session_info_changed", (_event, ctx) => {
			deliver({ kind: "session_facts" }, context.resolveOwner(context.catalogued(ctx)), ctx, context.sessionFactsOf(ctx));
		}));
	};
}

/** The input axis of one binding's port: the submissions pi itself attributed to the user. */
export function onPiUserInput(context: PiPortContext): NonNullable<HarnessPort["onUserInput"]> {
	return (handler, admission) => {
		context.keepSubscription(context.pi.on("input", (event, ctx) => {
			if (event.source === "extension" && !admission) return;
			const feedback = feedbackTransport(ctx);
			const delivery = defineAdapterDelivery("input", {
				event: { kind: "user_input" },
				owner: context.resolveOwner(context.catalogued(ctx)),
				session: context.sessionFactsOf(ctx),
				hasUI: ctx.hasUI,
				feedback,
			});
			const result = handler(delivery, event.source !== "extension");
			return result instanceof Promise ? result.then(value => value === "reject" ? { action: "handled" } as const : undefined)
				: result === "reject" ? { action: "handled" } : undefined;
		}));
	};
}

/** The disposal axis of one binding's port: pi waits for this handler at a session's own exit. */
export function onPiDisposal(context: PiPortContext): NonNullable<HarnessPort["onDisposal"]> {
	return handler => {
		context.state.reportDisposal = handler;
	};
}
