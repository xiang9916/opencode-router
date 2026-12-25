# Remote Agents Workspace Rules (opencode-router — MANDATORY DELEGATION)

The 4-tier hierarchical router is **MANDATORY** in this workspace via the `opencode-router` CLI, the `/opencode-router` skill, and `.agents/hooks.json` (`PreToolUse` enforcement). L0 is strictly the orchestrator (planning, Specs, diff review, final delivery).

## Rule 1: Mandatory L1 Exploration (`opencode-router explore`)

- **ALL** codebase exploration, file searching, broad source reading (> 120 lines), and build/test log analysis MUST call:

```bash
opencode-router explore --question "<question>" --workspace "$PWD"
```

- Direct workspace searches (`grep_search`, `find_by_name`) and full-file reads in L0 are **blocked by `.agents/hooks.json`**. Use the returned file paths, line ranges, and summary instead; only inspect targeted line ranges (<= 120 lines) or `log_path` when needed.

## Rule 2: Mandatory L2 Implementation (`opencode-router implement`)

- **ALL** workspace file modifications MUST be delegated — regardless of change size. Direct edits to workspace files in L0 are **blocked by `.agents/hooks.json`**.
- Workflow:
  1. Author a precise Spec (goals, acceptance criteria, interfaces, edge cases).
  2. Delegate with an explicit file allowlist and verification command:

```bash
opencode-router implement --spec "<spec>" --allowed-file <path> --verify "<command>" --workspace "$PWD"
```

  3. If the 2-round circuit breaker trips (the same error fails 2 consecutive fix rounds), L2 stops. L0 must take over root-cause diagnosis, revise the Spec, and re-dispatch; never blindly retry.

## Rule 3: Mandatory Verification (`opencode-router verify`)

- Run test/build checks or descriptive verification goals through `opencode-router verify --command "<cmd>" --workspace "$PWD"` (or `--verify` inside `implement`). Passing shell commands return immediately with 0 model tokens; failures compress via L1 and escalate to L2 if needed.

## Rule 4: L0 Boundaries, Verification, and Secret Safety

- Keep only pure conceptual Q&A, architecture trade-offs, Spec authoring, and final review in L0.
- Always verify `git status`, `git diff`, and `verify_exit_code` yourself before accepting or delivering changes.
- NEVER let a subagent run `git commit` or `git push`.
- NEVER print or leak `OPENCODE_API_KEY` or any other secret in commands, logs, code, or replies.
