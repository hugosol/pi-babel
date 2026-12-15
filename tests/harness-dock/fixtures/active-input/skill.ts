import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ompAdapter, type OmpExtensionApi } from "../../../../adapters/omp";
import { piAdapter, type PiExtensionApi } from "../../../../adapters/pi";
import { defineExtension, defineImplementation, type SkillInvocation } from "../../../../framework/interface";

export default function probe(api: PiExtensionApi | OmpExtensionApi) {
	api.registerCommand("dock-effect", { description: "Detect accidental dispatch", handler: async () => { process.stderr.write("dock-skill:command\n"); } });
	if (process.env.DOCK_INPUT_HOST === "omp") {
		(api as OmpExtensionApi).on("session_start", async (_, ctx) => {
			if (ctx.skills?.some(skill => skill.name === "dock-private")) {
				await (ctx as typeof ctx & { hideSkill(name: string): Promise<void> }).hideSkill("dock-private");
			}
		});
	}
	const definition = defineExtension({ id: "dock-skill", displayName: "Dock Skill" });
	const implementation = defineImplementation({
		create: () => ({}),
		subscriptions: [{ scope: "owner", events: {
			session_start: (_, delivery) => { void submit(delivery.session.sessionId); },
			round_end: () => { process.stderr.write("dock-skill:settled\n"); },
		} }],
	});
	const binding = process.env.DOCK_INPUT_HOST === "pi"
		? piAdapter(definition, { implementation })(api as PiExtensionApi)
		: ompAdapter(definition, { implementation })(api as OmpExtensionApi);

	async function submit(sessionId: string) {
		if (!binding.bound) throw new Error("Skill probe did not bind");
		const release = join(process.env.DOCK_INPUT_DIR!, "release");
		while (!existsSync(release)) await delay(10, undefined, { ref: false });
		const calls = JSON.parse(process.env.DOCK_SKILLS!) as SkillInvocation[];
		for (const [index, skill] of calls.entries()) {
			const result = await binding.submitSkill(sessionId, skill);
			process.stderr.write(`dock-skill:${index}:${result.status}:${result.status === "rejected" ? result.reason : ""}\n`);
		}
	}
}
