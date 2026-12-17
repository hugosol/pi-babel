import { join } from "node:path";
import { runMaintenance } from "./cli";

runMaintenance({
  name: "rust",
  root: join(import.meta.dir, "../rust-suite"),
  versionPath: ".claude-plugin/plugin.json",
  validatePlugin(plugin, upstream) {
    if (plugin.repository !== undefined && plugin.repository !== upstream.repository) {
      throw new Error(`.claude-plugin/plugin.json: repository differs from ${upstream.repository}`);
    }
  },
});
