---
description: Check and fix missing reference files in dynamic skills
argument-hint: "[crate_name] [--check-only] [--remove-invalid]"
---

# Fix Skill Documentation

Check dynamic skills for missing reference files and fix them.

Run from the user's current Cargo directory. Replace <generated> with the absolute generated root. Pass user values as separate literal arguments, never as shell syntax. Use only the emitted root, target id (name@exact-version), skill and path. If selection or resolution is ambiguous, ask which version or member. Never substitute latest, a similarly named crate or a sibling project.

Use bun "<generated>/../project.ts" list to select owned skills only. Accept [crate[@version]] [--check-only] [--remove-invalid]. With no selector inspect all owned targets. Resolve ambiguous names before writing. Inspect each selected SKILL.md and its linked references/*.md for missing, empty or broken files. Reject paths outside the skill and links to other filesystems. --check-only reports without changes.

For a repair copy the selected bundle's SKILL.md, llms.txt and valid references to a private temporary directory. Recreate only broken references from its matching llms.txt, then exact local source or approved versioned documentation per the extraction workflows. Never query private sources online. Only with --remove-invalid remove broken links instead. If repair fails, report missing items without claiming success. Preserve all other content and versions. Validate links and publish the complete selected bundle per workflows/sync-crate-skills.md using --force and the original source and id. Do not publish unchanged targets.
