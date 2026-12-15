/** The Pi extension loader supplies its own SDK, not a separate installation. */
declare module "@earendil-works/pi-coding-agent" {
	export function parseFrontmatter(content: string): { body: string; frontmatter: Record<string, unknown> };
}
