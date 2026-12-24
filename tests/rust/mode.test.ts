import { expect, test } from "bun:test";
import { join } from "node:path";
import type { OmpExtensionFactory, OmpRunInitiationHandler, OmpSessionEntry } from "../../adapters/omp";
import { ompDouble } from "../connect-argo/support/omp-double";

const generated = join(import.meta.dir, "../../rust-suite/generated");

let processId = 0;
async function start(sessionId: string, branch: OmpSessionEntry[] = []) {
	// A fresh entry module gets its own Framework process-start policy and State store.
	const { default: rust }: { default: OmpExtensionFactory } = await import(`../../rust-suite/omp.ts?process=${++processId}`);
	const host = ompDouble();
	const messages: string[] = [];
	let beforeStart: OmpRunInitiationHandler;
	const result = rust({
		...host.api,
		on(event: never, handler: never) {
			if (event === "before_agent_start") beforeStart = handler;
			else host.api.on(event, handler);
		},
		async sendUserMessage(text) { messages.push(text); },
	});
	expect(result.bound).toBe(true);
	const ctx = host.context({ sessionId, cwd: import.meta.dir });
	const session = { ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: () => branch } };
	host.startSession(session);
	return {
		host, messages,
		marker: () => host.widgets[host.widgets.length - 1],
		command: (text: string) => host.submit(text, session),
		async prompt(prompt: string) {
			return (await beforeStart({ type: "before_agent_start", prompt }, session))?.message;
		},
		close() {
			host.shutdown(session);
			return host.appended.map(entry => ({ type: "custom", ...entry }));
		},
	};
}

test("a clean main session shows one Rust mode line and routes only the current matching input", async () => {
	const h = await start("routing");
	try {
		expect(h.marker()).toMatchObject({ placement: "aboveEditor", lines: [expect.stringContaining("Rust mode")] });
		expect(h.host.notifications).toEqual([]);
		for (const input of ["E0382", "HOW TO USE TOKIO", "今天天气怎么样", "foo.rs"]) {
			const message = await h.prompt(input);
			expect(message).toMatchObject({ display: false, attribution: "agent" });
			expect(message?.content).toContain(join(generated, "skills/rust-router/SKILL.md"));
			expect(await h.prompt("明天几点开会")).toBeUndefined();
		}
		expect(await h.prompt("foo.rss")).toBeUndefined();
		expect(h.messages).toEqual([]);
	} finally { h.close(); }
});

test("explicit skill creation reaches the sync workflow without the user having to name the command", async () => {
	const h = await start("creation");
	try {
		for (const input of ["Generate a skill for my_dependency", "给 my_dependency 生成技能"]) {
			expect((await h.prompt(input))?.content).toContain(join(generated, "workflows/sync-crate-skills.md"));
		}
		expect(h.messages).toEqual([]);
	} finally { h.close(); }
});

test("turning Rust mode off preserves manual workflows, and both saved values survive rebinding", async () => {
	let h = await start("saved");
	try {
		await h.command("/rust-mode");
		expect(h.marker()?.lines).toBeUndefined();
		expect(await h.prompt("E0382")).toBeUndefined();
		await h.command("/docs tokio spawn");
		expect(h.messages).toEqual([expect.stringContaining(join(generated, "workflows/docs.md"))]);
		expect(await h.prompt("E0382")).toBeUndefined();
		h = await start("saved", h.close());
		expect(await h.prompt("E0382")).toBeUndefined();
		expect(h.marker()?.lines).toBeUndefined();
		await h.command("/rust-mode");
		expect(h.marker()?.lines).toEqual([expect.stringContaining("Rust mode")]);
		expect(h.messages).toEqual([]);
		h = await start("saved", h.close());
		expect((await h.prompt("E0382"))?.content).toContain(join(generated, "skills/rust-router/SKILL.md"));
		expect(h.marker()?.lines).toEqual([expect.stringContaining("Rust mode")]);
		expect(h.messages).toEqual([]);
	} finally { h.close(); }
});

test("each public workflow sends the selected guide and the user's unmodified arguments once", async () => {
	const h = await start("workflows");
	try {
		for (const [name, args] of [
			["skill-index", "m01"], ["guideline", "--clippy needless_borrow"], ["docs", "Tokio  spawn"],
			["crate-info", "axum 0.7"], ["rust-features", "1.83"], ["rust-review", "src/main.rs"],
			["unsafe-check", "src/lib.rs"], ["unsafe-review", ""], ["meta-parallel", "Web API 的 Send 约束"],
			["sync-crate-skills", String.raw`--from-source "C:\My Src\中文"`], ["sync-crate-skills", "--force tokio serde"],
			["update-crate-skill", "axum 0.7.9"], ["fix-skill-docs", "axum --check-only"], ["clean-crate-skills", "tokio"],
		]) {
			await h.command(`/${name} ${args}`);
			expect(h.messages).toEqual([expect.stringContaining(join(generated, "workflows", `${name}.md`))]);
			const request = h.messages.pop()!;
			expect(request).toContain(`Generated root: ${generated}`);
			if (args) expect(request).toContain(args);
			expect(await h.prompt(request)).toBeUndefined();
		}
	} finally { h.close(); }
});

test("audit defaults to security and rejects unsupported modes without submitting a request", async () => {
	const h = await start("audit");
	try {
		for (const mode of ["", "security", "safety", "concurrency", "full"]) {
			await h.command(`/audit ${mode}`);
			expect(h.messages).toEqual([expect.stringContaining(join(generated, "workflows/audit.md"))]);
			expect(h.messages.pop()).toContain(`Arguments: ${mode || "security"}`);
		}
		for (const invalid of ["safe", "safety extra"]) {
			await h.command(`/audit ${invalid}`);
			expect(h.host.notificationLevels[h.host.notificationLevels.length - 1]).toBe("error");
			expect(h.host.notifications[h.host.notifications.length - 1]).toContain("/audit");
		}
		expect(h.messages).toEqual([]);
	} finally { h.close(); }
});
