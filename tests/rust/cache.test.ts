import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const helper = new URL("../../rust-suite/cache.ts", import.meta.url);
const start = Date.UTC(2026, 0, 1);
const day = 86_400_000;
let home: string;
let now: number;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "rust-docs-"));
	now = start;
	writeFileSync(join(home, "clock.js"), `
		import { homedir } from "node:os";
		if (homedir() !== process.cwd()) throw new Error("Expected isolated home");
		Date.now = () => Number(process.env.TEST_TIME);
	`);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(args: string[], input = "", status = 0) {
	const result = spawnSync(process.execPath, ["--preload", join(home, "clock.js"), ...args], {
		cwd: home,
		env: { ...process.env, HOME: home, USERPROFILE: home, TEST_TIME: String(now) },
		input, encoding: "utf8", timeout: 5_000,
	});
	expect(result.status, result.error?.message ?? result.stderr).toBe(status);
	return status === 0 ? result.stdout : result.stderr;
}

function command(name: "cache-status" | "cache-clean", args = "") {
	return run(["-e", `import { cacheCommand } from ${JSON.stringify(helper.href)};
		console.log(await cacheCommand(${JSON.stringify(name)}, ${JSON.stringify(args)}));`]);
}

type Key = readonly [source: string, crate: string, version: string, url: string];
const tokio: Key = ["docs.rs", "tokio", "1.42.0", "https://docs.rs/tokio/latest/tokio/task/fn.spawn.html"];
const signature = "pub fn spawn<F>(future: F) -> JoinHandle<F::Output>";

function write(key: Key, body: string, pageVersion = key[2]) {
	run([fileURLToPath(helper), "write", ...key, "200", pageVersion], body);
}

function read(key: Key, ...options: string[]) {
	return JSON.parse(run([fileURLToPath(helper), "read", ...key, ...options]));
}

test("independent sessions reuse only the requested document and exact version", () => {
	const older: Key = ["docs.rs", "tokio", "0.1.22", tokio[3]];
	const latest: Key = ["docs.rs", "tokio", "latest", tokio[3]];
	const otherItem: Key = ["docs.rs", "tokio", tokio[2], "https://docs.rs/tokio/latest/tokio/task/fn.yield_now.html"];
	expect(read(tokio).hit).toBe(false);
	write(tokio, signature);
	write(older, "pub fn spawn<F>(f: F) -> Spawn");
	expect(read(latest).hit).toBe(false);
	write(latest, "Latest description", "1.48.0");
	expect(read(tokio)).toMatchObject({ hit: true, source: "docs.rs", crate: "tokio", version: "1.42.0",
		url: tokio[3], pageVersion: "1.42.0", body: signature });
	expect(read(older).body).toBe("pub fn spawn<F>(f: F) -> Spawn");
	expect(read(latest)).toMatchObject({ hit: true, pageVersion: "1.48.0", body: "Latest description" });
	expect(read(otherItem).hit).toBe(false);
});

const sources: [Key, number][] = [
	[["std", "-", "1.86.0", "https://doc.rust-lang.org/1.86.0/std/marker/trait.Send.html"], 30],
	[tokio, 7],
	[["releases.rs", "-", "1.86.0", "https://releases.rs/docs/1.86.0/"], 365],
	[["lib.rs", "tokio", "1.42.0", "https://lib.rs/crates/tokio"], 1],
	[["clippy", "-", "1.86.0", "https://rust-lang.github.io/rust-clippy/rust-1.86.0/index.html#unwrap_used"], 14],
];

for (const [key, days] of sources) {
	test(`${key[0]} expires at ${days} days, without sliding on reads or returning stale content`, () => {
		write(key, "Description of this item");
		now = start + days * day - 1;
		expect(read(key).body).toBe("Description of this item");
		now++;
		const miss = read(key);
		expect(miss.hit).toBe(false);
		expect(miss.body).toBeUndefined();
	});
}

test("a forced lookup and a failed fetch invalidate only the selected document", () => {
	const older: Key = ["docs.rs", "tokio", "1.41.0", tokio[3]];
	write(tokio, signature);
	write(older, "Older API");
	const forced = read(tokio, "--force");
	expect(forced.hit).toBe(false);
	expect(forced.body).toBeUndefined();
	expect(read(tokio).hit).toBe(false);
	write(tokio, "New API");
	expect(read(tokio).body).toBe("New API");
	run([fileURLToPath(helper), "invalidate", ...tokio]);
	expect(read(tokio).hit).toBe(false);
	expect(read(older).body).toBe("Older API");
});

for (const [status, pageVersion, body, reason] of [
	["200", "1.42.0", " \n\t", /empty/i],
	["200", "1.42.0", "<main><p> </p></main>", /empty/i],
	["404", "1.42.0", signature, /404/],
	["429", "1.42.0", signature, /429/],
	["200", "1.42.0", "<h1>404 Not Found</h1>", /not found|error page/i],
	["200", "1.42.0", "# Too Many Requests\nTry again later", /rate limit|error page/i],
	["200", "1.42.0", "Rate limit exceeded", /rate limit|error page/i],
	["200", "1.42.0", "You are being rate limited", /rate limit|error page/i],
	["200", "1.42.0", "Fetch failed: connection reset", /error page/i],
	["200", "1.42.0", "The requested resource does not exist", /error page/i],
	["200", "1.41.0", signature, /version/i],
	["200", "latest", signature, /version/i],
	["unknown", "1.42.0", signature, /status|HTTP/i],
] as const) {
	test(`rejects ${status} ${pageVersion} ${body.trim()} and never reuses a previous success`, () => {
		write(tokio, signature);
		const error = run([fileURLToPath(helper), "write", ...tokio, status, pageVersion], body, 1);
		expect(error).toContain(tokio[3]);
		expect(error).toMatch(reason);
		expect(read(tokio).hit).toBe(false);
	});
}

test("status reports source counts and item expiry without populating an empty cache", () => {
	const cache = join(home, ".omp/rust-suite/cache");
	expect(command("cache-status")).toContain("0 items");
	expect(existsSync(cache)).toBe(false);
	write(tokio, signature);
	write(sources[3][0], "Tokio crate");
	now += day;
	const summary = command("cache-status");
	expect(summary).toContain(cache);
	expect(summary).toMatch(/docs\.rs: 1 .*expired: 0/);
	expect(summary).toMatch(/lib\.rs: 1 .*expired: 1/);
	const detail = command("cache-status", "--verbose");
	expect(detail).toMatch(/\[expired\].*lib\.rs.*tokio.*1\.42\.0.*2026-01-02/i);
	expect(detail).toMatch(/\[valid\].*docs\.rs.*tokio.*1\.42\.0.*2026-01-08/i);
	expect(detail).toContain(tokio[3]);
	expect(detail).not.toContain(signature);
});

test("cleanup respects expiry, exact crate names and cache ownership", () => {
	const similar: Key = ["docs.rs", "tokio-util", "0.7.13", "https://docs.rs/tokio-util/0.7.13/tokio_util/"];
	const info = sources[3][0];
	const others = ["project/.omp/rust-skills/tokio/SKILL.md", "rust-suite/generated/skills/tokio/SKILL.md", ".omp/rust-suite/cache/unrelated.json"];
	for (const relative of others) {
		mkdirSync(dirname(join(home, relative)), { recursive: true });
		writeFileSync(join(home, relative), "unrelated");
	}
	write(info, "Crate metadata");
	write(tokio, signature);
	write(similar, "Utilities");
	now += day;
	expect(command("cache-clean")).toContain("Removed 1");
	expect(read(info).hit).toBe(false);
	expect(read(tokio).body).toBe(signature);
	write(info, "Updated crate metadata");
	expect(command("cache-clean", "--all tokio")).toMatch(/usage/i);
	expect(command("cache-clean", "tokio")).toContain("Removed 2");
	expect(read(tokio).hit).toBe(false);
	expect(read(info).hit).toBe(false);
	expect(read(similar).body).toBe("Utilities");
	expect(command("cache-clean", "--all")).toContain("Removed 1");
	expect(read(similar).hit).toBe(false);
	for (const relative of others) expect(readFileSync(join(home, relative), "utf8")).toBe("unrelated");
});
