import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CapturedRequest, type ControlledSession, customMessages, spawnedSessionFiles } from ".";
import { providerMessages } from "../workflow-agent/support/prompt-dock";
import { generated, lastTool, read, rustModeMarker, tool, watchCargo, withRustDock } from "./support/rust-dock";

const guidance = "Rust mode routing.";
const ownerQuestion = "Who should own this data, and for how long?";
const route = join(generated, "skills/rust-router/SKILL.md");

async function contributions(session: ControlledSession) {
	const { data } = await session.request({ type: "get_state" });
	if (!data || typeof data !== "object" || !("sessionFile" in data) || typeof data.sessionFile !== "string" || !existsSync(data.sessionFile)) return [];
	const { entries, unparsed } = session.sessionLog(data.sessionFile);
	expect(unparsed).toEqual([]);
	return customMessages(entries, "rust-mode:router");
}

test("Rust P3–P8: matching adds one fresh instruction, off retains manual commands and both saved states resume", async () => {
	await withRustDock("routing", async dock => {
		const { workDir } = dock.root;
		const expectNoCargo = watchCargo(dock);
		writeFileSync(join(workDir, "Cargo.toml"), '[package]\nname="dock"\nversion="1.0.0"\n[dependencies]\nunsynced="1.0"\n');
		mkdirSync(join(workDir, "src"));
		writeFileSync(join(workDir, "src/lib.rs"), "");
		async function match(session: ControlledSession, input: string, added: boolean) {
			const history = await contributions(session);
			const turn = await dock.turn(session, input);
			expect(turn).toHaveLength(1);
			const [request] = turn;
			const next = await contributions(session);
			expect(next.slice(0, history.length)).toEqual(history);
			expect(next).toHaveLength(history.length + Number(added));
			if (added) expect(next[next.length - 1]).toMatchObject({ display: false, content: expect.stringContaining(route) });
			expect(request.raw.split(guidance).length - 1).toBe(next.length);
			expect(request.raw).not.toContain(rustModeMarker);
			const expected = input.startsWith("/") ? input.slice(input.indexOf(" ") + 1) : input;
			expect(providerMessages(request).some(m => m.role === "user" && m.content.includes(expected))).toBe(true);
			return request;
		}
		async function toggle(session: ControlledSession, enabled: boolean) {
			const before = session.frames().length;
			const requests = dock.requests().length;
			expect(await session.prompt("/rust-mode")).toMatchObject({ agentInvoked: false, status: "completed" });
			const frames = session.frames().slice(before);
			expect(frames.filter(f => f.method === "notify").map(f => f.message)).toEqual([`Rust mode ${enabled ? "enabled" : "disabled"}`]);
			expect(frames.some(f => f.type === "tool_execution_start")).toBe(false);
			expect(dock.requests()).toHaveLength(requests);
		}
		const first = await dock.open();
		await match(first, "E0382", true);
		await match(first, "HOW TO USE TOKIO", true);
		await match(first, "今天天气怎么样", true);
		await match(first, "明天几点开会", false);
		await toggle(first, false);
		await match(first, "E0382", false);
		const skill = await match(first, "/skill:m01-ownership Manual ownership check", false);
		expect(skill.raw).toContain(ownerQuestion);
		const docs = await match(first, "/docs tokio spawn", false);
		expect(docs.raw).toContain("Rust Suite workflow: /docs");
		expect(docs.raw).toContain("Arguments: tokio spawn");
		await match(first, "E0382", false);
		const disabled = await dock.close(first);

		const second = await dock.open();
		await toggle(second, false);
		await toggle(second, true);
		await match(second, "E0382", true);
		const enabled = await dock.close(second);
		expect(enabled).not.toBe(disabled);
		for (const file of [disabled, enabled]) {
			const resumed = await dock.open({ resume: file });
			const current = await match(resumed, "E0382", file === enabled);
			expect(current.raw.includes("HOW TO USE TOKIO")).toBe(file === disabled);
			expect(await dock.close(resumed)).toBe(file);
		}
		for (const file of ["Cargo.lock", "target", ".omp/rust-skills", ".gitignore"]) expect(existsSync(join(workDir, file))).toBe(false);
		expectNoCargo();
	});
}, 90_000);

const layers = ["layer1-analyzer", "layer2-analyzer", "layer3-analyzer"];

test("Rust P11/P12: native analyzers overlap and return to the parent; analysis and research inherit model and effort", async () => {
	await withRustDock("delegation", async dock => {
		for (const [command, args, roles, model, effort] of [
			["meta-parallel", "Web API Send error", layers, "viewed-model-b", "high"],
			["docs", "tokio spawn", ["docs-researcher"], "viewed-model-a", "low"],
		] as const) {
			const session = await dock.open({ model, effort });
			const ordinary = await dock.turn(session, "E0382");
			expect(ordinary).toHaveLength(1);
			expect(ordinary[0].raw).toContain(guidance);
			expect(spawnedSessionFiles(session.sessionLog().file)).toEqual([]);
			const tasks = roles.map((agent, i) => ({ name: `Proof${i}`, agent, task: `Analyze case ${i}: ${args}`, solutionSpace: "Report one finding." }));
			const arrivals = new Map<string, number>();
			const together = Promise.withResolvers<void>();
			const releases: number[] = [];
			const workflow = join(generated, `workflows/${command}.md`);
			const results = roles.map((_, i) => `owned-result-${i}`);
			let requests: CapturedRequest[];
			try {
				requests = await dock.turn(session, `/${command} ${args}`, async request => {
					const messages = providerMessages(request);
					const last = messages[messages.length - 1];
					if (last.role === "user" && last.content.includes(`Rust Suite workflow: /${command}`)) return read(workflow);
					if (last.role === "tool" && messages.filter(m => m.role === "tool").length === 1) {
						return read(command === "meta-parallel" ? "skill://meta-cognition-parallel" : "skill://rust-learner");
					}
					if (last.role === "tool" && messages.filter(m => m.role === "tool").length === 2) {
						return tool("task", { context: `Generated root: ${generated}\nAnalyze the supplied question independently.`, tasks });
					}
					const index = tasks.findIndex(task => last.role === "user" && last.content.includes(task.task));
					if (index < 0) return { replyText: `Combined ${results.filter(value => last.content.includes(value)).join(" ")}` };
					arrivals.set(roles[index], performance.now());
					if (arrivals.size === roles.length) together.resolve();
					await together.promise;
					releases.push(performance.now());
					return { replyText: results[index] };
				});
			} finally { together.resolve(); }
			const expected = { model, reasoning_effort: effort };
			expect(requests[0].json).toMatchObject(expected);
			expect(requests[0].raw).toContain(`Arguments: ${args}`);
			expect(arrivals.size).toBe(roles.length);
			expect(Math.max(...arrivals.values())).toBeLessThanOrEqual(Math.min(...releases));
			const combined = lastTool(requests[requests.length - 1]);
			for (const [i, role] of roles.entries()) {
				const children = requests.filter(r => {
					const messages = providerMessages(r);
					const last = messages[messages.length - 1];
					return last.role === "user" && last.content.includes(tasks[i].task);
				});
				expect(children).toHaveLength(1);
				expect(children[0].json).toMatchObject(expected);
				expect(lastTool(requests[2])).toContain(role);
				expect(providerMessages(children[0]).some(m => m.role === "system" && m.content.includes(`# ${role}`))).toBe(true);
				expect(combined).toContain(`agent="${role}" status="completed"`);
				expect(combined).toContain(results[i]);
			}
			const file = await dock.close(session);
			expect(spawnedSessionFiles(file)).toHaveLength(roles.length);
			expect(readFileSync(file, "utf8")).toContain(`Combined ${results.join(" ")}`);
			dock.save(`${command}-overlap.json`, JSON.stringify({ arrivals: [...arrivals], releases }));
		}
	});
}, 60_000);

test("Rust P13: /skill-index can read the delivered index, ownership skill and its relative error examples", async () => {
	await withRustDock("index", async dock => {
		const session = await dock.open();
		const skills = [
			"m01-ownership", "m02-resource", "m03-mutability", "m04-zero-cost", "m05-type-driven", "m06-error-handling", "m07-concurrency",
			"m09-domain", "m10-performance", "m11-ecosystem", "m12-lifecycle", "m13-domain-error", "m14-mental-model", "m15-anti-pattern",
			"domain-fintech", "domain-web", "domain-cli", "domain-cloud-native", "domain-embedded", "domain-ml", "domain-iot", "unsafe-checker",
		];
		const paths = [join(generated, "workflows/skill-index.md"), join(generated, "index/skills-index.md"),
			...skills.map(name => `skill://${name}`), "skill://m01-ownership/patterns/common-errors.md"];
		const requests = await dock.turn(session, "/skill-index m01", (_, step) => step < paths.length ? read(paths[step]) : undefined);
		expect(requests[0].raw).toContain("Rust Suite workflow: /skill-index");
		expect(lastTool(requests[1])).toContain("m01");
		const index = lastTool(requests[2]);
		for (const [i, name] of skills.entries()) {
			expect(index).toContain(name);
			expect(lastTool(requests[i + 3])).toContain(join(generated, "skills", name, "SKILL.md"));
		}
		expect(lastTool(requests[3])).toContain(ownerQuestion);
		const examples = readFileSync(join(generated, "skills/m01-ownership/patterns/common-errors.md"), "utf8");
		expect(lastTool(requests[paths.length]).replace(/\r\n/g, "\n")).toContain(examples.replace(/\r\n/g, "\n").trim());
	});
}, 30_000);
