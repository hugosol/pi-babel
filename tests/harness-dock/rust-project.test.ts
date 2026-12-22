import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CaptureStep, ControlledSession } from ".";
import { providerMessages } from "../workflow-agent/support/prompt-dock";
import { generated, lastTool, read, tool, useInstalledCargo, withRustDock } from "./support/rust-dock";

function file(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

test("Rust P38–P40: native sync publishes a local skill, then the open session, new process, resume and member read its reference", async () => {
	await withRustDock("project", async dock => {
		const { workDir: root, path } = dock.root;
		const member = join(root, "app");
		const library = join(path, "ledger");
		const skill = "rust-ledger-v1-2-3";
		const published = join(root, ".omp/rust-skills", skill);
		const draft = join(path, "draft");
		const marker = "receipt_f26c";
		const signature = `pub fn ${marker}() -> u64`;
		const skillText = `---\nname: ${skill}\ndescription: Ledger API for this project\n---\n# ledger 1.2.3\nUse \`let receipt: u64 = ledger::${marker}();\` for the current receipt. This is not a unique ID generator. See the [receipt API](references/api.md).\n`;
		file(join(root, "Cargo.toml"), '[workspace]\nmembers=["app"]\nresolver="2"\n');
		file(join(member, "Cargo.toml"), '[package]\nname="app"\nversion="1.0.0"\nedition="2021"\n[dependencies]\nledger={path="../../ledger"}\n');
		file(join(member, "src/lib.rs"), "pub fn value() -> u64 { ledger::receipt_f26c() }");
		file(join(library, "Cargo.toml"), '[package]\nname="ledger"\nversion="1.2.3"\nedition="2021"\n');
		file(join(library, "src/lib.rs"), `/// Returns the current receipt number, which can repeat.\n${signature} { 7 }\n`);
		file(join(path, "other/.omp/rust-skills", skill, "SKILL.md"), skillText.replace("Ledger API", "OtherProjectDecoy"));
		file(join(path, "other/.omp/rust-skills", skill, "references/api.md"), "OtherProjectDecoy");
		useInstalledCargo(dock.env);
		const lock = Bun.spawnSync(["cargo", "generate-lockfile", "--offline"], { cwd: root, env: dock.env });
		expect(lock.exitCode, lock.stderr.toString()).toBe(0);

		function project(...args: string[]) {
			const command = [process.execPath, join(generated, "../project.ts"), ...args].map(value => `"${value.replace(/\\/g, "/")}"`).join(" ");
			return tool("bash", { i: "Resolving workspace skill", command });
		}
		const write = (name: string, content: string) => tool("write", { i: "Preparing local skill", path: join(draft, name), content });
		const run = (session: ControlledSession, prompt: string, steps: CaptureStep[]) => dock.turn(session, prompt, (_, index) => steps[index]);
		const session = await dock.open();
		const question = "How to use the ledger crate receipt API?";
		const before = await run(session, question, [read("skill://rust-router"), project("lookup", "ledger")]);
		expect(lastTool(before[1])).toContain("project.ts");
		expect(lastTool(before[2])).toContain('"action":"generate"');
		expect(existsSync(published)).toBe(false);
		const generation: CaptureStep[] = [
			read(join(generated, "workflows/sync-crate-skills.md")), project("plan", "--from-source", library),
			read(join(generated, "workflows/create-llms-from-source.md")), read(join(library, "src/lib.rs")),
			write("llms.txt", `# ledger 1.2.3\n${signature}\nThe current receipt number can repeat.\n`), read(join(generated, "workflows/create-skills-via-llms.md")),
			write("SKILL.md", skillText), write("references/api.md", `${signature} returns the current receipt number, which can repeat.\n`),
			project("publish", "ledger@1.2.3", draft, "--from-source", library),
		];
		const sync = await run(session, "/sync-crate-skills --from-source ../ledger", generation);
		expect(sync[0].raw).toContain("Rust Suite workflow: /sync-crate-skills");
		expect(lastTool(sync[1])).toContain("--from-source");
		expect(lastTool(sync[2])).toContain(skill);
		expect(lastTool(sync[3])).toContain("llms.txt");
		expect(lastTool(sync[4])).toContain(signature);
		expect(lastTool(sync[6])).toContain("SKILL.md");
		expect(lastTool(sync[9])).toContain("ledger@1.2.3");
		expect(readFileSync(join(published, "SKILL.md"), "utf8")).toContain("ledger 1.2.3");
		for (const artifact of ["SKILL.md", "references/api.md", "llms.txt"]) {
			dock.save(artifact, readFileSync(join(published, artifact), "utf8"));
		}
		dock.save("Cargo.lock", readFileSync(join(root, "Cargo.lock"), "utf8"));
		dock.save("ledger.rs", readFileSync(join(library, "src/lib.rs"), "utf8"));

		async function lookup(current: ControlledSession) {
			const replies = await run(current, question, [read("skill://rust-router"), project("lookup", "ledger"),
				read(join(published, "SKILL.md")), read(join(published, "references/api.md"))]);
			expect(lastTool(replies[1])).toContain("lookup");
			expect(lastTool(replies[2])).toContain('"action":"skip"');
			expect(lastTool(replies[2])).toContain(JSON.stringify(published));
			expect(lastTool(replies[3])).toContain("references/api.md");
			expect(lastTool(replies[4])).toContain(signature);
		}
		await lookup(session);
		const resume = await dock.close(session);
		for (const file of [undefined, resume]) {
			const restarted = await dock.open({ resume: file });
			const replies = await run(restarted, `/skill:${skill} Which receipt API?`, [read(`skill://${skill}/references/api.md`)]);
			const invocation = providerMessages(replies[0]).find(m => m.role === "user" && m.content.includes("Which receipt API?"));
			expect(invocation?.content).toContain("[receipt API](references/api.md)");
			expect(invocation?.content).toContain(published);
			expect(lastTool(replies[1])).toContain(signature);
			expect(replies[1].raw).not.toContain("OtherProjectDecoy");
			await dock.close(restarted);
		}
		const fromMember = await dock.open({ cwd: member });
		expect(fromMember.argv).not.toContain(join(root, ".omp/rust-skills"));
		await lookup(fromMember);
		expect(existsSync(join(member, ".omp/rust-skills"))).toBe(false);
		await dock.close(fromMember);

		const standalone = join(path, "standalone");
		file(join(standalone, "Cargo.toml"), '[package]\nname="standalone"\nversion="1.0.0"\n');
		file(join(standalone, "src/lib.rs"), "");
		const explicit = await dock.open({ cwd: standalone });
		const created = await run(explicit, "给 ../ledger 的本地 Rust 源码生成技能", generation);
		expect(created[0].raw).toContain("Rust mode routing.");
		expect(lastTool(created[4])).toContain(signature);
		expect(lastTool(created[9])).toContain(JSON.stringify(standalone));
		expect(readFileSync(join(standalone, ".omp/rust-skills", skill, "references/api.md"), "utf8")).toContain(signature);
	});
}, 90_000);
