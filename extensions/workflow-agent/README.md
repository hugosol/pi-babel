# Workflow Agent：node-agent 与 chief-report

Pi 和 OMP 继续执行 Task 和 Map 节点。`node-agent` 为后端派发的 Map 节点提供成果批准和交接报告；`chief-report` 为直接受 chief 委派的 Task 提供报告和重发。chief 和 Map 管理者只在 [pi-durable 原生工作流](../durable-workflow/README.md#deployment) 中运行。加载执行入口不授予流程管理权。

部署、核对与故障处置见[操作手册](OPERATIONS.md)。Run、节点执行者与交接完成的区别见[领域词汇](GLOSSARY.md)。

## 安装与自动加载

| 宿主 | `node-agent` | `chief-report` |
| --- | --- | --- |
| OMP | [`entrypoints/omp-auto/node-agent.ts`](../../entrypoints/omp-auto/node-agent.ts) | [`entrypoints/omp-auto/chief-report.ts`](../../entrypoints/omp-auto/chief-report.ts) |
| Pi | [`entrypoints/pi-auto/node-agent.ts`](../../entrypoints/pi-auto/node-agent.ts) | [`entrypoints/pi-auto/chief-report.ts`](../../entrypoints/pi-auto/chief-report.ts) |

使用完整 checkout 和锁定依赖，不单独复制入口。自动启动的初始启用值来自 [auto.yaml](../../entrypoints/startup/auto.yaml)。每个进程只消费一次自动策略，已有 Session 保留记录的启用值。加载工具不建立 Run 或委派关联；后端使用当前 Agent 接入和真实派发、委派记录授权。

## 首次工具指引与输入边界

`Task.prompt` 描述固定职责。后端分别提供本次 Run 背景、节点委托、已解析的材料地址与输出要求。扩展只追加各自的[节点指引](node-agent/shared-logic/prompts/init.md)或 [chief 报告指引](chief-report/shared-logic/prompts/init.md)，不重写业务输入，不复制完整 Map、上游对话或材料正文。结束节点把 Agent 交给用户，不加载普通节点指引或工具。

隐藏的持久化指引身份是 `node-agent:tools` 与 `chief-report:tools`。首次启用遵循公共 `first-enabled-run` 的分支历史规则。普通轮次、恢复和切回原 Session 不重复追加。

## 稳定配置

修改部署 checkout 中的 [config.yaml](config.yaml)，然后重启相应 Session。配置不从任务 cwd、环境变量或 endpoint 自动发现回退。缺少字段、错误类型、非法 YAML 或文件不可读均会报告配置错误。

```yaml
endpoint: http://127.0.0.1:18787
requestTimeoutMs: 30000
collectTimeoutMs: 5460000
```

- `endpoint` 是实际 Pi-Argonauts 的基地址。
- `requestTimeoutMs` 包含普通 HTTP 请求及完整响应正文的传输预算。
- `collectTimeoutMs` 保留为公共配置字段。节点与 chief 报告工具不使用它。

## approve 成果批准

正常成果先调用无参数 `approve {}`，再报告。进度、问题和失败可先报告。批准工具通过 `POST /api/workflow/node/context` 读取后端冻结的 `executionId`、`autoApproved`、`approved` 和 `approvalSource`。查询失败不推定自动模式，也不以当前 Map 或提示词猜测。

- `autoApproved:true` 时，主动提交 `POST /api/workflow/node/approve`，指定原 `executionId` 及 `source:"auto"`，不打开确认。
- `autoApproved:false` 时，原生确认只问“当前会话的成果是否已达到预期，可以交接并推进后续流程？”。只有明确 Yes 才提交原 `executionId` 和 `source:"manual"`。聊天同意不能代替原生确认。
- 人工确认没有时限。拒绝、关闭、取消、Session 结束、Agent 断开或无 UI 都不提交。等待期间没有后端请求或 Run 锁。重试创建的新执行不继承旧批准；迟到的 Yes 不得改为批准新执行。
- 成功回执须对应原 `executionId`、`approved:true` 和实际 `approvalSource`。批准不生成报告，不完成节点，也不启动下游。

## report 协议与交接

在 Pi 和 OMP 中直接调用 `report`、`approve`、`chief_report` 和 `chief_resend_report`。如果无法核对本轮调用，或执行参数与调用记录不一致，工具在发送前拒绝操作。`difference` 标出首处可核实的差异，不回显参数值。

保存成功后，以服务端回执为准。回执未包含交接声明或文件信息时，`submitted` 补充提交时的 `canComplete`（节点）或 `result`（chief）及 `outputCount`。提交的文件数不代表已接收的文件数。

`report` 接受字符串 `body`、必填严格布尔值 `can_complete`，以及普通 Task 节点可选的 `outputs`：

```json
{"body":"摘要已生成，可供下游使用；限制：未经过生产验证。","can_complete":true,"outputs":[{"id":"summary","path":"E:/artifacts/summary.txt"}]}
{"body":"源数据不全，需要用户补齐后继续。","can_complete":false}
```

正文说明结论、阻塞、部分效果、限制和需要的干预。详细成果留在文件中。`outputs` 使用本次冻结声明中的局部 ID 和实际绝对路径。只有 `can_complete:true` 的报告更新候选文件。同 ID 更正地址，省略的 ID 保留，新执行不继承旧地址。回执的 `received` 列出本次接收项，`missing` 列出累计仍缺的成果名。已批准的执行无需为更正再次批准。重复 ID 或未声明 ID 不部分保存。原生子 Map 的正式交接使用已完成子 Map 的公开成果，由 pi-durable 处理。

工具向 `POST /api/workflow/node/report` 提交 `{agentId,body,canComplete,outputs?}`。`agentId` 来自当前在线接入。模型不能提供执行身份、Run 或接收者。扩展拒绝旧请求形状、字符串布尔值、多余身份字段和错误类型，不替调用者转换或补齐。报告不询问发送确认，不改变批准状态。管理者仍须显式完成交接；`can_complete:true`、报告已保存、停轮和退出都不是 completed。

| 回执 | 含义 |
| --- | --- |
| `saved:false` | 保存失败。保留原拒绝和诊断。 |
| `saved:true`，通知或诊断失败 | 报告仍已保存。保留原 ID 与失败原因，不仅因辅助操作失败而重复报告。 |
| `notification.status:"submitted"` | 通知输入已提交，不证明已读或节点已完成。 |
| 无有效保存回执 | 结果不确定。先查报告或执行记录，不把网络错误解释为回滚。 |

## chief 报告发送

后端只为实际接受 chief 直接委派的 Task 装配 `chief-report`。同一 Task 的其他 Agent 不获资格。Map 管理者及其最终结果由 pi-durable 处理；内部节点仍用 `report` 向自己的管理者交接。

`chief_report` 向 `POST /api/chief/reports` 发送 `{agentId,body}`，不接受接收者或归属字段。`body` 包含非空 `background`、`execution`、`summary`，`result: "success"|"failure"|"blocked"`，以及 `deliverables: string[]` 与 `pendingDecisions: string[]`。无项显式给 `[]`。Task 可以用 `outputs: [{id,path}]` 提交实际文件绝对地址；成功交付须满足委派的文件要求。失败或受阻可报告实际部分文件，也可以不附文件。

发送和重发都在原生确认框中预览完整载荷。确认没有时限，只有明确选择 Yes 才发送。拒绝、取消、关闭、Session 结束、Agent 断开或无确认能力时不发送。不自动重试。`saved:true` 后通知失败不撤销保存；`submitted` 不等于 chief 已接收、已呈现或用户已读。

只有用户在原发送方 Agent 明确要求重发时，使用 `chief_resend_report {"id":"原报告ID"}`。工具先通过 `GET /api/tools/chief/reports/{id}` 读取并预览原报告，再原生确认本次 `POST /api/chief/reports/{id}/resend`。不接受改写正文或身份参数。已接收时后端返回原接收事实，不再通知。未发送本次重发不抹去原保存事实。要改正文，应新建报告并重新确认。

## 故障、取消与信任边界

接入 token 不进入模型、工具参数、确认预览或历史。后端校验在线 Agent 接入后，再核对执行、角色和委派资格。手动 off/on 不继承原 Agent 归属，继续原工作须使用受管 Resume。

请求取消覆盖响应正文。Session 结束会停止该 Session 的请求，不能证明后端未接受。扩展保留非 2xx 正文与部分效果。传输失败、超时、解析失败及不完整回执不伪造成功，也不自动重复发送。部署和验证命令见[操作手册](OPERATIONS.md)。
