/**
 * Bare package supplied by OMP's extension loader from its own package scope.
 * Only the surface consumed by this repository is declared; this does not install a host
 * package or change the support baseline in framework/docs/harness-support.md.
 */
declare module "@oh-my-pi/pi-coding-agent" {
	export function parseSkillInvocation(text: string): { name: string; args: string; prompt: string } | undefined;
	export function buildSkillPromptMessage(
		skill: { name: string; filePath: string; baseDir: string }, input: { args: string }, invocation: "user",
	): Promise<{ message: string; details: { name: string; path: string; lineCount: number } }>;
}

declare module "@oh-my-pi/pi-utils" {
	export namespace logger {
		function debug(message: string, context?: Record<string, unknown>): void;
	}
}
