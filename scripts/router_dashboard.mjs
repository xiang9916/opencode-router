#!/usr/bin/env node
/**
 * opencode-router Local Plugin Dashboard Server.
 *
 * Zero-dependency HTTP + Server-Sent Events (SSE) server that visualizes:
 *   1. Dynamic delegation topology (L0 -> L1/L2/Direct Shell -> Fallback chain)
 *   2. Real-time active & historical task list with attempt chains and log viewer
 *
 * Usage (standalone):
 *   node scripts/router_dashboard.mjs [--port 4098] [--host 127.0.0.1] [--config <path>]
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouter, loadConfig, PLUGIN_ROOT } from './router_core.mjs';
import { createStateStore, STATE_FILENAME } from './router_state.mjs';
import {
  createBlackboardStore,
  sanitizeScopeId,
  isInsideDir,
  summarizeBlackboard,
  BLACKBOARD_TYPES,
} from './router_blackboard.mjs';

const __filename = fileURLToPath(import.meta.url);
export const DASHBOARD_HTML_PATH = path.join(PLUGIN_ROOT, 'assets', 'dashboard.html');
export const DASHBOARD_RESOURCE_URI = 'ui://opencode-router/dashboard.html';
const VERSION = '1.5.0';
const MAX_LOG_PREVIEW_BYTES = 64 * 1024;

function probeExistingDashboard(host, port, timeoutMs = 600) {
  return new Promise((resolve) => {
    const req = http.get(
      { host, port, path: '/api/health', timeout: timeoutMs, headers: { connection: 'close' } },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk.toString();
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            resolve(
              Boolean(
                parsed?.ok &&
                  parsed?.service === 'opencode-router-dashboard' &&
                  parsed?.version === VERSION &&
                  Array.isArray(parsed?.capabilities) &&
                  parsed.capabilities.includes('blackboard'),
              ),
            );
          } catch {
            resolve(false);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

function readLogPreview(logPath, logDir) {
  if (!logPath || !isInsideDir(logDir, logPath)) {
    return { error: 'Log path is outside configured log_dir', status: 403 };
  }
  if (!fs.existsSync(logPath)) {
    return { error: 'Log file not found', status: 404 };
  }
  const stat = fs.statSync(logPath);
  if (stat.size <= MAX_LOG_PREVIEW_BYTES) {
    return {
      status: 200,
      content: fs.readFileSync(logPath, 'utf8'),
      truncated: false,
      total_bytes: stat.size,
    };
  }
  const fd = fs.openSync(logPath, 'r');
  try {
    const buf = Buffer.alloc(MAX_LOG_PREVIEW_BYTES);
    const startOffset = stat.size - MAX_LOG_PREVIEW_BYTES;
    fs.readSync(fd, buf, 0, MAX_LOG_PREVIEW_BYTES, startOffset);
    return {
      status: 200,
      content: `...(showing last ${MAX_LOG_PREVIEW_BYTES} of ${stat.size} bytes)...\n${buf.toString('utf8')}`,
      truncated: true,
      total_bytes: stat.size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function createDashboardServer(options = {}) {
  const configPath = options.configPath || options.router?.configPath;
  const router = options.router || null;
  const stateStore = options.stateStore || router?.stateStore || createStateStore({ persist: true });
  let blackboardStore = options.blackboardStore || router?.blackboardStore || null;
  let syncedBlackboardLogDir = null;

  let server = null;
  let running = false;
  let reused = false;
  let boundHost = options.host || '127.0.0.1';
  let boundPort = options.port || null;
  let boundUrl = null;
  let pollTimer = null;
  let lastDiskMtimeMs = 0;
  let lastBlackboardMtimeMs = 0;

  /** @type {Set<http.ServerResponse>} */
  const sseClients = new Set();

  function ensureBlackboardStore(logDir) {
    if (!blackboardStore) {
      blackboardStore = createBlackboardStore({ logDir });
    }
    const resolved = path.resolve(String(logDir ?? ''));
    if (syncedBlackboardLogDir !== resolved) {
      if (typeof blackboardStore.setLogDir === 'function') {
        blackboardStore.setLogDir(resolved);
      }
      syncedBlackboardLogDir = resolved;
    }
    return blackboardStore;
  }

  function safeLoadConfig() {
    try {
      const cfg = router ? router.loadConfig() : loadConfig(configPath);
      stateStore.setLogDir(cfg.log_dir);
      ensureBlackboardStore(cfg.log_dir);
      return cfg;
    } catch {
      return {
        explore: { model: 'opencode-go/hy4-flash', variant: 'none' },
        coder: { model: 'opencode-go/deepseek-v4.1-flash', variant: 'high', max_fix_rounds: 2 },
        fallback_chain: [],
        log_dir: '/tmp/opencode-router-logs',
        routing_policy: { mandatory_delegation: true, max_direct_read_lines: 120 },
        dashboard: { enabled: true, host: '127.0.0.1', port: 4098, auto_start: true },
      };
    }
  }

  function buildSnapshot() {
    const cfg = safeLoadConfig();
    return stateStore.getSnapshot(cfg, {
      server_info: {
        version: VERSION,
        dashboard_url: boundUrl,
        config_path: configPath || null,
        log_dir: cfg.log_dir,
        opencode_server_url: cfg.opencode_server_url || null,
      },
    });
  }

  function broadcastSnapshot() {
    if (sseClients.size === 0) return;
    const payload = `event: snapshot\ndata: ${JSON.stringify(buildSnapshot())}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const onStoreUpdate = () => {
    broadcastSnapshot();
  };

  function sendJson(res, statusCode, data) {
    const body = JSON.stringify(data);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function handleRequest(req, res) {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        const html = fs.readFileSync(DASHBOARD_HTML_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
      } catch (err) {
        sendJson(res, 500, { error: `Failed to load dashboard UI: ${err.message}` });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'opencode-router-dashboard',
        version: VERSION,
        capabilities: ['topology', 'workflow', 'blackboard'],
        pid: process.pid,
        url: boundUrl,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, buildSnapshot());
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(buildSnapshot())}\n\n`);
      sseClients.add(res);

      const heartbeat = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(heartbeat);
          sseClients.delete(res);
        }
      }, 15000);
      if (heartbeat.unref) heartbeat.unref();

      req.on('close', () => {
        clearInterval(heartbeat);
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/blackboard/')) {
      let scopeId;
      try {
        scopeId = decodeURIComponent(pathname.slice('/api/blackboard/'.length));
      } catch {
        sendJson(res, 400, { error: 'Invalid scope_id encoding' });
        return;
      }
      const type = urlObj.searchParams.get('type');
      readBlackboardScope(scopeId, { type })
        .then((result) => {
          if (result.error) {
            sendJson(res, result.statusCode, { error: result.error });
            return;
          }
          sendJson(res, result.statusCode, result.data);
        })
        .catch((err) => {
          sendJson(res, 500, { error: err?.message || 'Failed to read blackboard scope' });
        });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/logs/')) {
      let taskId;
      try {
        taskId = decodeURIComponent(pathname.slice('/api/logs/'.length));
      } catch {
        sendJson(res, 400, { error: 'Invalid taskId encoding' });
        return;
      }
      const logResult = getTaskLog(taskId);
      if (logResult.error) {
        sendJson(res, logResult.status || 404, { error: logResult.error });
        return;
      }
      sendJson(res, 200, logResult);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/tasks/clear') {
      clearCompleted();
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  function startDiskSyncPoller() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (sseClients.size === 0) return;
      const cfg = safeLoadConfig();
      const stateFile = path.join(cfg.log_dir, STATE_FILENAME);
      let changed = false;
      try {
        const stat = fs.statSync(stateFile);
        if (stat.mtimeMs > lastDiskMtimeMs) {
          lastDiskMtimeMs = stat.mtimeMs;
          changed = true;
        }
      } catch {
        // state file does not exist yet
      }
      try {
        const stat = fs.statSync(path.join(cfg.log_dir, 'blackboards'));
        if (stat.mtimeMs > lastBlackboardMtimeMs) {
          lastBlackboardMtimeMs = stat.mtimeMs;
          changed = true;
        }
      } catch {
        // blackboards dir does not exist yet
      }
      if (changed) broadcastSnapshot();
    }, 1500);
    if (pollTimer.unref) pollTimer.unref();
  }

  function listenOn(srv, host, port) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        srv.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        srv.off('error', onError);
        resolve(srv.address());
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(port, host);
    });
  }

  async function start() {
    if (running) return getInfo();
    const cfg = safeLoadConfig();
    const desiredHost = options.host || cfg.dashboard?.host || '127.0.0.1';
    const desiredPort =
      options.port !== undefined && options.port !== null
        ? Number(options.port)
        : Number(cfg.dashboard?.port) || 4098;

    server = http.createServer(handleRequest);
    try {
      const addr = await listenOn(server, desiredHost, desiredPort);
      boundHost = desiredHost;
      boundPort = addr.port;
      boundUrl = `http://${boundHost}:${boundPort}`;
      running = true;
      reused = false;
      stateStore.on('update', onStoreUpdate);
      startDiskSyncPoller();
      return getInfo();
    } catch (err) {
      if (err && err.code === 'EADDRINUSE' && desiredPort > 0) {
        const isOurs = await probeExistingDashboard(desiredHost, desiredPort);
        if (isOurs) {
          server = null;
          boundHost = desiredHost;
          boundPort = desiredPort;
          boundUrl = `http://${boundHost}:${boundPort}`;
          running = true;
          reused = true;
          return getInfo();
        }
        // Fallback to an OS-assigned ephemeral port
        const addr = await listenOn(server, desiredHost, 0);
        boundHost = desiredHost;
        boundPort = addr.port;
        boundUrl = `http://${boundHost}:${boundPort}`;
        running = true;
        reused = false;
        stateStore.on('update', onStoreUpdate);
        startDiskSyncPoller();
        return getInfo();
      }
      server = null;
      throw err;
    }
  }

  async function stop() {
    stateStore.off('update', onStoreUpdate);
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    sseClients.clear();

    const srv = server;
    server = null;
    running = false;
    reused = false;
    if (srv) {
      await new Promise((resolve) => {
        srv.close(() => resolve());
      });
    }
    return getInfo();
  }

  function getHtml() {
    return fs.readFileSync(DASHBOARD_HTML_PATH, 'utf8');
  }

  function getTaskLog(taskId) {
    if (!taskId || typeof taskId !== 'string') {
      return { error: 'task_id is required', status: 400 };
    }
    const cfg = safeLoadConfig();
    const task = stateStore.getTask(taskId);
    if (!task) {
      return { error: `Task not found: ${taskId}`, status: 404 };
    }
    if (!task.log_path) {
      return { error: 'No log file recorded for this task yet', status: 404 };
    }
    const preview = readLogPreview(task.log_path, cfg.log_dir);
    if (preview.error) {
      return { error: preview.error, status: preview.status || 404 };
    }
    return {
      task_id: task.id,
      log_path: task.log_path,
      content: preview.content,
      truncated: preview.truncated,
      total_bytes: preview.total_bytes,
    };
  }

  function clearCompleted() {
    safeLoadConfig();
    stateStore.clearCompleted();
    return buildSnapshot();
  }

  async function readBlackboardScope(scopeId, filter = {}) {
    let cleanId;
    try {
      cleanId = sanitizeScopeId(scopeId);
    } catch {
      return { error: 'Invalid scope_id', statusCode: 400 };
    }
    const cfg = safeLoadConfig();
    const store = ensureBlackboardStore(cfg.log_dir);
    const f = filter && typeof filter === 'object' ? filter : {};
    let typeFilter = null;
    if (f.type !== undefined && f.type !== null) {
      const normalized = String(f.type).trim().toLowerCase();
      if (!BLACKBOARD_TYPES.includes(normalized)) {
        return {
          error: `Invalid blackboard type "${f.type}" (allowed: ${BLACKBOARD_TYPES.join(', ')})`,
          statusCode: 400,
        };
      }
      typeFilter = normalized;
    }
    let scope;
    try {
      scope = await store.getScope(cleanId);
    } catch (err) {
      if (err && err.code === 'INVALID_SCOPE_ID') {
        return { error: 'Invalid scope_id', statusCode: 400 };
      }
      throw err;
    }
    if (!scope) {
      return { error: 'Blackboard scope not found', statusCode: 404 };
    }
    const allEntries = Array.isArray(scope.entries) ? scope.entries : [];
    const filteredEntries = typeFilter
      ? allEntries.filter((entry) => entry && entry.type === typeFilter)
      : allEntries;
    return {
      statusCode: 200,
      data: {
        scope_id: scope.scope_id,
        parent_task_id: scope.parent_task_id,
        scope_kind: scope.scope_kind,
        title: scope.title,
        workspace_dir: scope.workspace_dir,
        archived: Boolean(scope.archived),
        archived_at: scope.archived_at || null,
        created_at: scope.created_at,
        updated_at: scope.updated_at,
        summary: summarizeBlackboard(scope),
        entries: filteredEntries,
      },
    };
  }

  function getBlackboard(scopeId, filter = {}) {
    return readBlackboardScope(scopeId, filter);
  }

  function getInfo() {
    const tasks = stateStore.getTasks();
    const activeCount = tasks.filter((t) => t.status === 'running').length;
    return {
      running,
      reused,
      host: boundHost,
      port: boundPort,
      url: running ? boundUrl : null,
      mcp_app_uri: DASHBOARD_RESOURCE_URI,
      active_tasks: activeCount,
      total_tasks: tasks.length,
    };
  }

  return {
    start,
    stop,
    getInfo,
    getSnapshot: buildSnapshot,
    getHtml,
    getTaskLog,
    clearCompleted,
    getBlackboard,
  };
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) out.port = Number(a.slice('--port='.length));
    else if (a === '--host' && argv[i + 1]) out.host = argv[++i];
    else if (a.startsWith('--host=')) out.host = a.slice('--host='.length);
    else if (a === '--config' && argv[i + 1]) out.configPath = argv[++i];
    else if (a.startsWith('--config=')) out.configPath = a.slice('--config='.length);
  }
  return out;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(entry) === __filename;
  }
}

if (isMainModule()) {
  const opts = parseCliArgs(process.argv.slice(2));
  const router = createRouter({ configPath: opts.configPath });
  const dashboard = createDashboardServer({
    router,
    configPath: opts.configPath,
    host: opts.host,
    port: opts.port,
  });
  dashboard
    .start()
    .then((info) => {
      process.stdout.write(`opencode-router dashboard running at ${info.url}\n`);
    })
    .catch((err) => {
      process.stderr.write(`Failed to start dashboard: ${err?.message || err}\n`);
      process.exitCode = 1;
    });
}
