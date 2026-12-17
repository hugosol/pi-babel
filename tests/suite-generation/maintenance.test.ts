import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const toolkit = join(import.meta.dir, "../..");
const skill = "skills/example/SKILL.md";
const example = "skills/example/examples/one.rs";
const script = "skills/example/scripts/run.sh";
const reference = "skills/example/notes.bin";
const asset = Buffer.from([0, 13, 10, 255]);
const operation = { name: "manual-entry", reason: "Use OMP in the second paragraph.", anchor: "Manual: /example", find: "/example", replace: "/skill:example" };
const guide = "Example: /example\nManual: /example\nRead [example](examples/one.rs), [script](scripts/run.sh), [notes](notes.bin).\n";
const files = [
  { source: "main/LICENSE", output: "LICENSE", kind: "text" },
  { source: "vendor/NOTICE", output: "licenses/vendor.txt", kind: "text" },
  { source: "main/guide.md", output: skill, kind: "text", mapping: "entry.json", requires: [example, script, reference] },
  { source: "main/one.rs", output: example, kind: "text" },
  { source: "main/run.sh", output: script, kind: "text" },
  { source: "vendor/notes.bin", output: reference, kind: "binary" },
  { source: "main/retire.txt", output: "retire.txt", kind: "text" },
];
const licenses = { main: "LICENSE", vendor: "licenses/vendor.txt" };
const repository = "https://example.invalid/selected";

function put(path: string, bytes: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function tree(root: string) {
  const result = new Map<string, Buffer | null>();
  for (const path of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = join(path.parentPath, path.name);
    result.set(file.slice(root.length + 1).replace(/\\/g, "/"), path.isDirectory() ? null : readFileSync(file));
  }
  return result;
}

function fixture(run: (cwd: string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "suite maintenance "));
  try {
    for (const item of ["package.json", "suite-generation"]) {
      cpSync(join(toolkit, item), join(cwd, item), { recursive: true });
    }
    run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function checkout(cwd: string) {
  const local = join(cwd, "upstream checkout");
  mkdirSync(local);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  function git(...args: string[]) {
    return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false", ...args], {
      cwd: local, encoding: "utf8", env: { ...env, GIT_CONFIG_GLOBAL: join(cwd, "no-global"), GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  }
  git("init", "--quiet", "--template=");
  const write = (path: string, bytes: string | Buffer) => put(join(local, path), bytes);
  for (const plugin of ["pstack/.cursor-plugin/plugin.json", ".claude-plugin/plugin.json"]) write(plugin, JSON.stringify({ version: "2.1.0", repository }));
  write("VERSION", "2.0.9");
  write("main/LICENSE", "Main permission\n");
  write("vendor/NOTICE", "Vendor permission\n");
  write("main/guide.md", guide);
  write("main/run.sh", "echo example\n");
  write("main/one.rs", "fn first() {}\n");
  write("main/retire.txt", "first asset");
  write("vendor/notes.bin", asset);
  write("commands/unlisted.md", "private-command");
  write("scripts/unlisted.sh", "private-script");
  for (const path of ["models.local.json", ".env", "cache/docs.md", "project/.omp/skills/generated/SKILL.md", "tmp/work"]) {
    write(path, `unselected-marker-${path}`);
  }
  function commit() {
    git("add", "--all");
    git("commit", "--quiet", "-m", "fixture");
    return git("rev-parse", "HEAD");
  }
  return { local, write, commit };
}

function suite(cwd: string, name: "pstack" | "rust") {
  const root = join(cwd, `${name}-suite`);
  if (name === "pstack") cpSync(join(toolkit, "pstack-suite/maintenance"), join(root, "maintenance"), { recursive: true });
  const write = (path: string, bytes: string | Buffer) => put(join(root, path), bytes);
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const select = (selected = files, grants = licenses, revision = "a".repeat(40)) => write("manifest.json", JSON.stringify({
    upstream: { repository, version: `${name} 2.1.0`, revision }, licenses: grants, files: selected,
  }));
  select();
  write("mappings/entry.json", JSON.stringify([operation]));
  function run(command: string, exit = 0, ...args: string[]) {
    const result = Bun.spawnSync([process.execPath, "run", `${name}:${command}`, "--", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    const log = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode, log).toBe(exit);
    return log;
  }
  return { root, write, read, run, select, sources: () => JSON.parse(read("generated/SOURCES.json")) };
}

test("P1–P7, P12, P15: independent Git baselines, comparison, adaptation and licensed delivery", () => fixture(cwd => {
  const git = checkout(cwd);
  const first = git.commit();
  const pstack = suite(cwd, "pstack");
  const rust = suite(cwd, "rust");
  const local = ["--local", git.local];
  const untouched = tree(rust.root);
  pstack.run("update", 0, ...local);
  pstack.run("build");
  pstack.run("upstream", 0, ...local);
  expect(tree(rust.root)).toEqual(untouched);
  expect(pstack.sources().upstream).toMatchObject({ repository, revision: first, version: "pstack 2.1.0" });
  expect(pstack.read(`generated/${example}`)).toBe("fn first() {}\n");
  const other = tree(pstack.root);
  rust.run("update", 0, ...local);
  rust.run("build");
  rust.run("upstream", 0, ...local);
  const delivered = tree(join(rust.root, "generated"));
  const mapping = rust.read("mappings/entry.json");
  git.write("main/one.rs", "fn second() {}\n");
  git.write("main/retire.txt", "second asset");
  const second = git.commit();
  expect(second).not.toBe(first);
  git.write("main/one.rs", "dirty experiment\n");
  git.write("vendor/notes.bin", Buffer.from([1, 2]));
  git.write(".claude-plugin/plugin.json", '{"version":"9.9.9"}');
  git.write("main/untracked.sh", "private-untracked");
  unlinkSync(join(git.local, "main/run.sh"));
  const before = tree(cwd);
  const diff = rust.run("upstream", 1, ...local);
  expect(diff).toContain("-fn first() {}\n+dirty experiment");
  expect(diff).toContain("vendor/notes.bin: binary differs");
  expect(diff).toContain("Missing from local baseline: main/run.sh");
  expect(diff).not.toContain("unlisted");
  expect(tree(cwd)).toEqual(before);
  const checkoutBefore = tree(git.local);
  rust.run("update", 0, ...local);
  expect(tree(git.local)).toEqual(checkoutBefore);
  expect(rust.read("upstream/main/one.rs")).toBe("fn second() {}\n");
  expect(rust.read("mappings/entry.json")).toBe(mapping);
  expect(tree(join(rust.root, "generated"))).toEqual(delivered);
  rust.run("build");
  const sources = rust.sources();
  expect(sources.upstream).toMatchObject({ repository, revision: second, version: "rust 2.1.0" });
  expect(sources.files[skill]).toMatchObject({ source: "main/guide.md", license: "LICENSE" });
  expect(sources.files[reference]).toMatchObject({ source: "vendor/notes.bin", license: "licenses/vendor.txt" });
  expect(rust.read("generated/LICENSE")).toBe("Main permission\n");
  expect(rust.read("generated/licenses/vendor.txt")).toBe("Vendor permission\n");
  expect(rust.read(`generated/${skill}`)).toBe(guide.replace("Manual: /example", "Manual: /skill:example"));
  expect(rust.read(`generated/${example}`)).toBe("fn second() {}\n");
  expect(rust.read(`generated/${script}`)).toBe("echo example\n");
  expect(readFileSync(join(rust.root, "generated", reference))).toEqual(asset);
  for (const value of [second, "main/guide.md", operation.reason, operation.anchor, operation.replace]) expect(rust.read("mapping.html")).toContain(value);
  for (const s of [rust, pstack]) {
    for (const bytes of tree(s.root).values()) {
      expect(bytes?.toString() ?? "").not.toMatch(/private-(command|script|untracked)|dirty experiment|unselected-marker-/);
    }
  }
  expect(tree(pstack.root)).toEqual(other);
  const rustTree = tree(rust.root);
  pstack.run("upstream", 1, ...local);
  pstack.run("update", 0, ...local);
  pstack.run("build");
  expect(tree(rust.root)).toEqual(rustTree);
}), 15000);

test("P8: invalid mappings, missing sources, unlicensed or missing dependencies cannot replace working delivery", () => fixture(cwd => {
  const git = checkout(cwd);
  const revision = git.commit();
  const rust = suite(cwd, "rust");
  rust.run("update", 0, "--local", git.local);
  rust.run("build");
  const before = tree(join(rust.root, "generated"));
  function blocked(detail: string) {
    expect(rust.run("build", 2)).toContain(detail);
    expect(tree(join(rust.root, "generated"))).toEqual(before);
  }
  rust.write("upstream/main/guide.md", "missing\n");
  blocked("missing anchor");
  rust.write("upstream/main/guide.md", guide + guide);
  blocked("ambiguous anchor");
  rust.write("upstream/main/guide.md", guide);
  rust.select(files.filter(file => file.output !== script), licenses, revision);
  blocked(script);
  rust.select(files, { main: "LICENSE", vendor: "missing.txt" }, revision);
  blocked("missing.txt");
  rust.select(files, { main: "LICENSE", vendor: "LICENSE" }, revision);
  blocked("not from vendor/");
  rust.select(files, licenses, "main");
  blocked("revision");
  rust.select(files, licenses, revision);
  unlinkSync(join(rust.root, "upstream/main/run.sh"));
  blocked("main/run.sh");
  const pinned = tree(rust.root);
  unlinkSync(join(git.local, "vendor/NOTICE"));
  git.commit();
  expect(rust.run("update", 2, "--local", git.local)).toContain("vendor/NOTICE");
  expect(tree(rust.root)).toEqual(pinned);
  git.write("vendor/NOTICE", "Vendor permission\n");
  git.write(".claude-plugin/plugin.json", JSON.stringify({ version: "2.1.0", repository: "https://example.invalid/other" }));
  git.commit();
  expect(rust.run("update", 2, "--local", git.local)).toContain("repository");
  expect(tree(rust.root)).toEqual(pinned);
  git.write(".claude-plugin/plugin.json", JSON.stringify({ version: "2.1.0", repository }));
  unlinkSync(join(git.local, "main/run.sh"));
  git.commit();
  git.write("main/run.sh", "untracked replacement");
  const snapshot = tree(rust.root);
  expect(rust.run("update", 2, "--local", git.local)).toContain("main/run.sh");
  expect(tree(rust.root)).toEqual(snapshot);
}), 10000);

test("P9, P14–P16: two offline Rust deliveries use only the selected fixture snapshot and licenses", () => fixture(root => {
  const git = checkout(root);
  const revision = git.commit();
  const pinned = suite(root, "rust");
  pinned.run("update", 0, "--local", git.local);
  rmSync(git.local, { recursive: true });
  const guard = join(root, "offline.ts");
  put(guard, `
    import net from 'node:net';
    import tls from 'node:tls';
    function deny() { throw new Error('network access is forbidden during build'); }
    net.Socket.prototype.connect = tls.connect = globalThis.fetch = Bun.connect = deny;
  `);
  function build(name: string) {
    const cwd = join(root, name);
    const suiteRoot = join(cwd, "rust-suite");
    for (const part of ["suite-generation", "rust-suite"]) {
      cpSync(join(root, part), join(cwd, part), { recursive: true });
    }
    for (const path of ["models.local.json", ".env", "cache/docs.json", "project/.omp/skills/local/SKILL.md", "tmp/scratch.md"]) {
      put(join(suiteRoot, path), `${name}-private-${path}`);
    }
    const result = Bun.spawnSync([process.execPath, "--no-install", "--preload", guard, "suite-generation/rust.ts", "build"], {
      cwd, stdout: "pipe", stderr: "pipe",
      env: {
        PATH: "", HOME: cwd, USERPROFILE: cwd, SystemRoot: process.env.SystemRoot,
        HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
      },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(existsSync(join(cwd, "pstack-suite"))).toBe(false);
    const generated = join(suiteRoot, "generated");
    const outputs = tree(generated);
    const sources = JSON.parse(readFileSync(join(generated, "SOURCES.json"), "utf8"));
    expect(sources.upstream).toMatchObject({ repository, revision });
    expect(sources.files[skill]).toMatchObject({ source: "main/guide.md", license: "LICENSE" });
    expect(outputs.get("LICENSE")?.toString()).toBe("Main permission\n");
    expect(outputs.get("licenses/vendor.txt")?.toString()).toBe("Vendor permission\n");
    const body = readFileSync(join(generated, skill), "utf8");
    expect(body).toBe(guide.replace("Manual: /example", "Manual: /skill:example"));
    for (const [, target] of body.matchAll(/\]\(([^)]+)\)/g)) {
      expect(existsSync(join(generated, dirname(skill), target)), target).toBe(true);
    }
    expect(outputs.get(reference)).toEqual(asset);
    for (const [path, bytes] of outputs) {
      expect(path).not.toMatch(/^(agents|roles\.local\.json)/);
      expect(bytes?.toString() ?? "").not.toMatch(/pstack|-private-|unselected-marker-/i);
    }
    return { outputs, ledger: readFileSync(join(suiteRoot, "generated-ownership.json")), report: readFileSync(join(suiteRoot, "mapping.html")) };
  }
  expect(build("second")).toEqual(build("first"));
}));

test("P10–P12, P16: read-only drift diagnosis and scoped cleanup leave neighbors and local state intact", () => fixture(cwd => {
  const git = checkout(cwd);
  const revision = git.commit();
  const rust = suite(cwd, "rust");
  const pstack = suite(cwd, "pstack");
  for (const s of [rust, pstack]) {
    s.run("update", 0, "--local", git.local);
    s.run("build");
    s.run("check");
  }
  pstack.write("models.local.json", "personal settings");
  pstack.write("generated/roles.local.json", "local roles");
  const neighbor = tree(pstack.root);
  rust.write("generated/my-notes.txt", "user content");
  rust.write(`generated/${skill}`, "hand edit");
  unlinkSync(join(rust.root, "generated", script));
  rust.select(files.filter(file => file.output !== "retire.txt"), licenses, revision);
  const before = tree(cwd);
  const drift = rust.run("check", 1);
  for (const diagnostic of [`Changed generated/${skill}`, `Missing generated/${script}`, "Expired ownership for generated/retire.txt"]) expect(drift).toContain(diagnostic);
  expect(tree(cwd)).toEqual(before);
  rust.run("build");
  rust.run("check");
  expect(existsSync(join(rust.root, "generated/retire.txt"))).toBe(false);
  expect(rust.read("generated/my-notes.txt")).toBe("user content");
  expect(tree(pstack.root)).toEqual(neighbor);
}), 10000);
