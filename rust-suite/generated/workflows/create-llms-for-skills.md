# Extract llms.txt for a public crate

Internal step of sync. Follow agents/_shared/fetch-strategy.md for each page. Use the exact planned version and propagate --force. Check Actionbook for existing llms.txt for that version, verify its source and version. If absent use https://docs.rs/<crate>/<version>/<rust_module>/ (replace hyphens with underscores in module names). Use agent-browser with the isolated session instructions, or static OMP read if unavailable. Verify each page and reject wrong versions and error pages. Do not query private identifiers.

### 3. Content Extraction Strategy

For Rust crate documentation (docs.rs):

```
1. Main crate page → Overview, re-exports, modules list
2. Each major module → Public items, examples
3. Important types → Methods, trait implementations
4. Examples section → Complete runnable code
```

**Extraction focus**:
- Core concepts and principles
- API function signatures and parameter descriptions
- Code examples (complete and runnable)
- Configuration options and best practices
- Common patterns and use cases
- Feature flags and cargo features

### 4. Generate llms.txt

Consolidate all content and generate in the following format:

````markdown
# {Crate Name}

> {One-line description from crate docs}

**Version:** {version} | **docs.rs:** {url}

---

## Overview

{Detailed explanation of core concepts from crate-level docs}

## Modules

### {module_name}

{Module description}

#### Key Types

| Type | Description |
|------|-------------|
| `TypeName` | Brief description |

#### Key Functions

```rust
// Function signature with doc comment
pub fn function_name(param: Type) -> ReturnType
```

### Code Examples

```rust
// Complete code example from docs
use crate_name::...;

fn main() {
    // Example code
}
```

---

## Feature Flags

| Feature | Description | Default |
|---------|-------------|---------|
| `feature_name` | What it enables | yes/no |

---

## Common Patterns

### Pattern 1: {Name}
```rust
// Pattern code
```

### Pattern 2: {Name}
```rust
// Pattern code
```
````

Save llms.txt to the target bundle, with actual version and source URLs. Omit unsupported sections and label missing examples. Continue with workflows/create-skills-via-llms.md.
