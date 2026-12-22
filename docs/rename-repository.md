# 将现有安装迁移到 Pi-Babel

本次只将 `hugosol/pi-pidgin` 原地更名为 `hugosol/pi-babel`。`pi-argonauts` 和 `pi-argonauts-tester` 只更新配套版本，不改仓库名。三个仓库要一起切换，不能在同一进程里混用新旧扩展。见 [ADR 0007](adr/0007-rename-project-to-pi-babel.md)。

## 切换前

1. 先在隔离环境完成三仓联调。记录三个仓库的新旧提交、原远端、部署位置和构建产物。保存未提交的工作。备份配置、Task 和 Dock 定义及运行数据，放在待移动目录之外。确认备份可以恢复。
2. 在旧仓库运行 `git remote -v` 和 `git worktree list`。检查 CI、部署脚本、仓库链接和 GitHub Actions 的引用。暂停自动发布。不要依赖 GitHub 重定向来加载 Action。
3. 确认 GitHub 目标名和本地目标目录都未被占用。取得管理员对 GitHub 更名和实际环境切换的明确授权后，停止 Pi-Argonauts 服务和使用旧扩展的 Agent。关闭占用旧目录的编辑器和终端。

## 原地更名并更新远端

管理员在[原仓库设置](https://github.com/hugosol/pi-pidgin/settings)的 **General → Repository name** 中输入 `pi-babel`，选择 **Rename**。在[新仓库](https://github.com/hugosol/pi-babel)确认分支、提交、Issue 和 PR 仍在。不要新建空仓库、强推或重写历史。

从主工作树的父目录打开独立的 PowerShell。以下示例沿用 SSH。HTTPS 克隆改用 `https://github.com/hugosol/pi-babel.git`。每条命令成功后再继续。

```powershell
git -C pi-pidgin remote set-url origin git@github.com:hugosol/pi-babel.git
git -C pi-pidgin remote -v
git -C pi-pidgin ls-remote --exit-code origin HEAD
```

如果 `origin` 另设了推送地址，用 `git -C pi-pidgin remote set-url --push origin git@github.com:hugosol/pi-babel.git` 更新对应地址。保留其他有意配置的镜像。逐个更新其他克隆。确认三仓配套版本都可用后再移动目录。

## 移动目录并修复工作树

```powershell
if (Test-Path -LiteralPath .\pi-babel) { throw '目标目录已存在' }
Rename-Item -LiteralPath .\pi-pidgin -NewName pi-babel -ErrorAction Stop
git -C pi-babel worktree repair
git -C pi-babel worktree list
```

对照原清单检查每个关联工作树。如果也移动了关联工作树，将其新绝对路径传给 `git -C pi-babel worktree repair`。不要用 `prune` 代替修复。进入新目录，执行 `bun install --frozen-lockfile` 和 `bun run typecheck`。

## 更新有效路径

只修改仍指向旧安装的配置项。不要对数据库、会话正文、历史工作目录、旧验收记录或整个用户目录做全文替换。

| 使用位置 | 操作 |
| --- | --- |
| Pi 和 OMP | 更新启动脚本、`-e` 参数和扩展发现目录。保留原来的 `entrypoints/pi`、`pi-auto`、`omp` 或 `omp-auto` 选择。检查 OMP 的 `~/.omp/agent/config.yml`。同一扩展不要同时加载两种模式。 |
| Pi-Argonauts | 在本机 `config.toml` 中把 `core.agent.toolkit` 指向新根目录。检查 Task、Dock、Suite 和脚本中自行填写的绝对路径。通过配置界面或配置文件修改有效引用，保留原 ID。 |
| Pi Durable | 使用 chief 或 Map 时，在新根目录执行 `bun run build:native-workflow -- --outfile ./native/durable-workflow.mjs`，将 `core.agent.pi-durable.native_workflow.module` 指向新产物的绝对路径。与配套宿主一起部署。 |
| 验收和自动化 | 更新 `--toolkit-worktree`、安装声明的 `toolkit_baseline` 和已设置的 `OMP_BASELINE_RECORD_ROOT`。自有测试若使用 `PI_PIDGIN_EFFECT_DUMP`，改用 `PI_BABEL_EFFECT_DUMP`。保留 `PI_ARGONAUTS_*`。 |

## 验证和回退

重启后端和宿主进程。检查 **Config** 解析到的新目录。用独立的 Pi 和 OMP 会话运行 `/connect-bot`，确认面板各登记一次，再用 `/connect-bot off` 断开。使用 Pi Durable 的部署还应从隔离的测试任务确认工具和提示词可以加载。核对已有 Agent、Task、Dock 和历史记录后再恢复自动发布。

任何一步失败都先停止切换。暂停写入并单独保存切换后的新增数据。恢复三仓旧版本、配套产物和已备份的配置。若目录已移动，确认原位置空闲后移回并重新执行 `git worktree repair`。若还要撤销 GitHub 更名，由管理员确认旧名可用后原地改回，再恢复记录中的远端。不要覆盖新增数据。重新核对工作树、服务配置和会话登记后再恢复写入。
