# Workflow Agent

Map 节点执行者与直接受 chief 委派的Task 执行者使用 Workflow Agent。角色不是新的 Agent 种类。

## Language

**Run（运行）**:
一张 Map 的一次独立运行，持有本次管理者配置、要求、真实 Agent 关联与运行事实；含义沿用 Pi-Argonauts 的 Run，不等于会话的一轮活动。
_Avoid_: Round, Agent, Map, Behavior 实例

**管理者（Manager）**:
一个 Run 中负责选择流程动作、核实交接并显式推进运行的角色，由该 Run 关联的管理者 Agent 承担；它不是 Map 中的业务 node。
_Avoid_: 管理 Behavior, 管理节点, 后台自动调度器

**节点执行者（Node executor）**:
承担某个 node 一次具体执行的 Agent 角色，负责执行工作与报告交接结果；它不是静态 node 定义，也不拥有流程状态操作权。
_Avoid_: node 定义, Task, Behavior

**成果批准（Result approval）**:
针对本次执行成果已达到预期、可以交接的批准事实。人工模式由用户明确确认，自动模式在执行者请求时取得。不等于报告发送、可交接声明或管理者确认交接完成。
_Avoid_: 报告发送批准, 可交接声明, 交接完成

**单次交付（Single delivery）**:
每次 chief 委派仅有一次成功交付。成果已批准且成功报告已保存即完成，不要求 chief 验收。
_Avoid_: 通知送达, 报告重发, 节点交接

**交接完成（Completed）**:
管理者显式确认节点工作可交接、满足下游依赖的运行事实，不表示报告刚被提交、对话停轮或 Agent 已退出。
_Avoid_: 报告已保存, Round 结束, Agent 退出
