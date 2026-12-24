---
name: hierarchical-route
description: 四档分层路由的 /hierarchical-route 标准作业流程（SOP）。当任务涉及跨 >3 文件扫仓、>300 行阅读、冗长日志分析、>30 行改动、多文件修改或单元测试修复循环时使用；L1 只读摸底，L0 写精确 Spec，L2 分批执行并在 2 轮熔断后交还 L0 根因诊断。
---

# /hierarchical-route — 四档分层路由 SOP

L0（主控）负责规划、Spec 与终审；L1（`opencode-go/hy4-flash#none`）负责只读探索与日志压缩；L2（`opencode-go/deepseek-v4.1-flash#high`）负责编码、单测与修复循环。L2 不可用时按 `fallback_chain` 自动降级。目标是让 L0 上下文只保留结构化摘要、关键 diff 与验证证据。

## 触发与豁免

- 跨 >3 个文件、阅读 >300 行，或分析冗长构建/测试日志 → 先走 L1 摸底。
- 新增/重构 >30 行、多文件修改，或单测与修复循环 → 先写 Spec，再走 L2 执行。
- 单行小改、概念讨论、架构权衡、安全审计 → L0 直接处理，不强行路由。

## 1. L1 摸底

- L0 调用 `route_explore`（`workspace_dir`、`question`，可选 `target_paths`、`max_chars`），查清模块边界、关键文件与行号范围、依赖关系。
- 路由剥离 reasoning，只返回压缩摘要；完整原文写入 `log_path`。
- L0 不整文件重读摘要已经覆盖的内容。

## 2. L0 蓝图

L0 基于摸底摘要产出可验收的 Spec，必须包含：

- 目标与验收标准；
- 允许修改的文件路径白名单（`allowed_files`），越界即停；
- 接口契约：函数签名、输入输出、数据结构与调用约束；
- 边界条件与错误路径；
- `verify_command`：完成后由路由直接执行的权威验证命令。

## 3. L2 分批执行与 2 轮熔断

- 独立子任务拆成多次 `route_implement` 调用，每次只下发一个 Spec、文件白名单和 `verify_command`。
- 路由回收 `modified_files`、`git_diff_stat`、`verify_exit_code`、`verify_errors`，并自动运行验证命令。
- **2 轮熔断（`max_fix_rounds: 2`）**：同一错误连续 2 轮修复仍失败时立即停止，上报根因线索与已尝试内容，禁止盲目重试。L0 必须接管根因诊断、修订 Spec 后再重新下发，可缩小范围或更换验证方式。
- 额度、上下文或服务错误由路由按 `fallback_chain` 自动降级，返回 `fallback_level` 与 `fallback_reasons`。

## 4. L0 终审

- 只审查最终 `git diff --stat`、关键 diff hunk 和验证输出，不整文件重读。
- 确认 `verify_exit_code === 0`；若失败，核对 `verify_errors` 与熔断结论。
- 交付时汇报 `model_used`、`fallback_level`、`modified_files`、`log_path` 与验证证据。

## 辅助工具

- `route_verify`：命令直接执行；失败日志或描述性核验交给 L1 压缩，必要时升级 L2。
- `router_status`：查看 OpenCode 版本、热服务状态、各档模型、变体、超时与 `last_call`。
- `router-config.json` 每次工具调用热加载，修改后下一次调用即生效。
