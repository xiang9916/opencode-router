#!/usr/bin/env node
/**
 * Packs the opencode-router Remote Agents skill bundle by syncing source files
 * into remote-skill/opencode-router/ and mirroring the whole bundle into
 * .agents/skills/opencode-router/ (including SKILL.md).
 *
 * Usage:
 *   node scripts/pack-remote-skill.mjs
 *   node scripts/pack-remote-skill.mjs --check
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');
const REMOTE_BUNDLE = 'remote-skill/opencode-router';
const AGENTS_BUNDLE = '.agents/skills/opencode-router';

const RUNTIME_FILES = [
  {
    src: 'scripts/router_core.mjs',
    rel: 'scripts/router_core.mjs',
  },
  {
    src: 'scripts/router_state.mjs',
    rel: 'scripts/router_state.mjs',
  },
  {
    src: 'scripts/router_blackboard.mjs',
    rel: 'scripts/router_blackboard.mjs',
  },
  {
    src: 'scripts/router_workflow.mjs',
    rel: 'scripts/router_workflow.mjs',
  },
  {
    src: 'scripts/router_cli.mjs',
    rel: 'scripts/router_cli.mjs',
    mode: 0o755,
  },
  {
    src: 'scripts/enforce_routing_hook.mjs',
    rel: 'scripts/enforce_routing_hook.mjs',
    mode: 0o755,
  },
  {
    src: 'router-config.json',
    rel: 'router-config.json',
  },
  {
    src: '.agents/setup-opencode.sh',
    rel: 'scripts/setup-opencode.sh',
    mode: 0o755,
  },
  {
    src: 'templates/REMOTE_GEMINI.md',
    rel: 'references/GEMINI.template.md',
  },
];

const FILES = [];
for (const entry of RUNTIME_FILES) {
  FILES.push({
    src: entry.src,
    dest: `${REMOTE_BUNDLE}/${entry.rel}`,
    mode: entry.mode,
  });
  FILES.push({
    src: entry.src,
    dest: `${AGENTS_BUNDLE}/${entry.rel}`,
    mode: entry.mode,
  });
}
// The remote skill's SKILL.md is the source of truth and is mirrored into the
// installed workspace skill directory as well.
FILES.push({
  src: `${REMOTE_BUNDLE}/SKILL.md`,
  dest: `${AGENTS_BUNDLE}/SKILL.md`,
});

function readSource(relPath) {
  const abs = path.join(ROOT, relPath);
  return fs.readFileSync(abs);
}

function filesEqual(a, b) {
  return a.length === b.length && a.equals(b);
}

const args = process.argv.slice(2);
const check = args.includes('--check');
const unknown = args.filter((arg) => arg !== '--check');
if (unknown.length > 0) {
  process.stderr.write(`Unknown option: ${unknown[0]}\nUsage: node scripts/pack-remote-skill.mjs [--check]\n`);
  process.exit(2);
}

if (check) {
  const outOfSync = [];
  for (const entry of FILES) {
    const srcBuf = readSource(entry.src);
    const destAbs = path.join(ROOT, entry.dest);
    let status = 'ok';
    if (!fs.existsSync(destAbs)) {
      status = 'missing';
    } else {
      const destBuf = fs.readFileSync(destAbs);
      if (!filesEqual(srcBuf, destBuf)) status = 'out-of-sync';
    }
    if (status !== 'ok') outOfSync.push(`${entry.dest} (${status})`);
  }

  if (outOfSync.length > 0) {
    process.stderr.write('remote-skill bundle is out of sync:\n');
    for (const item of outOfSync) process.stderr.write(`  - ${item}\n`);
    process.exit(1);
  }
  process.stdout.write(`remote-skill bundle is in sync (${FILES.length} files).\n`);
  process.exit(0);
}

for (const entry of FILES) {
  const srcBuf = readSource(entry.src);
  const destAbs = path.join(ROOT, entry.dest);
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  const existing = fs.existsSync(destAbs) ? fs.readFileSync(destAbs) : null;
  if (!existing || !filesEqual(srcBuf, existing)) {
    fs.writeFileSync(destAbs, srcBuf);
    process.stdout.write(`synced ${entry.src} -> ${entry.dest}\n`);
  } else {
    process.stdout.write(`up-to-date ${entry.dest}\n`);
  }
  if (entry.mode !== undefined) {
    fs.chmodSync(destAbs, entry.mode);
  }
}

process.stdout.write('remote-skill bundle packed.\n');
