---
name: hierarchical-route
description: 强制四档分层路由的 /hierarchical-route 标准作业流程（SOP）。所有代码库探索必须走 L1（route_explore）、所有工作区代码改动必须先由 L0 写精确 Spec 再走 L2（route_implement）、所有验证走 route_verify，并配合本地插件可视化看板（router_dashboard）实时监控委派拓扑与任务列表。
---

# /hierarchical-route — 强制四档分层路由 SOP（Local 插件版）

L0（主控）负责规划、精确 Spec 与终审；L1（`opencode-go/hy4-flash#none`）负责只读探索与日志压缩；L2（`opencode-go/deepseek-v4.1-flash#high`）负责编码、单测与修复循环。L2/L1 不可用时按 `fallback_chain` 自动降级。

## 强制委派策略（Hook 级硬约束）

本插件通过根目录 `hooks.json` 的 `PreToolUse` Hook 强制执行分层路由：

- **强制 L1 探索**：禁止 L0 直接全文件读取（>120 行）或全局搜索工作区；所有扫仓与日志分析必须调用 `route_explore`。
- **强制 L2 实现**：禁止 L0 直接修改工作区代码文件（不论改动行数）；所有代码修改必须先写 Spec，再调用 `route_implement`。
- **派发前极简汇报**：每次派出子代理（`route_explore` / `route_implement` / 委派型 `route_verify`）前，顺手用一句话向用户极简汇报派出的子代理数量与使用模型（例：`派出 1 个 L1 探索子代理（opencode-go/hy4-flash#none）` 或 `并行派出 2 个 L2 实现子代理（opencode-go/deepseek-v4.1-flash#high）`）。
- **仅纯概念问答 / 架构讨论 / Artifact 编写**留在 L0 直接完成。

## 1. L1 摸底（强制）

- L0 调用 `route_explore`（`workspace_dir`、`question`，可选 `target_paths`、`max_chars`），查清模块边界、关键文件与行号范围、依赖关系。
- 路由剥离 reasoning，只返回压缩摘要；完整原文写入 `log_path`。
- L0 仅在必要时按行号范围（<= 120 行）定向查看或读取 `log_path`。

## 2. L0 蓝图

L0 基于摸底摘要产出可验收的 Spec，必须包含：

- 目标与验收标准；
- 允许修改的文件路径白名单（`allowed_files`），越界即停；
- 接口契约：函数签名、输入输出、数据结构与调用约束；
- 边界条件与错误路径；
- `verify_command`：完成后由路由直接执行的权威验证命令。

## 3. L2 分批执行与 2 轮熔断（强制）

- 独立子任务拆成多次 `route_implement` 调用，每次只下发一个 Spec、文件白名单和 `verify_command`。
- 路由回收 `modified_files`、`git_diff_stat`、`verify_exit_code`、`verify_errors`，并自动运行验证命令。
- **2 轮熔断（`max_fix_rounds: 2`）**：同一错误连续 2 轮修复仍失败时立即停止，上报根因线索与已尝试内容，禁止盲目重试。L0 必须接管根因诊断、修订 Spec 后再重新下发。
- 额度、上下文或服务错误由路由按 `fallback_chain` 自动降级，返回 `fallback_level` 与 `fallback_reasons`。

## 4. L0 终审与看板观测

- 只审查最终 `git diff --stat`、关键 diff hunk 和验证输出，不整文件重读。
- 确认 `verify_exit_code === 0`；若失败，核对 `verify_errors` 与熔断结论。
- 交付时汇报 `model_used`、`fallback_level`、`modified_files`、`log_path` 与验证证据。

## 辅助工具与本地可视化看板

- `router_dashboard`：查看/启停本地插件可视化看板（默认 `http://127.0.0.1:4098`），实时展示动态委派拓扑结构（L0 → L1/L2/Direct Shell → Fallback 链）与任务列表/日志详情。
- `route_verify`：命令直接执行（通过则 0 token）；失败日志或描述性核验交给 L1 压缩，必要时升级 L2。
- `router_status`：查看 OpenCode 版本、热服务状态、强制路由策略、看板地址、各档模型、变体、超时与 `last_call`。
- `router-config.json` 每次工具调用热加载，修改后下一次调用即生效。
