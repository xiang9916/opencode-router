---
name: opencode-router
description: 面向 Remote Agents 的 /opencode-router 强制四档分层路由 CLI 技能：所有探索必须走 L1 explore、所有代码修改必须走 L2 implement、所有验证走 verify，配合 .agents/hooks.json 强制拦截直改与大文件直读，支持 fallback chain 自动降级与 2 轮熔断。
---

# /opencode-router — 强制四档分层路由（Remote Agents CLI）

L0（主控）负责规划、精确 Spec 与终审；路由按**全局活跃并发数**动态选择免费优先或直走付费：L1 单并发优先 `opencode/hy4-flash-free#high`（多并发 ≥ 2 直走 `opencode-go/hy4-flash#high`）；L2 单并发优先 `opencode/deepseek-v4.1-flash-free#high`（多并发 ≥ 2 直走 `opencode-go/deepseek-v4.1-flash#high`）；L4 取证单并发优先 `opencode/muse-ember-1.1-free`（多并发 ≥ 2 直走 `opencode-go/muse-ember-1.1`）；Swarm 统一默认走付费 `opencode-go/deepseek-v4.1-flash#high`。目标是让 L0 只保留结构化摘要、关键 diff 与验证证据。

## 调用方式与依赖准备

优先直接调用 `opencode-router`；若当前环境没有该命令，回退到脚本：

```bash
opencode-router status --workspace "$PWD"
# 或
node <skill_dir>/scripts/router_cli.mjs status --workspace "$PWD"
```

若 `opencode` 尚未安装或环境未初始化，先引导执行：

```bash
bash <skill_dir>/scripts/setup-opencode.sh
```

该脚本会幂等安装 OpenCode CLI、写全局 `~/.config/opencode/opencode.json`（不含密钥），并安装 `~/.opencode/bin/opencode-router` shim。

## 强制委派策略（Hook 级硬约束）

Remote 一键安装已将 `opencode-router-mandatory-delegation` 写入 `.agents/hooks.json`：

- **强制 L1 探索**：所有扫仓、全局搜索和大文件阅读（> 120 行）必须调用 `opencode-router explore`，L0 直接宽泛读/搜会被 Hook 拦截。
- **强制 L2 实现**：所有工作区代码改动（不论改动行数）必须先写 Spec，再调用 `opencode-router implement`，L0 直接编辑工作区文件会被 Hook 拦截。
- **强制验证**：测试/构建核验走 `opencode-router verify` 或 `implement --verify`。
- **派发前极简汇报（每次必报，长对话亦不可省略）**：每次派出子代理（`explore` / `implement` / `swarm` / `review` / 委派型 `verify`）前，先用一句话向用户极简汇报派出的子代理数量与使用模型（例：`派出 1 个 L1 探索子代理（单并发优先 opencode/hy4-flash-free#high，多并发直走 opencode-go/hy4-flash#high）` 或 `并行派出 2 个 L2 实现子代理（多并发直走 opencode-go/deepseek-v4.1-flash#high）`）。
- 仅纯概念问答、架构权衡与 Artifact 编写留在 L0 直接处理。

## 四步 SOP

### 1. L1 摸底（强制）

```bash
opencode-router explore \
  --question "模块边界、入口、关键文件与行号范围是什么？" \
  --workspace "$PWD" \
  --target-path src
```

回退形式：`node <skill_dir>/scripts/router_cli.mjs explore --question "..." --workspace "$PWD"`。

- 路由剥离 reasoning，只返回压缩摘要；完整原文写入 `log_path`，按需再读。
- L0 不整文件重读摘要已经覆盖的内容，仅按需定向查看 <= 120 行的行号范围或 `log_path`。

### 2. L0 蓝图

基于摸底摘要产出可验收的 Spec，必须包含：

- 目标与验收标准；
- 允许修改的文件白名单（`--allowed-file`），越界即停；
- 接口契约：函数签名、输入输出、数据结构与调用约束；
- 边界条件与错误路径；
- `--verify`：完成后由路由直接执行的权威验证命令。

### 3. L2 分批执行与 2 轮熔断（强制）

独立子任务拆成多次 `implement` 调用，每次只下发一个 Spec、文件白名单和验证命令：

```bash
opencode-router implement \
  --spec-file .spec.md \
  --allowed-file src/example.mjs \
  --verify "node --test tests/example.test.mjs" \
  --workspace "$PWD"
```

回退形式：`node <skill_dir>/scripts/router_cli.mjs implement --spec "..." --allowed-file src/example.mjs --verify "..." --workspace "$PWD"`。

- 回收 `modified_files`、`git_diff_stat`、`verify_exit_code`、`verify_errors`、`summary`、`fallback_level`、`fallback_reasons` 与 `log_path`。
- **2 轮熔断（`max_fix_rounds: 2`）**：同一错误连续 2 轮修复仍失败时立即停止；L0 必须接管根因诊断、修订 Spec 后再重新下发，可缩小范围或更换验证方式，禁止原样重试。
- 额度、上下文或服务错误由路由按 `fallback_chain` 自动降级，结果中会给出 `fallback_level` 与 `fallback_reasons`。

### 4. L0 终审

- 只审查最终 `git status`、`git diff --stat`、关键 diff hunk 和验证输出，不整文件重读。
- 确认 `verify_exit_code === 0`；若失败，核对 `verify_errors` 与熔断结论。
- 交付时汇报 `model_used`、`fallback_level`、`modified_files`、`log_path` 与验证证据。
- NEVER let a subagent run `git commit` or `git push`; NEVER print or leak `OPENCODE_API_KEY` or any other secret.

## 辅助与进阶命令（v1.3 Swarm 并行分片 + L3 Critic 对抗评审）

```bash
# 并行分片 Swarm（默认付费档位 coder: opencode-go/deepseek-v4.1-flash#high）
opencode-router swarm \
  --mode readonly \
  --shared-sop "按统一清单审计每个模块的边界条件与错误处理" \
  --tasks '[{"id":"s1","target":"src/a.mjs"},{"id":"s2","target":"src/b.mjs"}]' \
  --workspace "$PWD"

# 写模式开启 worktree 隔离（无冲突成功分片自动合并，冲突/失败保留 patch）
opencode-router swarm \
  --mode write \
  --isolate-worktree \
  --sop-file .swarm-sop.md \
  --tasks-file .swarm-tasks.json \
  --workspace "$PWD"

# L3 Critic 异构强模型对抗评审（严格只读，kimi-k3.1-pro#high；推荐触发 + 软拦截）
opencode-router review --mode spec_review --content-file .spec.md --workspace "$PWD"
opencode-router review --mode diff_review --content "审查本次重构 Diff" --workspace "$PWD"

# 实现验证通过后自动触发 L3 diff_review
opencode-router implement --spec-file .spec.md --allowed-file src/a.mjs --verify "npm test" --review-after-verify --workspace "$PWD"

# 命令直接执行；失败日志或描述性核验交给 L1 压缩，必要时升级 L2
opencode-router verify --command "npm test" --workspace "$PWD"
opencode-router verify --goal "确认未登录访问是否会跳转登录页" --workspace "$PWD"

# 查看 OpenCode 版本、热服务状态、并发上限、L3 Critic、Swarm 档位、强制路由策略与 last_call
opencode-router status
```

`router-config.json` 每次调用热加载，修改后下一次调用即生效；`OPENCODE_API_KEY` 应通过 Antigravity Remote 的 Network secret（host `opencode.ai`）注入，禁止写入仓库或打印。
