import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ProjectTarget } from "../../rust-suite/project";

const cli = resolve(import.meta.dir, "../../rust-suite/project.ts");
const temporary: string[] = [];

afterEach(() => {
	for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

function crate(dir: string, name: string, version: string, deps = "") {
	write(join(dir, "Cargo.toml"), `[package]\nname="${name}"\nversion="${version}"\nedition="2021"\n${deps}`);
	write(join(dir, "src/lib.rs"), "pub fn example() {}\n");
	return dir;
}

function fixture() {
	const base = mkdtempSync(join(tmpdir(), "rust project "));
	temporary.push(base);
	const env = {
		...process.env, CARGO_HOME: join(base, "cargo"), CARGO_NET_OFFLINE: "true", RUSTUP_AUTO_INSTALL: "0",
		GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "empty.gitconfig"),
	};
	function run(cwd: string, ...cmd: string[]) {
		const child = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
		if (child.exitCode !== 0) throw new Error(`${cmd.join(" ")}\n${child.stderr.toString()}`);
		return child.stdout.toString();
	}
	function project(cwd: string, ...args: string[]): ProjectTarget[] {
		return JSON.parse(run(cwd, process.execPath, cli, ...args)).targets;
	}
	function rejected(cwd: string, ...args: string[]) {
		const result = Bun.spawnSync([process.execPath, cli, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
		expect(result.exitCode).not.toBe(0);
		return result.stderr.toString();
	}
	function bundle(target: ProjectTarget, api: string) {
		const dir = join(base, "drafts", target.skill);
		write(join(dir, "SKILL.md"), `---\nname: ${target.skill}\ndescription: Local ${target.name} API\n---\n# ${target.name} ${target.version}\nCall ${api} only once. [API](references/api.md)\n`);
		write(join(dir, "llms.txt"), `# ${target.name} ${target.version}\nSource: ${target.source}\n${api}`);
		write(join(dir, "references/api.md"), `${api} returns a Result`);
		return dir;
	}
	const root = join(base, "project");
	const old = crate(join(base, "old"), "axum", "0.7.9", '[dependencies]\nindirect={path="../indirect"}');
	crate(join(base, "indirect"), "indirect", "1.0.0");
	crate(join(base, "new"), "axum", "0.8.1");
	crate(join(base, "builder"), "builder", "2.0.0");
	crate(join(base, "test"), "test-kit", "3.0.0");
	write(join(root, "Cargo.toml"), '[workspace]\nmembers=["api", "web"]\nresolver="2"\n');
	const api = crate(join(root, "api"), "api", "1.0.0", `[dependencies]
legacy-http={package="axum",path="../../old"}
[dev-dependencies]
test-kit={path="../../test"}
[build-dependencies]
builder={path="../../builder"}`);
	const web = crate(join(root, "web"), "web", "1.0.0", '[dependencies]\naxum={path="../../new"}');
	run(root, "cargo", "generate-lockfile", "--offline");
	return { root, api, web, old, base, run, project, rejected, bundle };
}

test("workspace plan includes direct normal and dev packages, preserves both versions and resolves member aliases", () => {
	const { root, api, web, old, project, rejected } = fixture();
	const targets = project(web, "plan");
	expect(targets.map(t => t.id)).toEqual(["axum@0.7.9", "axum@0.8.1", "test-kit@3.0.0"]);
	expect(project(root, "plan", "legacy-http", "test-kit").map(t => t.id)).toEqual(["axum@0.7.9", "test-kit@3.0.0"]);
	expect(project(join(api, "src"), "lookup", "legacy-http")).toMatchObject([{
		name: "axum", version: "0.7.9", source: old, manifest: join(old, "Cargo.toml"), action: "generate",
		path: join(root, ".omp/rust-skills/rust-axum-v0-7-9"),
	}]);
	expect(project(web, "lookup", "axum").map(t => t.id)).toEqual(["axum@0.8.1"]);
	expect(rejected(api, "lookup", "axum@0.8.1")).toContain("axum@0.8.1");
	expect(rejected(root, "lookup", "axum")).toContain("0.7.9");
	expect(existsSync(join(root, ".omp"))).toBe(false);
});

test("lookup refuses missing resolution without creating a lock or guessing a version", () => {
	const { root, api, rejected } = fixture();
	const lock = join(root, "Cargo.lock");
	rmSync(lock);
	expect(rejected(api, "lookup", "axum")).toContain("Cargo.lock");
	expect(existsSync(lock)).toBe(false);
});

test("publishing respects skip and force, repairs missing references and keeps the other version usable", () => {
	const { root, api, web, project, rejected, bundle } = fixture();
	const [old, modern] = project(root, "plan", "axum");
	project(api, "publish", old.id, bundle(old, "old_api()"));
	expect(project(web, "plan", "axum").map(t => t.action)).toEqual(["skip", "generate"]);
	project(web, "publish", modern.id, bundle(modern, "new_api()"));
	const draft = bundle(old, "changed_api()");
	project(api, "publish", old.id, draft);
	const oldRef = join(old.path, "references/api.md");
	expect(readFileSync(oldRef, "utf8")).toContain("old_api()");
	expect(project(root, "plan", old.id, "--force").map(t => t.action)).toEqual(["replace"]);
	rmSync(oldRef);
	expect(project(api, "lookup", "axum")[0].action).toBe("generate");
	write(join(draft, "llms.txt"), " ");
	expect(rejected(api, "publish", old.id, draft, "--force")).toContain("llms.txt");
	expect(readFileSync(join(old.path, "SKILL.md"), "utf8")).toContain("old_api()");
	project(api, "publish", old.id, bundle(old, "changed_api()"), "--force");
	const [match] = project(api, "lookup", "axum");
	expect(readFileSync(join(match.path, "references/api.md"), "utf8")).toContain("changed_api()");
	expect(readFileSync(join(modern.path, "llms.txt"), "utf8")).toContain("new_api()");
});

test("local source needs no online resolution and publishes only to the requesting independent project", () => {
	const { base, root, project, bundle } = fixture();
	const standalone = crate(join(base, "standalone"), "app", "0.1.0");
	const source = crate(join(base, "private source"), "axum", "0.7.9", '[dependencies]\nnot_cached="99"');
	write(join(source, "src/lib.rs"), "pub fn local_marker() {}\n");
	const [local] = project(standalone, "plan", "--from-source", source);
	expect(local).toMatchObject({ id: "axum@0.7.9", source, manifest: join(source, "Cargo.toml") });
	const sourceText = readFileSync(join(local.source, "src/lib.rs"), "utf8");
	project(standalone, "publish", local.id, bundle(local, sourceText), "--from-source", local.manifest);
	expect(readFileSync(join(standalone, ".omp/rust-skills", local.skill, "SKILL.md"), "utf8")).toContain("local_marker");
	expect(existsSync(join(source, "Cargo.lock"))).toBe(false);
	expect(project(root, "list")).toEqual([]);
	project(root, "clean", "--all", "--confirm");
	expect(project(standalone, "list").map(t => t.id)).toEqual([local.id]);
});

test("clean previews selected owned versions, requires exact IDs and never claims handwritten skills", () => {
	const { root, api, project, rejected, bundle } = fixture();
	const [one, two, unowned] = project(root, "plan");
	for (const target of [one, two]) project(root, "publish", target.id, bundle(target, target.version));
	const handwritten = join(unowned.path, "SKILL.md");
	write(handwritten, "keep my notes");
	expect(rejected(root, "publish", unowned.id, bundle(unowned, "test()"), "--force")).toContain(unowned.skill);
	expect(project(api, "clean", one.id).map(t => t.id)).toEqual([one.id]);
	expect(rejected(root, "clean", "axum", "--confirm")).toContain("axum");
	expect(rejected(root, "clean", one.id, "../../other", "--confirm")).toContain("../../other");
	expect(project(root, "list").map(t => t.id)).toEqual([one.id, two.id]);
	project(api, "clean", one.id, "--confirm");
	expect(existsSync(one.path)).toBe(false);
	expect(readFileSync(join(two.path, "SKILL.md"), "utf8")).toContain("0.8.1");
	project(root, "clean", "--all", "--confirm");
	expect(existsSync(two.path)).toBe(false);
	expect(readFileSync(handwritten, "utf8")).toBe("keep my notes");
});

test("an owned directory is not permission to delete files written by hand", () => {
	const { root, project, rejected, bundle } = fixture();
	const [target] = project(root, "plan");
	const draft = bundle(target, "safe_api()");
	project(root, "publish", target.id, draft);
	const note = join(target.path, "references/notes.md");
	write(note, "my notes");
	expect(rejected(root, "clean", target.id, "--confirm")).toContain("notes.md");
	expect(readFileSync(note, "utf8")).toBe("my notes");
	rmSync(note);
	const skill = join(target.path, "SKILL.md");
	write(skill, "edited by hand");
	expect(rejected(root, "publish", target.id, draft, "--force")).toContain("SKILL.md");
	expect(readFileSync(skill, "utf8")).toBe("edited by hand");
});

test("publication rejects junctions, broken local links and paths outside the bundle", () => {
	const { root, base, project, rejected, bundle } = fixture();
	const [target] = project(root, "plan");
	const draft = bundle(target, "x()");
	const other = join(base, "other");
	mkdirSync(other);
	symlinkSync(other, join(root, ".omp"), "junction");
	expect(rejected(root, "publish", target.id, draft)).toContain(".omp");
	expect(existsSync(join(other, "rust-skills"))).toBe(false);
	rmSync(join(root, ".omp"));
	for (const bad of ["references/missing.md", "references/../../other/file.md"]) {
		const skill = join(draft, "SKILL.md");
		write(skill, readFileSync(skill, "utf8").replace("references/api.md", bad));
		expect(rejected(root, "publish", target.id, draft)).toContain(bad);
		bundle(target, "x()");
	}
	write(join(draft, "references/api.md"), "[private](../../secret.md)");
	expect(rejected(root, "publish", target.id, draft)).toContain("../../secret.md");
	rmSync(join(draft, "references"), { recursive: true });
	symlinkSync(other, join(draft, "references"), "junction");
	write(join(other, "api.md"), "private");
	expect(rejected(root, "publish", target.id, draft)).toContain("references");
	expect(existsSync(target.path)).toBe(false);
});

test("a private Git exclude never substitutes for a reusable project ignore rule", () => {
	const { base, root, run, project, bundle } = fixture();
	run(root, "git", "init", "-q");
	write(join(root, ".git/info/exclude"), "/.omp/\n");
	const ignore = join(root, ".gitignore");
	write(ignore, "target/");
	const [target] = project(root, "plan");
	const draft = bundle(target, "api()");
	project(root, "publish", target.id, draft);
	project(root, "publish", target.id, draft, "--force");
	expect(readFileSync(ignore, "utf8")).toBe("target/\n/.omp/rust-skills/\n");
	const relative = `.omp/rust-skills/${target.skill}/SKILL.md`;
	run(root, "git", "check-ignore", relative);
	run(root, "git", "add", ".gitignore");
	const checkout = join(base, "another checkout");
	run(base, "git", "init", "-q", checkout);
	run(root, "git", "checkout-index", "--all", `--prefix=${checkout.replace(/\\/g, "/")}/`);
	expect(existsSync(join(checkout, relative))).toBe(false);
	run(checkout, "git", "check-ignore", relative);
});

test.each([".omp/", "/.omp/rust-skills/*"])("an existing shared ignore pattern %s is effective without rewriting it", pattern => {
	const { root, run, project, bundle } = fixture();
	run(root, "git", "init", "-q");
	const ignore = join(root, ".gitignore");
	write(ignore, `# repository settings\n${pattern}\n`);
	const [target] = project(root, "plan");
	project(root, "publish", target.id, bundle(target, "api()"));
	expect(readFileSync(ignore, "utf8")).toBe(`# repository settings\n${pattern}\n`);
	run(root, "git", "check-ignore", `.omp/rust-skills/${target.skill}/SKILL.md`);
});
