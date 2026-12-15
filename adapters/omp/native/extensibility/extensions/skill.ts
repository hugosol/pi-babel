import type { SkillInvocation } from "../../../../../framework/interface";
import type { OmpExtensionApi, OmpSessionContext } from "./types";

// The SDK builds a prompt but cannot authorize user atoms. Never register a
// new model agent, enable a prelude or assert a secret grant on the user's behalf.
const needsAuthorization = /(?:^|\s)\^[^\s^]+|<(?:MDL|model|SEC)\s|\$\$(?:MDL|SEC)\d+\$\$|@s:|help:\/\/eval\/(?:computer|browser)\b/;

// OMP includes hidden skills in both skills and getCommands. Before the first
// input, hideSkill also rebuilds the session's public <skills> listing.
function listed(ctx: OmpSessionContext, name: string) {
	return ctx.getSystemPrompt?.().some(part => {
		const start = part.indexOf("<skills>");
		if (start < 0) return false;
		const end = part.indexOf("</skills>", start);
		const item = part.indexOf(`\n- ${name}:`, start);
		const custom = part.indexOf(`<skill name="${name}">`, start);
		return (item >= 0 && item < end) || (custom >= 0 && custom < end);
	});
}

export async function prepareOmpSkill(pi: OmpExtensionApi, ctx: OmpSessionContext, sessionId: string, input: SkillInvocation) {
	const { name, args, instructions } = input;
	if (!pi.sendMessage || !pi.getCommands || !ctx.skills || !ctx.isIdle || !ctx.getSystemPrompt) return "Skill invocation is unavailable in this session.";
	const selected = () => ctx.skills?.find(skill => skill.name === name);
	const skill = selected();
	if (!skill) return "Skill not found in this session.";
	const enabled = () => pi.getCommands!().some(command => command.source === "skill" && command.name === `skill:${name}` && command.path === skill.filePath);
	if (skill.hide || !listed(ctx, name)) return "Skill is hidden in this session.";
	if (!enabled()) return "Skill command is unavailable in this session.";
	// Only OMP's loader supplies this SDK; do not require it when loading under Pi.
	const { buildSkillPromptMessage } = await import("@oh-my-pi/pi-coding-agent");
	const { message, details } = await buildSkillPromptMessage(skill, { args }, "user");
	if (!details.lineCount || details.name !== name || details.path !== skill.filePath) return "Skill definition is unavailable.";
	const content = instructions ? `${message}\n\n${instructions}` : message;
	if (needsAuthorization.test(content)) return "Skill references require session authorization unavailable through this API.";
	return () => {
		const current = selected();
		if (ctx.sessionManager.getSessionId() !== sessionId || current?.filePath !== skill.filePath || current.hide || !listed(ctx, name) || !enabled()) return false;
		const idle = ctx.isIdle!() && !ctx.hasPendingMessages?.();
		pi.sendMessage!({ customType: "skill-prompt", content, details, display: true, attribution: "user" },
			idle ? { triggerTurn: true } : { triggerTurn: true, deliverAs: "followUp" });
		return true;
	};
}
