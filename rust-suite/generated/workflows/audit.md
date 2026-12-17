# /audit

Heavy-weight security and safety audit using os-checker tools.

## Usage

```
/audit [mode]
```

## Parameters

- `mode` (optional): Audit mode
  - `security` - 安全漏洞审计 (default)
  - `safety` - unsafe 代码安全性审计
  - `concurrency` - 并发问题审计
  - `full` - 完整审计（所有检查器）

## When to Use

| 场景 | 推荐 |
|------|------|
| 日常开发 | 用 `/rust-review` (clippy) |
| PR 审查 | 用 `/rust-review` |
| **发布前** | `/audit security` |
| **unsafe 代码审查** | `/audit safety` |
| **并发代码审查** | `/audit concurrency` |
| **安全关键项目** | `/audit full` |

## Audit modes

Use only the selected group, default security. For full run the union once per tool. For each, check local availability first and use its installed help to verify the invocation. Never install tools, add components, update toolchains, fetch databases or run build scripts without permission. Disable rustup auto-install and respect offline operation. Never send project sources to an external service.

| Group | Installed checks |
| --- | --- |
| security | cargo audit --no-fetch for dependency advisories and cargo geiger for unsafe exposure |
| safety | cargo +nightly miri test with an existing nightly and prepared sysroot, cargo rudra for memory safety, cargo geiger for exposure |
| concurrency | cargo lockbud for deadlocks and cargo atomvchecker for atomicity, or the corresponding installed standalone checkers |

Run available checks against the requested project, not this suite. Use local os-checker only when its installed help supports the exact requested selection. Keep command, exit status, source location, diagnostics, and any advisory database age. Report missing executables, setup, authorization or unsupported targets individually as not run. Distinguish executed failures from detected findings and suggestions; never claim complete success for partial coverage. Do not treat examples below as evidence.

## Issue Prioritization

| 优先级 | 诊断类型 | 处理 |
|--------|----------|------|
| Critical | `Miri`, `Rudra`, `Audit`, `Cargo` | 立即修复 |
| High | `Lockbud(Probably)`, `Semver Violation` | 应该修复 |
| Medium | `Lockbud(Possibly)`, `Atomvchecker` | 需审查 |
| Low | `Geiger`, `Outdated` | 参考信息 |

## Example Output

```
Security Audit Report
═══════════════════════════════════════════

[1/2] cargo audit
  ✗ 2 vulnerabilities found

  CRITICAL:
    RUSTSEC-2024-0001: Memory corruption in foo v1.2.3
    → Upgrade to foo v1.2.4

  HIGH:
    RUSTSEC-2024-0002: DoS vulnerability in bar v2.0.0
    → Upgrade to bar v2.0.1

[2/2] cargo geiger
  Unsafe usage in dependencies:
    ├── libc: 127 unsafe blocks
    ├── tokio: 45 unsafe blocks
    └── your-crate: 3 unsafe blocks

═══════════════════════════════════════════
Recommended Actions:
1. Update foo to v1.2.4 (CRITICAL)
2. Update bar to v2.0.1 (HIGH)
3. Review unsafe usage with /unsafe-check
```

## Related Commands

- `/rust-review` - 轻量级日常检查 (clippy)
- `/unsafe-check` - unsafe 代码静态检查
- `/unsafe-review` - 交互式 unsafe 审查
