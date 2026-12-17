# /crate-info

Get information about a Rust crate including latest version, features, and changelog.

## Usage

```
/crate-info <crate> [version]
```

## Parameters

- `crate` (required): Crate name (e.g., `tokio`, `serde`, `axum`)
- `version` (optional): Specific version to look up

## Examples

```
/crate-info tokio           # Latest tokio info
/crate-info axum 0.7        # axum 0.7 features
/crate-info serde           # serde latest features
```

## Workflow

Read skills/rust-learner/SKILL.md from the generated root and dispatch its native OMP task. Use crate-researcher. Include features, requested version, release changes and links. For a partial version resolve a matching concrete release and state it. Pass --force through to bypass the cache. If retrieval is incomplete, give the source and the gaps.
