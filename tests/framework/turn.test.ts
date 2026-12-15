/**
 * The Turn axis's native mapping at the public adapter seam (S1; contract P57; ticket 05).
 *
 * What the framework owes here is the *mapping*, not the Turn rules (those are the port double's
 * suite): an assistant message starts a Turn with its own model and session; auxiliary provider
 * requests contribute no Turn or HTTP facts; the finalized assistant message becomes the settle with
 * its outcome and its reported usage. Above all, the harness's own turn boundary — which fires only
 * after the requested tools ran and carries their results — is not this axis's end. That is shown
 * by driving it: a tool-requesting response settles its Turn before the tools run, delivering that
 * native boundary changes nothing, and the follow-up request is a Turn with an identity of its own.
 * An adapter that copied the native boundary would make tool execution part of a Turn the contract
 * keeps it outside of, and the assertions here would catch it.
 *
 * The session facts an adapter resolves are observed here too: identity from the session manager,
 * the direct parent one hop through the harness's own agent registry (never a nesting depth or an
 * agent-name hierarchy), and the latest display name read live — each of them named as unavailable
 * rather than guessed when this host cannot report it.
 */
import { describe, expect, test } from "bun:test";
import type {
	OmpAgentMessage,
	OmpCommandContext,
	OmpExtensionApi,
	OmpSessionContext,
} from "../../adapters/omp";
import * as frameworkOmp from "../../adapters/omp";
import { observeTurns } from "../../adapters/omp/native/extensibility/extensions/turn";
import { sessionFactsOf, ownerReferenceOf } from "../../adapters/omp/native/extensibility/extensions/session-facts";
import { feedbackTransport } from "../../adapters/omp/native/extensibility/extensions/feedback";
import type { CatalogPriceSource } from "../../framework/interface/provider";
import type {
	RoundDelivery,
	SessionFacts,
	TurnEndDelivery,
	TurnStartDelivery,
} from "../../framework/interface/session";
import type { OwnerReference } from "../../framework/interface/state";
import type { TurnSignal } from "../../framework/runtime/port";
import {
	type ExtensionDefinition,
	type ImplementationContext,
	defineImplementation,
} from "../../framework/interface";
import { withCapturedStderr } from "./support/captured-stderr";

/** The definition under test: it declares nothing beyond what the assembly injects. */
const PROBE: ExtensionDefinition = { id: "turn-probe", displayName: "turnProbe" };

/** One agent as the harness's registry holds it. */
interface AgentRow {
	readonly id: string;
	readonly kind: "main" | "sub";
	readonly parentId?: string;
	/** The session id of this agent's live session; absent models a parked agent. */
	readonly sessionId?: string;
}

/**
 * One model as the harness's own catalog states it: its identity and the price it states per
 * million tokens, in the four buckets the framework's catalog price carries.
 */
interface NativeModelRow {
	readonly id: string;
	readonly provider: string;
	/** Absent models a catalog entry that states no cost at all. */
	readonly cost?: {
		readonly input?: number;
		readonly output?: number;
		readonly cacheRead?: number;
		readonly cacheWrite?: number;
	};
}

/** The session one native context reports. */
interface SessionSurface {
	readonly sessionId: string;
	readonly agent: {
		readonly kind: "main" | "sub";
		readonly id: string;
		/** The agent's own name the context reports; absent models a surface that reports none. */
		readonly name?: string;
		readonly parentId?: string;
	};
	/** The name the session manager reports; absent models a surface that reports none. */
	readonly name?: string;
	/** The model the context reports; absent models a context with no model fact. */
	readonly model?: { readonly id?: string; readonly provider?: string };
	/** The harness's own model catalog; absent models a context that reports no model query. */
	readonly models?: readonly NativeModelRow[];
	/**
	 * The harness's own registry, as this context reports it; absent models a context that reports no
	 * registry at all. The two queries are the ones an extension's own provider access is mapped from.
	 */
	readonly registry?: {
		readonly baseUrls?: Readonly<Record<string, string>>;
		/** A provider absent here is a provider the host has no credential for. */
		readonly credentials?: Readonly<Record<string, string | undefined>>;
		/** Native credential refresh may reject or be cancelled; the adapter must not hide it. */
		readonly getApiKeyForProvider?: (provider: string) => Promise<string | undefined>;
	};
}

interface NativeSurface {
	readonly api: OmpExtensionApi;
	readonly registrations: string[];
	/** The Turn edges the framework dispatched, in call order. */
	readonly starts: TurnStartDelivery[];
	readonly ends: TurnEndDelivery[];
	/** The actual session facts each Turn start carried. */
	readonly turnSessions: SessionFacts[];
	/** The actual session facts each round edge carried. */
	readonly roundSessions: SessionFacts[];
	/** The context the framework handed the factory, once the binding ran. */
	readonly implementationContext: () => ImplementationContext;
	startRequest(surface: SessionSurface, message?: OmpAgentMessage): void;
	providerRequestStarts(surface: SessionSurface): void;
	navigateTree(surface: SessionSurface): void;
	responseArrives(surface: SessionSurface, http: { status: number; requestId?: string }): void;
	streamUsage(surface: SessionSurface, message: OmpAgentMessage): void;
	messageEnds(surface: SessionSurface, message: OmpAgentMessage): void;
	/** Delivers the harness's own turn boundary, the one that fires after the requested tools ran. */
	nativeTurnEnd(surface: SessionSurface, toolResults: readonly unknown[]): void;
	runStarts(surface: SessionSurface): void;
}

/**
 * The native surface one binding is driven through.
 *
 * `registry` is the harness's own agent graph: the suite states which agents exist, which are
 * parked (no live session) and which the registry does not hold at all. `catalogFor` is the
 * catalog the probe implementation supplies, built from the context the framework handed its
 * factory — the way an extension composes the harness's own model prices with its maintained ones.
 */
function boundSurface(
	registry: readonly AgentRow[] = [],
	catalogFor?: (context: ImplementationContext) => CatalogPriceSource | undefined,
): NativeSurface {
	const hookHandlers = new Map<string, Array<(event: never, ctx: OmpSessionContext) => void>>();
	const registrations: string[] = [];
	const starts: TurnStartDelivery[] = [];
	const ends: TurnEndDelivery[] = [];
	const turnSessions: SessionFacts[] = [];
	const roundSessions: SessionFacts[] = [];
	const rounds: RoundDelivery[] = [];
	/** The context the framework handed this assembly's factory, as the extension saw it. */
	let implementationContext: ImplementationContext | undefined;

	const contextOf = (surface: SessionSurface): OmpSessionContext => ({
		agent: surface.agent,
		sessionManager: {
			getSessionId: () => surface.sessionId,
			getBranch: () => [],
			...(surface.name === undefined ? {} : { getSessionName: () => surface.name }),
		},
		...(surface.model === undefined ? {} : { model: surface.model }),
		...(surface.models === undefined ? {} : { models: { list: () => surface.models as readonly NativeModelRow[] } }),
		...(surface.registry === undefined
			? {}
			: {
					modelRegistry: {
						getProviderBaseUrl: (provider: string) => surface.registry?.baseUrls?.[provider],
						getApiKeyForProvider: surface.registry.getApiKeyForProvider ?? (async (provider: string) => surface.registry?.credentials?.[provider]),
					},
				}),
		hasUI: true,
		ui: { notify: () => {}, setWidget: () => {} },
	});

	const api: OmpExtensionApi = {
	registerTool() {},
	setLabel(label): void {
			registrations.push(`label:${label}`);
		},
		registerCommand(): void {},
		appendEntry(): void {},
		on(event: string, handler: never): void {
			const list = hookHandlers.get(event) ?? [];
			list.push(handler as (event: never, ctx: OmpSessionContext) => void);
			hookHandlers.set(event, list);
		},
		pi: {
			AgentRegistry: {
				global: () => ({
					get: (id: string) => {
						const row = registry.find(candidate => candidate.id === id);
						if (row === undefined) return undefined;
						return {
							id: row.id,
							kind: row.kind,
							...(row.parentId === undefined ? {} : { parentId: row.parentId }),
							session:
								row.sessionId === undefined
									? null
									: { sessionManager: { getSessionId: () => row.sessionId as string } },
						};
					},
				}),
			},
		},
}

	const factory = frameworkOmp.ompAdapter(PROBE, {
		implementation: defineImplementation<{ readonly catalog?: CatalogPriceSource }>({
			create: context => {
				implementationContext = context;
				return {
					...(catalogFor === undefined ? {} : { catalog: catalogFor(context) }),
				};
			},
			subscriptions: [
				{
					scope: "session",
					events: {
						turn_start: (_state, delivery) => {
							starts.push(delivery);
							turnSessions.push(delivery.turn.session);
						},
						turn_end: (_state, delivery) => void ends.push(delivery),
						round_start: (_state, delivery) => {
							rounds.push(delivery);
							roundSessions.push(delivery.session);
						},
					},
				},
			],
			...(catalogFor === undefined
				? {}
				: {
						catalog: (state: { readonly catalog?: CatalogPriceSource }) =>
							state.catalog ?? { priceOf: () => undefined },
					}),
		}),
	});
	if (!factory(api).bound) throw new Error("the turn probe definition did not bind");

	const deliver = (event: string, payload: never, ctx: OmpSessionContext): void => {
		for (const handler of hookHandlers.get(event) ?? []) handler(payload, ctx);
	};

	return {
		api,
		registrations,
		starts,
		ends,
		turnSessions,
		roundSessions,
		implementationContext: () => {
			if (implementationContext === undefined) throw new Error("the probe factory never ran");
			return implementationContext;
		},
		startRequest: (surface, message) => deliver("message_start", {
			type: "message_start",
			message: message ?? { role: "assistant", provider: surface.model?.provider, model: surface.model?.id },
		} as never, contextOf(surface)),
		providerRequestStarts: surface => deliver("before_provider_request", { type: "before_provider_request", payload: {} } as never, contextOf(surface)),
		navigateTree: surface => deliver("session_tree", { type: "session_tree", oldLeafId: "old", newLeafId: "earlier" } as never, contextOf(surface)),
		responseArrives: (surface, http) =>
			deliver(
				"after_provider_response",
				{
					type: "after_provider_response",
					status: http.status,
					headers: { "x-request-id": http.requestId ?? "req-wire" },
					requestId: http.requestId,
				} as never,
				contextOf(surface),
			),
		streamUsage: (surface, message) =>
			deliver("message_update", { type: "message_update", message } as never, contextOf(surface)),
		messageEnds: (surface, message) =>
			deliver("message_end", { type: "message_end", message } as never, contextOf(surface)),
		nativeTurnEnd: (surface, toolResults) =>
			deliver(
				"turn_end",
				{ type: "turn_end", turnIndex: 0, message: { role: "assistant" }, toolResults } as never,
				contextOf(surface),
			),
		runStarts: surface =>
			deliver("agent_start", { type: "agent_start" } as never, contextOf(surface)),
	};
}

/** The main session, as the harness reports it. */
const MAIN: SessionSurface = {
	sessionId: "sess-main",
	agent: { kind: "main", id: "Main", name: "main" },
	name: "main session",
	model: { id: "deepseek-v4-pro", provider: "deepseek" },
};

/** One assistant response, as the harness hands its finalized message over. */
function assistantMessage(overrides: Partial<OmpAgentMessage> = {}): OmpAgentMessage {
	return {
		role: "assistant",
		stopReason: "stop",
		responseId: "resp-wire-9",
		usage: { input: 10, output: 7, cacheRead: 3, cacheWrite: 0, totalTokens: 20 },
		...overrides,
	};
}

describe("the native model-cycle facts map to the framework's Turn facts (P57)", () => {
	test("overlapping auxiliary requests never replace or settle a conversation Turn", () => {
		const surface = boundSurface();
		const { stderr } = withCapturedStderr(() => {
			surface.providerRequestStarts(MAIN);
			surface.startRequest(MAIN);
			surface.providerRequestStarts(MAIN);
			surface.responseArrives(MAIN, { status: 200, requestId: "title-response" });
			surface.streamUsage(MAIN, assistantMessage({ usage: { input: 4, output: 1, totalTokens: 5 } }));
			surface.providerRequestStarts(MAIN);
			surface.messageEnds(MAIN, assistantMessage());
			surface.responseArrives(MAIN, { status: 200, requestId: "late-title-response" });
			surface.startRequest(MAIN);
			surface.messageEnds(MAIN, assistantMessage({ responseId: "next-response" }));
		});
		expect(stderr).not.toContain("dropped");
		expect(surface.starts).toHaveLength(2);
		expect(surface.ends.map(end => end.turn.turnId)).toEqual(surface.starts.map(start => start.turn.turnId));
		expect(surface.ends.map(end => end.end.usage?.totalTokens)).toEqual([20, 20]);
		expect(surface.ends.every(end => end.end.http === undefined)).toBe(true);
	});

	test("message identity and timestamps win over the current model and delivery clock", () => {
		const surface = boundSurface();
		surface.startRequest(MAIN, assistantMessage({ provider: "another-provider", model: "another-model", timestamp: 1000 }));
		surface.messageEnds({ ...MAIN, model: undefined }, assistantMessage({ completedAt: 1500 }));
		expect(surface.starts[0].turn.provider).toBe("another-provider");
		expect(surface.starts[0].turn.model).toBe("another-model");
		expect(surface.starts[0].turn.startedAt).toBe(1000);
		expect(surface.ends[0].end.endedAt).toBe(1500);
	});

	test.each(["error", "aborted"])("a %s attempt and its retry retain their own reported usage", stopReason => {
		const surface = boundSurface();
		surface.startRequest(MAIN);
		surface.messageEnds(MAIN, assistantMessage({ stopReason, usage: { input: 3, output: 2, totalTokens: 5 } }));
		surface.startRequest(MAIN);
		surface.messageEnds(MAIN, assistantMessage());
		surface.messageEnds(MAIN, assistantMessage());
		expect(surface.ends.map(end => end.end.usage?.totalTokens)).toEqual([5, 20]);
		expect(surface.ends.map(end => end.end.outcome)).toEqual([stopReason === "error" ? "failed" : "cancelled", "completed"]);
		expect(new Set(surface.ends.map(end => end.turn.turnId)).size).toBe(2);
	});

	test("a missing-usage attempt does not absorb its retry's usage", () => {
		const surface = boundSurface();
		surface.startRequest(MAIN);
		surface.messageEnds(MAIN, assistantMessage({ stopReason: "error", usage: undefined }));
		surface.startRequest(MAIN);
		surface.messageEnds(MAIN, assistantMessage());
		expect(surface.ends.map(end => end.end.usage?.totalTokens)).toEqual([undefined, 20]);
	});

	test("tree navigation adds no usage and a fork keeps its new consumption separate", () => {
		const surface = boundSurface();
		surface.startRequest(MAIN);
		surface.messageEnds(MAIN, assistantMessage());
		surface.navigateTree(MAIN);
		surface.providerRequestStarts(MAIN);
		surface.responseArrives(MAIN, { status: 200, requestId: "branch-summary" });
		expect(surface.ends.map(end => end.end.usage?.totalTokens)).toEqual([20]);
		surface.startRequest(MAIN);
		surface.messageEnds(MAIN, assistantMessage());
		const fork = { ...MAIN, sessionId: "sess-fork" };
		surface.navigateTree(fork);
		surface.startRequest(fork);
		surface.messageEnds(fork, assistantMessage());
		expect(surface.ends.map(end => [end.turn.session.sessionId, end.end.usage?.totalTokens])).toEqual([
			["sess-main", 20], ["sess-main", 20], ["sess-fork", 20],
		]);
	});

	test("a tool-requesting response settles its own Turn before the tools run, and the follow-up request is a new Turn", () => {
		const surface = boundSurface();
		surface.runStarts(MAIN);
		surface.startRequest(MAIN);
		surface.responseArrives(MAIN, { status: 200, requestId: "req-wire-1" });
		surface.messageEnds(MAIN, assistantMessage({ stopReason: "toolUse", responseId: "resp-tools" }));

		// The Turn ended at the response, before the tool it requested ran: the end is already
		// delivered by the time the tool's own execution could have happened.
		expect(surface.ends).toHaveLength(1);
		expect(surface.ends[0].end.outcome).toBe("completed");
		expect(surface.ends[0].end.providerResponseId).toBe("resp-tools");

		// The harness's own turn boundary — the event that fires once the requested tools finished and
		// that carries their results — neither ends a Turn nor starts one.
		surface.nativeTurnEnd(MAIN, [{ toolCallId: "call-dock-1" }]);
		expect(surface.starts).toHaveLength(1);
		expect(surface.ends).toHaveLength(1);

		// The follow-up request the tool's result provoked is a Turn of its own, with its own identity
		// and its own request-time facts; nothing about the first cycle is reused for it.
		surface.startRequest(MAIN);
		surface.responseArrives(MAIN, { status: 200, requestId: "req-wire-2" });
		surface.messageEnds(MAIN, assistantMessage({ responseId: "resp-final" }));

		expect(surface.starts).toHaveLength(2);
		expect(surface.ends).toHaveLength(2);
		expect(surface.starts[1].turn.turnId).not.toBe(surface.starts[0].turn.turnId);
		expect(surface.ends[0].turn.turnId).toBe(surface.starts[0].turn.turnId);
		expect(surface.ends[1].turn.turnId).toBe(surface.starts[1].turn.turnId);
		expect(surface.starts[1].turn.session).toEqual(surface.starts[0].turn.session);
		expect(surface.ends[1].end.providerRequestId).toBeUndefined();
	});

	test("a request start fixes the request's own model and the actual session facts", () => {
		const surface = boundSurface();
		surface.startRequest(MAIN);

		expect(surface.starts).toHaveLength(1);
		const start = surface.starts[0].turn;
		expect(start.provider).toBe("deepseek");
		expect(start.model).toBe("deepseek-v4-pro");
		expect(start.session).toEqual({
			sessionId: "sess-main",
			kind: "main",
			name: "main session",
			agentName: "main",
			agentId: "Main",
			unavailable: [],
		});
		// No round was opened for this session, so the fact is named rather than invented.
		expect(start.roundId).toBeUndefined();
		expect(start.unavailable).toEqual(["round", "catalog price"]);
	});

	test("assistant usage settles without attributing unrelated HTTP response facts", () => {
		const surface = boundSurface();
		surface.runStarts(MAIN);
		surface.startRequest(MAIN);
		surface.responseArrives(MAIN, { status: 200, requestId: "req-wire-1" });
		surface.messageEnds(MAIN, assistantMessage());

		expect(surface.ends).toHaveLength(1);
		const end = surface.ends[0];
		expect(end.turn.roundId).toBe("sess-main#1");
		expect(end.end.usage).toEqual({ input: 10, output: 7, cacheRead: 3, cacheWrite: 0, totalTokens: 20 });
		expect(end.end.http).toBeUndefined();
		expect(end.end.providerRequestId).toBeUndefined();
		expect(end.end.unavailable).toEqual(["HTTP response facts"]);
		expect(end.end.providerResponseId).toBe("resp-wire-9");
		expect(end.end.outcome).toBe("completed");
	});

	test("an interrupted response is cancelled and a failed one is failed", () => {
		const cancelled = boundSurface();
		cancelled.startRequest(MAIN);
		cancelled.messageEnds(MAIN, assistantMessage({ stopReason: "aborted" }));
		expect(cancelled.ends[0].end.outcome).toBe("cancelled");

		const failed = boundSurface();
		failed.startRequest(MAIN);
		failed.messageEnds(MAIN, assistantMessage({ stopReason: "error", errorMessage: "upstream 503" }));
		expect(failed.ends[0].end.outcome).toBe("failed");
	});

	test("user and tool-result messages neither start nor settle a Turn", () => {
		const surface = boundSurface();
		surface.startRequest(MAIN, { role: "user" });
		surface.startRequest(MAIN, { role: "toolResult" });
		expect(surface.starts).toHaveLength(0);
		surface.startRequest(MAIN);
		surface.messageEnds(MAIN, { role: "user" });
		surface.messageEnds(MAIN, { role: "toolResult" });

		expect(surface.ends).toHaveLength(0);
	});

	test("an assistant message without model identity starts no Turn and reports the missing fact", () => {
		const surface = boundSurface();
		const { stderr } = withCapturedStderr(() => surface.startRequest({ ...MAIN, model: undefined }));

		// No start is fabricated for a request whose model identity this host did not report, and the
		// fact that could not be obtained is what the operator channel says.
		expect(surface.starts).toHaveLength(0);
		expect(stderr).toContain("reports no model identity at an assistant message start");
	});

	test("a streamed reading is reported once per distinct usage, never as the final one", () => {
		const surface = boundSurface();
		// Observe the actual native mapper's output as well as the extension's Turn edges: the
		// shared dispatcher intentionally keeps streaming evidence private until settlement.
		const mapped: TurnSignal[] = [];
		observeTurns(surface.api, facts => mapped.push(facts.signal), {
			frame: ctx => ({ owner: ownerReferenceOf(surface.api, ctx), hasUI: ctx.hasUI, feedback: feedbackTransport(ctx) }),
			session: ctx => sessionFactsOf(surface.api, ctx),
			reportMissingFact: () => undefined,
		});
		surface.startRequest(MAIN);
		surface.streamUsage(MAIN, assistantMessage({ usage: { input: 4, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 4 } }));
		surface.streamUsage(MAIN, assistantMessage({ usage: { input: 4, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 4 } }));
		surface.streamUsage(MAIN, assistantMessage({ usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 6 } }));

		// Two reports for three events: the unchanged repeat is not a fact this adapter reports.
		expect(mapped.filter(signal => signal.kind !== "request_started")).toEqual([
			{ kind: "usage_streamed", session: surface.starts[0]!.turn.session,
				usage: { input: 4, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 4 } },
			{ kind: "usage_streamed", session: surface.starts[0]!.turn.session,
				usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 6 } },
		]);
		expect(surface.starts).toHaveLength(1);
		expect(surface.ends).toHaveLength(0);
		// Streaming readings are evidence, not final usage. The native all-zero default does
		// not establish a final reading, so settlement must not promote the stream to final usage.
		surface.messageEnds(MAIN, assistantMessage({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } }));
		expect(surface.ends).toHaveLength(1);
		expect(surface.ends[0]!.end.usage).toBeUndefined();
	});

	test("a queued OMP delta cannot reopen a settled message or leak into the next Turn", () => {
		const surface = boundSurface();
		const old = assistantMessage({ provider: "deepseek", model: "deepseek-v4-pro", timestamp: 1000, usage: { input: 9, output: 1, totalTokens: 10 } });
		const next = assistantMessage({ provider: "deepseek", model: "deepseek-v4-pro", timestamp: 2000, usage: { input: 1, output: 1, totalTokens: 2 } });
		const readings: number[] = [];
		observeTurns(surface.api, ({ signal }) => {
			if (signal.kind === "usage_streamed") readings.push(signal.usage.input);
		}, {
			frame: ctx => ({ owner: ownerReferenceOf(surface.api, ctx), hasUI: ctx.hasUI, feedback: feedbackTransport(ctx) }),
			session: ctx => sessionFactsOf(surface.api, ctx),
			reportMissingFact: () => undefined,
		});
		surface.startRequest(MAIN, old);
		surface.messageEnds(MAIN, old);
		surface.streamUsage(MAIN, old);
		surface.startRequest(MAIN, next);
		surface.streamUsage(MAIN, old);
		surface.streamUsage(MAIN, next);
		surface.messageEnds(MAIN, next);
		expect(readings).toEqual([1]);
		expect(surface.ends.map(edge => edge.end.usage?.input)).toEqual([9, 1]);
	});

	test("a round edge and a Turn of one session carry that session's own facts", () => {
		const surface = boundSurface([
			{ id: "Main", kind: "main", sessionId: "sess-main" },
			{ id: "wf-child", kind: "sub", parentId: "Main", sessionId: "sess-child" },
			{ id: "wf-child.wf-grand", kind: "sub", parentId: "wf-child", sessionId: "sess-grand" },
		]);
		const child: SessionSurface = {
			sessionId: "sess-child",
			agent: { kind: "sub", id: "wf-child", name: "task", parentId: "Main" },
			name: "child task",
			model: { id: "deepseek-flash", provider: "deepseek" },
		};
		const grand: SessionSurface = {
			sessionId: "sess-grand",
			agent: { kind: "sub", id: "wf-child.wf-grand", name: "task", parentId: "wf-child" },
			model: { id: "deepseek-flash", provider: "deepseek" },
		};

		surface.runStarts(child);
		surface.startRequest(child);
		surface.startRequest(grand);

		expect(surface.roundSessions[0]).toEqual({
			sessionId: "sess-child",
			kind: "sub",
			parentSessionId: "sess-main",
			name: "child task",
			agentName: "task",
			agentId: "wf-child",
			taskName: "wf-child",
			unavailable: [],
		});
		expect(surface.turnSessions[0]).toEqual(surface.roundSessions[0]);
		// A grandchild's direct parent is the child session, not the top-level main session, and its own
		// agent id is still reported while the missing session name is named rather than borrowed. Its
		// task handle is the one the spawn allocated, nested under the agent that spawned it.
		expect(surface.turnSessions[1]).toEqual({
			sessionId: "sess-grand",
			kind: "sub",
			parentSessionId: "sess-child",
			agentName: "task",
			agentId: "wf-child.wf-grand",
			taskName: "wf-child.wf-grand",
			unavailable: ["session name"],
		});
	});

	test("a parent the registry does not hold, and one that is parked, are unavailable facts", () => {
		const unheld = boundSurface([{ id: "Main", kind: "main", sessionId: "sess-main" }]);
		const unheldRun = withCapturedStderr(() =>
			unheld.startRequest({
				sessionId: "sess-child",
				agent: { kind: "sub", id: "gone", name: "explore", parentId: "unknown-parent" },
				model: { id: "deepseek-flash", provider: "deepseek" },
			}),
		);
		expect(unheld.turnSessions[0]).toEqual({
			sessionId: "sess-child",
			kind: "sub",
			agentName: "explore",
			agentId: "gone",
			taskName: "gone",
			unavailable: ["direct parent session", "session name"],
		});

		// A parent entry that exists but whose live session is gone resolves no owner either, and
		// says so on the same channel: the session's own deliveries still reach a per-session group.
		const parked = boundSurface([{ id: "Main", kind: "main" }]);
		const parkedRun = withCapturedStderr(() =>
			parked.startRequest({
				sessionId: "sess-child",
				agent: { kind: "sub", id: "wf-child", name: "task", parentId: "Main" },
				model: { id: "deepseek-flash", provider: "deepseek" },
			}),
		);
		expect(unheldRun.stderr).toContain("no owning main session resolved");
		expect(parkedRun.stderr).toContain("no owning main session resolved");
		expect(parked.turnSessions[0]).toEqual({
			sessionId: "sess-child",
			kind: "sub",
			agentName: "task",
			agentId: "wf-child",
			taskName: "wf-child",
			unavailable: ["direct parent session", "session name"],
		});
	});

	test("the framework's owner scope is untouched by the wider observation", () => {
		const surface = boundSurface();
		surface.startRequest(MAIN);
		surface.messageEnds(MAIN, assistantMessage());

		// The delivery names the owner the adapter resolved for the session that reported the fact.
		expect(surface.starts[0].owner).toEqual<OwnerReference>({ kind: "owner", key: "main:sess-main" });
		expect(surface.ends[0].owner).toEqual<OwnerReference>({ kind: "owner", key: "main:sess-main" });
	});
});

describe("the harness's own model prices reach the factory and the request-start snapshot", () => {
	/**
	 * The harness catalog one case reports: a model it prices, a model it prices at zero, and a
	 * pair it does not carry at all. The amounts are the suite's own numbers, in the harness's own
	 * unit (US dollars per million tokens), so no expectation below is a real provider's price.
	 */
	const HARNESS_MODELS: readonly NativeModelRow[] = [
		{ id: "plan-luna", provider: "plan-provider", cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 2 } },
		{ id: "plan-free", provider: "plan-provider", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
	];

	/** The allowance plan's own session, running a model the harness itself prices. */
	const PLAN: SessionSurface = {
		sessionId: "sess-plan",
		agent: { kind: "main", id: "Main" },
		name: "plan session",
		model: { id: "plan-luna", provider: "plan-provider" },
		models: HARNESS_MODELS,
	};

	/** The probe implementation whose whole catalog is the harness's own prices, as a fact. */
	const harnessPriced = (context: ImplementationContext): CatalogPriceSource | undefined => context.modelPrices;

	test("a request-time snapshot carries the harness's own price for that provider and model", () => {
		const surface = boundSurface([], harnessPriced);
		surface.startRequest(PLAN);

		expect(surface.starts).toHaveLength(1);
		const start = surface.starts[0].turn;
		expect(start.provider).toBe("plan-provider");
		expect(start.model).toBe("plan-luna");
		expect(start.price).toEqual({
			currency: "USD",
			unit: "USD/百万 token",
			amounts: { input: 1, output: 2, cacheRead: 1, cacheWrite: 2 },
		});
		// A price the harness stated is a fact, so nothing about it is reported as unavailable.
		expect(start.unavailable).not.toContain("catalog price");
	});

	test("a pair the harness does not price, and one it prices at zero, are both no price at all", () => {
		const unknown = boundSurface([], harnessPriced);
		unknown.startRequest({ ...PLAN, model: { id: "plan-unlisted", provider: "plan-provider" } });
		expect(unknown.starts[0].turn.price).toBeUndefined();
		expect(unknown.starts[0].turn.unavailable).toContain("catalog price");

		// A model the harness carries but prices at zero on every bucket is not a price of zero: the
		// snapshot has no price to carry, and saying so is what keeps a free-looking amount out.
		const zeroPriced = boundSurface([], harnessPriced);
		zeroPriced.startRequest({ ...PLAN, model: { id: "plan-free", provider: "plan-provider" } });
		expect(zeroPriced.starts[0].turn.price).toBeUndefined();
		expect(zeroPriced.starts[0].turn.unavailable).toContain("catalog price");
	});

	test("a harness that reports no model catalog answers no price rather than guessing one", () => {
		const surface = boundSurface([], harnessPriced);
		surface.startRequest({ ...PLAN, models: undefined });

		expect(surface.starts[0].turn.price).toBeUndefined();
		expect(surface.starts[0].turn.unavailable).toContain("catalog price");
	});

	test("a catalog changed between requests prices each request at its own start, not at its end", () => {
		// The mutable rows are this case's own catalog: the host states another price for the same pair
		// after the first request has been issued.
		const models: NativeModelRow[] = [
			{ id: "plan-luna", provider: "plan-provider", cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } },
		];
		const plan: SessionSurface = { ...PLAN, models };
		const surface = boundSurface([], harnessPriced);

		surface.startRequest(plan);
		const first = surface.starts[0].turn.price;
		expect(first).toEqual({
			currency: "USD",
			unit: "USD/百万 token",
			amounts: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
		});

		models[0] = { id: "plan-luna", provider: "plan-provider", cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 } };
		surface.responseArrives(plan, { status: 200, requestId: "req-wire-7" });
		surface.messageEnds(plan, assistantMessage());

		// The issued request keeps the price its own start fixed, even though the catalog moved while it
		// was in flight; the end repeats the start's record rather than reading the catalog again.
		expect(surface.ends[0].turn.price).toEqual(first);
		expect(surface.ends[0].end.providerRequestId).toBeUndefined();

		// A request issued after the change is priced from the catalog as it stands then, which is what
		// makes the first snapshot an observation about the start rather than a frozen first answer.
		surface.startRequest(plan);
		expect(surface.starts[1].turn.price).toEqual({
			currency: "USD",
			unit: "USD/百万 token",
			amounts: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 },
		});
	});
});

describe("the harness's own provider access reaches the factory as a per-operation query", () => {
	/** The registry one case's session reports: the address and the credential of one provider. */
	const REGISTRY = {
		baseUrls: { deepseek: "https://api.deepseek.com/v1" },
		credentials: { deepseek: "sk-live-one", "opencode-go": "N/A" },
	};

	test("the query answers the current address and credential of the provider it is asked about", async () => {
		const surface = boundSurface();
		// A real binding reports its registry on its own deliveries; this is the first, before any
		// operation asks for access.
		surface.startRequest({ ...MAIN, registry: REGISTRY });
		const access = surface.implementationContext().providerAccess;
		expect(access).toBeDefined();
		expect(await access?.resolve("deepseek")).toEqual({
			baseUrl: "https://api.deepseek.com/v1",
			credential: "sk-live-one",
		});
	});

	// S1: the implementation's plain ProviderAccess query. The native registry is the boundary
	// double; swallowing/retrying a rejected credential lookup would violate the given outcome.
	for (const failure of [new Error("native credential refresh failed"), new DOMException("native credential refresh cancelled", "AbortError")]) {
		test(`native provider ${failure.name} reaches the consumer unchanged without retry (P13)`, async () => {
			const surface = boundSurface();
			const requested: string[] = [];
			surface.startRequest({ ...MAIN, registry: {
				baseUrls: { deepseek: "https://api.deepseek.com/v1" },
				getApiKeyForProvider: async provider => { requested.push(provider); throw failure; },
			} });
			const access = surface.implementationContext().providerAccess;
			expect(access).toBeDefined();
			let received: unknown;
			try { await access!.resolve("deepseek"); } catch (error) { received = error; }
			expect(received).toBe(failure);
			expect(requested).toEqual(["deepseek"]);
		});
	}

	test("the keyless sentinel is no credential, and a provider the host cannot answer for is no access", async () => {
		const surface = boundSurface();
		surface.startRequest({ ...MAIN, registry: REGISTRY });
		const access = surface.implementationContext().providerAccess;

		// The registry's own convention for a provider that needs no credential is a sentinel, not a
		// credential made of three letters: it is mapped away, so a provider whose only fact was the
		// sentinel has no access to hand over rather than a credential of "N/A".
		expect(await access?.resolve("opencode-go")).toBeUndefined();
		expect(await access?.resolve("unlisted-provider")).toBeUndefined();
	});

	test("a context that reported no registry answers nothing rather than guessing the host's access", async () => {
		const surface = boundSurface();
		// This delivery's context carries no registry at all, which is what a surface that reports none
		// looks like: the query exists — the adapter's surface can carry one — but it has no fact to
		// answer with, so it answers nothing rather than an empty or borrowed credential.
		surface.startRequest(MAIN);
		const access = surface.implementationContext().providerAccess;
		expect(await access?.resolve("deepseek")).toBeUndefined();
	});

	test("a credential replaced or withdrawn between operations is what the next query sees", async () => {
		const baseUrl = "https://api.deepseek.com/v1";
		const credentials: Record<string, string | undefined> = { deepseek: "sk-live-one" };
		const surface = boundSurface();
		surface.startRequest({ ...MAIN, registry: { baseUrls: { deepseek: baseUrl }, credentials } });
		const access = surface.implementationContext().providerAccess;

		// The factory receives the plain queries alone: the registry and catalog they read stay outside
		// the contract.
		expect(Object.keys(access ?? {})).toEqual(["resolve"]);
		expect(Object.keys(surface.implementationContext().modelPrices ?? {})).toEqual(["priceOf"]);

		const first = await access?.resolve("deepseek");
		expect(first).toEqual({ baseUrl, credential: "sk-live-one" });

		// A credential the host replaces is what the next operation uses, not a binding-time snapshot.
		credentials.deepseek = "sk-live-two";
		expect(await access?.resolve("deepseek")).toEqual({ baseUrl, credential: "sk-live-two" });

		// Withdrawing the credential leaves the fact absent. It is never an empty string, another
		// provider's credential or a default address; a provider the host says nothing about is no
		// access at all.
		credentials.deepseek = undefined;
		expect(await access?.resolve("deepseek")).toEqual({ baseUrl });
		expect(await access?.resolve("another-provider")).toBeUndefined();

		// A fact handed out earlier is a plain copy: changing it does not change the host's answer.
		Object.assign(first ?? {}, { credential: "tampered" });
		expect(await access?.resolve("deepseek")).toEqual({ baseUrl });

		// A later delivery reports the host's registry again, as a login or a key replacement makes it:
		// the query follows the newest reading rather than the one it was bound with.
		surface.startRequest({
			...MAIN,
			registry: {
				baseUrls: { deepseek: "https://api.deepseek.com/v2" },
				credentials: { deepseek: "sk-live-three" },
			},
		});
		expect(await access?.resolve("deepseek")).toEqual({
			baseUrl: "https://api.deepseek.com/v2",
			credential: "sk-live-three",
		});
	});
});
