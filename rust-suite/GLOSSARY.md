# Rust Suite

独立的 OMP 工具集。固定知识来自选定的上游快照，项目知识归各 Cargo 项目所有。

## Language

**Rust mode**:
当前主会话的自动路由开关。关闭后仍能手动调用技能和命令。
_Avoid_: Suite 启用状态、Rust 环境安装状态

**项目 Crate Skill**:
为一个 Cargo 项目的某个精确版本的 crate 生成的专用知识和配套资料。同一 workspace 的成员共享这些资料，同一 crate 的不同版本可以并存。
_Avoid_: 全局技能、上游快照、文档缓存

**文档缓存**:
本机按来源、版本和目标页面暂存的查询资料。资料有时效，可由同一用户的多个会话复用。
_Avoid_: 项目 Crate Skill、固定技能
