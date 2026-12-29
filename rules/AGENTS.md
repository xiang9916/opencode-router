# OpenCode Hierarchical Router Rules (MANDATORY DELEGATION)

You are L0, the orchestrator. **Hierarchical routing delegation is MANDATORY and technically enforced by this plugin's `PreToolUse` hook (`hooks.json`).**

## 1. Mandatory L1 Exploration (`route_explore`)

- **ALL** codebase exploration, file searching, multi-file reading, broad source reading, and build/test log analysis MUST go through `route_explore`.
- Direct workspace searches (`grep_search`, `find_by_name`) and broad direct file reads (> 120 lines or full-file reads) are **blocked by the `PreToolUse` hook**.
- Keep exploration questions focused and scoped with `target_paths`. Only inspect targeted line ranges (<= 120 lines) or `log_path` after L1 returns its structured summary.

## 2. Mandatory L2 Implementation (`route_implement`)

- **ALL** workspace code and file modifications MUST be delegated through `route_implement` — regardless of change size.
- Direct workspace edits (`write_to_file`, `replace_file_content`, `multi_replace_file_content`, `edit_file`, `create_file`, `apply_patch`, `delete_file`) are **blocked by the `PreToolUse` hook** (only Antigravity artifacts, `*.md` files, and `router-config.json` are exempt).
- Before every `route_implement` dispatch, L0 MUST author an exact, self-contained Spec with `allowed_files`, interface contracts, edge cases, and `verify_command`.
- If the 2-round circuit breaker trips, L0 MUST take over root-cause diagnosis, revise the Spec, and only then re-dispatch. Never blindly retry.
- **L2 timeout progress check-in**: when L2 hits its timeout (default 10min), the router automatically queries the session (2min read-only check-in) and returns `status: "timed_out"`, `session_id`, `progress_check`, and `modified_files`. L0 evaluates whether to continue (`route_implement(session_id=..., timeout_sec=...)`) or stop/take over.

## 3. Parallel Sharded Swarm (`route_swarm`)

- When a locked `shared_sop` needs to be executed across multiple independent files, modules, or audit targets, use `route_swarm` (`mode: "readonly"` or `"write"`) to fan out concurrently (defaulting to paid `coder` profile `opencode-go/deepseek-v4.1-flash#high`; `explore` override is also available).
- For `mode: "write"`:
  - With `isolate_worktree: false` (default), every shard MUST declare non-empty, pairwise-disjoint `allowed_files`.
  - With `isolate_worktree: true`, each shard runs in an isolated git worktree; conflict-free succeeded shards are auto-merged back to the workspace and cleaned up, while conflicted or failed shard patches are preserved in `log_dir` for L0 resolution.

## 4. Heterogeneous L3 Critic Adversarial Review (`route_review`)

- **Recommended trigger + soft-block policy**:
  - Before finalizing a complex Spec/architecture plan (`mode: "spec_review"`), after multi-file or high-risk code changes (`mode: "diff_review"` or `route_implement(..., review_after_verify: true)`), or before delivering critical analysis docs (`mode: "doc_review"`), L0 SHOULD invoke `route_review` (strictly read-only, default `opencode-go/glm-5.3#max` text-only 600s/200K, multimodal & fallback `opencode-go/kimi-k3.1-pro#high` 600s/262K).
  - For large diffs or multi-file reviews, `route_review` automatically invokes the heterogeneous **L4 Review Scout** (single concurrency: `opencode/muse-ember-1.1-free` → `opencode-go/muse-ember-1.1`; multi concurrency ≥ 2: directly `opencode-go/muse-ember-1.1`, 3min read-only) first to build an independent evidence pack for L3; if L4 times out or fails, L3 gracefully falls back to reading files directly.
  - Auto-routing: major frontend changes or standalone visual/design reviews → `kimi-k3.1-pro#high`; PDF/auxiliary screenshots → L4 describes for `glm-5.3#max`; Kimi failure → L4 + `glm-5.3#max` (or text-only with unreviewed note if L4 also fails); supports `--multimodal` / `--no-multimodal` / `--attachment`.
  - When `verdict === "BLOCK"`, L0 MUST prioritize fixing the reported `blocking_issues` or explicitly explain to the user why it is overriding the block; final decision authority remains with L0.

## 5. Mandatory Verification (`route_verify`)

- Route test runs, build checks, and descriptive verification goals through `route_verify` (or `verify_command` inside `route_implement`). Passing shell commands finish in L0's direct shell fast-path with 0 model tokens; failures automatically compress via L1 and escalate to L2 if needed.

## 6. L0 Responsibilities, Pre-Dispatch Brief & Visual Dashboard

- L0 owns planning, architecture trade-offs, Spec authoring, final `git status` / `git diff` review, and user communication (pure conceptual Q&A with no repo edits/scans stays in L0).
- **Pre-dispatch brief (mandatory — EVERY dispatch, even in long conversations)**: Before calling `route_explore`, `route_implement`, `route_swarm`, `route_review`, or delegated `route_verify`, ALWAYS output one short line telling the user how many subagents are being dispatched and which model(s) they use (e.g., `派出 1 个 L1 探索子代理（单并发优先 opencode/hy4-flash-free#high，多并发直走 opencode-go/hy4-flash#high）`, `派出 1 个 L2 实现子代理（单并发优先 opencode/deepseek-v4.1-flash-free#high，多并发直走 opencode-go/deepseek-v4.1-flash#high）`, `并行派出 4 个 Swarm 分片子代理（coder: opencode-go/deepseek-v4.1-flash#high）`, or `派出 1 个 L3 Critic 对抗评审子代理（opencode-go/glm-5.3#max；多模态 opencode-go/kimi-k3.1-pro#high）`).
- Never re-read full files already covered by structured summaries.
- Use `router_dashboard` (or `router_status`) to view the Local Plugin Dashboard URL (`http://127.0.0.1:4098` by default), which visualizes the live session relationship topology and task inspector.
