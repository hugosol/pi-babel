import { readdirSync } from "node:fs";
import { join } from "node:path";

interface Omp {
	getThinkingLevel(): string | undefined;
	on(event: "before_subagent_spawn", handler: (
		spawn: { agent: string; patterns: string[]; modelRole?: string },
		context: { model?: { provider: string; id: string } },
	) => { model: string } | undefined): void;
}

export default function inheritEffort(omp: Omp) {
	const roles = new Set(readdirSync(join(import.meta.dir, "agents")).filter(file => file.endsWith(".md")));
	omp.on("before_subagent_spawn", ({ agent, patterns, modelRole }, { model }) => {
		if (!roles.has(`${agent}.md`) || modelRole || patterns.length !== 1 || !model) return;
		// OMP inherits the active model but otherwise uses the configured default effort.
		const [selector] = patterns;
		if (selector !== `${model.provider}/${model.id}`) return;
		const level = omp.getThinkingLevel();
		if (level) return { model: `${selector}:${level}` };
	});
}
