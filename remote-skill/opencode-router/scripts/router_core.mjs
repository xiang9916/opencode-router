/**
 * opencode-router core
 *
 * Zero-dependency Node.js ESM module powering the 4-tier hierarchical router:
 *   L1 explore  -> opencode-go/hy4-flash#none     (read-only, reasoning stripped)
 *   L2 coder    -> opencode-go/deepseek-v4.1-flash#high
 *   Fallback 1  -> opencode/deepseek-v4.1-flash-free#high
 *   Fallback 2  -> opencode/hy4-flash-free#high
 *
 * All child output is parsed from `opencode run --format json` NDJSON events.
 * Thinking / reasoning content is strictly stripped from tool output while the
 * full raw stdout/stderr is preserved in a per-call log file.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStateStore, generateTaskId, resolveTierNodeId } from './router_state.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_CONFIG_PATH = path.join(PLUGIN_ROOT, 'router-config.json');
export const DEFAULT_MAX_OUTPUT_CHARS = 1800;
export const DEFAULT_LOG_DIR = '/tmp/opencode-router-logs';
export const DEFAULT_SERVER_URL = 'http://127.0.0.1:4096';
export const SERVER_PROBE_TIMEOUT_MS = 800;
export const SERVICE_STATUS_TIMEOUT_MS = 2000;
export const DEFAULT_EXPLORE = {
  model: 'opencode/hy4-flash-free',
  variant: 'high',
  reasoning_effort: 'high',
  timeout_sec: 300,
  max_context_hint: 983040,
  single_chain: [
    {
      name: 'explore_single_1_hy4_free',
      model: 'opencode/hy4-flash-free',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 300,
      max_context_hint: 983040,
      free: true,
    },
    {
      name: 'explore_single_2_ds_free',
      model: 'opencode/deepseek-v4.1-flash-free',
      variant: 'low',
      reasoning_effort: 'low',
      timeout_sec: 300,
      max_context_hint: 200000,
      free: true,
    },
    {
      name: 'explore_single_3_hy4_paid',
      model: 'opencode-go/hy4-flash',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 300,
      max_context_hint: 983040,
      free: false,
    },
    {
      name: 'explore_single_4_ds_paid',
      model: 'opencode-go/deepseek-v4.1-flash',
      variant: 'low',
      reasoning_effort: 'low',
      timeout_sec: 300,
      max_context_hint: 1000000,
      free: false,
    },
  ],
  multi_chain: [
    {
      name: 'explore_multi_1_hy4_paid',
      model: 'opencode-go/hy4-flash',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 300,
      max_context_hint: 983040,
      free: false,
    },
    {
      name: 'explore_multi_2_ds_paid',
      model: 'opencode-go/deepseek-v4.1-flash',
      variant: 'low',
      reasoning_effort: 'low',
      timeout_sec: 300,
      max_context_hint: 1000000,
      free: false,
    },
  ],
};
export const DEFAULT_CODER = {
  model: 'opencode/deepseek-v4.1-flash-free',
  variant: 'high',
  reasoning_effort: 'high',
  timeout_sec: 600,
  progress_check_timeout_sec: 120,
  max_context_hint: 200000,
  max_fix_rounds: 2,
  single_chain: [
    {
      name: 'coder_single_1_ds_free',
      model: 'opencode/deepseek-v4.1-flash-free',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 600,
      max_context_hint: 200000,
      free: true,
    },
    {
      name: 'coder_single_2_ds_paid',
      model: 'opencode-go/deepseek-v4.1-flash',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 600,
      max_context_hint: 1000000,
      free: false,
    },
  ],
  multi_chain: [
    {
      name: 'coder_multi_1_ds_paid',
      model: 'opencode-go/deepseek-v4.1-flash',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 600,
      max_context_hint: 1000000,
      free: false,
    },
    {
      name: 'coder_multi_2_glm_paid',
      model: 'opencode-go/glm-5.3-flash',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 600,
      max_context_hint: 1000000,
      free: false,
    },
  ],
};
export const DEFAULT_VERIFY = {
  timeout_sec: 300,
};
export const DEFAULT_CONCURRENCY = {
  max_parallel_tasks: 4,
  max_parallel_writes: 2,
};
export const DEFAULT_SWARM = {
  default_profile: 'coder',
  max_concurrency: 4,
  profiles: {
    coder: {
      model: 'opencode-go/deepseek-v4.1-flash',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 600,
      max_context_hint: 1000000,
    },
    explore: {
      model: 'opencode-go/hy4-flash',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 300,
      max_context_hint: 983040,
    },
  },
};
export const DEFAULT_CRITIC = {
  model: 'opencode-go/kimi-k3.1-pro',
  variant: 'high',
  reasoning_effort: 'high',
  timeout_sec: 600,
  max_context_hint: 262144,
  fallback: [
    {
      name: 'critic_fallback_fast',
      model: 'opencode-go/kimi-k3.1-pro-fast',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 600,
      max_context_hint: 262144,
    },
  ],
};
export const DEFAULT_REVIEW_SCOUT = {
  enabled: true,
  model: 'opencode/muse-ember-1.1-free',
  variant: '',
  reasoning_effort: '',
  timeout_sec: 180,
  max_context_hint: 1048576,
  auto_trigger_diff_chars: 4000,
  auto_trigger_content_chars: 3000,
  auto_trigger_min_files: 3,
  single_chain: [
    {
      name: 'review_scout_single_1_free',
      model: 'opencode/muse-ember-1.1-free',
      variant: '',
      reasoning_effort: '',
      timeout_sec: 180,
      max_context_hint: 1048576,
      free: true,
    },
    {
      name: 'review_scout_single_2_paid',
      model: 'opencode-go/muse-ember-1.1',
      variant: '',
      reasoning_effort: '',
      timeout_sec: 180,
      max_context_hint: 1048576,
      free: false,
    },
  ],
  multi_chain: [
    {
      name: 'review_scout_multi_1_paid',
      model: 'opencode-go/muse-ember-1.1',
      variant: '',
      reasoning_effort: '',
      timeout_sec: 180,
      max_context_hint: 1048576,
      free: false,
    },
  ],
  fallback: [
    {
      name: 'review_scout_fallback_paid',
      model: 'opencode-go/muse-ember-1.1',
      variant: '',
      reasoning_effort: '',
      timeout_sec: 180,
      max_context_hint: 1048576,
    },
  ],
};
export const DEFAULT_ROUTING_POLICY = {
  mandatory_delegation: true,
  max_direct_read_lines: 120,
};
export const DEFAULT_DASHBOARD = {
  enabled: true,
  host: '127.0.0.1',
  port: 4098,
  auto_start: true,
};

// ---------------------------------------------------------------------------
// Async Semaphore (bounded concurrency)
// ---------------------------------------------------------------------------

export function createSemaphore(initialLimit = 4) {
  let limit = Math.max(1, Math.floor(Number(initialLimit) || 1));
  let active = 0;
  const waiters = [];

  function pump() {
    while (active < limit && waiters.length > 0) {
      active += 1;
      const next = waiters.shift();
      next();
    }
  }

  function setLimit(nextLimit) {
    const n = Math.floor(Number(nextLimit));
    if (Number.isFinite(n) && n >= 1) {
      limit = n;
      pump();
    }
  }

  function acquire() {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiters.push(resolve);
    });
  }

  function release() {
    if (active > 0) active -= 1;
    pump();
  }

  async function run(fn) {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  return {
    acquire,
    release,
    run,
    setLimit,
    get active() {
      return active;
    },
    get limit() {
      return limit;
    },
    get pending() {
      return waiters.length;
    },
  };
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

export function expandHome(input) {
  const s = String(input ?? '');
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function clampPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text ?? '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '0ms';
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(1)}s`;
}

function normalizeStringList(value) {
  if (Array.isArray(value)) {
    return value
      .filter((v) => typeof v === 'string')
      .map((v) => v.trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return [];
    if (s.includes('\n')) {
      return s.split(/\r?\n/).map((v) => v.trim()).filter(Boolean);
    }
    return s.split(',').map((v) => v.trim()).filter(Boolean);
  }
  return [];
}

function resolveWorkspace(dir) {
  const s = typeof dir === 'string' ? dir.trim() : '';
  return path.resolve(s ? expandHome(s) : process.cwd());
}

function capTail(text, maxChars) {
  const s = String(text ?? '');
  const max = clampPositiveInt(maxChars, 12000);
  if (s.length <= max) return s;
  const omitted = s.length - max;
  return `...(truncated ${omitted} chars)...\n${s.slice(s.length - max)}`;
}

function lastNonEmptyLines(text, count) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-count)
    .join('\n');
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * Reads and parses router-config.json fresh from disk every call.
 * Expands a leading `~` in `log_dir`.
 */
export function loadConfig(configPath) {
  const rawPath = configPath || process.env.OPENCODE_ROUTER_CONFIG || DEFAULT_CONFIG_PATH;
  const resolved = path.resolve(expandHome(rawPath));
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read router config at ${resolved}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in router config ${resolved}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Router config ${resolved} must be a JSON object`);
  }
  const exploreObj =
    parsed.explore && typeof parsed.explore === 'object' && !Array.isArray(parsed.explore)
      ? parsed.explore
      : {};
  const coderObj =
    parsed.coder && typeof parsed.coder === 'object' && !Array.isArray(parsed.coder)
      ? parsed.coder
      : {};
  const fallbackChain = Array.isArray(parsed.fallback_chain)
    ? parsed.fallback_chain.filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
    : [];
  const routingPolicyObj =
    parsed.routing_policy && typeof parsed.routing_policy === 'object' && !Array.isArray(parsed.routing_policy)
      ? parsed.routing_policy
      : {};
  const dashboardObj =
    parsed.dashboard && typeof parsed.dashboard === 'object' && !Array.isArray(parsed.dashboard)
      ? parsed.dashboard
      : {};
  const concurrencyObj =
    parsed.concurrency && typeof parsed.concurrency === 'object' && !Array.isArray(parsed.concurrency)
      ? parsed.concurrency
      : {};
  const swarmObj =
    parsed.swarm && typeof parsed.swarm === 'object' && !Array.isArray(parsed.swarm)
      ? parsed.swarm
      : {};
  const swarmProfilesRaw =
    swarmObj.profiles && typeof swarmObj.profiles === 'object' && !Array.isArray(swarmObj.profiles)
      ? swarmObj.profiles
      : {};
  const swarmProfiles = {
    coder: { ...DEFAULT_SWARM.profiles.coder, ...(swarmProfilesRaw.coder || {}) },
    explore: { ...DEFAULT_SWARM.profiles.explore, ...(swarmProfilesRaw.explore || {}) },
  };
  for (const [k, v] of Object.entries(swarmProfilesRaw)) {
    if (k === 'worker_light' || k === 'coder' || k === 'explore') continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      swarmProfiles[k] = { ...v };
    }
  }
  const rawSwarmDefaultProfile =
    typeof swarmObj.default_profile === 'string' && swarmObj.default_profile.trim()
      ? swarmObj.default_profile.trim()
      : DEFAULT_SWARM.default_profile;
  const resolvedSwarmDefaultProfile =
    rawSwarmDefaultProfile === 'worker_light' ? 'coder' : rawSwarmDefaultProfile;
  const verifyObj =
    parsed.verify && typeof parsed.verify === 'object' && !Array.isArray(parsed.verify)
      ? parsed.verify
      : {};
  const criticObj =
    parsed.critic && typeof parsed.critic === 'object' && !Array.isArray(parsed.critic)
      ? parsed.critic
      : {};
  const criticFallback = Array.isArray(criticObj.fallback)
    ? criticObj.fallback
        .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
        .map((entry) => ({ ...entry }))
    : DEFAULT_CRITIC.fallback.map((entry) => ({ ...entry }));
  const reviewScoutObj =
    parsed.review_scout && typeof parsed.review_scout === 'object' && !Array.isArray(parsed.review_scout)
      ? parsed.review_scout
      : {};
  const reviewScoutFallback = Array.isArray(reviewScoutObj.fallback)
    ? reviewScoutObj.fallback
        .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
        .map((entry) => ({ ...entry }))
    : DEFAULT_REVIEW_SCOUT.fallback.map((entry) => ({ ...entry }));
  const maxParallelTasks = clampPositiveInt(
    concurrencyObj.max_parallel_tasks,
    DEFAULT_CONCURRENCY.max_parallel_tasks,
  );
  const maxParallelWrites = clampPositiveInt(
    concurrencyObj.max_parallel_writes,
    DEFAULT_CONCURRENCY.max_parallel_writes,
  );
  const mergeRoleWithOptionalChains = (defaults, rawRole) => {
    const merged = { ...defaults, ...rawRole };
    if (Array.isArray(rawRole.single_chain)) {
      merged.single_chain = rawRole.single_chain
        .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
        .map((entry) => ({ ...entry }));
    } else {
      delete merged.single_chain;
    }
    if (Array.isArray(rawRole.multi_chain)) {
      merged.multi_chain = rawRole.multi_chain
        .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
        .map((entry) => ({ ...entry }));
    } else {
      delete merged.multi_chain;
    }
    return merged;
  };
  return {
    ...parsed,
    explore: mergeRoleWithOptionalChains(DEFAULT_EXPLORE, exploreObj),
    coder: mergeRoleWithOptionalChains(DEFAULT_CODER, coderObj),
    verify: {
      timeout_sec: clampPositiveInt(verifyObj.timeout_sec, DEFAULT_VERIFY.timeout_sec),
    },
    fallback_chain: fallbackChain.map((entry) => ({ ...entry })),
    concurrency: {
      max_parallel_tasks: maxParallelTasks,
      max_parallel_writes: maxParallelWrites,
    },
    swarm: {
      default_profile: resolvedSwarmDefaultProfile,
      max_concurrency: clampPositiveInt(swarmObj.max_concurrency, DEFAULT_SWARM.max_concurrency),
      profiles: swarmProfiles,
    },
    critic: {
      ...DEFAULT_CRITIC,
      ...criticObj,
      fallback: criticFallback,
    },
    review_scout: {
      ...mergeRoleWithOptionalChains(DEFAULT_REVIEW_SCOUT, reviewScoutObj),
      enabled: reviewScoutObj.enabled !== false,
      timeout_sec: clampPositiveInt(reviewScoutObj.timeout_sec, DEFAULT_REVIEW_SCOUT.timeout_sec),
      auto_trigger_diff_chars: clampPositiveInt(
        reviewScoutObj.auto_trigger_diff_chars,
        DEFAULT_REVIEW_SCOUT.auto_trigger_diff_chars,
      ),
      auto_trigger_content_chars: clampPositiveInt(
        reviewScoutObj.auto_trigger_content_chars,
        DEFAULT_REVIEW_SCOUT.auto_trigger_content_chars,
      ),
      auto_trigger_min_files: clampPositiveInt(
        reviewScoutObj.auto_trigger_min_files,
        DEFAULT_REVIEW_SCOUT.auto_trigger_min_files,
      ),
      fallback: reviewScoutFallback,
    },
    max_output_chars: clampPositiveInt(parsed.max_output_chars, DEFAULT_MAX_OUTPUT_CHARS),
    opencode_server_url:
      typeof parsed.opencode_server_url === 'string' && parsed.opencode_server_url.trim()
        ? parsed.opencode_server_url.trim()
        : DEFAULT_SERVER_URL,
    log_dir: expandHome(parsed.log_dir || DEFAULT_LOG_DIR),
    routing_policy: {
      mandatory_delegation: routingPolicyObj.mandatory_delegation !== false,
      max_direct_read_lines: clampPositiveInt(
        routingPolicyObj.max_direct_read_lines,
        DEFAULT_ROUTING_POLICY.max_direct_read_lines,
      ),
    },
    dashboard: {
      enabled: dashboardObj.enabled !== false,
      host:
        typeof dashboardObj.host === 'string' && dashboardObj.host.trim()
          ? dashboardObj.host.trim()
          : DEFAULT_DASHBOARD.host,
      port: clampPositiveInt(dashboardObj.port, DEFAULT_DASHBOARD.port),
      auto_start: dashboardObj.auto_start !== false,
    },
  };
}

export function formatModelSpec(model, variant) {
  const base = typeof model === 'string' ? model : String(model ?? '');
  return variant && base && !base.includes('#') ? `${base}#${variant}` : model;
}

/** Token estimate used by the fallback context-budget check. */
export function estimatePromptTokens(prompt) {
  const text = typeof prompt === 'string' ? prompt : String(prompt ?? '');
  return Math.ceil(text.length / 3.5);
}

// ---------------------------------------------------------------------------
// Child environment
// ---------------------------------------------------------------------------

/**
 * Merges NO_PROXY=127.0.0.1,localhost into a copy of the parent environment so
 * local hot servers and the built-in background service never go through a proxy.
 * Also ensures ~/.opencode/bin is on PATH so non-login shells can find opencode.
 */
export function buildChildEnv(extraEnv = {}) {
  const env = { ...process.env, ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}) };
  const existing = env.NO_PROXY || env.no_proxy || '';
  const parts = String(existing)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const host of ['127.0.0.1', 'localhost']) {
    if (!parts.some((p) => p.toLowerCase() === host)) parts.push(host);
  }
  const merged = parts.join(',');
  env.NO_PROXY = merged;
  env.no_proxy = merged;

  const opencodeBinDir = path.join(os.homedir(), '.opencode', 'bin');
  const pathParts = String(env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean);
  if (!pathParts.includes(opencodeBinDir)) {
    pathParts.push(opencodeBinDir);
  }
  env.PATH = pathParts.join(path.delimiter);
  return env;
}

// ---------------------------------------------------------------------------
// Reasoning / thinking stripping and OpenCode JSON output parsing
// ---------------------------------------------------------------------------

const THINK_BLOCK_RE = /<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi;

/** Removes inline  thinking...</think>, <thinking>...</thinking>, <reasoning>...</reasoning> blocks. */
export function stripThinkingTags(input) {
  return String(input ?? '')
    .replace(THINK_BLOCK_RE, '')
    .replace(/<(think|thinking|reasoning)>[\s\S]*$/i, '');
}

function parseErrorResponseBody(response) {
  if (!response || typeof response.body !== 'string') return null;
  const body = response.body.trim();
  if (!body) return null;
  let type = '';
  let message = '';
  let summary = '';
  try {
    const parsed = JSON.parse(body);
    const inner =
      parsed && typeof parsed === 'object'
        ? parsed.error && typeof parsed.error === 'object'
          ? parsed.error
          : parsed
        : null;
    if (inner && typeof inner === 'object') {
      if (typeof inner.type === 'string' && inner.type.trim()) type = inner.type.trim();
      if (typeof inner.message === 'string' && inner.message.trim()) {
        message = inner.message.trim();
      } else if (typeof parsed?.message === 'string' && parsed.message.trim()) {
        message = parsed.message.trim();
      }
    }
    summary = [type, message].filter(Boolean).join(': ');
    if (!summary) summary = body.replace(/\s+/g, ' ').trim().slice(0, 180);
  } catch {
    summary = body.replace(/\s+/g, ' ').trim().slice(0, 180);
  }
  if (summary.length > 220) summary = `${summary.slice(0, 217)}...`;
  if (!summary) return null;
  return { type, message, summary };
}

function enrichErrorMessage(err, base) {
  if (!err || typeof err !== 'object') return base;
  const type = typeof err.type === 'string' && err.type.trim() ? err.type.trim() : '';
  const rawStatus = err.status ?? err.statusCode;
  let statusValue = null;
  if (typeof rawStatus === 'number' && Number.isFinite(rawStatus)) {
    statusValue = rawStatus;
  } else if (typeof rawStatus === 'string' && /^\d+$/.test(rawStatus.trim())) {
    statusValue = Number(rawStatus.trim());
  }
  let code = '';
  if (typeof err.code === 'string' && err.code.trim()) code = err.code.trim();
  else if (typeof err.code === 'number' && Number.isFinite(err.code)) code = String(err.code);
  const bodyInfo = parseErrorResponseBody(err.response);
  if (!type && statusValue === null && !code && !bodyInfo) return base;

  const tags = [];
  if (type) tags.push(type);
  if (statusValue !== null) tags.push(`status=${statusValue}`);
  if (code && code !== type) tags.push(`code=${code}`);
  const parts = [];
  if (tags.length > 0) parts.push(`[${tags.join(' ')}]`);
  const baseStr = typeof base === 'string' ? base.trim() : '';
  if (baseStr) parts.push(baseStr);
  if (bodyInfo) {
    const alreadyInBase =
      (!bodyInfo.type || baseStr.includes(bodyInfo.type)) &&
      (!bodyInfo.message || baseStr.includes(bodyInfo.message));
    if (!alreadyInBase) parts.push(`body: ${bodyInfo.summary}`);
  }
  return parts.join(' ').trim() || base;
}

function extractErrorMessage(err) {
  if (err === null || err === undefined) return '';
  if (typeof err === 'string') return err.trim();
  if (typeof err === 'number' || typeof err === 'boolean') return String(err);
  if (err instanceof Error) return enrichErrorMessage(err, err.message || String(err));
  if (typeof err === 'object') {
    if (typeof err.message === 'string' && err.message.trim()) {
      const name = typeof err.name === 'string' ? err.name.trim() : '';
      const base =
        name && !err.message.includes(name) ? `${name}: ${err.message.trim()}` : err.message.trim();
      return enrichErrorMessage(err, base);
    }
    if (typeof err.data === 'string' && err.data.trim()) return enrichErrorMessage(err, err.data.trim());
    if (err.data && typeof err.data === 'object') {
      const nested = extractErrorMessage(err.data);
      if (nested) return enrichErrorMessage(err, nested);
    }
    if (typeof err.error === 'string' && err.error.trim()) return enrichErrorMessage(err, err.error.trim());
    if (err.error && typeof err.error === 'object') {
      const nested = extractErrorMessage(err.error);
      if (nested) return enrichErrorMessage(err, nested);
    }
    if (typeof err.detail === 'string' && err.detail.trim()) return enrichErrorMessage(err, err.detail.trim());
    if (typeof err.reason === 'string' && err.reason.trim()) return enrichErrorMessage(err, err.reason.trim());
    if (typeof err.text === 'string' && err.text.trim()) return enrichErrorMessage(err, err.text.trim());
    if (typeof err.name === 'string' && err.name.trim()) return enrichErrorMessage(err, err.name.trim());
    let fallback;
    try {
      fallback = JSON.stringify(err);
    } catch {
      fallback = String(err);
    }
    return enrichErrorMessage(err, fallback);
  }
  return String(err);
}

function buildParsedUsage(tokens, cost) {
  const total =
    (Number(tokens?.input) || 0) +
    (Number(tokens?.output) || 0) +
    (Number(tokens?.reasoning) || 0) +
    (Number(tokens?.cacheRead) || 0) +
    (Number(tokens?.cacheWrite) || 0);
  return {
    input: Number(tokens?.input) || 0,
    output: Number(tokens?.output) || 0,
    reasoning: Number(tokens?.reasoning) || 0,
    cacheRead: Number(tokens?.cacheRead) || 0,
    cacheWrite: Number(tokens?.cacheWrite) || 0,
    cache_read: Number(tokens?.cacheRead) || 0,
    cache_write: Number(tokens?.cacheWrite) || 0,
    total,
    cost: Number(cost) || 0,
  };
}

/**
 * Parses newline-delimited JSON events produced by `opencode run --format json`.
 * Only assistant `text` parts are collected. All reasoning/thinking content
 * (reasoning events, reasoning parts, reasoning_content / thinking fields and
 * inline  thinking...</think> blocks) is stripped and never returned.
 *
 * Falls back to plain-text parsing (with  thinking stripping) when stdout is
 * not NDJSON.
 */
export function parseOpenCodeJsonOutput(rawStdout) {
  const raw = typeof rawStdout === 'string' ? rawStdout : String(rawStdout ?? '');
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const plainLines = [];
  const events = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{')) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          events.push(obj);
          continue;
        }
      } catch {
        // not JSON -> plain output line
      }
    }
    plainLines.push(line);
  }

  if (events.length === 0) {
    return {
      isJson: false,
      text: stripThinkingTags(raw).trim(),
      sessionID: null,
      tokens,
      usage: buildParsedUsage(tokens, 0),
      cost: 0,
      errors: [],
      error: null,
      errorText: '',
      retryAfterMs: null,
      steps: 0,
      reasoningCharsStripped: 0,
    };
  }

  const textChunks = [];
  const errors = [];
  let sessionID = null;
  let cost = 0;
  let steps = 0;
  let reasoningChars = 0;
  let retryAfterMs = null;

  for (const ev of events) {
    const part = ev.part && typeof ev.part === 'object' ? ev.part : null;
    const evType = typeof ev.type === 'string' ? ev.type.toLowerCase() : '';
    const partType = part && typeof part.type === 'string' ? part.type.toLowerCase() : '';

    if (!sessionID) {
      const id = ev.sessionID || ev.session_id || part?.sessionID || part?.session_id;
      if (typeof id === 'string' && id) sessionID = id;
    }

    // Never treat reasoning fields as visible output.
    for (const value of [
      ev.reasoning_content,
      ev.reasoning,
      ev.thinking,
      part?.reasoning_content,
      part?.reasoning,
      part?.thinking,
    ]) {
      if (typeof value === 'string') reasoningChars += value.length;
    }

    // Error events
    if (evType === 'error' || (!evType && ev.error)) {
      const rawErr = ev.error ?? ev.message ?? (part?.type === 'text' ? part.text : null) ?? part ?? ev;
      const msg = extractErrorMessage(rawErr) || 'Unknown OpenCode error';
      errors.push(msg);
      const rawRetry =
        ev.error && typeof ev.error === 'object' ? ev.error.retryAfterMs : undefined;
      const retryCandidate = rawRetry ?? ev.retryAfterMs;
      const retryNum = Number(retryCandidate);
      if (Number.isFinite(retryNum) && retryNum > 0) {
        const retryInt = Math.floor(retryNum);
        if (retryAfterMs === null || retryInt > retryAfterMs) retryAfterMs = retryInt;
      }
      continue;
    }

    // Reasoning / thinking events and parts are strictly dropped.
    if (
      evType === 'reasoning' ||
      evType === 'thinking' ||
      partType === 'reasoning' ||
      partType === 'thinking'
    ) {
      const t =
        (typeof part?.text === 'string' && part.text) ||
        (typeof ev.text === 'string' && ev.text) ||
        (typeof ev.reasoning_content === 'string' && ev.reasoning_content) ||
        (typeof ev.thinking === 'string' && ev.thinking) ||
        '';
      reasoningChars += t.length;
      continue;
    }

    // Token usage / cost from step_finish
    if (evType === 'step_finish' || partType === 'step-finish' || partType === 'step_finish') {
      steps += 1;
      const tk = part?.tokens || ev.tokens;
      if (tk && typeof tk === 'object') {
        tokens.input += Number(tk.input) || 0;
        tokens.output += Number(tk.output) || 0;
        tokens.reasoning += Number(tk.reasoning) || 0;
        tokens.cacheRead += Number(tk.cache?.read ?? tk.cache_read ?? tk.cacheRead) || 0;
        tokens.cacheWrite += Number(tk.cache?.write ?? tk.cache_write ?? tk.cacheWrite) || 0;
      }
      const c = Number(part?.cost ?? ev.cost);
      if (Number.isFinite(c)) cost += c;
      continue;
    }

    // Non-text structural events
    if (
      evType === 'step_start' ||
      evType === 'tool_use' ||
      evType === 'tool_result' ||
      partType === 'step-start' ||
      partType === 'tool' ||
      partType === 'tool-use' ||
      partType === 'tool_result'
    ) {
      continue;
    }

    // Assistant text parts only.
    let chunk = null;
    if (evType === 'text') {
      if (typeof part?.text === 'string') chunk = part.text;
      else if (typeof ev.text === 'string') chunk = ev.text;
      else if (typeof ev.content === 'string') chunk = ev.content;
    } else if (partType === 'text' && typeof part.text === 'string') {
      chunk = part.text;
    }
    if (typeof chunk === 'string' && chunk.length > 0) {
      const cleaned = stripThinkingTags(chunk);
      reasoningChars += chunk.length - cleaned.length;
      if (cleaned.length > 0) textChunks.push(cleaned);
    }
  }

  let text = textChunks.join('');
  if (!text.trim() && plainLines.length > 0) {
    // e.g. JSON events plus a plain text final line on stdout
    text = stripThinkingTags(plainLines.join('\n'));
  }
  text = text.trim();

  return {
    isJson: true,
    text,
    sessionID,
    tokens,
    usage: buildParsedUsage(tokens, cost),
    cost,
    errors,
    error: errors.length > 0 ? errors.join('\n') : null,
    errorText: errors.join(' | '),
    retryAfterMs,
    steps,
    reasoningCharsStripped: reasoningChars,
  };
}

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

const ERROR_RULES = [
  {
    // Checked before the generic "limit exceeded" rate rule so "token limit"
    // and "context length limit exceeded" are classified as context overflow.
    category: 'context_length',
    re: /context length|context_length_exceeded|context window|maximum context|max tokens|token limit|prompt is too long|input is too long|too many tokens|\b200k\b/i,
  },
  {
    category: 'rate_limit_or_quota',
    re: /\b429\b|rate[ _-]?limit|quota exceeded|quota exhausted|insufficient quota|usage limit|too many requests|insufficient credit|out of credits?|\bcredits?\b|limit exceeded|provider\.go-active|provider\.free-limit|FreeLimitGoActiveError|FreeUsageLimitError|OpenCode Go is active|Switch to an OpenCode Go model/i,
  },
  {
    category: 'variant_unavailable',
    re: /variant unavailable|variant\s+["'`]?[\w.-]+["'`]?\s+(?:is\s+)?(?:not\s+available|unavailable|not\s+supported|unsupported)|unsupported variant|invalid variant/i,
  },
  {
    category: 'unavailable_or_offline',
    re: /\b50[234]\b|service unavailable|model not found|no[-_ ]route|offline|deprecated|unavailable|connection refused|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|fetch failed|socket hang up|network error|timed out/i,
  },
];

export const FREE_TIER_COOLDOWN_FILENAME = '.free-tier-cooldown.json';
export const DEFAULT_FREE_TIER_COOLDOWN_MS = 30 * 60 * 1000;
export const MIN_FREE_TIER_COOLDOWN_MS = 60_000;
export const MAX_FREE_TIER_COOLDOWN_MS = 6 * 3600_000;

export function isFreeTier(tier) {
  if (!tier || typeof tier !== 'object') return false;
  if (tier.free === true) return true;
  return /^opencode\/.*-free(?:#|$)/i.test(String(tier.model || ''));
}

export function isFreeTierLimitError(text) {
  return /provider\.go-active|provider\.free-limit|FreeLimitGoActiveError|FreeUsageLimitError|OpenCode Go is active|Switch to an OpenCode Go model|free usage limit reached/i.test(
    String(text || ''),
  );
}

function freeTierCooldownDisabled() {
  const v = process.env.OPENCODE_ROUTER_DISABLE_FREE_COOLDOWN;
  return v === '1' || v === 'true';
}

function freeTierCooldownPath(logDir) {
  if (typeof logDir !== 'string' || !logDir.trim()) return null;
  return path.join(logDir, FREE_TIER_COOLDOWN_FILENAME);
}

export function readFreeTierCooldown(logDir) {
  if (freeTierCooldownDisabled()) return null;
  const filePath = freeTierCooldownPath(logDir);
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const until = Number(parsed?.until);
    if (!Number.isFinite(until) || until <= 0) return null;
    return {
      until,
      reason: typeof parsed?.reason === 'string' ? parsed.reason : '',
      duration_ms: Number(parsed?.duration_ms) || 0,
      retry_after_ms: parsed?.retry_after_ms ?? null,
      written_at: typeof parsed?.written_at === 'string' ? parsed.written_at : '',
    };
  } catch {
    return null;
  }
}

export function writeFreeTierCooldown(logDir, { now, retryAfterMs = null, reason = '' } = {}) {
  if (freeTierCooldownDisabled()) return null;
  const filePath = freeTierCooldownPath(logDir);
  if (!filePath) return null;
  const retryNum = Number(retryAfterMs);
  const hasRetry = Number.isFinite(retryNum) && retryNum > 0;
  const durationMs = hasRetry
    ? Math.min(MAX_FREE_TIER_COOLDOWN_MS, Math.max(MIN_FREE_TIER_COOLDOWN_MS, Math.floor(retryNum)))
    : DEFAULT_FREE_TIER_COOLDOWN_MS;
  const nowNum = Number(now);
  const nowMs = Number.isFinite(nowNum) ? nowNum : Date.now();
  const payload = {
    until: nowMs + durationMs,
    reason: typeof reason === 'string' ? reason.slice(0, 240) : '',
    duration_ms: durationMs,
    retry_after_ms: hasRetry ? Math.floor(retryNum) : null,
    written_at: new Date(nowMs).toISOString(),
  };
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
    return payload;
  } catch {
    return null;
  }
}

function buildReason(category, match, haystack, errText, stderr, stdout, exitCode) {
  let snippet = '';
  if (match) {
    const needle = match[0].toLowerCase();
    const lines = haystack.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    snippet = lines.find((l) => l.toLowerCase().includes(needle)) || '';
  }
  if (!snippet) {
    snippet = firstLine(errText) || firstLine(stderr) || firstLine(stdout);
  }
  snippet = snippet.replace(/\s+/g, ' ').trim();
  if (snippet.length > 220) snippet = `${snippet.slice(0, 217)}...`;
  if (!snippet) snippet = `exit code ${exitCode === undefined || exitCode === null ? '?' : exitCode}`;
  if (category === 'unknown') {
    return `unclassified failure (exit ${exitCode === undefined || exitCode === null ? '?' : exitCode}): ${snippet}`;
  }
  return snippet;
}

/**
 * Detects fallback-worthy failures.
 * Returns { shouldFallback, category, reason }.
 */
export function classifyError(exitCode, parsedError, stderr = '', stdout = '') {
  const errText =
    typeof parsedError === 'string' ? parsedError : extractErrorMessage(parsedError);
  const code = Number(exitCode);
  if (code === 0 && !errText.trim()) {
    return { shouldFallback: false, category: 'none', reason: 'exit code 0' };
  }
  const haystack = [errText, stderr || '', stdout || ''].filter((s) => s !== '').join('\n');
  for (const rule of ERROR_RULES) {
    const match = rule.re.exec(haystack);
    if (match) {
      return {
        shouldFallback: true,
        category: rule.category,
        reason: buildReason(rule.category, match, haystack, errText, stderr, stdout, exitCode),
      };
    }
  }
  return {
    shouldFallback: false,
    category: 'unknown',
    reason: buildReason('unknown', null, haystack, errText, stderr, stdout, exitCode),
  };
}

// ---------------------------------------------------------------------------
// Hot server detection
// ---------------------------------------------------------------------------

/** HTTP reachability probe that bypasses proxies (node:http ignores env proxies). */
export function probeUrl(url, timeoutMs = SERVER_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      resolve(false);
      return;
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let req = null;
    const timer = setTimeout(() => {
      done(false);
      try {
        req?.destroy();
      } catch {
        /* ignore */
      }
    }, clampPositiveInt(timeoutMs, SERVER_PROBE_TIMEOUT_MS));
    if (timer.unref) timer.unref();

    function done(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    }

    try {
      req = mod.get(
        parsed,
        { timeout: timeoutMs, headers: { connection: 'close' } },
        (res) => {
          res.resume();
          done(true);
        },
      );
      req.on('timeout', () => {
        done(false);
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
      });
      req.on('error', () => done(false));
    } catch {
      done(false);
    }
  });
}

// ---------------------------------------------------------------------------
// Shell command execution (git / verify / service status / version)
// ---------------------------------------------------------------------------

function killProcessGroup(child) {
  if (!child) return;
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // fall through to child.kill
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* ignore */
  }
}

/** Default shell executor used for git inspection, verify_command and status probes. */
export function execShellCommand(command, options = {}) {
  const { cwd = process.cwd(), timeoutSec = 60, env = {} } = options;
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let killTimer = null;
    let child; // eslint-disable-line prefer-const

    const isWin = process.platform === 'win32';
    const childEnv = buildChildEnv(env);
    const stdio = ['ignore', 'pipe', 'pipe'];
    try {
      child = isWin
        ? spawn(String(command), {
            cwd,
            env: childEnv,
            stdio,
            shell: true,
            windowsHide: true,
          })
        : spawn('/bin/sh', ['-c', String(command)], {
            cwd,
            env: childEnv,
            stdio,
            detached: true,
          });
    } catch (err) {
      resolve({
        exitCode: 127,
        stdout: '',
        stderr: `spawn error: ${err?.message || err}`,
        timedOut: false,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      let exitCode = code;
      if (timedOut) exitCode = 124;
      else if (code === null || code === undefined) exitCode = 1;
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    };

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      stderr += `${stderr ? '\n' : ''}spawn error: ${err?.message || err}`;
      finish(127);
    });
    child.on('close', (code) => finish(code));

    const ms = Math.max(10, (Number(timeoutSec) > 0 ? Number(timeoutSec) : 60) * 1000);
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killProcessGroup(child);
      killTimer = setTimeout(() => finish(124), 300);
      if (killTimer.unref) killTimer.unref();
    }, ms);
  });
}

function parseServiceStatusUrl(text) {
  const clean = stripAnsi(text);
  const lines = clean.split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/https?:\/\/[^\s"'<>]+/);
    if (match) return match[0].replace(/[),.;]+$/, '');
  }
  return null;
}

/**
 * Detects whether a hot OpenCode server is available.
 *  1. custom `config.opencode_server_url` reachable -> custom-server
 *  2. `opencode service status` prints an http:// URL -> background-service
 *  3. otherwise -> standalone
 */
export async function detectHotServer(config, deps = {}) {
  const probe = deps.probeUrl || probeUrl;
  const exec = deps.execCommand || execShellCommand;
  const env = deps.env || {};

  const customUrl = config?.opencode_server_url;
  if (typeof customUrl === 'string' && customUrl.trim()) {
    let reachable = false;
    try {
      reachable = Boolean(await probe(customUrl.trim(), SERVER_PROBE_TIMEOUT_MS));
    } catch {
      reachable = false;
    }
    if (reachable) {
      return { online: true, url: customUrl.trim(), mode: 'custom-server' };
    }
  }

  try {
    const res = await exec('opencode service status', {
      timeoutSec: SERVICE_STATUS_TIMEOUT_MS / 1000,
      env,
    });
    const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`;
    const url = parseServiceStatusUrl(combined);
    if (url) {
      return { online: true, url, mode: 'background-service' };
    }
  } catch {
    // ignore; fall through to standalone
  }
  return { online: false, url: null, mode: 'standalone' };
}

// ---------------------------------------------------------------------------
// OpenCode process runner
// ---------------------------------------------------------------------------

/**
 * Spawns the local `opencode` CLI with stdin ignored and a hard timeout that
 * SIGKILLs the whole process group.
 */
export function runOpenCodeProcess(payload = {}, deps = {}) {
  const { args = [], cwd = process.cwd(), timeoutSec = 300, env = {} } = payload;
  const spawnFn = deps.spawn || spawn;
  const nowFn = deps.now || (() => Date.now());

  return new Promise((resolve) => {
    const startedAt = nowFn();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let killTimer = null;
    let child; // eslint-disable-line prefer-const

    try {
      child = spawnFn('opencode', args, {
        cwd,
        env: buildChildEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({
        exitCode: 127,
        stdout: '',
        stderr: `Failed to spawn opencode: ${err?.message || err}`,
        timedOut: false,
        durationMs: Math.max(0, nowFn() - startedAt),
      });
      return;
    }

    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      let exitCode = code;
      if (timedOut) exitCode = 124;
      else if (code === null || code === undefined) exitCode = 1;
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        durationMs: Math.max(0, nowFn() - startedAt),
      });
    };

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      stderr += `${stderr ? '\n' : ''}spawn error: ${err?.message || err}`;
      finish(127);
    });
    child.on('close', (code) => finish(code));

    const ms = Math.max(10, (Number(timeoutSec) > 0 ? Number(timeoutSec) : 300) * 1000);
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killProcessGroup(child);
      killTimer = setTimeout(() => finish(124), 300);
      if (killTimer.unref) killTimer.unref();
    }, ms);
  });
}

function toResultText(value) {
  if (value === null || value === undefined) return '';
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return typeof value === 'string' ? value : String(value);
}

/** Normalizes both camelCase and snake_case synthetic process results. */
function normalizeExecResult(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const timedOut = Boolean(r.timedOut ?? r.timed_out);
  let exitCode = r.exitCode ?? r.exit_code ?? r.code;
  if (exitCode === null || exitCode === undefined) exitCode = timedOut ? 124 : 0;
  else exitCode = Number(exitCode);
  if (!Number.isFinite(exitCode)) exitCode = timedOut ? 124 : 1;
  const duration = Number(r.durationMs ?? r.duration_ms ?? 0);
  return {
    exitCode,
    stdout: toResultText(r.stdout),
    stderr: toResultText(r.stderr),
    timedOut,
    durationMs: Number.isFinite(duration) && duration >= 0 ? duration : 0,
  };
}

/**
 * Generic process runner with stdin ignored and a hard timeout that SIGKILLs
 * the whole detached process group. Useful for direct callers/tests too.
 * Signature: runProcess(command, args, options) -> { exitCode, stdout, stderr, timedOut, durationMs }
 */
export function runProcess(command, args = [], options = {}) {
  if (command && typeof command === 'object' && !Array.isArray(command)) {
    const payload = command;
    return runProcess(payload.command || 'opencode', payload.args || [], {
      cwd: payload.cwd,
      env: payload.env,
      timeoutMs: payload.timeoutMs,
      timeoutSec: payload.timeoutSec,
      detached: payload.detached,
    });
  }

  const opts = options && typeof options === 'object' ? options : {};
  const cwd = opts.cwd || process.cwd();
  const env = buildChildEnv(opts.env || {});
  const stdio = ['ignore', 'pipe', 'pipe'];
  const msRaw = Number(opts.timeoutMs);
  const secRaw = Number(opts.timeoutSec);
  const timeoutMs =
    Number.isFinite(msRaw) && msRaw > 0
      ? Math.max(10, Math.round(msRaw))
      : Number.isFinite(secRaw) && secRaw > 0
        ? Math.max(10, Math.round(secRaw * 1000))
        : 0;
  const detached = opts.detached !== undefined ? Boolean(opts.detached) : process.platform !== 'win32';

  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let killTimer = null;
    let child;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      let exitCode = code;
      if (timedOut) exitCode = 124;
      else if (exitCode === null || exitCode === undefined) exitCode = 1;
      const durationMs = Math.max(0, Date.now() - startedAt);
      resolve({ exitCode, stdout, stderr, timedOut, durationMs, duration_ms: durationMs });
    };

    try {
      child = spawn(String(command), Array.isArray(args) ? args : [], { cwd, env, stdio, detached });
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      resolve({
        exitCode: 127,
        stdout: '',
        stderr: `spawn error: ${err?.message || err}`,
        timedOut: false,
        durationMs,
        duration_ms: durationMs,
      });
      return;
    }

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      stderr += `${stderr ? '\n' : ''}spawn error: ${err?.message || err}`;
      finish(127);
    });
    child.on('close', (code) => finish(code));

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killProcessGroup(child);
        killTimer = setTimeout(() => finish(124), 500);
        if (killTimer.unref) killTimer.unref();
      }, timeoutMs);
    }
  });
}

function normalizeVersionResult(raw) {
  if (raw === null || raw === undefined) return { version: 'unavailable', available: false };
  if (typeof raw === 'string') {
    const line = firstLine(raw);
    return { version: line || 'unavailable', available: Boolean(line) };
  }
  if (typeof raw === 'object') {
    if (typeof raw.version === 'string' && raw.version.trim()) {
      return { version: raw.version.trim(), available: raw.ok === false ? false : true };
    }
    if (typeof raw.opencode_version === 'string' && raw.opencode_version.trim()) {
      return {
        version: raw.opencode_version.trim(),
        available: raw.opencode_connected === false ? false : true,
      };
    }
    const timedOut = Boolean(raw.timedOut ?? raw.timed_out);
    if (timedOut) return { version: 'unavailable (timeout)', available: false };
    const out = firstLine(`${raw.stdout || ''}\n${raw.stderr || ''}`);
    const code = raw.exitCode ?? raw.exit_code;
    if (out) {
      return {
        version: out,
        available: code === undefined || code === null || Number(code) === 0,
      };
    }
    if (raw.ok === true) return { version: 'available', available: true };
  }
  return { version: 'unavailable', available: false };
}

// ---------------------------------------------------------------------------
// Logging and truncation
// ---------------------------------------------------------------------------

/**
 * Writes a timestamped full-detail log (request metadata, every model attempt,
 * full raw stdout and stderr) and returns the absolute log path.
 */
export function writeFullLog(logDir, toolName, payload = {}) {
  const dir = path.resolve(expandHome(logDir || DEFAULT_LOG_DIR));
  fs.mkdirSync(dir, { recursive: true });
  const date = new Date();
  const stamp = date.toISOString().replace(/[:.]/g, '-');
  const safeTool = String(toolName || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_');
  const rand = crypto.randomBytes(4).toString('hex');
  const logPath = path.resolve(dir, `${stamp}-${safeTool}-${rand}.log`);

  const out = [];
  out.push('# opencode-router full log');
  out.push(`tool: ${toolName}`);
  out.push(`timestamp: ${date.toISOString()}`);
  if (payload.duration_ms !== undefined) out.push(`duration_ms: ${payload.duration_ms}`);

  if (payload.metadata !== undefined) {
    out.push('\n## request metadata');
    out.push(typeof payload.metadata === 'string' ? payload.metadata : JSON.stringify(payload.metadata, null, 2));
  }
  if (payload.request !== undefined) {
    out.push('\n## request / prompt');
    out.push(typeof payload.request === 'string' ? payload.request : JSON.stringify(payload.request, null, 2));
  }

  const attempts = Array.isArray(payload.attempts) ? payload.attempts : [];
  if (attempts.length > 0) {
    out.push(`\n## model attempts (${attempts.length})`);
    attempts.forEach((attempt, index) => {
      out.push(`\n--- attempt ${index + 1} ---`);
      const meta = { ...attempt };
      const rawOut = meta.stdout ?? '';
      const rawErr = meta.stderr ?? '';
      delete meta.stdout;
      delete meta.stderr;
      out.push(JSON.stringify(meta, null, 2));
      out.push(`raw stdout:\n${rawOut}`);
      out.push(`raw stderr:\n${rawErr}`);
    });
  }

  if (payload.extra !== undefined) {
    out.push('\n## extra details');
    out.push(typeof payload.extra === 'string' ? payload.extra : JSON.stringify(payload.extra, null, 2));
  }
  if (payload.stdout !== undefined || payload.stderr !== undefined) {
    out.push('\n## full raw stdout (final)');
    out.push(payload.stdout ?? '');
    out.push('\n## full raw stderr (final)');
    out.push(payload.stderr ?? '');
  }

  fs.writeFileSync(logPath, out.join('\n'), 'utf8');
  return logPath;
}

/**
 * Strictly caps output to `maxChars` characters. When truncated, reserves the
 * suffix budget inside `maxChars` and appends a pointer to the full log.
 */
export function truncateOutput(text, maxChars, logPath) {
  const str = String(text ?? '');
  const rawLimit = Number(maxChars);
  const limit =
    maxChars === null || maxChars === undefined || maxChars === '' || !Number.isFinite(rawLimit)
      ? DEFAULT_MAX_OUTPUT_CHARS
      : Math.max(0, Math.floor(rawLimit));
  if (limit <= 0) return '';
  if (str.length <= limit) return str;

  const pointer = logPath === undefined || logPath === null || logPath === '' ? 'n/a' : String(logPath);
  const suffix = `\n...[truncated, full log: ${pointer}]`;
  if (suffix.length >= limit) {
    const shortSuffix = '\n...[truncated]';
    if (shortSuffix.length < limit) {
      return str.slice(0, limit - shortSuffix.length) + shortSuffix;
    }
    return str.slice(0, limit);
  }

  const headBudget = limit - suffix.length;
  let head = str.slice(0, headBudget);
  // Avoid splitting a surrogate pair at the cut point.
  if (head.length > 0) {
    const last = head.charCodeAt(head.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  }
  return head + suffix;
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function formatListOrNone(items, emptyText) {
  return items.length ? items.map((item) => `- ${item}`).join('\n') : `- ${emptyText}`;
}

function buildExplorePrompt({ workspaceDir, question, targetPaths }) {
  return [
    'You are the L1 read-only exploration worker in a hierarchical coding router.',
    `Workspace: ${workspaceDir}`,
    '',
    '## Question',
    question,
    '',
    '## Target paths (optional scope; scan the wider workspace only if needed)',
    formatListOrNone(targetPaths, '(none specified; search the workspace as needed)'),
    '',
    '## Rules',
    '- READ-ONLY: do not create, edit, delete, or move any file, and do not run commands that modify the workspace.',
    '- Scan only what is needed to answer the question; follow imports only when required.',
    '- Output ONLY: (1) key file paths with line ranges (for example path/to/file.ext:12-48), and (2) a concise summary of the core logic relevant to the question.',
    '- Do NOT dump full file contents. Short snippets (at most 3 lines each) are allowed only when essential.',
    '- Be concise: target under 1200 characters.',
  ].join('\n');
}

function buildImplementPrompt({ workspaceDir, spec, allowedFiles, verifyCommand, maxFixRounds }) {
  const verify = verifyCommand
    ? `\`${verifyCommand}\`\nRun this exact command after your changes. The router also executes it directly after you finish; fix failures before returning.`
    : '(none provided; still run the most relevant existing tests or checks for the changed files)';
  return [
    'You are the L2 implementation worker in a hierarchical coding router. Execute the specification below precisely and autonomously.',
    '',
    `Workspace: ${workspaceDir}`,
    '',
    '## Task Specification',
    spec,
    '',
    '## Allowed Files (STRICT boundary)',
    formatListOrNone(
      allowedFiles,
      '(no explicit allowlist provided: modify only files strictly required by the spec and never touch unrelated files)',
    ),
    '- Do NOT create, edit, or delete files outside this allowlist. If a change outside the boundary is unavoidable, stop and report it instead of making the change.',
    '',
    '## Verification Command',
    verify,
    '',
    `## ${maxFixRounds}-Round Circuit Breaker (HARD LIMIT)`,
    '- After each fix attempt, re-run the verification command.',
    `- If the SAME error fails ${maxFixRounds} consecutive fix rounds, STOP immediately. Do not retry blindly or loop.`,
    '- On circuit-breaker stop, report: root cause hypothesis, what you tried, the key error excerpt, and the recommended next step.',
    `- Never exceed ${maxFixRounds} fix rounds for the same error.`,
    '',
    '## Final Report Format',
    '1. STATUS: DONE | BLOCKED | NEEDS_HUMAN',
    '2. Changes: files edited and what changed',
    '3. Verification: command run and exit status / key output',
    '4. Root cause: required when BLOCKED or when the circuit breaker tripped',
    'Keep the report concise (under 1200 characters).',
  ].join('\n');
}

function buildProgressCheckPrompt({ timeoutSec, workspaceDir }) {
  return [
    'URGENT STATUS CHECK — READ-ONLY.',
    `Your previous L2 implementation run in ${workspaceDir} reached its ${timeoutSec}s timeout.`,
    'STOP all editing immediately. Do NOT modify files and do NOT run tests or long commands.',
    '',
    'Report your current status concisely (under 1000 characters) so L0 can decide whether to continue your session or stop:',
    '1. Completed: what is already done and which files were modified',
    '2. Remaining: what work is still left',
    '3. Blockers: any bugs, test failures, or uncertainties (or "none")',
    '4. Estimated remaining time: approximate minutes needed to finish and verify',
  ].join('\n');
}

function buildContinuePrompt({ workspaceDir, spec, allowedFiles, verifyCommand, maxFixRounds }) {
  const lines = [
    'Continue your previous L2 implementation session from where you left off.',
    `Workspace: ${workspaceDir}`,
  ];
  if (spec) {
    lines.push('', '## L0 Continuation Instruction', spec);
  } else {
    lines.push(
      '',
      '## L0 Continuation Instruction',
      'Resume from your last progress, complete the remaining implementation changes, run verification, and return the concise final report.',
    );
  }
  if (allowedFiles && allowedFiles.length > 0) {
    lines.push('', '## Allowed Files (STRICT boundary)', formatListOrNone(allowedFiles, ''));
  }
  if (verifyCommand) {
    lines.push(
      '',
      '## Verification Command',
      `\`${verifyCommand}\` (respect the ${maxFixRounds}-round circuit breaker if the same error repeats).`,
    );
  }
  lines.push(
    '',
    '## Final Report Format',
    '1. STATUS: DONE | BLOCKED | NEEDS_HUMAN',
    '2. Changes: files edited and what changed',
    '3. Verification: command run and exit status / key output',
    'Keep the report concise (under 1200 characters).',
  );
  return lines.join('\n');
}

function buildReviewScoutPrompt({ workspaceDir, mode, content, targetPaths, focusAreas, diffText }) {
  const lines = [
    'You are the L4 Review Scout — a fast, strictly READ-ONLY heterogeneous pre-review analyst.',
    `Workspace: ${workspaceDir}`,
    `Review Mode: ${mode}`,
    '',
    '## Goal',
    'Independently inspect the target files, diff, and relevant callers/callees to assemble a compact factual evidence pack for L3 Critic.',
    'Do NOT issue a final verdict. Focus on concrete facts, file:line anchors, invariants, and suspicious spots.',
    '',
    '## Content / Goal Under Review',
    capTail(content, 8000),
    '',
    '## Target Paths',
    formatListOrNone(targetPaths, '(inspect only files directly referenced by the diff or content)'),
    '',
    '## Focus Areas',
    formatListOrNone(focusAreas, '(correctness, concurrency, edge cases, backward compatibility, security)'),
  ];
  if (mode === 'diff_review' && diffText) {
    lines.push('', '## Captured Git Diff (excerpt)', capTail(diffText, 16000));
  }
  lines.push(
    '',
    '## Output Format (strictly read-only, <= 2200 chars)',
    '1. Key Files & Line Ranges: relevant definitions, callers, and state mutations',
    '2. Call Chains & Invariants: assumptions that must hold across modules',
    '3. Suspicious Spots & Edge Cases: concrete potential defects or missing tests for L3 Critic to verify',
    'Do NOT dump full files and do NOT edit any files.',
  );
  return lines.join('\n');
}

function buildReviewPrompt({
  workspaceDir,
  mode,
  content,
  targetPaths,
  focusAreas,
  strictness,
  diffText,
  scoutEvidence = '',
}) {
  const modeDesc =
    mode === 'spec_review'
      ? 'Audit this implementation Spec / architecture plan for logical flaws, hidden assumptions, missing edge cases, race conditions, and over-engineering.'
      : mode === 'diff_review'
        ? 'Audit the real git diff against the change goal/spec for regression risks, breaking interfaces, out-of-scope edits, concurrency/data-integrity bugs, and missing test coverage.'
        : 'Audit this document/proposal/analysis for logical gaps, inconsistent definitions, unsupported claims, and missing evidence.';
  const strictBlock =
    strictness === 'adversarial'
      ? [
          '- ADVERSARIAL RED-TEAM MODE: Do NOT be polite, do NOT repeat background, and do NOT rubber-stamp a plan just because it looks complete.',
          '- Actively hunt for fatal defects, subtle edge cases, race conditions, data corruption, backward-compatibility breaks, and simpler/safer alternatives.',
        ]
      : [
          '- Constructive rigorous review: focus on correctness, edge cases, and maintainability.',
        ];
  const lines = [
    'You are the L3 Critic — an independent, strictly READ-ONLY heterogeneous reviewer.',
    `Workspace: ${workspaceDir}`,
    `Review Mode: ${mode}`,
    `Objective: ${modeDesc}`,
    '',
    '## Content / Goal Under Review',
    content,
    '',
    '## Target Paths (read-only verification scope)',
    formatListOrNone(targetPaths, '(none specified; inspect only directly relevant files)'),
    '',
    '## Focus Areas',
    formatListOrNone(focusAreas, '(general: correctness, concurrency, edge cases, backward compatibility, security)'),
  ];
  if (scoutEvidence) {
    lines.push(
      '',
      '## L4 Independent Evidence Pack (pre-scanned by heterogeneous scout)',
      capTail(scoutEvidence, 4000),
      '(Verify any critical finding directly against the diff/files before blocking.)',
    );
  }
  if (mode === 'diff_review') {
    lines.push('', '## Captured Git Diff', diffText ? capTail(diffText, 24000) : '(no git diff captured; inspect target_paths directly)');
  }
  lines.push(
    '',
    '## Hard Rules',
    '- STRICTLY READ-ONLY: never edit, create, or delete files, and never run mutating commands.',
    ...strictBlock,
    '- Return ONLY a single valid JSON object (no markdown commentary outside the JSON block) matching this exact schema:',
    '```json',
    '{',
    '  "verdict": "APPROVE | CHANGES_REQUESTED | BLOCK",',
    '  "blocking_issues": [',
    '    {',
    '      "severity": "critical | major",',
    '      "location": "path/to/file.ext:10-25 or Spec section",',
    '      "issue": "concrete defect description",',
    '      "why_it_breaks": "trigger condition and impact",',
    '      "suggested_fix": "minimal fix"',
    '    }',
    '  ],',
    '  "blind_spots": ["hidden assumption or edge case missed by L0/L2"],',
    '  "alternative_approach": "simpler or safer alternative if one clearly exists, otherwise null",',
    '  "summary": "overall verdict in <= 200 characters"',
    '}',
    '```',
  );
  return lines.join('\n');
}

const VALID_VERDICTS = new Set(['APPROVE', 'CHANGES_REQUESTED', 'BLOCK']);

/**
 * Extracts and validates the structured JSON response from L3 Critic.
 * Falls back gracefully when the model returns non-JSON prose.
 */
export function parseReviewJson(rawText, fallbackSummary = '') {
  const text = String(rawText ?? '').trim();
  const candidates = [];

  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(text)) !== null) {
    if (m[1] && m[1].trim()) candidates.push(m[1].trim());
  }
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    candidates.unshift(text);
  }

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      const rawVerdict = String(obj.verdict || '').trim().toUpperCase();
      const verdict = VALID_VERDICTS.has(rawVerdict) ? rawVerdict : 'CHANGES_REQUESTED';
      const blockingIssues = Array.isArray(obj.blocking_issues)
        ? obj.blocking_issues
            .filter((item) => item && typeof item === 'object')
            .map((item) => ({
              severity: String(item.severity || 'major').toLowerCase() === 'critical' ? 'critical' : 'major',
              location: String(item.location || 'unspecified'),
              issue: String(item.issue || ''),
              why_it_breaks: String(item.why_it_breaks || ''),
              suggested_fix: String(item.suggested_fix || ''),
            }))
        : [];
      const blindSpots = Array.isArray(obj.blind_spots)
        ? obj.blind_spots.map((s) => String(s)).filter(Boolean)
        : [];
      const alt =
        obj.alternative_approach === null || obj.alternative_approach === undefined || obj.alternative_approach === ''
          ? null
          : String(obj.alternative_approach);
      const summary = typeof obj.summary === 'string' && obj.summary.trim()
        ? obj.summary.trim()
        : fallbackSummary || `Critic verdict: ${verdict}`;
      return {
        parsed: true,
        verdict,
        blocking_issues: blockingIssues,
        blind_spots: blindSpots,
        alternative_approach: alt,
        summary,
      };
    } catch {
      // try next candidate
    }
  }

  return {
    parsed: false,
    verdict: 'CHANGES_REQUESTED',
    blocking_issues: [],
    blind_spots: [],
    alternative_approach: null,
    summary: text || fallbackSummary || 'L3 Critic returned unstructured output.',
  };
}

function pathsOverlap(absA, absB) {
  if (absA === absB) return true;
  const relAB = path.relative(absA, absB);
  if (relAB && !relAB.startsWith('..') && !path.isAbsolute(relAB)) return true;
  const relBA = path.relative(absB, absA);
  if (relBA && !relBA.startsWith('..') && !path.isAbsolute(relBA)) return true;
  return false;
}

/**
 * Validates that every task in a non-worktree write swarm declares a non-empty
 * `allowed_files` list and that all tasks' allowed_files are pairwise disjoint.
 */
export function validateDisjointAllowedFiles(tasks, workspaceDir) {
  const normalizedPerTask = [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const id = String(t?.id || `shard-${i + 1}`);
    const list = normalizeStringList(t?.allowed_files);
    if (list.length === 0) {
      return {
        ok: false,
        error: `Swarm write task "${id}" must declare non-empty allowed_files when isolate_worktree is false`,
      };
    }
    const resolved = list.map((f) => ({
      raw: f,
      abs: path.resolve(workspaceDir, expandHome(f)),
    }));
    normalizedPerTask.push({ id, files: resolved });
  }

  for (let i = 0; i < normalizedPerTask.length; i++) {
    for (let j = i + 1; j < normalizedPerTask.length; j++) {
      const a = normalizedPerTask[i];
      const b = normalizedPerTask[j];
      for (const fa of a.files) {
        for (const fb of b.files) {
          if (pathsOverlap(fa.abs, fb.abs)) {
            return {
              ok: false,
              error: `Overlapping allowed_files between swarm tasks "${a.id}" (${fa.raw}) and "${b.id}" (${fb.raw}). Use disjoint allowed_files or set isolate_worktree: true.`,
            };
          }
        }
      }
    }
  }
  return { ok: true };
}

function buildSwarmShardPrompt({ workspaceDir, mode, sharedSop, shard }) {
  const allowedFiles = normalizeStringList(shard.allowed_files);
  const lines = [
    `You are a Swarm ${mode === 'write' ? 'write' : 'read-only'} worker executing shard "${shard.id}".`,
    `Workspace: ${workspaceDir}`,
    '',
    '## Shared SOP (apply strictly)',
    sharedSop,
    '',
    '## Shard Target',
    shard.target,
  ];
  if (shard.extra_spec) {
    lines.push('', '## Shard-Specific Instructions', String(shard.extra_spec));
  }
  if (mode === 'readonly') {
    lines.push(
      '',
      '## Rules',
      '- READ-ONLY: do not create, edit, or delete any file.',
      '- Focus strictly on this shard target and follow the Shared SOP output format.',
      '- Keep the response concise (under 1000 characters).',
    );
  } else {
    lines.push(
      '',
      '## Allowed Files (STRICT boundary)',
      formatListOrNone(
        allowedFiles,
        '(isolated worktree: modify only files strictly required by this shard)',
      ),
      '- Do NOT modify files outside your shard scope.',
    );
    if (shard.verify_command) {
      lines.push('', '## Verification Command', `Run \`${shard.verify_command}\` after your changes and ensure it passes.`);
    }
    lines.push('', '## Final Report', 'Concise summary (under 800 characters): STATUS, changed files, verification outcome.');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Git / verify helpers
// ---------------------------------------------------------------------------

function parseGitStatusShort(stdout) {
  const files = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let p = line.slice(3).trim();
    if (p.includes(' -> ')) p = p.split(' -> ').pop().trim();
    if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
      p = p.slice(1, -1);
    }
    if (p && !files.includes(p)) files.push(p);
    if (files.length >= 100) break;
  }
  return files;
}

function extractVerifyErrors(stdout, stderr, maxChars = 800) {
  const limit = clampPositiveInt(maxChars, 800);
  const combined = stripAnsi(`${stderr || ''}\n${stdout || ''}`);
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) return '';
  const errorRe = /(?:^|\b)(?:error|err!|failed|fail|failure|failing|exception|traceback|assert(?:ion)?|cannot|can't|not found|fatal|panic)\b|[A-Za-z]*(?:Error|Exception)\b|✗|✘|×/i;
  const picked = lines.filter((l) => errorRe.test(l));
  const pool = picked.length > 0 ? picked : lines;
  let out = pool.slice(-12).join('\n').trim();
  if (out.length > limit) out = out.slice(out.length - limit).trim();
  return out;
}

// ---------------------------------------------------------------------------
// route_verify helpers
// ---------------------------------------------------------------------------

const SHELL_COMMAND_START_RE =
  /^\s*(?:cd|pwd|npm|pnpm|yarn|bun|npx|node|deno|python3?|pip3?|uv|pytest|go|cargo|rustc|make|cmake|mvn|mvnw|gradle|gradlew|dotnet|ruby|bundle|rake|php|composer|tsc|jest|vitest|eslint|biome|prettier|bash|sh|zsh|fish|git|rg|grep|find|ls|cat|head|tail|sed|awk|curl|wget|docker|docker-compose|kubectl|terraform|test|\[|mkdir|cp|mv|rm|touch|echo|printf|true|false|sleep|timeout|env|which|command|diff|cmp|xargs|jq|opencode|rsync|tar|zip|unzip)\b/;

/** Heuristic: does the input look like a shell command rather than a descriptive goal? */
export function looksLikeShellCommand(input) {
  const s = String(input ?? '').trim();
  if (!s) return false;
  if (SHELL_COMMAND_START_RE.test(s)) return true;
  // Executable path form: ./script, ../bin/tool, /usr/bin/env, ~/bin/x
  if (/^(?:\.{1,2}\/|~\/|\/)[^\s]+/.test(s)) return true;
  // Anything containing shell operators but no CJK prose is treated as a command.
  if (/(?:&&|\|\||[;|]|(?:\s|^)\S*\s*>|\$\()/.test(s) && !/[\u3400-\u9fff]/.test(s)) {
    if (/^[\w./~-]+(?:\s|$)/.test(s)) return true;
  }
  return false;
}

function buildVerifyEvidence({ commandLike, commandOrGoal, exitCode, direct }) {
  if (commandLike) {
    return [
      '## Direct shell run (FAILED)',
      `Command: \`${commandOrGoal}\``,
      `Exit code: ${exitCode}${direct?.timedOut ? ' (timed out)' : ''}`,
      '### Output (tail; full raw output is kept in the router log)',
      capTail((direct?.stderr || '') + (direct?.stderr && direct?.stdout ? '\n' : '') + (direct?.stdout || ''), 12000) || '(no output)',
    ].join('\n');
  }
  return [
    '## Verification goal (descriptive, not a shell command)',
    commandOrGoal,
    '### Context',
    'Assess this goal against the workspace in read-only mode and identify what evidence, root cause, or checks are needed.',
  ].join('\n');
}

function buildExploreAnalysisPrompt({ workspaceDir, evidenceBlock }) {
  return [
    'You are the L1 verification analyst in a hierarchical coding router.',
    `Workspace: ${workspaceDir}`,
    '',
    evidenceBlock,
    '',
    '## Task',
    'Read-only analysis. Compress the failure logs or assess the goal, locate the root cause with key file paths and line ranges, and state the minimal fix (or the exact checks needed to verify the goal).',
    '',
    '## Output rules',
    '- If the root cause is clear from the logs and a small read-only inspection, return a concise diagnosis: key files + line ranges, root cause, minimal fix suggestion, and the exact verification command to rerun.',
    '- If deeper multi-file diagnosis or code changes are needed, start your reply with the exact token NEEDS_DEEP_DIAGNOSIS on the first line, then briefly state what you found.',
    '- Do NOT dump full files. Keep the answer under 1200 characters when possible.',
  ].join('\n');
}

function buildCoderEscalationPrompt({ workspaceDir, evidenceBlock, commandLike, commandOrGoal, l1Text, maxFixRounds }) {
  return [
    'You are the L2 escalation worker in a hierarchical coding router. L1 verification analysis could not settle the issue or requested deep diagnosis.',
    `Workspace: ${workspaceDir}`,
    '',
    evidenceBlock,
    '',
    '## L1 analysis',
    l1Text || '(no usable L1 output)',
    '',
    '## Task',
    commandLike
      ? `Diagnose the root cause, apply the minimal fix, and rerun \`${commandOrGoal}\` until it passes.`
      : 'Diagnose the root cause for the verification goal and report findings. Apply a minimal fix only if it is clearly required and safe.',
    '',
    '## Circuit breaker',
    `If the same error fails ${maxFixRounds} consecutive fix rounds, stop immediately and report the root cause instead of retrying or looping.`,
    '',
    '## Output',
    'Report concisely (under 1200 characters): STATUS (DONE | BLOCKED | NEEDS_HUMAN), root cause, files changed, verification result.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Router factory
// ---------------------------------------------------------------------------

/**
 * Creates a router instance. All I/O dependencies can be injected for tests:
 *   spawn(impl), probeUrl(impl), execCommand(impl), now(fn), configPath(string)
 */
export function createRouter(deps = {}) {
  const spawnImpl = deps.spawn || spawn;
  const probeUrlImpl = deps.probeUrl || probeUrl;
  const runProcessImpl = typeof deps.runProcess === 'function' ? deps.runProcess : null;
  const runShellImpl = typeof deps.runShell === 'function' ? deps.runShell : null;
  const detectServerImpl = typeof deps.detectServer === 'function' ? deps.detectServer : null;
  const getVersionImpl = typeof deps.getVersion === 'function' ? deps.getVersion : null;
  const execCommandImpl =
    runShellImpl && typeof deps.execCommand !== 'function'
      ? async (command, opts = {}) => {
          try {
            return normalizeExecResult(await runShellImpl(command, opts));
          } catch (err) {
            return {
              exitCode: 127,
              stdout: '',
              stderr: err?.message ? String(err.message) : String(err),
              timedOut: false,
              durationMs: 0,
            };
          }
        }
      : deps.execCommand || execShellCommand;
  const nowFn = deps.now || (() => Date.now());
  const configPath = deps.configPath || process.env.OPENCODE_ROUTER_CONFIG || DEFAULT_CONFIG_PATH;
  const serverDeps = { probeUrl: probeUrlImpl, execCommand: execCommandImpl };
  const stateStore = deps.stateStore || createStateStore({ persist: deps.persistState !== false });

  const taskSemaphore = createSemaphore(DEFAULT_CONCURRENCY.max_parallel_tasks);
  const writeSemaphore = createSemaphore(DEFAULT_CONCURRENCY.max_parallel_writes);

  let lastCall = null;
  let inFlightSubagents = 0;

  function beginDispatch(plannedConcurrency = 1) {
    inFlightSubagents += 1;
    const active = inFlightSubagents;
    const planned = Math.max(1, Math.floor(Number(plannedConcurrency) || 1));
    const isMulti = Math.max(active, planned) >= 2;
    let released = false;
    return {
      mode: isMulti ? 'multi' : 'single',
      active,
      planned,
      isMulti,
      release() {
        if (released) return;
        released = true;
        if (inFlightSubagents > 0) inFlightSubagents -= 1;
      },
    };
  }

  function getConfig() {
    const cfg = loadConfig(configPath);
    stateStore.setLogDir(cfg.log_dir);
    taskSemaphore.setLimit(cfg.concurrency?.max_parallel_tasks || DEFAULT_CONCURRENCY.max_parallel_tasks);
    writeSemaphore.setLimit(cfg.concurrency?.max_parallel_writes || DEFAULT_CONCURRENCY.max_parallel_writes);
    return cfg;
  }

  async function detectServerNow(cfg) {
    if (detectServerImpl) {
      try {
        const raw = await detectServerImpl(cfg);
        if (raw && typeof raw === 'object') {
          const mode = raw.mode || (raw.online ? 'custom-server' : 'standalone');
          const online =
            raw.online === undefined
              ? mode === 'custom-server' || mode === 'background-service'
              : Boolean(raw.online);
          return { online, url: raw.url ?? null, mode };
        }
      } catch {
        // fall through to standalone
      }
      return { online: false, url: null, mode: 'standalone' };
    }
    return detectHotServer(cfg, serverDeps);
  }

  function timestamp() {
    return new Date(nowFn()).toISOString();
  }

  function resolveProfileConfig(cfg, profileName, fallbackCfg) {
    const rawKey = typeof profileName === 'string' ? profileName.trim() : '';
    const key = rawKey === 'worker_light' ? 'coder' : rawKey;
    if (!key) return { name: fallbackCfg.name || 'default', tier: fallbackCfg };
    const profiles = cfg.swarm?.profiles || {};
    if (profiles[key] && typeof profiles[key] === 'object') {
      return { name: key, tier: { ...profiles[key], name: key } };
    }
    if (key === 'explore') return { name: 'explore', tier: { ...cfg.explore, name: 'explore' } };
    if (key === 'coder') return { name: 'coder', tier: { ...cfg.coder, name: 'coder' } };
    return { name: fallbackCfg.name || 'default', tier: fallbackCfg };
  }

  function tierList(cfg, kind, profileOverride = null, timeoutSecOverride = null, plannedConcurrency = 1) {
    const isMultiConcurrency =
      Math.max(inFlightSubagents, Math.max(1, Math.floor(Number(plannedConcurrency) || 1))) >= 2;
    const chainForRole = (roleObj) => {
      const single = Array.isArray(roleObj?.single_chain) && roleObj.single_chain.length > 0
        ? roleObj.single_chain
        : null;
      const multi = Array.isArray(roleObj?.multi_chain) && roleObj.multi_chain.length > 0
        ? roleObj.multi_chain
        : null;
      if (!single && !multi) return null;
      const selected = isMultiConcurrency ? (multi || single) : (single || multi);
      return selected.map((entry, idx) => ({
        ...entry,
        name: entry.name || `${kind}_${isMultiConcurrency ? 'multi' : 'single'}_${idx + 1}`,
      }));
    };

    if (kind === 'review_scout') {
      const roleChain = chainForRole(cfg.review_scout);
      if (roleChain) {
        const fallbacks = Array.isArray(cfg.review_scout?.fallback)
          ? cfg.review_scout.fallback.map((entry, idx) => ({
              ...entry,
              name: entry.name || `review_scout_fallback_${idx + 1}`,
            }))
          : [];
        const seen = new Set(roleChain.map((entry) => formatModelSpec(entry.model, entry.variant)));
        return [...roleChain, ...fallbacks.filter((entry) => !seen.has(formatModelSpec(entry.model, entry.variant)))];
      }
      const scoutFallbacks = Array.isArray(cfg.review_scout?.fallback)
        ? cfg.review_scout.fallback.map((entry, idx) => ({
            ...entry,
            name: entry.name || `review_scout_fallback_${idx + 1}`,
          }))
        : [];
      return [{ ...cfg.review_scout, name: 'review_scout' }, ...scoutFallbacks];
    }

    if (kind === 'critic' || kind === 'review') {
      const criticFallbacks = Array.isArray(cfg.critic?.fallback)
        ? cfg.critic.fallback.map((entry, idx) => ({
            ...entry,
            name: entry.name || `critic_fallback_${idx + 1}`,
          }))
        : [];
      return [{ ...cfg.critic, name: 'critic' }, ...criticFallbacks];
    }

    const overrideNum = Number(timeoutSecOverride);
    const hasTimeoutOverride = Number.isFinite(overrideNum) && overrideNum > 0;
    const applyTimeoutOverride = (entry) => (hasTimeoutOverride ? { ...entry, timeout_sec: overrideNum } : entry);
    const applyRoleTimeout = (primary) => {
      const resolvedPrimary = applyTimeoutOverride(primary);
      const roleTimeout = Number(resolvedPrimary.timeout_sec) > 0 ? Number(resolvedPrimary.timeout_sec) : null;
      const primaryModelSpec = formatModelSpec(resolvedPrimary.model, resolvedPrimary.variant);
      const fallbacks = cfg.fallback_chain
        .map((entry, idx) => ({
          ...entry,
          name: entry.name || `fallback_${idx + 1}`,
          ...(roleTimeout !== null ? { timeout_sec: roleTimeout } : {}),
        }))
        .filter((entry) => formatModelSpec(entry.model, entry.variant) !== primaryModelSpec);
      return [resolvedPrimary, ...fallbacks];
    };

    if (kind === 'explore') {
      const roleChain = !profileOverride ? chainForRole(cfg.explore) : null;
      if (roleChain) return roleChain.map(applyTimeoutOverride);
      const primary = profileOverride
        ? resolveProfileConfig(cfg, profileOverride, { ...cfg.explore, name: 'explore' }).tier
        : { ...cfg.explore, name: 'explore' };
      return applyRoleTimeout(primary);
    }
    if (kind === 'swarm') {
      const defName = cfg.swarm?.default_profile || 'coder';
      const fallbackTier =
        cfg.swarm?.profiles?.[defName] || DEFAULT_SWARM.profiles.coder;
      const primary = resolveProfileConfig(cfg, profileOverride || defName, {
        ...fallbackTier,
        name: defName,
      }).tier;
      return applyRoleTimeout(primary);
    }
    const roleChain = !profileOverride ? chainForRole(cfg.coder) : null;
    if (roleChain) return roleChain.map(applyTimeoutOverride);
    const primary = profileOverride
      ? resolveProfileConfig(cfg, profileOverride, { ...cfg.coder, name: 'coder' }).tier
      : { ...cfg.coder, name: 'coder' };
    return applyRoleTimeout(primary);
  }

  function buildRunArgs(mode, modelSpec, server, prompt, sessionId = null) {
    const args = ['run'];
    if (typeof sessionId === 'string' && sessionId.trim()) {
      args.push('--session', sessionId.trim());
    }
    args.push('--model', modelSpec);
    if (
      mode === 'explore' ||
      mode === 'review' ||
      mode === 'critic' ||
      mode === 'review_scout' ||
      mode === 'swarm_readonly'
    ) {
      args.push('--agent', 'plan');
    } else if (mode === 'implement' || mode === 'swarm_write') {
      args.push('--auto');
    }
    args.push('--archived', '--format', 'json');
    if (server && server.mode === 'custom-server' && server.url) {
      args.push('--server', server.url);
    } else if (!server || server.mode === 'standalone') {
      args.push('--standalone');
    }
    // background-service: `opencode run` auto-connects to the running service
    args.push(prompt);
    return args;
  }

  async function runSingleOpenCodeCall({ args, workspaceDir, timeoutSec }) {
    return taskSemaphore.run(async () => {
      if (runProcessImpl) {
        try {
          return normalizeExecResult(
            await runProcessImpl('opencode', args, {
              cwd: workspaceDir,
              env: buildChildEnv({}),
              timeoutMs: timeoutSec * 1000,
              timeoutSec,
              timeout_sec: timeoutSec,
              stdio: ['ignore', 'pipe', 'pipe'],
              detached: process.platform !== 'win32',
            }),
          );
        } catch (err) {
          return {
            exitCode: 127,
            stdout: '',
            stderr: `Failed to spawn opencode: ${err?.message || err}`,
            timedOut: false,
            durationMs: 0,
          };
        }
      }
      return runOpenCodeProcess(
        { args, cwd: workspaceDir, timeoutSec, env: {} },
        { spawn: spawnImpl, now: nowFn },
      );
    });
  }

  async function runTierSequence({
    tiers,
    prompt,
    mode,
    workspaceDir,
    server,
    cfg = null,
    logDir = null,
    taskId = null,
    sessionId = null,
    progressCheckOnTimeout = false,
    progressCheckTimeoutSec = DEFAULT_CODER.progress_check_timeout_sec,
  }) {
    const attempts = [];
    const fallbackReasons = [];
    const estimatedTokens = estimatePromptTokens(prompt);
    const cooldownLogDir = cfg?.log_dir || logDir || null;
    let lastFailure = null;

    for (let level = 0; level < tiers.length; level++) {
      const tier = tiers[level];
      const label = tier.name || `level_${level}`;
      const tierId = resolveTierNodeId(mode, level);

      // Free-tier global cooldown: skip free tiers when the workspace recently hit
      // a free-usage limit and a non-free fallback tier is still available.
      const cooldown = readFreeTierCooldown(cooldownLogDir);
      if (
        isFreeTier(tier) &&
        cooldown &&
        nowFn() < cooldown.until &&
        tiers.slice(level + 1).some((t) => !isFreeTier(t))
      ) {
        const cooldownReason = `free tier cooldown active until ${new Date(cooldown.until).toISOString()}${cooldown.reason ? ` (${cooldown.reason})` : ''}`;
        const spec = formatModelSpec(tier.model, tier.variant);
        fallbackReasons.push(`skipped ${label}: ${cooldownReason}`);
        attempts.push({
          level,
          name: label,
          model: spec,
          skipped: true,
          reason: cooldownReason,
        });
        if (taskId) {
          stateStore.markAttemptEnd(taskId, {
            tier_id: tierId,
            level,
            name: label,
            phase: mode,
            model: spec,
            ok: false,
            skipped: true,
            reason: cooldownReason,
            fallback_reasons: fallbackReasons,
          });
        }
        continue;
      }

      // Context-budget pre-check for fallback entries (never for the primary tier).
      if (level > 0 && tier.max_context_hint && estimatedTokens > Number(tier.max_context_hint) * 0.9) {
        const reason = `skipped ${label}: estimated context exceeds ${tier.max_context_hint} (estimated ${estimatedTokens} tokens)`;
        fallbackReasons.push(reason);
        attempts.push({
          level,
          name: label,
          model: formatModelSpec(tier.model, tier.variant),
          skipped: true,
          reason: `estimated context exceeds ${tier.max_context_hint}`,
        });
        if (taskId) {
          stateStore.markAttemptEnd(taskId, {
            tier_id: tierId,
            level,
            name: label,
            phase: mode,
            model: formatModelSpec(tier.model, tier.variant),
            ok: false,
            skipped: true,
            reason: `estimated context exceeds ${tier.max_context_hint}`,
            fallback_reasons: fallbackReasons,
          });
        }
        continue;
      }

      let variant = tier.variant;
      let variantRetried = false;

      for (let tryIdx = 0; tryIdx < 2; tryIdx++) {
        const spec = formatModelSpec(tier.model, variant);
        const args = buildRunArgs(mode, spec, server, prompt, sessionId);
        const timeoutSec = Number(tier.timeout_sec) > 0 ? Number(tier.timeout_sec) : 600;
        if (taskId) {
          stateStore.markAttemptStart(taskId, {
            tier_id: tierId,
            level,
            name: label,
            phase: mode,
            model: spec,
          });
        }
        const res = await runSingleOpenCodeCall({ args, workspaceDir, timeoutSec });
        const parsed = parseOpenCodeJsonOutput(res.stdout);
        const parsedError = parsed.errors.length > 0
          ? parsed.errors.join(' | ')
          : res.timedOut
            ? `Process timed out after ${timeoutSec}s`
            : '';
        const ok = res.exitCode === 0 && !res.timedOut && parsed.errors.length === 0;
        // Never feed raw reasoning events into classification reasons either:
        // JSON stdout contributes only stripped visible text (error events are
        // already captured in parsedError); plain stdout has think tags removed.
        const safeStdout = parsed.isJson ? parsed.text : stripThinkingTags(res.stdout);
        const safeStderr = stripThinkingTags(res.stderr);
        const classification = ok
          ? { shouldFallback: false, category: 'none', reason: 'exit code 0' }
          : classifyError(res.timedOut ? 124 : res.exitCode, parsedError, safeStderr, safeStdout);

        attempts.push({
          level,
          name: label,
          model: spec,
          args,
          exit_code: res.exitCode,
          timed_out: res.timedOut,
          duration_ms: res.durationMs,
          ok,
          classification: classification.category,
          reason: classification.reason,
          session_id: parsed.sessionID,
          text_length: parsed.text.length,
          tokens: parsed.tokens,
          stdout: res.stdout,
          stderr: res.stderr,
        });

        if (taskId) {
          stateStore.markAttemptEnd(taskId, {
            tier_id: tierId,
            level,
            name: label,
            phase: mode,
            model: spec,
            ok,
            skipped: false,
            classification: classification.category,
            reason: classification.reason,
            duration_ms: res.durationMs,
            exit_code: res.exitCode,
            timed_out: res.timedOut,
            tokens: parsed.tokens,
            fallback_reasons: fallbackReasons,
          });
        }

        if (ok) {
          return {
            ok: true,
            tier,
            tierLabel: label,
            level,
            spec,
            result: res,
            parsed,
            attempts,
            fallbackReasons,
            estimatedTokens,
          };
        }

        if (
          isFreeTier(tier) &&
          isFreeTierLimitError(
            [parsedError, parsed.errorText || '', safeStderr, safeStdout].join('\n'),
          )
        ) {
          writeFreeTierCooldown(cooldownLogDir, {
            now: nowFn(),
            retryAfterMs: parsed.retryAfterMs,
            reason: parsedError || `free tier limit error on ${spec}`,
          });
        }

        lastFailure = {
          level,
          tier,
          tierLabel: label,
          spec,
          result: res,
          parsed,
          parsedError,
          classification,
        };

        // L2 coding timeout: query progress (2-min read-only check-in) and hand back to L0
        // instead of blindly cascading to fallback tiers.
        if (res.timedOut && progressCheckOnTimeout) {
          const checkTimeoutSec =
            Number(progressCheckTimeoutSec) > 0
              ? Number(progressCheckTimeoutSec)
              : DEFAULT_CODER.progress_check_timeout_sec;
          const capturedSessionId = parsed.sessionID || (typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null);
          let timeoutCheck;
          if (capturedSessionId) {
            const checkPrompt = buildProgressCheckPrompt({ timeoutSec, workspaceDir });
            const checkArgs = buildRunArgs('explore', spec, server, checkPrompt, capturedSessionId);
            const checkRes = await runSingleOpenCodeCall({
              args: checkArgs,
              workspaceDir,
              timeoutSec: checkTimeoutSec,
            });
            const parsedCheck = parseOpenCodeJsonOutput(checkRes.stdout);
            const checkOk = checkRes.exitCode === 0 && !checkRes.timedOut && parsedCheck.errors.length === 0;
            const checkError = checkOk
              ? null
              : checkRes.timedOut
                ? `Progress check timed out after ${checkTimeoutSec}s`
                : parsedCheck.errorText || firstLine(stripThinkingTags(checkRes.stderr)) || `exit code ${checkRes.exitCode}`;
            attempts.push({
              level,
              name: `${label}_progress_check`,
              phase: 'progress_check',
              model: spec,
              args: checkArgs,
              exit_code: checkRes.exitCode,
              timed_out: checkRes.timedOut,
              duration_ms: checkRes.durationMs,
              ok: checkOk,
              classification: checkOk ? 'none' : (checkRes.timedOut ? 'timeout' : 'progress_check_failed'),
              reason: checkOk ? 'progress reported' : checkError,
              session_id: parsedCheck.sessionID || capturedSessionId,
              text_length: parsedCheck.text.length,
              tokens: parsedCheck.tokens,
              stdout: checkRes.stdout,
              stderr: checkRes.stderr,
            });
            timeoutCheck = {
              attempted: true,
              ok: checkOk,
              timed_out: Boolean(checkRes.timedOut),
              timeout_sec: checkTimeoutSec,
              duration_ms: checkRes.durationMs,
              session_id: parsedCheck.sessionID || capturedSessionId,
              model_used: spec,
              report: checkOk ? parsedCheck.text.trim() : null,
              error: checkError,
            };
          } else {
            timeoutCheck = {
              attempted: false,
              ok: false,
              timed_out: false,
              timeout_sec: checkTimeoutSec,
              duration_ms: 0,
              session_id: null,
              model_used: spec,
              report: null,
              error: 'No session_id captured before timeout; unable to query L2 progress.',
            };
          }
          return {
            ok: false,
            failure: lastFailure,
            attempts,
            fallbackReasons,
            estimatedTokens,
            stoppedEarly: true,
            stoppedOnTimeout: true,
            timeoutCheck,
            timeoutSec,
          };
        }

        // Variant unavailable: retry the same model once without the #variant suffix.
        if (classification.category === 'variant_unavailable' && tier.variant && !variantRetried) {
          variantRetried = true;
          variant = '';
          fallbackReasons.push(`variant_unavailable on ${spec}; retrying ${tier.model} without #variant`);
          continue;
        }

        if (classification.shouldFallback) {
          fallbackReasons.push(`${classification.category} on ${spec}: ${classification.reason}`);
          break; // move to next fallback tier
        }

        // Non-fallback error: stop immediately instead of burning other tiers.
        return {
          ok: false,
          failure: lastFailure,
          attempts,
          fallbackReasons,
          estimatedTokens,
          stoppedEarly: true,
        };
      }
    }

    return { ok: false, failure: lastFailure, attempts, fallbackReasons, estimatedTokens, stoppedEarly: false };
  }

  function buildFailureSummary(failure, fallbackReasons) {
    if (!failure) {
      const extra = fallbackReasons && fallbackReasons.length > 0 ? ` (${fallbackReasons.join('; ')})` : '';
      return `No model tier could be executed${extra}.`;
    }
    const { parsedError, parsed, result, spec, classification } = failure;
    const errText =
      stripThinkingTags(parsedError || '') ||
      parsed?.errors?.map((e) => stripThinkingTags(e)).join(' | ') ||
      stripThinkingTags(String(result?.stderr || '')).trim() ||
      String(parsed?.text || '').trim() ||
      `exit code ${result?.exitCode ?? '?'}`;
    const trimmed = errText.length > 800 ? `${errText.slice(0, 797)}...` : errText;
    return `OpenCode execution failed (${spec || 'unknown model'}): [${classification?.category || 'error'}] ${trimmed}`;
  }

  // -------------------------------------------------------------------------
  // Tool 1: route_explore
  // -------------------------------------------------------------------------
  async function routeExplore(input = {}) {
    const startedAt = nowFn();
    const cfg = getConfig();
    const workspaceDir = resolveWorkspace(input.workspace_dir);
    const question = String(input.question ?? '').trim();
    if (!question) {
      return {
        status: 'failed',
        model_used: null,
        fallback_level: 0,
        fallback_reasons: [],
        summary: 'question is required',
        session_id: null,
        log_path: null,
        duration_ms: 0,
      };
    }

    const dispatch = beginDispatch();
    try {
      const targetPaths = normalizeStringList(input.target_paths);
      const profileOverride = typeof input.profile === 'string' && input.profile.trim() ? input.profile.trim() : null;
      const tiers = tierList(cfg, 'explore', profileOverride);
      const primaryTier = tiers[0] || cfg.explore;
    const requestedMax = Number(input.max_chars);
    const maxChars = Math.min(
      Number.isFinite(requestedMax) && requestedMax > 0 ? Math.floor(requestedMax) : cfg.max_output_chars,
      cfg.max_output_chars,
    );
    const prompt = buildExplorePrompt({ workspaceDir, question, targetPaths });
    const task = stateStore.startTask({
      tool: 'route_explore',
      input: { question },
      workspace_dir: workspaceDir,
      initial_tier: 'L1',
      initial_model: formatModelSpec(primaryTier.model, primaryTier.variant),
      target_paths: targetPaths,
      log_dir: cfg.log_dir,
    });
    const server = await detectServerNow(cfg);
    const seq = await runTierSequence({
      tiers,
      prompt,
      mode: 'explore',
      workspaceDir,
      server,
      cfg,
      taskId: task.id,
    });
    const durationMs = Math.max(0, nowFn() - startedAt);

    const status = seq.ok ? 'ok' : 'failed';
    const modelUsed = seq.ok ? seq.spec : (seq.failure?.spec ?? null);
    const fallbackLevel = seq.ok ? seq.level : (seq.failure?.level ?? 0);
    const summaryText = seq.ok ? seq.parsed.text.trim() : buildFailureSummary(seq.failure, seq.fallbackReasons);
    const sessionId = seq.ok ? seq.parsed.sessionID : null;
    const lastAttempt = [...seq.attempts].reverse().find((a) => !a.skipped);

    const logPath = writeFullLog(cfg.log_dir, 'route_explore', {
      duration_ms: durationMs,
      metadata: {
        task_id: task.id,
        workspace_dir: workspaceDir,
        question,
        profile: profileOverride,
        target_paths: targetPaths,
        max_chars: maxChars,
        server,
        estimated_prompt_tokens: seq.estimatedTokens,
        status,
        model_used: modelUsed,
        fallback_level: fallbackLevel,
        fallback_reasons: seq.fallbackReasons,
        session_id: sessionId,
      },
      request: prompt,
      attempts: seq.attempts,
      stdout: lastAttempt?.stdout,
      stderr: lastAttempt?.stderr,
    });
    const summary = truncateOutput(summaryText, maxChars, logPath);
    const timedOut = Boolean(!seq.ok && seq.failure?.result?.timedOut);

    stateStore.finishTask(task.id, {
      status,
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      fallback_reasons: seq.fallbackReasons,
      summary,
      log_path: logPath,
      duration_ms: durationMs,
      timed_out: timedOut,
    });

    lastCall = {
      tool: 'route_explore',
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      duration_ms: durationMs,
      log_path: logPath,
      timestamp: timestamp(),
    };

    return {
      status,
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      fallback_reasons: seq.fallbackReasons,
      summary,
      session_id: sessionId,
      timed_out: timedOut,
      log_path: logPath,
      duration_ms: durationMs,
      concurrency_mode: dispatch.mode,
      active_concurrency: dispatch.active,
    };
    } finally {
      dispatch.release();
    }
  }

  // -------------------------------------------------------------------------
  // Tool 2: route_implement
  // -------------------------------------------------------------------------
  async function routeImplement(input = {}) {
    const startedAt = nowFn();
    const cfg = getConfig();
    const workspaceDir = resolveWorkspace(input.workspace_dir);
    const spec = String(input.spec ?? '').trim();
    const sessionId = typeof input.session_id === 'string' && input.session_id.trim() ? input.session_id.trim() : null;
    const rawTimeoutSec = input.timeout_sec;
    const timeoutSecOverride =
      rawTimeoutSec !== undefined && rawTimeoutSec !== null && rawTimeoutSec !== '' && Number.isFinite(Number(rawTimeoutSec)) && Number(rawTimeoutSec) > 0
        ? Number(rawTimeoutSec)
        : null;
    const allowedFiles = normalizeStringList(input.allowed_files);
    const verifyCommand = typeof input.verify_command === 'string' ? input.verify_command.trim() : '';
    const profileOverride = typeof input.profile === 'string' && input.profile.trim() ? input.profile.trim() : null;
    const reviewAfterVerify = Boolean(input.review_after_verify);

    if (!spec && !sessionId) {
      return {
        status: 'failed',
        model_used: null,
        fallback_level: 0,
        fallback_reasons: [],
        modified_files: [],
        git_diff_stat: '',
        summary: 'spec or session_id is required',
        verify_exit_code: null,
        verify_errors: '',
        log_path: null,
        duration_ms: 0,
      };
    }

    const dispatch = beginDispatch();
    try {
    const tiers = tierList(cfg, 'implement', profileOverride, timeoutSecOverride);
    const primaryTier = tiers[0] || cfg.coder;
    const maxFixRounds = clampPositiveInt(cfg.coder.max_fix_rounds, 2);
    const progressCheckTimeoutSec = clampPositiveInt(
      cfg.coder.progress_check_timeout_sec,
      DEFAULT_CODER.progress_check_timeout_sec,
    );
    const prompt = sessionId
      ? buildContinuePrompt({
          workspaceDir,
          spec,
          allowedFiles,
          verifyCommand,
          maxFixRounds,
        })
      : buildImplementPrompt({
          workspaceDir,
          spec,
          allowedFiles,
          verifyCommand,
          maxFixRounds,
        });
    const task = stateStore.startTask({
      tool: 'route_implement',
      input: { spec: spec || `[continue session ${sessionId}]` },
      workspace_dir: workspaceDir,
      initial_tier: 'L2',
      initial_model: formatModelSpec(primaryTier.model, primaryTier.variant),
      allowed_files: allowedFiles,
      verify_command: verifyCommand || null,
      log_dir: cfg.log_dir,
    });
    const server = await detectServerNow(cfg);

    let seq;
    let status = 'failed';
    let modifiedFiles = [];
    let gitDiffStat = '';
    let verifyExitCode = null;
    let verifyErrors = '';
    let gitStatusRaw = '(not run)';
    let gitDiffRaw = '(not run)';
    let verifyStdout = '';
    let verifyStderr = '';
    let verifyDurationMs = null;

    await writeSemaphore.run(async () => {
      seq = await runTierSequence({
        tiers,
        prompt,
        mode: 'implement',
        workspaceDir,
        server,
        cfg,
        taskId: task.id,
        sessionId,
        progressCheckOnTimeout: true,
        progressCheckTimeoutSec,
      });

      status = seq.ok ? 'ok' : (seq.stoppedOnTimeout ? 'timed_out' : 'failed');

      const gitStatus = await execCommandImpl('git status --short', {
        cwd: workspaceDir,
        timeoutSec: 15,
        env: {},
      });
      gitStatusRaw = [
        gitStatus.stdout || '',
        gitStatus.stderr ? `[stderr]\n${gitStatus.stderr}` : '',
        `[exit_code] ${gitStatus.exitCode}`,
      ].filter(Boolean).join('\n');
      if (gitStatus.exitCode === 0) {
        modifiedFiles = parseGitStatusShort(gitStatus.stdout);
      }

      const gitDiff = await execCommandImpl('git diff --stat', {
        cwd: workspaceDir,
        timeoutSec: 15,
        env: {},
      });
      gitDiffRaw = [
        gitDiff.stdout || '',
        gitDiff.stderr ? `[stderr]\n${gitDiff.stderr}` : '',
        `[exit_code] ${gitDiff.exitCode}`,
      ].filter(Boolean).join('\n');
      if (gitDiff.exitCode === 0) {
        gitDiffStat = String(gitDiff.stdout || '').trim();
      }

      if (verifyCommand && !seq.stoppedOnTimeout) {
        const verifyTimeout = clampPositiveInt(cfg.verify?.timeout_sec, DEFAULT_VERIFY.timeout_sec);
        const vres = await execCommandImpl(verifyCommand, {
          cwd: workspaceDir,
          timeoutSec: verifyTimeout,
          env: {},
        });
        verifyExitCode = vres.timedOut ? 124 : vres.exitCode;
        verifyStdout = vres.stdout || '';
        verifyStderr = vres.stderr || '';
        verifyDurationMs = vres.durationMs ?? null;
        if (verifyExitCode !== 0) {
          if (seq.ok) status = 'verify_failed';
          verifyErrors = extractVerifyErrors(verifyStdout, verifyStderr, 800);
          if (vres.timedOut) {
            const timeoutLine = `verify command timed out after ${verifyTimeout}s`;
            verifyErrors = verifyErrors
              ? (verifyErrors.toLowerCase().includes('timed out') ? verifyErrors : `${verifyErrors}\n${timeoutLine}`)
              : timeoutLine;
          }
        }
      }
    });

    const modelUsed = seq.ok ? seq.spec : (seq.failure?.spec ?? null);
    const fallbackLevel = seq.ok ? seq.level : (seq.failure?.level ?? 0);
    let summaryText;
    if (seq.ok) {
      summaryText = seq.parsed.text.trim();
    } else if (seq.stoppedOnTimeout) {
      const check = seq.timeoutCheck || {};
      const sid = check.session_id || null;
      const lines = [`L2 timed out after ${seq.timeoutSec}s${sid ? ` (session_id: ${sid})` : ''}.`];
      if (check.ok && check.report) {
        lines.push('', '## L2 Progress Report', check.report);
      } else {
        lines.push('', `Progress check failed: ${check.error || 'unavailable'}.`);
      }
      if (sid) {
        lines.push(
          '',
          `[L0 Decision Required] Continue this session via route_implement(session_id="${sid}", timeout_sec=...) with optional follow-up spec, or stop/take over.`,
        );
      } else {
        lines.push(
          '',
          '[L0 Decision Required] Inspect modified_files and log_path to decide whether to re-dispatch or take over.',
        );
      }
      summaryText = lines.join('\n');
    } else {
      summaryText = buildFailureSummary(seq.failure, seq.fallbackReasons);
    }

    let reviewResult = null;
    if (reviewAfterVerify && status === 'ok') {
      reviewResult = await routeReview({
        mode: 'diff_review',
        content: spec || `[continue session ${sessionId}]`,
        workspace_dir: workspaceDir,
        target_paths: modifiedFiles.length > 0 ? modifiedFiles : allowedFiles,
        strictness: 'adversarial',
        parent_task_id: task.id,
      });
    }

    const durationMs = Math.max(0, nowFn() - startedAt);
    const lastAttempt = [...seq.attempts].reverse().find((a) => !a.skipped);
    const extraSections = [
      `## git status --short\n${gitStatusRaw}`,
      `## git diff --stat\n${gitDiffRaw}`,
    ];
    if (seq.stoppedOnTimeout && seq.timeoutCheck) {
      extraSections.push(`## L2 timeout progress_check\n${JSON.stringify(seq.timeoutCheck, null, 2)}`);
    }
    if (verifyCommand) {
      extraSections.push(
        `## verify command: ${verifyCommand}\nexit_code: ${verifyExitCode}\nduration_ms: ${verifyDurationMs}\n--- stdout ---\n${verifyStdout}\n--- stderr ---\n${verifyStderr}`,
      );
    } else {
      extraSections.push('## verify command\n(none)');
    }
    if (reviewResult) {
      extraSections.push(`## L3 Critic review_after_verify\n${JSON.stringify(reviewResult, null, 2)}`);
    }

    const logPath = writeFullLog(cfg.log_dir, 'route_implement', {
      duration_ms: durationMs,
      metadata: {
        task_id: task.id,
        workspace_dir: workspaceDir,
        spec,
        session_id: sessionId || seq.timeoutCheck?.session_id || (seq.ok ? seq.parsed?.sessionID : seq.failure?.parsed?.sessionID) || null,
        timeout_sec_override: timeoutSecOverride,
        profile: profileOverride,
        allowed_files: allowedFiles,
        verify_command: verifyCommand || null,
        review_after_verify: reviewAfterVerify,
        server,
        estimated_prompt_tokens: seq.estimatedTokens,
        status,
        timed_out: Boolean(!seq.ok && seq.failure?.result?.timedOut),
        progress_check: seq.timeoutCheck || null,
        model_used: modelUsed,
        fallback_level: fallbackLevel,
        fallback_reasons: seq.fallbackReasons,
        modified_files: modifiedFiles,
        verify_exit_code: verifyExitCode,
        verify_duration_ms: verifyDurationMs,
        review_verdict: reviewResult?.verdict ?? null,
      },
      request: prompt,
      attempts: seq.attempts,
      extra: extraSections.join('\n\n'),
      stdout: lastAttempt?.stdout,
      stderr: lastAttempt?.stderr,
    });

    const summary = truncateOutput(summaryText, cfg.max_output_chars, logPath);

    stateStore.finishTask(task.id, {
      status,
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      fallback_reasons: seq.fallbackReasons,
      modified_files: modifiedFiles,
      git_diff_stat: gitDiffStat,
      verify_exit_code: verifyExitCode,
      verify_errors: verifyErrors,
      summary,
      log_path: logPath,
      duration_ms: durationMs,
      timed_out: Boolean(!seq.ok && seq.failure?.result?.timedOut),
      verdict: reviewResult?.verdict ?? null,
      review: reviewResult,
    });

    lastCall = {
      tool: 'route_implement',
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      duration_ms: durationMs,
      log_path: logPath,
      timestamp: timestamp(),
    };

    const output = {
      status,
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      fallback_reasons: seq.fallbackReasons,
      modified_files: modifiedFiles,
      git_diff_stat: gitDiffStat,
      summary,
      verify_exit_code: verifyExitCode,
      verify_errors: verifyErrors,
      log_path: logPath,
      duration_ms: durationMs,
    };
    if (seq.stoppedOnTimeout) {
      output.timed_out = true;
      output.session_id = seq.timeoutCheck?.session_id ?? null;
      output.progress_check = seq.timeoutCheck;
    }
    if (reviewResult) {
      output.review = reviewResult;
    }
    return output;
    } finally {
      dispatch.release();
    }
  }

  // -------------------------------------------------------------------------
  // Tool 3: route_verify
  // -------------------------------------------------------------------------
  async function routeVerify(input = {}) {
    const startedAt = nowFn();
    const cfg = getConfig();
    const workspaceDir = resolveWorkspace(input.workspace_dir);
    const commandOrGoal = String(input.command_or_goal ?? '').trim();
    if (!commandOrGoal) {
      return {
        status: 'failed',
        source: 'none',
        model_used: null,
        fallback_level: 0,
        fallback_reasons: [],
        exit_code: null,
        escalated: false,
        summary: 'command_or_goal is required',
        log_path: null,
        duration_ms: 0,
      };
    }

    const server = await detectServerNow(cfg);
    const commandLike = looksLikeShellCommand(commandOrGoal);
    const verifyTimeoutSec = clampPositiveInt(cfg.verify?.timeout_sec, DEFAULT_VERIFY.timeout_sec);
    const maxFixRounds = clampPositiveInt(cfg.coder.max_fix_rounds, 2);

    const task = stateStore.startTask({
      tool: 'route_verify',
      input: { command_or_goal: commandOrGoal },
      workspace_dir: workspaceDir,
      initial_tier: commandLike ? 'shell' : 'L1',
      initial_model: commandLike ? 'Direct Shell' : formatModelSpec(cfg.explore.model, cfg.explore.variant),
      verify_command: commandLike ? commandOrGoal : null,
      log_dir: cfg.log_dir,
    });

    let direct = null;
    let exitCode = null;

    if (commandLike) {
      direct = await execCommandImpl(commandOrGoal, {
        cwd: workspaceDir,
        timeoutSec: verifyTimeoutSec,
        env: {},
      });
      exitCode = direct.timedOut ? 124 : direct.exitCode;

      if (!direct.timedOut && direct.exitCode === 0) {
        // Fast path: shell command passed, zero model tokens spent.
        const durationMs = Math.max(0, nowFn() - startedAt);
        const logPath = writeFullLog(cfg.log_dir, 'route_verify', {
          duration_ms: durationMs,
          metadata: {
            task_id: task.id,
            workspace_dir: workspaceDir,
            command_or_goal: commandOrGoal,
            mode: 'direct-shell',
            exit_code: 0,
            server,
            model_used: null,
          },
          request: commandOrGoal,
          extra: `## direct command\ncommand: ${commandOrGoal}\nexit_code: 0\nduration_ms: ${direct.durationMs}\n--- stdout ---\n${direct.stdout || ''}\n--- stderr ---\n${direct.stderr || ''}`,
          stdout: direct.stdout || '',
          stderr: direct.stderr || '',
        });
        const summary = truncateOutput(
          `Verification passed (exit 0) in ${formatDuration(direct.durationMs)}: ${commandOrGoal}`,
          cfg.max_output_chars,
          logPath,
        );
        stateStore.finishTask(task.id, {
          status: 'passed',
          source: 'shell',
          model_used: null,
          fallback_level: 0,
          fallback_reasons: [],
          verify_exit_code: 0,
          escalated: false,
          summary,
          log_path: logPath,
          duration_ms: durationMs,
        });
        lastCall = {
          tool: 'route_verify',
          model_used: null,
          fallback_level: 0,
          duration_ms: durationMs,
          log_path: logPath,
          timestamp: timestamp(),
        };
        return {
          status: 'passed',
          source: 'shell',
          model_used: null,
          fallback_level: 0,
          fallback_reasons: [],
          exit_code: 0,
          escalated: false,
          summary,
          log_path: logPath,
          duration_ms: durationMs,
        };
      }
    }

    const dispatch = beginDispatch();
    try {
    // L1: explore tier compresses logs / assesses the goal.
    const evidenceBlock = buildVerifyEvidence({ commandLike, commandOrGoal, exitCode, direct });
    const explorePrompt = buildExploreAnalysisPrompt({ workspaceDir, evidenceBlock });
    const exploreSeq = await runTierSequence({
      tiers: tierList(cfg, 'explore'),
      prompt: explorePrompt,
      mode: 'explore',
      workspaceDir,
      server,
      cfg,
      taskId: task.id,
    });

    const combinedAttempts = [...exploreSeq.attempts];
    const fallbackReasons = [...exploreSeq.fallbackReasons];
    let finalPrompt = explorePrompt;

    let status = 'failed';
    let source = 'explore';
    let modelUsed = exploreSeq.ok ? exploreSeq.spec : null;
    let fallbackLevel = exploreSeq.ok ? exploreSeq.level : 0;
    let finalText = '';
    let escalated = false;

    const l1Text = exploreSeq.ok ? exploreSeq.parsed.text.trim() : '';
    const needsDeepDiagnosis = exploreSeq.ok && /\bNEEDS_DEEP_DIAGNOSIS\b/i.test(l1Text);

    if (exploreSeq.ok && l1Text && !needsDeepDiagnosis) {
      status = 'diagnosed';
      finalText = l1Text;
    } else {
      // L2 escalation: explore failed, returned nothing, or requested deep diagnosis.
      escalated = true;
      source = 'coder';
      const l1Context = l1Text || buildFailureSummary(exploreSeq.failure, exploreSeq.fallbackReasons);
      const coderPrompt = buildCoderEscalationPrompt({
        workspaceDir,
        evidenceBlock,
        commandLike,
        commandOrGoal,
        l1Text: l1Context,
        maxFixRounds,
      });
      finalPrompt = coderPrompt;
      const coderSeq = await runTierSequence({
        tiers: tierList(cfg, 'implement'),
        prompt: coderPrompt,
        mode: 'implement',
        workspaceDir,
        server,
        cfg,
        taskId: task.id,
      });
      combinedAttempts.push(...coderSeq.attempts);
      fallbackReasons.push(...coderSeq.fallbackReasons);

      if (coderSeq.ok) {
        status = 'diagnosed';
        modelUsed = coderSeq.spec;
        fallbackLevel = coderSeq.level;
        finalText = coderSeq.parsed.text.trim() || l1Text || 'Escalation finished but the model returned no summary.';
      } else {
        status = 'failed';
        modelUsed = coderSeq.failure?.spec ?? null;
        fallbackLevel = coderSeq.failure?.level ?? 0;
        finalText = buildFailureSummary(coderSeq.failure, coderSeq.fallbackReasons);
      }
    }

    const durationMs = Math.max(0, nowFn() - startedAt);
    const lastAttempt = [...combinedAttempts].reverse().find((a) => !a.skipped);
    const extraDirect = commandLike
      ? [
          '## direct shell run',
          `command: ${commandOrGoal}`,
          `exit_code: ${exitCode}`,
          `timed_out: ${Boolean(direct?.timedOut)}`,
          `duration_ms: ${direct?.durationMs}`,
          `--- stdout ---\n${direct?.stdout || ''}`,
          `--- stderr ---\n${direct?.stderr || ''}`,
        ].join('\n')
      : '## direct shell run\n(not a shell command; interpreted as a verification goal)';

    const logPath = writeFullLog(cfg.log_dir, 'route_verify', {
      duration_ms: durationMs,
      metadata: {
        task_id: task.id,
        workspace_dir: workspaceDir,
        command_or_goal: commandOrGoal,
        command_like: commandLike,
        direct_exit_code: exitCode,
        direct_timed_out: Boolean(direct?.timedOut),
        direct_duration_ms: direct?.durationMs ?? null,
        server,
        status,
        source,
        escalated,
        model_used: modelUsed,
        fallback_level: fallbackLevel,
        fallback_reasons: fallbackReasons,
        l1_ok: exploreSeq.ok,
        l1_model: exploreSeq.ok ? exploreSeq.spec : null,
        l1_fallback_level: exploreSeq.ok ? exploreSeq.level : null,
      },
      request: finalPrompt,
      attempts: combinedAttempts,
      extra: extraDirect,
      stdout: lastAttempt?.stdout,
      stderr: lastAttempt?.stderr,
    });

    const summary = truncateOutput(
      finalText || (status === 'failed' ? 'Verification analysis failed.' : ''),
      cfg.max_output_chars,
      logPath,
    );

    stateStore.finishTask(task.id, {
      status,
      source,
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      fallback_reasons: fallbackReasons,
      verify_exit_code: exitCode,
      escalated,
      summary,
      log_path: logPath,
      duration_ms: durationMs,
    });

    lastCall = {
      tool: 'route_verify',
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      duration_ms: durationMs,
      log_path: logPath,
      timestamp: timestamp(),
    };

    return {
      status,
      source,
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      fallback_reasons: fallbackReasons,
      exit_code: exitCode,
      escalated,
      summary,
      log_path: logPath,
      duration_ms: durationMs,
      concurrency_mode: dispatch.mode,
      active_concurrency: dispatch.active,
    };
    } finally {
      dispatch.release();
    }
  }

  // -------------------------------------------------------------------------
  // Tool 4: route_review (L3 Critic — Heterogeneous Adversarial Reviewer)
  // -------------------------------------------------------------------------
  async function routeReview(input = {}) {
    const startedAt = nowFn();
    const cfg = getConfig();
    const workspaceDir = resolveWorkspace(input.workspace_dir);
    const mode = typeof input.mode === 'string' ? input.mode.trim() : '';
    const content = String(input.content ?? '').trim();
    const validModes = new Set(['spec_review', 'diff_review', 'doc_review']);

    if (!validModes.has(mode)) {
      return {
        status: 'failed',
        verdict: 'BLOCK',
        model_used: null,
        fallback_level: 0,
        fallback_reasons: [],
        blocking_issues: [],
        blind_spots: [],
        alternative_approach: null,
        summary: 'mode must be one of: spec_review, diff_review, doc_review',
        log_path: null,
        raw_log_path: null,
        duration_ms: 0,
      };
    }
    if (!content) {
      return {
        status: 'failed',
        verdict: 'BLOCK',
        model_used: null,
        fallback_level: 0,
        fallback_reasons: [],
        blocking_issues: [],
        blind_spots: [],
        alternative_approach: null,
        summary: 'content is required',
        log_path: null,
        raw_log_path: null,
        duration_ms: 0,
      };
    }

    const targetPaths = normalizeStringList(input.target_paths);
    const focusAreas = normalizeStringList(input.focus_areas);
    const strictness = input.strictness === 'normal' ? 'normal' : 'adversarial';
    const diffRef = typeof input.diff_ref === 'string' ? input.diff_ref.trim() : '';
    const parentTaskId = typeof input.parent_task_id === 'string' && input.parent_task_id.trim()
      ? input.parent_task_id.trim()
      : null;

    let diffText = '';
    if (mode === 'diff_review') {
      const safeRef = diffRef && /^[a-zA-Z0-9._/^~:-]+$/.test(diffRef) ? diffRef : '';
      const diffCmd = safeRef ? `git diff ${safeRef}` : 'git diff HEAD';
      const diffRes = await execCommandImpl(diffCmd, {
        cwd: workspaceDir,
        timeoutSec: 20,
        env: {},
      });
      if (diffRes.exitCode === 0 && diffRes.stdout) {
        diffText = diffRes.stdout;
      } else if (!safeRef) {
        const fallbackDiff = await execCommandImpl('git diff', {
          cwd: workspaceDir,
          timeoutSec: 20,
          env: {},
        });
        if (fallbackDiff.exitCode === 0) diffText = fallbackDiff.stdout || '';
      }
    }

    const tiers = tierList(cfg, 'critic');
    const primaryTier = tiers[0] || cfg.critic;

    const task = stateStore.startTask({
      tool: 'route_review',
      input: { mode, content },
      workspace_dir: workspaceDir,
      initial_tier: 'L3',
      initial_model: formatModelSpec(primaryTier.model, primaryTier.variant),
      target_paths: targetPaths,
      parent_task_id: parentTaskId,
      review_mode: mode,
      log_dir: cfg.log_dir,
    });

    const server = await detectServerNow(cfg);
    const dispatch = beginDispatch();
    try {

    // L4 Review Scout (Muse Ember): on-demand heterogeneous read-only evidence pack
    // before L3 Critic on large diffs / multi-file reviews / long specs.
    const scoutCfg = cfg.review_scout || DEFAULT_REVIEW_SCOUT;
    const autoTriggerScout =
      scoutCfg.enabled !== false &&
      (diffText.length >= scoutCfg.auto_trigger_diff_chars ||
        content.length >= scoutCfg.auto_trigger_content_chars ||
        targetPaths.length >= scoutCfg.auto_trigger_min_files);
    const shouldUseScout =
      typeof input.use_scout === 'boolean' ? input.use_scout : autoTriggerScout;

    let scoutEvidence = '';
    let scoutMeta = null;
    const scoutAttempts = [];
    if (shouldUseScout) {
      const scoutStartedAt = nowFn();
      const scoutPrompt = buildReviewScoutPrompt({
        workspaceDir,
        mode,
        content,
        targetPaths,
        focusAreas,
        diffText,
      });
      const scoutSeq = await runTierSequence({
        tiers: tierList(cfg, 'review_scout'),
        prompt: scoutPrompt,
        mode: 'review_scout',
        workspaceDir,
        server,
        cfg,
        taskId: task.id,
      });
      scoutAttempts.push(...scoutSeq.attempts);
      const scoutText = scoutSeq.ok ? scoutSeq.parsed.text.trim() : '';
      const scoutOk = Boolean(scoutSeq.ok && scoutText);
      if (scoutOk) {
        scoutEvidence = scoutText;
      }
      scoutMeta = {
        triggered: true,
        ok: scoutOk,
        model_used: scoutSeq.ok ? scoutSeq.spec : (scoutSeq.failure?.spec ?? null),
        fallback_level: scoutSeq.ok ? scoutSeq.level : (scoutSeq.failure?.level ?? 0),
        fallback_reasons: scoutSeq.fallbackReasons,
        timed_out: Boolean(!scoutSeq.ok && scoutSeq.failure?.result?.timedOut),
        duration_ms: Math.max(0, nowFn() - scoutStartedAt),
        error: scoutOk ? null : buildFailureSummary(scoutSeq.failure, scoutSeq.fallbackReasons),
      };
    }

    const prompt = buildReviewPrompt({
      workspaceDir,
      mode,
      content,
      targetPaths,
      focusAreas,
      strictness,
      diffText,
      scoutEvidence,
    });

    const seq = await runTierSequence({
      tiers,
      prompt,
      mode: 'review',
      workspaceDir,
      server,
      cfg,
      taskId: task.id,
    });

    const combinedAttempts = [...scoutAttempts, ...seq.attempts];
    const durationMs = Math.max(0, nowFn() - startedAt);
    const status = seq.ok ? 'ok' : 'failed';
    const modelUsed = seq.ok ? seq.spec : (seq.failure?.spec ?? null);
    const fallbackLevel = seq.ok ? seq.level : (seq.failure?.level ?? 0);
    const rawText = seq.ok ? seq.parsed.text.trim() : buildFailureSummary(seq.failure, seq.fallbackReasons);
    const parsedReview = seq.ok
      ? parseReviewJson(rawText)
      : {
          parsed: false,
          verdict: 'BLOCK',
          blocking_issues: [],
          blind_spots: [],
          alternative_approach: null,
          summary: rawText,
        };

    const lastAttempt = [...seq.attempts].reverse().find((a) => !a.skipped);
    const extraParts = [];
    if (scoutMeta) {
      extraParts.push(`## L4 Review Scout\n${JSON.stringify(scoutMeta, null, 2)}${scoutEvidence ? `\n\n### L4 Evidence Pack\n${scoutEvidence}` : ''}`);
    }
    if (diffText) {
      extraParts.push(`## captured git diff\n${diffText}`);
    }
    const logPath = writeFullLog(cfg.log_dir, 'route_review', {
      duration_ms: durationMs,
      metadata: {
        task_id: task.id,
        parent_task_id: parentTaskId,
        workspace_dir: workspaceDir,
        mode,
        strictness,
        diff_ref: diffRef || null,
        target_paths: targetPaths,
        focus_areas: focusAreas,
        server,
        estimated_prompt_tokens: seq.estimatedTokens,
        status,
        verdict: parsedReview.verdict,
        parsed_json: parsedReview.parsed,
        model_used: modelUsed,
        fallback_level: fallbackLevel,
        fallback_reasons: seq.fallbackReasons,
        scout: scoutMeta,
      },
      request: prompt,
      attempts: combinedAttempts,
      extra: extraParts.length > 0 ? extraParts.join('\n\n') : undefined,
      stdout: lastAttempt?.stdout,
      stderr: lastAttempt?.stderr,
    });

    const summary = truncateOutput(parsedReview.summary, cfg.max_output_chars, logPath);
    const timedOut = Boolean(!seq.ok && seq.failure?.result?.timedOut);

    stateStore.finishTask(task.id, {
      status,
      verdict: parsedReview.verdict,
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      fallback_reasons: seq.fallbackReasons,
      summary,
      log_path: logPath,
      duration_ms: durationMs,
      timed_out: timedOut,
      review: {
        verdict: parsedReview.verdict,
        blocking_issues: parsedReview.blocking_issues,
        blind_spots: parsedReview.blind_spots,
        alternative_approach: parsedReview.alternative_approach,
      },
    });

    lastCall = {
      tool: 'route_review',
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      duration_ms: durationMs,
      log_path: logPath,
      timestamp: timestamp(),
    };

    const output = {
      status,
      verdict: parsedReview.verdict,
      model_used: modelUsed,
      fallback_level: fallbackLevel,
      fallback_reasons: seq.fallbackReasons,
      blocking_issues: parsedReview.blocking_issues,
      blind_spots: parsedReview.blind_spots,
      alternative_approach: parsedReview.alternative_approach,
      summary,
      parsed_json: parsedReview.parsed,
      log_path: logPath,
      raw_log_path: logPath,
      duration_ms: durationMs,
      concurrency_mode: dispatch.mode,
      active_concurrency: dispatch.active,
    };
    if (scoutMeta) {
      output.scout = { ...scoutMeta, concurrency_mode: dispatch.mode, active_concurrency: dispatch.active };
    }
    return output;
    } finally {
      dispatch.release();
    }
  }

  // -------------------------------------------------------------------------
  // Tool 5: route_swarm (Parallel Sharded Fan-out / Fan-in)
  // -------------------------------------------------------------------------
  async function routeSwarm(input = {}) {
    const startedAt = nowFn();
    const cfg = getConfig();
    const workspaceDir = resolveWorkspace(input.workspace_dir);
    const mode = typeof input.mode === 'string' ? input.mode.trim() : '';
    const sharedSop = String(input.shared_sop ?? '').trim();
    const rawTasks = Array.isArray(input.tasks) ? input.tasks : [];
    const batchId = generateTaskId('swarm');

    const profileName =
      typeof input.profile === 'string' && input.profile.trim()
        ? input.profile.trim()
        : cfg.swarm?.default_profile || 'coder';
    const isolateWorktree = mode === 'write' && Boolean(input.isolate_worktree);
    const failFast = Boolean(input.fail_fast);

    if (mode !== 'readonly' && mode !== 'write') {
      return {
        batch_id: batchId,
        status: 'error',
        error: 'mode must be "readonly" or "write"',
        mode,
        profile: profileName,
        total: rawTasks.length,
        succeeded: 0,
        failed: rawTasks.length,
        duration_ms: 0,
        results: [],
      };
    }
    if (!sharedSop) {
      return {
        batch_id: batchId,
        status: 'error',
        error: 'shared_sop is required',
        mode,
        profile: profileName,
        total: rawTasks.length,
        succeeded: 0,
        failed: rawTasks.length,
        duration_ms: 0,
        results: [],
      };
    }
    if (rawTasks.length === 0) {
      return {
        batch_id: batchId,
        status: 'error',
        error: 'tasks must be a non-empty array',
        mode,
        profile: profileName,
        total: 0,
        succeeded: 0,
        failed: 0,
        duration_ms: 0,
        results: [],
      };
    }

    const normalizedTasks = rawTasks.map((t, idx) => ({
      id: String(t?.id || `shard-${idx + 1}`).trim() || `shard-${idx + 1}`,
      target: String(t?.target ?? '').trim(),
      extra_spec: t?.extra_spec ? String(t.extra_spec) : '',
      allowed_files: normalizeStringList(t?.allowed_files),
      verify_command: typeof t?.verify_command === 'string' ? t.verify_command.trim() : '',
    }));

    for (const st of normalizedTasks) {
      if (!st.target) {
        return {
          batch_id: batchId,
          status: 'error',
          error: `Swarm task "${st.id}" is missing a non-empty target`,
          mode,
          profile: profileName,
          total: normalizedTasks.length,
          succeeded: 0,
          failed: normalizedTasks.length,
          duration_ms: 0,
          results: [],
        };
      }
    }

    if (mode === 'write' && !isolateWorktree) {
      const check = validateDisjointAllowedFiles(normalizedTasks, workspaceDir);
      if (!check.ok) {
        return {
          batch_id: batchId,
          status: 'error',
          error: check.error,
          mode,
          profile: profileName,
          total: normalizedTasks.length,
          succeeded: 0,
          failed: normalizedTasks.length,
          duration_ms: 0,
          results: [],
        };
      }
    }

    const maxAllowedConcurrency = Math.min(
      cfg.concurrency?.max_parallel_tasks || DEFAULT_CONCURRENCY.max_parallel_tasks,
      cfg.swarm?.max_concurrency || DEFAULT_SWARM.max_concurrency,
    );
    const requestedConc = Number(input.max_concurrency);
    const effectiveConcurrency = Math.max(
      1,
      Math.min(
        Number.isFinite(requestedConc) && requestedConc > 0 ? Math.floor(requestedConc) : maxAllowedConcurrency,
        maxAllowedConcurrency,
        normalizedTasks.length,
      ),
    );
    const tiers = tierList(cfg, 'swarm', profileName, null, Math.max(1, effectiveConcurrency));
    const primaryTier = tiers[0] || DEFAULT_SWARM.profiles.coder;

    const batchTask = stateStore.startTask({
      id: batchId,
      tool: 'route_swarm',
      input: { mode, shared_sop: sharedSop, tasks: normalizedTasks },
      workspace_dir: workspaceDir,
      initial_tier: 'Swarm',
      initial_model: formatModelSpec(primaryTier.model, primaryTier.variant),
      batch_id: batchId,
      swarm_mode: mode,
      swarm_profile: profileName,
      total_shards: normalizedTasks.length,
      log_dir: cfg.log_dir,
    });

    const server = await detectServerNow(cfg);
    const perShardSummaryMax = Math.max(
      240,
      Math.min(600, Math.floor(cfg.max_output_chars / Math.max(1, Math.min(normalizedTasks.length, 4)))),
    );

    const shardOutputs = new Array(normalizedTasks.length);
    const worktreePatches = new Array(normalizedTasks.length);
    let aborted = false;
    let nextIndex = 0;

    async function runOneShard(idx) {
      const shard = normalizedTasks[idx];
      if (aborted && failFast) {
        shardOutputs[idx] = {
          id: shard.id,
          status: 'skipped',
          model_used: null,
          fallback_level: 0,
          modified_files: [],
          verify_exit_code: null,
          summary: 'Skipped due to fail_fast after an earlier shard failure.',
          log_path: null,
          duration_ms: 0,
        };
        return;
      }

      const shardDispatch = beginDispatch(Math.max(1, effectiveConcurrency));
      const shardStartedAt = nowFn();
      const shardTask = stateStore.startTask({
        tool: 'route_swarm_shard',
        input: { shard_id: shard.id, target: shard.target },
        workspace_dir: workspaceDir,
        initial_tier: 'Swarm',
        initial_model: formatModelSpec(primaryTier.model, primaryTier.variant),
        allowed_files: shard.allowed_files,
        verify_command: shard.verify_command || null,
        batch_id: batchId,
        shard_id: shard.id,
        parent_task_id: batchTask.id,
        swarm_mode: mode,
        swarm_profile: profileName,
        log_dir: cfg.log_dir,
      });

      const safeShardId = shard.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || `shard_${idx}`;
      let execDir = workspaceDir;
      let worktreeDir = null;
      let patchContent = '';

      const executeBody = async () => {
        if (isolateWorktree) {
          const wtName = `opencode-wt-${batchId}-${safeShardId}-${crypto.randomBytes(3).toString('hex')}`;
          worktreeDir = path.join(os.tmpdir(), wtName);
          const addRes = await execCommandImpl(`git worktree add --detach "${worktreeDir}" HEAD`, {
            cwd: workspaceDir,
            timeoutSec: 30,
            env: {},
          });
          if (addRes.exitCode !== 0) {
            throw new Error(`Failed to create git worktree for shard "${shard.id}": ${addRes.stderr || addRes.stdout}`);
          }
          execDir = worktreeDir;
        }

        const prompt = buildSwarmShardPrompt({
          workspaceDir: execDir,
          mode,
          sharedSop,
          shard,
        });
        const runMode = mode === 'write' ? 'swarm_write' : 'swarm_readonly';
        const enableCoderProgressCheck = mode === 'write' && profileName === 'coder';
        const progressCheckTimeoutSec = clampPositiveInt(
          cfg.coder.progress_check_timeout_sec,
          DEFAULT_CODER.progress_check_timeout_sec,
        );
        const seq = await runTierSequence({
          tiers,
          prompt,
          mode: runMode,
          workspaceDir: execDir,
          server,
          cfg,
          taskId: shardTask.id,
          progressCheckOnTimeout: enableCoderProgressCheck,
          progressCheckTimeoutSec,
        });

        let status = seq.ok ? 'ok' : (seq.stoppedOnTimeout ? 'timed_out' : 'failed');
        let modifiedFiles = [];
        let gitDiffStat = '';
        let verifyExitCode = null;
        let verifyErrors = '';

        if (mode === 'write') {
          const gs = await execCommandImpl('git status --short', {
            cwd: execDir,
            timeoutSec: 15,
            env: {},
          });
          if (gs.exitCode === 0) {
            modifiedFiles = parseGitStatusShort(gs.stdout);
          }
          const gd = await execCommandImpl('git diff --stat', {
            cwd: execDir,
            timeoutSec: 15,
            env: {},
          });
          if (gd.exitCode === 0) {
            gitDiffStat = String(gd.stdout || '').trim();
          }

          if (shard.verify_command && !seq.stoppedOnTimeout) {
            const vTimeout = clampPositiveInt(cfg.verify?.timeout_sec, DEFAULT_VERIFY.timeout_sec);
            const vres = await execCommandImpl(shard.verify_command, {
              cwd: execDir,
              timeoutSec: vTimeout,
              env: {},
            });
            verifyExitCode = vres.timedOut ? 124 : vres.exitCode;
            if (verifyExitCode !== 0) {
              if (seq.ok) status = 'verify_failed';
              verifyErrors = extractVerifyErrors(vres.stdout || '', vres.stderr || '', 500);
            }
          }

          if (isolateWorktree) {
            // Stage untracked files as intent-to-add so `git diff HEAD` captures new files in the patch.
            await execCommandImpl('git add -N .', { cwd: execDir, timeoutSec: 15, env: {} });
            const patchRes = await execCommandImpl('git diff HEAD', {
              cwd: execDir,
              timeoutSec: 20,
              env: {},
            });
            if (patchRes.exitCode === 0 && patchRes.stdout) {
              patchContent = patchRes.stdout;
            }
          }
        }

        const shardDurationMs = Math.max(0, nowFn() - shardStartedAt);
        const modelUsed = seq.ok ? seq.spec : (seq.failure?.spec ?? null);
        const fallbackLevel = seq.ok ? seq.level : (seq.failure?.level ?? 0);
        let rawSummary;
        if (seq.ok) {
          rawSummary = seq.parsed.text.trim();
        } else if (seq.stoppedOnTimeout) {
          const check = seq.timeoutCheck || {};
          const sid = check.session_id || null;
          rawSummary = check.ok && check.report
            ? `Shard timed out after ${seq.timeoutSec}s${sid ? ` (session_id: ${sid})` : ''}. Progress: ${check.report}`
            : `Shard timed out after ${seq.timeoutSec}s and progress check failed: ${check.error || 'unavailable'}.`;
        } else {
          rawSummary = buildFailureSummary(seq.failure, seq.fallbackReasons);
        }
        const lastAttempt = [...seq.attempts].reverse().find((a) => !a.skipped);

        const logPath = writeFullLog(cfg.log_dir, `route_swarm_${safeShardId}`, {
          duration_ms: shardDurationMs,
          metadata: {
            batch_id: batchId,
            task_id: shardTask.id,
            shard_id: shard.id,
            mode,
            profile: profileName,
            isolate_worktree: isolateWorktree,
            workspace_dir: workspaceDir,
            exec_dir: execDir,
            target: shard.target,
            allowed_files: shard.allowed_files,
            verify_command: shard.verify_command || null,
            status,
            timed_out: Boolean(!seq.ok && seq.failure?.result?.timedOut),
            progress_check: seq.timeoutCheck || null,
            model_used: modelUsed,
            fallback_level: fallbackLevel,
            fallback_reasons: seq.fallbackReasons,
            modified_files: modifiedFiles,
            verify_exit_code: verifyExitCode,
          },
          request: prompt,
          attempts: seq.attempts,
          extra: [
            seq.stoppedOnTimeout && seq.timeoutCheck ? `## timeout progress_check\n${JSON.stringify(seq.timeoutCheck, null, 2)}` : '',
            gitDiffStat ? `## git diff --stat\n${gitDiffStat}` : '',
            verifyErrors ? `## verify_errors\n${verifyErrors}` : '',
          ]
            .filter(Boolean)
            .join('\n\n') || undefined,
          stdout: lastAttempt?.stdout,
          stderr: lastAttempt?.stderr,
        });

        const summary = truncateOutput(rawSummary, perShardSummaryMax, logPath);
        stateStore.finishTask(shardTask.id, {
          status,
          model_used: modelUsed,
          fallback_level: fallbackLevel,
          fallback_reasons: seq.fallbackReasons,
          modified_files: modifiedFiles,
          git_diff_stat: gitDiffStat,
          verify_exit_code: verifyExitCode,
          verify_errors: verifyErrors,
          summary,
          log_path: logPath,
          duration_ms: shardDurationMs,
          timed_out: Boolean(!seq.ok && seq.failure?.result?.timedOut),
        });

        if (status !== 'ok' && failFast) {
          aborted = true;
        }

        worktreePatches[idx] = {
          patch: patchContent,
          safeShardId,
          shardTaskId: shardTask.id,
        };
        const shardOutput = {
          id: shard.id,
          status,
          model_used: modelUsed,
          fallback_level: fallbackLevel,
          modified_files: modifiedFiles,
          verify_exit_code: verifyExitCode,
          summary,
          log_path: logPath,
          duration_ms: shardDurationMs,
        };
        if (seq.stoppedOnTimeout) {
          shardOutput.timed_out = true;
          shardOutput.session_id = seq.timeoutCheck?.session_id ?? null;
          shardOutput.progress_check = seq.timeoutCheck;
        }
        shardOutputs[idx] = shardOutput;
      };

      try {
        if (mode === 'write' && !isolateWorktree) {
          await writeSemaphore.run(executeBody);
        } else {
          await executeBody();
        }
      } catch (err) {
        const shardDurationMs = Math.max(0, nowFn() - shardStartedAt);
        const errMsg = err?.message || String(err);
        stateStore.finishTask(shardTask.id, {
          status: 'failed',
          summary: errMsg,
          duration_ms: shardDurationMs,
        });
        if (failFast) aborted = true;
        shardOutputs[idx] = {
          id: shard.id,
          status: 'failed',
          model_used: null,
          fallback_level: 0,
          modified_files: [],
          verify_exit_code: null,
          summary: errMsg,
          log_path: null,
          duration_ms: shardDurationMs,
        };
      } finally {
        if (worktreeDir) {
          try {
            await execCommandImpl(`git worktree remove --force "${worktreeDir}"`, {
              cwd: workspaceDir,
              timeoutSec: 20,
              env: {},
            });
          } catch {
            // ignore
          }
          try {
            fs.rmSync(worktreeDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
        shardDispatch.release();
      }
    }

    // Bounded concurrent worker pool
    const workers = Array.from({ length: effectiveConcurrency }, async () => {
      while (true) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= normalizedTasks.length) break;
        await runOneShard(idx);
      }
    });
    await Promise.all(workers);

    // Worktree post-processing: auto-merge conflict-free succeeded shards; preserve conflicted/failed patches
    if (isolateWorktree) {
      fs.mkdirSync(cfg.log_dir, { recursive: true });
      for (let idx = 0; idx < normalizedTasks.length; idx++) {
        const out = shardOutputs[idx];
        const info = worktreePatches[idx];
        if (!out || !info) continue;
        const patch = info.patch || '';
        if (!patch.trim()) {
          if (out.status === 'ok') {
            out.merge_status = 'no_changes';
          }
          continue;
        }

        if (out.status === 'ok') {
          const tmpPatch = path.join(os.tmpdir(), `opencode-patch-${batchId}-${info.safeShardId}.patch`);
          try {
            fs.writeFileSync(tmpPatch, patch, 'utf8');
            const checkRes = await execCommandImpl(`git apply --check "${tmpPatch}"`, {
              cwd: workspaceDir,
              timeoutSec: 20,
              env: {},
            });
            if (checkRes.exitCode === 0) {
              const applyRes = await execCommandImpl(`git apply "${tmpPatch}"`, {
                cwd: workspaceDir,
                timeoutSec: 20,
                env: {},
              });
              if (applyRes.exitCode === 0) {
                out.merge_status = 'applied';
              } else {
                const savedPatch = path.resolve(cfg.log_dir, `${batchId}-${info.safeShardId}-conflict.patch`);
                fs.writeFileSync(savedPatch, patch, 'utf8');
                out.merge_status = 'conflict';
                out.patch_path = savedPatch;
                out.status = 'conflict';
                stateStore.finishTask(info.shardTaskId, {
                  status: 'failed',
                  merge_status: 'conflict',
                  patch_path: savedPatch,
                  summary: `${out.summary}\n[worktree merge conflict; patch saved: ${savedPatch}]`,
                  duration_ms: out.duration_ms,
                });
              }
            } else {
              const savedPatch = path.resolve(cfg.log_dir, `${batchId}-${info.safeShardId}-conflict.patch`);
              fs.writeFileSync(savedPatch, patch, 'utf8');
              out.merge_status = 'conflict';
              out.patch_path = savedPatch;
              out.status = 'conflict';
              stateStore.finishTask(info.shardTaskId, {
                status: 'failed',
                merge_status: 'conflict',
                patch_path: savedPatch,
                summary: `${out.summary}\n[worktree merge conflict; patch saved: ${savedPatch}]`,
                duration_ms: out.duration_ms,
              });
            }
          } finally {
            try {
              fs.rmSync(tmpPatch, { force: true });
            } catch {
              // ignore
            }
          }
        } else {
          const savedPatch = path.resolve(cfg.log_dir, `${batchId}-${info.safeShardId}-failed.patch`);
          fs.writeFileSync(savedPatch, patch, 'utf8');
          out.merge_status = 'preserved';
          out.patch_path = savedPatch;
          stateStore.finishTask(info.shardTaskId, {
            status: out.status,
            merge_status: 'preserved',
            patch_path: savedPatch,
            summary: out.summary,
            duration_ms: out.duration_ms,
          });
        }
      }
    }

    const succeeded = shardOutputs.filter((r) => r && r.status === 'ok').length;
    const failed = normalizedTasks.length - succeeded;
    const batchStatus = succeeded === normalizedTasks.length ? 'ok' : succeeded > 0 ? 'partial' : 'error';
    const durationMs = Math.max(0, nowFn() - startedAt);

    const batchLogPath = writeFullLog(cfg.log_dir, 'route_swarm', {
      duration_ms: durationMs,
      metadata: {
        batch_id: batchId,
        mode,
        profile: profileName,
        isolate_worktree: isolateWorktree,
        fail_fast: failFast,
        max_concurrency: effectiveConcurrency,
        workspace_dir: workspaceDir,
        status: batchStatus,
        total: normalizedTasks.length,
        succeeded,
        failed,
      },
      extra: JSON.stringify(shardOutputs, null, 2),
    });

    stateStore.finishTask(batchTask.id, {
      status: batchStatus === 'ok' ? 'ok' : batchStatus === 'partial' ? 'verify_failed' : 'failed',
      model_used: formatModelSpec(primaryTier.model, primaryTier.variant),
      succeeded_shards: succeeded,
      failed_shards: failed,
      summary: `Swarm ${mode} (${profileName}): ${succeeded}/${normalizedTasks.length} succeeded, ${failed} failed in ${formatDuration(durationMs)}.`,
      log_path: batchLogPath,
      duration_ms: durationMs,
    });

    lastCall = {
      tool: 'route_swarm',
      model_used: formatModelSpec(primaryTier.model, primaryTier.variant),
      fallback_level: 0,
      duration_ms: durationMs,
      log_path: batchLogPath,
      timestamp: timestamp(),
    };

    return {
      batch_id: batchId,
      status: batchStatus,
      mode,
      profile: profileName,
      total: normalizedTasks.length,
      succeeded,
      failed,
      duration_ms: durationMs,
      log_path: batchLogPath,
      results: shardOutputs,
    };
  }

  // -------------------------------------------------------------------------
  // Tool 6: router_status
  // -------------------------------------------------------------------------
  async function routerStatus() {
    const startedAt = nowFn();
    let cfg;
    try {
      cfg = getConfig();
    } catch (err) {
      return {
        status: 'error',
        opencode_connected: false,
        opencode_version: null,
        hot_server: { online: false, url: null, mode: 'standalone' },
        tiers: null,
        error: err?.message || String(err),
        config_path: path.resolve(expandHome(configPath)),
        max_output_chars: null,
        log_dir: null,
        last_call: lastCall,
        timestamp: timestamp(),
      };
    }

    let opencodeVersion = 'unavailable';
    let versionAvailable = false;
    if (getVersionImpl) {
      try {
        const info = normalizeVersionResult(await getVersionImpl());
        opencodeVersion = info.version;
        versionAvailable = info.available;
      } catch {
        opencodeVersion = 'unavailable';
        versionAvailable = false;
      }
    } else {
      const verRes = await execCommandImpl('opencode --version', { timeoutSec: 5, env: {} });
      opencodeVersion = firstLine(`${verRes?.stdout || ''}\n${verRes?.stderr || ''}`);
      if (!opencodeVersion || verRes?.timedOut) {
        opencodeVersion = verRes?.timedOut ? 'unavailable (timeout)' : 'unavailable';
      } else if (verRes.exitCode !== 0 && !opencodeVersion) {
        opencodeVersion = 'unavailable';
      } else {
        versionAvailable =
          verRes?.exitCode === 0 || verRes?.exitCode === undefined || verRes?.exitCode === null;
      }
    }

    const server = await detectServerNow(cfg);
    const describeTier = (tier, level, name) => {
      const info = {
        level,
        name,
        model: tier.model ?? null,
        variant: tier.variant ?? '',
        model_spec: formatModelSpec(tier.model, tier.variant),
        reasoning_effort: tier.reasoning_effort ?? '',
        timeout_sec: tier.timeout_sec ?? null,
        max_context_hint: tier.max_context_hint ?? null,
      };
      if (tier.max_fix_rounds !== undefined) info.max_fix_rounds = tier.max_fix_rounds;
      if (tier.free !== undefined) info.free = Boolean(tier.free);
      return info;
    };
    const describeChain = (list) =>
      Array.isArray(list)
        ? list.map((entry, idx) => describeTier(entry, idx, entry.name || `chain_${idx + 1}`))
        : [];

    return {
      status: 'ok',
      opencode_connected: Boolean(server.online || versionAvailable),
      opencode_version: opencodeVersion,
      hot_server: server,
      config_path: path.resolve(expandHome(configPath)),
      routing_policy: cfg.routing_policy,
      concurrency: cfg.concurrency,
      active_concurrency: inFlightSubagents,
      concurrency_mode: inFlightSubagents >= 2 ? 'multi' : 'single',
      dashboard: {
        ...cfg.dashboard,
        url: cfg.dashboard.enabled ? `http://${cfg.dashboard.host}:${cfg.dashboard.port}` : null,
      },
      tiers: {
        explore: { ...cfg.explore },
        coder: { ...cfg.coder },
        critic: { ...cfg.critic },
        review_scout: { ...cfg.review_scout },
        verify: { ...cfg.verify },
        swarm: { ...cfg.swarm },
        fallback_chain: cfg.fallback_chain.map((entry) => ({ ...entry })),
      },
      max_output_chars: cfg.max_output_chars,
      log_dir: cfg.log_dir,
      server,
      verify: { ...cfg.verify },
      explore: {
        ...describeTier(cfg.explore, 0, 'explore'),
        single_chain: describeChain(cfg.explore.single_chain),
        multi_chain: describeChain(cfg.explore.multi_chain),
      },
      coder: {
        ...describeTier(cfg.coder, 0, 'coder'),
        single_chain: describeChain(cfg.coder.single_chain),
        multi_chain: describeChain(cfg.coder.multi_chain),
      },
      critic: describeTier(cfg.critic, 0, 'critic'),
      review_scout: {
        ...describeTier(cfg.review_scout, 0, 'review_scout'),
        enabled: cfg.review_scout.enabled !== false,
        single_chain: describeChain(cfg.review_scout.single_chain),
        multi_chain: describeChain(cfg.review_scout.multi_chain),
      },
      swarm: {
        default_profile: cfg.swarm.default_profile,
        max_concurrency: cfg.swarm.max_concurrency,
        profiles: Object.fromEntries(
          Object.entries(cfg.swarm.profiles || {}).map(([k, v]) => [k, describeTier(v, 0, k)]),
        ),
        single_chain: [],
        multi_chain: [],
      },
      fallback_chain: cfg.fallback_chain.map((entry, idx) =>
        describeTier(entry, idx + 1, entry.name || `fallback_${idx + 1}`),
      ),
      last_call: lastCall,
      duration_ms: Math.max(0, nowFn() - startedAt),
    };
  }

  return {
    get configPath() {
      return configPath;
    },
    get lastCall() {
      return lastCall;
    },
    get stateStore() {
      return stateStore;
    },
    loadConfig: () => getConfig(),
    routeExplore,
    routeImplement,
    routeVerify,
    routeReview,
    routeSwarm,
    routerStatus,
  };
}

export default createRouter;
