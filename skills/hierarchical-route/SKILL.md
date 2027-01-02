---
name: hierarchical-route
description: 强制四档分层路由的 /hierarchical-route 标准作业流程（SOP）。所有代码库探索必须走 L1（route_explore）、所有工作区代码改动必须先由 L0 写精确 Spec 再走 L2（route_implement）、所有验证走 route_verify，并配合本地插件可视化看板（router_dashboard）实时监控委派拓扑与任务列表。
---

# /hierarchical-route — 强制四档分层路由 SOP（Local 插件版）

L0（主控）负责规划、精确 Spec 与终审；路由按**全局活跃并发数**动态选择免费优先或直走付费：L1 单并发优先 `opencode/hy4-flash-free#medium`（多并发 ≥ 2 直走 `opencode-go/hy4-flash#medium`）；L2 单并发优先 `opencode/deepseek-v4.1-flash-free#high`（多并发 ≥ 2 直走 `opencode-go/deepseek-v4.1-flash#high`）；Swarm 统一默认走付费 `opencode-go/deepseek-v4.1-flash#high`。

## 强制委派策略（Hook 级硬约束 + 适度放宽）

本插件通过根目录 `hooks.json` 的 `PreToolUse` Hook 强制执行分层路由（支持 `{ hookEventName, toolCall }` 与 `{ hook_event_name, tool_name, tool_input }` 两种负载格式）：

- **强制 L1 探索**：禁止 L0 直接全文件读取（>120 行）或全局搜索工作区；所有扫仓与日志分析必须调用 `route_explore`（默认 `#medium` reasoning）。
- **强制 L2 实现 + 适度放宽**：所有超出放宽范围的代码修改必须先写 Spec，再调用 `route_implement`。Hook 仅允许：`*.md`、Artifact/日志/临时 Spec、轻量级配置文件（`*.json` / `*.yaml` / `*.yml` / `*.toml` / `*.ini` / `*.env.example`，且现有文件与写入内容均 <= `max_direct_config_bytes: 51200` 与 `max_direct_config_lines: 500` 行），以及对**已存在**常规文件的 **<= 20 行**（`max_direct_edit_lines`）原地编辑（仅 `replace_file_content` / `multi_replace_file_content` / `edit_file` / `apply_patch`）。
- **明确阻断**：锁文件（`package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`Cargo.lock`、`composer.lock`、`poetry.lock`、`bun.lock`、`bun.lockb`、`npm-shrinkwrap.json`、`shrinkwrap.json`、`flake.lock`、`uv.lock`，大小写不敏感）、超大配置、新建/覆盖/删除代码文件（`write_to_file` / `create_file` / `delete_file`）一律必须委派 L2。
- **派发前极简汇报（每次必报，长对话亦不可省略）**：每次派出子代理（`route_explore` / `route_implement` / `route_swarm` / `route_review` / 委派型 `route_verify`）前，先用一句话向用户极简汇报派出的子代理数量与使用模型（例：`派出 1 个 L1 探索子代理（单并发优先 opencode/hy4-flash-free#medium）` 或 `并行派出 2 个 L2 实现子代理（多并发直走 opencode-go/deepseek-v4.1-flash#high）`）。
- **仅纯概念问答 / 架构讨论 / Artifact 编写**留在 L0 直接完成；绝不整文件重读已覆盖摘要的内容。

## 异步任务句柄与历史任务恢复（防 3 分钟 MCP 超时）

- 长任务（多文件实现、Swarm、大范围探索/评审）传 `async: true`（CLI `--async`），立即返回 `status: "running"` 与 `task_id`，避免 MCP 客户端 ~3 分钟超时断开。
- 用 `route_wait`（CLI `wait`，`task_id`、可选 `wait_sec`，默认 30s、上限 120s）等待完成或轮询进度；等待超时不会取消任务。
- 用 `route_cancel`（CLI `cancel`，`task_id`）取消并在服务端回收 MCP 中止/取消信号与子进程组。
- 断连或跨进程恢复：`router_task`（CLI `task`）按 `task_id` 查询状态/摘要/`session_id`/`log_path`/进度/修改文件；`router_recent_tasks`（CLI `recent-tasks`，支持 `limit` / `status` / `tool`）列出最近任务，从持久化状态找回结果。

## L0 均衡路由策略（免费优先 + 会话级付费切换 + 变体缓存）

- 常规探索先走免费层；遇到免费额度限制（含 `FreeLimitGoActiveError`）会记录全局冷却（Go active 扩展冷却 2h），冷却期内自动跳过免费层。
- **会话级免费→付费切换（conversation-scoped）**：同一会话在免费层额度耗尽/失败并切换到付费后，按 `conversation_paid_ttl_sec`（默认 `86400`s）缓存付费偏好，TTL 内后续调用直接优先付费，避免反复探测已耗尽免费模型。
- L0 对**复杂、多文件或延迟敏感**任务动态传 `prefer_paid: true`（CLI `--prefer-paid`），跳过免费层直走付费高可靠链路。
- 小型单文件编辑 / 轻量补丁在 `route_implement` 使用 `profile: "coder_fast"`（CLI `--profile coder_fast`）降低延迟；复杂改动使用 `coder`。
- **Variant unavailable 缓存**：遇到 `Variant unavailable` 先去掉 `#variant` 同模型重试一次，并按 `variant_unavailable_ttl_sec`（默认 `1800`s）缓存该变体不可用状态，避免短时间重复失败尝试。

## 可靠性与进度默认值

- **同步预算与自动后台化**：单次同步调用默认 150s deadline（`sync_deadline_sec`），`auto_background_on_sync_deadline: true` 时在触及同步 deadline 前自动转为后台任务句柄（`status: "running"` + `task_id`），超时返回可恢复结果。
- **空闲挂起超时**：60s 无输出空闲超时（`idle_timeout_sec`），避免子进程静默挂起。
- **写锁排队快速失败**：写锁等待默认 15s（`write_queue_timeout_sec`），超时直接返回 `status: "busy"` 与 `busy_holders`。
- **0-token 实时进度**：L2 超时进度默认从 NDJSON 事件流提取（`progress_check_mode: "ndjson"`），不额外消耗模型 token。
- **常驻热服务**：自动复用/启动持久化 warm `opencode serve`（默认 `http://127.0.0.1:4099`），降低冷启动延迟。
- **探索模型与大文件规则**：L1 explore 使用 `#medium` reasoning；>100KB 的大文件（日志、JSONL、JSON dump、DB、minified bundle）禁止分段顺序读取，必须用只读脚本/命令（`rg`、`head/tail`、`jq`、`python3 -c`、`node -e` 等）定向提取。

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

## 3. L2 分批执行 / Swarm 并行分片与 2 轮熔断（强制）

- 独立子任务拆成 `route_implement` 调用，每次下发精确 Spec、文件白名单与 `verify_command`（可传 `profile` 覆盖模型档位，或设 `review_after_verify: true` 在验证通过后自动触发 L3 Critic 评审）。
- **批量并行分片（`route_swarm`）**：当 SOP 已锁定、需对多个独立文件/模块并行审计（`mode: "readonly"`）或批量改造（`mode: "write"`）时，直接调用 `route_swarm`（默认 `coder: opencode-go/deepseek-v4.1-flash#high`，可显式覆盖 `explore`）。`write` 模式下非 worktree 要求各分片 `allowed_files` 非空且两两互斥；开启 `isolate_worktree: true` 时在独立 worktree 执行，**Swarm 部分失败保留**：无冲突的成功分片自动合并并清理，有冲突或失败的分片 patch 保留在 `log_dir` 交由 L0 处理，绝不丢弃已成功的部分结果。
- **2 轮熔断（`max_fix_rounds: 2`）**：同一错误连续 2 轮修复仍失败时立即停止，上报根因线索与已尝试内容，禁止盲目重试。L0 必须接管根因诊断、修订 Spec 后再重新下发。
- 额度、上下文或服务错误由路由按当前并发档位链自动降级，返回 `fallback_level` 与 `fallback_reasons`。

## 4. L3 Critic 异构对抗评审（`route_review`，轻量默认 + 推荐触发 + 软拦截）

- **轻量级 L3 Critic 默认**：复杂 Spec 定稿前（`mode: "spec_review"`）、跨多文件/高风险改动后（`mode: "diff_review"`，或 `review_after_verify: true`）或重要文档定稿前（`mode: "doc_review"`），默认按需发起单次只读 L3 Critic 评审，不增加额外仪式；调用 `route_review`（严格只读，默认 `opencode-go/glm-5.3#max` 纯文本 600s/200K，多模态与回退 `opencode-go/kimi-k3.1-pro#high` 600s/262K；L4 取证单并发优先 `opencode/muse-ember-1.1-free`，多并发 ≥ 2 直走 `opencode-go/muse-ember-1.1`，3min 只读）。重大前端改动或独立视觉/设计评审自动走 `kimi-k3.1-pro#high`；PDF/辅助截图由 L4 描述供 `glm-5.3#max`；Kimi 失败降级 L4 + `glm-5.3#max`（L4 也失败则纯文本并标注未评审）；支持 `--multimodal` / `--no-multimodal` / `--attachment`。
- 派发前极简汇报示例：`派出 1 个 L3 Critic 对抗评审子代理（opencode-go/glm-5.3#max；多模态 opencode-go/kimi-k3.1-pro#high）`、`并行派出 4 个 Swarm 分片子代理（coder: opencode-go/deepseek-v4.1-flash#high）`。
- 若返回 `verdict: "BLOCK"`，L0 应优先修复 `blocking_issues` 或向用户明确说明放行理由，最终裁决权归 L0。

## 5. L0 终审与看板观测

- 只审查最终 `git diff --stat`、关键 diff hunk、评审结论与验证输出，不整文件重读。
- 确认 `verify_exit_code === 0`；若失败，核对 `verify_errors` 与熔断结论。

## 6. 主控主导动态工作流与作用域黑板（`route_workflow` / `router_blackboard`）

- **调度升级**：单步任务继续直接用 `route_explore` / `route_implement` / `route_verify` / `route_review` / `route_swarm`；多阶段串联任务（并行探索、条件分支 `when`、分批实现、验证+评审闭环与受控返工）优先用 `route_workflow` 一次编排执行，中间过程在内部过滤流转，仅在完成、熔断或需主控拍板（`paused_for_orchestrator`）时返回精简结果。
- **克制防死循环与原位续跑**：验证修复最多 2 轮、评审 `BLOCK` 自动返工默认最多 1 轮、工作流总返工上限 3 轮；并行分支遇致命阻塞时保留无依赖在跑分支成果并跳过受影响下游，主控通过 `route_workflow(resume=true, workflow_id=..., decisions=[...])` 写入权威裁决并原位续跑。
- **作用域黑板（严格非调度边界）**：`route_workflow` 与独立 `route_swarm` 均默认创建独立隔离黑板，仅用于四类结构化信息互通（`finding` 发现 / `contract` 契约变更 / `review` 评审 / `blocker` 阻塞告警）。主控可通过 `router_blackboard`（`read` / `write` / `resolve` / `list`）预置全局契约或写入裁决；子代理严禁借黑板调度或拉起新任务；任务终态自动归档为只读。

## 辅助工具与本地可视化看板

- `router_dashboard`：查看/启停本地插件可视化看板（默认 `http://127.0.0.1:4098`），以**纯只读、极简克制**界面实时展示**动态会话拓扑**、**工作流阶段推进图**（顺序/并行泳道、状态、返工与耗时）以及选中工作流/Swarm 的**黑板信息流面板**（按 4 类筛选，置顶高亮阻塞告警与契约变更，历史任务支持只读回溯）。
- `route_verify`：命令直接执行（通过则 0 token）；失败日志或描述性核验交给 L1 压缩，必要时升级 L2。
- `router_status`：查看 OpenCode 版本、热服务状态、并发上限、工作流与黑板护栏、L3 Critic、Swarm 档位、强制路由策略、看板地址与 `last_call`。
- `router-config.json` 每次工具调用热加载，修改后下一次调用即生效。

