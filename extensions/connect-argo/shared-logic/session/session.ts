import type { OwnerCapabilityHandle } from "../../../../framework/interface/state";
import type { AgentConnection } from "../../../agent-connection";
import type { SessionState } from "./session-state";
import type { ConnectionHealth } from "../panel/failure-budget";
import type { TimerCancel } from "../managed-timer";
import type { OutboxFlusher } from "../panel/outbox";

/**
 * The facts of the session being served, as the harness assembly reads them natively.
 *
 * They exist because the framework's owner key is an opaque derivation it never interprets, so
 * a wire protocol that has to name the real session — and to describe it the way the panel's
 * view does — cannot be built from the delivery alone.
 */
export interface SessionFacts {
	/** The native harness assembling this extension; never inferred from session metadata. */
	readonly harness: "pi" | "omp";
	readonly sessionId: string;
	readonly sessionFile?: string | undefined;
	/** The session's working directory. */
	readonly cwd: string;
	/** The model's display name, or `undefined` when the session reports none. */
	readonly model?: string | undefined;
	/** Read this owner's current name. Null means unnamed, undefined means unavailable. */
	readonly readSessionName: () => string | null | undefined;
}

/** One native Session admission and its owner-scoped local effects. */
export interface ArgoSession {
	readonly ownerKey: string;
	readonly sessionId: string;
	readonly connection: AgentConnection;
	readonly closeConnection: () => void;
	/**
	 * The owner-scoped capability the arm delivery handed out, kept for the effects that run
	 * outside a delivery (a heartbeat, an outbound flusher). It writes the declared value and
	 * publishes feedback exactly as the delivery did, and it is inert once the owner retires.
	 */
	readonly capability: OwnerCapabilityHandle;
	/**
	 * The session state this owner reports now. The heartbeat carries it verbatim, so what the panel
	 * reads on the wire is what the extension holds and nothing is derived twice.
	 */
	state: SessionState;
	/** Observed starts during this admission, independent of delivery receipts. */
	roundSequence: number;
	/**
	 * The owner's outbound queue and the one flusher that drains it. Every background push — today
	 * the heartbeat — leaves through it, and stopping the owner ends it.
	 */
	readonly outbox: OutboxFlusher;
	/**
	 * The owner's consecutive-failure budget: how many of those pushes have failed in a row, and
	 * whether this outage has been announced. It belongs to the connection the record describes —
	 * the flusher's callback reads it here, a re-arm resets it in place, and the stop that drops
	 * the record drops the segment with it.
	 */
	readonly health: ConnectionHealth;
	/** Cancels exactly this owner's heartbeat timer, and no other. */
	heartbeat?: TimerCancel;
}

/**
 * The active effects for each live binding. The binding keeps its exact record; different native runtimes may report the same owner key.
 *
 * It is process-scoped like the framework's own State store, so the record an arm created is
 * the one a later boundary finds; a session that never armed has no record and no entry is
 * invented for it.
 */
class ArgoSessionStore extends Set<ArgoSession> {
	get(ownerKey: string): ArgoSession | undefined {
		let found;
		for (const session of this) {
			if (session.ownerKey !== ownerKey) continue;
			if (found) return undefined;
			found = session;
		}
		return found;
	}
}

/** The one store of this extension in this process. */
const STORE: unique symbol = Symbol.for("pi-babel.connect-argo.effect-record");
const processScope = globalThis as typeof globalThis & { [STORE]?: ArgoSessionStore };
export const argoSessions = (processScope[STORE] ??= new ArgoSessionStore());

/**
 * Stop every local effect this extension is running for one owner, synchronously.
 *
 * This is the one entry point a stop goes through — an `off`, a re-arm the panel refused, an
 * auto-disarm when the failure budget runs out, and the session boundary that leaves this owner
 * behind for another identity — so no caller has to know which effects an owner currently holds,
 * and the stop is complete before any of them touches the network: the owner's heartbeat timer is
 * cancelled, everything it queued for the panel is dropped, and the record those effects read at
 * beat time is gone, so a callback already in flight finds nothing to say.
 *
 * Stopping an owner that never armed is a no-op: there is no timer to cancel, no queue to drop
 * and no entry invented for one.
 */
export function stopLocalEffects(session: ArgoSession | undefined): void {
	if (!session || !argoSessions.delete(session)) return;
	session.closeConnection();
	session.heartbeat?.();
	session.outbox.stop();
}
