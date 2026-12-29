# Codebase Tools

在 Pi Roam 的已有会话里，点击发送键旁的树形图标切换代码探索提示词。默认关。需要会话配置权限。
同一对话共享状态，子代理跟随主对话，只读。开关不安装或启动 codebase-memory-mcp、LSP。

开启后，首个启用轮次注入完整指引，以后每个启用轮次只加提醒。关闭停止新增，不删除已有上下文；
重新开启不会重复初始化。以一轮的首次模型请求为准，工具续跑不重复注入。提示词作为独立历史记录保存，
正常聊天视图不显示正文，不修改输入框、用户消息或附件。

## 从 pi-babel 本地安装

1. 在仓库根目录使用 Bun 1.4.4 执行 `bun install --frozen-lockfile` 和 `bun scripts/build-roam-codebase-tools.ts`。
2. 在 Pi Roam 插件页面添加本目录（`pi-roam/codebase-tools`）为本地插件并应用。
   Windows 下若添加目录时报 `staging it failed`，可改用目录联接：在仓库根目录的 PowerShell 中执行
   `New-Item -ItemType Junction -Path "$HOME\.config\pi\server\default\plugins\pi-babel-codebase-tools" -Target (Resolve-Path .\pi-roam\codebase-tools).Path`，
   然后在插件页应用。请将 `default` 换成实际实例名；两种方式只选一种。
3. 提示词或策略更新后重新执行构建并应用。构建从 `entrypoints/pi-durable/codebase-tools.ts` 读取手动模式定义，
   由框架生成本地 `routing.generated.ts`，不随代码提交。运行时只使用 Roam 提供的 Durable，不启动第二个 Harness。

开发检查：以上构建后，在本目录用 Node 26 执行 `npm ci --ignore-scripts`、`npm run check`、`npm test`。
`npm run test:ui` 需要 Chrome 或 Chromium。测试使用临时 Pi 和模拟模型。
