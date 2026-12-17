import { createHash } from "node:crypto";
import {
	appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, posix } from "node:path";
import type { Crate } from "./cargo";

const marker = ".rust-suite.json";
const reference = /^references\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.md$/;

export interface Skill extends Crate {
	skill: string;
	path: string;
}

function describe(root: string, crate: Crate): Skill {
	const { name, version, id } = crate;
	const simple = `rust-${name}-v${version.replace(/\./g, "-")}`;
	const skill = simple.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && /^\d+\.\d+\.\d+$/.test(version)
		? simple
		: `${simple.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 47).replace(/-$/, "")}-${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
	return { ...crate, skill, path: join(root, ".omp", "rust-skills", skill) };
}

function directory(path: string) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && !stat.isDirectory()) throw new Error(`Expected a real directory: ${path}`);
	return stat !== undefined;
}

function file(path: string) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && !stat.isFile()) throw new Error(`Expected a regular file: ${path}`);
	return stat;
}

function skillsPath(root: string) {
	const omp = join(root, ".omp");
	const path = join(omp, "rust-skills");
	if (directory(omp)) directory(path);
	return path;
}

function contents(dir: string) {
	const files = new Map<string, string>();
	function add(name: string) {
		const path = join(dir, name);
		if (!file(path)) throw new Error(`Missing bundle file: ${name}`);
		files.set(name, readFileSync(path, "utf8"));
	}
	for (const name of readdirSync(dir)) {
		if (name === marker) continue;
		if (name === "SKILL.md" || name === "llms.txt") add(name);
		else if (name === "references") {
			const refs = join(dir, name);
			directory(refs);
			for (const entry of readdirSync(refs)) {
				const relative = `references/${entry}`;
				if (!reference.test(relative)) throw new Error(`Unexpected reference: ${relative}`);
				add(relative);
			}
		} else throw new Error(`Unexpected file in ${dir}: ${name}`);
	}
	return files;
}

function preparedBundle(dir: string, target: Skill) {
	if (!directory(dir)) throw new Error(`Missing bundle directory: ${dir}`);
	const files = contents(dir);
	for (const name of ["SKILL.md", "llms.txt"]) {
		if (!files.get(name)?.trim()) throw new Error(`Missing or empty ${name}`);
	}
	const skill = files.get("SKILL.md")!;
	const header = /^---\r?\n([\s\S]+?)\r?\n---\r?\n/.exec(skill);
	const data: unknown = header && Bun.YAML.parse(header[1]);
	if (!data || typeof data !== "object" || !("name" in data) || data.name !== target.skill ||
		!("description" in data) || typeof data.description !== "string" || !data.description.trim()) {
		throw new Error(`Expected SKILL.md name ${target.skill} and a description`);
	}
	const body = skill.slice(header?.[0].length);
	if (!body.split(/[^A-Za-z0-9.+-]+/).some(word => word.replace(/^v|\.$/g, "") === target.version)) {
		throw new Error(`SKILL.md must identify ${target.version}`);
	}
	let linked = false;
	for (const [name, text] of files) {
		if (!text.trim()) throw new Error(`Empty bundle file: ${name}`);
		if (name === "llms.txt") continue;
		for (const link of text.matchAll(/\]\(([^)]+)\)/g)) {
			const path = link[1].split("#")[0];
			if (!path || /^https?:\/\//.test(path)) continue;
			const destination = posix.join(posix.dirname(name), path);
			if (posix.isAbsolute(path) || !files.has(destination)) throw new Error(`Invalid local reference: ${path}`);
			if (name === "SKILL.md" && reference.test(destination)) linked = true;
		}
	}
	if (!linked) throw new Error("Link SKILL.md to references/*.md");
	return files;
}

interface RecordOfSkill {
	target: Skill;
	hashes: Record<string, string>;
}

function owned(root: string, dir: string): RecordOfSkill | undefined {
	const path = join(dir, marker);
	if (!directory(dir) || !file(path)) return;
	const record = JSON.parse(readFileSync(path, "utf8"));
	const { name, version, source, manifest, hashes } = record;
	if (record.owner !== "rust-suite" || typeof name !== "string" || typeof version !== "string" ||
		typeof source !== "string" || typeof manifest !== "string" || !hashes || typeof hashes !== "object" ||
		!hashes["SKILL.md"] || !hashes["llms.txt"] || !Object.keys(hashes).some(key => reference.test(key)) ||
		Object.keys(hashes).some(key => key !== "SKILL.md" && key !== "llms.txt" && !reference.test(key))) {
		throw new Error(`Invalid ownership record: ${path}`);
	}
	const target = describe(root, { id: `${name}@${version}`, name, version, manifest, source });
	if (target.path !== dir) throw new Error(`Mismatched ownership record: ${path}`);
	return { target, hashes };
}

export function plan(root: string, crates: Crate[], force: boolean) {
	skillsPath(root);
	return crates.map(crate => {
		const target = describe(root, crate);
		const current = owned(root, target.path);
		if (!current && directory(target.path)) throw new Error(`Not a generated skill: ${target.path}`);
		if (current && (current.target.id !== target.id || current.target.source !== target.source)) {
			throw new Error(`Conflicting crate source: ${target.path}`);
		}
		const present = current && directory(join(target.path, "references")) &&
			Object.keys(current.hashes).every(name => file(join(target.path, name)));
		const action = !present ? "generate" : force ? "replace" : "skip";
		return { ...target, action };
	});
}

function ensureIgnore(root: string) {
	const path = join(root, ".gitignore");
	const stat = file(path);
	const text = stat ? readFileSync(path, "utf8") : "";
	const rule = "/.omp/rust-skills/";
	const git = Bun.which("git");
	if (git) {
		const check = Bun.spawnSync([git, "check-ignore", "--no-index", "-v", "-z", "--stdin"], {
			cwd: root, stdin: Buffer.from(".omp/rust-skills/\0"), stdout: "pipe", stderr: "pipe",
		});
		if (check.exitCode === 0) {
			const [source, , pattern] = check.stdout.toString().split("\0");
			if (!isAbsolute(source) && basename(source) === ".gitignore" && !pattern.startsWith("!")) return;
		}
	}
	if (text.trimEnd().endsWith(`\n${rule}`) || text.trim() === rule) return;
	if (stat && stat.nlink !== 1) throw new Error(`Refusing to modify linked file: ${path}`);
	appendFileSync(path, `${text && !text.endsWith("\n") ? "\n" : ""}${rule}\n`);
}

function remove({ target, hashes }: RecordOfSkill) {
	const files = contents(target.path);
	for (const [name, text] of files) {
		if (hashes[name] !== createHash("sha256").update(text).digest("hex")) {
			throw new Error(`Refusing to remove modified file: ${join(target.path, name)}`);
		}
	}
	for (const name of files.keys()) unlinkSync(join(target.path, name));
	const refs = join(target.path, "references");
	if (directory(refs)) rmdirSync(refs);
	unlinkSync(join(target.path, marker));
	rmdirSync(target.path);
}

export function publish(root: string, target: Skill, draft: string) {
	const files = preparedBundle(draft, target);
	ensureIgnore(root);
	const existing = owned(root, target.path);
	if (existing) remove(existing);
	mkdirSync(join(target.path, "references"), { recursive: true });
	const hashes: Record<string, string> = {};
	for (const [name, text] of files) {
		writeFileSync(join(target.path, name), text, { flag: "wx" });
		hashes[name] = createHash("sha256").update(text).digest("hex");
	}
	const { name, version, manifest, source } = target;
	writeFileSync(join(target.path, marker), JSON.stringify({ owner: "rust-suite", name, version, manifest, source, hashes }), { flag: "wx" });
}

export function inventory(root: string, ids: string[], confirm: boolean) {
	const path = skillsPath(root);
	const records = new Map<string, RecordOfSkill>();
	if (directory(path)) {
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			if (!entry.isDirectory() || !entry.name.startsWith("rust-")) continue;
			const record = owned(root, join(path, entry.name));
			if (record) records.set(record.target.id, record);
		}
	}
	const selected = ids.length ? [...new Set(ids)].map(id => {
		const record = records.get(id);
		if (!record) throw new Error(`Unknown generated crate version: ${id}`);
		return record;
	}) : [...records.values()];
	if (confirm) for (const record of selected) remove(record);
	return selected.map(record => record.target).sort((a, b) => a.id.localeCompare(b.id));
}
