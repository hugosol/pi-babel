import type { ToolExecutionDelivery } from "../interface/tool";

type NativeConfirmation = (title: string, message: string, options: { readonly signal: AbortSignal }) => Promise<boolean>;

/** Wait for a literal native Yes or cancellation of the tool or business interaction. */
export function toolConfirmation(
	native: NativeConfirmation | undefined,
	toolSignal: AbortSignal | undefined,
	waiting?: (active: boolean, label: string) => void,
): NonNullable<ToolExecutionDelivery["confirm"]> {
	return ({ title, message, signal, notifyOnWait }) => {
		if (!native || toolSignal?.aborted || signal?.aborted) return Promise.resolve(false);
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const controller = new AbortController();
		let waitingNotified = false;
		const notify = (active: boolean) => {
			try { waiting?.(active, title); } catch { /* Attention cannot decide approval. */ }
		};
		const finish = (approved: boolean) => {
			if (controller.signal.aborted) return;
			toolSignal?.removeEventListener("abort", cancel);
			signal?.removeEventListener("abort", cancel);
			resolve(approved);
			controller.abort();
			if (waitingNotified) notify(false);
		};
		const cancel = () => finish(false);
		toolSignal?.addEventListener("abort", cancel, { once: true });
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			const answer = native(title, message, { signal: controller.signal });
			if (notifyOnWait && !controller.signal.aborted) {
				waitingNotified = true;
				notify(true);
			}
			Promise.resolve(answer).then(value => finish(value === true && !toolSignal?.aborted && !signal?.aborted), cancel);
		} catch {
			cancel();
		}
		return promise;
	};
}
