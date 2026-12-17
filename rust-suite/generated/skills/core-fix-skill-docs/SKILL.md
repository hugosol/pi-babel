---
name: core-fix-skill-docs
description: "Internal maintenance support for checking and fixing generated Rust skill documentation references. Use only when explicitly invoked by /fix-skill-docs."
disable-model-invocation: true
argument-hint: "[crate_name] [--check-only]"
---

# Project crate skills

Only run for an explicit creation or maintenance request. Resolve the generated root two directories above this skill directory. Read workflows/fix-skill-docs.md there and execute it with the requested arguments. For explicit updates or cleanup use workflows/update-crate-skill.md or workflows/clean-crate-skills.md instead. Never start on activation, directory changes or ordinary questions.
