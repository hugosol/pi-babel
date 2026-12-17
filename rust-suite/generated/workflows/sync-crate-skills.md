---
description: Sync dynamic skills for Cargo.toml dependencies or local source
argument-hint: "[--force] [--from-source <path>] [crate_names...]"
---

# Sync Crate Skills

Scan Cargo.toml and generate skills for dependencies that don't have local skills yet.
Supports both remote crates (docs.rs) and local Rust source code.

Arguments: $ARGUMENTS
- `--force`: Regenerate all skills even if they exist
- `--from-source <path>`: Generate skills from local Rust source code
- `crate_names`: Optional specific crates to sync (space-separated)

---

## Instructions

Run from the user's current Cargo directory. Replace <generated> with the absolute generated root. Pass user values as separate literal arguments, never as shell syntax. Use only the emitted root, target id (name@exact-version), skill and path. If selection or resolution is ambiguous, ask which version or member. Never substitute latest, a similarly named crate or a sibling project.

1. Only an explicit sync or creation request authorizes this workflow. Run bun "<generated>/../project.ts" plan [--force] [--from-source PATH] [crate ...]. Pass through only requested selectors. Use the workspace's direct normal and dev dependencies, not build-only or transitive ones. If locked resolution fails, report the error. Do not mutate the lockfile. For a local crate use --from-source with the selected directory or Cargo.toml.
2. For each target, skip action skip. For generate or replace, prepare a fresh private temporary bundle outside the repository. Work on one exact id at a time. Refuse to overwrite an unrelated skill. Keep all other versions and unselected targets intact.
3. For --from-source, path or private dependencies use workflows/create-llms-from-source.md on the directory containing the target manifest. Never send private source or names to websites. For public registry targets use workflows/create-llms-for-skills.md for that exact version. Save llms.txt in the bundle. If extraction fails report the gap, do not publish guessed APIs.
4. Follow workflows/create-skills-via-llms.md yourself. Create the versioned SKILL.md and reference files inside the bundle. Do not ask the user to invoke internal commands.
5. Run bun "<generated>/../project.ts" publish ID BUNDLE [--force] [--from-source PATH] with the exact planned id, directory and same flags. Check the exit result, read the published skill and links, then remove only your temporary files. Do not stage generated content. Report created, replaced, skipped and failed targets separately. In this session read published paths directly. Do not require a reload.
