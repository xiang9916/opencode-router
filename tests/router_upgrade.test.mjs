import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { evaluateHookPayload } from '../scripts/enforce_routing_hook.mjs';
import { createRouter } from '../scripts/router_core.mjs';
import { createDashboardServer } from '../scripts/router_dashboard.mjs';
import { buildTopology, createStateStore } from '../scripts/router_state.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'opencode-router-upgrade-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTestConfig(dir, overrides = {}) {
  const cfgPath = path.join(dir, 'router-config.json');
  const base = {
    explore: {
      model: 'opencode-go/hy4-flash',
      variant: 'none',
      reasoning_effort: 'none',
      timeout_sec: 30,
      max_context_hint: 983040,
    },
    coder: {
      model: 'opencode-go/deepseek-v4.1-flash',
      variant: 'high',
      reasoning_effort: 'high',
      timeout_sec: 60,
      max_context_hint: 1000000,
      max_fix_rounds: 2,
    },
    fallback_chain: [
      {
        name: 'fallback_1_deepseek_free',
        model: 'opencode/deepseek-v4.1-flash-free',
        variant: 'high',
        reasoning_effort: 'high',
        timeout_sec: 60,
        max_context_hint: 200000,
      },
      {
        name: 'fallback_2_unlimited_free',
        model: 'opencode/hy4-flash-free',
        variant: 'high',
        reasoning_effort: 'high',
        timeout_sec: 60,
        max_context_hint: 983040,
      },
    ],
    max_output_chars: 1800,
    opencode_server_url: 'http://127.0.0.1:4096',
    log_dir: path.join(dir, 'logs'),
    routing_policy: {
      mandatory_delegation: true,
      max_direct_read_lines: 120,
    },
    dashboard: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      auto_start: true,
    },
    ...overrides,
  };
  fs.writeFileSync(cfgPath, JSON.stringify(base, null, 2), 'utf8');
  return { cfgPath, cfg: base };
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (c) => {
          body += c.toString();
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, headers: res.headers, body, json: JSON.parse(body) });
          } catch {
            resolve({ status: res.statusCode, headers: res.headers, body, json: null });
          }
        });
      })
      .on('error', reject);
  });
}

function httpPostJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST' }, (res) => {
      let body = '';
      res.on('data', (c) => {
        body += c.toString();
      });
      res.on('end', () => {
        resolve({ status: res.statusCode, json: JSON.parse(body) });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 1. Mandatory Hierarchical Routing Hook Tests (Local + Remote)
// ---------------------------------------------------------------------------

test('enforce_routing_hook: SessionStart injects mandatory policy for local and remote modes', () => {
  const localOut = evaluateHookPayload(
    { hookEventName: 'SessionStart', cwd: '/workspace' },
    { mode: 'local', env: {} },
  );
  assert.ok(Array.isArray(localOut.injectSteps));
  const localMsg = localOut.injectSteps[0]?.systemMessage?.systemMessage || '';
  assert.match(localMsg, /MANDATORY POLICY/);
  assert.match(localMsg, /route_explore/);
  assert.match(localMsg, /route_implement/);
  assert.match(localMsg, /router_dashboard/);

  const remoteOut = evaluateHookPayload(
    { hookEventName: 'SessionStart', cwd: '/workspace' },
    { mode: 'remote', env: {} },
  );
  const remoteMsg = remoteOut.injectSteps[0]?.systemMessage?.systemMessage || '';
  assert.match(remoteMsg, /MANDATORY POLICY/);
  assert.match(remoteMsg, /opencode-router explore/);
  assert.match(remoteMsg, /opencode-router implement/);
});

test('enforce_routing_hook: PreToolUse denies direct workspace edits and allows artifacts/logs/specs/config', () => {
  const policy = {
    mandatory_delegation: true,
    max_direct_read_lines: 120,
    log_dir: '/tmp/opencode-router-logs',
    dashboard: { enabled: true, host: '127.0.0.1', port: 4098 },
  };

  // Denied: workspace source file in local mode
  const localDeny = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      artifactDirectoryPath: '/home/user/.gemini/brain/conv-1',
      toolCall: { name: 'replace_file_content', args: { TargetFile: '/repo/src/app.mjs' } },
    },
    { mode: 'local', policy, env: {} },
  );
  assert.equal(localDeny.decision, 'deny');
  assert.match(localDeny.reason, /route_implement/);

  // Denied: workspace source file in remote mode
  const remoteDeny = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'write_to_file', args: { TargetFile: '/repo/src/new.mjs' } },
    },
    { mode: 'remote', policy, env: {} },
  );
  assert.equal(remoteDeny.decision, 'deny');
  assert.match(remoteDeny.reason, /opencode-router implement/);

  // Allowed: artifact directory
  const artifactAllow = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      artifactDirectoryPath: '/home/user/.gemini/brain/conv-1',
      toolCall: { name: 'write_to_file', args: { TargetFile: '/home/user/.gemini/brain/conv-1/plan.md' } },
    },
    { mode: 'local', policy, env: {} },
  );
  assert.equal(artifactAllow.decision, 'allow');

  // Allowed: .spec.md file
  const specAllow = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'write_to_file', args: { TargetFile: '/repo/.spec.md' } },
    },
    { mode: 'remote', policy, env: {} },
  );
  assert.equal(specAllow.decision, 'allow');

  // Allowed: router-config.json
  const cfgAllow = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'replace_file_content', args: { TargetFile: '/repo/router-config.json' } },
    },
    { mode: 'local', policy, env: {} },
  );
  assert.equal(cfgAllow.decision, 'allow');
});

test('enforce_routing_hook: PreToolUse blocks broad reads and searches, allows targeted <=120 line reads and log_dir', () => {
  const policy = {
    mandatory_delegation: true,
    max_direct_read_lines: 120,
    log_dir: '/tmp/opencode-router-logs',
  };

  // Full file read (no StartLine/EndLine) -> deny
  const fullRead = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'view_file', args: { AbsolutePath: '/repo/src/big.mjs' } },
    },
    { mode: 'local', policy, env: {} },
  );
  assert.equal(fullRead.decision, 'deny');
  assert.match(fullRead.reason, /route_explore/);

  // Too wide range (1..200) -> deny
  const wideRead = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'view_file', args: { AbsolutePath: '/repo/src/big.mjs', StartLine: 1, EndLine: 200 } },
    },
    { mode: 'local', policy, env: {} },
  );
  assert.equal(wideRead.decision, 'deny');

  // Targeted range (10..80 = 71 lines) -> allow
  const narrowRead = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'view_file', args: { AbsolutePath: '/repo/src/big.mjs', StartLine: 10, EndLine: 80 } },
    },
    { mode: 'local', policy, env: {} },
  );
  assert.equal(narrowRead.decision, 'allow');

  // Reading log_dir -> always allow
  const logRead = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'view_file', args: { AbsolutePath: '/tmp/opencode-router-logs/run.log' } },
    },
    { mode: 'local', policy, env: {} },
  );
  assert.equal(logRead.decision, 'allow');

  // grep_search -> deny
  const searchDeny = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'grep_search', args: { Query: 'createRouter' } },
    },
    { mode: 'remote', policy, env: {} },
  );
  assert.equal(searchDeny.decision, 'deny');
  assert.match(searchDeny.reason, /opencode-router explore/);

  // OPENCODE_ROUTER_BYPASS=1 -> allow
  const bypass = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'write_to_file', args: { TargetFile: '/repo/src/app.mjs' } },
    },
    { mode: 'local', policy, env: { OPENCODE_ROUTER_BYPASS: '1' } },
  );
  assert.equal(bypass.decision, 'allow');
});

test('enforce_routing_hook: subprocess stdin/stdout contract works cleanly', async () => {
  const hookScript = path.join(REPO_ROOT, 'scripts', 'enforce_routing_hook.mjs');
  const input = JSON.stringify({
    hookEventName: 'PreToolUse',
    cwd: '/repo',
    toolCall: { name: 'write_to_file', args: { TargetFile: '/repo/src/x.js' } },
  });

  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScript, '--mode', 'local'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(input);
  });

  assert.equal(out.code, 0);
  const parsed = JSON.parse(out.stdout.trim());
  assert.equal(parsed.decision, 'deny');
  assert.match(parsed.reason, /route_implement/);
});

// ---------------------------------------------------------------------------
// 2. Live State Store, Dynamic Topology & Dashboard HTTP/SSE Server Tests
// ---------------------------------------------------------------------------

test('router_state & router_core: tracks delegations, fallback topology, and persists across reload', async () => {
  const tmpDir = makeTempDir();
  const { cfgPath, cfg } = writeTestConfig(tmpDir);

  let callIdx = 0;
  const router = createRouter({
    configPath: cfgPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runProcess: async (_cmd, args) => {
      callIdx += 1;
      const modelIdx = args.indexOf('--model');
      const model = modelIdx >= 0 ? args[modelIdx + 1] : '';
      // First implement call on L2 returns 429 to trigger Fallback 1
      if (model.includes('opencode-go/deepseek-v4.1-flash')) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({ type: 'error', error: { message: 'HTTP 429 rate limit exceeded' } }),
          stderr: '429 rate limit',
          durationMs: 120,
        };
      }
      return {
        exitCode: 0,
        stdout: [
          JSON.stringify({ type: 'text', part: { type: 'text', text: 'DONE: updated module cleanly.' } }),
          JSON.stringify({ type: 'step_finish', part: { tokens: { input: 500, output: 120, reasoning: 40 } } }),
        ].join('\n'),
        stderr: '',
        durationMs: 250,
      };
    },
    runShell: async (cmd) => {
      if (cmd.startsWith('git status')) return { exitCode: 0, stdout: ' M src/a.mjs\n', stderr: '', durationMs: 5 };
      if (cmd.startsWith('git diff')) return { exitCode: 0, stdout: ' src/a.mjs | 5 +++--\n', stderr: '', durationMs: 5 };
      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 15 };
    },
  });

  // 1. L1 explore
  const exp = await router.routeExplore({ question: 'Where is entry?', workspace_dir: tmpDir });
  assert.equal(exp.status, 'ok');

  // 2. L2 implement -> 429 -> Fallback 1
  const imp = await router.routeImplement({
    spec: 'Add feature X',
    allowed_files: ['src/a.mjs'],
    verify_command: 'npm test',
    workspace_dir: tmpDir,
  });
  assert.equal(imp.status, 'ok');
  assert.equal(imp.fallback_level, 1);

  // 3. Direct shell verify fast path
  const ver = await router.routeVerify({ command_or_goal: 'npm test', workspace_dir: tmpDir });
  assert.equal(ver.status, 'passed');
  assert.equal(ver.source, 'shell');

  const snap = router.stateStore.getSnapshot(cfg);
  assert.equal(snap.tasks.length, 3);
  assert.equal(snap.metrics.total_tasks, 3);
  assert.equal(snap.metrics.fallback_count, 1);
  assert.equal(snap.metrics.shell_fast_path_count, 1);

  // Verify topology nodes and edges reflect all 3 flows
  const topo = buildTopology(cfg, snap.tasks);
  const edgeIds = new Map(topo.edges.map((e) => [e.id, e]));
  assert.equal(edgeIds.get('L0->L1').count, 1);
  assert.equal(edgeIds.get('L0->L2').count, 1);
  assert.equal(edgeIds.get('L2->fallback_1').count, 1);
  assert.equal(edgeIds.get('L0->shell').count, 1);

  // Verify disk persistence reloads cleanly into a brand new state store
  const reloaded = createStateStore({ logDir: cfg.log_dir, persist: true });
  assert.equal(reloaded.getTasks().length, 3);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('router_dashboard: serves HTML UI, /api/state, SSE /api/events, /api/logs/:taskId, and clear', async () => {
  const tmpDir = makeTempDir();
  const { cfgPath, cfg } = writeTestConfig(tmpDir);
  const router = createRouter({
    configPath: cfgPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runShell: async () => ({ exitCode: 0, stdout: 'all green\n', stderr: '', durationMs: 12 }),
  });

  const dashboard = createDashboardServer({ router, configPath: cfgPath, host: '127.0.0.1', port: 0 });
  const info = await dashboard.start();
  assert.equal(info.running, true);
  assert.ok(info.url.startsWith('http://127.0.0.1:'));

  try {
    // 1. HTML UI
    const htmlRes = await httpGetJson(`${info.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.body, /Dynamic Delegation Topology/);
    assert.match(htmlRes.body, /Delegation Task List/);

    // 2. Health endpoint
    const healthRes = await httpGetJson(`${info.url}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.ok, true);
    assert.equal(healthRes.json.service, 'opencode-router-dashboard');

    // 3. Reusing an already-running dashboard port
    const second = createDashboardServer({ router, configPath: cfgPath, host: '127.0.0.1', port: info.port });
    const secondInfo = await second.start();
    assert.equal(secondInfo.running, true);
    assert.equal(secondInfo.reused, true);
    assert.equal(secondInfo.url, info.url);
    await second.stop();

    // 4. Execute a verify task and check /api/state + /api/logs/:taskId
    await router.routeVerify({ command_or_goal: 'echo hello', workspace_dir: tmpDir });
    const stateRes = await httpGetJson(`${info.url}/api/state`);
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.tasks.length, 1);
    const taskId = stateRes.json.tasks[0].id;

    const logRes = await httpGetJson(`${info.url}/api/logs/${encodeURIComponent(taskId)}`);
    assert.equal(logRes.status, 200);
    assert.match(logRes.json.content, /opencode-router full log/);

    // 5. SSE stream delivers initial snapshot
    const sseChunk = await new Promise((resolve, reject) => {
      const req = http.get(`${info.url}/api/events`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString();
          if (buf.includes('event: snapshot') && buf.includes('\n\n')) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });
    assert.match(sseChunk, /event: snapshot/);
    assert.match(sseChunk, new RegExp(taskId));

    // 6. Clear completed tasks
    const clearRes = await httpPostJson(`${info.url}/api/tasks/clear`);
    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.json.ok, true);
    const afterClear = await httpGetJson(`${info.url}/api/state`);
    assert.equal(afterClear.json.tasks.length, 0);
  } finally {
    await dashboard.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('router_mcp: exposes router_dashboard tool and returns dashboard URL in router_status', async () => {
  const tmpDir = makeTempDir();
  const { cfgPath } = writeTestConfig(tmpDir);
  const mcpScript = path.join(REPO_ROOT, 'scripts', 'router_mcp.mjs');

  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'router_dashboard', arguments: { action: 'status' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'router_status', arguments: {} } },
  ];

  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpScript], {
      env: { ...process.env, OPENCODE_ROUTER_CONFIG: cfgPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`);
  });

  assert.equal(out.code, 0);
  const responses = out.stdout
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const dashResp = JSON.parse(responses.find((r) => r.id === 1).result.content[0].text);
  assert.equal(dashResp.running, true);
  assert.ok(dashResp.url.startsWith('http://127.0.0.1:'));

  const statusResp = JSON.parse(responses.find((r) => r.id === 2).result.content[0].text);
  assert.equal(statusResp.routing_policy.mandatory_delegation, true);
  assert.equal(statusResp.dashboard.running, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 3. Remote Installer Mandatory Hooks Test
// ---------------------------------------------------------------------------

test('install-remote.sh installs .agents/hooks.json idempotently and respects --no-hooks', async () => {
  const tmpDir = makeTempDir();
  const fakeHome = path.join(tmpDir, 'home');
  const target = path.join(tmpDir, 'project');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(path.join(target, '.agents'), { recursive: true });

  // Pre-seed an existing custom hook to ensure merge preserves it
  const hooksFile = path.join(target, '.agents', 'hooks.json');
  fs.writeFileSync(
    hooksFile,
    JSON.stringify({ 'custom-user-hook': { enabled: true, Stop: [] } }, null, 2),
    'utf8',
  );

  const installScript = path.join(REPO_ROOT, 'scripts', 'install-remote.sh');
  await execFileAsync('bash', [installScript, '--target', target, '--no-opencode'], {
    env: { ...process.env, HOME: fakeHome },
  });

  const merged = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
  assert.ok(merged['custom-user-hook'], 'existing user hook must be preserved');
  assert.ok(merged['opencode-router-mandatory-delegation'], 'mandatory delegation hook must be installed');
  assert.equal(merged['opencode-router-mandatory-delegation'].enabled, true);
  assert.match(
    merged['opencode-router-mandatory-delegation'].PreToolUse[0].hooks[0].command,
    /enforce_routing_hook\.mjs --mode remote/,
  );

  // Also test --no-hooks on a fresh target
  const targetNoHooks = path.join(tmpDir, 'project-no-hooks');
  fs.mkdirSync(targetNoHooks, { recursive: true });
  await execFileAsync('bash', [installScript, '--target', targetNoHooks, '--no-opencode', '--no-hooks'], {
    env: { ...process.env, HOME: fakeHome },
  });
  assert.equal(fs.existsSync(path.join(targetNoHooks, '.agents', 'hooks.json')), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
