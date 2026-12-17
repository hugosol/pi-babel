---
name: core-dynamic-skills
description: "Internal command support for dynamic Rust crate skill management. Use only when explicitly invoked by /sync-crate-skills, /clean-crate-skills, or /update-crate-skill."
disable-model-invocation: true
argument-hint: "[--force] | <crate_name>"
---

# Project crate skills

Only run for an explicit creation or maintenance request. Resolve the generated root two directories above this skill directory. Read workflows/sync-crate-skills.md there and execute it with the requested arguments. For explicit updates or cleanup use workflows/update-crate-skill.md or workflows/clean-crate-skills.md instead. Never start on activation, directory changes or ordinary questions.
