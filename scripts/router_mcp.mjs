#!/usr/bin/env node
/**
 * opencode-router MCP stdio server.
 *
 * Zero-dependency JSON-RPC 2.0 over newline-delimited stdin/stdout.
 * All diagnostics go to stderr; stdout carries protocol messages only.
 */

import { createInterface } from 'node:readline';
import { createRouter } from './router_core.mjs';
import { createDashboardServer } from './router_dashboard.mjs';

const SERVER_INFO = { name: 'opencode-router', version: '1.1.0' };
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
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

const router = createRouter();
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
      'L1 只读探索层（opencode-go/hy4-flash#none）。用于跨文件扫描、阅读大段代码或压缩冗长日志，只返回「关键文件路径 + 行号范围 + 核心逻辑摘要」，严格剥离思考内容并截断到 max_output_chars；完整原文写入 log_path。遇到额度/不可用时自动降级到 fallback_chain。',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: '要探索的具体问题或目标（越聚焦越好）',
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
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'route_implement',
    description:
      'L2 实现层（opencode-go/deepseek-v4.1-flash#high）。按精确 Spec 与 allowed_files 白名单在 --auto 模式下实现、运行 verify_command 并修复（同一错误最多 2 轮熔断）。失败时按 fallback_chain 自动降级并跳过上下文不足的模型；返回紧凑 JSON：status、model_used、fallback_level、fallback_reasons、modified_files、git_diff_stat、summary、verify_exit_code、verify_errors、log_path、duration_ms。',
    inputSchema: {
      type: 'object',
      properties: {
        spec: {
          type: 'string',
          description: '精确的实现规格：目标、接口契约、边界条件、验收标准',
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
          description: '实现完成后由路由直接在 workspace_dir 执行的权威验证命令',
        },
      },
      required: ['spec'],
      additionalProperties: false,
    },
  },
  {
    name: 'route_verify',
    description:
      '验证入口。若 command_or_goal 看起来是 shell 命令，先在 workspace_dir 直接执行；退出码为 0 时立即返回（0 模型 token）。失败或输入是描述性验证目标时，先交 L1 explore 压缩日志/定位根因，若输出 NEEDS_DEEP_DIAGNOSIS 或 L1 失败则升级到 L2 coder（含 fallback_chain 与 2 轮熔断）。',
    inputSchema: {
      type: 'object',
      properties: {
        command_or_goal: {
          type: 'string',
          description: '要执行的验证命令（如 "npm test"）或需要核验的描述性目标',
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
      '管理本地插件可视化看板（动态委派拓扑结构 + 实时任务列表 + 日志查看器）。支持 status / start / stop / url 操作，返回看板运行状态、访问 URL 与当前活跃任务数。',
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
  },
];

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

function toolResult(id, result, isError = false) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }],
      isError,
    },
  };
}

async function dispatchTool(name, args) {
  switch (name) {
    case 'route_explore':
      return router.routeExplore(args);
    case 'route_implement':
      return router.routeImplement(args);
    case 'route_verify':
      return router.routeVerify(args);
    case 'router_status': {
      if (dashboardAutoStartPromise) await dashboardAutoStartPromise;
      const status = await router.routerStatus(args);
      if (status && typeof status === 'object') {
        status.dashboard = {
          ...(status.dashboard || {}),
          ...dashboard.getInfo(),
        };
      }
      return status;
    }
    case 'router_dashboard': {
      if (dashboardAutoStartPromise) await dashboardAutoStartPromise;
      const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'status';
      if (action === 'start') {
        return dashboard.start();
      }
      if (action === 'stop') {
        return dashboard.stop();
      }
      const info = dashboard.getInfo();
      if (action === 'url' && !info.running) {
        return dashboard.start();
      }
      return info;
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${String(name)}`), { code: 'UNKNOWN_TOOL' });
  }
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
    return null;
  }

  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  switch (msg.method) {
    case 'initialize': {
      const protocolVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }
    case 'notifications/initialized':
      // A notification normally has no id; if a client sends an id anyway, answer politely.
      return { jsonrpc: '2.0', id, result: {} };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    case 'tools/call': {
      const name = params.name;
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      if (typeof name !== 'string' || !name) {
        return toolResult(id, 'Invalid params: tools/call requires a string "name"', true);
      }
      try {
        const result = await dispatchTool(name, args);
        return toolResult(id, result, false);
      } catch (err) {
        debugLog('tools/call failed', name, err?.stack || String(err));
        if (err && err.code === 'UNKNOWN_TOOL') {
          return toolResult(id, err.message, true);
        }
        return toolResult(id, `Error: ${err?.message || String(err)}`, true);
      }
    }
    default:
      return jsonRpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

function writeLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
let queue = Promise.resolve();

rl.on('line', (line) => {
  if (!line || !line.trim()) return;
  queue = queue
    .then(async () => {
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
        const responses = [];
        for (const item of msg) {
          const resp = await handleMessage(item);
          if (resp) responses.push(resp);
        }
        if (responses.length > 0) {
          process.stdout.write(`${JSON.stringify(responses)}\n`);
        }
        return;
      }
      const resp = await handleMessage(msg);
      if (resp) writeLine(resp);
    })
    .catch((err) => {
      process.stderr.write(`[opencode-router] request handling error: ${err?.stack || err}\n`);
    });
});

rl.on('close', () => {
  queue
    .finally(async () => {
      try {
        if (dashboardAutoStartPromise) await dashboardAutoStartPromise;
        await dashboard.stop();
      } catch {
        /* ignore */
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
