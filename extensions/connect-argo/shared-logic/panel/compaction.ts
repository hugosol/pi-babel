import { setImmediate as nextTask } from "node:timers/promises";
import type { InputSubmission } from "../../../../framework/interface";
import type { SessionReports } from "./heartbeat";

export type CompactResult = InputSubmission | { status: "unavailable"; reason: string };
export interface CompactBinding {
	check(): "changed" | "busy" | "pending" | "compacting" | undefined;
	compact(options: {
		mode?: "soft" | "snapcompact";
		onComplete(): void;
		onError(error: Error): void;
	}): void | Promise<void>;
}

const modes = { pi: ["default"], omp: ["soft", "snapcompact"] } as const;
const refusal = {
	changed: "The native session changed.",
	busy: "The session is busy.",
	pending: "The session has pending input.",
	compacting: "Compaction already in progress",
};

// Native exceptions can include prompts, configuration, paths or credentials.
function safeRefusal(error: unknown): string | undefined {
	if (!(error instanceof Error)) return;
	switch (error.message) {
		case "Nothing to compact (session too small)":
		case "Already compacted":
		case "No model selected":
		case "Compaction cancelled":
		case "Compaction already in progress":
			return error.message;
	}
	if (error.message.startsWith("snapcompact needs a vision-capable model")) return "snapcompact needs a vision-capable model";
}

/** A callback belongs to its original report stream and only to the call that installed it. */
export class Compaction {
	#active: { started: boolean } | undefined;
	sequence = 0;

	constructor(private readonly reports: SessionReports) {}

	get modes(): readonly string[] {
		const { facts } = this.reports;
		return facts.compact ? modes[facts.harness] : [];
	}

	get status() { return this.#active?.started ? "compacting" : "idle"; }

	started(): void {
		const pass = this.#active ??= { started: false };
		if (pass.started) return;
		pass.started = true;
		this.reports.publish();
	}

	// Pi emits the terminal event before the callback. OMP commits the entry before
	// the call or automatic pass has finished, so let that owner release its lock.
	committed(): void {
		if (this.reports.facts.harness === "omp" && this.#active) return;
		this.ended();
	}

	ended(): void {
		this.#active = undefined;
		this.sequence++;
		this.reports.publish();
	}

	async submit(mode: unknown): Promise<CompactResult> {
		const { compact, harness } = this.reports.facts;
		if (!compact) return { status: "unavailable", reason: "Native compaction is unavailable." };
		if ((mode !== "soft" && mode !== "snapcompact" && mode !== "default") || !this.modes.includes(mode)) {
			return { status: "rejected", reason: "Invalid compaction mode." };
		}
		if (this.#active) return { status: "rejected", reason: refusal.compacting };
		if (this.reports.state === "working") return { status: "rejected", reason: refusal.busy };
		try {
			const reason = compact.check();
			if (reason) return { status: "rejected", reason: refusal[reason] };
		} catch {
			return { status: "unavailable", reason: "Native session state is unavailable." };
		}
		// Pi can reject preparation before session_before_compact. Reserve the call without reporting a start.
		const call = { started: harness === "omp" };
		this.#active = call;
		if (call.started) this.reports.publish();
		const finish = () => { if (this.#active === call) this.ended(); };
		let failure: CompactResult | undefined;
		const failed = (error: unknown) => {
			const reason = safeRefusal(error);
			failure ??= reason ? { status: "rejected", reason } : { status: "unknown" };
			finish();
		};
		try {
			const result = compact.compact({
				...(mode === "default" ? {} : { mode }),
				onComplete: () => { if (harness === "pi") finish(); },
				onError: error => {
					failure = { status: "rejected", reason: safeRefusal(error) ?? "Native compaction was rejected." };
					if (harness === "pi") finish();
				},
			});
			// Pi returns void. OMP's Promise can settle without either callback.
			if (harness === "omp") void Promise.resolve(result).then(finish, failed);
		} catch (error) {
			failed(error);
		}
		// Let immediate rejections cross the host's async wrappers. Do not await compaction.
		await nextTask();
		return failure ?? { status: "submitted" };
	}
}
