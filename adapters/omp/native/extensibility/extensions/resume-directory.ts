import type { OmpExtensionApi, OmpSessionContext } from "./types";

// OMP adopts a live session header directory even past an explicit --cwd.
// Restore the launcher's choice on the local SDK session, never by moving or
// editing its journal. Only the initial managed main session owns this choice.
interface LocalSession {
	readonly sessionManager: OmpSessionContext["sessionManager"] & {
		setCwdWithoutRelocation(cwd: string): void;
		getCwd(): string;
	};
	readonly settings: { reloadForCwd(cwd: string): Promise<void> };
	refreshProjectScope(): Promise<void>;
	refreshSkillsAndCommands(): Promise<void>;
}

export function prepareResumeDirectory(pi: OmpExtensionApi, directory: string): () => boolean {
	let started = false;
	let prepared = false;
	pi.on("session_start", async (_event, ctx) => {
		if (started || ctx.agent.kind !== "main" || ctx.mode !== "tui") return;
		started = true;
		const sdk = pi.pi as typeof pi.pi & { AgentSession: new (...args: never[]) => LocalSession };
		const session = sdk.AgentRegistry?.global().get(ctx.agent.id)?.session;
		if (!(session instanceof sdk.AgentSession) || session.sessionManager !== ctx.sessionManager) {
			throw new Error("cannot bind the resumed OMP main session");
		}
		if (process.cwd() !== directory || session.sessionManager.getCwd() !== directory) {
			process.chdir(directory);
			session.sessionManager.setCwdWithoutRelocation(directory);
			await session.settings.reloadForCwd(directory);
			await session.refreshProjectScope();
			await session.refreshSkillsAndCommands();
		}
		prepared = true;
	});
	return () => prepared;
}
