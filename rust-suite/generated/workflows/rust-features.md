# /rust-features

Get Rust version changelog and new features.

## Usage

```
/rust-features [version]
```

## Parameters

- `version` (optional): Rust version number (e.g., `1.83`, `1.82`). If omitted, fetches the latest stable version.

## Examples

```
/rust-features           # Latest Rust features
/rust-features 1.83      # Rust 1.83 features
/rust-features 1.80      # Rust 1.80 features
```

## Workflow

Read skills/rust-learner/SKILL.md from the generated root and dispatch its native OMP task. Use rust-changelog. Report release date, language, library and Cargo changes with links. Without a version request the latest stable release, not a project dependency. Pass --force through to bypass the cache. If retrieval is incomplete, give the source and the gaps.
