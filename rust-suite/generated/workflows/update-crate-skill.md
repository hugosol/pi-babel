# /update-crate-skill <crate> [version]

Run from the user's current Cargo directory. Replace <generated> with the absolute generated root. Pass user values as separate literal arguments, never as shell syntax. Use only the emitted root, target id (name@exact-version), skill and path. If selection or resolution is ambiguous, ask which version or member. Never substitute latest, a similarly named crate or a sibling project.

Use bun "<generated>/../project.ts" list to identify the selected existing skill. Match the exact id, not a prefix. Require an explicit version if there are several. Follow workflows/sync-crate-skills.md with --force and only that id. For a local source keep its original source path, asking if unknown. If an old version cannot be resolved do not change a different one. Report failure, not success, if retrieval or publication fails.
