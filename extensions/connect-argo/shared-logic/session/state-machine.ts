import type { SessionReports } from "../panel/heartbeat";

export type RoundEdge = "round_start" | "round_end";

/** Count every observed start, including one while the full report is in flight. */
export function applyRoundEdge(reports: SessionReports, edge: RoundEdge): void {
	if (edge === "round_start") {
		reports.roundSequence++;
		reports.state = "working";
	} else {
		if (reports.state === "awaiting-input") return;
		reports.state = "awaiting-input";
	}
	reports.publish();
}
