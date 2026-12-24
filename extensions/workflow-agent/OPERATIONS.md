# Workflow Agent 部署与故障处置

本文适用于 Pi 和 OMP 上的节点执行与 chief 报告发送。chief 和 Map 管理者使用 [pi-durable 部署](../durable-workflow/README.md#deployment)。工具参数与回执见 [Workflow Agent 协议](README.md)。

## 1. 部署并配置执行入口

1. 部署固定提交的完整源码，在 checkout 根运行 `bun install --frozen-lockfile`。入口不是可独立复制的脚本。不要把其他进程的 `framework/.runtime` 或原生 Session 数据复制到新部署。
2. 在部署 checkout 的 [config.yaml](config.yaml) 配置 Pi-Argonauts endpoint 与各请求预算。配置按入口所在地查找，不会使用业务 cwd 中的同名文件。修改后重启相关 Session。
3. 在 Pi-Argonauts 的 `[tasks].metadata_file` 实际使用的目录中，按执行任务的宿主设置 `node-agent` 固定入口。仅为直接接受 chief 委派的 Task 装配 `chief-report`。使用部署位置的绝对路径，保留原有 Task、Suite 和启动参数，不重复加载同一入口。结束节点不加载普通节点工具。

| 宿主 | Map 节点执行 | 直接受 chief 委派的 Task |
| --- | --- | --- |
| OMP | [`entrypoints/omp-auto/node-agent.ts`](../../entrypoints/omp-auto/node-agent.ts) | [`entrypoints/omp-auto/chief-report.ts`](../../entrypoints/omp-auto/chief-report.ts) |
| Pi | [`entrypoints/pi-auto/node-agent.ts`](../../entrypoints/pi-auto/node-agent.ts) | [`entrypoints/pi-auto/chief-report.ts`](../../entrypoints/pi-auto/chief-report.ts) |

Pi 使用本地安装，并遵守 [workflow-agent 验证基线](../../framework/docs/harness-support.md#pi-workflow-agent-verification-baseline) 的版本下限。OMP 与 Pi 分别核对。独立加载入口可以检查工具是否出现，但只有后端合法启动或派发才能建立角色关联。不要用名称、cwd 或 Owner key 代替 Agent 身份。保留部署所需的 Herdr 原生会话和状态上报项。

## 2. 核对节点成果和报告

使用隔离的后端和新建执行，不使用用户会话或生产数据。普通成果先调用 `approve {}`，再用 `report` 交接。进度、失败和问题可先报告。

1. 对 `auto_approved:false` 的节点，核对原生确认“当前会话的成果是否已达到预期，可以交接并推进后续流程？”。确认没有时限，只有明确 Yes 才批准。拒绝、取消、Session 结束、Agent 断开或无 UI 都不提交批准，也不把执行标记为失败。等待期间若已重试，迟到的 Yes 不会批准新执行。
2. 对 `auto_approved:true` 的节点，确认派发本身没有批准。节点仍须调用 `approve {}`，但不出现确认框。核对后端回执中的 `executionId`、`approved` 和 `approvalSource`。
3. 对两个模式，核对提交者身份、当前执行、正文、`canComplete` 和命名文件地址。批准不生成报告，报告也不自动完成节点。让管理者按当前执行的批准与报告显式完成交接。
4. 对 `chief-report`，用直接委派的 Task 核对完整发送预览。发送和重发都无限期等待原生确认，只有明确 Yes 才发送。确认报告保存后，即使通知失败也不要重复提交。需要重发时，由原发送方按用户明确要求执行 `chief_resend_report`，核对原报告并取得新的原生确认。

## 3. 先查事实，再明确动作

| 现场 | 维护操作与核对 |
| --- | --- |
| 入口无法加载或没有工具 | 核对已安装宿主、依赖、绝对路径、配置诊断和 `entrypoints/startup/auto.yaml`。切换 owner 不重新消费进程的自动启用默认值。 |
| 无关联、角色错误或歧义 | 核对后端 Task 类型、派发或委派记录、原生 Session 与 Agent 的关联。保留后端拒绝，不新建连接绕过。 |
| 批准失败或结果不确定 | 读取当前 execution 的批准事实。不要选择错误的模式，也不要批准替代执行。 |
| `saved:true` 且通知失败 | 保留报告 ID 与失败原因。报告仍已保存；由管理者或 chief 核对原报告，不重做工作或仅因通知失败重复提交。 |
| 取消、断流、超时或回执不完整 | 核对已保存的报告、当前执行与已发生的外部效果。客户端错误不证明服务端回滚。 |

Agent 接入 token 授权本次在线接入；原生 `sessionId` 用于恢复和取消旧请求，不是业务授权。手动 off/on 创建的是另一 Agent，不继承原关联。要延续原 Agent，须使用受管 Resume。不要把服务直接暴露到不受信任的网络。

## 4. 隔离验证

```text
bun test tests/workflow-agent/node-approval.test.ts tests/workflow-agent/free-report.test.ts tests/workflow-agent/chief-report-recovery.test.ts
bun test tests/harness-dock/native-node-report.test.ts tests/harness-dock/native-chief-report.test.ts tests/harness-dock/native-chief-resend.test.ts
bun test tests/harness-dock/node-report.test.ts tests/harness-dock/node-report-contract.test.ts
```

工具协议检查和受控宿主测试不证明真实模型判断或生产授权。真实后端用例须显式选择本次配对的隔离 `pi-argonauts` checkout，使用其 `safe_shutdown_shell` 和 `herdr-fixture`，不要使用生产后端。依赖与证据规则见 [测试约定](../../docs/agents/testing.md)。保存回执、实际文件和原始错误，不保存接入 token。
