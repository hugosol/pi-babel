import { isAbsolute, parse } from "node:path";
import { build, check } from "./delivery";
import { errorMessage } from "./files";
import { loadManifest, render, type RenderedResource } from "./inputs";
import { writeMappingHtml } from "./mapping-html";
import { compareUpstream } from "./reports";
import { updateUpstream, type VersionSource } from "./upstream-update";

interface Suite extends VersionSource {
  root: string;
  local?: {
    help: string;
    setup(args: string[], effects: string[]): void;
    resources(delivery: readonly RenderedResource[]): { ledger: string; files: { output: string; bytes: Buffer }[] };
  };
}

function run(suite: Suite, command: string, args: string[], effects: string[]): number {
  const { name, root, local } = suite;
  if (["--help", "-h"].includes(command) || (args.length === 1 && ["--help", "-h"].includes(args[0]))) {
    console.log(`${name} resource maintenance (run from the toolkit root)

  bun run ${name}:build                  Build resources and mapping.html.
  bun run ${name}:check                  Check delivery bytes and ownership without writing.
  bun run ${name}:update -- --local <absolute-directory>
                                        Copy listed sources from local Git HEAD and record its version.
  bun run ${name}:upstream -- --local <absolute-directory>
                                        Compare listed sources to a local upstream baseline.
  bun run ${name}:build -- --help         Show this help (-h also works on every command).
${local?.help ?? ""}
Exit codes:
  0  Success (or no differences for check and upstream).
  1  Check found delivery drift, or upstream found differences.
  2  Invalid invocation, input/mapping error, or filesystem failure.

Stop ${name} sessions using this package before publishing; start new sessions afterward.
Publication failures report completed file effects and can leave partial delivery. No
command fetches upstream or touches running sessions. See suite-generation/README.md.`);
    return 0;
  }
  if (command === "upstream" || command === "update") {
    const [option, checkout] = args;
    if (args.length !== 2 || option !== "--local" || !isAbsolute(checkout) || parse(checkout).root.length < (process.platform === "win32" ? 3 : 1)) {
      throw new Error(`Pass an absolute upstream directory: bun run ${name}:${command} -- --local <absolute-directory>`);
    }
    const manifest = loadManifest(root);
    if (command === "upstream") return compareUpstream(root, checkout, manifest) ? 1 : 0;
    updateUpstream(root, checkout, manifest, effects, suite);
    console.log(effects.length ? effects.join("\n") : "Snapshot already matches local Git HEAD.");
    console.log(`Review mappings, then run ${name}:build and ${name}:check; update does not build delivery.`);
    return 0;
  }
  if (command === "setup" && local) {
    local.setup(args, effects);
    return 0;
  }
  if (command !== "build" && command !== "check") throw new Error(`Unknown command ${command}; use --help`);
  if (args.length) throw new Error(`Unexpected arguments for ${command}; use --help`);
  const manifest = loadManifest(root);
  const resources = render(root, manifest.files);
  const personal = local?.resources(resources);
  const attribution = JSON.stringify({ upstream: manifest.upstream, files: manifest.sources }, null, 2);
  const delivery = [...resources, { output: "SOURCES.json", bytes: Buffer.from(`${attribution}\n`) }];
  if (command === "check") {
    const differences = check(root, delivery);
    if (personal) differences.push(...check(root, personal.files, personal.ledger));
    if (differences.length) {
      console.error(differences.join("\n"));
      return 1;
    }
    console.log("Generated resources match the snapshot and mappings.");
  } else {
    build(root, delivery, effects);
    if (personal) build(root, personal.files, effects, personal.ledger);
    writeMappingHtml(root, manifest, resources, effects, name);
    console.log(effects.length ? effects.join("\n") : "Generated resources already match.");
  }
  return 0;
}

export function runMaintenance(suite: Suite): void {
  const [command, ...rawArgs] = process.argv.slice(2);
  const effects: string[] = [];
  try {
    process.exitCode = run(suite, command, rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs, effects);
  } catch (error) {
    console.error(`${suite.name}: ${errorMessage(error)}`);
    if (command === "build" || command === "setup" || command === "update") {
      console.error(effects.length ? `File effects before failure:\n${effects.join("\n")}` : "No files changed.");
    }
    process.exitCode = 2;
  }
}
