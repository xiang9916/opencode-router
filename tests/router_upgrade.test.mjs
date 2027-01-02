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
  assert.match(localMsg, /Before dispatching subagent\(s\)/);
  assert.match(localMsg, /Pre-dispatch brief required/);
  assert.match(localMsg, /EVERY TIME/);
  assert.match(localMsg, /even in long conversations/);
  assert.match(localMsg, /opencode\/hy4-flash-free#medium/);
  assert.match(localMsg, /opencode-go\/hy4-flash#medium/);
  assert.match(localMsg, /opencode\/deepseek-v4\.1-flash-free#high/);
  assert.match(localMsg, /opencode-go\/deepseek-v4\.1-flash#high/);

  const remoteOut = evaluateHookPayload(
    { hookEventName: 'SessionStart', cwd: '/workspace' },
    { mode: 'remote', env: {} },
  );
  const remoteMsg = remoteOut.injectSteps[0]?.systemMessage?.systemMessage || '';
  assert.match(remoteMsg, /MANDATORY POLICY/);
  assert.match(remoteMsg, /opencode-router explore/);
  assert.match(remoteMsg, /opencode-router implement/);
  assert.match(remoteMsg, /Before dispatching subagent\(s\)/);
  assert.match(remoteMsg, /Pre-dispatch brief required/);
  assert.match(remoteMsg, /EVERY TIME/);
  assert.match(remoteMsg, /even in long conversations/);
  assert.match(remoteMsg, /opencode\/hy4-flash-free#medium/);
  assert.match(remoteMsg, /opencode-go\/hy4-flash#medium/);
  assert.match(remoteMsg, /opencode\/deepseek-v4\.1-flash-free#high/);
  assert.match(remoteMsg, /opencode-go\/deepseek-v4\.1-flash#high/);
});

test('enforce_routing_hook: SessionStart reinforces mandatory pre-dispatch brief every time', () => {
  const out = evaluateHookPayload(
    { hookEventName: 'SessionStart', cwd: '/workspace' },
    { mode: 'local', env: {}, policy: undefined },
  );
  const msg = out.injectSteps[0]?.systemMessage?.systemMessage || '';
  assert.match(msg, /\[Pre-dispatch brief required\]/);
  assert.match(msg, /Before dispatching subagent\(s\)/);
  assert.match(msg, /EVERY TIME/);
  assert.match(msg, /even in long conversations/);
  assert.match(msg, /subagent count and expected model\/tier/);
  assert.match(msg, /L1 single=opencode\/hy4-flash-free#medium \/ multi=opencode-go\/hy4-flash#medium/);
  assert.match(msg, /L2 single=opencode\/deepseek-v4\.1-flash-free#high \/ multi=opencode-go\/deepseek-v4\.1-flash#high/);
  assert.match(msg, /Swarm=opencode-go\/deepseek-v4\.1-flash#high/);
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

  // Allowed: any *.md file (case-insensitive) for direct edits
  const mdEditAllow = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'edit_file', args: { file_path: '/repo/Memory.md' } },
    },
    { mode: 'local', policy, env: {} },
  );
  assert.equal(mdEditAllow.decision, 'allow');

  const upperMdEditAllow = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'write_to_file', args: { TargetFile: '/repo/docs/NOTES.MD' } },
    },
    { mode: 'remote', policy, env: {} },
  );
  assert.equal(upperMdEditAllow.decision, 'allow');

  // Denied: file with .md in the middle but non-.md extension
  const nonMdDeny = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'edit_file', args: { file_path: '/repo/Memory.md.bak' } },
    },
    { mode: 'local', policy, env: {} },
  );
  assert.equal(nonMdDeny.decision, 'deny');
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

  // Full file read on *.md -> always allow
  const mdFullRead = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: '/repo',
      toolCall: { name: 'view_file', args: { AbsolutePath: '/repo/Memory.md' } },
    },
    { mode: 'local', policy, env: {} },
  );
  assert.equal(mdFullRead.decision, 'allow');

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
    assert.match(htmlRes.body, /Live Session Topology/);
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
  const { cfgPath } = writeTestConfig(tmpDir, { warm_server: { enabled: false } });
  const mcpScript = path.join(REPO_ROOT, 'scripts', 'router_mcp.mjs');

  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'router_dashboard', arguments: { action: 'status' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'router_status', arguments: {} } },
  ];

  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpScript], {
      env: { ...process.env, OPENCODE_ROUTER_CONFIG: cfgPath, OPENCODE_ROUTER_DISABLE_WARM_SERVER: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let resolveResponses;
    const allResponses = new Promise((r) => { resolveResponses = r; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`MCP server timed out. stdout=${stdout}`));
    }, 20000);
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      if (stdout.trim().split('\n').filter(Boolean).length >= 2) resolveResponses();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.stdin.write(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`);
    allResponses.then(() => {
      child.stdin.end();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout });
    });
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
  assert.equal(statusResp.dashboard.mcp_app_uri, 'ui://opencode-router/dashboard.html');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('router_mcp: supports Antigravity MCP Apps (ui:// resource, aux_pane/global entrypoints, and app-only tools)', async () => {
  const tmpDir = makeTempDir();
  const { cfgPath } = writeTestConfig(tmpDir, {
    dashboard: { enabled: true, host: '127.0.0.1', port: 0, auto_start: false },
  });
  const mcpScript = path.join(REPO_ROOT, 'scripts', 'router_mcp.mjs');

  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {
          extensions: {
            'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
            'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global', 'file'] },
          },
        },
        clientInfo: { name: 'antigravity-app-test', version: '2.0.0' },
      },
    },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} },
    { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://opencode-router/dashboard.html' } },
    { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'ui://opencode-router/missing.html' } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'route_verify', arguments: { command_or_goal: 'echo mcp-app-ok', workspace_dir: tmpDir } } },
  ];

  const runMcpBatch = (batch) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [mcpScript], {
        env: { ...process.env, OPENCODE_ROUTER_CONFIG: cfgPath, OPENCODE_ROUTER_NO_DASHBOARD: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout }));
      child.stdin.end(`${batch.map((r) => JSON.stringify(r)).join('\n')}\n`);
    });

  const out = await runMcpBatch(requests);
  assert.equal(out.code, 0);
  const responses = out.stdout
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const byId = new Map(responses.map((r) => [r.id, r]));

  // 1. initialize advertises resources and io.modelcontextprotocol/ui extension
  const initRes = byId.get(1).result;
  assert.ok(initRes.capabilities.resources);
  assert.deepEqual(initRes.capabilities.extensions['io.modelcontextprotocol/ui'], {
    mimeTypes: ['text/html;profile=mcp-app'],
  });

  // 2. tools/list declares aux_pane + global entrypoints and app-only helper tools
  const tools = byId.get(2).result.tools;
  const dashTool = tools.find((t) => t.name === 'router_dashboard');
  assert.equal(dashTool._meta.ui.resourceUri, 'ui://opencode-router/dashboard.html');
  assert.deepEqual(dashTool._meta['com.google.antigravity/ui'].entrypoints, [
    { type: 'aux_pane', title: 'OpenCode Router' },
    { type: 'global', title: 'OpenCode Router' },
  ]);
  for (const helperName of ['router_dashboard_state', 'router_dashboard_log', 'router_dashboard_clear']) {
    const helper = tools.find((t) => t.name === helperName);
    assert.ok(helper, `missing app-only helper ${helperName}`);
    assert.deepEqual(helper._meta.ui.visibility, ['app']);
  }

  // 3. resources/list and resources/read serve dashboard HTML with MCP App MIME type
  const resources = byId.get(3).result.resources;
  assert.equal(resources.length, 1);
  assert.equal(resources[0].uri, 'ui://opencode-router/dashboard.html');
  assert.equal(resources[0].mimeType, 'text/html;profile=mcp-app');

  const readContent = byId.get(4).result.contents[0];
  assert.equal(readContent.uri, 'ui://opencode-router/dashboard.html');
  assert.equal(readContent.mimeType, 'text/html;profile=mcp-app');
  assert.match(readContent.text, /ui\/initialize/);
  assert.match(readContent.text, /router_dashboard_state/);

  // 4. unknown URI returns JSON-RPC error -32002
  assert.equal(byId.get(5).error.code, -32002);

  // 5. After route_verify finishes, router_dashboard and router_dashboard_state return structuredContent.snapshot
  const outSnap = await runMcpBatch([
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'router_dashboard', arguments: {} } },
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'router_dashboard_state', arguments: {} } },
  ]);
  assert.equal(outSnap.code, 0);
  const byIdSnap = new Map(outSnap.stdout.trim().split('\n').map((l) => JSON.parse(l)).map((r) => [r.id, r]));

  const dashCall = byIdSnap.get(7).result;
  assert.ok(dashCall.structuredContent?.snapshot);
  assert.equal(dashCall.structuredContent.snapshot.tasks.length, 1);

  const stateCall = byIdSnap.get(8).result;
  const taskId = stateCall.structuredContent.snapshot.tasks[0].id;
  assert.ok(taskId);

  // 6. Test router_dashboard_log then router_dashboard_clear
  const outLog = await runMcpBatch([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'router_dashboard_log', arguments: { task_id: taskId } } },
  ]);
  assert.equal(outLog.code, 0);
  const logStructured = JSON.parse(outLog.stdout.trim()).result.structuredContent;
  assert.equal(logStructured.task_id, taskId);
  assert.match(logStructured.content, /opencode-router full log/);

  const outClear = await runMcpBatch([
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'router_dashboard_clear', arguments: {} } },
  ]);
  assert.equal(outClear.code, 0);
  const clearStructured = JSON.parse(outClear.stdout.trim()).result.structuredContent;
  assert.equal(clearStructured.ok, true);
  assert.equal(clearStructured.snapshot.tasks.length, 0);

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

// ---------------------------------------------------------------------------
// 4. v1.5.0 Blackboard Dashboard & MCP Integration Tests
// ---------------------------------------------------------------------------

test('router_dashboard: GET /api/blackboard/:scopeId supports type filters, validates traversal/type, and reports archived state', async () => {
  const tmpDir = makeTempDir();
  const { cfgPath } = writeTestConfig(tmpDir);
  const router = createRouter({
    configPath: cfgPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runShell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 }),
  });
  const scopeId = 'bb_dashboard_scope';
  await router.blackboardStore.createScope({
    scope_id: scopeId,
    parent_task_id: 'task-dashboard',
    scope_kind: 'workflow',
    title: 'Dashboard Scope',
    workspace_dir: tmpDir,
    initial_entries: [
      {
        type: 'contract',
        title: 'Initial contract',
        content: 'Initial API contract',
        contract_key: 'api.initial',
      },
    ],
  });
  await router.blackboardStore.appendEntries(scopeId, [
    { type: 'finding', title: 'Finding one', content: 'Observed issue' },
    { type: 'review', title: 'Review one', content: 'Review note' },
    { type: 'blocker', severity: 'warning', title: 'Blocker one', content: 'Blocked on dependency' },
    { type: 'contract', title: 'Second contract', content: 'Second API contract', contract_key: 'api.second' },
  ]);

  const dashboard = createDashboardServer({ router, configPath: cfgPath, host: '127.0.0.1', port: 0 });
  const info = await dashboard.start();
  try {
    const allRes = await httpGetJson(`${info.url}/api/blackboard/${scopeId}`);
    assert.equal(allRes.status, 200);
    assert.equal(allRes.json.scope_id, scopeId);
    assert.equal(allRes.json.scope_kind, 'workflow');
    assert.equal(allRes.json.archived, false);
    assert.equal(allRes.json.entries.length, 5);
    assert.equal(allRes.json.summary.total_entries, 5);
    assert.equal(allRes.json.summary.contract_count, 2);

    const blockersRes = await httpGetJson(`${info.url}/api/blackboard/${scopeId}?type=blocker`);
    assert.equal(blockersRes.status, 200);
    assert.equal(blockersRes.json.entries.length, 1);
    assert.ok(blockersRes.json.entries.every((e) => e.type === 'blocker'));

    const contractsRes = await httpGetJson(`${info.url}/api/blackboard/${scopeId}?type=contract`);
    assert.equal(contractsRes.status, 200);
    assert.equal(contractsRes.json.entries.length, 2);
    assert.ok(contractsRes.json.entries.every((e) => e.type === 'contract'));

    // Path traversal attempts (encoded forms reach the handler and must be rejected with 400).
    for (const encoded of [encodeURIComponent('../evil'), '%2e%2e%2fevil']) {
      const traversal = await httpGetJson(`${info.url}/api/blackboard/${encoded}`);
      assert.equal(traversal.status, 400, `expected 400 for ${encoded}`);
    }

    const badType = await httpGetJson(`${info.url}/api/blackboard/${scopeId}?type=unknown_type`);
    assert.equal(badType.status, 400);
    assert.match(badType.json.error, /Invalid blackboard type/);

    const missing = await httpGetJson(`${info.url}/api/blackboard/bb_missing_scope`);
    assert.equal(missing.status, 404);
    assert.match(missing.json.error, /not found/i);

    await router.blackboardStore.archiveScope(scopeId);
    const archivedRes = await httpGetJson(`${info.url}/api/blackboard/${scopeId}`);
    assert.equal(archivedRes.status, 200);
    assert.equal(archivedRes.json.archived, true);
    assert.equal(archivedRes.json.summary.archived, true);
    assert.equal(archivedRes.json.entries.length, 5);
  } finally {
    await dashboard.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('router_dashboard: /api/health advertises version 1.5.0 + workflow/blackboard capabilities and port reuse falls back for stale servers', async () => {
  const tmpDir = makeTempDir();
  const { cfgPath } = writeTestConfig(tmpDir);
  const router = createRouter({
    configPath: cfgPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runShell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 }),
  });
  const dashboard = createDashboardServer({ router, configPath: cfgPath, host: '127.0.0.1', port: 0 });
  const info = await dashboard.start();
  try {
    const healthRes = await httpGetJson(`${info.url}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.ok, true);
    assert.equal(healthRes.json.service, 'opencode-router-dashboard');
    assert.equal(healthRes.json.version, '1.5.0');
    assert.ok(Array.isArray(healthRes.json.capabilities));
    assert.ok(healthRes.json.capabilities.includes('workflow'));
    assert.ok(healthRes.json.capabilities.includes('blackboard'));
  } finally {
    await dashboard.stop();
  }

  const staleHealthPayloads = [
    {
      ok: true,
      service: 'opencode-router-dashboard',
      version: '1.4.0',
      capabilities: ['topology', 'workflow', 'blackboard'],
    },
    {
      ok: true,
      service: 'opencode-router-dashboard',
      version: '1.5.0',
      capabilities: ['topology', 'workflow'],
    },
  ];

  try {
    for (const payload of staleHealthPayloads) {
      const legacyServer = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(payload));
      });
      await new Promise((resolve, reject) => {
        legacyServer.once('error', reject);
        legacyServer.listen(0, '127.0.0.1', resolve);
      });
      const legacyPort = legacyServer.address().port;
      const fresh = createDashboardServer({
        router,
        configPath: cfgPath,
        host: '127.0.0.1',
        port: legacyPort,
      });
      try {
        const freshInfo = await fresh.start();
        assert.equal(freshInfo.running, true);
        assert.equal(freshInfo.reused, false);
        assert.notEqual(freshInfo.port, legacyPort);
        assert.ok(freshInfo.url.startsWith(`http://127.0.0.1:${freshInfo.port}`));
        const freshHealth = await httpGetJson(`${freshInfo.url}/api/health`);
        assert.equal(freshHealth.json.version, '1.5.0');
        assert.ok(freshHealth.json.capabilities.includes('blackboard'));
      } finally {
        await fresh.stop();
        await new Promise((resolve) => legacyServer.close(resolve));
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('router_dashboard: HTML includes workflow stages, blackboard filters/types, paused status, and MCP blackboard bridge', async () => {
  const tmpDir = makeTempDir();
  const { cfgPath } = writeTestConfig(tmpDir);
  const dashboard = createDashboardServer({ configPath: cfgPath, host: '127.0.0.1', port: 0 });
  const info = await dashboard.start();
  try {
    const htmlRes = await httpGetJson(`${info.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.body, /Live Session Topology/);
    assert.match(htmlRes.body, /Delegation Task List/);
    assert.match(htmlRes.body, /Workflow Stages/);
    assert.match(htmlRes.body, /Blackboard/);
    for (const label of ['Finding', 'Contract', 'Review', 'Blocker']) {
      assert.match(htmlRes.body, new RegExp(label));
    }
    assert.match(htmlRes.body, /st-paused_for_orchestrator/);
    assert.match(htmlRes.body, /router_dashboard_blackboard/);
  } finally {
    await dashboard.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('router_mcp: exposes v1.5 workflow/blackboard tools and serves router_blackboard + router_dashboard_blackboard over JSON-RPC', async () => {
  const tmpDir = makeTempDir();
  const { cfgPath } = writeTestConfig(tmpDir, {
    dashboard: { enabled: true, host: '127.0.0.1', port: 0, auto_start: false },
  });
  const router = createRouter({
    configPath: cfgPath,
    detectServer: async () => ({ online: false, url: null, mode: 'standalone' }),
    runShell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 }),
  });
  const scopeId = 'bb_mcp_scope';
  await router.blackboardStore.createScope({
    scope_id: scopeId,
    parent_task_id: 'task-mcp',
    scope_kind: 'workflow',
    title: 'MCP Scope',
    workspace_dir: tmpDir,
    initial_entries: [
      {
        type: 'contract',
        title: 'MCP Contract',
        content: 'Keep MCP shape stable',
        contract_key: 'mcp.shape',
      },
    ],
  });
  await router.blackboardStore.appendEntries(scopeId, [
    { type: 'finding', title: 'MCP Finding', content: 'Observed MCP detail' },
    { type: 'blocker', severity: 'warning', title: 'MCP Blocker', content: 'MCP blocked' },
  ]);

  const mcpScript = path.join(REPO_ROOT, 'scripts', 'router_mcp.mjs');
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'router_blackboard', arguments: { action: 'list' } },
    },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'router_blackboard',
        arguments: { action: 'read', scope_id: scopeId, type: 'contract' },
      },
    },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'router_dashboard_blackboard',
        arguments: { scope_id: 'bb_mcp_missing_scope' },
      },
    },
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'router_dashboard_blackboard',
        arguments: { scope_id: scopeId },
      },
    },
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'router_dashboard_blackboard',
        arguments: { scope_id: scopeId, type: 'finding' },
      },
    },
  ];

  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpScript], {
      env: {
        ...process.env,
        OPENCODE_ROUTER_CONFIG: cfgPath,
        OPENCODE_ROUTER_NO_DASHBOARD: '1',
        OPENCODE_ROUTER_DISABLE_WARM_SERVER: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`MCP server timed out. stdout=${stdout} stderr=${stderr}`));
    }, 20000);
    let resolveAll;
    const allResponses = new Promise((r) => {
      resolveAll = r;
    });
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      const lines = stdout.trim().split('\n').filter(Boolean);
      if (lines.length >= requests.length) resolveAll();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      settled = true;
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    });
    child.stdin.write(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`);
    allResponses.then(() => {
      child.stdin.end();
    });
  });

  assert.equal(out.code, 0, `MCP stderr: ${out.stderr}`);
  const responses = out.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const byId = new Map(responses.map((r) => [r.id, r]));

  const tools = byId.get(1).result.tools;
  const toolNames = tools.map((t) => t.name);
  assert.ok(toolNames.includes('route_workflow'));
  assert.ok(toolNames.includes('router_blackboard'));
  assert.ok(toolNames.includes('router_dashboard_blackboard'));

  const listResp = byId.get(2).result;
  assert.equal(listResp.isError, false);
  const listData = JSON.parse(listResp.content[0].text);
  assert.equal(listData.status, 'ok');
  assert.equal(listData.action, 'list');
  assert.ok(listData.scopes.some((s) => s.scope_id === scopeId));

  const readResp = byId.get(3).result;
  assert.equal(readResp.isError, false);
  const readData = JSON.parse(readResp.content[0].text);
  assert.equal(readData.status, 'ok');
  assert.equal(readData.scope_id, scopeId);
  assert.equal(readData.entries.length, 1);
  assert.equal(readData.entries[0].type, 'contract');
  assert.equal(readData.archived, false);

  const missingResp = byId.get(4).result;
  assert.equal(missingResp.isError, true);
  const missingData = JSON.parse(missingResp.content[0].text);
  assert.equal(missingData.ok, false);
  assert.equal(missingData.statusCode, 404);
  assert.match(missingData.error, /not found/i);

  const scopeResp = byId.get(5).result;
  assert.equal(scopeResp.isError, false);
  const scopeData = JSON.parse(scopeResp.content[0].text);
  assert.equal(scopeData.scope_id, scopeId);
  assert.equal(scopeData.archived, false);
  assert.equal(scopeData.entries.length, 3);
  assert.ok(scopeData.summary && typeof scopeData.summary === 'object');
  assert.equal(scopeData.summary.total_entries, 3);

  const filteredResp = byId.get(6).result;
  assert.equal(filteredResp.isError, false);
  const filteredData = JSON.parse(filteredResp.content[0].text);
  assert.equal(filteredData.entries.length, 1);
  assert.equal(filteredData.entries[0].type, 'finding');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('router_dashboard: GET /api/logs/%E0%A4%A returns HTTP 400 JSON without crashing the server', async () => {
  const tmpDir = makeTempDir();
  const { cfgPath } = writeTestConfig(tmpDir);
  const dashboard = createDashboardServer({ configPath: cfgPath, host: '127.0.0.1', port: 0 });
  const info = await dashboard.start();
  try {
    const badRes = await httpGetJson(`${info.url}/api/logs/%E0%A4%A`);
    assert.equal(badRes.status, 400);
    assert.equal(badRes.json.error, 'Invalid taskId encoding');

    const healthRes = await httpGetJson(`${info.url}/api/health`);
    assert.equal(healthRes.status, 200);
  } finally {
    await dashboard.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
