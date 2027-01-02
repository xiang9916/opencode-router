import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { buildChildEnv } from '../scripts/router_core.mjs';
import {
  estimateEditLines,
  evaluateHookPayload,
  extractPatchInfo,
  isLightweightConfigFile,
  isLockfile,
} from '../scripts/enforce_routing_hook.mjs';
import { parseCliArgs, runCli } from '../scripts/router_cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'scripts', 'router_cli.mjs');
const INSTALL_PATH = path.join(ROOT, 'scripts', 'install-remote.sh');
const PACK_PATH = path.join(ROOT, 'scripts', 'pack-remote-skill.mjs');

function makeTmpDir(t, prefix = 'opencode-router-remote-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureDeps(extra = {}) {
  const stdout = [];
  const stderr = [];
  return {
    stdout,
    stderr,
    deps: { stdout, stderr, ...extra },
    stdoutText: () => stdout.join(''),
    stderrText: () => stderr.join(''),
  };
}

function createFakeRouter(handlers = {}) {
  const calls = {
    explore: [],
    implement: [],
    verify: [],
    wait: [],
    cancel: [],
    task: [],
    recentTasks: [],
    status: 0,
  };
  const router = {
    async routeExplore(input) {
      calls.explore.push(input);
      if (handlers.routeExplore) return handlers.routeExplore(input);
      return { status: 'ok', tool: 'route_explore', input };
    },
    async routeImplement(input) {
      calls.implement.push(input);
      if (handlers.routeImplement) return handlers.routeImplement(input);
      return { status: 'ok', tool: 'route_implement', input };
    },
    async routeVerify(input) {
      calls.verify.push(input);
      if (handlers.routeVerify) return handlers.routeVerify(input);
      return { status: 'ok', tool: 'route_verify', input };
    },
    async routeWait(input) {
      calls.wait.push(input);
      if (handlers.routeWait) return handlers.routeWait(input);
      return { status: 'running', task_id: input.task_id };
    },
    async routeCancel(input) {
      calls.cancel.push(input);
      if (handlers.routeCancel) return handlers.routeCancel(input);
      return { status: 'cancelled', task_id: input.task_id };
    },
    async routerTask(input) {
      calls.task.push(input);
      if (handlers.routerTask) return handlers.routerTask(input);
      return { task_id: input.task_id, status: 'ok' };
    },
    async routerRecentTasks(input) {
      calls.recentTasks.push(input);
      if (handlers.routerRecentTasks) return handlers.routerRecentTasks(input);
      return [{ task_id: 'recent-1' }];
    },
    async routerStatus() {
      calls.status += 1;
      if (handlers.routerStatus) return handlers.routerStatus();
      return { status: 'ok', tool: 'router_status' };
    },
  };
  return { router, calls };
}

function runInstall(home, target, args = []) {
  return spawnSync(
    'bash',
    [INSTALL_PATH, '--target', target, ...args],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        OPENCODE_API_KEY: '',
      },
    },
  );
}

function assertSucceeded(result, label) {
  assert.equal(
    result.status,
    0,
    `${label} exited with ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
}

function isExecutable(filePath) {
  return (fs.statSync(filePath).mode & 0o111) !== 0;
}

// ---------------------------------------------------------------------------
// a) buildChildEnv()
// ---------------------------------------------------------------------------

test('buildChildEnv appends ~/.opencode/bin to PATH without duplicating it', (t) => {
  const original = {
    PATH: process.env.PATH,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const opencodeBinDir = path.join(os.homedir(), '.opencode', 'bin');

  process.env.PATH = ['/usr/bin', '/bin'].join(path.delimiter);
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;

  const env1 = buildChildEnv();
  assert.equal(
    env1.PATH,
    ['/usr/bin', '/bin', opencodeBinDir].join(path.delimiter),
  );
  assert.equal(env1.NO_PROXY, '127.0.0.1,localhost');
  assert.equal(env1.no_proxy, '127.0.0.1,localhost');

  // Already present: keep the existing PATH unchanged (no duplicate entry).
  const existingPath = ['/usr/bin', opencodeBinDir, '/bin'].join(path.delimiter);
  process.env.PATH = existingPath;
  const env2 = buildChildEnv();
  assert.equal(env2.PATH, existingPath);
  assert.equal(
    env2.PATH.split(path.delimiter).filter((part) => part === opencodeBinDir).length,
    1,
  );
});

test('buildChildEnv merges NO_PROXY and no_proxy while preserving existing entries', (t) => {
  const original = {
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  delete process.env.NO_PROXY;
  process.env.no_proxy = 'corp.local, 127.0.0.1';
  const envFromLower = buildChildEnv();
  assert.equal(envFromLower.NO_PROXY, 'corp.local,127.0.0.1,localhost');
  assert.equal(envFromLower.no_proxy, 'corp.local,127.0.0.1,localhost');

  process.env.NO_PROXY = 'example.com, localhost, 127.0.0.1';
  process.env.no_proxy = 'stale.example';
  const envFromUpper = buildChildEnv();
  assert.equal(envFromUpper.NO_PROXY, 'example.com,localhost,127.0.0.1');
  assert.equal(envFromUpper.no_proxy, 'example.com,localhost,127.0.0.1');
});

// ---------------------------------------------------------------------------
// b) parseCliArgs() and runCli()
// ---------------------------------------------------------------------------

test('runCli --help/-h and --version/-v return 0 and write to stdout', async () => {
  for (const flag of ['--help', '-h']) {
    const parsed = parseCliArgs([flag]);
    assert.equal(parsed.help, true);
    assert.equal(parsed.version, false);

    const { deps, stdoutText, stderrText } = captureDeps();
    const code = await runCli([flag], deps);
    assert.equal(code, 0);
    assert.match(stdoutText(), /Usage: opencode-router <command> \[options\]/);
    assert.equal(stderrText(), '');
  }

  for (const flag of ['--version', '-v']) {
    const parsed = parseCliArgs([flag]);
    assert.equal(parsed.version, true);
    assert.equal(parsed.help, false);

    const { deps, stdoutText, stderrText } = captureDeps();
    const code = await runCli([flag], deps);
    assert.equal(code, 0);
    assert.match(stdoutText(), /^opencode-router \d+\.\d+\.\d+\n$/);
    assert.equal(stderrText(), '');
  }
});

test('parseCliArgs parses explore options, aliases, repeatable flags, and --json precedence', () => {
  const parsed = parseCliArgs([
    'explore',
    'Where is the entry point?',
    '--workspace',
    '/workspace/project',
    '--target-path',
    'src',
    '--target-path',
    'scripts',
    '--target-paths',
    'tests, templates',
    '--max-chars',
    '1234',
  ]);
  assert.equal(parsed.command, 'explore');
  assert.equal(parsed.tool, 'route_explore');
  assert.equal(parsed.input.question, 'Where is the entry point?');
  assert.equal(parsed.input.workspace_dir, '/workspace/project');
  assert.deepEqual(parsed.input.target_paths, ['src', 'scripts', 'tests', 'templates']);
  assert.equal(parsed.input.max_chars, 1234);

  const alias = parseCliArgs(['route_explore', '--question', 'Alias question']);
  assert.equal(alias.command, 'explore');
  assert.equal(alias.tool, 'route_explore');
  assert.equal(alias.input.question, 'Alias question');

  const override = parseCliArgs([
    'explore',
    '--json',
    JSON.stringify({
      question: 'from json',
      workspace_dir: '/json/ws',
      target_paths: ['json-path'],
      max_chars: 10,
    }),
    '--question',
    'from flag',
    '--workspace',
    '/flag/ws',
    '--max-chars',
    '25',
    '--target-path',
    'flag-path',
  ]);
  assert.equal(override.input.question, 'from flag');
  assert.equal(override.input.workspace_dir, '/flag/ws');
  assert.equal(override.input.max_chars, 25);
  assert.deepEqual(override.input.target_paths, ['flag-path']);

  const overrideViaJsonInput = parseCliArgs([
    'explore',
    '--json-input',
    JSON.stringify({ question: 'base', max_chars: 999 }),
    '--max-chars',
    '42',
  ]);
  assert.equal(overrideViaJsonInput.input.question, 'base');
  assert.equal(overrideViaJsonInput.input.max_chars, 42);
});

test('runCli explore and route_explore dispatch parsed input to router', async () => {
  for (const subcommand of ['explore', 'route_explore']) {
    const { router, calls } = createFakeRouter({
      routeExplore: (input) => ({ status: 'ok', echoed: input }),
    });
    const { deps, stdoutText, stderrText } = captureDeps({ router });
    const code = await runCli(
      [
        subcommand,
        'Inspect module boundaries',
        '--workspace',
        '/ws',
        '--target-path',
        'src',
        '--target-path',
        'lib',
        '--target-paths',
        'a,b',
        '--max-chars',
        '512',
        '--json',
        JSON.stringify({ question: 'ignored', max_chars: 9, workspace_dir: '/ignored' }),
      ],
      deps,
    );
    assert.equal(code, 0);
    assert.equal(stderrText(), '');
    assert.equal(calls.explore.length, 1);
    assert.deepEqual(calls.explore[0], {
      question: 'Inspect module boundaries',
      workspace_dir: '/ws',
      target_paths: ['src', 'lib', 'a', 'b'],
      max_chars: 512,
    });
    const output = JSON.parse(stdoutText());
    assert.equal(output.status, 'ok');
    assert.deepEqual(output.echoed, calls.explore[0]);
  }
});

test('parseCliArgs parses implement options including --spec-file and repeatable allowlists', (t) => {
  const tmp = makeTmpDir(t);
  const specFile = path.join(tmp, 'spec.md');
  fs.writeFileSync(specFile, 'Spec loaded from file\nwith two lines', 'utf8');

  const parsed = parseCliArgs([
    'implement',
    '--spec',
    'Inline spec',
    '--workspace',
    '/ws',
    '--allowed-file',
    'src/a.js',
    '--allowed-file',
    'src/b.js',
    '--allowed-files',
    'scripts/c.mjs, tests/d.test.mjs',
    '--verify',
    'node --test',
  ]);
  assert.equal(parsed.command, 'implement');
  assert.equal(parsed.tool, 'route_implement');
  assert.equal(parsed.input.spec, 'Inline spec');
  assert.equal(parsed.input.workspace_dir, '/ws');
  assert.deepEqual(parsed.input.allowed_files, [
    'src/a.js',
    'src/b.js',
    'scripts/c.mjs',
    'tests/d.test.mjs',
  ]);
  assert.equal(parsed.input.verify_command, 'node --test');

  const fromFile = parseCliArgs([
    'route_implement',
    '--spec-file',
    specFile,
    '--verify-command',
    'npm test',
    '--allowed-file',
    'only.js',
    '--json',
    JSON.stringify({ workspace_dir: '/from/json', spec: 'base spec' }),
  ]);
  assert.equal(fromFile.command, 'implement');
  assert.equal(fromFile.tool, 'route_implement');
  assert.equal(fromFile.input.spec, 'Spec loaded from file\nwith two lines');
  assert.equal(fromFile.input.workspace_dir, '/from/json');
  assert.equal(fromFile.input.verify_command, 'npm test');
  assert.deepEqual(fromFile.input.allowed_files, ['only.js']);
});

test('runCli implement and route_implement return 0 with structured JSON even on verify_failed', async () => {
  for (const subcommand of ['implement', 'route_implement']) {
    const verifyFailedResult = {
      status: 'verify_failed',
      verify_exit_code: 1,
      summary: 'tests failed',
    };
    const { router, calls } = createFakeRouter({
      routeImplement: (input) => ({ ...verifyFailedResult, received: input }),
    });
    const { deps, stdoutText, stderrText } = captureDeps({ router });
    const code = await runCli(
      [
        subcommand,
        '--spec',
        'Fix failing test',
        '--workspace',
        '/ws',
        '--allowed-file',
        'src/a.js',
        '--allowed-file',
        'src/b.js',
        '--allowed-files',
        'tests/a.test.mjs,tests/b.test.mjs',
        '--verify',
        'npm test',
        '--json',
        JSON.stringify({ spec: 'old spec', verify_command: 'old verify' }),
      ],
      deps,
    );
    assert.equal(code, 0);
    assert.equal(stderrText(), '');
    assert.equal(calls.implement.length, 1);
    assert.deepEqual(calls.implement[0], {
      spec: 'Fix failing test',
      workspace_dir: '/ws',
      allowed_files: [
        'src/a.js',
        'src/b.js',
        'tests/a.test.mjs',
        'tests/b.test.mjs',
      ],
      verify_command: 'npm test',
    });
    const output = JSON.parse(stdoutText());
    assert.equal(output.status, 'verify_failed');
    assert.equal(output.verify_exit_code, 1);
  }
});

test('parseCliArgs and runCli verify support positional and --command/--goal with alias', async () => {
  const positional = parseCliArgs(['verify', 'npm run lint']);
  assert.equal(positional.command, 'verify');
  assert.equal(positional.tool, 'route_verify');
  assert.equal(positional.input.command_or_goal, 'npm run lint');

  const byCommand = parseCliArgs(['verify', '--command', 'npm test', '--workspace', '/ws']);
  assert.equal(byCommand.input.command_or_goal, 'npm test');
  assert.equal(byCommand.input.workspace_dir, '/ws');

  const byGoalAlias = parseCliArgs(['route_verify', '--goal', 'lint passes']);
  assert.equal(byGoalAlias.command, 'verify');
  assert.equal(byGoalAlias.tool, 'route_verify');
  assert.equal(byGoalAlias.input.command_or_goal, 'lint passes');

  for (const [argv, expectedGoal] of [
    [['verify', 'run smoke tests'], 'run smoke tests'],
    [['route_verify', '--command', 'npm test'], 'npm test'],
    [['route_verify', '--goal', 'all checks pass'], 'all checks pass'],
  ]) {
    const { router, calls } = createFakeRouter({
      routeVerify: (input) => ({ status: 'ok', verified: input.command_or_goal }),
    });
    const { deps, stdoutText, stderrText } = captureDeps({ router });
    const code = await runCli(argv, deps);
    assert.equal(code, 0);
    assert.equal(stderrText(), '');
    assert.equal(calls.verify.length, 1);
    assert.equal(calls.verify[0].command_or_goal, expectedGoal);
    assert.deepEqual(JSON.parse(stdoutText()), {
      status: 'ok',
      verified: expectedGoal,
    });
  }
});

test('standalone CLI verify passes enforceSyncDeadline:false to routeVerify', async () => {
  let captured = null;
  const fakeRouter = {
    async routeVerify(input, options) {
      captured = { input, options };
      return { status: 'ok', tool: 'route_verify' };
    },
  };
  const { deps, stdoutText, stderrText } = captureDeps({
    createRouter: () => fakeRouter,
  });
  const code = await runCli(['verify', 'npm test', '--workspace', '/ws'], deps);
  assert.equal(code, 0);
  assert.equal(stderrText(), '');
  assert.ok(captured, 'routeVerify should be called');
  assert.equal(captured.input.command_or_goal, 'npm test');
  assert.deepEqual(captured.options, { enforceSyncDeadline: false });
  assert.deepEqual(JSON.parse(stdoutText()), { status: 'ok', tool: 'route_verify' });
});

test('status and router_status with --compact emit single-line JSON', async () => {
  for (const subcommand of ['status', 'router_status']) {
    const parsed = parseCliArgs([subcommand, '--compact']);
    assert.equal(parsed.command, 'status');
    assert.equal(parsed.tool, 'router_status');
    assert.equal(parsed.compact, true);

    const statusResult = {
      status: 'ok',
      tiers: { explore: { model: 'm1' }, coder: { model: 'm2' } },
    };
    const { router, calls } = createFakeRouter({
      routerStatus: () => statusResult,
    });
    const { deps, stdoutText, stderrText } = captureDeps({ router });
    const code = await runCli([subcommand, '--compact'], deps);
    assert.equal(code, 0);
    assert.equal(stderrText(), '');
    assert.equal(calls.status, 1);
    const raw = stdoutText();
    assert.ok(raw.endsWith('\n'));
    assert.equal(raw.trimEnd().split('\n').length, 1);
    assert.deepEqual(JSON.parse(raw), statusResult);
  }
});

test('runCli --stdin reads JSON from injected text and stream with CLI override precedence', async () => {
  const parsed = parseCliArgs(['explore', '--stdin']);
  assert.equal(parsed.useStdin, true);
  assert.equal(parsed.command, 'explore');

  {
    const { router, calls } = createFakeRouter();
    const { deps, stdoutText, stderrText } = captureDeps({
      router,
      stdin: JSON.stringify({
        question: 'from stdin text',
        workspace_dir: '/stdin/ws',
        max_chars: 12,
      }),
    });
    const code = await runCli(['explore', '--stdin', '--question', 'flag wins'], deps);
    assert.equal(code, 0);
    assert.equal(stderrText(), '');
    assert.deepEqual(calls.explore[0], {
      question: 'flag wins',
      workspace_dir: '/stdin/ws',
      max_chars: 12,
    });
    assert.deepEqual(JSON.parse(stdoutText()), {
      status: 'ok',
      tool: 'route_explore',
      input: calls.explore[0],
    });
  }

  {
    const { router, calls } = createFakeRouter();
    const stdin = Readable.from([
      JSON.stringify({ spec: 'from stdin stream', allowed_files: ['src/stream.js'] }),
    ]);
    const { deps, stderrText } = captureDeps({ router, stdin });
    const code = await runCli(['route_implement', '--stdin'], deps);
    assert.equal(code, 0);
    assert.equal(stderrText(), '');
    assert.deepEqual(calls.implement[0], {
      spec: 'from stdin stream',
      allowed_files: ['src/stream.js'],
    });
  }
});

test('runCli missing required args and unknown subcommands return exitCode 2 to stderr', async () => {
  assert.throws(
    () => parseCliArgs(['unknown-command']),
    (err) => err.exitCode === 2 && /Unknown subcommand/.test(err.message),
  );
  assert.throws(
    () => parseCliArgs(['explore']),
    (err) => err.exitCode === 2 && /requires a non-empty --question/.test(err.message),
  );
  assert.throws(
    () => parseCliArgs([]),
    (err) => err.exitCode === 2 && /Missing subcommand/.test(err.message),
  );

  for (const argv of [
    [],
    ['explore'],
    ['implement', '--spec', '   '],
    ['verify'],
    ['unknown-command'],
    ['explore', '--not-a-flag', 'x'],
  ]) {
    const { deps, stdoutText, stderrText } = captureDeps();
    const code = await runCli(argv, deps);
    assert.equal(code, 2, `expected exitCode 2 for argv: ${JSON.stringify(argv)}`);
    assert.equal(stdoutText(), '');
    assert.match(stderrText(), /^error: /);
  }
});

test('runCli unexpected router exception returns exitCode 1 to stderr', async () => {
  const { router } = createFakeRouter({
    routeExplore: () => {
      throw new Error('router exploded');
    },
  });
  const { deps, stdoutText, stderrText } = captureDeps({ router });
  const code = await runCli(['explore', 'question'], deps);
  assert.equal(code, 1);
  assert.equal(stdoutText(), '');
  assert.match(stderrText(), /^error: router exploded\n$/);

  const createDeps = captureDeps({
    createRouter: () => {
      throw new Error('config failed to load');
    },
  });
  const createCode = await runCli(['status'], createDeps.deps);
  assert.equal(createCode, 1);
  assert.equal(createDeps.stdoutText(), '');
  assert.match(createDeps.stderrText(), /^error: config failed to load\n$/);
});

// ---------------------------------------------------------------------------
// c) End-to-end subprocess invocation of scripts/router_cli.mjs
// ---------------------------------------------------------------------------

test('router_cli.mjs subprocess --version, --help, status --compact, and invalid args', () => {
  const env = { ...process.env };

  const version = spawnSync(process.execPath, [CLI_PATH, '--version'], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
  assert.equal(version.status, 0);
  assert.match(version.stdout, /^opencode-router \d+\.\d+\.\d+\n$/);
  assert.equal(version.stderr, '');

  const help = spawnSync(process.execPath, [CLI_PATH, '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: opencode-router <command> \[options\]/);
  assert.equal(help.stderr, '');

  const status = spawnSync(
    process.execPath,
    [CLI_PATH, 'status', '--compact', '--config', path.join(ROOT, 'router-config.json')],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env,
    },
  );
  assert.equal(status.status, 0, `status stderr:\n${status.stderr}`);
  assert.equal(status.stderr, '');
  assert.equal(status.stdout.trimEnd().split('\n').length, 1);
  const statusJson = JSON.parse(status.stdout);
  assert.equal(typeof statusJson.status, 'string');

  const invalidSubcommand = spawnSync(process.execPath, [CLI_PATH, 'invalid-subcommand'], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
  assert.equal(invalidSubcommand.status, 2);
  assert.equal(invalidSubcommand.stdout, '');
  assert.match(invalidSubcommand.stderr, /^error: Unknown subcommand: invalid-subcommand/);

  const missingArgs = spawnSync(process.execPath, [CLI_PATH, 'explore'], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
  assert.equal(missingArgs.status, 2);
  assert.equal(missingArgs.stdout, '');
  assert.match(missingArgs.stderr, /^error: .*requires a non-empty --question/);
});

// ---------------------------------------------------------------------------
// d) Remote skill bundle check
// ---------------------------------------------------------------------------

test('pack-remote-skill.mjs --check passes and SKILL.md is valid', () => {
  const result = spawnSync(process.execPath, [PACK_PATH, '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assertSucceeded(result, 'pack-remote-skill --check');
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /remote-skill bundle is in sync/);

  const skillPath = path.join(ROOT, 'remote-skill', 'opencode-router', 'SKILL.md');
  assert.ok(fs.existsSync(skillPath), 'remote-skill SKILL.md should exist');
  const skill = fs.readFileSync(skillPath, 'utf8');
  assert.match(skill, /^name: opencode-router$/m);
});

// ---------------------------------------------------------------------------
// e) End-to-end install-remote.sh tests
// ---------------------------------------------------------------------------

test('install-remote.sh fresh install creates bundle, global fallback, shim, GEMINI.md, and environment.json', (t) => {
  const home = makeTmpDir(t, 'opencode-router-home-');
  const target = makeTmpDir(t, 'opencode-router-target-');

  const result = runInstall(home, target, ['--no-opencode']);
  assertSucceeded(result, 'install-remote.sh fresh install');

  const skillRoot = path.join(target, '.agents', 'skills', 'opencode-router');
  const expectedSkillFiles = [
    'SKILL.md',
    'router-config.json',
    path.join('scripts', 'router_cli.mjs'),
    path.join('scripts', 'router_core.mjs'),
    path.join('scripts', 'setup-opencode.sh'),
    path.join('references', 'GEMINI.template.md'),
  ];
  for (const rel of expectedSkillFiles) {
    const abs = path.join(skillRoot, rel);
    assert.ok(fs.existsSync(abs), `missing installed skill file: ${rel}`);
    assert.ok(fs.statSync(abs).isFile(), `installed skill path is not a file: ${rel}`);
  }
  assert.ok(isExecutable(path.join(skillRoot, 'scripts', 'router_cli.mjs')));
  assert.ok(isExecutable(path.join(skillRoot, 'scripts', 'setup-opencode.sh')));

  for (const rel of [
    path.join('scripts', 'router_cli.mjs'),
    path.join('scripts', 'router_core.mjs'),
    'router-config.json',
  ]) {
    const abs = path.join(home, '.opencode-router', rel);
    assert.ok(fs.existsSync(abs), `missing global fallback file: ~/.opencode-router/${rel}`);
  }

  const shimPath = path.join(home, '.opencode', 'bin', 'opencode-router');
  assert.ok(fs.existsSync(shimPath), 'missing CLI shim at ~/.opencode/bin/opencode-router');
  assert.ok(isExecutable(shimPath), 'CLI shim should be executable');

  const geminiPath = path.join(target, 'GEMINI.md');
  assert.ok(fs.existsSync(geminiPath), 'GEMINI.md should be created');
  const gemini = fs.readFileSync(geminiPath, 'utf8');
  assert.match(gemini, /<!-- opencode-router:start -->/);
  assert.match(gemini, /<!-- opencode-router:end -->/);
  assert.ok(
    gemini.indexOf('<!-- opencode-router:start -->') <
      gemini.indexOf('<!-- opencode-router:end -->'),
    'GEMINI.md markers should be in order',
  );

  const envPath = path.join(target, '.agents', 'environment.json');
  assert.ok(fs.existsSync(envPath), '.agents/environment.json should be created');
  const envData = JSON.parse(fs.readFileSync(envPath, 'utf8'));
  assert.equal(typeof envData.install, 'string');
  assert.match(envData.install, /setup-opencode\.sh/);
});

test('install-remote.sh re-run preserves custom GEMINI.md, config, and environment.json keys idempotently', (t) => {
  const home = makeTmpDir(t, 'opencode-router-home-');
  const target = makeTmpDir(t, 'opencode-router-target-');

  assertSucceeded(runInstall(home, target, ['--no-opencode']), 'initial install');

  const startMarker = '<!-- opencode-router:start -->';
  const endMarker = '<!-- opencode-router:end -->';
  const geminiPath = path.join(target, 'GEMINI.md');
  const configPath = path.join(target, '.agents', 'skills', 'opencode-router', 'router-config.json');
  const envPath = path.join(target, '.agents', 'environment.json');

  const installedGemini = fs.readFileSync(geminiPath, 'utf8');
  const markerStart = installedGemini.indexOf(startMarker);
  const markerEnd = installedGemini.indexOf(endMarker);
  assert.ok(markerStart >= 0 && markerEnd > markerStart);
  const customizedGemini = [
    '# Custom project rules',
    'custom-before-block',
    '',
    installedGemini.slice(0, markerStart).trimEnd(),
    `${startMarker}\nSTALE CONTENT TO BE REPLACED\n${endMarker}`,
    installedGemini.slice(markerEnd + endMarker.length).replace(/^\n*/, ''),
    'custom-after-block',
    '',
  ].join('\n');
  fs.writeFileSync(geminiPath, customizedGemini, 'utf8');

  const customConfigText = `${JSON.stringify(
    {
      explore: { model: 'custom/explore-model' },
      coder: { model: 'custom/coder-model' },
      fallback_chain: [],
      max_output_chars: 4321,
    },
    null,
    2,
  )}\n`;
  fs.writeFileSync(configPath, customConfigText, 'utf8');

  const customEnv = {
    install: 'echo custom-setup-step',
    terminals: [{ name: 'my-terminal', shell: 'bash' }],
    custom_key: { nested: true },
  };
  fs.writeFileSync(envPath, `${JSON.stringify(customEnv, null, 2)}\n`, 'utf8');

  assertSucceeded(runInstall(home, target, ['--no-opencode']), 'second install');

  const templatePath = path.join(ROOT, 'templates', 'REMOTE_GEMINI.md');
  const template = fs.readFileSync(templatePath, 'utf8').trim();
  const geminiAfter = fs.readFileSync(geminiPath, 'utf8');
  assert.ok(geminiAfter.includes('custom-before-block'), 'custom GEMINI.md content before block preserved');
  assert.ok(geminiAfter.includes('custom-after-block'), 'custom GEMINI.md content after block preserved');
  assert.ok(geminiAfter.includes(`${startMarker}\n${template}\n${endMarker}`), 'marker block refreshed');
  assert.ok(!geminiAfter.includes('STALE CONTENT TO BE REPLACED'), 'stale marker content replaced');
  assert.equal(geminiAfter.split(startMarker).length - 1, 1, 'start marker should not be duplicated');
  assert.equal(geminiAfter.split(endMarker).length - 1, 1, 'end marker should not be duplicated');
  assert.ok(
    geminiAfter.indexOf('custom-before-block') < geminiAfter.indexOf(startMarker),
    'custom content before markers should remain before markers',
  );
  assert.ok(
    geminiAfter.indexOf('custom-after-block') > geminiAfter.indexOf(endMarker),
    'custom content after markers should remain after markers',
  );

  assert.equal(
    fs.readFileSync(configPath, 'utf8'),
    customConfigText,
    'custom router-config.json should be preserved without --force-config',
  );

  const envAfterSecond = JSON.parse(fs.readFileSync(envPath, 'utf8'));
  assert.deepEqual(envAfterSecond.terminals, customEnv.terminals);
  assert.deepEqual(envAfterSecond.custom_key, customEnv.custom_key);
  assert.match(envAfterSecond.install, /^echo custom-setup-step && bash \.agents\/skills\/opencode-router\/scripts\/setup-opencode\.sh$/);

  // Third run must not append setup-opencode.sh again.
  assertSucceeded(runInstall(home, target, ['--no-opencode']), 'third install');
  const envAfterThird = JSON.parse(fs.readFileSync(envPath, 'utf8'));
  assert.deepEqual(envAfterThird, envAfterSecond);
  assert.equal(
    envAfterThird.install.split('setup-opencode.sh').length - 1,
    1,
    'setup-opencode.sh should appear once in install command',
  );

  // --force-config overwrites the custom router-config.json with the bundle copy.
  assertSucceeded(
    runInstall(home, target, ['--no-opencode', '--force-config', '--no-gemini', '--no-env']),
    'force-config install',
  );
  const sourceConfig = fs.readFileSync(path.join(ROOT, 'router-config.json'), 'utf8');
  assert.equal(fs.readFileSync(configPath, 'utf8'), sourceConfig);
});

test('installed ~/.opencode/bin/opencode-router works inside TARGET and outside TARGET', (t) => {
  const home = makeTmpDir(t, 'opencode-router-home-');
  const target = makeTmpDir(t, 'opencode-router-target-');
  const outside = makeTmpDir(t, 'opencode-router-outside-');

  assertSucceeded(runInstall(home, target, ['--no-opencode']), 'install for shim test');

  const shimPath = path.join(home, '.opencode', 'bin', 'opencode-router');
  const env = { ...process.env, HOME: home };

  const inside = spawnSync(shimPath, ['--version'], {
    cwd: target,
    encoding: 'utf8',
    env,
  });
  assert.equal(inside.status, 0, `inside shim stderr:\n${inside.stderr}`);
  assert.match(inside.stdout, /^opencode-router \d+\.\d+\.\d+\n$/);
  assert.equal(inside.stderr, '');

  const outsideResult = spawnSync(shimPath, ['--version'], {
    cwd: outside,
    encoding: 'utf8',
    env,
  });
  assert.equal(outsideResult.status, 0, `outside shim stderr:\n${outsideResult.stderr}`);
  assert.match(outsideResult.stdout, /^opencode-router \d+\.\d+\.\d+\n$/);
  assert.equal(outsideResult.stderr, '');
});

test('install-remote.sh --skill-only does not create GEMINI.md or .agents/environment.json', (t) => {
  const home = makeTmpDir(t, 'opencode-router-home-');
  const target = makeTmpDir(t, 'opencode-router-target-');

  const result = runInstall(home, target, ['--skill-only']);
  assertSucceeded(result, 'skill-only install');

  assert.ok(
    fs.existsSync(path.join(target, '.agents', 'skills', 'opencode-router', 'SKILL.md')),
    'skill bundle should still be installed',
  );
  assert.ok(
    !fs.existsSync(path.join(target, 'GEMINI.md')),
    '--skill-only should not create GEMINI.md',
  );
  assert.ok(
    !fs.existsSync(path.join(target, '.agents', 'environment.json')),
    '--skill-only should not create .agents/environment.json',
  );
});

test('router_cli parses and dispatches swarm, review, --profile, and --review-after-verify', async () => {
  const calls = [];
  const fakeRouter = {
    async routeSwarm(input) {
      calls.push({ fn: 'routeSwarm', input });
      return { batch_id: 'swarm-1', status: 'ok', total: input.tasks.length, succeeded: input.tasks.length, failed: 0, results: [] };
    },
    async routeReview(input) {
      calls.push({ fn: 'routeReview', input });
      return { status: 'ok', verdict: 'APPROVE', blocking_issues: [], blind_spots: [] };
    },
    async routeImplement(input) {
      calls.push({ fn: 'routeImplement', input });
      return { status: 'ok', review: { verdict: 'APPROVE' } };
    },
  };

  const out1 = [];
  const code1 = await runCli(
    [
      'swarm',
      '--mode', 'write',
      '--shared-sop', 'Update exports',
      '--tasks', '[{"id":"s1","target":"a.mjs"}]',
      '--profile', 'worker_light',
      '--max-concurrency', '2',
      '--isolate-worktree',
      '--compact',
    ],
    { router: fakeRouter, stdout: out1 },
  );
  assert.equal(code1, 0);
  assert.equal(calls[0].fn, 'routeSwarm');
  assert.equal(calls[0].input.mode, 'write');
  assert.equal(calls[0].input.profile, 'worker_light');
  assert.equal(calls[0].input.max_concurrency, 2);
  assert.equal(calls[0].input.isolate_worktree, true);

  const out2 = [];
  const code2 = await runCli(
    [
      'review',
      '--mode', 'diff_review',
      '--content', 'Check concurrency safety',
      '--focus-areas', 'concurrency,security',
      '--strictness', 'adversarial',
      '--compact',
    ],
    { router: fakeRouter, stdout: out2 },
  );
  assert.equal(code2, 0);
  assert.equal(calls[1].fn, 'routeReview');
  assert.equal(calls[1].input.mode, 'diff_review');
  assert.deepEqual(calls[1].input.focus_areas, ['concurrency', 'security']);
  assert.equal(calls[1].input.strictness, 'adversarial');

  const out3 = [];
  const code3 = await runCli(
    [
      'implement',
      '--spec', 'Do thing',
      '--profile', 'worker_light',
      '--review-after-verify',
      '--compact',
    ],
    { router: fakeRouter, stdout: out3 },
  );
  assert.equal(code3, 0);
  assert.equal(calls[2].fn, 'routeImplement');
  assert.equal(calls[2].input.profile, 'worker_light');
  assert.equal(calls[2].input.review_after_verify, true);
});

test('router_cli parses implement --session-id/--timeout-sec without --spec and review --use-scout/--no-scout', async () => {
  const calls = [];
  const fakeRouter = {
    async routeImplement(input) {
      calls.push({ fn: 'routeImplement', input });
      return { status: 'ok', summary: 'resumed' };
    },
    async routeReview(input) {
      calls.push({ fn: 'routeReview', input });
      return { status: 'ok', verdict: 'APPROVE', summary: 'ok' };
    },
  };

  const out1 = [];
  const code1 = await runCli(
    ['implement', '--session-id', 'ses_resume_1', '--timeout-sec', '1200', '--compact'],
    { router: fakeRouter, stdout: out1 },
  );
  assert.equal(code1, 0);
  assert.equal(calls[0].fn, 'routeImplement');
  assert.equal(calls[0].input.session_id, 'ses_resume_1');
  assert.equal(calls[0].input.timeout_sec, 1200);

  const out2 = [];
  const code2 = await runCli(
    ['review', '--mode', 'diff_review', '--content', 'Check diff', '--use-scout', '--compact'],
    { router: fakeRouter, stdout: out2 },
  );
  assert.equal(code2, 0);
  assert.equal(calls[1].fn, 'routeReview');
  assert.equal(calls[1].input.use_scout, true);

  const out3 = [];
  const code3 = await runCli(
    ['review', '--mode', 'spec_review', '--content', 'Check spec', '--no-scout', '--compact'],
    { router: fakeRouter, stdout: out3 },
  );
  assert.equal(code3, 0);
  assert.equal(calls[2].input.use_scout, false);
});



test('router_cli parses and dispatches wait, cancel, task, and recent-tasks with aliases and options', async () => {
  const waitParsed = parseCliArgs(['wait', '--task-id', 'impl-1', '--wait-sec', '2.5']);
  assert.equal(waitParsed.command, 'wait');
  assert.equal(waitParsed.tool, 'route_wait');
  assert.deepEqual(waitParsed.input, { task_id: 'impl-1', wait_sec: 2.5 });

  const cancelParsed = parseCliArgs(['route_cancel', 'impl-1']);
  assert.equal(cancelParsed.command, 'cancel');
  assert.equal(cancelParsed.tool, 'route_cancel');
  assert.equal(cancelParsed.input.task_id, 'impl-1');

  const taskParsed = parseCliArgs(['router_task', '--task-id', 'exp-2']);
  assert.equal(taskParsed.command, 'task');
  assert.equal(taskParsed.tool, 'router_task');
  assert.equal(taskParsed.input.task_id, 'exp-2');

  for (const alias of ['recent-tasks', 'recent_tasks', 'router_recent_tasks']) {
    const recentParsed = parseCliArgs([alias, '--limit', '5', '--status', 'ok', '--tool', 'route_explore']);
    assert.equal(recentParsed.command, 'recent-tasks');
    assert.equal(recentParsed.tool, 'router_recent_tasks');
    assert.deepEqual(recentParsed.input, { limit: 5, status: 'ok', tool: 'route_explore' });
  }

  const { router, calls } = createFakeRouter({
    routeWait: (input) => ({ status: 'ok', task_id: input.task_id, summary: 'done' }),
    routeCancel: (input) => ({ status: 'cancelled', task_id: input.task_id }),
    routerTask: (input) => ({ task_id: input.task_id, status: 'ok', session_id: 'ses_1' }),
    routerRecentTasks: () => [{ task_id: 't1', status: 'ok' }, { task_id: 't2', status: 'ok' }],
  });

  const out1 = [];
  const code1 = await runCli(['wait', '--task-id', 'impl-1', '--wait-sec', '1', '--compact'], { router, stdout: out1 });
  assert.equal(code1, 0);
  assert.equal(calls.wait.length, 1);
  assert.deepEqual(calls.wait[0], { task_id: 'impl-1', wait_sec: 1 });
  assert.equal(JSON.parse(out1.join('')).status, 'ok');

  const out2 = [];
  const code2 = await runCli(['cancel', '--task-id', 'impl-1', '--compact'], { router, stdout: out2 });
  assert.equal(code2, 0);
  assert.equal(calls.cancel.length, 1);
  assert.deepEqual(calls.cancel[0], { task_id: 'impl-1' });
  assert.equal(JSON.parse(out2.join('')).status, 'cancelled');

  const out3 = [];
  const code3 = await runCli(['task', 'exp-2', '--compact'], { router, stdout: out3 });
  assert.equal(code3, 0);
  assert.equal(calls.task.length, 1);
  assert.deepEqual(calls.task[0], { task_id: 'exp-2' });
  assert.equal(JSON.parse(out3.join('')).session_id, 'ses_1');

  const out4 = [];
  const code4 = await runCli(['recent-tasks', '--limit', '2', '--compact'], { router, stdout: out4 });
  assert.equal(code4, 0);
  assert.equal(calls.recentTasks.length, 1);
  assert.deepEqual(calls.recentTasks[0], { limit: 2 });
  assert.equal(JSON.parse(out4.join('')).length, 2);

  const missing = await runCli(['wait'], captureDeps().deps);
  assert.equal(missing, 2);
});

test('standalone CLI rejects --async with exit code 2 while injected router allows it', async () => {
  const { deps, stdoutText, stderrText } = captureDeps({
    createRouter: () => {
      throw new Error('standalone --async must be rejected before creating a router');
    },
  });
  const code = await runCli(
    ['explore', '--question', 'async standalone', '--async', '--compact'],
    deps,
  );
  assert.equal(code, 2);
  assert.equal(stdoutText(), '');
  assert.match(stderrText(), /long-lived MCP server/i);
  assert.match(stderrText(), /background/i);
  assert.match(stderrText(), /opencode-router task/);
  assert.match(stderrText(), /recent-tasks/);

  const proc = spawnSync(
    process.execPath,
    [CLI_PATH, 'explore', '--question', 'async standalone', '--async'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(proc.status, 2, `standalone CLI --async should exit 2, stderr: ${proc.stderr}`);
  assert.match(proc.stderr, /long-lived MCP server/i);
});

test('router_cli parses --async, --prefer-paid, --profile coder_fast, --deadline-sec, and --idle-timeout-sec', async () => {
  const implementParsed = parseCliArgs([
    'implement',
    '--spec', 'Fast async task',
    '--workspace', '/ws',
    '--allowed-file', 'src/a.mjs',
    '--verify', 'npm test',
    '--profile', 'coder_fast',
    '--async',
    '--prefer-paid',
    '--deadline-sec', '30',
    '--idle-timeout-sec', '5',
    '--queue-timeout-sec', '2',
  ]);
  assert.equal(implementParsed.command, 'implement');
  assert.equal(implementParsed.input.profile, 'coder_fast');
  assert.equal(implementParsed.input.async, true);
  assert.equal(implementParsed.input.prefer_paid, true);
  assert.equal(implementParsed.input.deadline_sec, 30);
  assert.equal(implementParsed.input.idle_timeout_sec, 5);
  assert.equal(implementParsed.input.queue_timeout_sec, 2);

  const exploreParsed = parseCliArgs([
    'explore',
    'Explore while async',
    '--workspace', '/ws',
    '--profile', 'coder_fast',
    '--async',
    '--prefer-paid',
    '--deadline-sec', '12',
    '--idle-timeout-sec', '3',
  ]);
  assert.equal(exploreParsed.command, 'explore');
  assert.equal(exploreParsed.input.profile, 'coder_fast');
  assert.equal(exploreParsed.input.async, true);
  assert.equal(exploreParsed.input.prefer_paid, true);
  assert.equal(exploreParsed.input.deadline_sec, 12);
  assert.equal(exploreParsed.input.idle_timeout_sec, 3);

  const swarmParsed = parseCliArgs([
    'swarm',
    '--mode', 'readonly',
    '--shared-sop', 'Audit targets',
    '--tasks', '[{"id":"s1","target":"a.mjs"}]',
    '--profile', 'coder_fast',
    '--async',
    '--prefer-paid',
    '--deadline-sec', '20',
    '--idle-timeout-sec', '4',
    '--queue-timeout-sec', '1',
  ]);
  assert.equal(swarmParsed.command, 'swarm');
  assert.equal(swarmParsed.input.profile, 'coder_fast');
  assert.equal(swarmParsed.input.async, true);
  assert.equal(swarmParsed.input.prefer_paid, true);
  assert.equal(swarmParsed.input.deadline_sec, 20);
  assert.equal(swarmParsed.input.idle_timeout_sec, 4);
  assert.equal(swarmParsed.input.queue_timeout_sec, 1);

  const { router, calls } = createFakeRouter({
    routeImplement: (input) => ({ status: 'running', async: true, task_id: 'impl-async-1', input }),
  });
  const out = [];
  const code = await runCli(
    [
      'implement',
      '--spec', 'Run async fast',
      '--workspace', '/ws',
      '--profile', 'coder_fast',
      '--async',
      '--prefer-paid',
      '--deadline-sec', '30',
      '--idle-timeout-sec', '5',
      '--queue-timeout-sec', '2',
      '--compact',
    ],
    { router, stdout: out },
  );
  assert.equal(code, 0);
  assert.equal(calls.implement.length, 1);
  assert.equal(calls.implement[0].profile, 'coder_fast');
  assert.equal(calls.implement[0].async, true);
  assert.equal(calls.implement[0].prefer_paid, true);
  assert.equal(calls.implement[0].deadline_sec, 30);
  assert.equal(calls.implement[0].idle_timeout_sec, 5);
  assert.equal(calls.implement[0].queue_timeout_sec, 2);
  assert.equal(JSON.parse(out.join('')).task_id, 'impl-async-1');
});

test('parseCliArgs parses workflow options, plan/plan-file, resume, and rejects invalid invocations', (t) => {
  const tmp = makeTmpDir(t);
  const stages = [{ id: 's1', kind: 'explore', question: 'Inspect project' }];
  const initialBlackboard = [
    { type: 'contract', title: 'API contract', content: 'Return JSON', contract_key: 'api' },
  ];
  const planFile = path.join(tmp, 'plan.json');
  fs.writeFileSync(
    planFile,
    JSON.stringify({
      stages,
      title: 'Plan title',
      goal: 'Plan goal',
      initial_blackboard: initialBlackboard,
      max_total_reworks: 2,
    }),
    'utf8',
  );

  const parsed = parseCliArgs([
    'workflow',
    '--stages', JSON.stringify(stages),
    '--title', 'My workflow',
    '--goal', 'Ship it',
    '--decisions', JSON.stringify([{ entry_id: 'entry-1', decision: 'allow' }]),
    '--resolve-blocker', 'blocker-1',
    '--resolve-blocker', 'blocker-2',
    '--stage-overrides', JSON.stringify({ s1: { retries: 2 } }),
    '--max-reworks', '4',
    '--prefer-paid',
    '--workspace', '/workspace/project',
  ]);
  assert.equal(parsed.command, 'workflow');
  assert.equal(parsed.tool, 'route_workflow');
  assert.deepEqual(parsed.input.stages, stages);
  assert.equal(parsed.input.title, 'My workflow');
  assert.equal(parsed.input.goal, 'Ship it');
  assert.deepEqual(parsed.input.decisions, [{ entry_id: 'entry-1', decision: 'allow' }]);
  assert.deepEqual(parsed.input.resolve_blocker_ids, ['blocker-1', 'blocker-2']);
  assert.deepEqual(parsed.input.stage_overrides, { s1: { retries: 2 } });
  assert.equal(parsed.input.max_total_reworks, 4);
  assert.equal(parsed.input.prefer_paid, true);
  assert.equal(parsed.input.workspace_dir, '/workspace/project');

  const parsedPlan = parseCliArgs([
    'wf',
    '--plan',
    JSON.stringify({ stages, title: 'Inline plan', goal: 'Inline goal', max_total_reworks: 1 }),
  ]);
  assert.equal(parsedPlan.command, 'workflow');
  assert.deepEqual(parsedPlan.input.stages, stages);
  assert.equal(parsedPlan.input.title, 'Inline plan');
  assert.equal(parsedPlan.input.goal, 'Inline goal');
  assert.equal(parsedPlan.input.max_total_reworks, 1);

  const parsedPlanFile = parseCliArgs([
    'route_workflow',
    '--plan-file', planFile,
    '--title', 'Override title',
  ]);
  assert.equal(parsedPlanFile.command, 'workflow');
  assert.deepEqual(parsedPlanFile.input.stages, stages);
  assert.equal(parsedPlanFile.input.title, 'Override title');
  assert.equal(parsedPlanFile.input.goal, 'Plan goal');
  assert.deepEqual(parsedPlanFile.input.initial_blackboard, initialBlackboard);
  assert.equal(parsedPlanFile.input.max_total_reworks, 2);

  const parsedResume = parseCliArgs([
    'workflow',
    '--resume',
    '--workflow-id', 'wf_paused_1',
    '--decisions', JSON.stringify({ decision: 'continue' }),
  ]);
  assert.equal(parsedResume.input.resume, true);
  assert.equal(parsedResume.input.workflow_id, 'wf_paused_1');
  assert.deepEqual(parsedResume.input.decisions, { decision: 'continue' });
});

test('runCli workflow validates missing stages/resume workflow-id with exit 2 and exits 0 on paused_for_orchestrator', async () => {
  const invalidStages = await runCli(['workflow'], captureDeps().deps);
  assert.equal(invalidStages, 2);
  const invalidStagesNoPlan = await runCli(['workflow', '--title', 'No stages'], captureDeps().deps);
  assert.equal(invalidStagesNoPlan, 2);
  const invalidResume = await runCli(['workflow', '--resume'], captureDeps().deps);
  assert.equal(invalidResume, 2);
  const invalidResumeWithId = captureDeps();
  const invalidResumeWithIdCode = await runCli(
    ['workflow', '--resume', '--workflow-id', '  '],
    invalidResumeWithId.deps,
  );
  assert.equal(invalidResumeWithIdCode, 2);
  assert.match(invalidResumeWithId.stderrText(), /--workflow-id/);

  const calls = [];
  const router = {
    async routeWorkflow(input, callOptions) {
      calls.push({ input, callOptions });
      if (input.resume === true) {
        return { status: 'paused_for_orchestrator', workflow_id: input.workflow_id };
      }
      return { status: 'completed', workflow_id: 'wf_new_1' };
    },
  };

  const stages = [{ id: 's1', kind: 'explore', question: 'Inspect project' }];
  const out1 = [];
  const code1 = await runCli(
    [
      'workflow',
      '--stages', JSON.stringify(stages),
      '--title', 'Dispatch workflow',
      '--workspace', '/ws',
      '--compact',
    ],
    { router, stdout: out1 },
  );
  assert.equal(code1, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.title, 'Dispatch workflow');
  assert.deepEqual(calls[0].input.stages, stages);
  assert.equal(JSON.parse(out1.join('')).status, 'completed');

  const out2 = [];
  const code2 = await runCli(
    [
      'workflow',
      '--resume',
      '--workflow-id', 'wf_paused_1',
      '--decisions', JSON.stringify([{ entry_id: 'e1', decision: 'allow' }]),
      '--resolve-blocker', 'blocker-1',
      '--stage-overrides', JSON.stringify({ s2: { retries: 1 } }),
      '--prefer-paid',
      '--compact',
    ],
    { router, stdout: out2 },
  );
  assert.equal(code2, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].input.resume, true);
  assert.equal(calls[1].input.workflow_id, 'wf_paused_1');
  assert.deepEqual(calls[1].input.decisions, [{ entry_id: 'e1', decision: 'allow' }]);
  assert.deepEqual(calls[1].input.resolve_blocker_ids, ['blocker-1']);
  assert.deepEqual(calls[1].input.stage_overrides, { s2: { retries: 1 } });
  assert.equal(calls[1].input.prefer_paid, true);
  assert.equal(JSON.parse(out2.join('')).status, 'paused_for_orchestrator');
});

test('parseCliArgs parses blackboard actions, defaults, filters, writes, and resolve', () => {
  const defaultList = parseCliArgs(['blackboard']);
  assert.equal(defaultList.command, 'blackboard');
  assert.equal(defaultList.tool, 'router_blackboard');
  assert.equal(defaultList.input.action, 'list');

  const explicitList = parseCliArgs(['bb', '--list']);
  assert.equal(explicitList.command, 'blackboard');
  assert.equal(explicitList.input.action, 'list');

  const scopeDefaultRead = parseCliArgs(['router_blackboard', '--scope-id', 'scope-1']);
  assert.equal(scopeDefaultRead.command, 'blackboard');
  assert.equal(scopeDefaultRead.input.action, 'read');
  assert.equal(scopeDefaultRead.input.scope_id, 'scope-1');

  const readWithType = parseCliArgs([
    'blackboard',
    '--scope-id', 'scope-1',
    '--type', 'blocker',
  ]);
  assert.equal(readWithType.input.action, 'read');
  assert.equal(readWithType.input.type, 'blocker');

  const writeParsed = parseCliArgs([
    'blackboard',
    '--scope-id', 'scope-1',
    '--write',
    '--type', 'blocker',
    '--title', 'Blocked on API',
    '--content', 'Confirm v2 contract',
    '--refs', 'src/a.mjs, src/b.mjs',
    '--contract-key', 'api.v2',
    '--resolves', 'entry-0',
  ]);
  assert.equal(writeParsed.input.action, 'write');
  assert.equal(writeParsed.input.scope_id, 'scope-1');
  assert.equal(writeParsed.input.type, 'blocker');
  assert.equal(writeParsed.input.title, 'Blocked on API');
  assert.equal(writeParsed.input.content, 'Confirm v2 contract');
  assert.deepEqual(writeParsed.input.refs, ['src/a.mjs', 'src/b.mjs']);
  assert.equal(writeParsed.input.contract_key, 'api.v2');
  assert.equal(writeParsed.input.resolves_entry_id, 'entry-0');

  const resolveParsed = parseCliArgs([
    'blackboard',
    '--scope-id', 'scope-1',
    '--resolve', 'entry-42',
  ]);
  assert.equal(resolveParsed.input.action, 'resolve');
  assert.equal(resolveParsed.input.scope_id, 'scope-1');
  assert.equal(resolveParsed.input.entry_id, 'entry-42');
});

test('runCli blackboard validates required args with exit 2 and dispatches all actions', async () => {
  for (const argv of [
    ['blackboard', '--write'],
    ['blackboard', '--write', '--scope-id', 's1', '--type', 'finding', '--title', 'T'],
    ['blackboard', '--resolve', 'entry-1'],
    ['blackboard', '--scope-id', 's1', '--resolve'],
  ]) {
    const code = await runCli(argv, captureDeps().deps);
    assert.equal(code, 2, `expected exit 2 for ${argv.join(' ')}`);
  }

  const calls = [];
  const router = {
    async routerBlackboard(input) {
      calls.push(input);
      return { status: 'ok', action: input.action, echoed: input };
    },
  };

  const cases = [
    [
      ['blackboard', '--list', '--compact'],
      { action: 'list' },
    ],
    [
      ['blackboard', '--scope-id', 'scope-1', '--type', 'blocker', '--compact'],
      { scope_id: 'scope-1', action: 'read', type: 'blocker' },
    ],
    [
      [
        'blackboard',
        '--scope-id', 'scope-1',
        '--write',
        '--type', 'blocker',
        '--title', 'Blocked',
        '--content', 'Need decision',
        '--refs', 'a.mjs,b.mjs',
        '--contract-key', 'api.key',
        '--resolves', 'entry-1',
        '--compact',
      ],
      {
        scope_id: 'scope-1',
        action: 'write',
        type: 'blocker',
        title: 'Blocked',
        content: 'Need decision',
        refs: ['a.mjs', 'b.mjs'],
        contract_key: 'api.key',
        resolves_entry_id: 'entry-1',
      },
    ],
    [
      ['blackboard', '--scope-id', 'scope-1', '--resolve', 'entry-2', '--compact'],
      { scope_id: 'scope-1', action: 'resolve', entry_id: 'entry-2' },
    ],
  ];

  for (const [argv, expected] of cases) {
    const out = [];
    const code = await runCli(argv, { router, stdout: out });
    assert.equal(code, 0, `blackboard dispatch failed for ${argv.join(' ')}`);
    const output = JSON.parse(out.join(''));
    assert.equal(output.status, 'ok');
    assert.deepEqual(output.echoed, expected);
  }
  assert.equal(calls.length, cases.length);
});

test('parseCliArgs and runCli handle swarm --no-blackboard and initial blackboard flags', async (t) => {
  const tmp = makeTmpDir(t);
  const initialEntries = [
    { type: 'contract', title: 'API shape', content: 'Return JSON', contract_key: 'api' },
  ];
  const initialFile = path.join(tmp, 'initial-blackboard.json');
  fs.writeFileSync(initialFile, JSON.stringify(initialEntries), 'utf8');

  const noBlackboard = parseCliArgs([
    'swarm',
    '--mode', 'readonly',
    '--shared-sop', 'Audit targets',
    '--tasks', '[{"id":"s1","target":"a.mjs"}]',
    '--no-blackboard',
  ]);
  assert.equal(noBlackboard.input.blackboard_enabled, false);
  assert.equal('initial_blackboard' in noBlackboard.input, false);

  const inlineBlackboard = parseCliArgs([
    'swarm',
    '--mode', 'readonly',
    '--shared-sop', 'Audit targets',
    '--tasks', '[{"id":"s1","target":"a.mjs"}]',
    '--initial-blackboard', JSON.stringify(initialEntries),
  ]);
  assert.deepEqual(inlineBlackboard.input.initial_blackboard, initialEntries);

  const fileBlackboard = parseCliArgs([
    'swarm',
    '--mode', 'write',
    '--shared-sop', 'Update exports',
    '--tasks', '[{"id":"s1","target":"a.mjs"}]',
    '--initial-blackboard-file', initialFile,
  ]);
  assert.deepEqual(fileBlackboard.input.initial_blackboard, initialEntries);

  const calls = [];
  const router = {
    async routeSwarm(input) {
      calls.push(input);
      return { status: 'ok' };
    },
  };
  const out = [];
  const code = await runCli(
    [
      'swarm',
      '--mode', 'write',
      '--shared-sop', 'Update exports',
      '--tasks', '[{"id":"s1","target":"a.mjs"}]',
      '--no-blackboard',
      '--initial-blackboard-file', initialFile,
      '--compact',
    ],
    { router, stdout: out },
  );
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].blackboard_enabled, false);
  assert.deepEqual(calls[0].initial_blackboard, initialEntries);
});

test('install-remote.sh copies workflow and blackboard scripts to skill and global fallback but excludes local-only dashboard/MCP files', (t) => {
  const home = makeTmpDir(t, 'opencode-router-home-');
  const target = makeTmpDir(t, 'opencode-router-target-');
  const result = runInstall(home, target, ['--skill-only']);
  assertSucceeded(result, 'isolated install for workflow/blackboard scripts');

  const skillRoot = path.join(target, '.agents', 'skills', 'opencode-router');
  const skillScripts = path.join(skillRoot, 'scripts');
  const globalScripts = path.join(home, '.opencode-router', 'scripts');

  for (const name of ['router_blackboard.mjs', 'router_workflow.mjs']) {
    const sourceContent = fs.readFileSync(path.join(ROOT, 'scripts', name), 'utf8');
    for (const [label, dir] of [
      ['skill', skillScripts],
      ['global', globalScripts],
    ]) {
      const dest = path.join(dir, name);
      assert.ok(fs.existsSync(dest), `missing ${label} install copy of ${name}`);
      assert.equal(
        fs.readFileSync(dest, 'utf8'),
        sourceContent,
        `${label} install copy of ${name} should match source`,
      );
    }
  }

  const collectFiles = (dir) => {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...collectFiles(full));
      else files.push(entry.name);
    }
    return files;
  };
  const skillFiles = collectFiles(skillRoot);
  for (const localOnly of ['router_mcp.mjs', 'router_dashboard.mjs', 'dashboard.html']) {
    assert.equal(
      skillFiles.includes(localOnly),
      false,
      `remote skill directory must not ship local-only file ${localOnly}`,
    );
    assert.equal(
      fs.existsSync(path.join(skillRoot, 'scripts', localOnly)),
      false,
      `remote skill scripts must not contain ${localOnly}`,
    );
  }
});

// ---------------------------------------------------------------------------
// f) enforce_routing_hook.mjs behavior
// ---------------------------------------------------------------------------

function hookPolicy(overrides = {}) {
  return {
    mandatory_delegation: true,
    max_direct_read_lines: 120,
    max_direct_edit_lines: 20,
    max_direct_config_bytes: 51200,
    max_direct_config_lines: 500,
    log_dir: '/tmp/opencode-router-remote-test-logs',
    explore_model: 'opencode/hy4-flash-free#high',
    coder_model: 'opencode/deepseek-v4.1-flash-free#high',
    explore_multi_model: 'opencode-go/hy4-flash#high',
    coder_multi_model: 'opencode-go/deepseek-v4.1-flash#high',
    swarm_model: 'opencode-go/deepseek-v4.1-flash#high',
    dashboard: { enabled: true, host: '127.0.0.1', port: 4098 },
    ...overrides,
  };
}

function evalHookPre(toolName, args, cwd, policy, extra = {}) {
  return evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd,
      tool_name: toolName,
      tool_input: args,
    },
    { mode: 'local', policy, ...extra },
  );
}

test('enforce_routing_hook supports both toolCall and tool_name/tool_input payload schemas', (t) => {
  const dir = makeTmpDir(t);
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const codeFile = path.join(cwd, 'app.js');
  fs.writeFileSync(codeFile, 'const a = 1;\nconst b = 2;\n', 'utf8');
  const policy = hookPolicy({ log_dir: path.join(dir, 'logs') });
  const editArgs = {
    TargetFile: codeFile,
    TargetContent: 'const a = 1;',
    ReplacementContent: 'const a = 2;',
  };

  const schema1 = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd,
      toolCall: { name: 'replace_file_content', args: editArgs },
    },
    { mode: 'local', policy },
  );
  assert.equal(schema1.decision, 'allow');

  const schema2 = evaluateHookPayload(
    {
      hookEventName: 'PreToolUse',
      cwd,
      tool_name: 'replace_file_content',
      tool_input: editArgs,
    },
    { mode: 'local', policy },
  );
  assert.equal(schema2.decision, 'allow');

  const schema2Snake = evaluateHookPayload(
    {
      hook_event_name: 'pre_tool_use',
      cwd,
      tool_name: 'write_to_file',
      tool_input: { TargetFile: path.join(cwd, 'brand-new.js'), Content: 'export const x = 1;\n' },
    },
    { mode: 'local', policy },
  );
  assert.equal(schema2Snake.decision, 'deny');

  const schema2Options = evaluateHookPayload(
    {
      cwd,
      tool_name: 'write_to_file',
      tool_input: { TargetFile: path.join(cwd, 'brand-new-2.js'), Content: 'export const y = 2;\n' },
    },
    { mode: 'local', policy, eventName: 'PreToolUse' },
  );
  assert.equal(schema2Options.decision, 'deny');
});

test('enforce_routing_hook allows small lightweight config files and blocks lockfiles', (t) => {
  const dir = makeTmpDir(t);
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const policy = hookPolicy({ log_dir: path.join(dir, 'logs') });

  for (const name of ['settings.json', 'config.yaml', 'config.yml', 'Cargo.toml']) {
    const file = path.join(cwd, name);
    const content = name.endsWith('.json') ? '{"key": 1}\n' : 'key = 1\n';
    fs.writeFileSync(file, content, 'utf8');
    assert.equal(isLightweightConfigFile(file), true, `${name} should be lightweight config`);
    const res = evalHookPre(
      'replace_file_content',
      { TargetFile: file, TargetContent: 'key', ReplacementContent: 'key2' },
      cwd,
      policy,
    );
    assert.equal(res.decision, 'allow', `${name} small edit should be allowed: ${JSON.stringify(res)}`);
  }
  const newYaml = path.join(cwd, 'new-config.yaml');
  const newConfig = evalHookPre(
    'write_to_file',
    { TargetFile: newYaml, Content: 'name: demo\n' },
    cwd,
    policy,
  );
  assert.equal(newConfig.decision, 'allow');

  for (const name of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock']) {
    const file = path.join(cwd, name);
    fs.writeFileSync(file, '{}\n', 'utf8');
    assert.equal(isLockfile(file), true, `${name} should be recognized as a lockfile`);
    const replaceRes = evalHookPre(
      'replace_file_content',
      { TargetFile: file, TargetContent: '{}', ReplacementContent: '{}' },
      cwd,
      policy,
    );
    assert.equal(replaceRes.decision, 'deny', `${name} must be blocked`);
    assert.match(replaceRes.reason, /Lockfile/i);
    const writeRes = evalHookPre(
      'write_to_file',
      { TargetFile: file, Content: 'x\n' },
      cwd,
      policy,
    );
    assert.equal(writeRes.decision, 'deny', `${name} write must be blocked`);
  }
});

test('enforce_routing_hook blocks additional lockfiles and generic *.lock even for <=20-line in-place edits', (t) => {
  const dir = makeTmpDir(t);
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const policy = hookPolicy({ log_dir: path.join(dir, 'logs') });
  const names = [
    'Gemfile.lock',
    'Pipfile.lock',
    'pdm.lock',
    'deno.lock',
    'go.sum',
    '.terraform.lock.hcl',
    'custom.lock',
  ];
  for (const name of names) {
    const file = path.join(cwd, name);
    fs.writeFileSync(file, 'old\n', 'utf8');
    assert.equal(isLockfile(file), true, `${name} should be recognized as a lockfile`);
    const cases = [
      ['replace_file_content', { TargetFile: file, TargetContent: 'old', ReplacementContent: 'new' }],
      ['edit_file', { file_path: file, old_string: 'old', new_string: 'new' }],
      ['write_to_file', { TargetFile: file, Content: 'new\n' }],
    ];
    for (const [toolName, args] of cases) {
      const res = evalHookPre(toolName, args, cwd, policy);
      assert.equal(res.decision, 'deny', `${name} must be blocked for ${toolName}: ${JSON.stringify(res)}`);
      assert.match(res.reason, /Lockfile/i, `${name} denial should mention Lockfile: ${res.reason}`);
    }
  }
});

test('enforce_routing_hook blocks oversized config files by bytes and by line count', (t) => {
  const dir = makeTmpDir(t);
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const policy = hookPolicy({ log_dir: path.join(dir, 'logs') });

  const bigBytesFile = path.join(cwd, 'big.json');
  fs.writeFileSync(bigBytesFile, `${JSON.stringify({ data: 'x'.repeat(52000) })}\n`, 'utf8');
  assert.ok(fs.statSync(bigBytesFile).size > 51200);
  const bigBytesRes = evalHookPre(
    'replace_file_content',
    { TargetFile: bigBytesFile, TargetContent: '"x"', ReplacementContent: '"y"' },
    cwd,
    policy,
  );
  assert.equal(bigBytesRes.decision, 'deny');
  assert.match(bigBytesRes.reason, /bytes/i);

  const manyLinesFile = path.join(cwd, 'many.yaml');
  fs.writeFileSync(
    manyLinesFile,
    `${Array.from({ length: 501 }, (_, i) => `key${i}: ${i}`).join('\n')}\n`,
    'utf8',
  );
  const manyLinesRes = evalHookPre(
    'replace_file_content',
    { TargetFile: manyLinesFile, TargetContent: 'key0: 0', ReplacementContent: 'key0: 1' },
    cwd,
    policy,
  );
  assert.equal(manyLinesRes.decision, 'deny');
  assert.match(manyLinesRes.reason, /lines/i);

  const newBig = path.join(cwd, 'incoming.json');
  const newBigRes = evalHookPre(
    'write_to_file',
    { TargetFile: newBig, Content: JSON.stringify({ payload: 'y'.repeat(52000) }) },
    cwd,
    policy,
  );
  assert.equal(newBigRes.decision, 'deny');
  assert.match(newBigRes.reason, /incoming content|bytes/i);

  const newMany = path.join(cwd, 'incoming.yaml');
  const newManyRes = evalHookPre(
    'write_to_file',
    {
      TargetFile: newMany,
      Content: Array.from({ length: 501 }, (_, i) => `k${i}: ${i}`).join('\n'),
    },
    cwd,
    policy,
  );
  assert.equal(newManyRes.decision, 'deny');
  assert.match(newManyRes.reason, /incoming content|lines/i);
});

test('enforce_routing_hook allows small in-place edits (<=20 lines) to existing code files', (t) => {
  const dir = makeTmpDir(t);
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const policy = hookPolicy({ log_dir: path.join(dir, 'logs') });
  const codeFile = path.join(cwd, 'app.js');
  fs.writeFileSync(
    codeFile,
    `${Array.from({ length: 60 }, (_, i) => `const line${i} = ${i};`).join('\n')}\n`,
    'utf8',
  );

  const replaceRes = evalHookPre(
    'replace_file_content',
    {
      TargetFile: codeFile,
      TargetContent: 'const line0 = 0;',
      ReplacementContent: 'const line0 = 42;',
    },
    cwd,
    policy,
  );
  assert.equal(replaceRes.decision, 'allow');

  const multiArgs = {
    TargetFile: codeFile,
    ReplacementChunks: [
      {
        TargetContent: Array.from({ length: 5 }, (_, i) => `const line${i} = ${i};`).join('\n'),
        ReplacementContent: Array.from({ length: 5 }, (_, i) => `let line${i} = ${i};`).join('\n'),
      },
    ],
  };
  assert.equal(estimateEditLines('multi_replace_file_content', multiArgs), 5);
  const multiRes = evalHookPre('multi_replace_file_content', multiArgs, cwd, policy);
  assert.equal(multiRes.decision, 'allow');

  const editRes = evalHookPre(
    'edit_file',
    { file_path: codeFile, old_string: 'const line0 = 0;', new_string: 'const line0 = 7;' },
    cwd,
    policy,
  );
  assert.equal(editRes.decision, 'allow');

  const patchArgs = {
    patch: `*** Update File: ${codeFile}\n@@\n-const line0 = 0;\n+const line0 = 1;\n`,
  };
  assert.equal(extractPatchInfo(patchArgs).changedLines, 2);
  const patchRes = evalHookPre('apply_patch', patchArgs, cwd, policy);
  assert.equal(patchRes.decision, 'allow');
});

test('enforce_routing_hook blocks large edits (>20 lines) to existing code files', (t) => {
  const dir = makeTmpDir(t);
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const policy = hookPolicy({ log_dir: path.join(dir, 'logs') });
  const codeFile = path.join(cwd, 'app.js');
  fs.writeFileSync(codeFile, 'const baseline = 1;\n', 'utf8');
  const lines21 = Array.from({ length: 21 }, (_, i) => `const x${i} = ${i};`).join('\n');

  const cases = {
    replace_file_content: {
      TargetFile: codeFile,
      TargetContent: lines21,
      ReplacementContent: lines21,
    },
    multi_replace_file_content: {
      TargetFile: codeFile,
      ReplacementChunks: [{ TargetContent: lines21, ReplacementContent: lines21 }],
    },
    edit_file: {
      file_path: codeFile,
      old_string: lines21,
      new_string: lines21,
    },
    apply_patch: {
      patch: `*** Update File: ${codeFile}\n${lines21
        .split('\n')
        .map((line) => `+${line}`)
        .join('\n')}\n`,
    },
  };

  for (const [toolName, args] of Object.entries(cases)) {
    const res = evalHookPre(toolName, args, cwd, policy);
    assert.equal(res.decision, 'deny', `${toolName} should block >20-line edits`);
    assert.match(
      res.reason,
      /max_direct_edit_lines|20 lines|> 20/i,
      `${toolName} denial should mention the edit limit: ${res.reason}`,
    );
  }
});

test('enforce_routing_hook blocks creating new code files and deleting code files', (t) => {
  const dir = makeTmpDir(t);
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const policy = hookPolicy({ log_dir: path.join(dir, 'logs') });
  const newCodeFile = path.join(cwd, 'brand-new.js');

  for (const toolName of ['write_to_file', 'create_file']) {
    const res = evalHookPre(
      toolName,
      { TargetFile: newCodeFile, Content: 'export const answer = 42;\n' },
      cwd,
      policy,
    );
    assert.equal(res.decision, 'deny', `${toolName} must not create code files`);
    assert.match(res.reason, /blocked|new\/overwritten|must already exist/i);
  }

  const addPatch = evalHookPre(
    'apply_patch',
    { patch: `*** Add File: ${newCodeFile}\n+export const answer = 42;\n` },
    cwd,
    policy,
  );
  assert.equal(addPatch.decision, 'deny');
  assert.match(addPatch.reason, /adding or deleting/i);

  const existingCodeFile = path.join(cwd, 'existing.js');
  fs.writeFileSync(existingCodeFile, 'const a = 1;\n', 'utf8');
  const deleteRes = evalHookPre('delete_file', { TargetFile: existingCodeFile }, cwd, policy);
  assert.equal(deleteRes.decision, 'deny');

  const deletePatch = evalHookPre(
    'apply_patch',
    { patch: `*** Delete File: ${existingCodeFile}\n` },
    cwd,
    policy,
  );
  assert.equal(deletePatch.decision, 'deny');
  assert.match(deletePatch.reason, /adding or deleting/i);
});

test('local/remote rule parity: AGENTS.md and REMOTE_GEMINI.md document all 8 business rules and pack --check passes', () => {
  const localRules = fs.readFileSync(path.join(ROOT, 'rules', 'AGENTS.md'), 'utf8');
  const remoteRules = fs.readFileSync(path.join(ROOT, 'templates', 'REMOTE_GEMINI.md'), 'utf8');
  const sharedRulePatterns = [
    ['conversation-scoped free->paid', /Conversation-scoped free→paid switching/i],
    ['variant-unavailable caching', /Variant-unavailable caching/i],
    ['moderate hook relaxation', /Moderate Hook relaxation/i],
    ['moderate hook <=20 lines', /default \*\*20\*\* lines/i],
    ['moderate hook lightweight config', /lightweight config files/i],
    ['moderate hook lockfile exclusion', /Lockfiles are NEVER directly editable/i],
    ['auto-background on sync deadline', /Auto-background on sync deadline/i],
    ['cross-process wait/cancel', /Cross-process wait\/cancel\/task recovery/i],
    ['swarm partial-failure preservation', /Swarm partial-failure preservation/i],
    ['lightweight L3 critic default', /Lightweight L3 Critic review default/i],
    ['dynamic workflow', /Dynamic Workflow/i],
    ['scoped blackboard', /Scoped Blackboard/i],
    ['paused_for_orchestrator status', /paused_for_orchestrator/],
    ['blackboard control-plane boundary', /control-plane boundary/i],
  ];

  for (const [label, doc] of [
    ['rules/AGENTS.md', localRules],
    ['templates/REMOTE_GEMINI.md', remoteRules],
  ]) {
    for (let i = 1; i <= 8; i++) {
      assert.match(doc, new RegExp(`^## Rule ${i}:`, 'm'), `${label} missing Rule ${i} heading`);
    }
    for (const [ruleLabel, pattern] of sharedRulePatterns) {
      assert.match(doc, pattern, `${label} missing documented rule: ${ruleLabel}`);
    }
  }

  const packResult = spawnSync(process.execPath, [PACK_PATH, '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assertSucceeded(packResult, 'pack-remote-skill --check');
  assert.match(packResult.stdout, /remote-skill bundle is in sync/);
});
