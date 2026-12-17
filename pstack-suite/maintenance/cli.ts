import { dirname } from "node:path";
import { runMaintenance } from "../../suite-generation/cli";
import { build } from "../../suite-generation/delivery";
import { readFile, writeFile } from "../../suite-generation/files";
import { loadManifest, render } from "../../suite-generation/inputs";
import { bindingsPath, confirmedBindings, modelLedger, modelResources, savedBindings } from "./models";

const root = dirname(import.meta.dir);

runMaintenance({
  root,
  name: "pstack",
  versionPath: "pstack/.cursor-plugin/plugin.json",
  local: {
    help: `  bun run pstack:setup -- --confirm <proposal.json> --catalog <omp-models.json>
                                        Save confirmed Suite bindings and generate native personas.
  bun run pstack:setup -- --cancel      Leave settings and generated resources unchanged.

Stop pstack sessions before confirming setup or building. Build regenerates saved Suite personas.

Examples:
  bun run pstack:update -- --local "C:/src/cursor/plugins"
  bun run pstack:build
  bun run pstack:check
  bun run pstack:upstream -- --local "C:/src/cursor/plugins"
  bun run pstack:upstream -- --local "/home/me/src/cursor/plugins"
`,
    setup(args, effects) {
      if (args.length === 1 && args[0] === "--cancel") {
        console.log("Setup cancelled; no files changed.");
        return;
      }
      const [decision, proposal, catalogOption, catalog] = args;
      if (args.length !== 4 || decision !== "--confirm" || catalogOption !== "--catalog") {
        throw new Error("Use --confirm <proposal.json> --catalog <omp-models.json>, or --cancel; nothing saved.");
      }
      const bindings = confirmedBindings(proposal, catalog);
      const delivery = modelResources(render(root, loadManifest(root).files), bindings);
      const bytes = Buffer.from(`${JSON.stringify({ confirmed: true, roles: bindings }, null, 2)}\n`);
      if (!readFile(root, bindingsPath)?.equals(bytes)) writeFile(root, bindingsPath, bytes, effects);
      build(root, delivery, effects, modelLedger);
      console.log(effects.length ? effects.join("\n") : "Model bindings already match.");
      console.log("Start a new pstack session to use these bindings.");
    },
    resources(delivery) {
      return { ledger: modelLedger, files: modelResources(delivery, savedBindings(root)) };
    },
  },
});
