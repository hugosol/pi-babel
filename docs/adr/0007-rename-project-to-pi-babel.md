---
status: accepted
---

# 将 pi-pidgin 更名为 Pi-Babel

巴别塔的建造者起初说着同一种语言。`omp`、`pi` 和 `pi-durable` 各自演化出了不同的表达方式。Pi-Babel 取意于建塔时的共同语言，让不同宿主上的同一种扩展行为具有[共同语义](../../framework/GLOSSARY.md)。

## 决定

产品展示名为 `Pi-Babel`，仓库、目录和包名为 `pi-babel`。代码按语言惯例使用 `PiBabel`、`piBabel` 或 `pi_babel`。属于本项目的环境变量和运行时标识分别使用 `PI_BABEL_` 和 `pi-babel.` 前缀。

`pi-argonauts` 和 `pi-argonauts-tester` 保留各自的名称，与 `pi-babel` 同步更新接入路径、测试和现行文档。扩展命令、Pi-Argonauts 的环境变量和业务协议不变。保留历史 ADR、票据、验收证据和 Git 历史原文。

## 取舍

保留旧名可以让三个仓库分批升级，但新旧扩展可能在同一进程中使用不同的标识，无法共享连接状态。三个仓库统一切换，不提供旧名别名或旧路径回退。切换时重启相关进程，不混用新旧版本。

先完成三仓联调，再由管理员在 GitHub 原地更名，更新 Git 远端，最后移动本地主工作树并修复关联工作树。GitHub 和真实环境的变更需要单独确认。
