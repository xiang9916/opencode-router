#!/usr/bin/env node
/**
 * opencode-router MCP stdio server.
 *
 * Zero-dependency JSON-RPC 2.0 over newline-delimited stdin/stdout.
 * All diagnostics go to stderr; stdout carries protocol messages only.
 */

import { createInterface } from 'node:readline';
import { createRouter } from './router_core.mjs';
import { createDashboardServer, DASHBOARD_RESOURCE_URI } from './router_dashboard.mjs';

const SERVER_INFO = { name: 'opencode-router', version: '1.5.0' };
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const MCP_UI_EXTENSION = 'io.modelcontextprotocol/ui';
const ANTIGRAVITY_UI_EXTENSION = 'com.google.antigravity/ui';
const DEBUG = process.env.OPENCODE_ROUTER_DEBUG === '1';

function debugLog(...args) {
  if (!DEBUG) return;
  process.stderr.write(
    `[opencode-router] ${args
      .map((a) => {
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(' ')}\n`,
  );
}

const CONVERSATION_ENV_KEYS = [
  'OPENCODE_ROUTER_CONVERSATION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'CONVERSATION_ID',
  'GEMINI_CONVERSATION_ID',
  'JULES_SESSION_ID',
];
const hasExplicitConversationEnv = CONVERSATION_ENV_KEYS.some((key) => {
  const value = process.env[key];
  return typeof value === 'string' && value.trim().length > 0;
});
const MCP_PROCESS_CONVERSATION_ID = hasExplicitConversationEnv
  ? undefined
  : `mcp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const router = createRouter(
  MCP_PROCESS_CONVERSATION_ID ? { defaultConversationId: MCP_PROCESS_CONVERSATION_ID } : {},
);
const dashboard = createDashboardServer({ router });

let dashboardAutoStartPromise = null;
function maybeAutoStartDashboard() {
  if (process.env.OPENCODE_ROUTER_NO_DASHBOARD === '1') return;
  try {
    const cfg = router.loadConfig();
    if (cfg?.dashboard?.enabled && cfg?.dashboard?.auto_start) {
      dashboardAutoStartPromise = dashboard.start().catch((err) => {
        debugLog('dashboard auto-start failed', err?.message || String(err));
        return dashboard.getInfo();
      });
    }
  } catch (err) {
    debugLog('dashboard config load failed', err?.message || String(err));
  }
}
maybeAutoStartDashboard();

const TOOLS = [
  {
    name: 'route_explore',
    description:
      'L1 只读探索层（单并发优先免费 opencode/hy4-flash-free#high，多并发直连付费 opencode-go/hy4-flash#high）。用于跨文件扫描、阅读大段代码或压缩冗长日志，只返回「关键文件路径 + 行号范围 + 核心逻辑摘要」，严格剥离思考内容并截断到 max_output_chars；完整原文写入 log_path。遇到额度/不可用时按 single_chain / multi_chain 自动降级。[Pre-dispatch brief required] Before calling this tool, output one short line telling the user the subagent count and expected model/tier.',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: '要探索的具体问题或目标（越聚焦越好）',
        },
        conversation_id: {
          type: 'string',
          description: '可选：会话 ID，用于按会话隔离免费/付费切换与冷却（命中限流后仅当前会话切换付费，不影响其他会话）',
        },
        workspace_dir: {
          type: 'string',
          description: '工作区目录（绝对路径或相对 MCP 进程的路径）。默认使用当前工作目录',
        },
        target_paths: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：限定扫描的文件或目录路径列表',
        },
        max_chars: {
          type: 'integer',
          minimum: 100,
          description: '返回摘要的最大字符数；不会超过 router-config.json 的 max_output_chars',
        },
        profile: {
          type: 'string',
          enum: ['worker_light', 'explore', 'coder'],
          description: '可选：临时覆盖默认模型档位（省略时使用 explore 默认档位）',
        },
        async: {
          type: 'boolean',
          description: '可选：异步后台执行并立即返回 task_id（默认 false）',
        },
        prefer_paid: {
          type: 'boolean',
          description: '可选：优先使用付费高可靠模型链路（默认 false）',
        },
        deadline_sec: {
          type: 'number',
          minimum: 1,
          description: '可选：本次任务总截止时间（秒）',
        },
        idle_timeout_sec: {
          type: 'number',
          minimum: 0,
          description: '可选：无输出空闲超时（秒）',
        },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'route_implement',
    description:
      'L2 实现层（单并发优先免费 opencode/deepseek-v4.1-flash-free#high，多并发直连付费 opencode-go/deepseek-v4.1-flash#high，默认超时 10min）。按精确 Spec 与 allowed_files 白名单在 --auto 模式下实现、运行 verify_command 并修复（同一错误最多 2 轮熔断）。若跑满超时，不盲目降级重跑，而是自动发起 2min 只读进度汇报并将 session_id 与改动状态交回 L0 决策；L0 可传入 session_id 与自定义 timeout_sec 续跑原会话。支持 profile 覆盖与 review_after_verify。[Pre-dispatch brief required] Before calling this tool, output one short line telling the user the subagent count and expected model/tier.',
    inputSchema: {
      type: 'object',
      properties: {
        spec: {
          type: 'string',
          description: '精确的实现规格（新任务必填）；续跑已有 session_id 时可选，作为补充指令发送给原会话',
        },
        session_id: {
          type: 'string',
          description: '可选：L2 超时汇报后返回的 OpenCode session_id，用于保留上下文继续执行原会话',
        },
        timeout_sec: {
          type: 'number',
          minimum: 1,
          description: '可选：本次执行超时秒数覆盖（默认使用 coder.timeout_sec = 600s / 10min）；L0 续跑时可按预估时间自定义',
        },
        conversation_id: {
          type: 'string',
          description: '可选：会话 ID，用于按会话隔离免费/付费切换与冷却（命中限流后仅当前会话切换付费，不影响其他会话）',
        },
        workspace_dir: {
          type: 'string',
          description: '工作区目录。默认使用当前工作目录',
        },
        allowed_files: {
          type: 'array',
          items: { type: 'string' },
          description: '允许修改的文件白名单（严格边界，越界应停止并报告）',
        },
        verify_command: {
          type: 'string',
          description: '实现完成后由路由直接在 workspace_dir 执行的权威验证命令（使用独立 verify.timeout_sec，默认 5min）',
        },
        profile: {
          type: 'string',
          enum: ['worker_light', 'explore', 'coder', 'coder_fast'],
          description: '可选：临时覆盖默认模型档位（省略时使用 coder 默认档位；coder_fast 为更快档位）',
        },
        review_after_verify: {
          type: 'boolean',
          description: '可选：当 verify_command 通过后自动触发一次 L3 Critic diff_review 并附带评审结果（默认 false）',
        },
        async: {
          type: 'boolean',
          description: '可选：异步后台执行并立即返回 task_id（默认 false）',
        },
        prefer_paid: {
          type: 'boolean',
          description: '可选：优先使用付费高可靠模型链路（默认 false）',
        },
        deadline_sec: {
          type: 'number',
          minimum: 1,
          description: '可选：本次任务总截止时间（秒）',
        },
        idle_timeout_sec: {
          type: 'number',
          minimum: 0,
          description: '可选：无输出空闲超时（秒）',
        },
        queue_timeout_sec: {
          type: 'number',
          minimum: 1,
          description: '可选：等待并发/队列槽位的最大时间（秒）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'route_verify',
    description:
      '验证入口。若 command_or_goal 看起来是 shell 命令，先在 workspace_dir 直接执行；退出码为 0 时立即返回（0 模型 token）。失败或输入是描述性验证目标时，先交 L1 explore 压缩日志/定位根因，若输出 NEEDS_DEEP_DIAGNOSIS 或 L1 失败则升级到 L2 coder（含 single_chain / multi_chain 与 2 轮熔断）。[Pre-dispatch brief required] Before calling this tool, output one short line telling the user the subagent count and expected model/tier.',
    inputSchema: {
      type: 'object',
      properties: {
        command_or_goal: {
          type: 'string',
          description: '要执行的验证命令（如 "npm test"）或需要核验的描述性目标',
        },
        conversation_id: {
          type: 'string',
          description: '可选：会话 ID，用于按会话隔离免费/付费切换与冷却（命中限流后仅当前会话切换付费，不影响其他会话）',
        },
        workspace_dir: {
          type: 'string',
          description: '工作区目录。默认使用当前工作目录',
        },
      },
      required: ['command_or_goal'],
      additionalProperties: false,
    },
  },
  {
    name: 'route_swarm',
    description:
      '并行分片执行器（Swarm Fan-out / Fan-in）。基于锁定的 shared_sop 与多个独立分片 tasks 并行派发，默认付费档位 coder: opencode-go/deepseek-v4.1-flash#high（legacy worker_light 自动映射到 coder）。write 模式下非 worktree 强制校验 allowed_files 两两互斥；isolate_worktree=true 时自动隔离执行并仅自动合并无冲突的成功分片，保留冲突/失败 patch。[Pre-dispatch brief required] Before calling this tool, output one short line telling the user the subagent count and expected model/tier.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['readonly', 'write'],
          description: 'readonly（--agent plan 只读并行审计/探索）或 write（--auto 并行改造）',
        },
        shared_sop: {
          type: 'string',
          description: '所有分片共享的操作规范、输出格式与验收约束',
        },
        tasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '分片唯一标识' },
              target: { type: 'string', description: '该分片的目标文件、模块或子任务说明' },
              extra_spec: { type: 'string', description: '可选：该分片附加规范' },
              allowed_files: {
                type: 'array',
                items: { type: 'string' },
                description: 'write + isolate_worktree=false 时必填，且分片间必须两两互斥',
              },
              verify_command: { type: 'string', description: '可选：该分片独立的验证命令' },
            },
            required: ['id', 'target'],
            additionalProperties: false,
          },
          description: '待并行执行的独立分片列表（至少 1 项）',
        },
        profile: {
          type: 'string',
          enum: ['worker_light', 'explore', 'coder', 'coder_fast'],
          description: '可选：模型档位（默认 swarm.default_profile，即 coder；legacy worker_light 映射到 coder；coder_fast 为更快档位）',
        },
        max_concurrency: {
          type: 'integer',
          minimum: 1,
          description: '可选：最大并行分片数（上限不超过 router-config.json 的 concurrency.max_parallel_tasks）',
        },
        conversation_id: {
          type: 'string',
          description: '可选：会话 ID，用于按会话隔离免费/付费切换与冷却（命中限流后仅当前会话切换付费，不影响其他会话）',
        },
        workspace_dir: {
          type: 'string',
          description: '工作区目录。默认使用当前工作目录',
        },
        isolate_worktree: {
          type: 'boolean',
          description: '可选：仅 mode="write" 生效；为每个分片创建独立 git worktree 并自动合并无冲突成功分片（默认 false）',
        },
        fail_fast: {
          type: 'boolean',
          description: '可选：任意分片失败时是否跳过未开始的分片（默认 false）',
        },
        async: {
          type: 'boolean',
          description: '可选：异步后台执行并立即返回 task_id（默认 false）',
        },
        prefer_paid: {
          type: 'boolean',
          description: '可选：优先使用付费高可靠模型链路（默认 false）',
        },
        deadline_sec: {
          type: 'number',
          minimum: 1,
          description: '可选：本次任务总截止时间（秒）',
        },
        idle_timeout_sec: {
          type: 'number',
          minimum: 0,
          description: '可选：无输出空闲超时（秒）',
        },
        queue_timeout_sec: {
          type: 'number',
          minimum: 1,
          description: '可选：等待并发/队列槽位的最大时间（秒）',
        },
        blackboard_enabled: {
          type: 'boolean',
          description: 'Enable isolated task-scoped blackboard for this swarm batch (default true).',
        },
        initial_blackboard: {
          type: 'array',
          description: 'Optional initial L0 authoritative blackboard entries (e.g. contracts/constraints).',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['finding', 'contract', 'review', 'blocker'] },
              severity: { type: 'string', enum: ['info', 'warning', 'fatal'] },
              title: { type: 'string' },
              content: { type: 'string' },
              refs: { type: 'array', items: { type: 'string' } },
              contract_key: { type: 'string' },
            },
            required: ['type', 'title', 'content'],
            additionalProperties: false,
          },
        },
      },
      required: ['mode', 'shared_sop', 'tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'route_workflow',
    description:
      'Orchestrator-led multi-stage dynamic workflow (sequential, DAG depends_on, parallel branches, declarative when conditions, bounded implement -> verify -> review rework loops, parallel blocker pause, in-place resume) with automatic isolated scoped blackboard.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        goal: { type: 'string' },
        workspace_dir: { type: 'string' },
        stages: {
          type: 'array',
          items: { type: 'object' },
        },
        initial_blackboard: {
          type: 'array',
          items: { type: 'object' },
        },
        max_total_reworks: {
          type: 'integer',
          minimum: 0,
          maximum: 20,
        },
        prefer_paid: { type: 'boolean' },
        async: { type: 'boolean' },
        deadline_sec: {
          type: 'number',
          minimum: 0,
        },
        resume: { type: 'boolean' },
        workflow_id: { type: 'string' },
        decisions: {
          type: 'array',
          items: { type: 'object' },
        },
        resolve_blocker_ids: {
          type: 'array',
          items: { type: 'string' },
        },
        resolve_all_blockers: { type: 'boolean' },
        stage_overrides: { type: 'object' },
        retry_paused_stages: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'router_blackboard',
    description:
      'Read, list, or post L0 orchestrator authoritative entries / resolve blockers on a task-scoped blackboard (read-only once archived; never dispatches tasks).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read', 'write', 'resolve', 'list'],
        },
        scope_id: { type: 'string' },
        type: {
          type: 'string',
          enum: ['finding', 'contract', 'review', 'blocker'],
        },
        severity: {
          type: 'string',
          enum: ['info', 'warning', 'fatal'],
        },
        status: {
          type: 'string',
          enum: ['open', 'resolved', 'superseded'],
        },
        stage_id: { type: 'string' },
        authority: {
          type: 'string',
          enum: ['orchestrator', 'worker'],
        },
        title: { type: 'string' },
        content: { type: 'string' },
        refs: {
          type: 'array',
          items: { type: 'string' },
        },
        contract_key: { type: 'string' },
        resolves_entry_id: { type: 'string' },
        entry_id: { type: 'string' },
        decision_entry_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'route_review',
    description:
      'L3 Critic 异构对抗评审层（默认 opencode-go/glm-5.3#max 纯文本；多模态/降级回退 opencode-go/kimi-k3.1-pro#high，10min 超时，严格 --agent plan 只读）。大 Diff / 多文件按需先派 L4 Review Scout 提取证据；图片/PDF 附件可交 L4 生成 <=1500 字摘要或直接交 Kimi 评审。支持 spec_review / diff_review / doc_review。[Pre-dispatch brief required] Before calling this tool, output one short line telling the user the subagent count and expected model/tier.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['spec_review', 'diff_review', 'doc_review'],
          description: '评审模式：spec_review（方案审计）、diff_review（代码 Diff 找茬）、doc_review（文档论证审计）',
        },
        content: {
          type: 'string',
          description: '待评审的 Spec、变更目标说明或文档内容',
        },
        conversation_id: {
          type: 'string',
          description: '可选：会话 ID，用于按会话隔离免费/付费切换与冷却（命中限流后仅当前会话切换付费，不影响其他会话）',
        },
        workspace_dir: {
          type: 'string',
          description: '工作区目录。默认使用当前工作目录',
        },
        target_paths: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：限定 L3 只读核查的关联文件路径',
        },
        diff_ref: {
          type: 'string',
          description: '可选：仅 diff_review 生效，如 "HEAD" 或 "main...HEAD"（默认采集当前工作区相对 HEAD 的变更）',
        },
        focus_areas: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：重点审查维度（如 concurrency, security, backward_compatibility, data_integrity）',
        },
        strictness: {
          type: 'string',
          enum: ['normal', 'adversarial'],
          description: '可选：评审严格度，默认 adversarial（红队挑刺模式）',
        },
        use_scout: {
          type: 'boolean',
          description: '可选：强制开启（true）或跳过（false）L4 Muse Ember 预审取证；省略时按 Diff/文件规模自动触发',
        },
        multimodal: {
          type: 'string',
          enum: ['auto', 'force', 'off'],
          description: '可选：多模态路由模式，默认 auto（自动识别图片/PDF 与前端大改）；force 强制 Kimi 多模态直审，off 仅纯文本',
        },
        attachments: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：图片 / PDF 等待评审附件路径列表',
        },
        async: {
          type: 'boolean',
          description: '可选：异步后台执行并立即返回 task_id（默认 false）',
        },
        prefer_paid: {
          type: 'boolean',
          description: '可选：优先使用付费高可靠模型链路（默认 false）',
        },
        deadline_sec: {
          type: 'number',
          minimum: 1,
          description: '可选：本次任务总截止时间（秒）',
        },
        idle_timeout_sec: {
          type: 'number',
          minimum: 0,
          description: '可选：无输出空闲超时（秒）',
        },
      },
      required: ['mode', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'route_wait',
    description:
      '等待后台异步任务完成或返回当前进度（最多等待 wait_sec，默认 30 秒、上限 120 秒）。等待超时不会取消任务。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: '异步任务的 task_id',
        },
        wait_sec: {
          type: 'number',
          minimum: 0,
          maximum: 120,
          description: '可选：最长等待秒数（默认 30，上限 120）',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'route_cancel',
    description: '取消正在运行的后台异步任务并终止其子进程组。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: '要取消的异步任务 task_id',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'router_task',
    description:
      '只读查询单个任务（按 task_id），返回状态、摘要、session_id、log_path、进度、修改文件等信息。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: '任务 task_id',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'router_recent_tasks',
    description: '只读列出最近任务，可按状态和工具过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          description: '可选：返回任务数量上限（默认 10）',
        },
        status: {
          type: 'string',
          description: '可选：按任务状态过滤',
        },
        tool: {
          type: 'string',
          description: '可选：按工具名称过滤',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'router_status',
    description:
      '查看路由器状态：OpenCode CLI 版本、实时热加载的 4 层模型配置（模型、variant、超时、上下文提示）、热服务探测结果、强制路由策略状态、本地看板地址以及最近一次调用的 last_call。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'router_dashboard',
    description:
      '打开或管理本地插件可视化看板（动态委派拓扑结构 + 实时任务列表 + 日志查看器）。支持在 Antigravity 插件面板（侧面板 / 全页）内原生渲染，同时兼容本地 HTTP 端口（status / start / stop / url）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'start', 'stop', 'url'],
          description: '操作类型：status（默认）、start、stop 或 url',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_RESOURCE_URI,
      },
      [ANTIGRAVITY_UI_EXTENSION]: {
        entrypoints: [
          { type: 'aux_pane', title: 'OpenCode Router' },
          { type: 'global', title: 'OpenCode Router' },
        ],
      },
    },
  },
  {
    name: 'router_dashboard_state',
    description: 'Internal MCP App helper: fetch the live delegation topology and task list snapshot.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'router_dashboard_log',
    description: 'Internal MCP App helper: fetch a bounded raw log preview for a specific delegation task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Delegation task ID',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'router_dashboard_blackboard',
    description: 'Internal MCP App helper: fetch a read-only blackboard snapshot for a task scope.',
    inputSchema: {
      type: 'object',
      properties: {
        scope_id: {
          type: 'string',
          description: 'Blackboard scope ID',
        },
        type: {
          type: 'string',
          enum: ['finding', 'contract', 'review', 'blocker'],
        },
      },
      required: ['scope_id'],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'router_dashboard_clear',
    description: 'Internal MCP App helper: clear completed delegation tasks and return the refreshed snapshot.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

const RESOURCES = [
  {
    uri: DASHBOARD_RESOURCE_URI,
    name: 'opencode-router-dashboard',
    title: 'OpenCode Router Dashboard',
    description:
      'Dynamic delegation topology, live task list, and raw log inspector for OpenCode Hierarchical Router.',
    mimeType: MCP_APP_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
];

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

function toolResult(id, result, isError = false, structuredContent = undefined) {
  const payload = {
    content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }],
    isError,
  };
  if (structuredContent !== undefined) {
    payload.structuredContent = structuredContent;
  }
  return {
    jsonrpc: '2.0',
    id,
    result: payload,
  };
}

async function dispatchTool(name, args, callOptions = {}) {
  switch (name) {
    case 'route_explore':
      return { text: await router.routeExplore(args, callOptions) };
    case 'route_implement':
      return { text: await router.routeImplement(args, callOptions) };
    case 'route_verify':
      return { text: await router.routeVerify(args, callOptions) };
    case 'route_swarm':
      return { text: await router.routeSwarm(args, callOptions) };
    case 'route_workflow':
      return { text: await router.routeWorkflow(args, callOptions) };
    case 'router_blackboard':
      return { text: await router.routerBlackboard(args) };
    case 'route_review':
      return { text: await router.routeReview(args, callOptions) };
    case 'route_wait':
      return { text: await router.routeWait(args, callOptions) };
    case 'route_cancel':
      return { text: await router.routeCancel(args) };
    case 'router_task':
      return { text: await router.routerTask(args) };
    case 'router_recent_tasks':
      return { text: await router.routerRecentTasks(args) };
    case 'router_status': {
      if (dashboardAutoStartPromise) await dashboardAutoStartPromise;
      const status = await router.routerStatus(args);
      if (status && typeof status === 'object') {
        status.dashboard = {
          ...(status.dashboard || {}),
          ...dashboard.getInfo(),
        };
      }
      return { text: status };
    }
    case 'router_dashboard': {
      if (dashboardAutoStartPromise) await dashboardAutoStartPromise;
      const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'status';
      let info;
      if (action === 'start') {
        info = await dashboard.start();
      } else if (action === 'stop') {
        info = await dashboard.stop();
      } else {
        info = dashboard.getInfo();
        if (action === 'url' && !info.running) {
          info = await dashboard.start();
        }
      }
      return {
        text: info,
        structuredContent: {
          dashboard: info,
          snapshot: dashboard.getSnapshot(),
        },
      };
    }
    case 'router_dashboard_state': {
      if (dashboardAutoStartPromise) await dashboardAutoStartPromise;
      const snapshot = dashboard.getSnapshot();
      return {
        text: snapshot,
        structuredContent: { snapshot },
      };
    }
    case 'router_dashboard_log': {
      const taskId = typeof args?.task_id === 'string' ? args.task_id : '';
      const logResult = dashboard.getTaskLog(taskId);
      return {
        text: logResult,
        structuredContent: logResult,
      };
    }
    case 'router_dashboard_blackboard': {
      const result = await dashboard.getBlackboard(args.scope_id, { type: args.type });
      if (result.statusCode !== 200) {
        return { text: { ok: false, statusCode: result.statusCode, error: result.error }, isError: true };
      }
      return { text: result.data };
    }
    case 'router_dashboard_clear': {
      const snapshot = dashboard.clearCompleted();
      return {
        text: { ok: true, total_tasks: snapshot.tasks?.length ?? 0 },
        structuredContent: { ok: true, snapshot },
      };
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${String(name)}`), { code: 'UNKNOWN_TOOL' });
  }
}

const activeRequests = new Map();

function activeRequestKey(id) {
  if (typeof id === 'number') return `number:${id}`;
  if (typeof id === 'string') return `string:${id}`;
  if (id !== null && typeof id === 'object') {
    try {
      return `object:${JSON.stringify(id)}`;
    } catch {
      return `object:${String(id)}`;
    }
  }
  return `${typeof id}:${String(id)}`;
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return jsonRpcError(null, -32600, 'Invalid Request');
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  const id = msg.id;

  if (typeof msg.method !== 'string' || !msg.method) {
    return hasId ? jsonRpcError(id, -32600, 'Invalid Request: method must be a string') : null;
  }

  // Notifications (no id) never receive a response, e.g. notifications/initialized.
  if (!hasId) {
    debugLog('notification', msg.method);
    if (msg.method === 'notifications/cancelled') {
      const requestId = msg.params?.requestId;
      if (requestId !== undefined && requestId !== null) {
        const key = activeRequestKey(requestId);
        const entry = activeRequests.get(key);
        if (entry) {
          try {
            entry.controller.abort(new Error(msg.params?.reason || 'MCP request cancelled'));
          } catch {
            /* ignore */
          }
          activeRequests.delete(key);
        }
      }
    }
    return null;
  }

  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  switch (msg.method) {
    case 'initialize': {
      const protocolVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION;
      const capabilities = {
        tools: {},
        resources: {},
      };
      if (params?.capabilities?.extensions?.[MCP_UI_EXTENSION]) {
        capabilities.extensions = {
          [MCP_UI_EXTENSION]: {
            mimeTypes: [MCP_APP_MIME_TYPE],
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities,
          serverInfo: SERVER_INFO,
        },
      };
    }
    case 'notifications/initialized':
      // A notification normally has no id; if a client sends an id anyway, answer politely.
      return { jsonrpc: '2.0', id, result: {} };
    case 'shutdown':
      return { jsonrpc: '2.0', id, result: null };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: RESOURCES } };
    case 'resources/read': {
      const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
      if (!uri) {
        return jsonRpcError(id, -32602, 'Invalid params: resources/read requires a string "uri"');
      }
      if (uri !== DASHBOARD_RESOURCE_URI) {
        return jsonRpcError(id, -32002, `Resource not found: ${uri}`);
      }
      try {
        const html = dashboard.getHtml();
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: DASHBOARD_RESOURCE_URI,
                mimeType: MCP_APP_MIME_TYPE,
                text: html,
                _meta: {
                  ui: {
                    prefersBorder: false,
                  },
                },
              },
            ],
          },
        };
      } catch (err) {
        return jsonRpcError(id, -32603, `Failed to read dashboard UI resource: ${err?.message || String(err)}`);
      }
    }
    case 'tools/call': {
      const name = params.name;
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      if (typeof name !== 'string' || !name) {
        return toolResult(id, 'Invalid params: tools/call requires a string "name"', true);
      }
      const controller = new AbortController();
      const key = activeRequestKey(id);
      activeRequests.set(key, { id, controller, tool: name });
      const callOptions = { signal: controller.signal, enforceSyncDeadline: !args.async };
      try {
        const dispatched = await dispatchTool(name, args, callOptions);
        if (controller.signal.aborted) return null;
        return toolResult(id, dispatched.text, Boolean(dispatched.isError), dispatched.structuredContent);
      } catch (err) {
        if (controller.signal.aborted) return null;
        debugLog('tools/call failed', name, err?.stack || String(err));
        if (err && err.code === 'UNKNOWN_TOOL') {
          return toolResult(id, err.message, true);
        }
        return toolResult(id, `Error: ${err?.message || String(err)}`, true);
      } finally {
        activeRequests.delete(key);
      }
    }
    default:
      return jsonRpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

function writeLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const LIFECYCLE_METHODS = new Set(['initialize', 'notifications/initialized', 'shutdown', 'exit']);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
let lifecycleQueue = Promise.resolve();
const inFlight = new Set();

function trackTask(promise) {
  inFlight.add(promise);
  promise.finally(() => {
    inFlight.delete(promise);
  });
  return promise;
}

async function processSingleMessage(msg) {
  const resp = await handleMessage(msg);
  if (resp) writeLine(resp);
}

rl.on('line', (line) => {
  if (!line || !line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    writeLine(jsonRpcError(null, -32700, 'Parse error'));
    return;
  }

  if (Array.isArray(msg)) {
    if (msg.length === 0) {
      writeLine(jsonRpcError(null, -32600, 'Invalid Request'));
      return;
    }
    const batchPromise = (async () => {
      await lifecycleQueue;
      const results = await Promise.all(msg.map((item) => handleMessage(item)));
      const responses = results.filter(Boolean);
      if (responses.length > 0) {
        writeLine(responses);
      }
    })().catch((err) => {
      process.stderr.write(`[opencode-router] batch request handling error: ${err?.stack || err}\n`);
    });
    trackTask(batchPromise);
    return;
  }

  const isLifecycle = msg && typeof msg === 'object' && LIFECYCLE_METHODS.has(msg.method);
  if (isLifecycle) {
    const pendingBeforeShutdown = msg.method === 'shutdown' ? [...inFlight] : [];
    lifecycleQueue = lifecycleQueue
      .then(async () => {
        if (pendingBeforeShutdown.length > 0) {
          await Promise.allSettled(pendingBeforeShutdown);
        }
        await processSingleMessage(msg);
      })
      .catch((err) => {
        process.stderr.write(`[opencode-router] lifecycle handling error: ${err?.stack || err}\n`);
      });
    return;
  }

  // Concurrent dispatch by JSON-RPC id (waits only for any pending lifecycle handshake).
  const reqPromise = lifecycleQueue
    .then(() => processSingleMessage(msg))
    .catch((err) => {
      process.stderr.write(`[opencode-router] request handling error: ${err?.stack || err}\n`);
    });
  trackTask(reqPromise);
});

rl.on('close', () => {
  for (const entry of activeRequests.values()) {
    try {
      entry.controller.abort(new Error('MCP connection closed'));
    } catch {
      /* ignore */
    }
  }
  activeRequests.clear();
  Promise.allSettled([lifecycleQueue, ...inFlight]).finally(async () => {
    try {
      if (dashboardAutoStartPromise) await dashboardAutoStartPromise;
      await dashboard.stop();
    } catch {
      /* ignore */
    }
    try {
      await router.shutdown?.();
    } catch (err) {
      debugLog('router shutdown failed', err?.message || String(err));
    }
    debugLog('stdin closed; shutting down');
    process.exitCode = 0;
  });
});

process.on('uncaughtException', (err) => {
  process.stderr.write(`[opencode-router] uncaughtException: ${err?.stack || err}\n`);
});

process.on('unhandledRejection', (err) => {
  process.stderr.write(`[opencode-router] unhandledRejection: ${err?.stack || err}\n`);
});
