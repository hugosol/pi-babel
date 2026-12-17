# Suite 资源维护

维护工具读取各套件自行提供的 `manifest.json`、`upstream/` 和 `mappings/`。它不选择或安装技能。两套命令使用独立的目录和归属记录。

| 命令前缀 | 套件目录 | 从目标 Git 提交读取的版本说明 |
| --- | --- | --- |
| `pstack:` | `pstack-suite/` | `pstack/.cursor-plugin/plugin.json` |
| `rust:` | `rust-suite/` | `.claude-plugin/plugin.json` |

从仓库根目录用 `package.json` 指定的 Bun 执行维护命令。以下示例使用 [Rust Suite](../rust-suite/README.md) 的清单和固定输入。缺少清单时，命令退出 `2`，不会创建默认资源或借用 pstack 的输入。

```sh
bun run rust:upstream -- --local "/absolute/path/to/checkout"
bun run rust:update -- --local "/absolute/path/to/checkout"
bun run rust:build
bun run rust:check
```

1. `upstream` 只读比较已登记的快照和本地工作区，包括未提交的改动。
2. `update` 从指定仓库的 `HEAD` 提交读取已登记文件，更新快照和清单中的完整 Git 提交号。版本号仅供说明。命令不拉取远端、不改映射，也不生成交付。
3. 核对映射和授权后，用 `build` 离线生成 `generated/`、`generated-ownership.json` 和 `mapping.html`。构建只删除本套件拥有且内容未被修改的过期文件。
4. `check` 只读核对交付字节和归属记录。`check` 和 `upstream` 发现差异时退出 `1`，成功退出 `0`，用法、输入或文件系统错误退出 `2`。

## 清单约定

`files` 逐项登记资源。`source` 默认相对于 `upstream/`，`origin: "runtime"` 的文件来自本套件的 `runtime/`。`output` 相对于 `generated/`。`kind: "text"` 要求 UTF-8，并将 CRLF 转为 LF。`kind: "binary"` 原样复制。只有上游文本可指定相对于 `mappings/` 的映射。

`requires` 列出本项依赖的完整交付路径，大小写须与目标的 `output` 一致。构建不扫描目录或猜测文档链接。

`licenses` 把上游源目录映射到已登记、未适配的许可文本交付路径。较具体的目录优先，空键表示仓库默认授权。`generated/SOURCES.json` 记录上游仓库、固定提交、每项上游资源的源路径和适用授权。

[pstack 的本地角色设置](../pstack-suite/README.md)只适用于 pstack。Rust 维护命令不读取个人绑定，也不需要 pstack 交付资源。
