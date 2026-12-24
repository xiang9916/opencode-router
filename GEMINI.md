# opencode-router Workspace Rules

## OpenCode Go 子代理协作规范（常驻启用）

本仓库默认启用 `opencode-subagent` 协作规范。遇到适合下放的高 Token 消耗编码任务时，主代理应主动按本规范（并在需要完整模板时调用 `opencode-subagent` 技能）将工作委托给 OpenCode Go 子代理，无需用户手动输入 `/opencode-subagent`。

### 1. 职责分工与适用范围

- **主代理（Orchestrator）负责**：需求理解与任务拆解、界定修改范围与接口契约、下发明确指令、执行 `git status` / `git diff` 逐项复核、运行本仓库校验（`node --test tests/router_core.test.mjs`、`agy plugin validate --strict .` 等）、按需返工与最终提交。
- **优先下放给 OpenCode Go 子代理的任务**：
  - 需求与接口已定稿的模块初稿实现
  - 明确的跨文件批量重构、命名统一或代码迁移
  - 为既有模块补全单元测试与回归用例
  - 对指定文件或 diff 做首轮只读代码审查（寻找 bug、边界条件与规范问题）
- **不适合下放的任务**（由主代理直接处理）：
  - 需求尚不明确、需要与用户对齐的架构/设计决策
  - 涉及凭证、发布签名、数据破坏性操作的高风险变更
  - 1～2 行即可完成的简单微调

### 2. 调用方式（强制合规）

- **必须统一通过官方 `opencode run` CLI 调用**，严禁编写 `curl` / Python / Node 脚本直接请求 `/inference/go`。
- **默认模型**：沿用 `~/.config/opencode/opencode.json`（由 `.agents/setup-opencode.sh` 配置）中的 `opencode-go/deepseek-v4.1-flash`；如需临时切换模型，通过 `--model`（`-m`）覆盖，不改动默认配置。
- **常用调用模式**：
  - 编码/重构/写测试：`opencode run --auto --archived --title "任务简述" "清晰的任务指令与修改边界"`
  - 只读代码初审（不加 `--auto`）：`opencode run --archived --title "代码初审" -f path/to/file "审查指令，不要修改文件"`
  - 返工续接：`opencode run --continue "根据测试报错修复：..."` 或 `opencode run --session <id> "..."`
  - 较大重构隔离：附加 `--worktree [name]`

### 3. 验收流程与红线

1. 子代理执行完毕后，主代理**必须**检查 `git status` 与 `git diff`，确认未越界修改无关文件、未违背项目规范、未引入硬编码密钥。
2. 主代理**必须**运行对应测试与校验（`node --test tests/router_core.test.mjs` 与 `agy plugin validate --strict .`），全部通过后方可采信或提交。
3. **禁止事项**：
   - 严禁子代理直接执行 `git commit`、`git push` 或破坏性清理。
   - 严禁在命令行、日志、代码或回复中打印或泄露 `OPENCODE_API_KEY` 及其他任何密钥。
   - 严禁跳过 `git diff` 复核与测试验证直接提交子代理产出。
