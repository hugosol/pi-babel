---
name: docs
description: Fetch Rust API documentation from docs.rs
arguments:
  - name: crate_name
    description: Name of the crate to look up
    required: true
  - name: item
    description: Specific item (function, struct, trait) to look up
    required: false
---

# /docs Command

Fetch API documentation for Rust crates from docs.rs.

## Usage

```
/docs <crate_name> [item]
```

## Examples

```
/docs snafu              # Get snafu crate overview
/docs tokio spawn        # Get tokio::spawn documentation
/docs serde Serialize    # Get serde::Serialize trait docs
```

## Workflow

Read skills/rust-learner/SKILL.md from the generated root and dispatch its native OMP task. For std or std:: paths use std-docs-researcher. For a third-party crate use docs-researcher. Resolve its project version with the router when applicable. Locate the actual item, following module and re-export links, for example tokio::spawn under task. Return the exact signature, explanation, constraints, example if present, URL and observed version. Pass --force through to bypass the cache. If retrieval is incomplete, give the source and the gaps.
