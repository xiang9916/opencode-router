/**
 * opencode-router live delegation state store & topology builder.
 *
 * Tracks in-flight and completed delegations across L0 -> L1/L2/Shell -> Fallback tiers,
 * persists compact state snapshots to `<log_dir>/dashboard-state.json` atomically,
 * and emits real-time events for the Local Plugin Dashboard SSE stream.
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MAX_TASKS = 100;
export const STATE_FILENAME = 'dashboard-state.json';

function expandHome(input) {
  const s = String(input ?? '');
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function formatModelSpec(model, variant) {
  const base = typeof model === 'string' ? model : String(model ?? '');
  return variant && base && !base.includes('#') ? `${base}#${variant}` : base;
}

export function generateTaskId(tool = 'task') {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 7);
  const shortTool = String(tool).replace(/^route_/, '').replace(/[^a-z0-9]/gi, '').slice(0, 6) || 'task';
  return `${shortTool}-${ts}-${rand}`;
}

export function resolveTierNodeId(mode, level) {
  if (mode === 'shell') return 'shell';
  if (Number(level) > 0) return `fallback_${Number(level)}`;
  return mode === 'explore' ? 'L1' : 'L2';
}

function summarizeTitle(tool, input = {}) {
  let raw = '';
  if (tool === 'route_explore') {
    raw = String(input.question || '');
  } else if (tool === 'route_implement') {
    raw = String(input.spec || '');
  } else if (tool === 'route_verify') {
    raw = String(input.command_or_goal || '');
  }
  const firstLine = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').trim())
    .find(Boolean) || tool;
  return firstLine.length > 110 ? `${firstLine.slice(0, 107)}...` : firstLine;
}

/**
 * Builds the live delegation topology graph (nodes + edges) from the active
 * router-config.json tiers and the current task list.
 */
export function buildTopology(config = {}, tasks = []) {
  const exploreCfg = config?.explore || {};
  const coderCfg = config?.coder || {};
  const fallbacks = Array.isArray(config?.fallback_chain) ? config.fallback_chain : [];

  const nodesMap = new Map();
  const addNode = (node) => {
    nodesMap.set(node.id, {
      ...node,
      active_count: 0,
      total_count: 0,
      error_count: 0,
      total_duration_ms: 0,
      completed_count: 0,
      avg_duration_ms: 0,
      status: 'idle',
      active_tasks: [],
    });
  };

  addNode({
    id: 'L0',
    label: 'L0 Orchestrator',
    role: 'orchestrator',
    tier: 'L0',
    model: 'Antigravity L0',
    variant: '',
    model_spec: 'Antigravity L0',
    max_context_hint: null,
    timeout_sec: null,
  });

  addNode({
    id: 'L1',
    label: 'L1 Explore',
    role: 'explore',
    tier: 'L1',
    model: exploreCfg.model || 'opencode-go/hy4-flash',
    variant: exploreCfg.variant || '',
    model_spec: formatModelSpec(exploreCfg.model || 'opencode-go/hy4-flash', exploreCfg.variant || ''),
    max_context_hint: exploreCfg.max_context_hint ?? null,
    timeout_sec: exploreCfg.timeout_sec ?? null,
  });

  addNode({
    id: 'L2',
    label: 'L2 Coder',
    role: 'coder',
    tier: 'L2',
    model: coderCfg.model || 'opencode-go/deepseek-v4.1-flash',
    variant: coderCfg.variant || '',
    model_spec: formatModelSpec(coderCfg.model || 'opencode-go/deepseek-v4.1-flash', coderCfg.variant || ''),
    max_context_hint: coderCfg.max_context_hint ?? null,
    timeout_sec: coderCfg.timeout_sec ?? null,
    max_fix_rounds: coderCfg.max_fix_rounds ?? 2,
  });

  addNode({
    id: 'shell',
    label: 'Direct Shell',
    role: 'shell',
    tier: 'SHELL',
    model: '0-token fast path',
    variant: '',
    model_spec: 'Direct Shell (0 token)',
    max_context_hint: null,
    timeout_sec: null,
  });

  fallbacks.forEach((fb, idx) => {
    const level = idx + 1;
    addNode({
      id: `fallback_${level}`,
      label: `Fallback ${level}`,
      role: 'fallback',
      tier: `FB${level}`,
      name: fb.name || `fallback_${level}`,
      model: fb.model || '',
      variant: fb.variant || '',
      model_spec: formatModelSpec(fb.model || '', fb.variant || ''),
      max_context_hint: fb.max_context_hint ?? null,
      timeout_sec: fb.timeout_sec ?? null,
    });
  });

  // Base static edges representing possible delegation paths
  const edgesMap = new Map();
  const ensureEdge = (from, to, kind) => {
    const id = `${from}->${to}`;
    if (!edgesMap.has(id)) {
      edgesMap.set(id, {
        id,
        from,
        to,
        kind,
        count: 0,
        active: false,
        active_count: 0,
        last_reason: null,
      });
    }
    return edgesMap.get(id);
  };

  ensureEdge('L0', 'L1', 'primary');
  ensureEdge('L0', 'L2', 'primary');
  ensureEdge('L0', 'shell', 'primary');
  ensureEdge('L1', 'L2', 'escalation');
  if (fallbacks.length > 0) {
    ensureEdge('L1', 'fallback_1', 'fallback');
    ensureEdge('L2', 'fallback_1', 'fallback');
    for (let i = 1; i < fallbacks.length; i++) {
      ensureEdge(`fallback_${i}`, `fallback_${i + 1}`, 'fallback');
    }
  }

  // Aggregate live + historical task telemetry onto nodes and edges
  const l0Node = nodesMap.get('L0');
  for (const task of tasks) {
    const isRunning = task.status === 'running';
    l0Node.total_count += 1;
    if (isRunning) {
      l0Node.active_count += 1;
      l0Node.active_tasks.push({
        id: task.id,
        tool: task.tool,
        title: task.title,
        started_at: task.started_at,
      });
    }

    const pathNodes = Array.isArray(task.route_path) && task.route_path.length > 0 ? task.route_path : ['L0'];
    const visitedNodes = new Set();

    for (let i = 1; i < pathNodes.length; i++) {
      const from = pathNodes[i - 1];
      const to = pathNodes[i];
      if (!nodesMap.has(from) || !nodesMap.has(to)) continue;
      const kind =
        to.startsWith('fallback_')
          ? 'fallback'
          : from === 'L1' && to === 'L2'
            ? 'escalation'
            : 'primary';
      const edge = ensureEdge(from, to, kind);
      edge.count += 1;
      if (isRunning && i === pathNodes.length - 1) {
        edge.active = true;
        edge.active_count += 1;
      }
      if (kind === 'fallback' && Array.isArray(task.fallback_reasons) && task.fallback_reasons.length > 0) {
        edge.last_reason = task.fallback_reasons[task.fallback_reasons.length - 1];
      }
      visitedNodes.add(to);
    }

    for (const nodeId of visitedNodes) {
      const node = nodesMap.get(nodeId);
      if (!node) continue;
      node.total_count += 1;
      if (isRunning && task.current_tier === nodeId) {
        node.active_count += 1;
        node.active_tasks.push({
          id: task.id,
          tool: task.tool,
          title: task.title,
          started_at: task.started_at,
          model: task.current_model || node.model_spec,
        });
      }
    }

    // Track per-attempt duration and errors on the corresponding node
    const attempts = Array.isArray(task.attempts) ? task.attempts : [];
    for (const att of attempts) {
      const nodeId = att.tier_id || resolveTierNodeId(att.phase || 'implement', att.level || 0);
      const node = nodesMap.get(nodeId);
      if (!node) continue;
      if (att.ok === false && !att.skipped) {
        node.error_count += 1;
      }
      if (Number.isFinite(Number(att.duration_ms)) && Number(att.duration_ms) >= 0 && !att.skipped) {
        node.total_duration_ms += Number(att.duration_ms);
        node.completed_count += 1;
      }
    }

    // Direct shell fast path duration
    if (task.source === 'shell' && !isRunning) {
      const shellNode = nodesMap.get('shell');
      if (shellNode && Number.isFinite(Number(task.duration_ms))) {
        shellNode.total_duration_ms += Number(task.duration_ms);
        shellNode.completed_count += 1;
      }
    }
  }

  // Finalize derived node status & avg latency
  for (const node of nodesMap.values()) {
    node.avg_duration_ms =
      node.completed_count > 0 ? Math.round(node.total_duration_ms / node.completed_count) : 0;
    if (node.active_count > 0) {
      node.status = 'active';
    } else if (node.error_count > 0 && node.error_count >= node.total_count) {
      node.status = 'error';
    } else if (node.error_count > 0) {
      node.status = 'degraded';
    } else {
      node.status = 'idle';
    }
  }

  return {
    nodes: [...nodesMap.values()],
    edges: [...edgesMap.values()],
  };
}

export function computeMetrics(tasks = []) {
  const total = tasks.length;
  let running = 0;
  let succeeded = 0;
  let failed = 0;
  let fallbackUsed = 0;
  let shellFastPath = 0;
  let totalDurationMs = 0;
  let completedCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalReasoningTokens = 0;

  for (const t of tasks) {
    if (t.status === 'running') {
      running += 1;
    } else {
      completedCount += 1;
      if (Number.isFinite(Number(t.duration_ms))) totalDurationMs += Number(t.duration_ms);
      if (t.status === 'ok' || t.status === 'passed' || t.status === 'diagnosed') {
        succeeded += 1;
      } else {
        failed += 1;
      }
    }
    if (Number(t.fallback_level) > 0) fallbackUsed += 1;
    if (t.source === 'shell') shellFastPath += 1;
    if (t.tokens && typeof t.tokens === 'object') {
      totalInputTokens += Number(t.tokens.input) || 0;
      totalOutputTokens += Number(t.tokens.output) || 0;
      totalReasoningTokens += Number(t.tokens.reasoning) || 0;
    }
  }

  return {
    total_tasks: total,
    running_tasks: running,
    succeeded_tasks: succeeded,
    failed_tasks: failed,
    success_rate: completedCount > 0 ? Math.round((succeeded / completedCount) * 100) : 100,
    fallback_count: fallbackUsed,
    shell_fast_path_count: shellFastPath,
    avg_duration_ms: completedCount > 0 ? Math.round(totalDurationMs / completedCount) : 0,
    tokens: {
      input: totalInputTokens,
      output: totalOutputTokens,
      reasoning: totalReasoningTokens,
    },
  };
}

/**
 * Creates a live delegation state store with optional atomic disk persistence.
 */
export function createStateStore(options = {}) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(100);

  const maxTasks = Number(options.maxTasks) > 0 ? Math.floor(Number(options.maxTasks)) : DEFAULT_MAX_TASKS;
  const persist = options.persist !== false;
  let logDir = options.logDir ? path.resolve(expandHome(options.logDir)) : null;

  /** @type {Map<string, object>} */
  const tasksMap = new Map();

  function getStateFilePath(overrideLogDir) {
    const dir = overrideLogDir ? path.resolve(expandHome(overrideLogDir)) : logDir;
    if (!dir) return null;
    return path.join(dir, STATE_FILENAME);
  }

  function loadFromDisk(overrideLogDir) {
    if (!persist) return;
    const filePath = getStateFilePath(overrideLogDir);
    if (!filePath) return;
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.tasks)) return;
      for (const diskTask of parsed.tasks) {
        if (!diskTask || typeof diskTask.id !== 'string') continue;
        const existing = tasksMap.get(diskTask.id);
        if (!existing || (diskTask.updated_at && (!existing.updated_at || diskTask.updated_at > existing.updated_at))) {
          tasksMap.set(diskTask.id, diskTask);
        }
      }
      trimTasks();
    } catch {
      // ignore corrupted/concurrently replaced state file
    }
  }

  function trimTasks() {
    if (tasksMap.size <= maxTasks) return;
    const sorted = [...tasksMap.values()].sort((a, b) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (b.status === 'running' && a.status !== 'running') return 1;
      return String(b.started_at || '').localeCompare(String(a.started_at || ''));
    });
    tasksMap.clear();
    for (const t of sorted.slice(0, maxTasks)) {
      tasksMap.set(t.id, t);
    }
  }

  function saveToDisk(overrideLogDir) {
    if (!persist) return;
    const filePath = getStateFilePath(overrideLogDir);
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
      const payload = {
        updated_at: new Date().toISOString(),
        tasks: getTasks({ skipDiskLoad: true }),
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch {
      // non-fatal: never break router execution because of dashboard persistence
    }
  }

  function emitChange(eventType, task) {
    emitter.emit('update', {
      type: eventType,
      task: task ? { ...task } : null,
      timestamp: new Date().toISOString(),
    });
  }

  function setLogDir(dir) {
    if (dir && typeof dir === 'string') {
      const resolved = path.resolve(expandHome(dir));
      if (resolved !== logDir) {
        logDir = resolved;
        loadFromDisk(resolved);
      }
    }
  }

  function startTask(info = {}) {
    if (info.log_dir) setLogDir(info.log_dir);
    const id = info.id || generateTaskId(info.tool);
    const nowIso = info.started_at || new Date().toISOString();
    const initialTier = info.initial_tier || (info.tool === 'route_explore' ? 'L1' : info.tool === 'route_implement' ? 'L2' : 'shell');
    const routePath = ['L0'];
    if (initialTier && initialTier !== 'L0') routePath.push(initialTier);

    const task = {
      id,
      tool: info.tool || 'route_implement',
      title: info.title || summarizeTitle(info.tool, info.input),
      status: 'running',
      started_at: nowIso,
      updated_at: nowIso,
      finished_at: null,
      duration_ms: 0,
      workspace_dir: info.workspace_dir || '',
      current_tier: initialTier,
      current_model: info.initial_model || null,
      model_used: null,
      fallback_level: 0,
      fallback_reasons: [],
      route_path: routePath,
      attempts: [],
      allowed_files: Array.isArray(info.allowed_files) ? info.allowed_files : [],
      target_paths: Array.isArray(info.target_paths) ? info.target_paths : [],
      verify_command: info.verify_command || null,
      modified_files: [],
      git_diff_stat: '',
      verify_exit_code: null,
      verify_errors: '',
      escalated: false,
      source: null,
      summary: '',
      log_path: null,
      tokens: { input: 0, output: 0, reasoning: 0 },
    };

    tasksMap.set(id, task);
    trimTasks();
    saveToDisk();
    emitChange('task_started', task);
    return task;
  }

  function markAttemptStart(taskId, attemptInfo = {}) {
    const task = tasksMap.get(taskId);
    if (!task) return null;
    const nowIso = new Date().toISOString();
    const tierId = attemptInfo.tier_id || resolveTierNodeId(attemptInfo.phase || 'implement', attemptInfo.level || 0);
    task.current_tier = tierId;
    task.current_model = attemptInfo.model || task.current_model;
    task.updated_at = nowIso;
    if (!task.route_path.includes(tierId)) {
      task.route_path.push(tierId);
    }
    const entry = {
      index: task.attempts.length + 1,
      tier_id: tierId,
      level: Number(attemptInfo.level) || 0,
      name: attemptInfo.name || tierId,
      phase: attemptInfo.phase || 'implement',
      model: attemptInfo.model || '',
      status: 'running',
      started_at: nowIso,
      duration_ms: 0,
      ok: null,
      skipped: false,
      classification: null,
      reason: null,
      tokens: null,
    };
    task.attempts.push(entry);
    saveToDisk();
    emitChange('attempt_started', task);
    return entry;
  }

  function markAttemptEnd(taskId, resultInfo = {}) {
    const task = tasksMap.get(taskId);
    if (!task) return null;
    const nowIso = new Date().toISOString();
    task.updated_at = nowIso;
    const tierId = resultInfo.tier_id || resolveTierNodeId(resultInfo.phase || 'implement', resultInfo.level || 0);

    let entry = [...task.attempts].reverse().find((a) => a.status === 'running' && a.tier_id === tierId);
    if (!entry) {
      if (!task.route_path.includes(tierId)) task.route_path.push(tierId);
      entry = {
        index: task.attempts.length + 1,
        tier_id: tierId,
        level: Number(resultInfo.level) || 0,
        name: resultInfo.name || tierId,
        phase: resultInfo.phase || 'implement',
        model: resultInfo.model || '',
        started_at: nowIso,
      };
      task.attempts.push(entry);
    }

    entry.status = resultInfo.skipped ? 'skipped' : resultInfo.ok ? 'ok' : 'failed';
    entry.ok = Boolean(resultInfo.ok);
    entry.skipped = Boolean(resultInfo.skipped);
    entry.classification = resultInfo.classification || null;
    entry.reason = resultInfo.reason || null;
    entry.duration_ms = Number(resultInfo.duration_ms) || 0;
    entry.exit_code = resultInfo.exit_code ?? null;
    entry.timed_out = Boolean(resultInfo.timed_out);
    if (resultInfo.tokens) entry.tokens = resultInfo.tokens;
    if (resultInfo.model) entry.model = resultInfo.model;

    if (Array.isArray(resultInfo.fallback_reasons)) {
      task.fallback_reasons = [...resultInfo.fallback_reasons];
    }

    saveToDisk();
    emitChange('attempt_finished', task);
    return entry;
  }

  function finishTask(taskId, finalInfo = {}) {
    const task = tasksMap.get(taskId);
    if (!task) return null;
    const nowIso = finalInfo.finished_at || new Date().toISOString();
    task.status = finalInfo.status || 'ok';
    task.finished_at = nowIso;
    task.updated_at = nowIso;
    task.duration_ms = Number(finalInfo.duration_ms) || 0;
    task.model_used = finalInfo.model_used ?? task.current_model;
    task.fallback_level = Number(finalInfo.fallback_level) || 0;
    task.fallback_reasons = Array.isArray(finalInfo.fallback_reasons) ? [...finalInfo.fallback_reasons] : task.fallback_reasons;
    task.modified_files = Array.isArray(finalInfo.modified_files) ? [...finalInfo.modified_files] : task.modified_files;
    task.git_diff_stat = typeof finalInfo.git_diff_stat === 'string' ? finalInfo.git_diff_stat : task.git_diff_stat;
    task.verify_exit_code = finalInfo.verify_exit_code !== undefined ? finalInfo.verify_exit_code : task.verify_exit_code;
    task.verify_errors = typeof finalInfo.verify_errors === 'string' ? finalInfo.verify_errors : task.verify_errors;
    task.escalated = Boolean(finalInfo.escalated);
    task.source = finalInfo.source ?? task.source;
    task.summary = typeof finalInfo.summary === 'string' ? finalInfo.summary : task.summary;
    task.log_path = finalInfo.log_path ?? task.log_path;
    task.timed_out = Boolean(finalInfo.timed_out);

    // Aggregate tokens across all attempts
    const agg = { input: 0, output: 0, reasoning: 0 };
    for (const att of task.attempts) {
      if (att.tokens && typeof att.tokens === 'object') {
        agg.input += Number(att.tokens.input) || 0;
        agg.output += Number(att.tokens.output) || 0;
        agg.reasoning += Number(att.tokens.reasoning) || 0;
      }
    }
    task.tokens = agg;

    saveToDisk();
    emitChange('task_finished', task);
    return task;
  }

  function clearCompleted() {
    for (const [id, task] of tasksMap.entries()) {
      if (task.status !== 'running') {
        tasksMap.delete(id);
      }
    }
    saveToDisk();
    emitChange('cleared', null);
  }

  function getTasks(opts = {}) {
    if (!opts.skipDiskLoad) loadFromDisk();
    return [...tasksMap.values()].sort((a, b) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (b.status === 'running' && a.status !== 'running') return 1;
      return String(b.started_at || '').localeCompare(String(a.started_at || ''));
    });
  }

  function getTask(taskId) {
    loadFromDisk();
    return tasksMap.get(taskId) || null;
  }

  function getSnapshot(config = {}, extra = {}) {
    const tasks = getTasks();
    return {
      updated_at: new Date().toISOString(),
      routing_policy: {
        mandatory_delegation: config?.routing_policy?.mandatory_delegation !== false,
        max_direct_read_lines: config?.routing_policy?.max_direct_read_lines ?? 120,
      },
      server_info: extra.server_info || null,
      topology: buildTopology(config, tasks),
      tasks,
      metrics: computeMetrics(tasks),
    };
  }

  if (logDir) loadFromDisk(logDir);

  return {
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
    setLogDir,
    startTask,
    markAttemptStart,
    markAttemptEnd,
    finishTask,
    clearCompleted,
    getTasks,
    getTask,
    getSnapshot,
  };
}

export default createStateStore;
