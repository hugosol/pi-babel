---
description: Remove local dynamic crate skills
argument-hint: "[crate_names...] [--all]"
---

# Clean Crate Skills

Remove dynamically generated crate skills from the local skills directory.

Arguments: $ARGUMENTS
- `crate_names`: Specific crates to remove (space-separated)
- `--all`: Remove all local crate skills

---

## Instructions

Run from the user's current Cargo directory. Replace <generated> with the absolute generated root. Pass user values as separate literal arguments, never as shell syntax. Use only the emitted root, target id (name@exact-version), skill and path. If selection or resolution is ambiguous, ask which version or member. Never substitute latest, a similarly named crate or a sibling project.

Run bun "<generated>/../project.ts" list. Map requested names to exact owned ids. No selector means list only. Require explicit --all or named ids. If a name has multiple versions ask which ones. Run bun "<generated>/../project.ts" clean ID ... (or clean --all) without --confirm to preview. Show the project root, versions and paths. Ask for explicit confirmation of that exact list. On cancellation, silence or a changed selection delete nothing. After confirmation pass those exact ids to clean with --confirm. Never delete by prefix, use a recursive shell deletion or remove a hand-written skill. Re-list and report the actual result.
