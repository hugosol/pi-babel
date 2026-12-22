# Rust Suite for OMP

在 Pi-Argonauts 的 OMP Task 中选择 **Rust**。让 `core.agent.toolkit` 指向已准备好依赖的 pi-pidgin 根目录。无需安装 pstack 或 Claude Code。仅启动不会调用 Skill 或提出问题。

独立启动时，在项目目录把以下参数交给已安装的 `omp`，将 `<suite>` 换成本目录的绝对路径。如果项目技能源还不存在，省略最后一项。

```text
--extension "<suite>/omp.ts" --extension "<suite>/generated" --no-skills --skill "<suite>/generated/skills" --skill ".omp/rust-skills"
```

## 会话与命令

新会话默认在编辑器上方显示一行 **Rust mode**。`/rust-mode` 切换后，恢复该会话会沿用保存值。关闭只停止新增自动路由提示。还可以使用 `/skill:m01-ownership` 等手动入口。工作流在当前会话执行，忙碌时需在空闲后重新发起。

| 目的 | 示例 |
| --- | --- |
| 查看技能与规则 | `/skill-index m01`、`/guideline naming`、`/guideline --clippy needless_borrow` |
| 并行分析 | `/meta-parallel Web API 的 Future 为什么不是 Send？` |
| 查询文档 | `/docs tokio spawn`、`/docs std::sync::Arc`、`/crate-info axum 0.7.9`、`/rust-features 1.85` |
| 审查 | `/rust-review src/lib.rs`、`/unsafe-check src/lib.rs`、`/unsafe-review` |
| 专项审计 | `/audit` 默认 `security`。也可指定 `safety`、`concurrency` 或 `full`。 |
| 维护本机缓存 | `/cache-status --verbose`、`/cache-clean` 仅清过期项、`/cache-clean tokio`、`/cache-clean --all` |

研究角色和三层分析角色使用 OMP 原生子代理，默认沿用父会话的模型与推理级别。文档查询优先用 Actionbook 选取操作和选择器，再用独立的 `agent-browser` 会话访问页面。查询参数加 `--force` 会重新获取资料。失败不返回过期资料。缓存位于 `~/.omp/rust-suite/cache/`。

自行准备需要的外部工具。代码导航需 `rust-analyzer`，审查需 Clippy。Pi-Argonauts 包使用 PATH 中的 `actionbook-mcp`。独立启动时需在 OMP 中配置该 MCP。浏览器、审计工具和所需工具链均不会自动安装。缺少工具时查看结果中未执行的部分，不能将部分检查当作完整审计。

## 项目 Crate Skills

1. 在已解析依赖的 Cargo 工程运行 `/sync-crate-skills`，或明确提出创建技能的请求。普通提问、启动和切换目录不触发同步。批量范围为 workspace 成员的直接普通依赖和开发依赖。解析需要有效的 `Cargo.lock` 和本地 Cargo 数据。离线无法解析时不会猜测版本。
2. 只需部分依赖时运行 `/sync-crate-skills tokio serde`。已有完整版本会跳过。加 `--force` 才替换。`/sync-crate-skills --from-source "本地 crate 路径"` 只从本地提取资料，不向文档站点上传源码。这不表示模型离线。
3. 生成后在当前会话直接提问。Router 按当前成员的实际依赖读取 workspace 根下 `.omp/rust-skills/` 的对应版本。下次从根目录发起或新进程恢复时，OMP 原生发现这些技能。成员目录不会自动向上扩展技能源。只提交项目的 `.gitignore` 规则，不提交生成目录。
4. 用 `/update-crate-skill axum 0.7.9` 更新指定版本，`/fix-skill-docs axum@0.7.9 --check-only` 检查引用。去掉 `--check-only` 才修复。更新前保留重要资料，不保证失败回滚。不要并发修改同一项目技能。
5. 用 `/clean-crate-skills axum@0.7.9` 或 `/clean-crate-skills --all` 查看选择并确认后删除。手写技能和其他项目不属于清理范围。

## 更新固定资料

参照[维护命令](../suite-generation/README.md)比较上游、更新快照、审阅映射，再执行 `bun run rust:build` 和 `bun run rust:check`。从 pi-pidgin 根运行 `bun test tests/rust` 检查命令、固定资料、项目技能和缓存。宿主验证使用 `bun test tests/harness-dock/rust-suite.test.ts tests/harness-dock/rust-tools.test.ts tests/harness-dock/rust-project.test.ts tests/harness-dock/rust-terminal.test.ts`，受控 provider 只验证原生机制。

[来源清单](generated/SOURCES.json)记录固定提交和逐项授权。上游以[插件元数据](generated/licenses/upstream.json)声明 MIT，但该提交没有独立的 LICENSE 文件。交付附带[标准 MIT 许可文本](generated/LICENSE)，署名取自上游作者信息。不要直接修改 `generated/`。
