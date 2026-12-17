import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CaptureStep } from ".";
import { generated, lastTool, read, tool, useInstalledCargo, withRustDock } from "./support/rust-dock";

test("Rust P14–16: installed OMP resolves Rust relationships, runs Clippy and reads the FFI review checklist", async () => {
	await withRustDock("rust-tools", async dock => {
		useInstalledCargo(dock.env);
		const cwd = dock.root.workDir;
		mkdirSync(join(cwd, "src"));
		mkdirSync(join(cwd, "unit/src"), { recursive: true });
		writeFileSync(join(cwd, "Cargo.toml"), '[package]\nname="meter"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nunit={path="unit"}\n');
		writeFileSync(join(cwd, "unit/Cargo.toml"), '[package]\nname="unit"\nversion="0.2.0"\nedition="2021"\n');
		writeFileSync(join(cwd, "unit/src/lib.rs"), 'pub const SCALE: i32 = 2;\n');
		writeFileSync(join(cwd, "src/lib.rs"), `pub trait Reading { fn read(&self) -> i32; }
pub struct Gauge;
impl Reading for Gauge { fn read(&self) -> i32 { scale(7) } }
pub fn scale(value: i32) -> i32 { value * unit::SCALE }
pub fn check(flag: bool) -> bool { if flag { true } else { false } }
pub unsafe extern "C" fn inspect(ptr: *const i32) -> i32 { *ptr }
`);
		const session = await dock.open();
		async function exercise(input: string, actions: CaptureStep[]) {
			const requests = await dock.turn(session, input, (_, step) => actions[step]);
			expect(requests).toHaveLength(actions.length + 1);
			return requests.slice(1).map(lastTool);
		}
		const bash = (command: string) => tool("bash", { i: "Inspecting Rust project", command });
		const guide = (name: string) => read(join(generated, `workflows/${name}.md`));
		const [, guideline] = await exercise("/guideline naming", [guide("guideline"), read("skill://coding-guidelines")]);
		expect(guideline).toContain("https://rust-coding-guidelines.github.io/rust-coding-guidelines-zh/");
		expect(guideline).toContain("No `get_` prefix");
		const [review, lint] = await exercise("/rust-review src/lib.rs", [guide("rust-review"), bash("cargo clippy --offline --message-format=short")]);
		expect(review).toContain("cargo clippy");
		expect(lint).toMatch(/lib\.rs:5:.*(?:bool|if)/i);
		const [, def, refs, implementation, symbols, tree] = await exercise("Who calls scale and implements Reading in Rust?", [
			read("skill://rust-code-navigator"),
			bash("lsp definition --file src/lib.rs --line 3 --symbol scale"),
			bash("lsp references --file src/lib.rs --line 4 --symbol scale"),
			bash("lsp implementation --file src/lib.rs --line 1 --symbol Reading"),
			bash("lsp symbols --file src/lib.rs"),
			bash("cargo tree --offline --locked"),
		]);
		expect(def).toMatch(/lib\.rs:4\b/);
		expect(refs).toMatch(/lib\.rs:3\b/);
		expect(implementation).toMatch(/lib\.rs:3\b/);
		expect(symbols).toContain("Gauge");
		expect(tree).toMatch(/meter v0\.1\.0[\s\S]*unit v0\.2\.0/);
		const [, preview] = await exercise("Preview renaming scale to double_reading in Rust", [
			read("skill://rust-refactor-helper"),
			bash("lsp rename --file src/lib.rs --line 4 --symbol scale --new-name double_reading --no-apply"),
		]);
		expect(preview).toMatch(/src[\\/]lib\.rs: 2 edits\b/);
		expect(await Bun.file(join(cwd, "src/lib.rs")).text()).not.toContain("double_reading");
		for (const name of ["unsafe-check", "unsafe-review"]) {
			const [workflow, code, checklist] = await exercise(`/${name} src/lib.rs`, [
				guide(name), read("src/lib.rs:6"), read("skill://unsafe-checker/checklists/review-unsafe.md"),
			]);
			expect(workflow).toContain("unsafe-checker");
			expect(code).toContain("*const i32");
			expect(checklist).toContain("Is null checked before dereference?");
			expect(checklist).toContain("Is alignment verified or guaranteed by construction?");
		}
	}, { lsp: true });
}, 60_000);

test("Rust P23/P24: native local cache commands need no model request even with Rust mode off", async () => {
	await withRustDock("rust-local-cache", async dock => {
		const session = await dock.open();
		for (const command of ["/rust-mode", "/cache-status", "/cache-clean tokio", "/cache-clean", "/cache-clean --all"]) {
			const before = session.frames().length;
			expect(await session.prompt(command)).toMatchObject({ status: "completed", agentInvoked: false });
			const notifications = session.frames().slice(before).filter(f => f.method === "notify");
			expect(notifications.map(f => f.message)).toEqual([expect.stringContaining(command === "/rust-mode" ? "disabled" : command === "/cache-status" ? "Rust docs cache" : "Removed 0")]);
		}
		expect(dock.requests()).toEqual([]);
	});
}, 30_000);
