import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { buildChildEnv } from '../scripts/router_core.mjs';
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


