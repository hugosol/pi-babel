export type ApprovalSource = "auto" | "manual";
export type Execution = { executionId: string; autoApproved: boolean; approvalSource: ApprovalSource | null };
export type Approval = { executionId: string; source: ApprovalSource };
export type OutputBinding = { id: string; path: string };

/** A recorded grant belongs to this execution, not to a particular revision of its files. */
export function approvalRequest(execution: Execution): Approval | undefined {
	if (execution.approvalSource !== null) return undefined;
	return { executionId: execution.executionId, source: execution.autoApproved ? "auto" : "manual" };
}

export function missingOutputs(outputs: readonly OutputBinding[], required: readonly string[]) {
	return required.filter(id => !outputs.some(output => output.id === id));
}

export class WorkflowRefusal extends Error {}

type ReportContract = { kind: "single"; required?: readonly string[] }
	| { kind: "node"; required: readonly string[]; candidates: OutputBinding[]; canComplete: boolean; script: boolean };

/** The Task host owns its frozen output list. Never infer it from the submitted files. */
export function reportOutputs(contract: ReportContract, files: OutputBinding[]): OutputBinding[] {
	const seen = new Set<string>();
	for (const { id } of files) {
		if (contract.required && !contract.required.includes(id)) throw new WorkflowRefusal(`report-output-unknown: ${id}`);
		if (seen.has(id)) throw new WorkflowRefusal(`report-output-duplicate: ${id}`);
		seen.add(id);
	}
	if (contract.kind === "node" && !contract.canComplete) return contract.candidates;
	if (contract.kind === "node" && !contract.script) {
		if (!files.length) return contract.candidates;
		const merged = new Map(contract.candidates.map(file => [file.id, file]));
		for (const file of files) merged.set(file.id, file);
		return [...merged.values()];
	}
	const missing = contract.required?.filter(id => !seen.has(id));
	if (missing?.length) throw new WorkflowRefusal(`missing-output: ${missing.join(", ")}`);
	return files;
}

/** Replay a matching receipt even after completion. A new submission must still be active. */
export async function submitReport<T>(state: { previous?: T } & ({ kind: "single" } | { kind: "node"; active: boolean }),
	save: () => Promise<T>, notify?: () => Promise<void>): Promise<T> {
	if (state.previous !== undefined) return state.previous;
	if (state.kind === "node" && !state.active) throw new WorkflowRefusal("Node execution is not active");
	const receipt = await save();
	if (notify) await notify();
	return receipt;
}

type ReadyReport = { canComplete: boolean; missing: readonly string[] };

/** The manager invokes this gate explicitly. A single delivery invokes it after saving. */
export function completeExecution(approval: ApprovalSource | null, latest: ReadyReport | undefined) {
	if (!approval || !latest?.canComplete) throw new WorkflowRefusal("Approved latest true report and reason required");
	if (latest.missing.length) throw new WorkflowRefusal(`node-outputs-incomplete: ${latest.missing.join(", ")}`);
	return { completed: true as const, approvalSource: approval };
}

type SingleDelivery<T> = {
	previous?: T;
	save: (executionId: string) => Promise<{ result: T; saved?: ReadyReport }>;
} & ({ kind: "map"; executionId: string } | { kind: "task"; execution: Execution; approve: (request: Approval) => Promise<T | undefined> });

/** Map approval is committed with the result. Task approval survives a later report failure. */
export function deliverOnce<T>(delivery: SingleDelivery<T>) {
	type Outcome = { result: T; completion?: { completed: true; approvalSource: ApprovalSource } };
	const previous = delivery.previous === undefined ? undefined : { result: delivery.previous };
	return submitReport<Outcome>({ kind: "single", previous }, async () => {
		const execution = delivery.kind === "task" ? delivery.execution
			: { executionId: delivery.executionId, autoApproved: true, approvalSource: null };
		const request = approvalRequest(execution);
		if (request && delivery.kind === "task") {
			const stopped = await delivery.approve(request);
			if (stopped !== undefined) return { result: stopped };
		}
		const receipt = await delivery.save(execution.executionId);
		if (!receipt.saved) return { result: receipt.result };
		return { result: receipt.result, completion: completeExecution(request?.source ?? execution.approvalSource, receipt.saved) };
	});
}
