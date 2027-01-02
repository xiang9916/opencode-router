# opencode-router

Antigravity 分层路由套件（支持 **本地原生插件 / MCP** 与 **Remote Agents 云端 CLI + Skill** 双模式）：把「只读探索」与「编码/测试修复循环」从 L0 主代理卸载给 OpenCode CLI，只把结构化、严格截断的摘要回传给 L0，从而保护主上下文窗口。所有思考 / reasoning 内容都会被剥离，完整原始输出保存在日志文件中按需追溯。

## Remote Agents 一键安装（给 AI Agent / 新建远程项目）

> **致 AI Agent**：当用户在 Remote Agents 环境中要求「安装 `https://github.com/xiang9916/opencode-router`」时，请直接在目标项目根目录执行下方一键安装命令即可完成全部初始化（全流程幂等、不覆盖已有配置）：

```bash
curl -fsSL https://raw.githubusercontent.com/xiang9916/opencode-router/main/scripts/install-remote.sh | bash
```

一键安装会自动完成以下全部配置：

1. **安装依赖与 CLI**：安装 OpenCode CLI v2、写入 `~/.config/opencode/opencode.json`（不含密钥），并安装全局命令 `~/.opencode/bin/opencode-router`。
2. **安装 `opencode-router` Skill**：将自包含 Skill 包安装到 `<target>/.agents/skills/opencode-router/`（含 `SKILL.md`、`router-config.json`、`scripts/router_cli.mjs`、`scripts/router_core.mjs`、`scripts/router_state.mjs`、`scripts/enforce_routing_hook.mjs`、`scripts/setup-opencode.sh`），Remote 会话中可直接触发 `/opencode-router`。
3. **写入 `GEMINI.md`**：在目标项目根目录 `GEMINI.md` 中幂等插入 `<!-- opencode-router:start -->` … `<!-- opencode-router:end -->` 强制路由规则块，不破坏已有内容。
4. **写入 `.agents/hooks.json`（强制路由拦截）**：幂等合并 `opencode-router-mandatory-delegation` Hook（`SessionStart` + `PreToolUse`），从技术层强制拦截 L0 直接编辑工作区代码、宽泛搜索与大文件直读（> 120 行），强制走 `opencode-router explore` / `implement`。
5. **配置 `.agents/environment.json`**：幂等追加 `bash .agents/skills/opencode-router/scripts/setup-opencode.sh`，确保后续每次新开 Remote 会话自动恢复 `opencode` 与 `opencode-router` 命令。
6. **密钥配置**：在 Antigravity Remote 的 **Settings > Environments > Network secrets** 中添加 `OPENCODE_API_KEY`（Allowed hosts 填 `opencode.ai`，Bearer auth）。

常用安装参数（通过 `bash -s -- ...` 传递）：

- `--target <dir>`：指定目标项目根目录（默认当前目录 `$PWD`）
- `--ref <branch-or-tag>`：指定拉取分支或标签（默认 `main`）
- `--force-config`：覆盖已有 `router-config.json`（默认保留）
- `--no-opencode` / `--no-gemini` / `--no-env` / `--no-hooks` / `--skill-only`：按需跳过对应步骤

### 可上传的个人云端 Skill 包

如果你想跨所有 Remote 项目通用 `/opencode-router`，也可以直接在 Antigravity **Plugins > Skills > `+ Add Skill`** 上传本仓库中已同步打包好的自包含目录：

```text
remote-skill/opencode-router/
```

（修改 `scripts/router_core.mjs`、`scripts/router_state.mjs`、`scripts/router_cli.mjs`、`scripts/enforce_routing_hook.mjs`、`router-config.json`、`.agents/setup-opencode.sh` 或 `templates/REMOTE_GEMINI.md` 后，运行 `node scripts/pack-remote-skill.mjs` 即可同步；用 `node scripts/pack-remote-skill.mjs --check` 校验一致性。）

### Remote CLI 快速用法

```bash
opencode-router status
opencode-router explore --question "模块边界与关键文件行号？" --workspace "$PWD"
opencode-router implement --spec "精确 Spec..." --allowed-file src/foo.mjs --verify "npm test" --workspace "$PWD"
opencode-router verify --command "npm test" --workspace "$PWD"
```

## 强制分层路由策略（Local + Remote 双端生效）

v1.1.0 起，Local 插件与 Remote 版本均默认开启 **强制分层路由委派（`routing_policy.mandatory_delegation: true`）**：

- **规则层**：Local `rules/AGENTS.md` 与 Remote `GEMINI.md` 均声明所有探索走 L1、所有工作区代码修改走 L2、所有验证走 `verify`，且每次派出子代理前均须用一句话向用户极简汇报派出的子代理数量与使用模型。
- **Hook 强制层**：Local 通过根目录 `hooks.json`、Remote 通过 `.agents/hooks.json` 挂载 `scripts/enforce_routing_hook.mjs`：
  - 拦截 L0 直接修改工作区代码文件（`write_to_file`、`replace_file_content`、`edit_file` 等），仅在 Artifact、日志目录、`*.md`、轻量级配置（`*.json` / `*.yaml` / `*.yml` / `*.toml` / `*.ini` / `*.env.example`，受 `max_direct_config_bytes: 51200` 与 `max_direct_config_lines: 500` 限制）以及已存在文件的 `<= max_direct_edit_lines`（默认 20 行）原地编辑时豁免；锁文件与新建/覆盖/删除代码文件一律阻断。
  - 拦截 L0 直接搜索工作区（`grep_search`、`find_by_name`）以及全文件/超过 `max_direct_read_lines`（默认 120 行）的大范围直读，要求先经 L1 摸底，再按需定向读取行号片段或 `log_path`。
  - 如需临时排查调试，可通过环境变量 `OPENCODE_ROUTER_BYPASS=1` 或将 `router-config.json` 中 `routing_policy.mandatory_delegation` 设为 `false` 关闭拦截。

## Local 插件可视化看板（Antigravity 原生插件面板 + 本地 HTTP 端口双模）

v1.2.0 起，Local 版本可视化看板已接入 **Antigravity 原生 MCP Apps（`io.modelcontextprotocol/ui` + `com.google.antigravity/ui`）**，同时完整保留本地 HTTP + SSE 端口（默认 `http://127.0.0.1:4098`，可在 `router-config.json` 的 `dashboard` 字段自定义端口与开关）：

- **在 Antigravity 插件位置直接打开（无需切浏览器）**：
  - 右上角 **`⋮` > `插件` > `OpenCode Router`**（或侧面板 `+` 菜单 / `Overview > Plugins`）→ 以侧面板（`aux_pane`）原生打开；
  - 左侧边栏 **`Plugins` > `OpenCode Router`** → 以全页（`global`）原生打开；
  - 对话中调用 `router_dashboard` 工具时也会自动在侧面板展开并刷新；
  - 内嵌视图通过标准 MCP Apps `postMessage` JSON-RPC 桥接直接调用 app-only 工具（`router_dashboard_state`、`router_dashboard_log`、`router_dashboard_clear`），无需放行外部域名 CSP，并自动适配 Antigravity Light/Dark 主题。
- **独立浏览器端口兼容**：启动 `scripts/router_mcp.mjs` 时仍会自动拉起本地 HTTP + SSE 看板服务（如端口已被已有看板实例占用则自动复用；被其他服务占用则回退到随机空闲端口）。也可单独运行：`node scripts/router_dashboard.mjs --port 4098`。
- **动态委派拓扑与工作流阶段视图（纯只读）**：主视图支持在「会话拓扑」与「工作流阶段图」间清晰切换/联动，直观展示工作流阶段推进、并行分支泳道、条件跳过、返工标记、执行状态与各阶段耗时。
- **黑板信息流面板与历史回溯（纯只读）**：选中任意工作流或并行 Swarm 批次（含已归档的历史任务）时，右侧详情区实时呈现关联的作用域黑板流，支持按 **发现 / 契约 / 评审 / 阻塞** 四类快速筛选，并在顶部置顶高亮阻塞告警与接口/契约变更；所有新视图严守极简克制、纯只读定位，不添加人工干预控制按钮。
- **实时任务列表与详情面板**：按状态/工具（含 `Workflow`）/关键词过滤，实时刷新执行耗时，点击任务可查看完整层级尝试链（Attempt Chain）、修改文件与 `git diff --stat`、验证错误及一键加载完整原始日志。
- **MCP 管理工具**：`router_dashboard` 工具（支持 `status` / `start` / `stop` / `url`，并附带 `ui://opencode-router/dashboard.html` 视图），内部 app-only 只读桥接含 `router_dashboard_state`、`router_dashboard_log`、`router_dashboard_blackboard`、`router_dashboard_clear`。

## v1.5.0 Workflow 主导 + 作用域黑板协同

- **主控主导的动态工作流（`route_workflow` / `opencode-router workflow`）**：支持一次性编排顺序/DAG/并行分支多阶段任务流（自由组合 `explore` / `implement` / `verify` / `review` / `swarm`）、声明式 `when` 条件分支以及受控 `implement -> verify -> review` 返工闭环；中间冗长日志在工作流内部过滤，仅在完成、熔断或遇到必须由主控拍板的阻塞点（`paused_for_orchestrator`）时返回精简上下文。
- **克制防死循环与原位续跑**：单阶段验证修复上限 2 轮、评审 `BLOCK` 自动返工默认 1 轮、工作流总返工上限 3 轮（`router-config.json` 的 `workflow` 字段可热配）；并行分支遇致命阻塞时保留无依赖在跑分支成果并跳过受影响下游，主控写入裁决后支持按同一 `workflow_id` 原位续跑。完整继承免费/付费并发路由、写锁与 Worktree 隔离、150s 自动后台化及跨进程 `wait` / `cancel` / 恢复能力。
- **任务级作用域黑板（`router_blackboard` / `opencode-router blackboard`）**：为每次工作流和独立并行 Swarm 批次自动分配独立隔离黑板，记录四类精简结构化条目（`finding` 发现、`contract` 契约变更、`review` 评审意见、`blocker` 阻塞告警）；主控条目具最高权威（`orchestrator`），子代理仅用于信息互通、严禁调度或互拉子任务；任务终态自动归档为严格只读供看板回溯。

## v1.4.0 可靠性与异步特性

- **异步任务句柄（防 3 分钟 MCP 超时）**：`route_explore` / `route_implement` / `route_swarm` / `route_review` / `route_workflow`（CLI：`explore` / `implement` / `swarm` / `review` / `workflow`）支持 `async: true` / `--async`，立即返回 `status: "running"` 与 `task_id`。用 `route_wait` / `wait`（`--task-id`、`--wait-sec`，默认 30s、上限 120s）等待或轮询进度（超时不取消任务），用 `route_cancel` / `cancel` 取消任务并回收 MCP 中止/取消信号与子进程组。
- **历史任务恢复**：`router_task` / `task` 按 `task_id` 查询持久化状态、摘要、`session_id`、`log_path`、进度与修改文件；`router_recent_tasks` / `recent-tasks`（`limit` / `status` / `tool`）列出最近任务，断连或跨进程后可恢复结果。
- **写锁排队快速失败**：写锁等待默认 15s（`concurrency.write_queue_timeout_sec`，可用 `--queue-timeout-sec` 覆盖），超时直接返回 `status: "busy"` 与 `busy_holders`，不无限阻塞。
- **同步时间预算**：同步调用默认 150s deadline（`sync_deadline_sec`，可用 `--deadline-sec` 覆盖），避免超过 MCP 客户端超时；`--async` 任务不受同步预算限制。
- **空闲挂起超时**：子进程默认 60s 无输出空闲超时（`idle_timeout_sec`，可用 `--idle-timeout-sec` 调整），自动终止静默挂起进程组。
- **0-token NDJSON 实时进度**：L2 超时进度默认从 `opencode run --format json` 的 NDJSON 事件流提取（`progress_check_mode: "ndjson"`），不额外调用模型，实时反映工具调用与修改文件。
- **常驻热服务**：自动复用/启动持久化 warm `opencode serve`（`warm_server`，默认 `http://127.0.0.1:4099`），降低冷启动延迟；仍兼容自定义 `opencode_server_url` 与后台服务。
- **均衡路由与低延迟档位**：常规探索先在免费层尝试，命中免费额度限制会写入全局冷却（普通冷却 30min；`FreeLimitGoActiveError` 等 Go active 限制扩展冷却 2h / `free_tier_go_active_cooldown_sec: 7200`）。L0 对复杂、多文件或延迟敏感任务动态传 `prefer_paid: true` / `--prefer-paid` 跳过免费层直走付费高可靠链路；小型单文件编辑 / 轻量补丁使用 `profile: "coder_fast"` / `--profile coder_fast`（默认 180s，低延迟 `#low` 链）降低延迟，复杂改动仍用 `coder`。

## 前置条件

- Node.js ≥ 20（零第三方依赖，无需 `npm install`）。
- 已安装并配置 OpenCode CLI v2（`opencode --version` 可用；Remote 环境可通过上述一键安装脚本自动安装）。
- 使用到的 OpenCode CLI 能力：
  - `--model "provider/model#variant"`（`variant` 非空时自动拼接 `#`）
  - `--format json`（NDJSON 事件流：`step_start` / `text` / `reasoning` / `tool_use` / `step_finish` / `error`）
  - `--agent plan`（L1 只读探索）、`--auto`（L2 自动批准）、`--archived`（不污染会话列表）
- 子进程统一使用 `stdio: ['ignore','pipe','pipe']`，强制合并 `NO_PROXY=127.0.0.1,localhost`，并自动将 `~/.opencode/bin` 补入 `PATH`，避免非登录 shell 找不到命令或走本地代理挂起。

## 四层模型与并发动态路由策略

路由按**全局活跃子代理并发数**（含 L1 / L2 / L4 / Swarm）动态选择链条：**单并发（`= 1`）优先免费模型**，**多并发（`≥ 2`）跳过免费层直走付费模型**；Swarm 并行分片统一走付费 `opencode-go/deepseek-v4.1-flash#high`（已彻底移除 `kimi-k3.2-flash`）：

| 层级 | 角色 | 单并发链（活跃 = 1） | 多并发链（活跃 ≥ 2） | 超时 | 上下文提示 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| L1 | `explore` | `opencode/hy4-flash-free#medium` → `opencode/deepseek-v4.1-flash-free#low` → `opencode-go/hy4-flash#medium` → `opencode-go/deepseek-v4.1-flash#low` | `opencode-go/hy4-flash#medium` → `opencode-go/deepseek-v4.1-flash#low` | 300s (5min) | 983K / 200K / 1M | 只读探索 + 日志压缩。默认 `#medium` reasoning；>100KB 大文件须用只读脚本/命令定向提取。 |
| L2 | `coder` | `opencode/deepseek-v4.1-flash-free#high` → `opencode-go/deepseek-v4.1-flash#high` | `opencode-go/deepseek-v4.1-flash#high` → `opencode-go/glm-5.3-flash#high` | 600s (10min) | 200K / 1M | 实现与修复循环，`max_fix_rounds: 2`（2 轮熔断）。超时后不盲目降级重跑，先发起 2min 只读进度汇报交回 L0 决定续跑或终止。 |
| L3 | `critic` | `opencode-go/glm-5.3#max`（纯文本） | 同左（保持不变） | 600s (10min) | 200K / 262K | 异构对抗评审（`--agent plan` 只读）；多模态与回退为 `opencode-go/kimi-k3.1-pro#high`（600s，262K）。 |
| L4 | `review_scout` | `opencode/muse-ember-1.1-free` → `opencode-go/muse-ember-1.1` | `opencode-go/muse-ember-1.1` | 180s (3min) | 1,048,576 | L3 专属异构只读取证层，大 Diff / 多文件评审按需自动触发；失败/超时自动回退 L3 自行读代码。 |
| Swarm | `coder`（默认） | `opencode-go/deepseek-v4.1-flash#high` → `opencode-go/glm-5.3-flash#high` | 同左 | 600s (10min) | 1,000,000 | 统一默认付费 `coder` 档位（兼容旧 `--profile worker_light` 别名，已彻底移除 `kimi-k3.2-flash`）；保留显式 `explore` 覆盖。 |

L3 自动路由：重大前端改动或独立视觉/设计评审自动走多模态 `opencode-go/kimi-k3.1-pro#high`；PDF/辅助截图由 L4 描述供 `glm-5.3#max` 评审；Kimi 失败降级为 L4 + `glm-5.3#max`（L4 也失败则纯文本并标注未评审）；支持 `--multimodal` / `--no-multimodal` / `--attachment`。

实际下发给 CLI 的模型串由 `formatModelSpec(model, variant)` 生成，不会出现重复 `#`。本地验证命令超时通过顶层 `verify.timeout_sec`（默认 300s / 5min）与 L2 解耦。

**自动降级与超时策略**：限流/额度（429、rate limit、quota、usage limit、credit 等）、上下文超限（context length、token limit、prompt is too long、200k 等）、服务不可用（502/503/504、model not found、no-route、offline、deprecated、unavailable、connection refused、ECONNREFUSED、ETIMEDOUT 等）时，按当前角色与并发模式选定的链条顺序降级，并在结果里返回 `fallback_level` 与 `fallback_reasons`。对于 **L2 编码（含 Swarm `coder`）跑满超时**：不自动级联降级，而是向原会话发送一条 2min 只读进度询问并返回 `status: "timed_out"`、`session_id`、`progress_check` 与 `modified_files` 交回 L0 评估续跑或终止。调用某个 fallback 前会估算 prompt tokens（`Math.ceil(prompt.length / 3.5)`），若超过该层 `max_context_hint * 0.9` 则直接跳过并记录 `estimated context exceeds <max_context_hint>`。遇到 `Variant unavailable` 时先去掉 `#variant` 同模型重试一次，再决定是否降级。

## 目录结构

```
opencode-router/
├── plugin.json                             # Antigravity 本地插件清单
├── hooks.json                              # 本地插件强制路由 PreToolUse / SessionStart Hook
├── mcp_config.json                         # MCP 服务注册模板（使用 ${PLUGIN_ROOT}）
├── router-config.json                      # 四层模型 / 工作流与黑板护栏 / 强制策略 / 看板端口（热加载）
├── assets/
│   ├── logo.svg                            # 插件图标
│   └── dashboard.html                      # 本地插件可视化看板前端（拓扑 + 工作流阶段 + 黑板流）
├── scripts/
│   ├── router_core.mjs                     # 核心逻辑（可注入依赖的 createRouter）
│   ├── router_blackboard.mjs               # 任务级作用域黑板存储、并发锁、归档与冲突检测
│   ├── router_workflow.mjs                 # 主控主导动态工作流引擎（DAG / 并行 / 条件 / 受控返工 / 续跑）
│   ├── router_state.mjs                    # 实时任务状态存储与动态拓扑图构建
│   ├── router_dashboard.mjs                # 本地插件 HTTP + SSE 看板服务（含只读黑板端点）
│   ├── enforce_routing_hook.mjs            # Local/Remote 通用强制路由 Hook 脚本
│   ├── router_mcp.mjs                      # MCP Stdio JSON-RPC 服务（本地插件入口）
│   ├── router_cli.mjs                      # 零依赖 CLI（Remote Agents 入口）
│   ├── pack-remote-skill.mjs               # 同步/校验 remote-skill/opencode-router 包
│   └── install-remote.sh                   # Remote Agents 一键幂等安装脚本
├── remote-skill/
│   └── opencode-router/                    # 可直接上传到 Remote 的自包含 Skill 包
├── templates/
│   └── REMOTE_GEMINI.md                    # 注入目标项目 GEMINI.md 的 Remote 强制规则模板
├── rules/AGENTS.md                         # 本地插件 L0 强制路由规则
├── skills/hierarchical-route/SKILL.md      # 本地插件 /hierarchical-route 强制四步 SOP
└── tests/
    ├── router_blackboard.test.mjs          # 作用域黑板并发/权限/归档/冲突单元测试
    ├── router_workflow.test.mjs            # 动态工作流 DAG/并行阻塞/返工熔断/续跑单元测试
    ├── router_core.test.mjs                # 核心 + MCP 单元测试
    ├── router_remote.test.mjs              # Remote CLI / Skill 包 / 安装脚本测试
    └── router_upgrade.test.mjs             # 强制路由 Hook + 动态拓扑/工作流/黑板看板测试
```

## 接入本地 Antigravity 插件（App / CLI / IDE / Remote Control）

1. 按 Antigravity 插件方式加载本目录（`plugin.json` 已包含 `name`、`displayName`、`version`、`description`、`suggestedPrompts`，根目录 `hooks.json` 自动启用强制委派拦截）。
2. MCP 配置直接使用 `mcp_config.json`：其中 `args` 指向 `${PLUGIN_ROOT}/scripts/router_mcp.mjs`，`env.OPENCODE_ROUTER_CONFIG` 指向 `${PLUGIN_ROOT}/router-config.json`。如你的客户端不展开 `${PLUGIN_ROOT}`，替换为本仓库绝对路径即可。
3. 也可手动运行验证：

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | node scripts/router_mcp.mjs
```

MCP 核心工具涵盖 `route_explore`、`route_implement`、`route_verify`、`route_swarm`、`route_review`、`route_workflow`、`router_blackboard`、`route_wait`、`route_cancel`、`router_task`、`router_recent_tasks`、`router_status`、`router_dashboard`（以及 app-only 看板桥接工具）。协议响应全部走 stdout 单行 JSON，调试日志只写 stderr（设置 `OPENCODE_ROUTER_DEBUG=1` 可打开）。

## 热编辑 `router-config.json`

`router-config.json` 在**每次工具调用时都会重新读取**，无需重启 MCP 或 Antigravity：

- `log_dir` 支持 `~` 开头路径（自动展开为当前用户主目录）。
- 调整 `max_output_chars`（默认 1800）后即时生效。
- **替换未来的 ∞ 免费模型**：直接改 `fallback_chain` 数组即可。例如把下一期无限免费模型插到首位：

```json
"fallback_chain": [
  {
    "name": "fallback_1_new_unlimited_free",
    "model": "opencode/your-future-unlimited-free",
    "variant": "high",
    "reasoning_effort": "high",
    "timeout_sec": 300,
    "max_context_hint": 1000000
  },
  {
    "name": "fallback_2_unlimited_free",
    "model": "opencode/hy4-flash-free",
    "variant": "high",
    "reasoning_effort": "high",
    "timeout_sec": 300,
    "max_context_hint": 983040
  }
]
```

数组顺序即降级顺序（`fallback_level` 从 1 开始）。`max_context_hint` 用于大 prompt 跳过上下文不足的模型，按新模型的真实窗口填写即可。L1 探索失败时同样复用 `fallback_chain`。

调用 `router_status` 可随时确认当前生效的 `explore` / `coder` / `fallback_chain`、`opencode_version`、`last_call`。

## 加速：常驻热服务

每次冷启动 OpenCode 都要额外初始化，建议常驻一个服务（默认配置 URL 为 `http://127.0.0.1:4096`）：

```bash
opencode serve --port 4096
```

路由每次调用都会按以下顺序探测（自定义地址探测超时 800ms，`opencode service status` 超时 2000ms）：

1. `opencode_server_url` 可达 → 传 `--server <url>`（`custom-server`）。
2. 否则执行 `opencode service status`，若输出 `http://...`（如内置后台服务 `http://127.0.0.1:49374`）→ 不传 `--standalone`，`opencode run` 自动复用（`background-service`）。
3. 两者都不可达 → 传 `--standalone`，使用私有临时服务（`standalone`）。

## 工具与输出约束

- **`route_explore`**：`--agent plan --archived --format json`，只返回「关键文件路径 + 行号范围 + 核心逻辑摘要」；严格剥离 `reasoning` 事件、`reasoning_content`、`thinking` 与内联 think 标签块；摘要截断到 `min(max_chars, max_output_chars)`，完整原文在 `log_path`。
- **`route_implement`**：`--auto --archived --format json`；prompt 强制 Spec、`allowed_files` 边界、`verify_command` 与 2 轮熔断；执行后自动运行 `git status --short`、`git diff --stat` 与 `verify_command`。返回且仅返回：`status`、`model_used`、`fallback_level`、`fallback_reasons`、`modified_files`、`git_diff_stat`、`summary`、`verify_exit_code`、`verify_errors`、`log_path`、`duration_ms`。
- **`route_verify`**：命令形态输入先在 `workspace_dir` 直接执行，退出码 0 立即返回（0 模型 token）；失败或描述性目标先交 L1 压缩日志/定位根因，输出含 `NEEDS_DEEP_DIAGNOSIS` 或 L1 失败时升级到 L2（含降级链与熔断）。
- **`router_status`**：CLI 版本、实时配置四层映射、热服务状态、`last_call`。
- **截断**：`truncateOutput` 把日志指针后缀计入预算，总长度严格 `<= max_output_chars`；思考内容永不进入返回摘要，但完整原始 stdout/stderr 会写入 `/tmp/opencode-router-logs/*.log`。

## 测试

```bash
node --test tests/router_core.test.mjs tests/router_remote.test.mjs tests/router_upgrade.test.mjs
node scripts/pack-remote-skill.mjs --check
```

覆盖：思考剥离（含日志保留原文）、严格截断、双级降级（429 → Fallback 1 → Fallback 2、大 prompt 跳过 Fallback 1、`Variant unavailable` 去变体重试）、进程组超时击杀、`route_verify` 零 token 快速路径与升级、`router_status` 热加载、MCP Stdio 实测往返、Remote CLI 参数解析与子进程实测、Remote Skill 包同步校验，以及 `install-remote.sh` 隔离端到端幂等安装。

## 卸载与故障排查

- **卸载（本地插件）**：从 Antigravity 移除 `opencode-router` 插件及对应 MCP 条目，删除本仓库目录；如需清理日志：`rm -rf /tmp/opencode-router-logs`；若自己起了常驻服务，结束 `opencode serve --port 4096` 进程即可。
- **卸载（Remote 项目）**：删除目标项目中的 `.agents/skills/opencode-router/`，移除 `GEMINI.md` 中的 `<!-- opencode-router:start -->` … `<!-- opencode-router:end -->` 块与 `.agents/environment.json` 中的 `setup-opencode.sh` 命令，并按需清理 `~/.opencode-router` 与 `~/.opencode/bin/opencode-router`。
- **`status: failed` 且 `fallback_reasons` 全是 429/额度**：确认 OpenCode 账号额度或替换 `fallback_chain` 中的免费模型；查看 `log_path` 的 `attempts` 定位原始错误。
- **`Variant unavailable`**：确认模型暴露的 variant（`hy4-flash` 只有 `none` / `high`）；路由已自动去 `#variant` 重试一次。
- **`verify_failed`**：`verify_errors` 是 `verify_command` 原始失败输出的末尾错误行；`summary` 是 L2 的说明，两者矛盾时以 `verify_exit_code` 为准。
- **2 轮熔断触发**：L2 报告 `BLOCKED`/`NEEDS_HUMAN` 并给出根因假设，L0 应接管根因分析、修订 Spec 后再派发，不要原样重试。
- **MCP 无响应或 stdout 被污染**：确保启动命令为 `node <path/to/opencode-router>/scripts/router_mcp.mjs` 且 `OPENCODE_ROUTER_CONFIG` 指向有效 JSON；JSON 语法错误会在错误信息中给出具体路径。
- **子进程挂起或服务不可达**：检查 `opencode --version`；`router_status.server.mode` 为 `standalone` 表示未找到热服务（更慢但可用）；超时会自动 SIGKILL 整个进程组并返回退出码 124。
- **热编辑不生效**：确认修改的是 `router_status.config_path` 指向的文件，而非旧副本；`log_dir` 中的 `~` 会展开到当前用户主目录。
