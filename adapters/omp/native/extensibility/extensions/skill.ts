import type { OmpExtensionApi, OmpSessionContext } from "./types";

// OMP's sendUserMessage bypasses the interactive slash handler. Use its SDK for registered skills.
export async function prepareOmpSkill(pi: OmpExtensionApi, ctx: OmpSessionContext, sessionId: string, draft: string) {
	if (!pi.sendMessage || !ctx.skills || !ctx.isIdle) return "Skill invocation is unavailable in this session.";
	const { parseSkillInvocation, buildSkillPromptMessage } = await import("@oh-my-pi/pi-coding-agent");
	const input = parseSkillInvocation(draft);
	const skill = input && ctx.skills.find(item => item.name === input.name);
	if (!input || !skill) return undefined;
	const { message, details } = await buildSkillPromptMessage(skill, input, "user");
	return () => {
		if (ctx.sessionManager.getSessionId() !== sessionId) return false;
		const idle = ctx.isIdle!() && !ctx.hasPendingMessages?.();
		pi.sendMessage!({ customType: "skill-prompt", content: message, details, display: true, attribution: "user" },
			idle ? { triggerTurn: true } : { triggerTurn: true, deliverAs: "followUp" });
		return true;
	};
}
