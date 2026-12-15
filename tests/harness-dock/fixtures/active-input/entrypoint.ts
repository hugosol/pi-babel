import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ompAdapter, type OmpExtensionApi } from "../../../../adapters/omp";
import { piAdapter, type PiExtensionApi } from "../../../../adapters/pi";
import { defineExtension, defineImplementation } from "../../../../framework/interface";

const note = (event: string) => process.stderr.write(`dock-input:${event}\n`);

export default function probe(api: PiExtensionApi | OmpExtensionApi) {
	api.registerCommand("dock-effect", { description: "Detect accidental dispatch", handler: async () => { note("command"); } });
	const definition = defineExtension({ id: "dock-input", displayName: "Dock input" });
	const implementation = defineImplementation({
		create: () => ({}),
		subscriptions: [{ scope: "owner", events: {
			session_start: (_, delivery) => { void submit(delivery.session.sessionId); },
			round_end: () => { note("settled"); },
		} }],
	});
	const binding = process.env.DOCK_INPUT_HOST === "pi"
		? piAdapter(definition, { implementation })(api as PiExtensionApi)
		: ompAdapter(definition, { implementation })(api as OmpExtensionApi);

	// Only the dock releases submissions. No editor, RPC prompt or observation hook supplies text.
	async function submit(sessionId: string) {
		if (!binding.bound) throw new Error("Active input probe did not bind");
		const samples = JSON.parse(process.env.DOCK_INPUT_SAMPLES!) as string[];
		for (const [index, text] of samples.entries()) {
			const release = join(process.env.DOCK_INPUT_DIR!, `release-${index}`);
			// The release is written by a different process, outside this clock.
			while (!existsSync(release)) await delay(10, undefined, { ref: false });
			const result = await binding.submitText(sessionId, text, index === 1 && process.env.DOCK_INPUT_MODE === "steer" ? "steer" : undefined);
			note(`${index}:${result.status}`);
		}
	}
}
