/** Owner-entry initialization is separate from process wiring, business activation, and disposal. */
import type { ExtensionImplementation, InitializationDelivery, StartupDelivery } from "../interface/details/implementation";
import type { SubagentIntegration } from "../interface/subagent";
import { initializationPolicy, type InitializationPolicy } from "../core/initialization-config";
import type { InitializationOutcome } from "../runtime/port";

type Release = () => void | Promise<void>;
type EntryDelivery = Omit<InitializationDelivery, "subagents" | "signal" | "onCleanup">;

interface Attempt {
	readonly controller: AbortController;
	readonly releases: Release[];
	closing?: Promise<void>;
}

const READY: InitializationOutcome = { status: "ready" };
const CANCELLED: InitializationOutcome = { status: "cancelled" };

type CompleteBudget = (outcome: InitializationOutcome) => void;
interface Entry {
	readonly delivery: EntryDelivery;
	attempt?: Attempt;
	pending?: Promise<InitializationOutcome>;
	outcome: InitializationOutcome | undefined;
	complete?: CompleteBudget;
}

interface LifecycleRecord {
	integration?: SubagentIntegration | Promise<SubagentIntegration>;
	entry?: Entry;
	lane: { work?: Promise<void> };
	servingOwnerKey?: string;
	cleanedUp: boolean;
}

const lifecycleRecords = new WeakMap<ExtensionImplementation, LifecycleRecord>();

function recordFor(implementation: ExtensionImplementation): LifecycleRecord {
	const existing = lifecycleRecords.get(implementation);
	if (existing !== undefined) return existing;
	const created: LifecycleRecord = { cleanedUp: false, lane: {} };
	lifecycleRecords.set(implementation, created);
	return created;
}

/**
 * The owner key of the session this implementation currently serves, or `undefined` when no owner
 * session has started it.
 *
 * It is the *current* owner, not the one that first initialized the instance: an ordinary session
 * switch ends the session being left as `transferred` and starts another under its own key while
 * this implementation keeps serving, so which session's end is the instance's disposal is a
 * question about the owner being served now.
 */
export function servingOwnerKeyOf(implementation: ExtensionImplementation): string | undefined {
	return lifecycleRecords.get(implementation)?.servingOwnerKey;
}

/**
 * Whether one implementation's cleanup has already run.
 *
 * A disposed implementation is spent: its timer is stopped and its connection is closed by the
 * extension's own cleanup, so a later binding must build a new one rather than hand the disposed
 * object to an extension that believes it is starting fresh.
 */
export function isImplementationDisposed(implementation: ExtensionImplementation): boolean {
	return lifecycleRecords.get(implementation)?.cleanedUp === true;
}

/**
 * Runs one implementation's startup activation, if it declared one.
 *
 * The framework has already applied the policy's effective choice to State — for a pure
 * declarative consumer that is the whole activation — and hands an external-effect consumer this
 * one delivery so its own business operation can begin. The call itself is outside every wait chain. An independently declared input readiness check can
 * wait for the business outcome, not for the startup callback. A synchronous throw and a rejected promise are
 * both reported once on the adapter's diagnostic channel.
 */
export function startupImplementation(
	extensionId: string,
	implementation: ExtensionImplementation,
	delivery: StartupDelivery,
	reportFailure: (message: string) => void,
): void {
	const startup = implementation.startup;
	if (startup === undefined) return;
	try {
		Promise.resolve(startup(delivery)).catch((error: unknown) => {
			const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
			reportFailure(`${extensionId}: startup activation failed: ${detail}`);
		});
	} catch (error) {
		const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
		reportFailure(`${extensionId}: startup activation failed: ${detail}`);
	}
}

function reportError(extensionId: string, operation: string, error: unknown, report: (message: string) => void): void {
	report(`${extensionId}: ${operation} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
}

function closeAttempt(attempt: Attempt | undefined, report: (error: unknown) => void): Promise<void> | undefined {
	if (attempt === undefined) return;
	attempt.controller.abort();
	while (attempt.releases.length > 0) releaseResource(attempt, attempt.releases.pop()!, report);
	return attempt.closing;
}

function releaseResource(attempt: Attempt, release: Release, report: (error: unknown) => void): void {
	const run = () => {
		try {
			return release()?.catch(report);
		} catch (error) {
			report(error);
		}
	};
	attempt.closing = attempt.closing === undefined ? run() : attempt.closing.then(run);
}

/** Leaves only the named entry; a transferred process implementation remains available. */
export function leaveInitialization(
	extensionId: string, implementation: ExtensionImplementation, ownerKey: string, reportFailure: (message: string) => void,
): void {
	const record = lifecycleRecords.get(implementation);
	const entry = record?.entry;
	if (record === undefined || entry === undefined || record.servingOwnerKey !== ownerKey) return;
	record.entry = undefined;
	entry.complete?.(CANCELLED);
	const closing = closeAttempt(entry.attempt, error => reportError(extensionId, "initialization cleanup", error, reportFailure));
	if (closing !== undefined) trackWork(record, record.lane.work?.then(() => closing) ?? closing);
}

function trackWork(record: LifecycleRecord, work: Promise<void>): void {
	const lane = record.lane;
	lane.work = work;
	void work.then(() => { if (lane.work === work) lane.work = undefined; });
}

/** A rebind after disposal still waits for the old instance's attempt and releases to finish. */
export function inheritInitializationLane(previous: ExtensionImplementation, next: ExtensionImplementation): void {
	recordFor(next).lane = recordFor(previous).lane;
}

/** Starts one lifecycle per owner entry; native subagent integration is process wiring. */
export function initializeImplementation(
	extensionId: string,
	implementation: ExtensionImplementation,
	delivery: EntryDelivery,
	reportFailure: (message: string) => void,
	integration?: () => SubagentIntegration | Promise<SubagentIntegration>,
): void {
	if (delivery.owner.kind !== "owner") return;
	const record = recordFor(implementation);
	if (record.entry !== undefined && record.servingOwnerKey === delivery.owner.key) return;
	if (record.servingOwnerKey !== undefined) leaveInitialization(extensionId, implementation, record.servingOwnerKey, reportFailure);
	record.servingOwnerKey = delivery.owner.key;
	const entry: Entry = { delivery, outcome: undefined };
	record.entry = entry;
	record.integration ??= integration?.() ?? { mode: "none" };
	startBudget(extensionId, implementation, record, entry, reportFailure);
}

function startBudget(
	extensionId: string,
	implementation: ExtensionImplementation,
	record: LifecycleRecord,
	entry: Entry,
	reportFailure: (message: string) => void,
): void {
	const initialize = implementation.initialize;
	const answer = record.integration!;
	if (initialize === undefined && !(answer instanceof Promise)) {
		entry.outcome = READY;
		return;
	}
	const cleanupFailure = (error: unknown) => reportError(extensionId, "initialization cleanup", error, reportFailure);
	let policy: InitializationPolicy;
	try {
		policy = initializationPolicy();
	} catch (error) {
		const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
		entry.outcome = { status: "failed", reason: "configuration", message };
		reportError(extensionId, "initialization", message, reportFailure);
		return;
	}
	const pending = Promise.withResolvers<InitializationOutcome>();
	entry.pending = pending.promise;
	entry.outcome = undefined;
	const deadline = performance.now() + policy.timeoutMs;
	let resume: (() => void) | undefined;
	let backoff: ReturnType<typeof setTimeout> | undefined;
	let attempt: Attempt | undefined;
	let finished = false;
	const complete: CompleteBudget = outcome => {
		if (finished) return;
		finished = true;
		clearTimeout(timer);
		clearTimeout(backoff);
		resume?.();
		entry.complete = undefined;
		entry.pending = undefined;
		entry.outcome = outcome;
		if (outcome.status !== "ready") closeAttempt(attempt, cleanupFailure);
		pending.resolve(outcome);
		if (outcome.status === "failed") reportError(extensionId, "initialization", outcome.message, reportFailure);
	};
	entry.complete = complete;
	const timeout: InitializationOutcome = { status: "failed", reason: "timeout", message: `total timeout after ${policy.timeoutMs} ms` };
	const timer = setTimeout(() => complete(timeout), policy.timeoutMs);
	const withinBudget = (): boolean => {
		if (!finished && performance.now() >= deadline) complete(timeout);
		return !finished;
	};
	const integrated = record.lane.work?.then(() => answer) ?? Promise.resolve(answer);
	const work = integrated.then(async subagents => {
		if (initialize === undefined) {
			if (withinBudget()) complete(READY);
			return;
		}
		const delivery = entry.delivery;
		for (let retries = 0; withinBudget(); retries++) {
			const current: Attempt = { controller: new AbortController(), releases: [] };
			attempt = entry.attempt = current;
			const { signal } = current.controller;
			try {
				await initialize({ ...delivery, subagents, signal, onCleanup: release => {
					if (signal.aborted) releaseResource(current, release, cleanupFailure);
					else current.releases.push(release);
				}, feedback: {
					notify: (level, message) => { if (!signal.aborted) delivery.feedback.notify(level, message); },
				} });
				if (withinBudget()) complete(READY);
				return;
			} catch (error) {
				await closeAttempt(current, cleanupFailure);
				if (!withinBudget()) return;
				if (retries === policy.maxRetries) {
					const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
					complete({ status: "failed", reason: "retries-exhausted", message: `retry limit exhausted (${detail})` });
					return;
				}
				const delay = Promise.withResolvers<void>();
				resume = delay.resolve;
				backoff = setTimeout(resume, policy.retryDelayMs);
				await delay.promise;
				resume = undefined;
			}
		}
	}).catch((error: unknown) => {
		if (!withinBudget()) return;
		const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
		complete({ status: "failed", reason: "configuration", message });
	}).then(() => attempt?.closing);
	trackWork(record, work);
}

/** Only the current owner's unfinished initialization can delay a run. */
export function initializationPending(implementation: ExtensionImplementation, ownerKey: string): Promise<InitializationOutcome> | undefined {
	const record = lifecycleRecords.get(implementation);
	return record?.servingOwnerKey === ownerKey ? record.entry?.pending : undefined;
}

export async function waitForInitialization(implementation: ExtensionImplementation, ownerKey: string): Promise<InitializationOutcome> {
	const record = lifecycleRecords.get(implementation);
	const entry = record?.entry;
	if (entry === undefined || record?.servingOwnerKey !== ownerKey) return CANCELLED;
	const outcome = entry.outcome ?? await entry.pending!;
	return record.entry === entry ? outcome : CANCELLED;
}

/** Starts a fresh budget only for a failed current entry. */
export function retryInitialization(
	extensionId: string, implementation: ExtensionImplementation, ownerKey: string, reportFailure: (message: string) => void,
	restartPending = false,
): Promise<InitializationOutcome> {
	const record = lifecycleRecords.get(implementation);
	const entry = record?.entry;
	if (record !== undefined && entry !== undefined && record.servingOwnerKey === ownerKey &&
		(entry.outcome?.status === "failed" || (restartPending && entry.pending !== undefined))) {
		entry.complete?.(CANCELLED);
		startBudget(extensionId, implementation, record, entry, reportFailure);
	}
	return waitForInitialization(implementation, ownerKey);
}

/**
 * Runs one implementation's cleanup at most once.
 *
 * Both failures are the implementation's own and neither is rethrown: a synchronous throw and a
 * rejected promise are each reported once. The closing harness does not wait for process cleanup;
 * a new binding waits for it before attempting initialization.
 */
export function cleanupImplementation(
	extensionId: string,
	implementation: ExtensionImplementation,
	reportFailure: (message: string) => void,
): void {
	const record = recordFor(implementation);
	if (record.cleanedUp) return;
	record.cleanedUp = true;
	if (record.servingOwnerKey !== undefined) leaveInitialization(extensionId, implementation, record.servingOwnerKey, reportFailure);

	const cleanup = implementation.cleanup;
	if (cleanup === undefined) return;
	try {
		const completed = cleanup();
		if (completed !== undefined) {
			const settled = completed.catch(error => reportError(extensionId, "cleanup", error, reportFailure));
			trackWork(record, record.lane.work?.then(() => settled) ?? settled);
		}
	} catch (error) {
		reportError(extensionId, "cleanup", error, reportFailure);
	}
}
