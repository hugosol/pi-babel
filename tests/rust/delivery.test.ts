import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parse } from "yaml";

const root = join(import.meta.dir, "../../rust-suite/generated");
const text = (path: string) => Bun.file(join(root, path)).text();

const knowledge = [
  "m01-ownership", "m02-resource", "m03-mutability", "m04-zero-cost", "m05-type-driven",
  "m06-error-handling", "m07-concurrency", "m09-domain", "m10-performance", "m11-ecosystem",
  "m12-lifecycle", "m13-domain-error", "m14-mental-model", "m15-anti-pattern", "unsafe-checker",
  "domain-fintech", "domain-web", "domain-cli", "domain-cloud-native", "domain-embedded", "domain-iot", "domain-ml",
];

test("the Rust index resolves all three layers to readable, attributed OMP skills", async () => {
  const index = await text("index/skills-index.md");
  const { files } = JSON.parse(await text("SOURCES.json"));
  for (const name of knowledge) {
    const path = `skills/${name}/SKILL.md`;
    expect(index).toContain(name);
    const [, header, body] = (await text(path)).split(/^---$/m);
    expect(parse(header)).toMatchObject({ name, description: expect.stringMatching(/\S/) });
    expect(body).toMatch(/\S/);
    expect(files[path].source).toBe(path);
    expect(await text(files[path].license)).toContain("Permission is hereby granted");
  }
});

test("ownership's relative E0382 examples match the reviewed upstream bytes", async () => {
  const { upstream } = JSON.parse(await text("SOURCES.json"));
  expect(upstream.repository).toBe("https://github.com/actionbook/rust-skills");
  const examples = await text("skills/m01-ownership/patterns/common-errors.md");
  expect(createHash("sha256").update(examples).digest("hex")).toBe(
    "5f83d2e8ce5f7ec5dfeaa68d62ce4a0abf8c8a2a477bd58b75c0b8bb47e46636",
  );
});
