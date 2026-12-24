/**
 * The session-state machine: the semantic edge that moves a session's value, and the one `state`
 * report a real move makes.
 *
 * The vocabulary is `./session-state`'s. What lives here is when the value moves. Two edges move
 * it, and they are the framework's own semantic round axis rather than any harness's event:
 * `round_start` is the agent taking up a prompt, `round_end` is that round reaching quiescence —
 * whether it ended on an ordinary answer, an error or an abort. `idle` is not a destination of
 * any edge: it is the fact a session is armed with, asked once of `canAcceptInput()` by the arm
 * path, so an armed session moves only between 工作中 and 等待用户输入.
 *
 * Every observed start advances the sequence, even when the initial reading was working.
 * Repeated ends remain silent. Heartbeats carry both facts if a state push was lost.
 *
 * A report leaves through the owner's own outbound queue and never around it, so a `state` keeps
 * its order against the heartbeats beside it. An owner with no record — a session that never
 * armed, or one that has already stopped — has nothing to report, which is what keeps an
 * unarmed session silent without any caller having to ask whether it is armed.
 *
 * Nothing here names a harness or a native event: an edge arrives as the framework's
 * semantic kind, and the two facts a report needs — the real session id and the queue — are read
 * from the extension's own record.
 */
import type { OwnerReference } from "../../../../framework/interface/state";
import type { SessionState } from "./session-state";
import type { ArgoSession } from "./session";

/** The semantic round edges that move an armed session's state. */
export type RoundEdge = "round_start" | "round_end";

/**
 * Report one owner's state now: enqueue the `state` event on the owner's own queue, in order
 * with everything else that owner is sending.
 *
 * The caller decides *whether* the value is worth reporting (arm always is, a round edge only
 * when it moved); this member only carries it to the panel.
 */
export function reportState(session: ArgoSession, value: SessionState): void {
	session.outbox.enqueue({ agentId: session.connection.agentId, kind: "state", data: { value, roundSequence: session.roundSequence } });
}

/**
 * Apply one semantic round edge for one owner: move the record, and report the move when there
 * is one.
 *
 * The owner check restates the framework's own scope, exactly as the command gate does: only a
 * session that *is* its own owner holds a record of its own, so a subagent's round edge — whose
 * owner resolves to the main session it follows, or to nothing at all — never reaches another
 * session's record or queue on its own account.
 */
export function applyRoundEdge(session: ArgoSession | undefined, owner: OwnerReference, edge: RoundEdge): void {
	if (owner.kind !== "owner" || session?.ownerKey !== owner.key || session.connection.signal.aborted) return;
	// Taking up input is 工作中; reaching quiescence is 等待用户输入 whatever ended the round —
	// an ordinary answer, an error or an abort all leave the agent waiting for the operator.
	const value: SessionState = edge === "round_start" ? "working" : "awaiting-input";
	if (edge === "round_start") session.roundSequence++;
	else if (value === session.state) return;
	session.state = value;
	reportState(session, value);
}
