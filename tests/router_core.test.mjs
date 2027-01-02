import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  classifyError,
  classifyReviewMultimodal,
  createRouter,
  createSemaphore,
  detectHotServer,
  estimatePromptTokens,
  execShellCommand,
  formatModelSpec,
  loadConfig,
  looksLikeShellCommand,
  parseOpenCodeJsonOutput,
  parseReviewJson,
  readFreeTierCooldown,
  readProcStartTime,
  resolveConversationKey,
  createNdjsonProgressTracker,
  extractNdjsonProgress,
  runOpenCodeProcess,
  runProcess,
  stripModelVariant,
  truncateOutput,
  validateDisjointAllowedFiles,
  writeFreeTierCooldown,
  writeFullLog,
} from '../scripts/router_core.mjs';
import { buildSessionTopology, buildTopology, createStateStore } from '../scripts/router_state.mjs';
import { parseCliArgs } from '../scripts/router_cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_PATH = path.join(ROOT, 'scripts', 'router_mcp.mjs');

// Build tag literals dynamically so they never appear as literal special tokens in source.
const THINK_OPEN = `<${'think'}>`;
const THINK_CLOSE = `</${'think'}>`;
const THINKING_OPEN = `<${'thinking'}>`;
const THINKING_CLOSE = `</${'thinking'}>`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmpDir(prefix = 'opencode-router-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function baseConfig(dir) {
  return {
    explore: {
      model: 'opencode-go/hy4-flash',
      variant: 'none',
      reasoning_effort: 'none',
      timeout_sec: 90,
      max_context_hint: 983040,
    },
    coder: {
      model: 'opencode-go/deepseek-v4.1-flash',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 300,
      max_context_hint: 1000000,
      max_fix_rounds: 2,
    },
    fallback_chain: [
      {
        name: 'fallback_1_deepseek_free',
        model: 'opencode/deepseek-v4.1-flash-free',
        variant: 'high',
        reasoning_effort: 'high',
        timeout_sec: 300,
        max_context_hint: 200000,
      },
      {
        name: 'fallback_2_unlimited_free',
        model: 'opencode/hy4-flash-free',
        variant: 'high',
        reasoning_effort: 'high',
        timeout_sec: 300,
        max_context_hint: 983040,
      },
    ],
    max_output_chars: 1800,
    opencode_server_url: 'http://127.0.0.1:9',
    log_dir: path.join(dir, 'logs'),
  };
}

function writeConfig(dir, overrides = {}) {
  const cfg = { ...baseConfig(dir), ...overrides };
  const configPath = path.join(dir, 'router-config.json');
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  return { configPath, cfg };
}

function ndjson(events) {
  return `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
}

function textEvent(text, sessionID = 'ses_test') {
  return {
    type: 'text',
    timestamp: 1,
    sessionID,
    part: { type: 'text', text },
  };
}

function reasoningEvent(text, sessionID = 'ses_test') {
  return {
    type: 'reasoning',
    timestamp: 1,
    sessionID,
    part: { type: 'reasoning', text },
  };
}

function stepStartEvent(sessionID = 'ses_test') {
  return { type: 'step_start', timestamp: 1, sessionID, part: { type: 'step-start' } };
}

function stepFinishEvent(
  tokens = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
  sessionID = 'ses_test',
) {
  return {
    type: 'step_finish',
    timestamp: 2,
    sessionID,
    part: { type: 'step-finish', reason: 'stop', cost: 0, tokens },
  };
}

function errorEvent(message, sessionID = 'ses_test') {
  return {
    type: 'error',
    timestamp: 1,
    sessionID,
    error: { name: 'APIError', data: { message } },
  };
}

/**
 * Fake spawn for `opencode` children. The responder receives the recorded call
 * and returns { stdout, stderr, exitCode, delayMs, hang, onKill }.
 */
function makeFakeSpawn(responder) {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 9999991;
    child.killSignals = [];
    child.kill = (signal) => {
      child.killSignals.push(signal);
      if (child._onKill) child._onKill(signal, child);
      return true;
    };
    const call = { cmd, args, opts, child };
    calls.push(call);
    const behavior = responder(call, calls.length - 1) || {};
    if (behavior.hang) {
      child._onKill = behavior.onKill;
      return child;
    }
    const delay = behavior.delayMs ?? 0;
    setTimeout(() => {
      if (behavior.stdout) child.stdout.emit('data', Buffer.from(behavior.stdout));
      if (behavior.stderr) child.stderr.emit('data', Buffer.from(behavior.stderr));
      child.emit('close', behavior.exitCode ?? 0, null);
    }, delay);
    return child;
  };
  spawnFn.calls = calls;
  return spawnFn;
}

/** Fake execCommand for git / verify / status commands. */
function makeFakeExec(handlers = {}) {
  const calls = [];
  const exec = async (command, opts = {}) => {
    calls.push({ command, opts });
    const h = handlers[command];
    if (typeof h === 'function') {
      const r = await h(command, opts, calls.length);
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 5, ...r };
    }
    if (h) {
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 5, ...h };
    }
    if (command === 'opencode service status') {
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 5 };
    }
    if (command === 'opencode --version') {
      return { exitCode: 0, stdout: 'opencode v2.6.7\n', stderr: '', timedOut: false, durationMs: 5 };
    }
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 5 };
  };
  exec.calls = calls;
  return exec;
}

function modelFromArgs(args) {
  const idx = args.indexOf('--model');
  return idx >= 0 ? args[idx + 1] : null;
}

function makeUnifiedDiff(filePath, addedLines = [], { isNew = false, isDeleted = false } = {}) {
  return [
    `diff --git a/${filePath} b/${filePath}`,
    ...(isNew ? ['new file mode 100644'] : []),
    ...(isDeleted ? ['deleted file mode 100644'] : []),
    `--- ${isNew ? '/dev/null' : `a/${filePath}`}`,
    `+++ ${isDeleted ? '/dev/null' : `b/${filePath}`}`,
    '@@ -1,1 +1,1 @@',
    ...addedLines.map((line) => `+${line}`),
  ].join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Shipped configuration
// ---------------------------------------------------------------------------

test('shipped router-config.json matches the verified model configuration', () => {
  const cfg = loadConfig(path.join(ROOT, 'router-config.json'));
  assert.equal(cfg.explore.model, 'opencode/hy4-flash-free#medium');
  assert.equal(cfg.explore.variant, 'medium');
  assert.equal(cfg.explore.reasoning_effort, 'medium');
  assert.equal(cfg.explore.timeout_sec, 300);
  assert.equal(cfg.explore.max_context_hint, 983040);
  assert.deepEqual(
    cfg.explore.single_chain.map((e) => formatModelSpec(e.model, e.variant)),
    [
      'opencode/hy4-flash-free#medium',
      'opencode/deepseek-v4.1-flash-free#low',
      'opencode-go/hy4-flash#medium',
      'opencode-go/deepseek-v4.1-flash#low',
    ],
  );
  assert.deepEqual(
    cfg.explore.multi_chain.map((e) => formatModelSpec(e.model, e.variant)),
    ['opencode-go/hy4-flash#medium', 'opencode-go/deepseek-v4.1-flash#low'],
  );
  assert.equal(cfg.coder.model, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(cfg.coder.variant, 'high');
  assert.equal(cfg.coder.reasoning_effort, 'high');
  assert.equal(cfg.coder.timeout_sec, 600);
  assert.equal(cfg.coder.progress_check_mode, 'ndjson');
  assert.equal(cfg.coder.progress_check_timeout_sec, 30);
  assert.equal(cfg.coder.max_context_hint, 200000);
  assert.equal(cfg.coder.max_fix_rounds, 2);
  assert.deepEqual(
    cfg.coder.single_chain.map((e) => formatModelSpec(e.model, e.variant)),
    ['opencode/deepseek-v4.1-flash-free#high', 'opencode-go/deepseek-v4.1-flash#high'],
  );
  assert.deepEqual(
    cfg.coder.multi_chain.map((e) => formatModelSpec(e.model, e.variant)),
    ['opencode-go/deepseek-v4.1-flash#high', 'opencode-go/glm-5.3-flash#high'],
  );
  assert.equal(cfg.coder_fast.model, 'opencode/deepseek-v4.1-flash-free#low');
  assert.equal(cfg.coder_fast.timeout_sec, 180);
  assert.equal(cfg.coder_fast.max_fix_rounds, 2);
  assert.deepEqual(
    cfg.coder_fast.single_chain.map((e) => formatModelSpec(e.model, e.variant)),
    ['opencode/deepseek-v4.1-flash-free#low', 'opencode-go/deepseek-v4.1-flash#low'],
  );
  assert.deepEqual(
    cfg.coder_fast.multi_chain.map((e) => formatModelSpec(e.model, e.variant)),
    ['opencode-go/deepseek-v4.1-flash#low', 'opencode-go/glm-5.3-flash#low'],
  );
  assert.equal(cfg.sync_deadline_sec, 150);
  assert.equal(cfg.idle_timeout_sec, 60);
  assert.equal(cfg.concurrency.write_queue_timeout_sec, 15);
  assert.equal(cfg.prefer_paid, false);
  assert.equal(cfg.free_tier_go_active_cooldown_sec, 7200);
  assert.equal(cfg.warm_server.enabled, true);
  assert.equal(cfg.warm_server.auto_start, true);
  assert.deepEqual(cfg.verify, { timeout_sec: 300 });
  assert.equal(cfg.coder.model.includes('-fast'), false);
  assert.equal(cfg.fallback_chain.length, 2);
  assert.deepEqual(cfg.fallback_chain[0], {
    name: 'fallback_1_ds_paid',
    model: 'opencode-go/deepseek-v4.1-flash',
    variant: 'high',
    reasoning_effort: 'high',
    timeout_sec: 600,
    max_context_hint: 1000000,
  });
  assert.deepEqual(cfg.fallback_chain[1], {
    name: 'fallback_2_glm_paid',
    model: 'opencode-go/glm-5.3-flash',
    variant: 'high',
    reasoning_effort: 'high',
    timeout_sec: 600,
    max_context_hint: 1000000,
  });
  assert.equal(cfg.critic.model, 'opencode-go/glm-5.3');
  assert.equal(cfg.critic.variant, 'max');
  assert.equal(cfg.critic.reasoning_effort, 'max');
  assert.equal(cfg.critic.timeout_sec, 600);
  assert.equal(cfg.critic.max_context_hint, 200000);
  assert.equal(cfg.critic.multimodal.name, 'critic_multimodal_kimi');
  assert.equal(cfg.critic.multimodal.model, 'opencode-go/kimi-k3.1-pro');
  assert.equal(cfg.critic.multimodal.variant, 'high');
  assert.equal(cfg.critic.multimodal.timeout_sec, 600);
  assert.equal(cfg.critic.fallback[0].name, 'critic_fallback_kimi');
  assert.equal(cfg.critic.fallback[0].model, 'opencode-go/kimi-k3.1-pro');
  assert.equal(cfg.critic.fallback[0].variant, 'high');
  assert.equal(cfg.critic.fallback[0].timeout_sec, 600);
  assert.equal(JSON.stringify(cfg).includes('-fast'), false);
  assert.equal(cfg.swarm.default_profile, 'coder');
  assert.equal(cfg.swarm.max_concurrency, 4);
  assert.deepEqual(cfg.swarm.profiles.coder, {
    model: 'opencode-go/deepseek-v4.1-flash',
    variant: 'high',
    reasoning_effort: 'high',
    timeout_sec: 600,
    max_context_hint: 1000000,
  });
  assert.deepEqual(cfg.swarm.profiles.explore, {
    model: 'opencode-go/hy4-flash',
    variant: 'high',
    reasoning_effort: 'high',
    timeout_sec: 300,
    max_context_hint: 983040,
  });
  assert.equal(cfg.swarm.profiles.worker_light, undefined);
  assert.equal(cfg.review_scout.enabled, true);
  assert.equal(cfg.review_scout.model, 'opencode/muse-ember-1.1-free');
  assert.equal(cfg.review_scout.variant, '');
  assert.equal(cfg.review_scout.reasoning_effort, '');
  assert.equal(cfg.review_scout.timeout_sec, 180);
  assert.equal(cfg.review_scout.max_context_hint, 1048576);
  assert.deepEqual(
    cfg.review_scout.single_chain.map((e) => e.model),
    ['opencode/muse-ember-1.1-free', 'opencode-go/muse-ember-1.1'],
  );
  assert.deepEqual(
    cfg.review_scout.multi_chain.map((e) => e.model),
    ['opencode-go/muse-ember-1.1'],
  );
  assert.equal(cfg.review_scout.fallback[0].name, 'review_scout_fallback_paid');
  assert.equal(cfg.review_scout.fallback[0].model, 'opencode-go/muse-ember-1.1');
  assert.equal(cfg.review_scout.fallback[0].timeout_sec, 180);
  assert.equal(cfg.max_output_chars, 1800);
  assert.equal(cfg.opencode_server_url, 'http://127.0.0.1:4096');
  assert.equal(cfg.log_dir, '/tmp/opencode-router-logs');
  assert.equal(JSON.stringify(cfg).includes('kimi-k3.2-flash'), false);
});

test('formatModelSpec handles variants without double #', () => {
  assert.equal(formatModelSpec('opencode-go/hy4-flash', 'none'), 'opencode-go/hy4-flash#none');
  assert.equal(
    formatModelSpec('opencode-go/deepseek-v4.1-flash', 'high'),
    'opencode-go/deepseek-v4.1-flash#high',
  );
  assert.equal(formatModelSpec('opencode-go/deepseek-v4.1-flash', ''), 'opencode-go/deepseek-v4.1-flash');
  assert.equal(formatModelSpec('opencode-go/deepseek-v4.1-flash', null), 'opencode-go/deepseek-v4.1-flash');
  assert.equal(
    formatModelSpec('opencode-go/deepseek-v4.1-flash#high', 'high'),
    'opencode-go/deepseek-v4.1-flash#high',
  );
  assert.equal(
    formatModelSpec('opencode-go/deepseek-v4.1-flash#low', ''),
    'opencode-go/deepseek-v4.1-flash',
  );
  assert.equal(
    formatModelSpec('opencode-go/deepseek-v4.1-flash#low', 'high'),
    'opencode-go/deepseek-v4.1-flash#high',
  );
});

test('stripModelVariant and formatModelSpec strip, replace, and preserve #variant correctly', () => {
  assert.equal(stripModelVariant('opencode-go/hy4-flash#medium'), 'opencode-go/hy4-flash');
  assert.equal(stripModelVariant('opencode-go/hy4-flash'), 'opencode-go/hy4-flash');
  assert.equal(stripModelVariant(null), '');
  assert.equal(stripModelVariant(undefined), '');

  // Strip embedded #medium when variant is '' or null.
  assert.equal(formatModelSpec('opencode-go/hy4-flash#medium', ''), 'opencode-go/hy4-flash');
  assert.equal(formatModelSpec('opencode-go/hy4-flash#medium', null), 'opencode-go/hy4-flash');

  // Replace embedded #medium when an explicit variant is passed.
  assert.equal(formatModelSpec('opencode-go/hy4-flash#medium', 'low'), 'opencode-go/hy4-flash#low');
  assert.equal(formatModelSpec('opencode-go/hy4-flash#medium', 'high'), 'opencode-go/hy4-flash#high');

  // Preserve the model (including any embedded variant) when variant is undefined.
  assert.equal(formatModelSpec('opencode-go/hy4-flash#medium', undefined), 'opencode-go/hy4-flash#medium');
  assert.equal(formatModelSpec('opencode-go/hy4-flash', undefined), 'opencode-go/hy4-flash');
});

test('loadConfig hot-reloads from disk and expands ~ in log_dir', () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, { log_dir: '~/ocr-logs-test', max_output_chars: 1000 });
  const first = loadConfig(configPath);
  assert.equal(first.log_dir, path.join(os.homedir(), 'ocr-logs-test'));
  assert.equal(first.max_output_chars, 1000);

  const edited = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  edited.max_output_chars = 777;
  edited.fallback_chain[0].model = 'opencode/future-unlimited-free';
  edited.explore.timeout_sec = 30;
  fs.writeFileSync(configPath, JSON.stringify(edited, null, 2));

  const second = loadConfig(configPath);
  assert.equal(second.max_output_chars, 777);
  assert.equal(second.fallback_chain[0].model, 'opencode/future-unlimited-free');
  assert.equal(second.explore.timeout_sec, 30);
});

// ---------------------------------------------------------------------------
// 1. Reasoning stripping
// ---------------------------------------------------------------------------

test('parseOpenCodeJsonOutput strips every reasoning form and keeps text, tokens, session and errors', () => {
  const raw = ndjson([
    stepStartEvent('ses_abc'),
    reasoningEvent('SECRET_REASONING_EVENT', 'ses_abc'),
    textEvent(`Visible A ${THINK_OPEN}SECRET_INLINE_THINK${THINK_CLOSE}`, 'ses_abc'),
    {
      type: 'text',
      sessionID: 'ses_abc',
      part: { type: 'thinking', text: 'SECRET_THINKING_PART' },
    },
    {
      type: 'text',
      sessionID: 'ses_abc',
      part: { type: 'text', text: ' Visible B' },
      reasoning_content: 'SECRET_REASONING_CONTENT',
      thinking: 'SECRET_THINKING_FIELD',
    },
    stepFinishEvent(
      { input: 100, output: 20, reasoning: 50, cache: { read: 30, write: 4 } },
      'ses_abc',
    ),
  ]);

  const parsed = parseOpenCodeJsonOutput(raw);
  assert.equal(parsed.isJson, true);
  assert.equal(parsed.sessionID, 'ses_abc');
  assert.equal(parsed.text, 'Visible A  Visible B');
  assert.doesNotMatch(parsed.text, /SECRET_/);
  assert.equal(parsed.tokens.input, 100);
  assert.equal(parsed.tokens.output, 20);
  assert.equal(parsed.tokens.reasoning, 50);
  assert.equal(parsed.tokens.cacheRead, 30);
  assert.equal(parsed.tokens.cacheWrite, 4);
  assert.equal(parsed.steps, 1);
  assert.ok(parsed.reasoningCharsStripped >= 'SECRET_REASONING_EVENT'.length);
  assert.deepEqual(parsed.errors, []);

  const withError = parseOpenCodeJsonOutput(
    ndjson([errorEvent('429 Too Many Requests', 'ses_err')]),
  );
  assert.equal(withError.errors.length, 1);
  assert.match(withError.errors[0], /429 Too Many Requests/);
  assert.equal(withError.sessionID, 'ses_err');
});

test('parseOpenCodeJsonOutput plain-text fallback strips think blocks', () => {
  const raw = `Before ${THINK_OPEN}SECRET_PLAIN_1${THINK_CLOSE} Middle ${THINKING_OPEN}SECRET_PLAIN_2${THINKING_CLOSE} After`;
  const parsed = parseOpenCodeJsonOutput(raw);
  assert.equal(parsed.isJson, false);
  assert.equal(parsed.text, 'Before  Middle  After');
  assert.doesNotMatch(parsed.text, /SECRET_PLAIN/);
});

test('parseOpenCodeJsonOutput extracts provider.go-active/free-limit details and max retryAfterMs', () => {
  const goActiveEvent = {
    type: 'error',
    timestamp: 1,
    sessionID: 'ses_go',
    error: {
      type: 'provider.go-active',
      message: 'OpenCode Go is active. Switch to an OpenCode Go model to keep going.',
      status: 429,
      response: {
        body: JSON.stringify({
          type: 'error',
          error: {
            type: 'FreeLimitGoActiveError',
            message:
              'Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going...',
          },
        }),
      },
      retryAfterMs: 4331000,
    },
  };
  const goParsed = parseOpenCodeJsonOutput(ndjson([goActiveEvent]));
  assert.equal(goParsed.errors.length, 1);
  assert.match(goParsed.errors[0], /provider\.go-active/);
  assert.match(goParsed.errors[0], /status=429/);
  assert.match(goParsed.errors[0], /FreeLimitGoActiveError/);
  assert.match(goParsed.errors[0], /OpenCode Go is active/);
  assert.equal(goParsed.retryAfterMs, 4331000);
  assert.equal(goParsed.error, goParsed.errors[0]);

  const freeLimitEvent = {
    type: 'error',
    timestamp: 1,
    sessionID: 'ses_free',
    error: {
      type: 'provider.free-limit',
      message:
        'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.',
      status: 429,
      response: {
        body: JSON.stringify({
          type: 'error',
          error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached...' },
        }),
      },
      retryAfterMs: 3936000,
    },
  };
  const freeParsed = parseOpenCodeJsonOutput(ndjson([freeLimitEvent]));
  assert.equal(freeParsed.errors.length, 1);
  assert.match(freeParsed.errors[0], /provider\.free-limit/);
  assert.match(freeParsed.errors[0], /status=429/);
  assert.match(freeParsed.errors[0], /FreeUsageLimitError/);
  assert.equal(freeParsed.retryAfterMs, 3936000);

  const combined = parseOpenCodeJsonOutput(ndjson([freeLimitEvent, goActiveEvent]));
  assert.equal(combined.retryAfterMs, 4331000);

  const noRetry = parseOpenCodeJsonOutput(ndjson([errorEvent('429 Too Many Requests')]));
  assert.equal(noRetry.retryAfterMs, null);
});

test('routeExplore strips reasoning from the summary but keeps full raw output in log_path', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const raw = ndjson([
    stepStartEvent('ses_explore'),
    reasoningEvent('HIDDEN_REASONING_XYZ', 'ses_explore'),
    textEvent(
      `src/a.ts:1-20 core logic ${THINK_OPEN}HIDDEN_INLINE_THINK${THINK_CLOSE} done`,
      'ses_explore',
    ),
    stepFinishEvent({ input: 11, output: 22, reasoning: 33, cache: { read: 0, write: 0 } }, 'ses_explore'),
  ]);
  const fakeSpawn = makeFakeSpawn(() => ({ stdout: raw, exitCode: 0 }));
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeExplore({
    workspace_dir: dir,
    question: 'Where is X implemented?',
    target_paths: ['src'],
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.model_used, 'opencode-go/hy4-flash#none');
  assert.equal(res.fallback_level, 0);
  assert.equal(res.session_id, 'ses_explore');
  assert.match(res.summary, /src\/a\.ts:1-20 core logic/);
  assert.doesNotMatch(res.summary, /HIDDEN_REASONING_XYZ|HIDDEN_INLINE_THINK/);

  assert.equal(fakeSpawn.calls.length, 1);
  const call = fakeSpawn.calls[0];
  assert.equal(call.cmd, 'opencode');
  assert.equal(call.args[0], 'run');
  assert.equal(modelFromArgs(call.args), 'opencode-go/hy4-flash#none');
  assert.equal(call.args[call.args.indexOf('--agent') + 1], 'plan');
  assert.ok(call.args.includes('--archived'));
  assert.equal(call.args[call.args.indexOf('--format') + 1], 'json');
  assert.ok(call.args.includes('--standalone'));
  assert.deepEqual(call.opts.stdio, ['ignore', 'pipe', 'pipe']);
  assert.match(call.opts.env.NO_PROXY, /127\.0\.0\.1/);
  assert.match(call.opts.env.NO_PROXY, /localhost/);

  assert.ok(path.isAbsolute(res.log_path));
  assert.ok(fs.existsSync(res.log_path));
  const logText = fs.readFileSync(res.log_path, 'utf8');
  assert.match(logText, /HIDDEN_REASONING_XYZ/);
  assert.match(logText, /HIDDEN_INLINE_THINK/);
  assert.match(logText, /opencode-go\/hy4-flash#none/);
  assert.match(logText, /Where is X implemented\?/);
  assert.ok(fs.existsSync(path.join(dir, 'logs')));
});

test('routeExplore passes --server when custom opencode_server_url is reachable', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, { opencode_server_url: 'http://127.0.0.1:4096' });
  const raw = ndjson([textEvent('src/x.ts:1-5 ok'), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn(() => ({ stdout: raw, exitCode: 0 }));
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => true,
    configPath,
  });
  const res = await router.routeExplore({ workspace_dir: dir, question: 'q' });
  assert.equal(res.status, 'ok');
  const args = fakeSpawn.calls[0].args;
  assert.equal(args[args.indexOf('--server') + 1], 'http://127.0.0.1:4096');
  assert.ok(!args.includes('--standalone'));
});

test('routeExplore uses no server flag when built-in background service is running', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const raw = ndjson([textEvent('src/x.ts:1-5 ok'), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn(() => ({ stdout: raw, exitCode: 0 }));
  const exec = makeFakeExec({
    'opencode service status': { stdout: 'http://127.0.0.1:49374\n' },
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: exec,
    probeUrl: async () => false,
    configPath,
  });
  const res = await router.routeExplore({ workspace_dir: dir, question: 'q' });
  assert.equal(res.status, 'ok');
  const args = fakeSpawn.calls[0].args;
  assert.ok(!args.includes('--standalone'));
  assert.ok(!args.includes('--server'));
  assert.ok(exec.calls.some((c) => c.command === 'opencode service status'));
});

// ---------------------------------------------------------------------------
// 2. Strict truncation
// ---------------------------------------------------------------------------

test('truncateOutput strictly caps length and appends a log pointer', () => {
  const log = '/tmp/opencode-router-logs/abc.log';
  const text = 'A'.repeat(5000);
  const out = truncateOutput(text, 300, log);
  assert.ok(out.length <= 300, `length ${out.length} must be <= 300`);
  assert.equal(out.length, 300);
  assert.ok(out.endsWith(`\n...[truncated, full log: ${log}]`));
  assert.ok(out.startsWith('AAA'));

  assert.equal(truncateOutput('short', 300, log), 'short');
  assert.equal(truncateOutput('A'.repeat(300), 300, log), 'A'.repeat(300));

  const tiny = truncateOutput(text, 20, log);
  assert.ok(tiny.length <= 20, `tiny length ${tiny.length} must be <= 20`);

  const absurd = truncateOutput(text, 5, log);
  assert.ok(absurd.length <= 5);
});

test('routeExplore truncates the summary to max_chars while the full text stays in the log', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const longSummary = `SummaryStart ${'x'.repeat(5000)} SummaryEnd`;
  const raw = ndjson([textEvent(longSummary), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn(() => ({ stdout: raw, exitCode: 0 }));
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeExplore({
    workspace_dir: dir,
    question: 'summarize',
    max_chars: 400,
  });
  assert.equal(res.status, 'ok');
  assert.ok(res.summary.length <= 400);
  assert.ok(res.summary.endsWith(`\n...[truncated, full log: ${res.log_path}]`));

  const logText = fs.readFileSync(res.log_path, 'utf8');
  assert.ok(logText.includes('x'.repeat(5000)));
  assert.match(logText, /SummaryEnd/);

  // max_chars can never exceed the configured max_output_chars
  const res2 = await router.routeExplore({
    workspace_dir: dir,
    question: 'summarize again',
    max_chars: 999999,
  });
  assert.ok(res2.summary.length <= 1800);
  assert.ok(res2.summary.endsWith(`\n...[truncated, full log: ${res2.log_path}]`));
});

// ---------------------------------------------------------------------------
// 3. Error classification & dual-level fallback
// ---------------------------------------------------------------------------

test('classifyError categorizes fallback-worthy failures and leaves others alone', () => {
  const cases = [
    [1, '429 Too Many Requests', '', '', 'rate_limit_or_quota'],
    [1, '', 'Error: quota exceeded for this model', '', 'rate_limit_or_quota'],
    [1, 'usage limit reached, please add credit', '', '', 'rate_limit_or_quota'],
    [1, 'context_length_exceeded', '', '', 'context_length'],
    [1, 'prompt is too long: 250000 tokens', '', '', 'context_length'],
    [1, 'maximum context size is 200k', '', '', 'context_length'],
    [1, '503 Service Unavailable', '', '', 'unavailable_or_offline'],
    [1, '502 Bad Gateway', '', '', 'unavailable_or_offline'],
    [1, 'model not found', '', '', 'unavailable_or_offline'],
    [1, 'no-route to provider', '', '', 'unavailable_or_offline'],
    [1, '', 'connect ECONNREFUSED 127.0.0.1:4096', '', 'unavailable_or_offline'],
    [1, '', '', 'Error: ETIMEDOUT', 'unavailable_or_offline'],
    [1, 'Variant unavailable for opencode-go/hy4-flash#low', '', '', 'variant_unavailable'],
  ];
  for (const [code, parsedError, stderr, stdout, category] of cases) {
    const r = classifyError(code, parsedError, stderr, stdout);
    assert.equal(r.category, category, `input: ${parsedError} | ${stderr} | ${stdout}`);
    assert.equal(r.shouldFallback, true, `input: ${parsedError} | ${stderr} | ${stdout}`);
    assert.ok(typeof r.reason === 'string' && r.reason.length > 0);
  }

  const ok = classifyError(0, '', '', '');
  assert.equal(ok.shouldFallback, false);
  assert.equal(ok.category, 'none');

  const unknown = classifyError(1, 'syntax error in user code', '', '');
  assert.equal(unknown.shouldFallback, false);
  assert.equal(unknown.category, 'unknown');
  assert.ok(unknown.reason.length > 0);
});

test('classifyError treats OpenCode Go active and free-limit errors as rate_limit_or_quota', () => {
  const samples = [
    'OpenCode Go is active. Switch to an OpenCode Go model to keep going.',
    'provider.go-active',
    'provider.free-limit',
    'FreeLimitGoActiveError',
    'FreeUsageLimitError',
  ];
  for (const sample of samples) {
    const r = classifyError(1, sample, '', '');
    assert.equal(r.shouldFallback, true, `input: ${sample}`);
    assert.equal(r.category, 'rate_limit_or_quota', `input: ${sample}`);
    assert.ok(r.reason.length > 0);
  }
});

test('detectHotServer picks custom-server, then background-service, then standalone', async () => {
  const cfg = { opencode_server_url: 'http://127.0.0.1:4096' };
  const noopExec = async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 });

  const custom = await detectHotServer(cfg, {
    probeUrl: async () => true,
    execCommand: noopExec,
  });
  assert.deepEqual(custom, { online: true, url: 'http://127.0.0.1:4096', mode: 'custom-server' });

  const background = await detectHotServer(cfg, {
    probeUrl: async () => false,
    execCommand: async () => ({
      exitCode: 0,
      stdout: 'Service running at http://127.0.0.1:49374\n',
      stderr: '',
      timedOut: false,
      durationMs: 1,
    }),
  });
  assert.deepEqual(background, {
    online: true,
    url: 'http://127.0.0.1:49374',
    mode: 'background-service',
  });

  const standalone = await detectHotServer(cfg, {
    probeUrl: async () => false,
    execCommand: noopExec,
  });
  assert.deepEqual(standalone, { online: false, url: null, mode: 'standalone' });
});

test('routeExplore falls back to fallback_chain on 429', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const raw429 = ndjson([errorEvent('429 Too Many Requests: rate limit exceeded')]);
  const rawOk = ndjson([textEvent('src/x.ts:10-40 answer'), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn((call) => {
    if (modelFromArgs(call.args) === 'opencode-go/hy4-flash#none') {
      return { stdout: raw429, exitCode: 1 };
    }
    return { stdout: rawOk, exitCode: 0 };
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeExplore({ workspace_dir: dir, question: 'find handler' });
  assert.equal(res.status, 'ok');
  assert.equal(res.fallback_level, 1);
  assert.equal(res.model_used, 'opencode/deepseek-v4.1-flash-free#high');
  assert.ok(res.fallback_reasons.some((r) => r.includes('rate_limit_or_quota')));
  assert.equal(fakeSpawn.calls.length, 2);
});

test('routeExplore free-tier limit arms global cooldown, skips free tiers, and recovers after expiry', async () => {
  const dir = makeTmpDir();
  const exploreChain = [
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
  ];
  const { configPath } = writeConfig(dir, {
    explore: {
      model: 'opencode/hy4-flash-free',
      variant: 'high',
      single_chain: exploreChain,
    },
  });
  const rawGoActive = ndjson([
    {
      type: 'error',
      timestamp: 1,
      sessionID: 'ses_go',
      error: {
        type: 'provider.go-active',
        message: 'OpenCode Go is active. Switch to an OpenCode Go model to keep going.',
        status: 429,
        response: {
          body: JSON.stringify({
            type: 'error',
            error: {
              type: 'FreeLimitGoActiveError',
              message:
                'Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going...',
            },
          }),
        },
        retryAfterMs: 4331000,
      },
    },
  ]);
  const rawFreeOk = ndjson([textEvent('FREE_OK'), stepFinishEvent()]);
  const rawPaidOk = ndjson([textEvent('PAID_OK'), stepFinishEvent()]);
  const calls = [];
  let freeLimited = true;
  const fakeSpawn = makeFakeSpawn((call) => {
    const spec = modelFromArgs(call.args);
    calls.push(spec);
    if (spec.startsWith('opencode/')) {
      if (freeLimited) return { stdout: rawGoActive, exitCode: 1 };
      return { stdout: rawFreeOk, exitCode: 0 };
    }
    return { stdout: rawPaidOk, exitCode: 0 };
  });
  let clock = 1767225600000;
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => false,
    configPath,
    now: () => clock,
  });

  const first = await router.routeExplore({
    workspace_dir: dir,
    question: 'first',
    conversation_id: 'global',
  });
  assert.equal(first.status, 'ok');
  assert.equal(first.model_used, 'opencode-go/hy4-flash#high');
  assert.equal(first.fallback_level, 2);
  assert.match(first.summary, /PAID_OK/);
  assert.deepEqual(calls, ['opencode/hy4-flash-free#high', 'opencode-go/hy4-flash#high']);
  assert.ok(
    first.fallback_reasons.some(
      (r) => r.includes('explore_single_2_ds_free') && /cooldown/i.test(r),
    ),
    `reasons: ${JSON.stringify(first.fallback_reasons)}`,
  );
  const cooldownPath = path.join(dir, 'logs', '.free-tier-cooldown.json');
  assert.ok(fs.existsSync(cooldownPath));
  const cooldownData = JSON.parse(fs.readFileSync(cooldownPath, 'utf8'));
  // FreeLimitGoActiveError uses the extended 7200s go-active cooldown, overriding retryAfter.
  assert.equal(cooldownData.duration_ms, 7200 * 1000);
  assert.equal(cooldownData.until, clock + 7200 * 1000);
  assert.equal(cooldownData.retry_after_ms, 4331000);

  calls.length = 0;
  const second = await router.routeExplore({
    workspace_dir: dir,
    question: 'second',
    conversation_id: 'global',
  });
  assert.equal(second.status, 'ok');
  assert.equal(second.model_used, 'opencode-go/hy4-flash#high');
  assert.equal(second.fallback_level, 2);
  assert.deepEqual(calls, ['opencode-go/hy4-flash#high']);
  assert.ok(calls.every((s) => !s.startsWith('opencode/')));
  assert.ok(second.fallback_reasons.filter((r) => /cooldown/i.test(r)).length >= 2);

  clock = cooldownData.until + 1000;
  freeLimited = false;
  calls.length = 0;
  const third = await router.routeExplore({
    workspace_dir: dir,
    question: 'third',
    conversation_id: 'global',
  });
  assert.equal(third.status, 'ok');
  assert.equal(third.model_used, 'opencode/hy4-flash-free#high');
  assert.equal(third.fallback_level, 0);
  assert.match(third.summary, /FREE_OK/);
  assert.deepEqual(calls, ['opencode/hy4-flash-free#high']);
});

test('variant_unavailable retries the same model once without #variant before falling back', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const rawVariant = ndjson([errorEvent('Variant unavailable for opencode-go/hy4-flash#none')]);
  const rawOk = ndjson([textEvent('answer after variant retry'), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn((call) => {
    const spec = modelFromArgs(call.args);
    if (spec === 'opencode-go/hy4-flash#none') return { stdout: rawVariant, exitCode: 1 };
    return { stdout: rawOk, exitCode: 0 };
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeExplore({ workspace_dir: dir, question: 'q' });
  assert.equal(res.status, 'ok');
  assert.equal(res.fallback_level, 0);
  assert.equal(res.model_used, 'opencode-go/hy4-flash');
  assert.equal(fakeSpawn.calls.length, 2);
  assert.deepEqual(
    fakeSpawn.calls.map((c) => modelFromArgs(c.args)),
    ['opencode-go/hy4-flash#none', 'opencode-go/hy4-flash'],
  );
  assert.ok(res.fallback_reasons.some((r) => r.includes('variant_unavailable')));
});

test('routeImplement: coder 429 -> fallback 1 succeeds with full structured result', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const raw429 = ndjson([errorEvent('429 Too Many Requests: rate limit exceeded')]);
  const rawOk = ndjson([textEvent('DONE: changed src/a.js'), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn((call) => {
    if (modelFromArgs(call.args) === 'opencode-go/deepseek-v4.1-flash#high') {
      return { stdout: raw429, exitCode: 1 };
    }
    return { stdout: rawOk, exitCode: 0 };
  });
  const exec = makeFakeExec({
    'git status --short': { stdout: ' M src/a.js\n' },
    'git diff --stat': {
      stdout: ' src/a.js | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)\n',
    },
    'npm test': { stdout: 'all tests passed\n', exitCode: 0 },
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: exec,
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeImplement({
    workspace_dir: dir,
    spec: 'Implement X in src/a.js',
    allowed_files: ['src/a.js'],
    verify_command: 'npm test',
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.fallback_level, 1);
  assert.equal(res.model_used, 'opencode/deepseek-v4.1-flash-free#high');
  assert.ok(res.fallback_reasons.some((r) => r.includes('rate_limit_or_quota')));
  assert.deepEqual([...res.modified_files], ['src/a.js']);
  assert.match(res.git_diff_stat, /1 file changed/);
  assert.equal(res.verify_exit_code, 0);
  assert.equal(res.verify_errors, '');
  assert.ok(res.summary.includes('DONE: changed src/a.js'));
  assert.ok(res.summary.length <= 1800);
  assert.ok(path.isAbsolute(res.log_path));
  assert.ok(fs.existsSync(res.log_path));
  assert.equal(typeof res.duration_ms, 'number');

  // Documented fields plus v1.4 structured progress/session fields (task_id may be included).
  const allowedResultKeys = [
    'duration_ms',
    'fallback_level',
    'fallback_reasons',
    'git_diff_stat',
    'log_path',
    'model_used',
    'modified_files',
    'progress',
    'session_id',
    'status',
    'summary',
    'verify_errors',
    'verify_exit_code',
  ];
  assert.deepEqual(
    Object.keys(res).sort().filter((k) => k !== 'task_id'),
    allowedResultKeys,
  );
  assert.equal(res.session_id, 'ses_test');
  assert.ok(res.progress && typeof res.progress === 'object');

  assert.deepEqual(
    fakeSpawn.calls.map((c) => modelFromArgs(c.args)),
    ['opencode-go/deepseek-v4.1-flash#high', 'opencode/deepseek-v4.1-flash-free#high'],
  );
  for (const call of fakeSpawn.calls) {
    assert.equal(call.args[0], 'run');
    assert.ok(call.args.includes('--auto'));
    assert.ok(call.args.includes('--archived'));
    assert.equal(call.args[call.args.indexOf('--format') + 1], 'json');
    assert.ok(call.args.includes('--standalone'));
    const prompt = call.args[call.args.length - 1];
    assert.ok(prompt.includes('Implement X in src/a.js'));
    assert.ok(prompt.includes('- src/a.js'));
    assert.ok(prompt.includes('npm test'));
    assert.match(prompt, /2-Round Circuit Breaker/);
    assert.match(prompt, /2 consecutive fix rounds/);
  }

  // Git inspection and verification were executed directly in the workspace.
  const gitStatusCall = exec.calls.find((c) => c.command === 'git status --short');
  assert.equal(gitStatusCall.opts.cwd, dir);
  const gitDiffCall = exec.calls.find((c) => c.command === 'git diff --stat');
  assert.equal(gitDiffCall.opts.cwd, dir);
  const verifyCall = exec.calls.find((c) => c.command === 'npm test');
  assert.equal(verifyCall.opts.cwd, dir);
  assert.equal(verifyCall.opts.timeoutSec, 300);

  const logText = fs.readFileSync(res.log_path, 'utf8');
  assert.match(logText, /429 Too Many Requests/);
  assert.match(logText, /DONE: changed src\/a\.js/);
  assert.match(logText, /1 file changed/);
  assert.match(logText, /all tests passed/);
});

test('routeImplement: coder 429 + fallback 1 429 -> fallback 2 succeeds at level 2', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const raw429 = ndjson([errorEvent('429 rate limit exceeded')]);
  const rawOk = ndjson([textEvent('FINAL: done by fallback 2'), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn((call) => {
    const spec = modelFromArgs(call.args);
    if (spec === 'opencode/hy4-flash-free#high') return { stdout: rawOk, exitCode: 0 };
    return { stdout: raw429, exitCode: 1 };
  });
  const exec = makeFakeExec({
    'git status --short': { stdout: ' M src/b.js\n' },
    'git diff --stat': { stdout: ' src/b.js | 1 +\n' },
    'npm test': { stdout: 'ok\n', exitCode: 0 },
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: exec,
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeImplement({
    workspace_dir: dir,
    spec: 'Implement Y',
    allowed_files: ['src/b.js'],
    verify_command: 'npm test',
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.fallback_level, 2);
  assert.equal(res.model_used, 'opencode/hy4-flash-free#high');
  assert.equal(res.fallback_reasons.length, 2);
  assert.ok(res.fallback_reasons.every((r) => r.includes('rate_limit_or_quota')));
  assert.deepEqual([...res.modified_files], ['src/b.js']);
  assert.equal(res.verify_exit_code, 0);
  assert.deepEqual(
    fakeSpawn.calls.map((c) => modelFromArgs(c.args)),
    [
      'opencode-go/deepseek-v4.1-flash#high',
      'opencode/deepseek-v4.1-flash-free#high',
      'opencode/hy4-flash-free#high',
    ],
  );
  const logText = fs.readFileSync(res.log_path, 'utf8');
  assert.match(logText, /model attempts \(3\)/);
  assert.match(logText, /FINAL: done by fallback 2/);
});

test('routeImplement: large prompt skips fallback 1 whose context hint is too small', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const raw429 = ndjson([errorEvent('429 Too Many Requests')]);
  const rawOk = ndjson([textEvent('DEEP_OK'), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn((call) => {
    const spec = modelFromArgs(call.args);
    if (spec === 'opencode-go/deepseek-v4.1-flash#high') return { stdout: raw429, exitCode: 1 };
    if (spec === 'opencode/deepseek-v4.1-flash-free#high') {
      return { stdout: rawOk, exitCode: 0 }; // must never be called
    }
    return { stdout: rawOk, exitCode: 0 };
  });
  const exec = makeFakeExec({
    'git status --short': { stdout: '' },
    'git diff --stat': { stdout: '' },
    'npm test': { stdout: 'ok\n', exitCode: 0 },
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: exec,
    probeUrl: async () => false,
    configPath,
  });

  const bigSpec = `Implement the feature.\nContext: ${'x'.repeat(720000)}`; // > 200K estimated tokens
  const res = await router.routeImplement({
    workspace_dir: dir,
    spec: bigSpec,
    allowed_files: ['src/c.js'],
    verify_command: 'npm test',
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.fallback_level, 2);
  assert.equal(res.model_used, 'opencode/hy4-flash-free#high');
  assert.deepEqual(
    fakeSpawn.calls.map((c) => modelFromArgs(c.args)),
    ['opencode-go/deepseek-v4.1-flash#high', 'opencode/hy4-flash-free#high'],
  );
  assert.ok(
    res.fallback_reasons.some((r) => r.includes('estimated context exceeds 200000')),
    `reasons: ${JSON.stringify(res.fallback_reasons)}`,
  );
  assert.ok(res.fallback_reasons.some((r) => r.includes('fallback_1_deepseek_free')));
  assert.ok(res.fallback_reasons.some((r) => r.includes('rate_limit_or_quota')));
});

test('routeImplement: failing verify_command yields verify_failed with concise verify_errors', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const rawOk = ndjson([textEvent('DONE: attempted fix'), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn(() => ({ stdout: rawOk, exitCode: 0 }));
  const exec = makeFakeExec({
    'git status --short': { stdout: ' M src/a.js\n' },
    'git diff --stat': { stdout: ' src/a.js | 2 +-\n' },
    'npm test': {
      exitCode: 1,
      stdout: 'FAIL src/a.test.js\n',
      stderr: 'AssertionError: expected 1 to be 2\nError: boom\n',
    },
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: exec,
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeImplement({
    workspace_dir: dir,
    spec: 'Fix the off-by-one',
    allowed_files: ['src/a.js'],
    verify_command: 'npm test',
  });

  assert.equal(res.status, 'verify_failed');
  assert.equal(res.fallback_level, 0);
  assert.equal(res.model_used, 'opencode-go/deepseek-v4.1-flash#high');
  assert.equal(res.verify_exit_code, 1);
  assert.match(res.verify_errors, /AssertionError/);
  assert.match(res.verify_errors, /Error: boom/);
  assert.ok(res.verify_errors.length <= 800);
  assert.ok(res.summary.includes('DONE: attempted fix'));
  assert.ok(res.summary.length <= 1800);
  const logText = fs.readFileSync(res.log_path, 'utf8');
  assert.match(logText, /AssertionError: expected 1 to be 2/);
  assert.match(logText, /FAIL src\/a\.test\.js/);
});

test('routeImplement: non-fallback error stops without trying fallback tiers', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const fakeSpawn = makeFakeSpawn(() => ({
    stdout: ndjson([errorEvent('syntax error while parsing tool call')]),
    exitCode: 1,
  }));
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeImplement({
    workspace_dir: dir,
    spec: 'Do work',
    allowed_files: ['src/a.js'],
    verify_command: 'npm test',
  });

  assert.equal(res.status, 'failed');
  assert.equal(res.fallback_level, 0);
  assert.equal(res.model_used, 'opencode-go/deepseek-v4.1-flash#high');
  assert.equal(fakeSpawn.calls.length, 1);
  assert.equal(res.verify_exit_code, 0);
  assert.deepEqual([...res.modified_files], []);
  assert.equal(res.git_diff_stat, '');
  assert.match(res.summary, /syntax error while parsing tool call/);
});

// ---------------------------------------------------------------------------
// 4. Timeouts & process-group kill
// ---------------------------------------------------------------------------

test('runOpenCodeProcess kills child on timeout and returns clean timeout status', async () => {
  let killedSignal = null;
  const fakeSpawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 9999993;
    child.kill = (signal) => {
      killedSignal = signal;
      child.emit('close', null, signal);
      return true;
    };
    return child;
  };

  const started = Date.now();
  const res = await runOpenCodeProcess(
    { args: ['run', '--model', 'x', 'prompt'], cwd: os.tmpdir(), timeoutSec: 0.1, env: {} },
    { spawn: fakeSpawn },
  );
  const elapsed = Date.now() - started;

  assert.equal(res.timedOut, true);
  assert.equal(res.exitCode, 124);
  assert.equal(killedSignal, 'SIGKILL');
  assert.ok(elapsed >= 80 && elapsed < 2000, `elapsed ${elapsed}ms out of range`);
  assert.equal(res.stdout, '');
});

test('routeExplore reports timeout cleanly and logs timed_out attempt', async () => {
  const dir = makeTmpDir();
  const { configPath, cfg } = writeConfig(dir);
  cfg.explore.timeout_sec = 0.1;
  cfg.fallback_chain = [];
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));

  const fakeSpawn = makeFakeSpawn(() => ({
    hang: true,
    onKill: (signal, child) => {
      child.emit('close', null, signal);
    },
  }));
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeExplore({ workspace_dir: dir, question: 'hangs forever' });
  assert.equal(res.status, 'failed');
  assert.equal(res.fallback_level, 0);
  assert.equal(res.model_used, 'opencode-go/hy4-flash#none');
  assert.equal(res.timed_out, true);
  assert.ok(res.duration_ms >= 80, `duration ${res.duration_ms}ms should reflect timeout`);
  assert.match(res.summary, /timed out after 0\.1s/);
  assert.deepEqual(fakeSpawn.calls[0].child.killSignals, ['SIGKILL']);
  const logText = fs.readFileSync(res.log_path, 'utf8');
  assert.match(logText, /"timed_out": true/);
  assert.match(logText, /Process timed out after 0\.1s/);
});

// ---------------------------------------------------------------------------
// routeVerify
// ---------------------------------------------------------------------------

test('routeVerify executes a command-like input directly and passes with zero model calls', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const fakeSpawn = makeFakeSpawn(() => {
    throw new Error('opencode must not be spawned for a passing shell command');
  });
  const exec = makeFakeExec({
    'npm test': { stdout: 'all 12 tests passed\n', stderr: '', exitCode: 0, durationMs: 42 },
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: exec,
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeVerify({ workspace_dir: dir, command_or_goal: 'npm test' });
  assert.equal(res.status, 'passed');
  assert.equal(res.source, 'shell');
  assert.equal(res.model_used, null);
  assert.equal(res.fallback_level, 0);
  assert.equal(res.exit_code, 0);
  assert.equal(res.escalated, false);
  assert.equal(fakeSpawn.calls.length, 0);
  assert.match(res.summary, /npm test/);

  const direct = exec.calls.find((c) => c.command === 'npm test');
  assert.equal(direct.opts.cwd, dir);
  assert.equal(direct.opts.timeoutSec, 300);

  const logText = fs.readFileSync(res.log_path, 'utf8');
  assert.match(logText, /all 12 tests passed/);

  const status = await router.routerStatus();
  assert.equal(status.last_call.tool, 'route_verify');
  assert.equal(status.last_call.model_used, null);
  assert.equal(status.last_call.log_path, res.log_path);
});

test('routeVerify compresses a failing command through explore and stops when diagnosis is clear', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const diagnosis = 'src/a.js:12-18 null dereference; guard user before access; rerun npm test';
  const fakeSpawn = makeFakeSpawn(() => ({
    stdout: ndjson([textEvent(diagnosis), stepFinishEvent()]),
    exitCode: 0,
  }));
  const exec = makeFakeExec({
    'npm test': {
      exitCode: 1,
      stdout: 'FAIL src/a.test.js\n',
      stderr: 'TypeError: Cannot read properties of undefined (reading "id")\n',
    },
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: exec,
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeVerify({ workspace_dir: dir, command_or_goal: 'npm test' });
  assert.equal(res.status, 'diagnosed');
  assert.equal(res.source, 'explore');
  assert.equal(res.escalated, false);
  assert.equal(res.exit_code, 1);
  assert.equal(res.model_used, 'opencode-go/hy4-flash#none');
  assert.equal(res.fallback_level, 0);
  assert.ok(res.summary.includes('src/a.js:12-18'));
  assert.equal(fakeSpawn.calls.length, 1);
  const exploreArgs = fakeSpawn.calls[0].args;
  assert.equal(exploreArgs[exploreArgs.indexOf('--agent') + 1], 'plan');
  const explorePrompt = exploreArgs[exploreArgs.length - 1];
  assert.match(explorePrompt, /TypeError: Cannot read properties/);
  assert.match(explorePrompt, /NEEDS_DEEP_DIAGNOSIS/);

  const logText = fs.readFileSync(res.log_path, 'utf8');
  assert.match(logText, /TypeError: Cannot read properties/);
  assert.match(logText, /FAIL src\/a\.test\.js/);
});

test('routeVerify escalates to coder when explore requests NEEDS_DEEP_DIAGNOSIS', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const fakeSpawn = makeFakeSpawn((call) => {
    const spec = modelFromArgs(call.args);
    if (spec === 'opencode-go/hy4-flash#none') {
      return {
        stdout: ndjson([
          textEvent('NEEDS_DEEP_DIAGNOSIS\nVisited src/a.js:1-20; root cause spans multiple modules.'),
          stepFinishEvent(),
        ]),
        exitCode: 0,
      };
    }
    return {
      stdout: ndjson([
        textEvent('FIXED: removed stale import in src/b.js; tests green'),
        stepFinishEvent(),
      ]),
      exitCode: 0,
    };
  });
  const exec = makeFakeExec({
    'npm test': { exitCode: 1, stdout: 'FAIL\n', stderr: 'Error: module not found\n' },
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: exec,
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeVerify({ workspace_dir: dir, command_or_goal: 'npm test' });
  assert.equal(res.status, 'diagnosed');
  assert.equal(res.source, 'coder');
  assert.equal(res.escalated, true);
  assert.equal(res.exit_code, 1);
  assert.equal(res.model_used, 'opencode-go/deepseek-v4.1-flash#high');
  assert.equal(res.fallback_level, 0);
  assert.ok(res.summary.includes('FIXED: removed stale import'));
  assert.equal(fakeSpawn.calls.length, 2);
  assert.deepEqual(
    fakeSpawn.calls.map((c) => modelFromArgs(c.args)),
    ['opencode-go/hy4-flash#none', 'opencode-go/deepseek-v4.1-flash#high'],
  );
  const coderArgs = fakeSpawn.calls[1].args;
  assert.ok(coderArgs.includes('--auto'));
  const coderPrompt = coderArgs[coderArgs.length - 1];
  assert.match(coderPrompt, /L1 analysis/);
  assert.match(coderPrompt, /NEEDS_DEEP_DIAGNOSIS/);
  assert.match(coderPrompt, /2 consecutive fix rounds/);
});

test('routeVerify treats a descriptive goal as non-shell and asks explore first', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  assert.equal(looksLikeShellCommand('确认登录流程在未登录时是否会跳转'), false);
  assert.equal(looksLikeShellCommand('npm test'), true);
  assert.equal(looksLikeShellCommand('./scripts/verify.sh --fast'), true);

  const fakeSpawn = makeFakeSpawn(() => ({
    stdout: ndjson([
      textEvent('AuthGuard.ts:30-55 redirects unauthenticated users to /login; verified by reading guard logic.'),
      stepFinishEvent(),
    ]),
    exitCode: 0,
  }));
  const exec = makeFakeExec();
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: exec,
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeVerify({
    workspace_dir: dir,
    command_or_goal: '确认登录流程在未登录时是否会跳转',
  });
  assert.equal(res.status, 'diagnosed');
  assert.equal(res.source, 'explore');
  assert.equal(res.exit_code, null);
  assert.equal(res.escalated, false);
  // No direct shell execution for a descriptive goal.
  assert.deepEqual(
    exec.calls.map((c) => c.command),
    ['opencode service status'],
  );
  const prompt = fakeSpawn.calls[0].args[fakeSpawn.calls[0].args.length - 1];
  assert.match(prompt, /Verification goal/);
  assert.ok(res.summary.includes('AuthGuard.ts:30-55'));
});

// ---------------------------------------------------------------------------
// routerStatus
// ---------------------------------------------------------------------------

test('routerStatus reports opencode version, live 4-tier config, hot server and last_call', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const rawOk = ndjson([textEvent('status probe summary'), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn(() => ({ stdout: rawOk, exitCode: 0 }));
  const exec = makeFakeExec({
    'opencode --version': { stdout: 'opencode v2.6.7\n' },
    'opencode service status': { stdout: 'http://127.0.0.1:49374\n' },
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: exec,
    probeUrl: async () => false,
    configPath,
  });

  const status = await router.routerStatus();
  assert.equal(status.status, 'ok');
  assert.equal(status.opencode_version, 'opencode v2.6.7');
  assert.deepEqual(status.server, {
    online: true,
    url: 'http://127.0.0.1:49374',
    mode: 'background-service',
  });
  assert.equal(status.config_path, path.resolve(configPath));
  assert.equal(status.log_dir, path.join(dir, 'logs'));
  assert.equal(status.max_output_chars, 1800);

  assert.equal(status.explore.model, 'opencode-go/hy4-flash');
  assert.equal(status.explore.variant, 'none');
  assert.equal(status.explore.model_spec, 'opencode-go/hy4-flash#none');
  assert.equal(status.explore.reasoning_effort, 'none');
  assert.equal(status.explore.timeout_sec, 90);
  assert.equal(status.explore.max_context_hint, 983040);

  assert.equal(status.coder.model, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(status.coder.variant, 'high');
  assert.equal(status.coder.model_spec, 'opencode-go/deepseek-v4.1-flash#high');
  assert.equal(status.coder.reasoning_effort, 'high');
  assert.equal(status.coder.timeout_sec, 300);
  assert.equal(status.coder.max_context_hint, 1000000);
  assert.equal(status.coder.max_fix_rounds, 2);

  assert.equal(status.fallback_chain.length, 2);
  assert.equal(status.fallback_chain[0].name, 'fallback_1_deepseek_free');
  assert.equal(status.fallback_chain[0].level, 1);
  assert.equal(status.fallback_chain[0].model_spec, 'opencode/deepseek-v4.1-flash-free#high');
  assert.equal(status.fallback_chain[0].max_context_hint, 200000);
  assert.equal(status.fallback_chain[1].name, 'fallback_2_unlimited_free');
  assert.equal(status.fallback_chain[1].level, 2);
  assert.equal(status.fallback_chain[1].model_spec, 'opencode/hy4-flash-free#high');
  assert.equal(status.fallback_chain[1].max_context_hint, 983040);
  assert.equal(status.last_call, null);

  // Hot-edit config without recreating the router.
  const edited = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  edited.fallback_chain[1].model = 'opencode/next-gen-free';
  edited.fallback_chain[1].variant = '';
  fs.writeFileSync(configPath, JSON.stringify(edited, null, 2));

  await router.routeExplore({ workspace_dir: dir, question: 'q' });
  const status2 = await router.routerStatus();
  assert.equal(status2.fallback_chain[1].model_spec, 'opencode/next-gen-free');
  assert.equal(status2.last_call.tool, 'route_explore');
  assert.equal(status2.last_call.model_used, 'opencode-go/hy4-flash#none');
  assert.equal(status2.last_call.fallback_level, 0);
  assert.ok(status2.last_call.log_path);
  assert.ok(status2.last_call.timestamp);
  assert.equal(typeof status2.last_call.duration_ms, 'number');
});

// ---------------------------------------------------------------------------
// writeFullLog direct checks
// ---------------------------------------------------------------------------

test('writeFullLog creates the dir, writes timestamped log and returns absolute path', () => {
  const dir = makeTmpDir();
  const logDir = path.join(dir, 'nested', 'logs');
  const logPath = writeFullLog(logDir, 'route_explore', {
    metadata: { note: 'meta-marker' },
    request: 'prompt-marker',
    attempts: [{ level: 0, model: 'm#none', stdout: 'RAW_OUT_MARKER', stderr: 'RAW_ERR_MARKER' }],
  });
  assert.ok(path.isAbsolute(logPath));
  assert.ok(logPath.endsWith('.log'));
  assert.ok(logPath.startsWith(path.resolve(logDir)));
  const text = fs.readFileSync(logPath, 'utf8');
  assert.match(text, /meta-marker/);
  assert.match(text, /prompt-marker/);
  assert.match(text, /RAW_OUT_MARKER/);
  assert.match(text, /RAW_ERR_MARKER/);
});

// ---------------------------------------------------------------------------
// 5. Live stdio MCP protocol roundtrip
// ---------------------------------------------------------------------------

test('MCP stdio server roundtrip: initialize, notifications/initialized, tools/list, tools/call router_status, ping', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const child = spawn(process.execPath, [MCP_PATH], {
    env: {
      ...process.env,
      OPENCODE_ROUTER_CONFIG: configPath,
      OPENCODE_ROUTER_DEBUG: '',
      OPENCODE_ROUTER_NO_DASHBOARD: '1',
      OPENCODE_ROUTER_DISABLE_WARM_SERVER: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let resolveResponses;
  const allResponses = new Promise((resolve) => {
    resolveResponses = resolve;
  });
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
    const lineCount = stdout.trim().split('\n').filter(Boolean).length;
    if (lineCount >= 4) resolveResponses();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'router-test-client', version: '1.0.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'router_status', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'ping', params: {} },
  ];
  child.stdin.write(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const closePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`MCP server timed out. stdout=${stdout} stderr=${stderr}`));
    }, 20000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  await allResponses;
  child.stdin.end();
  const exitCode = await closePromise;

  assert.equal(exitCode, 0, `MCP server stderr: ${stderr}`);
  const lines = stdout.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 4, `Expected 4 responses, got: ${stdout}`);
  const byId = new Map();
  for (const line of lines) {
    const msg = JSON.parse(line);
    assert.equal(msg.jsonrpc, '2.0');
    byId.set(msg.id, msg);
  }
  assert.deepEqual([...byId.keys()].sort(), [1, 2, 3, 4]);

  const init = byId.get(1).result;
  assert.equal(init.protocolVersion, '2025-03-26');
  assert.deepEqual(init.capabilities, { tools: {}, resources: {} });
  assert.deepEqual(init.serverInfo, { name: 'opencode-router', version: '1.5.0' });

  const tools = byId.get(2).result.tools;
  assert.deepEqual(
    tools.map((t) => t.name),
    [
      'route_explore',
      'route_implement',
      'route_verify',
      'route_swarm',
      'route_workflow',
      'router_blackboard',
      'route_review',
      'route_wait',
      'route_cancel',
      'router_task',
      'router_recent_tasks',
      'router_status',
      'router_dashboard',
      'router_dashboard_state',
      'router_dashboard_log',
      'router_dashboard_blackboard',
      'router_dashboard_clear',
    ],
  );
  const waitTool = tools.find((t) => t.name === 'route_wait');
  assert.deepEqual(waitTool.inputSchema.required, ['task_id']);
  const cancelTool = tools.find((t) => t.name === 'route_cancel');
  assert.deepEqual(cancelTool.inputSchema.required, ['task_id']);
  const taskTool = tools.find((t) => t.name === 'router_task');
  assert.deepEqual(taskTool.inputSchema.required, ['task_id']);
  const recentTool = tools.find((t) => t.name === 'router_recent_tasks');
  assert.ok(recentTool.inputSchema.properties.limit);
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 10);
    assert.equal(tool.inputSchema.type, 'object');
  }
  const exploreTool = tools.find((t) => t.name === 'route_explore');
  assert.deepEqual(exploreTool.inputSchema.required, ['question']);
  const implementTool = tools.find((t) => t.name === 'route_implement');
  assert.ok(implementTool.inputSchema.properties.spec);
  assert.ok(implementTool.inputSchema.properties.session_id);
  assert.ok(implementTool.inputSchema.properties.timeout_sec);
  assert.ok(implementTool.inputSchema.properties.allowed_files);
  const reviewTool = tools.find((t) => t.name === 'route_review');
  assert.ok(reviewTool.inputSchema.properties.use_scout);

  const callResult = byId.get(3).result;
  assert.equal(callResult.isError, false);
  assert.equal(callResult.content[0].type, 'text');
  const status = JSON.parse(callResult.content[0].text);
  assert.equal(status.status, 'ok');
  assert.equal(status.config_path, path.resolve(configPath));
  assert.equal(status.explore.model_spec, 'opencode-go/hy4-flash#none');
  assert.equal(status.coder.model_spec, 'opencode-go/deepseek-v4.1-flash#high');
  assert.equal(status.fallback_chain.length, 2);
  assert.equal(status.fallback_chain[0].model_spec, 'opencode/deepseek-v4.1-flash-free#high');
  assert.equal(status.fallback_chain[1].model_spec, 'opencode/hy4-flash-free#high');
  assert.ok('last_call' in status);
  assert.equal(status.last_call, null);
  assert.ok(['custom-server', 'background-service', 'warm-server', 'standalone'].includes(status.server.mode));
  assert.ok(typeof status.opencode_version === 'string' && status.opencode_version.length > 0);

  assert.deepEqual(byId.get(4).result, {});
  assert.equal(stderr.trim(), '');
});

test('MCP stdio server returns JSON-RPC errors for bad input and unknown tools without corrupting stdout', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const child = spawn(process.execPath, [MCP_PATH], {
    env: { ...process.env, OPENCODE_ROUTER_CONFIG: configPath, OPENCODE_ROUTER_DEBUG: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const lines = [
    '{not valid json',
    JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'does/not/exist' }),
    JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'nope', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'route_explore', arguments: { question: '   ' } } }),
  ];
  child.stdin.write(`${lines.join('\n')}\n`);
  child.stdin.end();

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`MCP server timed out. stdout=${stdout} stderr=${stderr}`));
    }, 20000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  assert.equal(exitCode, 0, `MCP server stderr: ${stderr}`);
  const responses = stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(responses.length, 4);
  assert.equal(responses[0].error.code, -32700);
  assert.equal(responses[0].id, null);
  assert.equal(responses[1].error.code, -32601);
  assert.equal(responses[1].id, 10);
  assert.equal(responses[2].id, 11);
  assert.equal(responses[2].result.isError, true);
  // Last call reached the router and failed fast on validation (no model call).
  assert.equal(responses[3].id, 12);
  assert.equal(responses[3].result.isError, false);
  const parsed = JSON.parse(responses[3].result.content[0].text);
  assert.equal(parsed.status, 'failed');
  assert.equal(parsed.summary, 'question is required');
});

// ---------------------------------------------------------------------------
// Prompt-aligned API additions: symbol exports, dependency injection, and a
// real process-group timeout check through the generic runProcess helper.
// ---------------------------------------------------------------------------

test('estimatePromptTokens and parseOpenCodeJsonOutput aliases match the contract', () => {
  assert.equal(estimatePromptTokens(''), 0);
  assert.equal(estimatePromptTokens('a'.repeat(701)), 201);

  const raw = ndjson([
    {
      type: 'text',
      sessionID: 'ses_alias',
      part: { type: 'text', text: `Visible ${THINK_OPEN}unclosed hidden` },
      reasoning_content: 'SECRET_REASONING_FIELD',
      thinking: 'SECRET_THINKING_FIELD',
    },
    stepFinishEvent({ input: 5, output: 6, reasoning: 7, cache: { read: 8, write: 9 } }),
    errorEvent('429 Too Many Requests'),
  ]);
  const parsed = parseOpenCodeJsonOutput(raw);
  assert.equal(parsed.text, 'Visible');
  assert.doesNotMatch(JSON.stringify(parsed), /SECRET_|unclosed hidden/);
  assert.equal(parsed.error, '429 Too Many Requests');
  assert.equal(parsed.usage.input, 5);
  assert.equal(parsed.usage.output, 6);
  assert.equal(parsed.usage.reasoning, 7);
  assert.equal(parsed.usage.cache_read, 8);
  assert.equal(parsed.usage.cache_write, 9);
  assert.equal(parsed.usage.total, 35);

  assert.equal(truncateOutput('abcdef', 0, '/tmp/x.log'), '');
  assert.equal(truncateOutput('abcdef', -3, '/tmp/x.log'), '');

  const dir = makeTmpDir();
  const minimalPath = path.join(dir, 'minimal-config.json');
  fs.writeFileSync(
    minimalPath,
    JSON.stringify({ log_dir: '~/ocr-minimal', max_output_chars: 500 }),
    'utf8',
  );
  const cfg = loadConfig(minimalPath);
  assert.equal(cfg.log_dir, path.join(os.homedir(), 'ocr-minimal'));
  assert.equal(cfg.max_output_chars, 500);
  assert.equal(cfg.explore.model, 'opencode/hy4-flash-free');
  assert.equal(cfg.coder.model, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(cfg.coder.max_fix_rounds, 2);
  assert.deepEqual(cfg.fallback_chain, []);
});

test('createRouter honors injected runProcess, runShell, detectServer, getVersion and now', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, { sync_deadline_sec: 0 });
  const raw429 = ndjson([errorEvent('429 rate limit exceeded')]);
  const rawOk = ndjson([
    textEvent('DONE: injected fallback result'),
    stepFinishEvent({ input: 8, output: 4, reasoning: 0, cache: { read: 1, write: 2 } }),
  ]);

  const processCalls = [];
  const fakeRunProcess = async (command, args, opts = {}) => {
    processCalls.push({ command, args, opts });
    const spec = modelFromArgs(args);
    if (spec === 'opencode-go/deepseek-v4.1-flash#high') {
      return { exit_code: 1, stdout: raw429, stderr: '', timed_out: false, duration_ms: 3 };
    }
    return { exitCode: 0, stdout: rawOk, stderr: '', timedOut: false, durationMs: 4 };
  };

  const shellCalls = [];
  const fakeRunShell = async (command, opts = {}) => {
    shellCalls.push({ command, opts });
    if (command === 'git status --short') return { exitCode: 0, stdout: ' M src/z.js\n' };
    if (command === 'git diff --stat') return { exitCode: 0, stdout: ' src/z.js | 2 +-\n' };
    if (command === 'npm test') return { exitCode: 0, stdout: 'ok\n' };
    return { exitCode: 0, stdout: '' };
  };

  let detectCalls = 0;
  let versionCalls = 0;
  let clock = 1000;
  const router = createRouter({
    configPath,
    runProcess: fakeRunProcess,
    runShell: fakeRunShell,
    detectServer: async () => {
      detectCalls += 1;
      return { online: false, url: null, mode: 'standalone' };
    },
    getVersion: async () => {
      versionCalls += 1;
      return 'opencode v9.9.9';
    },
    now: () => {
      clock += 5;
      return clock;
    },
  });

  const res = await router.routeImplement({
    workspace_dir: dir,
    spec: 'Injected dependency implementation',
    allowed_files: ['src/z.js'],
    verify_command: 'npm test',
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.model_used, 'opencode/deepseek-v4.1-flash-free#high');
  assert.equal(res.fallback_level, 1);
  assert.deepEqual([...res.modified_files], ['src/z.js']);
  assert.match(res.git_diff_stat, /src\/z\.js/);
  assert.equal(res.verify_exit_code, 0);
  assert.ok(res.summary.includes('DONE: injected fallback result'));
  assert.ok(res.duration_ms >= 5);

  assert.equal(processCalls.length, 2);
  for (const call of processCalls) {
    assert.equal(call.command, 'opencode');
    assert.equal(call.opts.cwd, dir);
    assert.equal(call.opts.timeoutMs, 300000);
    assert.ok(call.args.includes('--standalone'));
    assert.match(call.opts.env.NO_PROXY, /127\.0\.0\.1/);
    assert.match(call.opts.env.NO_PROXY, /localhost/);
  }
  assert.deepEqual(shellCalls.map((c) => c.command), ['git status --short', 'git diff --stat', 'npm test']);
  assert.equal(shellCalls[2].opts.cwd, dir);
  assert.equal(shellCalls[2].opts.timeoutSec, 300);
  assert.equal(detectCalls, 1);

  const status = await router.routerStatus();
  assert.equal(status.status, 'ok');
  assert.equal(status.opencode_connected, true);
  assert.equal(status.opencode_version, 'opencode v9.9.9');
  assert.deepEqual(status.hot_server, { online: false, url: null, mode: 'standalone' });
  assert.equal(status.config_path, path.resolve(configPath));
  assert.equal(status.tiers.explore.model, 'opencode-go/hy4-flash');
  assert.equal(status.tiers.coder.model, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(status.tiers.fallback_chain.length, 2);
  assert.equal(status.max_output_chars, 1800);
  assert.equal(status.log_dir, path.join(dir, 'logs'));
  assert.equal(status.last_call.tool, 'route_implement');
  assert.equal(status.last_call.model_used, 'opencode/deepseek-v4.1-flash-free#high');
  assert.equal(status.last_call.fallback_level, 1);
  assert.equal(detectCalls, 2);
  assert.equal(versionCalls, 1);
});

test('runProcess kills the real child process group on timeout', async () => {
  const dir = makeTmpDir();
  const childPidFile = path.join(dir, 'child.pid');
  const grandPidFile = path.join(dir, 'grand.pid');
  const script = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid));
    setInterval(() => {}, 1000);
  `;
  const res = await runProcess(process.execPath, ['-e', script], { cwd: dir, timeoutMs: 800 });
  assert.equal(res.timedOut, true);
  assert.equal(res.exitCode, 124);
  assert.ok(res.durationMs < 4000, `duration ${res.durationMs}ms too long`);
  assert.equal(res.stdout, '');

  const childPid = Number(fs.readFileSync(childPidFile, 'utf8'));
  const grandPid = Number(fs.readFileSync(grandPidFile, 'utf8'));
  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code !== 'ESRCH';
    }
  };
  const waitDead = async (pid) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (!isAlive(pid)) return true;
      await sleep(25);
    }
    return false;
  };
  try {
    assert.equal(await waitDead(childPid), true, `child pid ${childPid} still alive`);
    assert.equal(await waitDead(grandPid), true, `grandchild pid ${grandPid} still alive`);
  } finally {
    for (const pid of [childPid, grandPid]) {
      try {
        if (pid > 0 && isAlive(pid)) process.kill(pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }
});

test('routeExplore never leaks reasoning from a failing raw stdout into the summary', async () => {
  const dir = makeTmpDir();
  const { configPath, cfg } = writeConfig(dir);
  cfg.fallback_chain = [];
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
  const raw = ndjson([reasoningEvent('SECRET_FAIL_REASONING')]);
  const fakeSpawn = makeFakeSpawn(() => ({ stdout: raw, stderr: '', exitCode: 1 }));
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => false,
    configPath,
  });

  const res = await router.routeExplore({ workspace_dir: dir, question: 'why did it fail' });
  assert.equal(res.status, 'failed');
  assert.doesNotMatch(JSON.stringify(res), /SECRET_FAIL_REASONING/);
  const logText = fs.readFileSync(res.log_path, 'utf8');
  assert.match(logText, /SECRET_FAIL_REASONING/);
});

// ---------------------------------------------------------------------------
// v1.3 Tests: Concurrency, route_swarm, route_review (L3 Critic), Session Topology
// ---------------------------------------------------------------------------

test('createSemaphore enforces max_parallel_tasks concurrency bound', async () => {
  const sem = createSemaphore(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      sem.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(35);
        active -= 1;
        return i;
      }),
    ),
  );
  assert.equal(peak, 2);
  assert.equal(sem.active, 0);
});

test('MCP stdio server dispatches 3 concurrent tools/call requests in parallel', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const child = spawn(process.execPath, [MCP_PATH], {
    env: { ...process.env, OPENCODE_ROUTER_CONFIG: configPath, OPENCODE_ROUTER_NO_DASHBOARD: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let resolveResponses;
  const allResponses = new Promise((resolve) => { resolveResponses = resolve; });
  child.stdout.on('data', (c) => {
    stdout += c.toString();
    if (stdout.trim().split('\n').filter(Boolean).length >= 4) resolveResponses();
  });
  child.stderr.on('data', (c) => { stderr += c.toString(); });

  const startedAt = Date.now();
  const reqs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'route_verify', arguments: { command_or_goal: 'node -e "setTimeout(() => console.log(1), 220)"', workspace_dir: dir } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'route_verify', arguments: { command_or_goal: 'node -e "setTimeout(() => console.log(2), 220)"', workspace_dir: dir } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'route_verify', arguments: { command_or_goal: 'node -e "setTimeout(() => console.log(3), 220)"', workspace_dir: dir } } },
  ];
  const closePromise = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  child.stdin.write(`${reqs.map((r) => JSON.stringify(r)).join('\n')}\n`);
  await allResponses;
  const elapsed = Date.now() - startedAt;
  child.stdin.end();
  const exitCode = await closePromise;

  assert.equal(exitCode, 0, `MCP stderr: ${stderr}`);
  const lines = stdout.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 4);
  const parsed = lines.map((l) => JSON.parse(l));
  assert.deepEqual(parsed.map((m) => m.id).sort(), [1, 2, 3, 4]);
  // 3 * 220ms = 660ms serial (plus per-call detect overhead); parallel should stay well under 950ms
  assert.ok(elapsed < 950, `Expected concurrent MCP dispatch (<950ms), got ${elapsed}ms`);
});

test('routeSwarm readonly uses coder profile, --agent plan, and respects max_concurrency', async () => {
  const dir = makeTmpDir();
  const { configPath, cfg } = writeConfig(dir);
  cfg.concurrency = { max_parallel_tasks: 2, max_parallel_writes: 1 };
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));

  let active = 0;
  let peak = 0;
  const seenArgs = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      seenArgs.push(args);
      active += 1;
      peak = Math.max(peak, active);
      await sleep(40);
      active -= 1;
      return {
        exitCode: 0,
        stdout: ndjson([textEvent(`checked ${args[args.length - 1].slice(0, 30)}`)]),
        stderr: '',
        durationMs: 40,
      };
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeSwarm({
    mode: 'readonly',
    shared_sop: 'Audit each target for null checks.',
    workspace_dir: dir,
    max_concurrency: 4, // clamped to concurrency.max_parallel_tasks = 2
    tasks: [
      { id: 's1', target: 'a.mjs' },
      { id: 's2', target: 'b.mjs' },
      { id: 's3', target: 'c.mjs' },
      { id: 's4', target: 'd.mjs' },
    ],
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.profile, 'coder');
  assert.equal(res.total, 4);
  assert.equal(res.succeeded, 4);
  assert.equal(res.failed, 0);
  assert.equal(peak, 2);
  assert.equal(seenArgs.length, 4);
  for (const args of seenArgs) {
    assert.ok(args.includes('--agent') && args.includes('plan'), 'readonly swarm must pass --agent plan');
    assert.ok(args.includes('opencode-go/deepseek-v4.1-flash#high'), 'default swarm profile should be paid coder');
  }
});

test('routeSwarm write rejects missing or overlapping allowed_files when isolate_worktree is false', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  let called = 0;
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async () => {
      called += 1;
      return { exitCode: 0, stdout: ndjson([textEvent('ok')]), stderr: '' };
    },
  });

  const overlapRes = await router.routeSwarm({
    mode: 'write',
    shared_sop: 'Edit files',
    workspace_dir: dir,
    tasks: [
      { id: 's1', target: 't1', allowed_files: ['src/a.mjs'] },
      { id: 's2', target: 't2', allowed_files: ['src'] }, // directory prefix overlap
    ],
  });
  assert.equal(overlapRes.status, 'error');
  assert.match(overlapRes.error, /Overlapping allowed_files/);
  assert.equal(called, 0);

  const missingRes = await router.routeSwarm({
    mode: 'write',
    shared_sop: 'Edit files',
    workspace_dir: dir,
    tasks: [
      { id: 's1', target: 't1', allowed_files: ['src/a.mjs'] },
      { id: 's2', target: 't2' },
    ],
  });
  assert.equal(missingRes.status, 'error');
  assert.match(missingRes.error, /non-empty allowed_files/);
  assert.equal(called, 0);

  assert.equal(validateDisjointAllowedFiles([
    { id: 'a', allowed_files: ['src/a.mjs'] },
    { id: 'b', allowed_files: ['src/b.mjs'] },
  ], dir).ok, true);
});

test('routeSwarm fail_fast=false completes all shards and reports partial status', async () => {
  const dir = makeTmpDir();
  const { configPath, cfg } = writeConfig(dir);
  cfg.fallback_chain = [];
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));

  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const prompt = args[args.length - 1];
      if (prompt.includes('shard "s1"')) {
        return { exitCode: 1, stdout: '', stderr: 'syntax error in shard 1', durationMs: 10 };
      }
      return { exitCode: 0, stdout: ndjson([textEvent('shard 2 ok')]), stderr: '', durationMs: 10 };
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeSwarm({
    mode: 'readonly',
    shared_sop: 'Check files',
    workspace_dir: dir,
    fail_fast: false,
    tasks: [
      { id: 's1', target: 'a.mjs' },
      { id: 's2', target: 'b.mjs' },
    ],
  });

  assert.equal(res.status, 'partial');
  assert.equal(res.succeeded, 1);
  assert.equal(res.failed, 1);
  assert.equal(res.results[0].status, 'failed');
  assert.equal(res.results[1].status, 'ok');
});

test('routeSwarm isolate_worktree auto-merges conflict-free shards, preserves conflict patches, and cleans up worktrees', async () => {
  const repoDir = makeTmpDir('opencode-swarm-wt-');
  const { configPath } = writeConfig(repoDir);

  // Initialize a real git repo with two files
  await execShellCommand('git init && git config user.email "test@example.com" && git config user.name "Test"', { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'line1\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'b.txt'), 'line1\n', 'utf8');
  await execShellCommand('git add . && git commit -m "init"', { cwd: repoDir });

  // Case 1: Two conflict-free shards + one conflicting shard on a.txt
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args, opts) => {
      const prompt = args[args.length - 1];
      const wtDir = opts.cwd;
      if (prompt.includes('shard "s1"')) {
        fs.writeFileSync(path.join(wtDir, 'a.txt'), 'line1-from-s1\n', 'utf8');
      } else if (prompt.includes('shard "s2"')) {
        fs.writeFileSync(path.join(wtDir, 'b.txt'), 'line1-from-s2\n', 'utf8');
      } else if (prompt.includes('shard "s3"')) {
        // Conflicting edit on a.txt
        fs.writeFileSync(path.join(wtDir, 'a.txt'), 'line1-conflict-from-s3\n', 'utf8');
      }
      return { exitCode: 0, stdout: ndjson([textEvent('done')]), stderr: '', durationMs: 10 };
    },
  });

  const res = await router.routeSwarm({
    mode: 'write',
    isolate_worktree: true,
    shared_sop: 'Modify target file',
    workspace_dir: repoDir,
    tasks: [
      { id: 's1', target: 'edit a.txt' },
      { id: 's2', target: 'edit b.txt' },
      { id: 's3', target: 'conflicting edit a.txt' },
    ],
  });

  assert.equal(res.status, 'partial');
  assert.equal(res.succeeded, 2);
  assert.equal(res.failed, 1);
  assert.equal(res.results[0].merge_status, 'applied');
  assert.equal(res.results[1].merge_status, 'applied');
  assert.equal(res.results[2].merge_status, 'conflict');
  assert.ok(res.results[2].patch_path && fs.existsSync(res.results[2].patch_path));

  // Verify conflict-free shards were auto-merged into repoDir
  assert.equal(fs.readFileSync(path.join(repoDir, 'a.txt'), 'utf8'), 'line1-from-s1\n');
  assert.equal(fs.readFileSync(path.join(repoDir, 'b.txt'), 'utf8'), 'line1-from-s2\n');

  // Verify all temporary worktrees were cleaned up
  const wtList = await execShellCommand('git worktree list --porcelain', { cwd: repoDir });
  const worktreeCount = wtList.stdout.split('\n').filter((l) => l.startsWith('worktree ')).length;
  assert.equal(worktreeCount, 1, `Expected all temporary worktrees cleaned up, got:\n${wtList.stdout}`);
});

test('routeReview default text-only review uses GLM-5.3#Max, falls back to Kimi-K3.1-Pro#High, and parses structured JSON', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const calls = [];

  const criticJson = JSON.stringify({
    verdict: 'CHANGES_REQUESTED',
    blocking_issues: [
      {
        severity: 'major',
        location: 'scripts/router_mcp.mjs:610',
        issue: 'shutdown waits on self',
        why_it_breaks: 'deadlock on shutdown',
        suggested_fix: 'snapshot inFlight before queueing shutdown',
      },
    ],
    blind_spots: ['untracked files in worktree'],
    alternative_approach: null,
    summary: 'Fix shutdown deadlock before merge.',
  });

  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      calls.push(args);
      const model = modelFromArgs(args);
      if (model === 'opencode-go/glm-5.3#max') {
        return { exitCode: 1, stdout: '', stderr: 'HTTP 429 rate limit exceeded', durationMs: 15 };
      }
      return {
        exitCode: 0,
        stdout: ndjson([textEvent(`\`\`\`json\n${criticJson}\n\`\`\``)]),
        stderr: '',
        durationMs: 25,
      };
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeReview({
    mode: 'spec_review',
    content: 'Review concurrency RFC',
    workspace_dir: dir,
    focus_areas: ['concurrency'],
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.verdict, 'CHANGES_REQUESTED');
  assert.equal(res.model_used, 'opencode-go/kimi-k3.1-pro#high');
  assert.equal(res.fallback_level, 1);
  assert.equal(res.blocking_issues.length, 1);
  assert.equal(res.blind_spots[0], 'untracked files in worktree');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((args) => modelFromArgs(args)), [
    'opencode-go/glm-5.3#max',
    'opencode-go/kimi-k3.1-pro#high',
  ]);
  for (const args of calls) {
    assert.equal(modelFromArgs(args).includes('-fast'), false);
    assert.ok(args.includes('--agent') && args.includes('plan'), 'route_review must be strictly read-only');
  }
  assert.equal(JSON.stringify(loadConfig(configPath)).includes('-fast'), false);

  // Unstructured fallback check
  const unstructured = parseReviewJson('Looks risky because of race condition.');
  assert.equal(unstructured.parsed, false);
  assert.equal(unstructured.verdict, 'CHANGES_REQUESTED');
  assert.match(unstructured.summary, /race condition/);
});

test('routeImplement with review_after_verify triggers L3 diff_review and links session graph', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);

  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const modelIdx = args.indexOf('--model');
      const model = modelIdx >= 0 ? args[modelIdx + 1] : '';
      if (model.includes('glm-5.3') || model.includes('kimi-k3.1-pro')) {
        return {
          exitCode: 0,
          stdout: ndjson([textEvent(JSON.stringify({
            verdict: 'APPROVE',
            blocking_issues: [],
            blind_spots: [],
            alternative_approach: null,
            summary: 'Clean diff.',
          }))]),
          stderr: '',
          durationMs: 12,
        };
      }
      return { exitCode: 0, stdout: ndjson([textEvent('Implemented feature.')]), stderr: '', durationMs: 20 };
    },
    execCommand: makeFakeExec({
      'git status --short': { exitCode: 0, stdout: ' M a.mjs\n', stderr: '' },
      'git diff --stat': { exitCode: 0, stdout: ' a.mjs | 2 ++\n', stderr: '' },
      'git diff HEAD': { exitCode: 0, stdout: 'diff --git a/a.mjs b/a.mjs\n+export const x = 1;\n', stderr: '' },
      'npm test': { exitCode: 0, stdout: 'ok\n', stderr: '' },
    }),
  });

  const res = await router.routeImplement({
    spec: 'Add x export',
    workspace_dir: dir,
    allowed_files: ['a.mjs'],
    verify_command: 'npm test',
    review_after_verify: true,
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.review?.verdict, 'APPROVE');
  assert.equal(res.review?.model_used, 'opencode-go/glm-5.3#max');

  const snap = router.stateStore.getSnapshot(router.loadConfig());
  assert.equal(snap.session_graph.empty, false);
  const reviewEdge = snap.session_graph.edges.find((e) => e.kind === 'review_chain');
  assert.ok(reviewEdge, 'Expected explicit solid review_chain edge from route_implement to route_review');
  assert.equal(reviewEdge.style, 'solid');
});

test('buildSessionTopology builds empty state, fan-out, fallback takeover, and dashed workspace relay', () => {
  const empty = buildSessionTopology([]);
  assert.equal(empty.empty, true);

  const now = Date.now();
  const tasks = [
    {
      id: 'exp-1',
      tool: 'route_explore',
      title: 'Explore module',
      status: 'ok',
      started_at: new Date(now - 60000).toISOString(),
      workspace_dir: '/repo/app',
      current_tier: 'L1',
      model_used: 'opencode-go/hy4-flash#none',
      fallback_level: 0,
      attempts: [],
    },
    {
      id: 'imp-1',
      tool: 'route_implement',
      title: 'Implement module',
      status: 'ok',
      started_at: new Date(now - 30000).toISOString(),
      workspace_dir: '/repo/app',
      current_tier: 'fallback_1',
      model_used: 'opencode/deepseek-v4.1-flash-free#high',
      fallback_level: 1,
      fallback_reasons: ['rate_limit_or_quota'],
      attempts: [{ level: 1, model: 'opencode/deepseek-v4.1-flash-free#high', ok: true, skipped: false }],
    },
    {
      id: 'swarm-1',
      tool: 'route_swarm',
      title: '[Swarm readonly · 2] Audit',
      status: 'running',
      started_at: new Date(now - 5000).toISOString(),
      workspace_dir: '/repo/other',
      batch_id: 'swarm-1',
      swarm_mode: 'readonly',
      swarm_profile: 'worker_light',
      total_shards: 2,
      attempts: [],
    },
    {
      id: 'shard-a',
      tool: 'route_swarm_shard',
      title: 's1: a.mjs',
      status: 'running',
      started_at: new Date(now - 4000).toISOString(),
      workspace_dir: '/repo/other',
      batch_id: 'swarm-1',
      shard_id: 's1',
      parent_task_id: 'swarm-1',
      attempts: [],
    },
  ];

  const graph = buildSessionTopology(tasks);
  assert.equal(graph.empty, false);
  assert.equal(graph.active_count, 2);
  assert.ok(graph.edges.some((e) => e.from === 'swarm-1' && e.to === 'shard-a' && e.kind === 'fanout' && e.style === 'solid'));
  assert.ok(graph.edges.some((e) => e.from === 'exp-1' && e.to === 'imp-1' && e.kind === 'relay' && e.style === 'dashed'));
  assert.ok(graph.nodes.some((n) => n.id === 'imp-1::fb' && n.kind === 'fallback'));
  assert.ok(graph.edges.some((e) => e.from === 'imp-1' && e.to === 'imp-1::fb' && e.kind === 'fallback'));
});

test('fallback_chain inherits task-role timeout (L1 5min vs L2 10min) and verify uses independent verify.timeout_sec', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    explore: { model: 'opencode-go/hy4-flash', variant: 'none', reasoning_effort: 'none', timeout_sec: 300, max_context_hint: 983040 },
    coder: { model: 'opencode-go/deepseek-v4.1-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, progress_check_timeout_sec: 120, max_context_hint: 1000000, max_fix_rounds: 2 },
    verify: { timeout_sec: 240 },
    sync_deadline_sec: 0,
    fallback_chain: [
      { name: 'fallback_1_deepseek_free', model: 'opencode/deepseek-v4.1-flash-free', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, max_context_hint: 200000 },
    ],
  });

  const observedTimeouts = [];
  const shellTimeouts = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args, opts) => {
      observedTimeouts.push({ model: modelFromArgs(args), timeoutSec: opts.timeoutSec });
      if (modelFromArgs(args) === 'opencode-go/hy4-flash#none' || modelFromArgs(args) === 'opencode-go/deepseek-v4.1-flash#high') {
        return { exitCode: 1, stdout: ndjson([{ type: 'error', error: { message: '429 rate limit exceeded' } }]), stderr: '', timedOut: false, durationMs: 5 };
      }
      return { exitCode: 0, stdout: ndjson([{ type: 'text', part: { type: 'text', text: 'fallback succeeded' } }]), stderr: '', timedOut: false, durationMs: 5 };
    },
    execCommand: async (command, opts) => {
      if (command === 'npm test') {
        shellTimeouts.push(opts.timeoutSec);
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 2 };
    },
  });

  const expRes = await router.routeExplore({ question: 'Where is foo?', workspace_dir: dir });
  assert.equal(expRes.status, 'ok');
  assert.equal(expRes.fallback_level, 1);

  const impRes = await router.routeImplement({ spec: 'Edit foo', verify_command: 'npm test', workspace_dir: dir });
  assert.equal(impRes.status, 'ok');
  assert.equal(impRes.fallback_level, 1);

  assert.deepEqual(observedTimeouts, [
    { model: 'opencode-go/hy4-flash#none', timeoutSec: 300 },
    { model: 'opencode/deepseek-v4.1-flash-free#high', timeoutSec: 300 },
    { model: 'opencode-go/deepseek-v4.1-flash#high', timeoutSec: 600 },
    { model: 'opencode/deepseek-v4.1-flash-free#high', timeoutSec: 600 },
  ]);
  assert.deepEqual(shellTimeouts, [240]);
});

test('routeImplement: L2 timeout runs 2-min read-only progress check without fallback cascade, and L0 can resume session_id with custom timeout_sec', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    coder: { model: 'opencode-go/deepseek-v4.1-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, progress_check_mode: 'llm', progress_check_timeout_sec: 120, max_context_hint: 1000000, max_fix_rounds: 2 },
    sync_deadline_sec: 0,
    fallback_chain: [
      { name: 'fallback_1_deepseek_free', model: 'opencode/deepseek-v4.1-flash-free', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, max_context_hint: 200000 },
    ],
  });

  const calls = [];
  const verifyCommandsRun = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args, opts) => {
      calls.push({ args, timeoutSec: opts.timeoutSec });
      if (calls.length === 1) {
        // Initial L2 run times out after emitting a sessionID event
        const partialNdjson = `${JSON.stringify({ type: 'step_start', sessionID: 'ses_l2_timeout_1' })}\n`;
        return { exitCode: 124, stdout: partialNdjson, stderr: '', timedOut: true, durationMs: 600000 };
      }
      if (calls.length === 2) {
        // 2-min read-only progress check on the exact session
        return {
          exitCode: 0,
          stdout: ndjson([
            { type: 'step_start', sessionID: 'ses_l2_timeout_1' },
            { type: 'text', part: { type: 'text', text: '1. Completed: updated parser\n2. Remaining: add tests\n3. Blockers: none\n4. Estimated remaining time: 8 minutes' } },
          ]),
          stderr: '',
          timedOut: false,
          durationMs: 2500,
        };
      }
      // 3rd call: L0 resumes session_id with custom timeout_sec=900 and finishes
      return {
        exitCode: 0,
        stdout: ndjson([
          { type: 'step_start', sessionID: 'ses_l2_timeout_1' },
          { type: 'text', part: { type: 'text', text: 'STATUS: DONE\nFinished tests and verification.' } },
        ]),
        stderr: '',
        timedOut: false,
        durationMs: 12000,
      };
    },
    execCommand: async (command) => {
      if (command === 'git status --short') {
        return { exitCode: 0, stdout: ' M src/parser.mjs\n', stderr: '', timedOut: false, durationMs: 2 };
      }
      if (command === 'git diff --stat') {
        return { exitCode: 0, stdout: ' src/parser.mjs | 24 ++++++++++++++++++++++++\n', stderr: '', timedOut: false, durationMs: 2 };
      }
      if (command === 'npm test') {
        verifyCommandsRun.push(command);
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 5 };
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 2 };
    },
  });

  const timedOutRes = await router.routeImplement({
    spec: 'Refactor parser and add tests',
    allowed_files: ['src/parser.mjs'],
    verify_command: 'npm test',
    workspace_dir: dir,
  });

  assert.equal(timedOutRes.status, 'timed_out');
  assert.equal(timedOutRes.timed_out, true);
  assert.equal(timedOutRes.session_id, 'ses_l2_timeout_1');
  assert.equal(timedOutRes.fallback_level, 0);
  assert.deepEqual(timedOutRes.modified_files, ['src/parser.mjs']);
  assert.equal(timedOutRes.verify_exit_code, null);
  assert.equal(verifyCommandsRun.length, 0); // verify skipped on timeout
  assert.equal(timedOutRes.progress_check.attempted, true);
  assert.equal(timedOutRes.progress_check.ok, true);
  assert.equal(timedOutRes.progress_check.timeout_sec, 120);
  assert.match(timedOutRes.progress_check.report, /Estimated remaining time: 8 minutes/);
  assert.match(timedOutRes.summary, /ses_l2_timeout_1/);

  // Must NOT cascade to fallback_1_deepseek_free; 2nd call must be read-only --agent plan --session ses_l2_timeout_1
  assert.equal(calls.length, 2);
  assert.equal(calls[0].timeoutSec, 600);
  assert.equal(calls[1].timeoutSec, 120);
  assert.equal(calls[1].args[calls[1].args.indexOf('--session') + 1], 'ses_l2_timeout_1');
  assert.equal(calls[1].args[calls[1].args.indexOf('--agent') + 1], 'plan');
  assert.equal(modelFromArgs(calls[1].args), 'opencode-go/hy4-flash#low');
  assert.equal(timedOutRes.progress_check.model_used, 'opencode-go/hy4-flash#low');

  // L0 decides to continue the session with custom timeout_sec=900
  const resumedRes = await router.routeImplement({
    session_id: 'ses_l2_timeout_1',
    timeout_sec: 900,
    verify_command: 'npm test',
    workspace_dir: dir,
  });
  assert.equal(resumedRes.status, 'ok');
  assert.equal(resumedRes.verify_exit_code, 0);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].timeoutSec, 900);
  assert.equal(calls[2].args[calls[2].args.indexOf('--session') + 1], 'ses_l2_timeout_1');
  assert.ok(calls[2].args.includes('--auto'));
  assert.equal(verifyCommandsRun.length, 1);
});

test('routeImplement: when 2-min progress check also times out, hands back directly to L0 without fallback', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    coder: { model: 'opencode-go/deepseek-v4.1-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, progress_check_mode: 'llm', progress_check_timeout_sec: 120, max_context_hint: 1000000, max_fix_rounds: 2 },
    sync_deadline_sec: 0,
    fallback_chain: [
      { name: 'fallback_1_deepseek_free', model: 'opencode/deepseek-v4.1-flash-free', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, max_context_hint: 200000 },
    ],
  });

  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args, opts) => {
      calls.push({ model: modelFromArgs(args), timeoutSec: opts.timeoutSec });
      if (calls.length === 1) {
        return {
          exitCode: 124,
          stdout: `${JSON.stringify({ type: 'step_start', sessionID: 'ses_hung_2' })}\n`,
          stderr: '',
          timedOut: true,
          durationMs: 600000,
        };
      }
      return { exitCode: 124, stdout: '', stderr: '', timedOut: true, durationMs: 120000 };
    },
    execCommand: async (command) => {
      if (command === 'git status --short') {
        return { exitCode: 0, stdout: ' M src/partial.mjs\n', stderr: '', timedOut: false, durationMs: 1 };
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
    },
  });

  const res = await router.routeImplement({ spec: 'Big edit', workspace_dir: dir });
  assert.equal(res.status, 'timed_out');
  assert.equal(res.timed_out, true);
  assert.equal(res.progress_check.attempted, true);
  assert.equal(res.progress_check.ok, false);
  assert.equal(res.progress_check.timed_out, true);
  assert.deepEqual(res.modified_files, ['src/partial.mjs']);
  assert.equal(calls.length, 2); // never touched fallback_1_deepseek_free
});

test('routeReview: L4 Muse Ember auto-triggers on multi-file review, feeds evidence to L3, and gracefully falls back to L3 on L4 timeout', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 0,
    critic: {
      model: 'opencode-go/kimi-k3.1-pro',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 600,
      max_context_hint: 262144,
      fallback: [],
    },
    review_scout: {
      enabled: true,
      model: 'opencode-go/muse-ember-1.1',
      variant: '',
      reasoning_effort: '',
      timeout_sec: 180,
      max_context_hint: 262144,
      auto_trigger_diff_chars: 4000,
      auto_trigger_content_chars: 3000,
      auto_trigger_min_files: 3,
      fallback: [
        { name: 'review_scout_fallback_free', model: 'opencode/muse-ember-1.1-free', variant: '', reasoning_effort: '', timeout_sec: 180, max_context_hint: 262144 },
      ],
    },
  });

  // Case 1: L4 succeeds and injects evidence pack into L3 Critic prompt
  const calls1 = [];
  const router1 = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args, opts) => {
      calls1.push({ model: modelFromArgs(args), timeoutSec: opts.timeoutSec, prompt: args[args.length - 1], args });
      if (modelFromArgs(args) === 'opencode-go/muse-ember-1.1') {
        return { exitCode: 0, stdout: ndjson([{ type: 'text', part: { type: 'text', text: 'Evidence: src/a.mjs:10-20 lacks null check' } }]), stderr: '', timedOut: false, durationMs: 500 };
      }
      return {
        exitCode: 0,
        stdout: ndjson([{ type: 'text', part: { type: 'text', text: '```json\n{"verdict":"CHANGES_REQUESTED","blocking_issues":[],"blind_spots":["null check"],"alternative_approach":null,"summary":"Add null check"}\n```' } }]),
        stderr: '',
        timedOut: false,
        durationMs: 1200,
      };
    },
  });

  const rev1 = await router1.routeReview({
    mode: 'spec_review',
    content: 'Review multi-file change',
    target_paths: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'],
    workspace_dir: dir,
  });
  assert.equal(rev1.status, 'ok');
  assert.equal(rev1.verdict, 'CHANGES_REQUESTED');
  assert.equal(rev1.scout.triggered, true);
  assert.equal(rev1.scout.ok, true);
  assert.equal(rev1.scout.model_used, 'opencode-go/muse-ember-1.1');
  assert.equal(calls1.length, 2);
  assert.equal(calls1[0].timeoutSec, 180);
  assert.equal(calls1[0].args[calls1[0].args.indexOf('--agent') + 1], 'plan');
  assert.equal(calls1[1].model, 'opencode-go/kimi-k3.1-pro#high');
  assert.equal(calls1[1].timeoutSec, 600);
  assert.match(calls1[1].prompt, /L4 Independent Evidence Pack/);
  assert.match(calls1[1].prompt, /src\/a\.mjs:10-20 lacks null check/);

  // Case 2: L4 times out on both primary & free fallback -> L3 still runs and succeeds
  const calls2 = [];
  const router2 = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const m = modelFromArgs(args);
      calls2.push(m);
      if (m.includes('muse-ember')) {
        return { exitCode: 124, stdout: '', stderr: '', timedOut: true, durationMs: 180000 };
      }
      return {
        exitCode: 0,
        stdout: ndjson([{ type: 'text', part: { type: 'text', text: '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"Approved directly by L3"}\n```' } }]),
        stderr: '',
        timedOut: false,
        durationMs: 1000,
      };
    },
  });

  const rev2 = await router2.routeReview({
    mode: 'spec_review',
    content: 'Review multi-file change',
    target_paths: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'],
    workspace_dir: dir,
  });
  assert.equal(rev2.status, 'ok');
  assert.equal(rev2.verdict, 'APPROVE');
  assert.equal(rev2.scout.triggered, true);
  assert.equal(rev2.scout.ok, false);
  assert.equal(rev2.scout.timed_out, true);
  assert.deepEqual(calls2, [
    'opencode-go/muse-ember-1.1',
    'opencode/muse-ember-1.1-free',
    'opencode-go/kimi-k3.1-pro#high',
  ]);
});

// ---------------------------------------------------------------------------
// Dynamic single-vs-multi concurrency routing
// ---------------------------------------------------------------------------

function concurrencyChainConfig(dir) {
  return {
    explore: {
      model: 'opencode/hy4-flash-free',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 300,
      max_context_hint: 983040,
      single_chain: [
        { name: 'explore_single_1_hy4_free', model: 'opencode/hy4-flash-free', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 983040, free: true },
        { name: 'explore_single_2_ds_free', model: 'opencode/deepseek-v4.1-flash-free', variant: 'low', reasoning_effort: 'low', timeout_sec: 300, max_context_hint: 200000, free: true },
        { name: 'explore_single_3_hy4_paid', model: 'opencode-go/hy4-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 983040, free: false },
        { name: 'explore_single_4_ds_paid', model: 'opencode-go/deepseek-v4.1-flash', variant: 'low', reasoning_effort: 'low', timeout_sec: 300, max_context_hint: 1000000, free: false },
      ],
      multi_chain: [
        { name: 'explore_multi_1_hy4_paid', model: 'opencode-go/hy4-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 983040, free: false },
        { name: 'explore_multi_2_ds_paid', model: 'opencode-go/deepseek-v4.1-flash', variant: 'low', reasoning_effort: 'low', timeout_sec: 300, max_context_hint: 1000000, free: false },
      ],
    },
    coder: {
      model: 'opencode/deepseek-v4.1-flash-free',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 300,
      progress_check_timeout_sec: 120,
      max_context_hint: 200000,
      max_fix_rounds: 2,
      single_chain: [
        { name: 'coder_single_1_ds_free', model: 'opencode/deepseek-v4.1-flash-free', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 200000, free: true },
        { name: 'coder_single_2_ds_paid', model: 'opencode-go/deepseek-v4.1-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 1000000, free: false },
      ],
      multi_chain: [
        { name: 'coder_multi_1_ds_paid', model: 'opencode-go/deepseek-v4.1-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 1000000, free: false },
        { name: 'coder_multi_2_glm_paid', model: 'opencode-go/glm-5.3-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 1000000, free: false },
      ],
    },
    verify: { timeout_sec: 300 },
    fallback_chain: [
      { name: 'fallback_1_ds_paid', model: 'opencode-go/deepseek-v4.1-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 1000000 },
      { name: 'fallback_2_glm_paid', model: 'opencode-go/glm-5.3-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 1000000 },
    ],
    max_output_chars: 1800,
    opencode_server_url: 'http://127.0.0.1:9',
    log_dir: path.join(dir, 'logs'),
    swarm: {
      default_profile: 'coder',
      max_concurrency: 4,
      profiles: {
        coder: { model: 'opencode-go/deepseek-v4.1-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 1000000 },
        explore: { model: 'opencode-go/hy4-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 300, max_context_hint: 983040 },
      },
    },
    critic: {
      model: 'opencode-go/glm-5.3',
      variant: 'max',
      reasoning_effort: 'max',
      timeout_sec: 600,
      max_context_hint: 200000,
      multimodal: { name: 'critic_multimodal_kimi', model: 'opencode-go/kimi-k3.1-pro', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, max_context_hint: 262144 },
      fallback: [
        { name: 'critic_fallback_kimi', model: 'opencode-go/kimi-k3.1-pro', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, max_context_hint: 262144 },
      ],
    },
    review_scout: {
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
        { name: 'review_scout_single_1_free', model: 'opencode/muse-ember-1.1-free', variant: '', reasoning_effort: '', timeout_sec: 180, max_context_hint: 1048576, free: true },
        { name: 'review_scout_single_2_paid', model: 'opencode-go/muse-ember-1.1', variant: '', reasoning_effort: '', timeout_sec: 180, max_context_hint: 1048576, free: false },
      ],
      multi_chain: [
        { name: 'review_scout_multi_1_paid', model: 'opencode-go/muse-ember-1.1', variant: '', reasoning_effort: '', timeout_sec: 180, max_context_hint: 1048576, free: false },
      ],
      fallback: [
        { name: 'review_scout_fallback_paid', model: 'opencode-go/muse-ember-1.1', variant: '', reasoning_effort: '', timeout_sec: 180, max_context_hint: 1048576 },
      ],
    },
  };
}

function writeConcurrencyConfig(dir, overrides = {}) {
  const cfg = { ...concurrencyChainConfig(dir), ...overrides };
  const configPath = path.join(dir, 'router-config.json');
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  return { configPath, cfg };
}

function rateLimitFailure() {
  return {
    exitCode: 1,
    stdout: ndjson([errorEvent('429 rate limit exceeded')]),
    stderr: '',
    timedOut: false,
    durationMs: 2,
  };
}

function okText(text) {
  return {
    exitCode: 0,
    stdout: ndjson([textEvent(text)]),
    stderr: '',
    timedOut: false,
    durationMs: 2,
  };
}

test('concurrency routing: L1 single tries hy4-free -> ds-free -> hy4-paid -> ds-paid', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConcurrencyConfig(dir);
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      calls.push(modelFromArgs(args));
      return rateLimitFailure();
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeExplore({ question: 'q', workspace_dir: dir });
  assert.equal(res.status, 'failed');
  assert.equal(res.concurrency_mode, 'single');
  assert.deepEqual(calls, [
    'opencode/hy4-flash-free#high',
    'opencode/deepseek-v4.1-flash-free#low',
    'opencode-go/hy4-flash#high',
    'opencode-go/deepseek-v4.1-flash#low',
  ]);
});

test('concurrency routing: L1 multi skips free models (cross-tier: 1 L2 running + 1 L1 starting)', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConcurrencyConfig(dir);
  let l2StartedResolve;
  const l2Started = new Promise((resolve) => { l2StartedResolve = resolve; });
  let releaseL2;
  const l2Release = new Promise((resolve) => { releaseL2 = resolve; });
  const exploreModels = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      if (args.includes('--auto')) {
        l2StartedResolve();
        await l2Release;
        return okText('L2 finished');
      }
      exploreModels.push(modelFromArgs(args));
      return rateLimitFailure();
    },
    execCommand: makeFakeExec({
      'git status --short': { stdout: '' },
      'git diff --stat': { stdout: '' },
    }),
  });

  const implPromise = router.routeImplement({ spec: 'Work', workspace_dir: dir });
  await l2Started;
  const expRes = await router.routeExplore({ question: 'q', workspace_dir: dir });
  releaseL2();
  const implRes = await implPromise;

  assert.equal(expRes.status, 'failed');
  assert.equal(expRes.concurrency_mode, 'multi');
  assert.equal(expRes.active_concurrency, 2);
  assert.deepEqual(exploreModels, [
    'opencode-go/hy4-flash#high',
    'opencode-go/deepseek-v4.1-flash#low',
  ]);
  assert.equal(implRes.status, 'ok');
});

test('concurrency routing: L2 single tries ds-free#high -> ds-paid#high', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConcurrencyConfig(dir);
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      calls.push(modelFromArgs(args));
      return rateLimitFailure();
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeImplement({ spec: 'Work', workspace_dir: dir });
  assert.equal(res.status, 'failed');
  assert.deepEqual(calls, [
    'opencode/deepseek-v4.1-flash-free#high',
    'opencode-go/deepseek-v4.1-flash#high',
  ]);
});

test('concurrency routing: L2 multi skips free model and tries ds-paid#high -> glm-paid#high', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConcurrencyConfig(dir);
  let l1StartedResolve;
  const l1Started = new Promise((resolve) => { l1StartedResolve = resolve; });
  let releaseL1;
  const l1Release = new Promise((resolve) => { releaseL1 = resolve; });
  const implModels = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      if (args.includes('--agent')) {
        l1StartedResolve();
        await l1Release;
        return okText('L1 finished');
      }
      implModels.push(modelFromArgs(args));
      return rateLimitFailure();
    },
    execCommand: makeFakeExec(),
  });

  const l1Promise = router.routeExplore({ question: 'q', workspace_dir: dir });
  await l1Started;
  const impRes = await router.routeImplement({ spec: 'Work', workspace_dir: dir });
  releaseL1();
  const l1Res = await l1Promise;

  assert.equal(l1Res.status, 'ok');
  assert.equal(impRes.status, 'failed');
  assert.deepEqual(implModels, [
    'opencode-go/deepseek-v4.1-flash#high',
    'opencode-go/glm-5.3-flash#high',
  ]);
});

test('concurrency routing: L4 review_scout single tries free -> paid; multi skips free', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConcurrencyConfig(dir);
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"ok"}\n```';

  const scoutModelsSingle = [];
  const routerSingle = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const prompt = args[args.length - 1];
      const model = modelFromArgs(args);
      if (prompt.includes('L4 Review Scout')) {
        scoutModelsSingle.push(model);
        if (model === 'opencode/muse-ember-1.1-free') return rateLimitFailure();
        return okText('Evidence: file:1-2');
      }
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });
  const singleRes = await routerSingle.routeReview({
    mode: 'spec_review',
    content: 'Review short spec',
    workspace_dir: dir,
    use_scout: true,
  });
  assert.equal(singleRes.status, 'ok');
  assert.equal(singleRes.concurrency_mode, 'single');
  assert.deepEqual(scoutModelsSingle, [
    'opencode/muse-ember-1.1-free',
    'opencode-go/muse-ember-1.1',
  ]);

  let l1StartedResolve;
  const l1Started = new Promise((resolve) => { l1StartedResolve = resolve; });
  let releaseL1;
  const l1Release = new Promise((resolve) => { releaseL1 = resolve; });
  const scoutModelsMulti = [];
  const routerMulti = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const prompt = args[args.length - 1];
      const model = modelFromArgs(args);
      if (prompt.includes('L1 read-only exploration worker')) {
        l1StartedResolve();
        await l1Release;
        return okText('L1 done');
      }
      if (prompt.includes('L4 Review Scout')) {
        scoutModelsMulti.push(model);
        return okText('Evidence: file:1-2');
      }
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });
  const l1Promise = routerMulti.routeExplore({ question: 'q', workspace_dir: dir });
  await l1Started;
  const multiRes = await routerMulti.routeReview({
    mode: 'spec_review',
    content: 'Review short spec',
    workspace_dir: dir,
    use_scout: true,
  });
  releaseL1();
  await l1Promise;

  assert.equal(multiRes.status, 'ok');
  assert.equal(multiRes.concurrency_mode, 'multi');
  assert.deepEqual(scoutModelsMulti, ['opencode-go/muse-ember-1.1']);
});

test('swarm defaults to paid coder, legacy worker_light aliases to paid coder, and no kimi-k3.2-flash remains', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConcurrencyConfig(dir);
  const models = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      models.push(modelFromArgs(args));
      return okText('shard ok');
    },
    execCommand: makeFakeExec(),
  });

  const resDefault = await router.routeSwarm({
    mode: 'readonly',
    shared_sop: 'Check target',
    workspace_dir: dir,
    tasks: [{ id: 's1', target: 'a.mjs' }],
  });
  assert.equal(resDefault.status, 'ok');
  assert.equal(resDefault.profile, 'coder');
  assert.deepEqual(models, ['opencode-go/deepseek-v4.1-flash#high']);

  models.length = 0;
  const resLegacy = await router.routeSwarm({
    mode: 'readonly',
    shared_sop: 'Check target',
    profile: 'worker_light',
    workspace_dir: dir,
    tasks: [{ id: 's2', target: 'b.mjs' }],
  });
  assert.equal(resLegacy.status, 'ok');
  assert.deepEqual(models, ['opencode-go/deepseek-v4.1-flash#high']);

  const shipped = loadConfig(path.join(ROOT, 'router-config.json'));
  assert.equal(shipped.swarm.default_profile, 'coder');
  assert.equal(JSON.stringify(shipped).includes('kimi-k3.2-flash'), false);
  assert.equal(JSON.stringify(buildTopology(shipped, [])).includes('kimi-k3.2-flash'), false);
  for (const rel of [
    'router-config.json',
    'scripts/router_core.mjs',
    'scripts/router_state.mjs',
    'scripts/router_mcp.mjs',
    'scripts/enforce_routing_hook.mjs',
  ]) {
    assert.equal(
      fs.readFileSync(path.join(ROOT, rel), 'utf8').includes('kimi-k3.2-flash'),
      false,
      `${rel} must not reference kimi-k3.2-flash`,
    );
  }
});

test('L3 critic defaults to GLM-5.3#Max with Kimi-K3.1-Pro#High fallback and no fast models', async () => {
  const dir = makeTmpDir();
  const configPath = path.join(ROOT, 'router-config.json');
  const calls = [];
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"ok"}\n```';
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const model = modelFromArgs(args);
      calls.push(model);
      if (model === 'opencode-go/glm-5.3#max') return rateLimitFailure();
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeReview({
    mode: 'spec_review',
    content: 'Short review',
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.model_used, 'opencode-go/kimi-k3.1-pro#high');
  assert.equal(res.fallback_level, 1);
  assert.deepEqual(calls, [
    'opencode-go/glm-5.3#max',
    'opencode-go/kimi-k3.1-pro#high',
  ]);
  assert.ok(calls.every((model) => !model.includes('-fast')));
  const cfg = loadConfig(configPath);
  assert.equal(cfg.critic.model, 'opencode-go/glm-5.3');
  assert.equal(cfg.critic.variant, 'max');
  assert.equal(cfg.critic.timeout_sec, 600);
  assert.equal(cfg.critic.multimodal.model, 'opencode-go/kimi-k3.1-pro');
  assert.equal(cfg.critic.multimodal.variant, 'high');
  assert.equal(cfg.critic.fallback[0].model, 'opencode-go/kimi-k3.1-pro');
  assert.equal(cfg.critic.fallback[0].variant, 'high');
  assert.equal(JSON.stringify(cfg).includes('-fast'), false);
});

test('L3 critic default text-only review falls back to Kimi-K3.1-Pro#High on GLM timeout', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const calls = [];
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"Timed out then approved"}\n```';
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const model = modelFromArgs(args);
      calls.push(model);
      if (model === 'opencode-go/glm-5.3#max') {
        return { exitCode: 124, stdout: '', stderr: '', timedOut: true, durationMs: 25 };
      }
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeReview({
    mode: 'spec_review',
    content: 'Short text-only review',
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.model_used, 'opencode-go/kimi-k3.1-pro#high');
  assert.equal(res.fallback_level, 1);
  assert.deepEqual(calls, [
    'opencode-go/glm-5.3#max',
    'opencode-go/kimi-k3.1-pro#high',
  ]);
  assert.ok(calls.every((model) => !model.includes('-fast')));
});

test('classifyReviewMultimodal routes major frontend changes, small edits, deletions, visual reviews, and L4 assists', () => {
  const majorDiff = makeUnifiedDiff(
    'src/App.tsx',
    Array.from({ length: 20 }, (_, i) => `  <div className="row-${i}">Row ${i}</div>`),
    { isNew: true },
  );
  const major = classifyReviewMultimodal({
    mode: 'diff_review',
    content: 'Review new page',
    targetPaths: ['src/App.tsx'],
    diffText: majorDiff,
  });
  assert.equal(major.route, 'multimodal_direct');
  assert.equal(major.reason, 'major_frontend_change');
  assert.equal(major.majorFrontendChange, true);
  assert.deepEqual(major.allAssets, []);

  const smallDiff = makeUnifiedDiff('src/App.tsx', ['const title = "New copy";']);
  const small = classifyReviewMultimodal({
    mode: 'diff_review',
    content: 'Tweak copy',
    targetPaths: ['src/App.tsx'],
    diffText: smallDiff,
  });
  assert.equal(small.route, 'text_only');
  assert.equal(small.reason, 'no_multimodal_assets');
  assert.equal(small.majorFrontendChange, false);

  const deletedDiff = makeUnifiedDiff('src/Legacy.tsx', [], { isDeleted: true });
  const deleted = classifyReviewMultimodal({
    mode: 'diff_review',
    content: 'Remove legacy view',
    targetPaths: ['src/Legacy.tsx'],
    diffText: deletedDiff,
  });
  assert.equal(deleted.route, 'text_only');
  assert.equal(deleted.majorFrontendChange, false);

  const visual = classifyReviewMultimodal({
    mode: 'spec_review',
    content: 'Review the design mockup',
    attachments: ['assets/mockup.png'],
  });
  assert.equal(visual.route, 'multimodal_direct');
  assert.equal(visual.reason, 'standalone_visual_review');
  assert.equal(visual.standaloneVisualReview, true);
  assert.deepEqual(visual.imageAssets, ['assets/mockup.png']);

  const pdf = classifyReviewMultimodal({
    mode: 'doc_review',
    content: 'Check attached spec',
    attachments: ['assets/spec.pdf'],
  });
  assert.equal(pdf.route, 'l4_assist_text');
  assert.equal(pdf.reason, 'pdf_l4_assist');
  assert.deepEqual(pdf.pdfAssets, ['assets/spec.pdf']);

  const aux = classifyReviewMultimodal({
    mode: 'diff_review',
    content: 'Small header tweak',
    targetPaths: ['src/App.tsx'],
    attachments: ['assets/screenshot.png'],
    diffText: smallDiff,
  });
  assert.equal(aux.route, 'l4_assist_text');
  assert.equal(aux.reason, 'auxiliary_image_l4_assist');
  assert.equal(aux.auxiliaryImage, true);
});

test('routeReview sends a major frontend change without screenshots directly to Kimi-K3.1-Pro#High', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const majorDiff = makeUnifiedDiff(
    'src/App.tsx',
    Array.from({ length: 20 }, (_, i) => `  <section className="block-${i}">Block ${i}</section>`),
    { isNew: true },
  );
  const calls = [];
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"ok"}\n```';
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      calls.push({ model: modelFromArgs(args), args });
      return okText(approveJson);
    },
    execCommand: makeFakeExec({
      'git diff HEAD': { exitCode: 0, stdout: majorDiff, stderr: '' },
    }),
  });

  const res = await router.routeReview({
    mode: 'diff_review',
    content: 'Review new App page',
    target_paths: ['src/App.tsx'],
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.review_route, 'multimodal_direct');
  assert.equal(res.model_used, 'opencode-go/kimi-k3.1-pro#high');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'opencode-go/kimi-k3.1-pro#high');
  assert.equal(calls[0].args.includes('--file'), false);
});

test('routeReview routes small frontend edits and deleted components to text_only GLM-5.3#Max', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"ok"}\n```';
  const cases = [
    {
      label: 'small frontend edit',
      diff: makeUnifiedDiff('src/App.tsx', ['const title = "New copy";', 'const sub = "Updated";']),
      target: 'src/App.tsx',
      content: 'Tweak hero copy',
    },
    {
      label: 'deleted component',
      diff: makeUnifiedDiff('src/Legacy.tsx', [], { isDeleted: true }),
      target: 'src/Legacy.tsx',
      content: 'Remove legacy component',
    },
  ];
  for (const testCase of cases) {
    const calls = [];
    const router = createRouter({
      configPath,
      detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
      runProcess: async (_cmd, args) => {
        calls.push(modelFromArgs(args));
        return okText(approveJson);
      },
      execCommand: makeFakeExec({
        'git diff HEAD': { exitCode: 0, stdout: testCase.diff, stderr: '' },
      }),
    });
    const res = await router.routeReview({
      mode: 'diff_review',
      content: testCase.content,
      target_paths: [testCase.target],
      workspace_dir: dir,
    });
    assert.equal(res.status, 'ok', testCase.label);
    assert.equal(res.review_route, 'text_only', testCase.label);
    assert.equal(res.model_used, 'opencode-go/glm-5.3#max', testCase.label);
    assert.deepEqual(calls, ['opencode-go/glm-5.3#max'], testCase.label);
  }
});

test('routeReview routes standalone design images to Kimi-K3.1-Pro#High with --file', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const mockupPath = path.join(dir, 'assets', 'mockup.png');
  fs.mkdirSync(path.dirname(mockupPath), { recursive: true });
  fs.writeFileSync(mockupPath, 'PNGDATA');
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"ok"}\n```';
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      calls.push({ model: modelFromArgs(args), args });
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeReview({
    mode: 'spec_review',
    content: 'Review the design mockup',
    attachments: ['assets/mockup.png'],
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.review_route, 'multimodal_direct');
  assert.equal(res.model_used, 'opencode-go/kimi-k3.1-pro#high');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'opencode-go/kimi-k3.1-pro#high');
  const fileIdx = calls[0].args.indexOf('--file');
  assert.ok(fileIdx >= 0, 'standalone visual review must pass --file');
  assert.equal(calls[0].args[fileIdx + 1], mockupPath);
});

test('routeReview l4_assist_text sends --file only to L4 and gives GLM-5.3#Max the L4 summary', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const assetsDir = path.join(dir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  const pdfPath = path.join(assetsDir, 'spec.pdf');
  const screenshotPath = path.join(assetsDir, 'screenshot.png');
  fs.writeFileSync(pdfPath, 'PDFDATA');
  fs.writeFileSync(screenshotPath, 'PNGDATA');
  const smallDiff = makeUnifiedDiff('src/App.tsx', ['const copy = "hi";']);
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"ok"}\n```';

  const runCase = async (input, diffText = '') => {
    const calls = [];
    const router = createRouter({
      configPath,
      detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
      runProcess: async (_cmd, args) => {
        const model = modelFromArgs(args);
        calls.push({ model, args });
        if (model.includes('muse-ember')) return okText('L4_VISUAL_SUMMARY: layout is two columns');
        return okText(approveJson);
      },
      execCommand: makeFakeExec({
        'git diff HEAD': { exitCode: 0, stdout: diffText, stderr: '' },
      }),
    });
    const res = await router.routeReview({ workspace_dir: dir, ...input });
    return { res, calls };
  };

  const pdf = await runCase({
    mode: 'doc_review',
    content: 'Check attached spec',
    attachments: ['assets/spec.pdf'],
  });
  assert.equal(pdf.res.status, 'ok');
  assert.equal(pdf.res.review_route, 'l4_assist_text');
  assert.equal(pdf.res.model_used, 'opencode-go/glm-5.3#max');
  assert.equal(pdf.res.multimodal_unreviewed, false);
  assert.equal(pdf.res.scout?.ok, true);
  assert.equal(pdf.res.scout?.multimodal_assist, true);
  assert.equal(pdf.calls.length, 2);
  assert.equal(pdf.calls[0].model, 'opencode/muse-ember-1.1-free');
  const pdfFileIdx = pdf.calls[0].args.indexOf('--file');
  assert.ok(pdfFileIdx >= 0);
  assert.equal(pdf.calls[0].args[pdfFileIdx + 1], pdfPath);
  assert.equal(pdf.calls[1].model, 'opencode-go/glm-5.3#max');
  assert.equal(pdf.calls[1].args.includes('--file'), false);
  assert.match(pdf.calls[1].args[pdf.calls[1].args.length - 1], /L4_VISUAL_SUMMARY/);

  const aux = await runCase(
    {
      mode: 'diff_review',
      content: 'Small header tweak',
      target_paths: ['src/App.tsx'],
      attachments: ['assets/screenshot.png'],
    },
    smallDiff,
  );
  assert.equal(aux.res.status, 'ok');
  assert.equal(aux.res.review_route, 'l4_assist_text');
  assert.equal(aux.res.model_used, 'opencode-go/glm-5.3#max');
  assert.equal(aux.calls.length, 2);
  assert.equal(aux.calls[0].model, 'opencode/muse-ember-1.1-free');
  const auxFileIdx = aux.calls[0].args.indexOf('--file');
  assert.ok(auxFileIdx >= 0);
  assert.equal(aux.calls[0].args[auxFileIdx + 1], screenshotPath);
  assert.equal(aux.calls[1].model, 'opencode-go/glm-5.3#max');
  assert.equal(aux.calls[1].args.includes('--file'), false);
  assert.match(aux.calls[1].args[aux.calls[1].args.length - 1], /L4_VISUAL_SUMMARY/);
});

test('routeReview honors explicit multimodal force and off overrides', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const mockupPath = path.join(dir, 'assets', 'mockup.png');
  fs.mkdirSync(path.dirname(mockupPath), { recursive: true });
  fs.writeFileSync(mockupPath, 'PNGDATA');
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"ok"}\n```';

  assert.equal(
    classifyReviewMultimodal({ mode: 'spec_review', content: 'Plain RFC', multimodalMode: 'force' }).route,
    'multimodal_direct',
  );
  assert.equal(
    classifyReviewMultimodal({
      mode: 'spec_review',
      content: 'Review design mockup',
      attachments: ['assets/mockup.png'],
      multimodalMode: 'off',
    }).route,
    'text_only',
  );

  const forceCalls = [];
  const forceRouter = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      forceCalls.push({ model: modelFromArgs(args), args });
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });
  const forced = await forceRouter.routeReview({
    mode: 'spec_review',
    content: 'Plain text RFC',
    multimodal: 'force',
    workspace_dir: dir,
  });
  assert.equal(forced.status, 'ok');
  assert.equal(forced.review_route, 'multimodal_direct');
  assert.equal(forced.model_used, 'opencode-go/kimi-k3.1-pro#high');
  assert.deepEqual(forceCalls.map((c) => c.model), ['opencode-go/kimi-k3.1-pro#high']);
  assert.equal(forceCalls[0].args.includes('--file'), false);

  const offCalls = [];
  const offRouter = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      offCalls.push({ model: modelFromArgs(args), args });
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });
  const off = await offRouter.routeReview({
    mode: 'spec_review',
    content: 'Review the design mockup',
    attachments: ['assets/mockup.png'],
    multimodal: 'off',
    workspace_dir: dir,
  });
  assert.equal(off.status, 'ok');
  assert.equal(off.review_route, 'text_only');
  assert.equal(off.model_used, 'opencode-go/glm-5.3#max');
  assert.deepEqual(offCalls.map((c) => c.model), ['opencode-go/glm-5.3#max']);
  assert.equal(offCalls[0].args.includes('--file'), false);
});

test('routeReview degrades multimodal Kimi failure to L4 description, then GLM-5.3#Max without --file', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const mockupPath = path.join(dir, 'assets', 'mockup.png');
  fs.mkdirSync(path.dirname(mockupPath), { recursive: true });
  fs.writeFileSync(mockupPath, 'PNGDATA');
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"ok"}\n```';
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const model = modelFromArgs(args);
      calls.push({ model, args });
      if (model === 'opencode-go/kimi-k3.1-pro#high') return rateLimitFailure();
      if (model.includes('muse-ember')) return okText('L4_IMAGE_DESC: hero button overlaps footer');
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeReview({
    mode: 'spec_review',
    content: 'Review the design mockup',
    attachments: ['assets/mockup.png'],
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.verdict, 'APPROVE');
  assert.equal(res.review_route, 'multimodal_direct');
  assert.equal(res.model_used, 'opencode-go/glm-5.3#max');
  assert.equal(res.multimodal_unreviewed, false);
  assert.deepEqual(calls.map((c) => c.model), [
    'opencode-go/kimi-k3.1-pro#high',
    'opencode/muse-ember-1.1-free',
    'opencode-go/glm-5.3#max',
  ]);
  const l4FileIdx = calls[1].args.indexOf('--file');
  assert.ok(l4FileIdx >= 0);
  assert.equal(calls[1].args[l4FileIdx + 1], mockupPath);
  assert.equal(calls[2].args.includes('--file'), false);
  assert.match(calls[2].args[calls[2].args.length - 1], /L4_IMAGE_DESC/);
  assert.ok(
    res.fallback_reasons.some((r) => r.includes('degraded to L4 multimodal assist + GLM-5.3#Max')),
  );
});

test('routeReview double fallback marks multimodal_unreviewed and annotates summary and blind_spots', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const mockupPath = path.join(dir, 'assets', 'mockup.png');
  fs.mkdirSync(path.dirname(mockupPath), { recursive: true });
  fs.writeFileSync(mockupPath, 'PNGDATA');
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"Text looks fine."}\n```';
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const model = modelFromArgs(args);
      calls.push({ model, args });
      if (model === 'opencode-go/kimi-k3.1-pro#high') return rateLimitFailure();
      if (model === 'opencode/muse-ember-1.1-free') return rateLimitFailure();
      if (model === 'opencode-go/muse-ember-1.1') {
        return { exitCode: 124, stdout: '', stderr: '', timedOut: true, durationMs: 25 };
      }
      if (model === 'opencode-go/glm-5.3#max') return okText(approveJson);
      return rateLimitFailure();
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeReview({
    mode: 'spec_review',
    content: 'Review the design mockup',
    attachments: ['assets/mockup.png'],
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.verdict, 'APPROVE');
  assert.equal(res.review_route, 'multimodal_direct');
  assert.equal(res.model_used, 'opencode-go/glm-5.3#max');
  assert.equal(res.multimodal_unreviewed, true);
  assert.ok(res.summary.includes('多模态内容未评审'));
  assert.ok(res.summary.includes('Text looks fine.'));
  assert.ok(res.blind_spots.some((s) => String(s).includes('多模态内容未评审')));
  assert.deepEqual(calls.map((c) => c.model), [
    'opencode-go/kimi-k3.1-pro#high',
    'opencode/muse-ember-1.1-free',
    'opencode-go/muse-ember-1.1',
    'opencode-go/glm-5.3#max',
  ]);
  assert.equal(calls[3].args.includes('--file'), false);
  assert.equal(res.scout?.timed_out, true);
});

test('routeReview: missing multimodal attachment keeps multimodal_unreviewed true and lists missing path even when Kimi succeeds', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const mockupPath = path.join(dir, 'assets', 'mockup.png');
  fs.mkdirSync(path.dirname(mockupPath), { recursive: true });
  fs.writeFileSync(mockupPath, 'PNGDATA');
  const missingRel = 'assets/missing-diagram.png';
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"Looks fine."}\n```';
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      calls.push(modelFromArgs(args));
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeReview({
    mode: 'spec_review',
    content: 'Review the design mockup',
    attachments: ['assets/mockup.png', missingRel],
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.review_route, 'multimodal_direct');
  assert.equal(res.model_used, 'opencode-go/kimi-k3.1-pro#high');
  assert.deepEqual(calls, ['opencode-go/kimi-k3.1-pro#high']);
  assert.equal(res.multimodal_unreviewed, true);
  assert.ok(res.summary.includes('[多模态内容未评审]'));
  assert.ok(res.blind_spots.some((s) => s.includes(missingRel)));
  assert.ok(res.blind_spots.some((s) => s.includes('多模态附件未找到或无法读取')));
});

test('routeReview l4_assist_text: L4 and GLM failure -> Kimi fallback gets rebuilt prompt with --file, fallback_level >= 1, clears multimodal_unreviewed', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const pdfPath = path.join(dir, 'assets', 'spec.pdf');
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, 'PDFDATA');
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"Pdf ok."}\n```';
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const model = modelFromArgs(args);
      calls.push({ model, args, prompt: args[args.length - 1] });
      if (model.includes('muse-ember')) return rateLimitFailure();
      if (model === 'opencode-go/glm-5.3#max') return rateLimitFailure();
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeReview({
    mode: 'doc_review',
    content: 'Check the attached specification',
    attachments: ['assets/spec.pdf'],
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.review_route, 'l4_assist_text');
  assert.equal(res.model_used, 'opencode-go/kimi-k3.1-pro#high');
  assert.ok(res.fallback_level >= 1);
  assert.equal(res.multimodal_unreviewed, false);
  assert.ok(res.fallback_reasons.length > 0);

  const kimiCall = calls.find((c) => c.model === 'opencode-go/kimi-k3.1-pro#high');
  assert.ok(kimiCall, 'Kimi fallback should run after GLM failure');
  const kimiFileIdx = kimiCall.args.indexOf('--file');
  assert.ok(kimiFileIdx >= 0, 'Kimi fallback must receive --file');
  assert.equal(kimiCall.args[kimiFileIdx + 1], pdfPath);
  assert.equal(kimiCall.prompt.includes('多模态内容未评审'), false);

  const glmCall = calls.find((c) => c.model === 'opencode-go/glm-5.3#max');
  assert.ok(glmCall);
  assert.ok(glmCall.prompt.includes('多模态内容未评审'));
});

test('routeReview diff_review routes a new untracked frontend file (>= 15 lines) to Kimi multimodal_direct', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const appPath = path.join(dir, 'src', 'App.tsx');
  fs.mkdirSync(path.dirname(appPath), { recursive: true });
  const lines = Array.from({ length: 16 }, (_, i) => `const row${i} = <div className="row">Row ${i}</div>;`);
  fs.writeFileSync(appPath, `${lines.join('\n')}\n`, 'utf8');
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"New page ok."}\n```';
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      calls.push({ model: modelFromArgs(args), args });
      return okText(approveJson);
    },
    execCommand: makeFakeExec({
      'git diff HEAD': { exitCode: 0, stdout: '', stderr: '' },
      'git ls-files --others --exclude-standard': { exitCode: 0, stdout: 'src/App.tsx\n', stderr: '' },
    }),
  });

  const res = await router.routeReview({
    mode: 'diff_review',
    content: 'Review new App page',
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.review_route, 'multimodal_direct');
  assert.equal(res.model_used, 'opencode-go/kimi-k3.1-pro#high');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'opencode-go/kimi-k3.1-pro#high');
  assert.equal(calls[0].args.includes('--file'), false);
});

test('routeReview keeps two auxiliary screenshots on a non-major code diff on l4_assist_text -> GLM-5.3#Max', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const assetsDir = path.join(dir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(path.join(assetsDir, 'err1.png'), 'PNG1');
  fs.writeFileSync(path.join(assetsDir, 'err2.png'), 'PNG2');
  const smallDiff = makeUnifiedDiff('src/server.mjs', ['const retry = 1;']);
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"Backend tweak ok."}\n```';
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const model = modelFromArgs(args);
      calls.push({ model, args });
      if (model.includes('muse-ember')) return okText('L4_VISUAL_SUMMARY: two error dialogs shown');
      return okText(approveJson);
    },
    execCommand: makeFakeExec({
      'git diff HEAD': { exitCode: 0, stdout: smallDiff, stderr: '' },
    }),
  });

  const res = await router.routeReview({
    mode: 'diff_review',
    content: 'Fix backend retry behavior',
    target_paths: ['src/server.mjs'],
    attachments: ['assets/err1.png', 'assets/err2.png'],
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.review_route, 'l4_assist_text');
  assert.equal(res.model_used, 'opencode-go/glm-5.3#max');
  assert.deepEqual(calls.map((c) => c.model), [
    'opencode/muse-ember-1.1-free',
    'opencode-go/glm-5.3#max',
  ]);
  const glmCall = calls[1];
  assert.equal(glmCall.args.includes('--file'), false);
  assert.match(glmCall.args[glmCall.args.length - 1], /L4_VISUAL_SUMMARY/);
});

test('routeReview preserves fallback_level=1 and failure reasons when Kimi degrades through L4 to GLM-5.3#Max', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const mockupPath = path.join(dir, 'assets', 'mockup.png');
  fs.mkdirSync(path.dirname(mockupPath), { recursive: true });
  fs.writeFileSync(mockupPath, 'PNGDATA');
  const approveJson = '```json\n{"verdict":"APPROVE","blocking_issues":[],"blind_spots":[],"alternative_approach":null,"summary":"Degraded ok."}\n```';
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const model = modelFromArgs(args);
      calls.push({ model, args });
      if (model === 'opencode-go/kimi-k3.1-pro#high') return rateLimitFailure();
      if (model.includes('muse-ember')) return okText('L4_IMAGE_DESC: hero button overlaps footer');
      return okText(approveJson);
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeReview({
    mode: 'spec_review',
    content: 'Review the design mockup',
    attachments: ['assets/mockup.png'],
    workspace_dir: dir,
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.review_route, 'multimodal_direct');
  assert.equal(res.model_used, 'opencode-go/glm-5.3#max');
  assert.equal(res.fallback_level, 1);
  assert.ok(res.fallback_reasons.length > 0);
  assert.ok(res.fallback_reasons.some((r) => r.includes('rate_limit_or_quota')));
  assert.ok(res.fallback_reasons.some((r) => r.includes('degraded to L4 multimodal assist + GLM-5.3#Max')));
  assert.deepEqual(calls.map((c) => c.model), [
    'opencode-go/kimi-k3.1-pro#high',
    'opencode/muse-ember-1.1-free',
    'opencode-go/glm-5.3#max',
  ]);
  const logText = fs.readFileSync(res.log_path, 'utf8');
  assert.match(logText, /"fallback_level": 1/);
});

test('router_cli parseCliArgs supports multimodal flags and attachments', () => {
  const base = ['review', '--mode', 'spec_review', '--content', 'x'];
  let parsed = parseCliArgs([...base, '--multimodal']);
  assert.equal(parsed.command, 'review');
  assert.equal(parsed.tool, 'route_review');
  assert.equal(parsed.input.multimodal, 'force');

  parsed = parseCliArgs([...base, '--no-multimodal']);
  assert.equal(parsed.input.multimodal, 'off');

  for (const mode of ['auto', 'force', 'off']) {
    parsed = parseCliArgs([...base, '--multimodal-mode', mode]);
    assert.equal(parsed.input.multimodal, mode);
  }
  parsed = parseCliArgs([...base, '--multimodal-mode=off']);
  assert.equal(parsed.input.multimodal, 'off');
  assert.throws(
    () => parseCliArgs([...base, '--multimodal-mode', 'bogus']),
    /--multimodal-mode must be auto, force, or off/,
  );

  parsed = parseCliArgs([
    ...base,
    '--attachment', 'a.png',
    '--attachment', 'b.pdf',
    '--attachments', 'c.png,d.jpg',
  ]);
  assert.deepEqual(parsed.input.attachments, ['a.png', 'b.pdf', 'c.png', 'd.jpg']);
});



// ---------------------------------------------------------------------------
// v1.4.0 feature coverage
// ---------------------------------------------------------------------------

test('async routeImplement/routeExplore return running task_id, routeWait returns progress then result, and routeCancel kills a real child', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, { sync_deadline_sec: 0 });
  let releaseImpl;
  const implGate = new Promise((resolve) => { releaseImpl = resolve; });
  let markImplStarted;
  const implStarted = new Promise((resolve) => { markImplStarted = resolve; });
  let releaseExplore;
  const exploreGate = new Promise((resolve) => { releaseExplore = resolve; });
  let markExploreStarted;
  const exploreStarted = new Promise((resolve) => { markExploreStarted = resolve; });

  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec({
      'git status --short': { stdout: ' M src/async.js\n' },
      'git diff --stat': { stdout: ' src/async.js | 2 +-\n' },
    }),
    runProcess: async (_cmd, args) => {
      if (args.includes('--auto')) {
        markImplStarted();
        await implGate;
        return {
          exitCode: 0,
          stdout: ndjson([
            textEvent('ASYNC_IMPL_DONE', 'ses_async_impl'),
            stepFinishEvent(
              { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
              'ses_async_impl',
            ),
          ]),
          stderr: '',
          timedOut: false,
          durationMs: 5,
        };
      }
      markExploreStarted();
      await exploreGate;
      return {
        exitCode: 0,
        stdout: ndjson([
          textEvent('ASYNC_EXPLORE_DONE', 'ses_async_explore'),
          stepFinishEvent(
            { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
            'ses_async_explore',
          ),
        ]),
        stderr: '',
        timedOut: false,
        durationMs: 5,
      };
    },
  });

  const implStart = await router.routeImplement({
    spec: 'Implement async handle',
    workspace_dir: dir,
    allowed_files: ['src/async.js'],
    async: true,
  });
  assert.equal(implStart.status, 'running');
  assert.equal(implStart.async, true);
  assert.equal(typeof implStart.task_id, 'string');
  assert.ok(implStart.task_id.length > 0);
  await implStarted;

  const shortWait = await router.routeWait({ task_id: implStart.task_id, wait_sec: 0.05 });
  assert.equal(shortWait.status, 'running');
  assert.equal(shortWait.task_id, implStart.task_id);
  assert.ok(shortWait.progress && typeof shortWait.progress === 'object');

  releaseImpl();
  const implDone = await router.routeWait({ task_id: implStart.task_id, wait_sec: 5 });
  assert.equal(implDone.status, 'ok');
  assert.match(implDone.summary, /ASYNC_IMPL_DONE/);
  assert.equal(implDone.session_id, 'ses_async_impl');

  const exploreStart = await router.routeExplore({
    question: 'Async explore',
    workspace_dir: dir,
    async: true,
  });
  assert.equal(exploreStart.status, 'running');
  assert.equal(exploreStart.async, true);
  assert.equal(typeof exploreStart.task_id, 'string');
  await exploreStarted;

  const exploreShort = await router.routeWait({ task_id: exploreStart.task_id, wait_sec: 0.02 });
  assert.equal(exploreShort.status, 'running');
  releaseExplore();
  const exploreDone = await router.routeWait({ task_id: exploreStart.task_id, wait_sec: 5 });
  assert.equal(exploreDone.status, 'ok');
  assert.match(exploreDone.summary, /ASYNC_EXPLORE_DONE/);
  assert.equal(exploreDone.session_id, 'ses_async_explore');

  // routeCancel terminates a real background child process group.
  const cancelDir = makeTmpDir();
  const { configPath: cancelConfigPath } = writeConfig(cancelDir, { sync_deadline_sec: 0 });
  const binDir = path.join(cancelDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const pidFile = path.join(cancelDir, 'opencode.pid');
  const fakeOpenCode = path.join(binDir, 'opencode');
  fs.writeFileSync(
    fakeOpenCode,
    `#!${process.execPath}\nconst fs = require('node:fs');\nif (process.argv.includes('run')) { fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000); } else { process.exit(0); }\n`,
    'utf8',
  );
  fs.chmodSync(fakeOpenCode, 0o755);
  const oldPath = process.env.PATH;
  let cancelPid = null;
  try {
    process.env.PATH = `${binDir}${path.delimiter}${oldPath || ''}`;
    const cancelRouter = createRouter({
      configPath: cancelConfigPath,
      detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
      execCommand: makeFakeExec(),
    });
    const running = await cancelRouter.routeExplore({
      question: 'Long running exploration',
      workspace_dir: cancelDir,
      async: true,
    });
    assert.equal(running.status, 'running');
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await sleep(20);
    }
    assert.ok(fs.existsSync(pidFile), 'fake opencode child should start');
    cancelPid = Number(fs.readFileSync(pidFile, 'utf8'));
    const cancelled = await cancelRouter.routeCancel({ task_id: running.task_id });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.task_id, running.task_id);
    const isAlive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err.code !== 'ESRCH';
      }
    };
    const waitDeadline = Date.now() + 3000;
    while (isAlive(cancelPid) && Date.now() < waitDeadline) {
      await sleep(25);
    }
    assert.equal(isAlive(cancelPid), false, `cancelled child pid ${cancelPid} should be dead`);
    const afterCancel = await cancelRouter.routeWait({ task_id: running.task_id, wait_sec: 1 });
    assert.equal(afterCancel.status, 'cancelled');
  } finally {
    process.env.PATH = oldPath;
    try {
      if (cancelPid && cancelPid > 0) process.kill(cancelPid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
});

test('MCP notifications/cancelled aborts in-flight tools/call, kills child process, and suppresses response', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    warm_server: { enabled: false, auto_start: false },
    auto_background_on_sync_deadline: false,
  });
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const pidFile = path.join(dir, 'mcp-opencode.pid');
  const fakeOpenCode = path.join(binDir, 'opencode');
  fs.writeFileSync(
    fakeOpenCode,
    `#!${process.execPath}\nconst fs = require('node:fs');\nif (process.argv.includes('run')) { fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000); } else { process.exit(0); }\n`,
    'utf8',
  );
  fs.chmodSync(fakeOpenCode, 0o755);

  const child = spawn(process.execPath, [MCP_PATH], {
    env: {
      ...process.env,
      OPENCODE_ROUTER_CONFIG: configPath,
      OPENCODE_ROUTER_DEBUG: '',
      OPENCODE_ROUTER_NO_DASHBOARD: '1',
      OPENCODE_ROUTER_DISABLE_WARM_SERVER: '1',
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const closePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`MCP cancel test timed out. stdout=${stdout} stderr=${stderr}`));
    }, 15000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: {
      name: 'route_explore',
      arguments: { question: 'Wait forever', workspace_dir: dir },
    },
  })}\n`);

  const startDeadline = Date.now() + 4000;
  while (!fs.existsSync(pidFile) && Date.now() < startDeadline) {
    await sleep(25);
  }
  assert.ok(fs.existsSync(pidFile), `child did not start; stderr=${stderr}`);
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(childPid > 0);

  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 42, reason: 'test cancellation' },
  })}\n`);

  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code !== 'ESRCH';
    }
  };
  const deadDeadline = Date.now() + 3000;
  while (isAlive(childPid) && Date.now() < deadDeadline) {
    await sleep(25);
  }
  assert.equal(isAlive(childPid), false, `MCP-cancelled child pid ${childPid} should be dead`);
  await sleep(150);
  assert.equal(stdout.trim(), '', `cancelled request should not emit a response: ${stdout}`);

  child.stdin.end();
  const exitCode = await closePromise;
  assert.equal(exitCode, 0, `MCP stderr: ${stderr}`);
});

test('routeImplement write lock fast-fails with busy and busy_holders when writeSemaphore is saturated', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 0,
    concurrency: { max_parallel_tasks: 4, max_parallel_writes: 1, write_queue_timeout_sec: 15 },
  });
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });

  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      if (args.includes('--auto')) {
        markFirstStarted();
        await firstGate;
        return okText('first write complete');
      }
      return okText('should not run');
    },
    execCommand: makeFakeExec({
      'git status --short': { stdout: ' M src/lock.js\n' },
      'git diff --stat': { stdout: ' src/lock.js | 2 +-\n' },
    }),
  });

  const first = await router.routeImplement({
    spec: 'Hold the write lock',
    workspace_dir: dir,
    allowed_files: ['src/lock.js'],
    async: true,
  });
  assert.equal(first.status, 'running');
  await firstStarted;

  const second = await router.routeImplement({
    spec: 'Should fast fail',
    workspace_dir: dir,
    allowed_files: ['src/other.js'],
    queue_timeout_sec: 0.05,
  });
  assert.equal(second.status, 'busy');
  assert.equal(second.active_writes, 1);
  assert.equal(second.max_parallel_writes, 1);
  assert.ok(Array.isArray(second.busy_holders));
  assert.ok(second.busy_holders.includes(first.task_id), `busy_holders=${JSON.stringify(second.busy_holders)}`);

  releaseFirst();
  const finished = await router.routeWait({ task_id: first.task_id, wait_sec: 5 });
  assert.equal(finished.status, 'ok');
});

test('shared sync_deadline_sec caps primary plus fallback attempt budget', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 10,
    auto_background_on_sync_deadline: false,
    explore: {
      model: 'opencode-go/hy4-flash',
      variant: 'none',
      reasoning_effort: 'none',
      timeout_sec: 600,
      max_context_hint: 983040,
    },
    fallback_chain: [
      { name: 'fallback_1_paid', model: 'opencode-go/deepseek-v4.1-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, max_context_hint: 1000000 },
      { name: 'fallback_2_paid', model: 'opencode-go/glm-5.3-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, max_context_hint: 1000000 },
    ],
  });
  let clock = 1700000000000;
  const observed = [];
  const router = createRouter({
    configPath,
    now: () => clock,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args, opts) => {
      observed.push({ model: modelFromArgs(args), timeoutSec: opts.timeoutSec });
      const consumedMs = observed.length === 1 ? 6000 : 4000;
      clock += consumedMs;
      return {
        exitCode: 124,
        stdout: '',
        stderr: '',
        timedOut: true,
        durationMs: consumedMs,
      };
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeExplore({ question: 'Budget capped?', workspace_dir: dir });
  assert.equal(res.status, 'failed');
  assert.equal(res.deadline_exceeded, true);
  assert.match(res.summary, /Sync deadline exceeded/);
  assert.deepEqual(observed, [
    { model: 'opencode-go/hy4-flash#none', timeoutSec: 10 },
    { model: 'opencode-go/deepseek-v4.1-flash#high', timeoutSec: 4 },
  ]);
  assert.ok(clock - 1700000000000 <= 10000, 'total budget must not exceed sync_deadline_sec');
});

test('NDJSON progress tracker extracts session, files, tools, and text; timeout returns 0-token progress without LLM call', async () => {
  const events = [
    stepStartEvent('ses_progress'),
    {
      type: 'tool_use',
      timestamp: 101,
      sessionID: 'ses_progress',
      part: {
        type: 'tool',
        tool: 'read',
        callID: 'call-1',
        state: { input: { filePath: 'src/a.js' }, status: 'completed' },
      },
    },
    {
      type: 'tool_use',
      timestamp: 102,
      sessionID: 'ses_progress',
      part: {
        type: 'tool',
        tool: 'read',
        callID: 'call-1',
        state: { input: { filePath: 'src/a.js' }, status: 'completed' },
      },
    },
    {
      type: 'tool_use',
      timestamp: 103,
      sessionID: 'ses_progress',
      part: {
        type: 'tool',
        tool: 'edit',
        callID: 'call-2',
        state: { input: { filePath: 'src/b.js', oldString: 'x' }, status: 'completed' },
      },
    },
    {
      type: 'tool_use',
      timestamp: 104,
      sessionID: 'ses_progress',
      part: {
        type: 'tool',
        tool: 'bash',
        callID: 'call-3',
        state: { input: { command: 'npm test' }, status: 'completed' },
      },
    },
    textEvent('Refactoring the parser step by step', 'ses_progress'),
  ];
  const rawProgress = ndjson(events);
  const tracker = createNdjsonProgressTracker();
  const firstLineEnd = rawProgress.indexOf('\n') + 1;
  tracker.push(rawProgress.slice(0, firstLineEnd + 15));
  tracker.push(rawProgress.slice(firstLineEnd + 15));
  const snapshot = tracker.finish();
  const extracted = extractNdjsonProgress(rawProgress);
  for (const progress of [snapshot, extracted]) {
    assert.equal(progress.session_id, 'ses_progress');
    assert.deepEqual(progress.files_read, ['src/a.js']);
    assert.deepEqual(progress.files_edited, ['src/b.js']);
    assert.equal(progress.last_tool.name, 'bash');
    assert.equal(progress.last_tool.target, 'npm test');
    assert.equal(progress.tool_calls_count, 3);
    assert.match(progress.last_text, /Refactoring the parser step by step/);
  }

  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 0,
    coder: {
      model: 'opencode-go/deepseek-v4.1-flash',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 600,
      max_context_hint: 1000000,
      max_fix_rounds: 2,
    },
    fallback_chain: [
      { name: 'fallback_1_paid', model: 'opencode/deepseek-v4.1-flash-free', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, max_context_hint: 200000 },
    ],
  });
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args, opts) => {
      calls.push({ args, timeoutSec: opts.timeoutSec });
      return {
        exitCode: 124,
        stdout: ndjson([
          stepStartEvent('ses_ndjson_timeout'),
          {
            type: 'tool_use',
            timestamp: 201,
            sessionID: 'ses_ndjson_timeout',
            part: {
              type: 'tool',
              tool: 'edit',
              callID: 'edit-1',
              state: { input: { filePath: 'src/parser.mjs' }, status: 'completed' },
            },
          },
          textEvent('Refactored parser before timeout', 'ses_ndjson_timeout'),
        ]),
        stderr: '',
        timedOut: true,
        durationMs: 600000,
      };
    },
    execCommand: makeFakeExec({
      'git status --short': { stdout: ' M src/parser.mjs\n' },
      'git diff --stat': { stdout: ' src/parser.mjs | 10 +++++-----\n' },
    }),
  });

  const res = await router.routeImplement({
    spec: 'Refactor parser',
    workspace_dir: dir,
    allowed_files: ['src/parser.mjs'],
  });
  assert.equal(res.status, 'timed_out');
  assert.equal(res.timed_out, true);
  assert.equal(calls.length, 1, '0-token NDJSON progress must not make a second LLM call');
  assert.equal(res.progress_check.attempted, true);
  assert.equal(res.progress_check.mode, 'ndjson');
  assert.equal(res.progress_check.ok, true);
  assert.equal(res.progress_check.timeout_sec, 0);
  assert.equal(res.progress_check.model_used, null);
  assert.equal(res.progress_check.progress.session_id, 'ses_ndjson_timeout');
  assert.deepEqual(res.progress_check.progress.files_edited, ['src/parser.mjs']);
  assert.equal(res.progress_check.progress.tool_calls_count, 1);
  assert.match(res.progress_check.progress.last_text, /Refactored parser before timeout/);
  assert.match(res.progress_check.report, /session_id: ses_ndjson_timeout/);
  assert.match(res.progress_check.report, /files_edited: src\/parser\.mjs/);
  assert.equal(res.progress.session_id, 'ses_ndjson_timeout');
});

test('idle timeout kills a silent process with 124/idleTimedOut and runTierSequence falls back to the next tier', async () => {
  const fakeSpawn = makeFakeSpawn(() => ({
    hang: true,
    onKill: (_signal, child) => {
      child.emit('close', null);
    },
  }));
  const directRes = await runOpenCodeProcess(
    { args: ['run', '--model', 'm#none', 'prompt'], cwd: makeTmpDir(), timeoutSec: 10, idleTimeoutSec: 0.05 },
    { spawn: fakeSpawn },
  );
  assert.equal(directRes.idleTimedOut, true);
  assert.equal(directRes.timedOut, true);
  assert.equal(directRes.exitCode, 124);
  assert.ok(fakeSpawn.calls[0].child.killSignals.includes('SIGKILL'));

  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, { idle_timeout_sec: 0.05, sync_deadline_sec: 0 });
  const fallbackSpawn = makeFakeSpawn((call) => {
    const model = modelFromArgs(call.args);
    if (model === 'opencode-go/hy4-flash#none') {
      return {
        hang: true,
        onKill: (_signal, child) => {
          child.emit('close', null);
        },
      };
    }
    return {
      stdout: ndjson([textEvent('IDLE_FALLBACK_OK'), stepFinishEvent()]),
      exitCode: 0,
    };
  });
  const router = createRouter({
    configPath,
    spawn: fallbackSpawn,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
  });
  const res = await router.routeExplore({ question: 'Fallback after idle', workspace_dir: dir });
  assert.equal(res.status, 'ok');
  assert.equal(res.fallback_level, 1);
  assert.equal(res.model_used, 'opencode/deepseek-v4.1-flash-free#high');
  assert.match(res.summary, /IDLE_FALLBACK_OK/);
  assert.equal(fallbackSpawn.calls.length, 2);
  assert.ok(fallbackSpawn.calls[0].child.killSignals.includes('SIGKILL'));
  assert.ok(res.fallback_reasons.some((reason) => /idle_timeout/i.test(reason)));
});

test('per-request idle_timeout_sec overrides config idle timeout and reaches runOpenCodeProcess', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 0,
    idle_timeout_sec: 0,
    fallback_chain: [],
    explore: {
      model: 'opencode/hy4-flash-free',
      variant: 'medium',
      reasoning_effort: 'medium',
      timeout_sec: 60,
      max_context_hint: 983040,
    },
  });
  const fakeSpawn = makeFakeSpawn(() => ({
    hang: true,
    onKill: (_signal, child) => {
      child.emit('close', null);
    },
  }));
  const router = createRouter({
    configPath,
    spawn: fakeSpawn,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
  });
  const startedAt = Date.now();
  const res = await router.routeExplore({
    question: 'Per-request idle timeout',
    workspace_dir: dir,
    idle_timeout_sec: 0.05,
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.timed_out, true);
  assert.equal(fakeSpawn.calls.length, 1);
  assert.ok(fakeSpawn.calls[0].child.killSignals.includes('SIGKILL'));
  assert.ok(Date.now() - startedAt < 2000, 'per-request idle timeout must stop the hung child quickly');
});

test('runOpenCodeProcess captures a final NDJSON line without trailing newline', async () => {
  const raw = JSON.stringify({
    type: 'text',
    timestamp: 1,
    sessionID: 'ses_no_newline',
    part: { type: 'text', text: 'FINAL_LINE_NO_NEWLINE' },
  });
  const fakeSpawn = makeFakeSpawn(() => ({ stdout: raw, exitCode: 0 }));
  const res = await runOpenCodeProcess(
    { args: ['run', '--model', 'm', 'prompt'], cwd: makeTmpDir(), timeoutSec: 5 },
    { spawn: fakeSpawn },
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.progress.session_id, 'ses_no_newline');
  assert.match(res.progress.last_text, /FINAL_LINE_NO_NEWLINE/);
});

test('writeFreeTierCooldown atomically preserves a longer existing expiry and reason', () => {
  const dir = makeTmpDir();
  const t0 = 1700000000000;
  const longer = writeFreeTierCooldown(dir, {
    now: t0,
    durationMs: 7200 * 1000,
    reason: 'FreeLimitGoActiveError: switch to Go model',
  });
  assert.ok(longer);
  const shorter = writeFreeTierCooldown(dir, {
    now: t0 + 1000,
    durationMs: 1800 * 1000,
    reason: '429 Too Many Requests',
  });
  assert.ok(shorter);
  assert.equal(shorter.until, t0 + 7200 * 1000);
  assert.equal(shorter.reason, longer.reason);
  const cooldownFile = path.join(dir, '.free-tier-cooldown.json');
  const onDisk = JSON.parse(fs.readFileSync(cooldownFile, 'utf8'));
  assert.equal(onDisk.until, t0 + 7200 * 1000);
  assert.equal(onDisk.reason, longer.reason);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')),
    [],
  );
});

test('taskSemaphore wait is bounded by sync_deadline_sec', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 1.5,
    auto_background_on_sync_deadline: false,
    concurrency: { max_parallel_tasks: 1 },
    fallback_chain: [],
    explore: {
      model: 'opencode/hy4-flash-free',
      variant: 'medium',
      reasoning_effort: 'medium',
      timeout_sec: 60,
      max_context_hint: 983040,
    },
  });
  let releaseFirst;
  const gate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => {
    markFirstStarted = resolve;
  });
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args, opts) => {
      calls.push({ args, opts });
      markFirstStarted();
      await gate;
      return {
        exitCode: 0,
        stdout: ndjson([
          textEvent('FIRST_OK', 'ses_first'),
          stepFinishEvent({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, 'ses_first'),
        ]),
        stderr: '',
        timedOut: false,
        durationMs: 5,
      };
    },
    execCommand: makeFakeExec(),
  });
  const firstPromise = router.routeExplore({
    question: 'hold semaphore',
    workspace_dir: dir,
    timeout_sec: 30,
  });
  await firstStarted;
  const startedAt = Date.now();
  const second = await router.routeExplore({ question: 'queued behind deadline', workspace_dir: dir });
  const elapsed = Date.now() - startedAt;
  assert.equal(second.deadline_exceeded, true);
  assert.equal(calls.length, 1, 'queued dispatch must not spawn once the sync deadline expires');
  assert.ok(elapsed < 4000, `taskSemaphore wait should be bounded by deadline (waited ${elapsed}ms)`);
  releaseFirst();
  const first = await firstPromise;
  assert.equal(first.status, 'ok');
});

test('warm server detection and --server args; coder_fast profile selects its own chain', async () => {
  const warmUrl = 'http://127.0.0.1:4099';
  const probes = [];
  const dir = makeTmpDir();
  const direct = await detectHotServer(
    {
      opencode_server_url: 'http://127.0.0.1:9',
      log_dir: path.join(dir, 'logs'),
      warm_server: { enabled: true, auto_start: false, host: '127.0.0.1', port: 4099, startup_timeout_ms: 100 },
    },
    {
      probeUrl: async (url) => {
        probes.push(url);
        return url === warmUrl;
      },
      execCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    },
  );
  assert.deepEqual(direct, { online: true, url: warmUrl, mode: 'warm-server', password: null });
  assert.ok(probes.includes(warmUrl));

  const { configPath } = writeConfig(dir, {
    opencode_server_url: 'http://127.0.0.1:9',
    warm_server: { enabled: true, auto_start: false, host: '127.0.0.1', port: 4099, startup_timeout_ms: 100 },
    sync_deadline_sec: 0,
  });
  const fakeSpawn = makeFakeSpawn(() => ({
    stdout: ndjson([textEvent('WARM_OK'), stepFinishEvent()]),
    exitCode: 0,
  }));
  const router = createRouter({
    configPath,
    spawn: fakeSpawn,
    probeUrl: async (url) => url === warmUrl,
    execCommand: makeFakeExec(),
  });
  const warmRes = await router.routeExplore({ question: 'warm?', workspace_dir: dir });
  assert.equal(warmRes.status, 'ok');
  const warmArgs = fakeSpawn.calls[0].args;
  assert.equal(warmArgs[warmArgs.indexOf('--server') + 1], warmUrl);
  assert.ok(!warmArgs.includes('--standalone'));

  const fastDir = makeTmpDir();
  const { configPath: fastConfigPath } = writeConfig(fastDir, { sync_deadline_sec: 0 });
  const fastCalls = [];
  const fastRouter = createRouter({
    configPath: fastConfigPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args, opts) => {
      const model = modelFromArgs(args);
      fastCalls.push({ model, timeoutSec: opts.timeoutSec });
      if (model === 'opencode/deepseek-v4.1-flash-free#low') return rateLimitFailure();
      return okText('FAST_FALLBACK_OK');
    },
    execCommand: makeFakeExec(),
  });
  const fastRes = await fastRouter.routeImplement({
    spec: 'Fast implementation',
    workspace_dir: fastDir,
    profile: 'coder_fast',
  });
  assert.equal(fastRes.status, 'ok');
  assert.equal(fastRes.model_used, 'opencode-go/deepseek-v4.1-flash#low');
  assert.deepEqual(fastCalls, [
    { model: 'opencode/deepseek-v4.1-flash-free#low', timeoutSec: 180 },
    { model: 'opencode-go/deepseek-v4.1-flash#low', timeoutSec: 180 },
  ]);
});

test('prefer_paid skips free tiers, extended go-active cooldown differs from standard cooldown, and explore prompt has large-file rule', async () => {
  const dir = makeTmpDir();
  const chain = [
    { name: 'free_tier', model: 'opencode/hy4-flash-free', variant: 'medium', reasoning_effort: 'medium', timeout_sec: 300, max_context_hint: 983040, free: true },
    { name: 'paid_tier', model: 'opencode-go/hy4-flash', variant: 'medium', reasoning_effort: 'medium', timeout_sec: 300, max_context_hint: 983040, free: false },
  ];
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 0,
    explore: { model: 'opencode/hy4-flash-free', variant: 'medium', reasoning_effort: 'medium', single_chain: chain },
  });
  const paidCalls = [];
  const paidSpawn = makeFakeSpawn((call) => {
    paidCalls.push(modelFromArgs(call.args));
    return { stdout: ndjson([textEvent('PAID_ONLY'), stepFinishEvent()]), exitCode: 0 };
  });
  const router = createRouter({
    configPath,
    spawn: paidSpawn,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
  });
  const paidRes = await router.routeExplore({
    question: 'Prefer paid please',
    workspace_dir: dir,
    prefer_paid: true,
    target_paths: ['huge.log'],
  });
  assert.equal(paidRes.status, 'ok');
  assert.deepEqual(paidCalls, ['opencode-go/hy4-flash#medium']);
  assert.ok(paidRes.fallback_reasons.some((r) => /prefer_paid enabled/.test(r)));
  const prompt = paidSpawn.calls[0].args[paidSpawn.calls[0].args.length - 1];
  assert.match(prompt, /MANDATORY large-file rule/);
  assert.match(prompt, />100KB/);
  assert.match(prompt, /NEVER read them sequentially/);
  assert.match(prompt, /read-only shell\/script commands/);
  assert.match(prompt, /rg, head\/tail, wc -l, jq, python3 -c, node -e, sqlite3/);

  // Config-level prefer_paid also skips free tiers by default.
  const configPaidDir = makeTmpDir();
  const { configPath: configPaidPath } = writeConfig(configPaidDir, {
    sync_deadline_sec: 0,
    prefer_paid: true,
    explore: { model: 'opencode/hy4-flash-free', variant: 'medium', reasoning_effort: 'medium', single_chain: chain },
  });
  const configPaidCalls = [];
  const configPaidRouter = createRouter({
    configPath: configPaidPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      configPaidCalls.push(modelFromArgs(args));
      return okText('CONFIG_PAID');
    },
    execCommand: makeFakeExec(),
  });
  const configPaidRes = await configPaidRouter.routeExplore({ question: 'Config prefer paid', workspace_dir: configPaidDir });
  assert.equal(configPaidRes.status, 'ok');
  assert.deepEqual(configPaidCalls, ['opencode-go/hy4-flash#medium']);

  // Standard free-limit cooldown vs extended FreeLimitGoActiveError cooldown.
  const cooldownDir = makeTmpDir();
  const { configPath: cooldownConfigPath } = writeConfig(cooldownDir, {
    sync_deadline_sec: 0,
    free_tier_cooldown_sec: 1800,
    free_tier_go_active_cooldown_sec: 7200,
    explore: { model: 'opencode/hy4-flash-free', variant: 'medium', reasoning_effort: 'medium', single_chain: chain },
  });
  let mode = 'standard';
  const rawStandard = ndjson([
    {
      type: 'error',
      timestamp: 1,
      sessionID: 'ses_std',
      error: {
        type: 'provider.free-limit',
        message: 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.',
        status: 429,
        response: {
          body: JSON.stringify({
            type: 'error',
            error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached...' },
          }),
        },
      },
    },
  ]);
  const rawGoActive = ndjson([
    {
      type: 'error',
      timestamp: 1,
      sessionID: 'ses_go',
      error: {
        type: 'provider.go-active',
        message: 'OpenCode Go is active. Switch to an OpenCode Go model to keep going.',
        status: 429,
        response: {
          body: JSON.stringify({
            type: 'error',
            error: {
              type: 'FreeLimitGoActiveError',
              message: 'Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going...',
            },
          }),
        },
        retryAfterMs: 4331000,
      },
    },
  ]);
  const cooldownSpawn = makeFakeSpawn((call) => {
    if (modelFromArgs(call.args).startsWith('opencode/')) {
      return { stdout: mode === 'standard' ? rawStandard : rawGoActive, exitCode: 1 };
    }
    return { stdout: ndjson([textEvent('COOLDOWN_PAID_OK'), stepFinishEvent()]), exitCode: 0 };
  });
  const fixedNow = 1767300000000;
  const cooldownRouter = createRouter({
    configPath: cooldownConfigPath,
    spawn: cooldownSpawn,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
    now: () => fixedNow,
  });
  const cooldownFile = path.join(cooldownDir, 'logs', '.free-tier-cooldown.json');
  const standardRes = await cooldownRouter.routeExplore({
    question: 'standard limit',
    workspace_dir: cooldownDir,
    conversation_id: 'global',
  });
  assert.equal(standardRes.status, 'ok');
  const standardData = JSON.parse(fs.readFileSync(cooldownFile, 'utf8'));
  assert.equal(standardData.duration_ms, 1800 * 1000);
  assert.equal(standardData.until, fixedNow + 1800 * 1000);

  fs.rmSync(cooldownFile, { force: true });
  mode = 'go-active';
  const goActiveRes = await cooldownRouter.routeExplore({
    question: 'go active limit',
    workspace_dir: cooldownDir,
    conversation_id: 'global',
  });
  assert.equal(goActiveRes.status, 'ok');
  const goActiveData = JSON.parse(fs.readFileSync(cooldownFile, 'utf8'));
  assert.equal(goActiveData.duration_ms, 7200 * 1000);
  assert.equal(goActiveData.until, fixedNow + 7200 * 1000);
  assert.ok(goActiveData.duration_ms > standardData.duration_ms);
});

test('routerTask and routerRecentTasks retrieve completed tasks across router reloads', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, { sync_deadline_sec: 0 });
  let callIndex = 0;
  const fakeSpawn = makeFakeSpawn((call) => {
    callIndex += 1;
    const prompt = call.args[call.args.length - 1];
    const n = prompt.includes('first question') ? 1 : 2;
    return {
      stdout: ndjson([
        textEvent(`HISTORY_SUMMARY_${n}`, `ses_history_${n}`),
        stepFinishEvent(),
      ]),
      exitCode: 0,
    };
  });
  const router1 = createRouter({
    configPath,
    spawn: fakeSpawn,
    probeUrl: async () => false,
    execCommand: makeFakeExec(),
  });
  const firstRes = await router1.routeExplore({ question: 'first question', workspace_dir: dir });
  assert.equal(firstRes.status, 'ok');
  const secondRes = await router1.routeExplore({ question: 'second question', workspace_dir: dir });
  assert.equal(secondRes.status, 'ok');
  assert.equal(callIndex, 2);
  const recentBeforeReload = router1.routerRecentTasks({ limit: 10 });
  assert.equal(recentBeforeReload.length, 2);
  const firstTask = recentBeforeReload.find((t) => t.summary && t.summary.includes('HISTORY_SUMMARY_1'));
  const secondTask = recentBeforeReload.find((t) => t.summary && t.summary.includes('HISTORY_SUMMARY_2'));
  assert.ok(firstTask && secondTask);
  assert.ok(fs.existsSync(path.join(dir, 'logs', 'dashboard-state.json')));

  const router2 = createRouter({ configPath });
  const loaded = router2.loadConfig();
  assert.equal(loaded.log_dir, path.join(dir, 'logs'));
  const persistedFirst = router2.routerTask({ task_id: firstTask.id });
  assert.ok(persistedFirst, 'completed task should be retrievable after reload');
  assert.equal(persistedFirst.task_id, firstTask.id);
  assert.equal(persistedFirst.status, 'ok');
  assert.equal(persistedFirst.session_id, 'ses_history_1');
  assert.match(persistedFirst.summary, /HISTORY_SUMMARY_1/);
  assert.ok(persistedFirst.log_path && fs.existsSync(persistedFirst.log_path));
  assert.ok(Array.isArray(persistedFirst.modified_files));

  const recentLimited = router2.routerRecentTasks({ limit: 1 });
  assert.equal(recentLimited.length, 1);
  assert.equal(recentLimited[0].id, secondTask.id);
  assert.equal(recentLimited[0].task_id, secondTask.id);
  const recentAll = router2.routerRecentTasks({ limit: 5 });
  assert.equal(recentAll.length, 2);
  assert.deepEqual(recentAll.map((t) => t.id).sort(), [firstTask.id, secondTask.id].sort());
});

test('variant_unavailable strips #medium from model and caches unavailable variant across calls', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 0,
    explore: {
      model: 'opencode-go/hy4-flash#medium',
      variant: 'medium',
      reasoning_effort: 'medium',
      timeout_sec: 300,
      max_context_hint: 983040,
      single_chain: [
        {
          name: 'explore_variant_model',
          model: 'opencode-go/hy4-flash#medium',
          variant: 'medium',
          reasoning_effort: 'medium',
          timeout_sec: 300,
          max_context_hint: 983040,
          free: false,
        },
      ],
    },
    fallback_chain: [],
  });
  const rawVariant = ndjson([errorEvent('Variant unavailable for opencode-go/hy4-flash#medium')]);
  const rawOk = ndjson([textEvent('BASE_MODEL_OK'), stepFinishEvent()]);
  const calls = [];
  const fakeSpawn = makeFakeSpawn((call) => {
    const spec = modelFromArgs(call.args);
    calls.push(spec);
    if (spec === 'opencode-go/hy4-flash#medium') return { stdout: rawVariant, exitCode: 1 };
    return { stdout: rawOk, exitCode: 0 };
  });
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => false,
    configPath,
  });

  const first = await router.routeExplore({ workspace_dir: dir, question: 'first variant call' });
  assert.equal(first.status, 'ok');
  assert.equal(first.model_used, 'opencode-go/hy4-flash');
  assert.deepEqual(calls, ['opencode-go/hy4-flash#medium', 'opencode-go/hy4-flash']);

  const cacheFile = path.join(dir, 'logs', '.variant-unavailable-cache.json');
  assert.ok(fs.existsSync(cacheFile), 'variant unavailable cache file should be written');
  const cacheData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.ok(cacheData.entries && cacheData.entries['opencode-go/hy4-flash#medium']);
  assert.ok(Number.isFinite(cacheData.entries['opencode-go/hy4-flash#medium'].until));

  calls.length = 0;
  const second = await router.routeExplore({ workspace_dir: dir, question: 'second variant call' });
  assert.equal(second.status, 'ok');
  assert.equal(second.model_used, 'opencode-go/hy4-flash');
  assert.deepEqual(
    calls,
    ['opencode-go/hy4-flash'],
    'cached unavailable variant should skip the failed #medium retry and call the stripped model directly',
  );
  assert.ok(second.fallback_reasons.some((r) => /variant_unavailable cached/i.test(r)));
});

test('conversation-scoped free->paid switching isolates conversations and keeps global cooldown compatible', async () => {
  assert.equal(resolveConversationKey({ conversation_id: 'conv-A' }), 'conv-A');
  assert.equal(resolveConversationKey({ conversation_id: '  conv-trim  ' }), 'conv-trim');
  assert.equal(resolveConversationKey({}, { defaultConversationId: 'conv-default' }), 'conv-default');
  assert.equal(resolveConversationKey({ conversation_id: 'global' }), 'global');

  const dir = makeTmpDir();
  const chain = [
    {
      name: 'explore_free',
      model: 'opencode/hy4-flash-free',
      variant: 'medium',
      reasoning_effort: 'medium',
      timeout_sec: 300,
      max_context_hint: 983040,
      free: true,
    },
    {
      name: 'explore_paid',
      model: 'opencode-go/hy4-flash',
      variant: 'medium',
      reasoning_effort: 'medium',
      timeout_sec: 300,
      max_context_hint: 983040,
      free: false,
    },
  ];
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 0,
    explore: { model: 'opencode/hy4-flash-free', variant: 'medium', reasoning_effort: 'medium', single_chain: chain },
    fallback_chain: [],
  });
  const rawGoActive = ndjson([
    {
      type: 'error',
      timestamp: 1,
      sessionID: 'ses_conv_go',
      error: {
        type: 'provider.go-active',
        message: 'OpenCode Go is active. Switch to an OpenCode Go model to keep going.',
        status: 429,
        response: {
          body: JSON.stringify({
            type: 'error',
            error: {
              type: 'FreeLimitGoActiveError',
              message: 'Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going...',
            },
          }),
        },
        retryAfterMs: 4331000,
      },
    },
  ]);
  const rawFreeOk = ndjson([textEvent('CONV_FREE_OK'), stepFinishEvent()]);
  const rawPaidOk = ndjson([textEvent('CONV_PAID_OK'), stepFinishEvent()]);
  const calls = [];
  let freeShouldFail = true;
  const fakeSpawn = makeFakeSpawn((call) => {
    const spec = modelFromArgs(call.args);
    calls.push(spec);
    if (spec.startsWith('opencode/')) {
      if (freeShouldFail) return { stdout: rawGoActive, exitCode: 1 };
      return { stdout: rawFreeOk, exitCode: 0 };
    }
    return { stdout: rawPaidOk, exitCode: 0 };
  });
  const fixedNow = 1767400000000;
  const router = createRouter({
    configPath,
    spawn: fakeSpawn,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
    now: () => fixedNow,
  });

  const a1 = await router.routeExplore({
    workspace_dir: dir,
    question: 'conversation A first call',
    conversation_id: 'conv-A',
  });
  assert.equal(a1.status, 'ok');
  assert.equal(a1.model_used, 'opencode-go/hy4-flash#medium');
  assert.deepEqual(calls, ['opencode/hy4-flash-free#medium', 'opencode-go/hy4-flash#medium']);

  const cooldownFile = path.join(dir, 'logs', '.free-tier-cooldown.json');
  const firstData = JSON.parse(fs.readFileSync(cooldownFile, 'utf8'));
  assert.ok(firstData.conversations && firstData.conversations['conv-A']);
  assert.equal(firstData.conversations['conv-A'].until, fixedNow + 86400 * 1000);
  assert.equal(firstData.until, undefined, 'conversation cooldown must not arm the global top-level entry');

  calls.length = 0;
  const a2 = await router.routeExplore({
    workspace_dir: dir,
    question: 'conversation A second call',
    conversation_id: 'conv-A',
  });
  assert.equal(a2.status, 'ok');
  assert.equal(a2.model_used, 'opencode-go/hy4-flash#medium');
  assert.deepEqual(calls, ['opencode-go/hy4-flash#medium'], 'conversation A should skip free after switching to paid');
  assert.ok(a2.fallback_reasons.some((r) => /cooldown/i.test(r)));

  calls.length = 0;
  freeShouldFail = false;
  const b1 = await router.routeExplore({
    workspace_dir: dir,
    question: 'conversation B first call',
    conversation_id: 'conv-B',
  });
  assert.equal(b1.status, 'ok');
  assert.equal(b1.model_used, 'opencode/hy4-flash-free#medium');
  assert.deepEqual(calls, ['opencode/hy4-flash-free#medium'], 'conversation B must still try free first');

  // Global fallback remains backward-compatible with the legacy top-level cooldown shape.
  const globalDir = makeTmpDir();
  const { configPath: globalConfigPath } = writeConfig(globalDir, {
    sync_deadline_sec: 0,
    free_tier_cooldown_sec: 1800,
    explore: { model: 'opencode/hy4-flash-free', variant: 'medium', reasoning_effort: 'medium', single_chain: chain },
    fallback_chain: [],
  });
  const rawFreeLimit = ndjson([
    {
      type: 'error',
      timestamp: 1,
      sessionID: 'ses_global_free_limit',
      error: {
        type: 'provider.free-limit',
        message: 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.',
        status: 429,
        response: {
          body: JSON.stringify({
            type: 'error',
            error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached...' },
          }),
        },
      },
    },
  ]);
  const globalCalls = [];
  let globalFreeFail = true;
  const globalSpawn = makeFakeSpawn((call) => {
    const spec = modelFromArgs(call.args);
    globalCalls.push(spec);
    if (spec.startsWith('opencode/')) {
      if (globalFreeFail) return { stdout: rawFreeLimit, exitCode: 1 };
      return { stdout: rawFreeOk, exitCode: 0 };
    }
    return { stdout: rawPaidOk, exitCode: 0 };
  });
  const globalNow = 1767500000000;
  const globalRouter = createRouter({
    configPath: globalConfigPath,
    spawn: globalSpawn,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
    now: () => globalNow,
  });
  const g1 = await globalRouter.routeExplore({
    workspace_dir: globalDir,
    question: 'global fallback first',
    conversation_id: 'global',
  });
  assert.equal(g1.status, 'ok');
  assert.equal(g1.model_used, 'opencode-go/hy4-flash#medium');
  assert.deepEqual(globalCalls, ['opencode/hy4-flash-free#medium', 'opencode-go/hy4-flash#medium']);
  const globalCooldownFile = path.join(globalDir, 'logs', '.free-tier-cooldown.json');
  const globalData = JSON.parse(fs.readFileSync(globalCooldownFile, 'utf8'));
  assert.equal(globalData.until, globalNow + 1800 * 1000);
  assert.equal(globalData.duration_ms, 1800 * 1000);
  const globalCooldown = readFreeTierCooldown(path.join(globalDir, 'logs'));
  assert.equal(globalCooldown.until, globalNow + 1800 * 1000);
  assert.equal(globalCooldown.duration_ms, 1800 * 1000);

  globalCalls.length = 0;
  globalFreeFail = false;
  const g2 = await globalRouter.routeExplore({
    workspace_dir: globalDir,
    question: 'global fallback second',
    conversation_id: 'global',
  });
  assert.equal(g2.status, 'ok');
  assert.equal(g2.model_used, 'opencode-go/hy4-flash#medium');
  assert.deepEqual(globalCalls, ['opencode-go/hy4-flash#medium']);
});

test('Semaphore.release(token) is idempotent and never affects other active holders', async () => {
  const semaphore = createSemaphore(2);
  const tokenA = await semaphore.acquire({ label: 'holder-a' });
  const tokenB = await semaphore.acquire({ label: 'holder-b' });
  assert.equal(semaphore.active, 2);
  assert.equal(semaphore.getHolders().length, 2);

  semaphore.release('sem-unknown-token');
  assert.equal(semaphore.active, 2, 'unknown token must not decrement active');
  assert.deepEqual(
    semaphore.getHolders().map((h) => h.token).sort(),
    [tokenA, tokenB].sort(),
  );

  semaphore.release(tokenA);
  assert.equal(semaphore.active, 1);
  assert.deepEqual(semaphore.getHolders().map((h) => h.token), [tokenB]);

  semaphore.release(tokenA);
  semaphore.release('sem-unknown-token');
  assert.equal(semaphore.active, 1, 'already released token must not decrement active twice');
  assert.deepEqual(
    semaphore.getHolders().map((h) => h.token),
    [tokenB],
    'already released token must not evict another active holder',
  );

  const tokenC = await semaphore.acquire({ label: 'holder-c' });
  assert.equal(semaphore.active, 2);
  semaphore.release(tokenA);
  assert.equal(semaphore.active, 2);
  assert.deepEqual(
    semaphore.getHolders().map((h) => h.token).sort(),
    [tokenB, tokenC].sort(),
  );
  semaphore.release(tokenB);
  semaphore.release(tokenC);
  assert.equal(semaphore.active, 0);
  assert.equal(semaphore.getHolders().length, 0);
});

test('auto_background_on_sync_deadline promotes long sync calls and auto_background:false enforces hard deadline', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 0.35,
    auto_background_on_sync_deadline: true,
    fallback_chain: [],
    explore: {
      model: 'opencode-go/hy4-flash',
      variant: 'medium',
      reasoning_effort: 'medium',
      timeout_sec: 300,
      max_context_hint: 983040,
    },
  });
  let releaseRun;
  const runGate = new Promise((resolve) => {
    releaseRun = resolve;
  });
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  let sawAbort = false;
  const calls = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
    runProcess: async (_cmd, args, opts) => {
      calls.push(modelFromArgs(args));
      if (opts?.signal) {
        opts.signal.addEventListener('abort', () => {
          sawAbort = true;
        });
      }
      markStarted();
      await runGate;
      return {
        exitCode: 0,
        stdout: ndjson([textEvent('AUTO_BACKGROUND_DONE'), stepFinishEvent()]),
        stderr: '',
        timedOut: false,
        durationMs: 5,
      };
    },
  });

  const startedAt = Date.now();
  const promoted = await router.routeExplore({ workspace_dir: dir, question: 'slow sync exploration' });
  const elapsed = Date.now() - startedAt;
  assert.equal(promoted.status, 'running');
  assert.equal(promoted.auto_backgrounded, true);
  assert.equal(typeof promoted.task_id, 'string');
  assert.ok(promoted.task_id.length > 0);
  assert.ok(elapsed >= 250, `promotion should wait for the sync deadline (elapsed ${elapsed}ms)`);
  assert.ok(elapsed < 4000, `promotion should return promptly (elapsed ${elapsed}ms)`);
  assert.equal(sawAbort, false, 'promoted task must keep running instead of being aborted');
  await started;
  assert.equal(calls.length, 1);
  const stillRunning = await router.routeWait({ task_id: promoted.task_id, wait_sec: 0.05 });
  assert.equal(stillRunning.status, 'running');
  releaseRun();
  const finished = await router.routeWait({ task_id: promoted.task_id, wait_sec: 5 });
  assert.equal(finished.status, 'ok');
  assert.match(finished.summary, /AUTO_BACKGROUND_DONE/);

  // Hard sync deadline still fires when auto-backgrounding is explicitly disabled.
  const hardDir = makeTmpDir();
  const { configPath: hardConfigPath } = writeConfig(hardDir, {
    sync_deadline_sec: 10,
    explore: {
      model: 'opencode-go/hy4-flash',
      variant: 'none',
      reasoning_effort: 'none',
      timeout_sec: 600,
      max_context_hint: 983040,
    },
    fallback_chain: [
      { name: 'fallback_1_paid', model: 'opencode-go/deepseek-v4.1-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, max_context_hint: 1000000 },
      { name: 'fallback_2_paid', model: 'opencode-go/glm-5.3-flash', variant: 'high', reasoning_effort: 'high', timeout_sec: 600, max_context_hint: 1000000 },
    ],
  });
  let clock = 1700000000000;
  const observed = [];
  const hardRouter = createRouter({
    configPath: hardConfigPath,
    now: () => clock,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
    runProcess: async (_cmd, args, opts) => {
      observed.push({ model: modelFromArgs(args), timeoutSec: opts.timeoutSec });
      const consumedMs = observed.length === 1 ? 6000 : 4000;
      clock += consumedMs;
      return {
        exitCode: 124,
        stdout: '',
        stderr: '',
        timedOut: true,
        durationMs: consumedMs,
      };
    },
  });
  const hard = await hardRouter.routeExplore({
    workspace_dir: hardDir,
    question: 'hard deadline without auto background',
    auto_background: false,
  });
  assert.equal(hard.status, 'failed');
  assert.equal(hard.deadline_exceeded, true);
  assert.equal(hard.auto_backgrounded, undefined);
  assert.match(hard.summary, /Sync deadline exceeded/);
  assert.deepEqual(observed, [
    { model: 'opencode-go/hy4-flash#none', timeoutSec: 10 },
    { model: 'opencode-go/deepseek-v4.1-flash#high', timeoutSec: 4 },
  ]);
});

test('cross-process routeTask/routeWait/routeCancel initialize log_dir, detect dead orphans, and cancel persisted tasks', async () => {
  const dir = makeTmpDir();
  const logDir = path.join(dir, 'logs');
  const { configPath } = writeConfig(dir, {
    log_dir: logDir,
    sync_deadline_sec: 0,
    explore: {
      model: 'opencode-go/hy4-flash',
      variant: 'medium',
      reasoning_effort: 'medium',
      timeout_sec: 300,
      max_context_hint: 983040,
    },
  });

  // A separate router instance persists a running async task to disk.
  let releaseRun;
  const runGate = new Promise((resolve) => {
    releaseRun = resolve;
  });
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const otherRouter = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
    runProcess: async () => {
      markStarted();
      await runGate;
      return {
        exitCode: 0,
        stdout: ndjson([textEvent('CROSS_PROCESS_DONE'), stepFinishEvent()]),
        stderr: '',
        timedOut: false,
        durationMs: 5,
      };
    },
  });
  const running = await otherRouter.routeExplore({
    workspace_dir: dir,
    question: 'persisted cross process task',
    async: true,
  });
  assert.equal(running.status, 'running');
  await started;
  const stateFile = path.join(logDir, 'dashboard-state.json');
  assert.ok(fs.existsSync(stateFile), 'running task should be persisted to disk');

  // Fresh router: no routeExplore/routeImplement was ever called on it.
  const freshRouter = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
  });
  const persisted = freshRouter.routerTask({ task_id: running.task_id, workspace_dir: dir });
  assert.ok(persisted, 'fresh router should initialize log_dir and load persisted task');
  assert.equal(persisted.task_id, running.task_id);
  assert.equal(persisted.status, 'running');

  releaseRun();
  const finished = await freshRouter.routeWait({
    task_id: running.task_id,
    workspace_dir: dir,
    wait_sec: 5,
  });
  assert.equal(finished.status, 'ok');
  assert.match(finished.summary, /CROSS_PROCESS_DONE/);

  const findDeadPid = (startPid = 9999998) => {
    for (let pid = startPid; pid > 1; pid--) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (err && err.code === 'ESRCH') return pid;
      }
    }
    throw new Error('could not find an unused pid for orphan test');
  };
  const deadOwnerPid = findDeadPid(9999998);
  const deadChildPid = findDeadPid(deadOwnerPid - 1);
  otherRouter.stateStore.startTask({
    id: 'task_orphan_cross_process',
    tool: 'route_explore',
    workspace_dir: dir,
    log_dir: logDir,
    input: { question: 'orphan task' },
    owner_pid: deadOwnerPid,
    child_pid: deadChildPid,
    child_pgid: deadChildPid,
  });
  const orphanResult = await freshRouter.routeWait({
    task_id: 'task_orphan_cross_process',
    workspace_dir: dir,
    wait_sec: 1,
  });
  assert.equal(orphanResult.status, 'failed');
  assert.match(orphanResult.summary, /orphan detected/i);
  assert.match(orphanResult.summary, /exited unexpectedly/i);

  // Cross-process cancellation targets a persisted running task and a real child process group.
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  const dummyExit = new Promise((resolve) => {
    dummy.once('exit', (code, signal) => resolve({ code, signal }));
  });
  try {
    await new Promise((resolve, reject) => {
      dummy.once('spawn', resolve);
      dummy.once('error', reject);
    });
    assert.ok(dummy.pid > 0);
    otherRouter.stateStore.startTask({
      id: 'task_cancel_cross_process',
      tool: 'route_explore',
      workspace_dir: dir,
      log_dir: logDir,
      input: { question: 'long running task' },
      owner_pid: process.pid,
      child_pid: dummy.pid,
      child_pgid: dummy.pid,
    });
    const cancelled = await freshRouter.routeCancel({
      task_id: 'task_cancel_cross_process',
      workspace_dir: dir,
    });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.cancelled_cross_process, true);
    assert.equal(cancelled.task_status, 'cancelled');
    assert.equal(cancelled.cancel_reason, 'cancelled_cross_process');

    const afterCancel = freshRouter.routerTask({
      task_id: 'task_cancel_cross_process',
      workspace_dir: dir,
    });
    assert.ok(afterCancel);
    assert.equal(afterCancel.status, 'cancelled');
    assert.equal(afterCancel.cancel_reason, 'cancelled_cross_process');

    const cancelledWait = await freshRouter.routeWait({
      task_id: 'task_cancel_cross_process',
      workspace_dir: dir,
      wait_sec: 0.05,
    });
    assert.equal(cancelledWait.status, 'cancelled');

    const exitResult = await Promise.race([
      dummyExit,
      sleep(3000).then(() => null),
    ]);
    assert.ok(exitResult, 'cross-process cancelled child process should terminate');
  } finally {
    try {
      process.kill(-dummy.pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
    try {
      process.kill(dummy.pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
});

test('cross-process cancelled task is not resurrected when live owner calls finishTask', () => {
  const dir = makeTmpDir();
  const logDir = path.join(dir, 'logs');
  const ownerStore = createStateStore({ logDir, persist: true });
  ownerStore.startTask({
    id: 'task_cancel_guard',
    tool: 'route_explore',
    workspace_dir: dir,
    log_dir: logDir,
    input: { question: 'long running task' },
  });
  assert.equal(ownerStore.getTask('task_cancel_guard', { reload: false }).status, 'running');

  const cancellerStore = createStateStore({ logDir, persist: true });
  cancellerStore.ensureFreshState();
  const cancelled = cancellerStore.finishTask('task_cancel_guard', {
    status: 'cancelled',
    summary: 'Cancelled (cross-process)',
    error: 'Cancelled',
    cancel_reason: 'cancelled_cross_process',
  });
  assert.equal(cancelled.status, 'cancelled');

  // Live owner still has the task as running in memory and now completes it.
  const staleFinish = ownerStore.finishTask('task_cancel_guard', {
    status: 'ok',
    summary: 'LIVE_OWNER_STALE_OK',
    session_id: 'ses_stale',
  });
  assert.equal(staleFinish.status, 'cancelled');
  assert.equal(staleFinish.cancel_reason, 'cancelled_cross_process');
  assert.notEqual(staleFinish.summary, 'LIVE_OWNER_STALE_OK');

  const reloaded = createStateStore({ logDir, persist: true }).getTask('task_cancel_guard');
  assert.equal(reloaded.status, 'cancelled');
  assert.equal(reloaded.cancel_reason, 'cancelled_cross_process');

  const secondFinish = ownerStore.finishTask('task_cancel_guard', { status: 'failed', error: 'boom' });
  assert.equal(secondFinish.status, 'cancelled');
  assert.equal(secondFinish.cancel_reason, 'cancelled_cross_process');
});

test('cross-process routeCancel refuses to signal child PID when child_start_time mismatches', async () => {
  const dir = makeTmpDir();
  const logDir = path.join(dir, 'logs');
  const { configPath } = writeConfig(dir, { log_dir: logDir, sync_deadline_sec: 0 });
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code !== 'ESRCH';
    }
  };
  try {
    await new Promise((resolve, reject) => {
      dummy.once('spawn', resolve);
      dummy.once('error', reject);
    });
    assert.ok(dummy.pid > 0);
    const actualStart = readProcStartTime(dummy.pid);
    const mismatchedStart = actualStart ? `${actualStart}999` : '1';
    const router = createRouter({
      configPath,
      detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
      execCommand: makeFakeExec(),
    });
    router.stateStore.startTask({
      id: 'task_identity_mismatch',
      tool: 'route_explore',
      workspace_dir: dir,
      log_dir: logDir,
      input: { question: 'reused pid' },
      owner_pid: process.pid,
      child_pid: dummy.pid,
      child_pgid: dummy.pid,
      child_start_time: mismatchedStart,
    });
    const res = await router.routeCancel({
      task_id: 'task_identity_mismatch',
      workspace_dir: dir,
    });
    assert.equal(res.status, 'cancelled');
    assert.equal(res.task_status, 'cancelled');
    assert.equal(res.cancel_reason, 'cancelled_cross_process');
    await sleep(100);
    assert.equal(isAlive(dummy.pid), true, 'mismatched child PID must not be signalled');
    const task = router.routerTask({ task_id: 'task_identity_mismatch', workspace_dir: dir });
    assert.equal(task.status, 'cancelled');
  } finally {
    try {
      process.kill(-dummy.pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
    try {
      process.kill(dummy.pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
});

test('variant_unavailable_ttl_sec: 0 disables variant-unavailable caching', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 0,
    variant_unavailable_ttl_sec: 0,
    explore: {
      model: 'opencode-go/hy4-flash#medium',
      variant: 'medium',
      reasoning_effort: 'medium',
      timeout_sec: 300,
      max_context_hint: 983040,
      single_chain: [
        {
          name: 'explore_variant_model',
          model: 'opencode-go/hy4-flash#medium',
          variant: 'medium',
          reasoning_effort: 'medium',
          timeout_sec: 300,
          max_context_hint: 983040,
          free: false,
        },
      ],
    },
    fallback_chain: [],
  });
  const rawVariant = ndjson([errorEvent('Variant unavailable for opencode-go/hy4-flash#medium')]);
  const rawOk = ndjson([textEvent('TTL0_BASE_OK'), stepFinishEvent()]);
  const calls = [];
  const router = createRouter({
    configPath,
    spawn: makeFakeSpawn((call) => {
      const spec = modelFromArgs(call.args);
      calls.push(spec);
      if (spec === 'opencode-go/hy4-flash#medium') return { stdout: rawVariant, exitCode: 1 };
      return { stdout: rawOk, exitCode: 0 };
    }),
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
  });

  const first = await router.routeExplore({ workspace_dir: dir, question: 'ttl zero first' });
  assert.equal(first.status, 'ok');
  assert.deepEqual(calls, ['opencode-go/hy4-flash#medium', 'opencode-go/hy4-flash']);
  const cacheFile = path.join(dir, 'logs', '.variant-unavailable-cache.json');
  assert.equal(fs.existsSync(cacheFile), false, 'ttl=0 must not write variant cache');

  calls.length = 0;
  const second = await router.routeExplore({ workspace_dir: dir, question: 'ttl zero second' });
  assert.equal(second.status, 'ok');
  assert.deepEqual(
    calls,
    ['opencode-go/hy4-flash#medium', 'opencode-go/hy4-flash'],
    'ttl=0 must not skip the variant retry on subsequent calls',
  );
});

test('conversation_paid_ttl_sec: 0 disables conversation-scoped paid caching and falls back to global cooldown', async () => {
  const dir = makeTmpDir();
  const chain = [
    {
      name: 'explore_free',
      model: 'opencode/hy4-flash-free',
      variant: 'medium',
      reasoning_effort: 'medium',
      timeout_sec: 300,
      max_context_hint: 983040,
      free: true,
    },
    {
      name: 'explore_paid',
      model: 'opencode-go/hy4-flash',
      variant: 'medium',
      reasoning_effort: 'medium',
      timeout_sec: 300,
      max_context_hint: 983040,
      free: false,
    },
  ];
  const { configPath } = writeConfig(dir, {
    sync_deadline_sec: 0,
    free_tier_cooldown_sec: 1800,
    conversation_paid_ttl_sec: 0,
    explore: { model: 'opencode/hy4-flash-free', variant: 'medium', reasoning_effort: 'medium', single_chain: chain },
    fallback_chain: [],
  });
  const rawFreeLimit = ndjson([
    {
      type: 'error',
      timestamp: 1,
      sessionID: 'ses_ttl0_free',
      error: {
        type: 'provider.free-limit',
        message: 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.',
        status: 429,
        response: {
          body: JSON.stringify({
            type: 'error',
            error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached...' },
          }),
        },
      },
    },
  ]);
  const rawFreeOk = ndjson([textEvent('TTL0_FREE_OK'), stepFinishEvent()]);
  const rawPaidOk = ndjson([textEvent('TTL0_PAID_OK'), stepFinishEvent()]);
  const calls = [];
  let freeShouldFail = true;
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
    now: () => 1767600000000,
    spawn: makeFakeSpawn((call) => {
      const spec = modelFromArgs(call.args);
      calls.push(spec);
      if (spec.startsWith('opencode/')) {
        if (freeShouldFail) return { stdout: rawFreeLimit, exitCode: 1 };
        return { stdout: rawFreeOk, exitCode: 0 };
      }
      return { stdout: rawPaidOk, exitCode: 0 };
    }),
  });

  const first = await router.routeExplore({
    workspace_dir: dir,
    question: 'conv ttl zero first',
    conversation_id: 'conv-ttl0',
  });
  assert.equal(first.status, 'ok');
  assert.equal(first.model_used, 'opencode-go/hy4-flash#medium');
  assert.deepEqual(calls, ['opencode/hy4-flash-free#medium', 'opencode-go/hy4-flash#medium']);
  const cooldownFile = path.join(dir, 'logs', '.free-tier-cooldown.json');
  const data = JSON.parse(fs.readFileSync(cooldownFile, 'utf8'));
  assert.equal(data.conversations?.['conv-ttl0'], undefined, 'ttl=0 must not write conversation cache');
  assert.equal(data.until, 1767600000000 + 1800 * 1000);
  assert.equal(data.duration_ms, 1800 * 1000);
  const readBack = readFreeTierCooldown(
    path.join(dir, 'logs'),
    { conversation_paid_ttl_sec: 0 },
    { conversationKey: 'conv-ttl0' },
  );
  assert.equal(readBack.until, 1767600000000 + 1800 * 1000);

  calls.length = 0;
  const second = await router.routeExplore({
    workspace_dir: dir,
    question: 'conv ttl zero second',
    conversation_id: 'conv-ttl0',
  });
  assert.equal(second.status, 'ok');
  assert.equal(second.model_used, 'opencode-go/hy4-flash#medium');
  assert.deepEqual(calls, ['opencode-go/hy4-flash#medium']);
  assert.ok(second.fallback_reasons.some((r) => /cooldown/i.test(r)));
});

// ---------------------------------------------------------------------------
// v1.5.0 feature coverage: route_workflow, scoped swarms, router_blackboard
// ---------------------------------------------------------------------------

test('routeWorkflow linear explore->implement->verify->review lifecycle archives blackboard, filters output, and routerStatus exposes v1.5 config', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    workflow: { max_total_reworks: 2, max_final_summary_chars: 600 },
    blackboard: { max_entries_per_scope: 50, enabled: true },
    verify: { timeout_sec: 30 },
  });
  const prompts = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const prompt = args[args.length - 1] || '';
      prompts.push(prompt);
      if (prompt.includes('WF_EXPLORE_QUESTION')) {
        const raw = [
          'Located issue in src/a.js',
          '```blackboard-entries',
          JSON.stringify([
            { type: 'finding', title: 'Located issue', content: 'line 42 in src/a.js' },
          ]),
          '```',
        ].join('\n');
        return {
          exitCode: 0,
          stdout: ndjson([
            textEvent(raw, 'ses_wf_explore'),
            stepFinishEvent(undefined, 'ses_wf_explore'),
          ]),
          stderr: '',
          durationMs: 5,
        };
      }
      if (prompt.includes('WF_IMPLEMENT_SPEC')) {
        return {
          exitCode: 0,
          stdout: ndjson([
            textEvent('Implemented fix in src/a.js', 'ses_wf_impl'),
            stepFinishEvent(undefined, 'ses_wf_impl'),
          ]),
          stderr: '',
          durationMs: 7,
        };
      }
      if (prompt.includes('WF_REVIEW_CONTENT')) {
        const reviewJson = JSON.stringify({
          verdict: 'PASS',
          blocking_issues: [],
          blind_spots: [],
          alternative_approach: null,
          summary: 'Review passed cleanly',
        });
        return {
          exitCode: 0,
          stdout: ndjson([
            textEvent(`\`\`\`json\n${reviewJson}\n\`\`\``, 'ses_wf_review'),
            stepFinishEvent(undefined, 'ses_wf_review'),
          ]),
          stderr: '',
          durationMs: 9,
        };
      }
      throw new Error(`Unexpected workflow prompt: ${prompt.slice(0, 160)}`);
    },
    execCommand: makeFakeExec({
      'git status --short': { stdout: ' M src/a.js\n' },
      'git diff --stat': { stdout: ' src/a.js | 2 +-\n' },
      'npm test': { stdout: 'all 12 tests passed\n', exitCode: 0, durationMs: 12 },
    }),
  });

  const result = await router.routeWorkflow({
    title: 'Linear full lifecycle',
    workspace_dir: dir,
    stages: [
      { id: 'explore', kind: 'explore', question: 'WF_EXPLORE_QUESTION inspect src/a.js' },
      {
        id: 'implement',
        kind: 'implement',
        spec: 'WF_IMPLEMENT_SPEC fix the issue',
        allowed_files: ['src/a.js'],
      },
      { id: 'verify', kind: 'verify', command: 'npm test' },
      { id: 'review', kind: 'review', content: 'WF_REVIEW_CONTENT review the fix', mode: 'spec_review' },
    ],
  });

  assert.equal(result.status, 'ok');
  assert.deepEqual(result.completed_stage_ids, ['explore', 'implement', 'verify', 'review']);
  assert.ok(result.blackboard_id && /^[A-Za-z0-9_-]+$/.test(result.blackboard_id));
  assert.equal(result.blackboard_archived, true);
  assert.equal(result.blackboard_summary.archived, true);
  assert.equal(result.total_reworks, 0);
  assert.deepEqual(result.modified_files, ['src/a.js']);
  assert.equal(prompts.length, 3);

  // Concise filtered output: final summary is bounded, includes stage lines, and strips fences.
  assert.ok(result.summary.length <= 600, `summary length ${result.summary.length} exceeds cap`);
  assert.match(result.summary, /Workflow /);
  assert.match(result.summary, /explore\(explore\): ok/);
  assert.match(result.summary, /review\(review\): ok/);
  assert.doesNotMatch(result.summary, /blackboard-entries/);
  for (const stage of result.stages) {
    assert.doesNotMatch(String(stage.summary || ''), /blackboard-entries/);
  }

  const scope = await router.blackboardStore.getScope(result.blackboard_id);
  assert.equal(scope.archived, true);
  assert.equal(scope.scope_kind, 'workflow');
  assert.ok(
    scope.entries.some((e) => e.type === 'finding' && e.stage_id === 'explore' && e.title === 'Located issue'),
  );
  assert.ok(scope.entries.some((e) => e.type === 'review' && e.stage_id === 'review'));

  const status = await router.routerStatus();
  assert.equal(status.status, 'ok');
  assert.equal(status.workflow.max_stages, 16);
  assert.equal(status.workflow.max_total_reworks, 2);
  assert.equal(status.workflow.max_final_summary_chars, 600);
  assert.equal(status.blackboard.enabled, true);
  assert.equal(status.blackboard.max_entries_per_scope, 50);
});

test('routeWorkflow pause -> L0 blackboard write -> in-place resume, and async routeWorkflow settles via routeWait', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, { fallback_chain: [] });
  let exploreCalls = 0;
  let implementCalls = 0;
  let asyncExploreCalls = 0;
  let resumedImplementPrompt = '';
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const prompt = args[args.length - 1] || '';
      if (prompt.includes('WF_PAUSE_EXPLORE')) {
        exploreCalls += 1;
        return {
          exitCode: 0,
          stdout: ndjson([
            textEvent('Pause workflow explore done', 'ses_pause_explore'),
            stepFinishEvent(undefined, 'ses_pause_explore'),
          ]),
          stderr: '',
          durationMs: 5,
        };
      }
      if (prompt.includes('WF_PAUSE_IMPL')) {
        implementCalls += 1;
        if (implementCalls === 1) {
          return { exitCode: 1, stdout: '', stderr: 'forced first implement failure', durationMs: 5 };
        }
        resumedImplementPrompt = prompt;
        return {
          exitCode: 0,
          stdout: ndjson([
            textEvent('Pause workflow implement resumed ok', 'ses_resume_impl'),
            stepFinishEvent(undefined, 'ses_resume_impl'),
          ]),
          stderr: '',
          durationMs: 5,
        };
      }
      if (prompt.includes('WF_ASYNC_EXPLORE')) {
        asyncExploreCalls += 1;
        return {
          exitCode: 0,
          stdout: ndjson([
            textEvent('Async workflow explore done', 'ses_async_wf'),
            stepFinishEvent(undefined, 'ses_async_wf'),
          ]),
          stderr: '',
          durationMs: 5,
        };
      }
      throw new Error(`Unexpected resume/async workflow prompt: ${prompt.slice(0, 160)}`);
    },
    execCommand: makeFakeExec({
      'git status --short': { stdout: '' },
      'git diff --stat': { stdout: '' },
    }),
  });

  const paused = await router.routeWorkflow({
    title: 'Pause and resume workflow',
    workspace_dir: dir,
    stages: [
      { id: 'explore', kind: 'explore', question: 'WF_PAUSE_EXPLORE inspect' },
      {
        id: 'implement',
        kind: 'implement',
        spec: 'WF_PAUSE_IMPL implement',
        allowed_files: ['src/x.js'],
      },
    ],
  });
  assert.equal(paused.status, 'paused_for_orchestrator');
  assert.equal(paused.blackboard_archived, false);
  assert.deepEqual(paused.paused_stage_ids, ['implement']);
  assert.equal(exploreCalls, 1);
  assert.equal(implementCalls, 1);
  assert.ok(paused.blackboard_id);

  const writeRes = await router.routerBlackboard({
    action: 'write',
    scope_id: paused.blackboard_id,
    type: 'review',
    title: 'L0 guidance',
    content: 'Proceed with fallback approach on retry',
    stage_id: 'implement',
  });
  assert.equal(writeRes.status, 'ok');
  assert.equal(writeRes.appended, true);
  assert.equal(writeRes.entry.authority, 'orchestrator');
  assert.equal(writeRes.entry.author, 'L0');

  const readBefore = await router.routerBlackboard({
    action: 'read',
    scope_id: paused.blackboard_id,
    type: 'review',
  });
  assert.equal(readBefore.status, 'ok');
  assert.ok(
    readBefore.entries.some((e) => e.title === 'L0 guidance' && e.authority === 'orchestrator'),
  );

  const resumed = await router.routeWorkflow({
    resume: true,
    workflow_id: paused.workflow_id,
    workspace_dir: dir,
  });
  assert.equal(resumed.status, 'ok');
  assert.equal(resumed.workflow_id, paused.workflow_id);
  assert.equal(resumed.blackboard_id, paused.blackboard_id);
  assert.equal(resumed.blackboard_archived, true);
  assert.deepEqual(resumed.paused_stage_ids, []);
  assert.ok(resumed.completed_stage_ids.includes('explore'));
  assert.ok(resumed.completed_stage_ids.includes('implement'));
  assert.equal(exploreCalls, 1, 'completed explore stage must not re-run on resume');
  assert.equal(implementCalls, 2);
  assert.match(resumedImplementPrompt, /L0 guidance/);
  assert.match(resumedImplementPrompt, /Proceed with fallback approach on retry/);

  const scope = await router.blackboardStore.getScope(paused.blackboard_id);
  assert.equal(scope.archived, true);
  assert.ok(scope.entries.some((e) => e.title === 'L0 guidance' && e.authority === 'orchestrator'));

  // Async workflow returns immediately and routeWait settles with the full result.
  const asyncStart = await router.routeWorkflow({
    title: 'Async workflow',
    workspace_dir: dir,
    async: true,
    stages: [{ id: 'async_explore', kind: 'explore', question: 'WF_ASYNC_EXPLORE inspect' }],
  });
  assert.equal(asyncStart.status, 'running');
  assert.equal(asyncStart.async, true);
  assert.equal(typeof asyncStart.task_id, 'string');
  assert.ok(asyncStart.task_id.length > 0);

  const waited = await router.routeWait({ task_id: asyncStart.task_id, wait_sec: 5 });
  assert.equal(waited.status, 'ok');
  assert.equal(waited.workflow_id, asyncStart.task_id);
  assert.ok(waited.blackboard_id);
  assert.equal(waited.blackboard_archived, true);
  assert.equal(asyncExploreCalls, 1);
});

test('routeSwarm scoped blackboard: auto-isolated standalone scope, prompt injection, fence extraction/cleanup, archival, and post-archive rejection', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir, {
    concurrency: { max_parallel_tasks: 2, max_parallel_writes: 1 },
    blackboard: { enabled: true },
  });
  const prompts = [];
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      const prompt = args[args.length - 1] || '';
      prompts.push(prompt);
      if (prompt.includes('shard "s1"')) {
        const shardText = [
          'SHARD_ONE_SUMMARY',
          '```blackboard-entries',
          JSON.stringify([
            {
              type: 'finding',
              title: 'Shard finding',
              content: 'Found edge case in a.mjs',
            },
            {
              type: 'contract',
              title: 'API contract',
              content: 'Keep /api/v1 stable',
              contract_key: 'api.v1',
            },
          ]),
          '```',
        ].join('\n');
        return {
          exitCode: 0,
          stdout: ndjson([
            textEvent(shardText, 'ses_shard_s1'),
            stepFinishEvent(undefined, 'ses_shard_s1'),
          ]),
          stderr: '',
          durationMs: 5,
        };
      }
      if (prompt.includes('shard "s2"') || prompt.includes('shard "s3"')) {
        return {
          exitCode: 0,
          stdout: ndjson([
            textEvent('SHARD_OTHER_SUMMARY', 'ses_shard_other'),
            stepFinishEvent(undefined, 'ses_shard_other'),
          ]),
          stderr: '',
          durationMs: 5,
        };
      }
      throw new Error(`Unexpected swarm prompt: ${prompt.slice(0, 160)}`);
    },
    execCommand: makeFakeExec(),
  });

  const res = await router.routeSwarm({
    mode: 'readonly',
    shared_sop: 'Audit targets for edge cases.',
    workspace_dir: dir,
    max_concurrency: 1,
    title: 'Swarm blackboard scope',
    initial_blackboard: [
      { type: 'contract', title: 'Seed contract', content: 'SEED_CONTRACT_TOKEN' },
    ],
    tasks: [
      { id: 's1', target: 'a.mjs' },
      { id: 's2', target: 'b.mjs' },
    ],
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.succeeded, 2);
  assert.equal(res.failed, 0);
  assert.ok(res.blackboard_id && /^bb-/.test(res.blackboard_id));
  assert.equal(res.blackboard_summary.archived, true);

  const scope = await router.blackboardStore.getScope(res.blackboard_id);
  assert.equal(scope.scope_kind, 'swarm');
  assert.equal(scope.archived, true);
  assert.ok(
    scope.entries.some(
      (e) =>
        e.type === 'contract' &&
        e.title === 'Seed contract' &&
        e.authority === 'orchestrator' &&
        e.author === 'L0',
    ),
  );
  assert.ok(
    scope.entries.some(
      (e) => e.type === 'finding' && e.title === 'Shard finding' && e.shard_id === 's1',
    ),
  );
  assert.ok(
    scope.entries.some(
      (e) =>
        e.type === 'contract' &&
        e.contract_key === 'api.v1' &&
        e.content.includes('/api/v1') &&
        e.shard_id === 's1' &&
        e.authority === 'worker',
    ),
  );

  // Every shard prompt receives the shared blackboard snapshot (including seeded L0 contract).
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.match(prompt, /Shared Blackboard/);
    assert.match(prompt, /SEED_CONTRACT_TOKEN/);
    assert.match(prompt, /Seed contract/);
  }

  // Fenced blackboard block is stripped from the shard summary returned to callers.
  const s1 = res.results.find((r) => r.id === 's1');
  assert.ok(s1);
  assert.match(s1.summary, /SHARD_ONE_SUMMARY/);
  assert.doesNotMatch(s1.summary, /blackboard-entries/);
  assert.doesNotMatch(s1.summary, /Shard finding/);

  // Archived scopes reject subsequent L0 writes.
  const afterArchive = await router.routerBlackboard({
    action: 'write',
    scope_id: res.blackboard_id,
    type: 'finding',
    title: 'Late write',
    content: 'should be rejected after archive',
  });
  assert.equal(afterArchive.status, 'failed');
  assert.equal(afterArchive.code, 'BLACKBOARD_ARCHIVED');

  // A standalone second swarm gets a separate isolated scope.
  const res2 = await router.routeSwarm({
    mode: 'readonly',
    shared_sop: 'Second isolated swarm.',
    workspace_dir: dir,
    tasks: [{ id: 's3', target: 'c.mjs' }],
  });
  assert.equal(res2.status, 'ok');
  assert.ok(res2.blackboard_id && res2.blackboard_id !== res.blackboard_id);
  const scope2 = await router.blackboardStore.getScope(res2.blackboard_id);
  assert.equal(scope2.scope_kind, 'swarm');
  assert.equal(scope2.archived, true);
  assert.equal(scope2.entries.some((e) => e.title === 'Shard finding'), false);
});

test('routerBlackboard supports list/read(type filter)/write(orchestrator)/resolve and errors on archived writes or invalid scope_id', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
  });
  await router.blackboardStore.createScope({
    scope_id: 'bb_actions_scope',
    parent_task_id: 'task-actions',
    scope_kind: 'workflow',
    title: 'Actions scope',
  });

  const writeFinding = await router.routerBlackboard({
    action: 'write',
    scope_id: 'bb_actions_scope',
    type: 'finding',
    title: 'Finding one',
    content: 'Content one',
  });
  assert.equal(writeFinding.status, 'ok');
  assert.equal(writeFinding.appended, true);
  assert.equal(writeFinding.entry.authority, 'orchestrator');
  assert.equal(writeFinding.entry.author, 'L0');

  const writeBlocker = await router.routerBlackboard({
    action: 'write',
    scope_id: 'bb_actions_scope',
    type: 'blocker',
    severity: 'fatal',
    title: 'Need L0 decision',
    content: 'Blocked on API choice',
  });
  assert.equal(writeBlocker.status, 'ok');
  assert.equal(writeBlocker.entry.type, 'blocker');
  assert.equal(writeBlocker.entry.status, 'open');

  const writeContract = await router.routerBlackboard({
    action: 'write',
    scope_id: 'bb_actions_scope',
    type: 'contract',
    title: 'Stable contract',
    content: 'Keep schema unchanged',
    contract_key: 'schema',
  });
  assert.equal(writeContract.status, 'ok');

  const readBlockers = await router.routerBlackboard({
    action: 'read',
    scope_id: 'bb_actions_scope',
    type: 'blocker',
  });
  assert.equal(readBlockers.status, 'ok');
  assert.equal(readBlockers.scope_id, 'bb_actions_scope');
  assert.equal(readBlockers.archived, false);
  assert.equal(readBlockers.entries.length, 1);
  assert.equal(readBlockers.entries[0].type, 'blocker');
  assert.equal(readBlockers.summary.total_entries, 3);

  const readFindings = await router.routerBlackboard({
    action: 'read',
    scope_id: 'bb_actions_scope',
    type: 'finding',
  });
  assert.equal(readFindings.entries.length, 1);
  assert.equal(readFindings.entries[0].type, 'finding');

  const resolved = await router.routerBlackboard({
    action: 'resolve',
    scope_id: 'bb_actions_scope',
    entry_id: writeBlocker.entry.id,
    decision_entry_id: writeFinding.entry.id,
  });
  assert.equal(resolved.status, 'ok');
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.entry.status, 'resolved');

  const openBlockers = await router.routerBlackboard({
    action: 'read',
    scope_id: 'bb_actions_scope',
    type: 'blocker',
    status: 'open',
  });
  assert.equal(openBlockers.entries.length, 0);

  const list = await router.routerBlackboard({ action: 'list' });
  assert.equal(list.status, 'ok');
  assert.equal(list.action, 'list');
  assert.ok(Array.isArray(list.scopes));
  assert.ok(list.scopes.some((s) => s.scope_id === 'bb_actions_scope'));

  const invalid = await router.routerBlackboard({ action: 'read', scope_id: '../evil' });
  assert.equal(invalid.status, 'failed');
  assert.equal(invalid.code, 'INVALID_SCOPE_ID');

  await router.blackboardStore.archiveScope('bb_actions_scope');
  const archivedRead = await router.routerBlackboard({
    action: 'read',
    scope_id: 'bb_actions_scope',
  });
  assert.equal(archivedRead.status, 'ok');
  assert.equal(archivedRead.archived, true);

  const archivedWrite = await router.routerBlackboard({
    action: 'write',
    scope_id: 'bb_actions_scope',
    type: 'finding',
    title: 'After archive',
    content: 'must fail',
  });
  assert.equal(archivedWrite.status, 'failed');
  assert.equal(archivedWrite.code, 'BLACKBOARD_ARCHIVED');
});

test('spawned worker subagent processes receive OPENCODE_ROUTER_SUBAGENT=1 and OPENCODE_ROUTER_WORKER_ROLE=worker', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const raw = ndjson([textEvent('worker output'), stepFinishEvent()]);
  const fakeSpawn = makeFakeSpawn(() => ({ stdout: raw, exitCode: 0 }));
  const router = createRouter({
    spawn: fakeSpawn,
    execCommand: makeFakeExec(),
    probeUrl: async () => false,
    configPath,
  });
  const res = await router.routeExplore({
    workspace_dir: dir,
    question: 'Check worker env boundary?',
  });
  assert.equal(res.status, 'ok');
  assert.ok(fakeSpawn.calls.length >= 1);
  for (const call of fakeSpawn.calls) {
    assert.equal(call.opts.env.OPENCODE_ROUTER_SUBAGENT, '1');
    assert.equal(call.opts.env.OPENCODE_ROUTER_WORKER_ROLE, 'worker');
  }
});

test('worker subagent context is forbidden from routeWorkflow and blackboard write/resolve, but read stays allowed', async () => {
  const dir = makeTmpDir();
  const { configPath } = writeConfig(dir);
  const router = createRouter({
    configPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    execCommand: makeFakeExec(),
  });
  await router.blackboardStore.createScope({
    scope_id: 'bb_worker_guard',
    parent_task_id: 'task-worker-guard',
    scope_kind: 'workflow',
    title: 'Worker guard scope',
  });
  const prevSubagent = process.env.OPENCODE_ROUTER_SUBAGENT;
  const prevRole = process.env.OPENCODE_ROUTER_WORKER_ROLE;
  try {
    delete process.env.OPENCODE_ROUTER_WORKER_ROLE;
    process.env.OPENCODE_ROUTER_SUBAGENT = '1';

    const wfRes = await router.routeWorkflow({ title: 'Forbidden workflow', workspace_dir: dir, stages: [] });
    assert.equal(wfRes.status, 'failed');
    assert.equal(wfRes.code, 'WORKER_FORBIDDEN');

    const writeRes = await router.routerBlackboard({
      action: 'write',
      scope_id: 'bb_worker_guard',
      type: 'finding',
      title: 'Forbidden write',
      content: 'must not be written',
    });
    assert.equal(writeRes.status, 'failed');
    assert.equal(writeRes.code, 'WORKER_FORBIDDEN');

    const resolveRes = await router.routerBlackboard({
      action: 'resolve',
      scope_id: 'bb_worker_guard',
      entry_id: 'entry_x',
    });
    assert.equal(resolveRes.status, 'failed');
    assert.equal(resolveRes.code, 'WORKER_FORBIDDEN');

    const readRes = await router.routerBlackboard({
      action: 'read',
      scope_id: 'bb_worker_guard',
    });
    assert.equal(readRes.status, 'ok');
  } finally {
    if (prevSubagent === undefined) delete process.env.OPENCODE_ROUTER_SUBAGENT;
    else process.env.OPENCODE_ROUTER_SUBAGENT = prevSubagent;
    if (prevRole === undefined) delete process.env.OPENCODE_ROUTER_WORKER_ROLE;
    else process.env.OPENCODE_ROUTER_WORKER_ROLE = prevRole;
  }
});
