import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SkillInvocation } from "../../../../../framework/interface";
import type { PiExtensionApi, PiExtensionContext } from "./types";

/** Pi's slash expansion falls back to literal text on failure. Prepare its user
 * skill block from the registered source instead, with command expansion off. */
export async function preparePiSkill(pi: PiExtensionApi, ctx: PiExtensionContext, sessionId: string, input: SkillInvocation) {
	if (!pi.sendUserMessage || !pi.getCommands) return "Skill invocation is unavailable in this session.";
	const { name, args, instructions } = input;
	const source = () => pi.getCommands?.().find(command => command.source === "skill" && command.name === `skill:${name}`)?.sourceInfo.path;
	const path = source();
	if (!path) return "Skill not found in this session.";
	// Only Pi's loader supplies this package; other harnesses can load this adapter too.
	const { parseFrontmatter } = await import("@earendil-works/pi-coding-agent");
	const { body, frontmatter } = parseFrontmatter(await readFile(path, "utf8"));
	if (frontmatter["disable-model-invocation"] === true || frontmatter.hide === true) return "Skill is hidden in this session.";
	if (!body.trim() || (frontmatter.name !== undefined && frontmatter.name !== name)) return "Skill definition is unavailable.";
	const block = `<skill name="${name}" location="${path}">\nReferences are relative to ${dirname(path)}.\n\n${body.trim()}\n</skill>`;
	const prompt = [block, args, instructions].filter(Boolean).join("\n\n");
	return () => {
		if (ctx.sessionManager.getSessionId() !== sessionId || source() !== path) return false;
		pi.sendUserMessage!(prompt, { expandPromptTemplates: false, deliverAs: "followUp" });
		return true;
	};
}
