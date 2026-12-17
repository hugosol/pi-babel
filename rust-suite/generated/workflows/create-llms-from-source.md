# Extract local llms.txt

Internal step of sync. Use only the selected target's manifest, README, public source, local examples and rustdoc. Do not contact online documentation, query selectors or use the browser. Never upload code. Do not assume that the user authorized running build scripts. Use existing rustdoc JSON when present. If authorized and nightly is already installed, disable automatic installs and use cargo +nightly rustdoc --offline --locked -- -Z unstable-options --output-format json. If unavailable parse local source instead.

**rustdoc JSON contains:**
- Complete module hierarchy
- All pub items with documentation
- Type signatures and generics
- Code examples from doc comments
- Feature flag requirements

**Parse JSON for:**
```
.index[*] | select(.visibility == "public") | {
  name: .name,
  kind: .kind,
  docs: .docs,
  sig: .inner.decl
}
```

#### Method B: Source Code Parsing (Fallback)

If rustdoc fails (no nightly, compilation errors):

```bash
# Extract crate-level documentation
grep "^//!" src/lib.rs | sed 's/^\/\/! //'

# Extract module documentation
find src -name "*.rs" -exec grep -l "^//!" {} \;

# Extract pub items with doc comments
grep -B 10 "^pub " src/**/*.rs | grep -E "///|^pub "

# Extract pub item signatures
grep -E "^pub (fn|struct|enum|trait|type|mod|const|static)" src/**/*.rs
```

**Extraction targets:**
| Pattern | Captures |
|---------|----------|
| `//!` | Module-level docs |
| `///` | Item-level docs |
| `pub fn` | Public functions |
| `pub struct` | Public structs |
| `pub enum` | Public enums |
| `pub trait` | Public traits |
| `pub type` | Type aliases |
| `pub mod` | Public modules |

### 5. Read README.md

```bash
if [ -f "${source_path}/README.md" ]; then
    # Extract overview section (first 100 lines or until ## section)
    head -100 README.md
fi
```

### 6. Extract Feature Flags

```bash
# From Cargo.toml [features] section
grep -A 50 "^\[features\]" Cargo.toml | grep -B 50 "^\[" | head -50
```

### 7. Generate llms.txt

Consolidate all extracted content into this format:

````markdown
# {CrateName}

> {Description from Cargo.toml}

**Version:** {version} | **Source:** local

---

## Overview

{Content from README.md or crate-level //! docs}

## Modules

### {module_name}

{Module documentation from //!}

#### Key Types

| Type | Description |
|------|-------------|
| `StructName` | From /// docs |
| `EnumName` | From /// docs |

#### Key Functions

```rust
/// Function documentation
pub fn function_name(param: Type) -> ReturnType
```

## Code Examples

```rust
// Examples extracted from /// docs or README
```

---

## Feature Flags

| Feature | Dependencies | Description |
|---------|--------------|-------------|
| `feature_name` | dep1, dep2 | From Cargo.toml comments |

---

## Dependencies

| Crate | Version | Features |
|-------|---------|----------|
| `dep_name` | 1.0 | feature1, feature2 |

---

## Source Structure

```
src/
├── lib.rs          - Main library entry
├── module1/
│   ├── mod.rs      - Module docs
│   └── types.rs    - Type definitions
└── module2.rs      - Single-file module
```
````

Save the resulting llms.txt to this target's private bundle. Include exact package name, version, representative signatures, documented examples, feature gates, error conditions and safety constraints where applicable. Cite local paths. Keep missing information explicit, not invented. Continue with workflows/create-skills-via-llms.md.
