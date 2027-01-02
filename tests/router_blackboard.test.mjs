import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  BLACKBOARD_AUTHORITIES,
  BLACKBOARD_ENTRY_STATUSES,
  BLACKBOARD_LOCK_STALE_MS,
  BLACKBOARD_LOCK_TIMEOUT_MS,
  BLACKBOARD_SEVERITIES,
  BLACKBOARD_TYPES,
  DEFAULT_BLACKBOARD,
  buildBlackboardPromptSection,
  createBlackboardStore,
  detectContractConflicts,
  extractBlackboardEntriesFromText,
  generateScopeId,
  isInsideDir,
  sanitizeScopeId,
  stripReasoningAndControl,
  summarizeBlackboard,
} from '../scripts/router_blackboard.mjs';

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-blackboard-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('constants have the documented frozen defaults', () => {
  assert.deepEqual(BLACKBOARD_TYPES, ['finding', 'contract', 'review', 'blocker']);
  assert.deepEqual(BLACKBOARD_SEVERITIES, ['info', 'warning', 'fatal']);
  assert.deepEqual(BLACKBOARD_AUTHORITIES, ['orchestrator', 'worker']);
  assert.deepEqual(BLACKBOARD_ENTRY_STATUSES, ['open', 'resolved', 'superseded']);
  assert.equal(Object.isFrozen(DEFAULT_BLACKBOARD), true);
  assert.equal(DEFAULT_BLACKBOARD.max_entries_per_scope, 120);
  assert.equal(BLACKBOARD_LOCK_TIMEOUT_MS, 3000);
  assert.equal(BLACKBOARD_LOCK_STALE_MS, 5000);
});

test('1. scope creation seeds orchestrator contracts and isolates scopes', async (t) => {
  const dir = makeTmpDir(t);
  const changes = [];
  const store = createBlackboardStore({
    logDir: dir,
    onScopeChange: (scope) => changes.push(scope.scope_id),
  });

  const created = await store.createScope({
    scope_id: 'scope-alpha',
    parent_task_id: 'task-1',
    scope_kind: 'workflow',
    title: 'Alpha workflow',
    initial_entries: [
      {
        type: 'contract',
        title: 'API shape',
        content: 'GET /health must return 200',
        contract_key: 'api.health',
        authority: 'worker', // must be overridden for pre-seeded L0 entries
        author: 'worker',
      },
    ],
  });
  assert.equal(created.scope_id, 'scope-alpha');
  assert.equal(created.entries.length, 1);
  assert.equal(created.entries[0].authority, 'orchestrator');
  assert.equal(created.entries[0].author, 'L0');
  assert.equal(created.entries[0].seq, 1);

  const other = await store.createScope({
    scope_id: 'scope-beta',
    parent_task_id: 'task-2',
    scope_kind: 'swarm',
  });
  assert.equal(other.entries.length, 0);

  await store.appendEntry('scope-alpha', {
    type: 'finding',
    title: 'Alpha finding',
    content: 'Only in alpha',
  });
  const alpha = await store.getScope('scope-alpha');
  const beta = await store.getScope('scope-beta');
  assert.equal(alpha.entries.length, 2);
  assert.equal(beta.entries.length, 0);
  assert.equal((await store.listEntries('scope-alpha')).entries.length, 2);
  assert.equal((await store.listEntries('scope-beta')).entries.length, 0);
  assert.ok(changes.includes('scope-alpha'));
  assert.ok(changes.includes('scope-beta'));

  const entriesDir = store.getBlackboardsDir();
  assert.equal(isInsideDir(dir, entriesDir), true);
  const summary = summarizeBlackboard(alpha);
  assert.equal(summary.total_entries, 2);
  assert.equal(summary.contract_count, 1);
  assert.equal(summary.orchestrator_count, 1);
});

test('2. invalid and traversal scope IDs are rejected', async (t) => {
  const dir = makeTmpDir(t);
  const invalid = ['../evil', 'a/b', 'a\\b', '', '   ', 'has space', 'x'.repeat(97), null, 42];
  for (const raw of invalid) {
    assert.throws(
      () => sanitizeScopeId(raw),
      (err) => err && err.code === 'INVALID_SCOPE_ID',
    );
  }
  assert.equal(sanitizeScopeId('  valid_Scope-1  '), 'valid_Scope-1');

  const generated = generateScopeId('bb', 'parent/task ..');
  assert.match(generated, /^[A-Za-z0-9_-]{1,96}$/);
  assert.ok(generated.length <= 96);

  assert.equal(isInsideDir(dir, path.join(dir, 'blackboards', 'ok.json')), true);
  assert.equal(isInsideDir(dir, path.join(dir, '..', 'escape.json')), false);
  assert.equal(isInsideDir(dir, path.resolve('/etc/passwd')), false);
  assert.equal(isInsideDir(dir, dir), false);

  const store = createBlackboardStore({ logDir: dir });
  await assert.rejects(
    () => store.getScope('../evil'),
    (err) => err && err.code === 'INVALID_SCOPE_ID',
  );
  await assert.rejects(
    () => store.createScope({ scope_id: 'a/b' }),
    (err) => err && err.code === 'INVALID_SCOPE_ID',
  );
});

test('3. authority enforcement blocks worker forgery and unilateral resolution', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  await store.createScope({ scope_id: 'auth-scope' });

  const forged = await store.appendEntry('auth-scope', {
    type: 'finding',
    title: 'Worker trying to forge',
    content: 'I am totally L0',
    authority: 'orchestrator',
    author: 'L0',
  });
  assert.equal(forged.appended, true);
  assert.equal(forged.entry.authority, 'worker');

  const authoritative = await store.appendEntry(
    'auth-scope',
    {
      type: 'contract',
      title: 'Authoritative contract',
      content: 'Must stay authoritative',
      authority: 'orchestrator',
      author: 'L0',
    },
    { allowOrchestrator: true },
  );
  assert.equal(authoritative.entry.authority, 'orchestrator');

  const blocker = await store.appendEntry('auth-scope', {
    type: 'blocker',
    severity: 'fatal',
    title: 'Worker blocker',
    content: 'Blocked on missing API',
    authority: 'worker',
  });
  assert.equal(blocker.entry.authority, 'worker');

  await assert.rejects(
    () => store.resolveEntry('auth-scope', blocker.entry.id),
    (err) => err && err.code === 'BLACKBOARD_AUTHORITY_REQUIRED',
  );

  const resolved = await store.resolveEntry('auth-scope', blocker.entry.id, {
    allowOrchestrator: true,
    resolved_by: 'L0',
    decision_entry_id: authoritative.entry.id,
  });
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.entry.status, 'resolved');
  assert.equal(resolved.entry.resolved_by, 'L0');

  // Orchestrator entry can also resolve a target atomically on append.
  const blocker2 = await store.appendEntry('auth-scope', {
    type: 'blocker',
    title: 'Second blocker',
    content: 'Blocked again',
  });
  const resolver = await store.appendEntry(
    'auth-scope',
    {
      type: 'review',
      title: 'Resolution decision',
      content: 'Approved fix',
      authority: 'orchestrator',
      resolves_entry_id: blocker2.entry.id,
    },
    { allowOrchestrator: true },
  );
  const list = await store.listEntries('auth-scope', { type: 'blocker' });
  const target = list.entries.find((e) => e.id === blocker2.entry.id);
  assert.equal(target.status, 'resolved');
  assert.equal(target.decision_entry_id, resolver.entry.id);
});

test('4. archived scopes are read-only and archive is idempotent', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  await store.createScope({ scope_id: 'archive-scope' });
  const blocker = await store.appendEntry('archive-scope', {
    type: 'blocker',
    title: 'Open blocker',
    content: 'Needs resolution',
  });

  const first = await store.archiveScope('archive-scope');
  assert.equal(first.scope.archived, true);
  assert.ok(first.scope.archived_at);
  const second = await store.archiveScope('archive-scope');
  assert.equal(second.scope.archived, true);
  assert.equal(second.scope.archived_at, first.scope.archived_at);

  await assert.rejects(
    () => store.appendEntry('archive-scope', { type: 'finding', title: 'x', content: 'y' }),
    (err) => err && err.code === 'BLACKBOARD_ARCHIVED',
  );
  await assert.rejects(
    () => store.appendEntries('archive-scope', [{ type: 'finding', title: 'x', content: 'y' }]),
    (err) => err && err.code === 'BLACKBOARD_ARCHIVED',
  );
  await assert.rejects(
    () => store.resolveEntry('archive-scope', blocker.entry.id, { allowOrchestrator: true }),
    (err) => err && err.code === 'BLACKBOARD_ARCHIVED',
  );
  assert.equal((await store.listEntries('archive-scope')).archived, true);
  assert.equal(await store.archiveScope('missing-scope'), null);
});

test('5. 20 parallel appends across shards drop zero entries with monotonic seq', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  await store.createScope({ scope_id: 'parallel-scope', scope_kind: 'swarm' });

  const writes = Array.from({ length: 20 }, (_, i) => store.appendEntry('parallel-scope', {
    type: 'finding',
    title: `Shard finding ${i}`,
    content: `Parallel payload ${i}`,
    stage_id: `stage-${i % 5}`,
    shard_id: `shard-${i}`,
    refs: [`src/file-${i}.js`],
  }));
  const results = await Promise.all(writes);
  assert.equal(results.every((r) => r.appended === true), true);

  const scope = await store.getScope('parallel-scope');
  assert.equal(scope.entries.length, 20);
  const seqs = scope.entries.map((e) => e.seq).sort((a, b) => a - b);
  assert.deepEqual(seqs, Array.from({ length: 20 }, (_, i) => i + 1));
  const ids = new Set(scope.entries.map((e) => e.id));
  assert.equal(ids.size, 20);
});

test('6. capacity policy evicts unprotected worker entries and rejects loudly when full', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({
    logDir: dir,
    config: { max_entries_per_scope: 4 },
  });
  await store.createScope({
    scope_id: 'capacity-scope',
    initial_entries: [{ type: 'contract', title: 'Pinned contract', content: 'Keep me' }],
  });
  const blocker = await store.appendEntry('capacity-scope', {
    type: 'blocker',
    severity: 'fatal',
    title: 'Open blocker',
    content: 'Protected blocker',
  });
  assert.equal((await store.listEntries('capacity-scope')).entries.length, 2);
  const review = await store.appendEntry('capacity-scope', {
    type: 'review',
    title: 'Worker review',
    content: 'Review payload',
  });
  const oldFinding = await store.appendEntry('capacity-scope', {
    type: 'finding',
    title: 'Old finding',
    content: 'Old finding payload',
  });

  // Board is now at 4/4. A new worker finding evicts the oldest finding first.
  const nextFinding = await store.appendEntry('capacity-scope', {
    type: 'finding',
    title: 'New finding',
    content: 'New finding payload',
  });
  assert.equal(nextFinding.appended, true);
  assert.equal(nextFinding.evicted_id, oldFinding.entry.id);
  let entries = (await store.listEntries('capacity-scope')).entries;
  assert.equal(entries.length, 4);
  assert.ok(entries.some((e) => e.id === blocker.entry.id && e.type === 'blocker'));
  assert.ok(entries.some((e) => e.type === 'contract'));
  assert.ok(!entries.some((e) => e.id === oldFinding.entry.id));

  // Findings are prioritized over older reviews: adding another review still
  // evicts the existing worker finding before the review.
  const nextReview = await store.appendEntry('capacity-scope', {
    type: 'review',
    title: 'Another review',
    content: 'More review',
  });
  assert.equal(nextReview.evicted_id, nextFinding.entry.id);
  entries = (await store.listEntries('capacity-scope')).entries;
  assert.ok(entries.some((e) => e.id === review.entry.id));

  // Full board of protected entries returns a loud rejected result.
  await store.createScope({
    scope_id: 'full-protected-2',
    initial_entries: [
      { type: 'contract', title: 'C1', content: 'Protected' },
      { type: 'contract', title: 'C2', content: 'Protected' },
      { type: 'contract', title: 'C3', content: 'Protected' },
    ],
  });
  await store.appendEntry('full-protected-2', {
    type: 'blocker',
    severity: 'fatal',
    title: 'Open blocker',
    content: 'Protected blocker',
  });
  const rejected = await store.appendEntry('full-protected-2', {
    type: 'finding',
    title: 'Cannot fit',
    content: 'Should be rejected loudly',
  });
  assert.equal(rejected.appended, false);
  assert.equal(rejected.rejected_reason, 'blackboard_capacity_reached');
  assert.equal(rejected.entry, null);
  assert.equal(rejected.scope.entries.length, 4);
  entries = rejected.scope.entries;
  assert.equal(entries.filter((e) => e.type === 'contract').length, 3);
  assert.equal(entries.filter((e) => e.type === 'blocker' && e.status === 'open').length, 1);
});

test('7. stale lock recovery and loud lock timeout', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({
    logDir: dir,
    lockTimeoutMs: 140,
    lockStaleMs: 5000,
  });
  await store.createScope({ scope_id: 'lock-scope' });
  const scopeFile = path.join(store.getBlackboardsDir(), 'lock-scope.json');
  const lockPath = `${scopeFile}.lock`;

  // Stale lock: old mtime + dead PID. Must be cleaned and write must succeed.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: Date.now() - 10000 }), 'utf8');
  const old = new Date(Date.now() - 10000);
  fs.utimesSync(lockPath, old, old);
  const recovered = await store.appendEntry('lock-scope', {
    type: 'finding',
    title: 'After stale lock',
    content: 'Recovered',
  });
  assert.equal(recovered.appended, true);
  assert.equal(fs.existsSync(lockPath), false);

  // Live lock held past timeout: must throw loudly and not drop silently.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
  await assert.rejects(
    () => store.appendEntry('lock-scope', {
      type: 'finding',
      title: 'Must timeout',
      content: 'Locked out',
    }),
    (err) => err && err.code === 'BLACKBOARD_LOCK_TIMEOUT',
  );
  fs.rmSync(lockPath, { force: true });

  const scope = await store.getScope('lock-scope');
  assert.equal(scope.entries.length, 1);
  assert.equal(scope.entries[0].title, 'After stale lock');
});

test('8. prompt section prioritizes facts, stays within budget, and states control boundary', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  await store.createScope({ scope_id: 'prompt-scope' });
  await store.appendEntry('prompt-scope', {
    type: 'finding',
    title: 'FINDING_LOW',
    content: 'A low priority worker finding',
  });
  await store.appendEntry('prompt-scope', {
    type: 'contract',
    title: 'CONTRACT_MID',
    content: 'A contract fact',
  });
  await store.appendEntry('prompt-scope', {
    type: 'blocker',
    severity: 'fatal',
    title: 'BLOCKER_HIGH',
    content: 'An open blocker',
  });
  await store.appendEntry(
    'prompt-scope',
    {
      type: 'contract',
      title: 'ORCH_PINNED',
      content: 'Pinned orchestrator rule',
      authority: 'orchestrator',
    },
    { allowOrchestrator: true },
  );
  const scope = await store.getScope('prompt-scope');

  const prompt = buildBlackboardPromptSection(scope, {
    maxChars: 1600,
    maxEntries: 24,
    stageId: 'stage-a',
    shardId: 'shard-1',
  });
  assert.ok(prompt.length <= 1600);
  assert.ok(prompt.includes('[L0 AUTHORITATIVE]'));
  assert.ok(prompt.includes('ORCH_PINNED'));
  assert.ok(prompt.includes('BLOCKER_HIGH'));
  assert.ok(prompt.includes('CONTRACT_MID'));
  assert.ok(prompt.includes('FINDING_LOW'));
  assert.ok(prompt.indexOf('ORCH_PINNED') < prompt.indexOf('BLOCKER_HIGH'));
  assert.ok(prompt.indexOf('BLOCKER_HIGH') < prompt.indexOf('CONTRACT_MID'));
  assert.ok(prompt.indexOf('CONTRACT_MID') < prompt.indexOf('FINDING_LOW'));
  assert.ok(prompt.includes('strictly for shared facts (finding, contract, review, blocker)'));
  assert.ok(prompt.includes('NEVER use the blackboard to dispatch tasks, spawn subagents, or start peer loops'));
  assert.ok(prompt.includes('blackboard-entries'));
  assert.ok(prompt.includes('max 5 concise entries'));

  const limited = buildBlackboardPromptSection(scope, { maxChars: 1600, maxEntries: 2 });
  assert.ok(limited.length <= 1600);
  // maxEntries=2 keeps pinned orchestrator + blocker and omits lower items.
  assert.ok(limited.includes('ORCH_PINNED'));
  assert.ok(limited.includes('BLOCKER_HIGH'));
  assert.ok(!limited.includes('CONTRACT_MID'));
  assert.ok(!limited.includes('FINDING_LOW'));

  const tight = buildBlackboardPromptSection(scope, { maxChars: 480, maxEntries: 24 });
  assert.ok(tight.length <= 480);
  assert.ok(tight.includes('omitted'));
  assert.ok(tight.includes('ORCH_PINNED'));
  assert.ok(tight.includes('BLOCKER_HIGH'));
  assert.ok(!tight.includes('FINDING_LOW'));

  const readOnly = buildBlackboardPromptSection(scope, { readOnly: true, maxChars: 900 });
  assert.ok(readOnly.length <= 900);
  assert.ok(!readOnly.includes('```blackboard-entries'));
  assert.ok(readOnly.includes('Control-plane boundary'));
});

test('9. extraction validates entries, strips fences/reasoning, caps entries, tolerates malformed JSON', () => {
  const thinkOpen = `<${'think'}>`;
  const thinkClose = `</${'think'}>`;
  const text = [
    'Worker summary line.',
    `${thinkOpen}secret internal chain${thinkClose}`,
    '```blackboard-entries',
    JSON.stringify([
      {
        type: 'contract',
        severity: 'warning',
        title: `  API ${thinkOpen}hidden${thinkClose} rule  `,
        content: 'Use JSON envelope',
        authority: 'orchestrator',
        contract_key: ' API.Key ',
        refs: ['src/api.js'],
      },
      {
        type: 'blocker',
        severity: 'fatal',
        title: 'Build broken',
        content: 'Missing dependency',
      },
      { type: 'not-a-type', title: 'Ignored', content: 'Nope' },
    ]),
    '```',
    '```BLACKBOARD-ENTRIES',
    '{ malformed json',
    '```',
    'Final summary.',
  ].join('\n');

  const result = extractBlackboardEntriesFromText(text);
  assert.equal(result.entries.length, 2);
  assert.equal(result.hasFatalBlocker, true);
  assert.equal(result.parseErrors.length, 1);
  for (const entry of result.entries) {
    assert.equal(entry.authority, 'worker');
  }
  assert.equal(result.entries[0].type, 'contract');
  assert.equal(result.entries[0].title, 'API rule');
  assert.equal(result.entries[0].contract_key, 'api.key');
  assert.equal(result.entries[0].refs[0], 'src/api.js');
  assert.ok(!result.cleanedText.includes('blackboard-entries'));
  assert.ok(!result.cleanedText.includes('secret internal chain'));
  assert.ok(!result.cleanedText.includes(thinkOpen));
  assert.ok(result.cleanedText.includes('Worker summary line.'));
  assert.ok(result.cleanedText.includes('Final summary.'));

  const many = Array.from({ length: 9 }, (_, i) => ({
    type: 'finding',
    title: `Finding ${i}`,
    content: 'Payload',
  }));
  const capped = extractBlackboardEntriesFromText(
    `before\n\`\`\`blackboard-entries\n${JSON.stringify(many)}\n\`\`\`\nafter`,
    { maxPerCall: 6 },
  );
  assert.equal(capped.entries.length, 6);

  assert.equal(stripReasoningAndControl(`a${thinkOpen}x${thinkClose}b\u0007`), 'ab');
});

test('10. contract conflict detection catches cross-stage key clashes but allows L0 supersession', () => {
  const existing = [
    {
      id: 'bbe-1-aaaa',
      type: 'contract',
      title: 'Route schema',
      content: 'Use field name route_v1',
      contract_key: 'api.route',
      authority: 'worker',
      author: 'worker-A',
      stage_id: 'stage-a',
      shard_id: 'shard-a',
      refs: ['src/routes.js'],
      status: 'open',
    },
    {
      id: 'bbe-2-bbbb',
      type: 'contract',
      title: 'Auth rule',
      content: 'Auth tokens must use cookie sessions',
      authority: 'worker',
      author: 'worker-B',
      stage_id: 'stage-b',
      refs: ['src/auth.js'],
      status: 'open',
    },
  ];

  const mismatched = detectContractConflicts(existing, [
    {
      id: 'bbe-3-cccc',
      type: 'contract',
      title: 'Route schema',
      content: 'Use field name route_v2',
      contract_key: 'api.route',
      authority: 'worker',
      author: 'worker-C',
      stage_id: 'stage-c',
      status: 'open',
    },
  ]);
  assert.equal(mismatched.length, 1);
  assert.equal(mismatched[0].contract_key, 'api.route');
  assert.equal(mismatched[0].existing_entry_id, 'bbe-1-aaaa');
  assert.equal(mismatched[0].incoming_entry_id, 'bbe-3-cccc');
  assert.equal(mismatched[0].existing_author, 'worker-A');
  assert.equal(mismatched[0].incoming_author, 'worker-C');

  // Same stage/shard is a shared local contract, not a cross-stage conflict.
  const sameStage = detectContractConflicts(existing, [
    {
      id: 'bbe-4-dddd',
      type: 'contract',
      title: 'Route schema',
      content: 'Use field name route_v2',
      contract_key: 'api.route',
      authority: 'worker',
      author: 'worker-D',
      stage_id: 'stage-a',
      shard_id: 'shard-a',
    },
  ]);
  assert.equal(sameStage.length, 0);

  // Orchestrator contract supersedes worker contract with the same key.
  const superseding = detectContractConflicts(existing, [
    {
      id: 'bbe-5-eeee',
      type: 'contract',
      title: 'Route schema',
      content: 'Use field name route_v3',
      contract_key: 'api.route',
      authority: 'orchestrator',
      author: 'L0',
      stage_id: 'stage-l0',
    },
  ]);
  assert.equal(superseding.length, 0);

  // Shared refs + identical title + different content (no contract_key).
  const sharedRef = detectContractConflicts(existing, [
    {
      id: 'bbe-6-ffff',
      type: 'contract',
      title: 'Auth rule',
      content: 'Auth tokens must use bearer headers',
      authority: 'worker',
      author: 'worker-E',
      stage_id: 'stage-e',
      refs: ['src/auth.js'],
    },
  ]);
  assert.equal(sharedRef.length, 1);
  assert.equal(sharedRef[0].reason, 'shared_ref_title_conflict');

  // Explicit fatal incoming contract is flagged.
  const fatal = detectContractConflicts(existing, [
    {
      id: 'bbe-7-1111',
      type: 'contract',
      severity: 'fatal',
      title: 'Auth rule',
      content: 'Conflicting auth',
      authority: 'worker',
      author: 'worker-F',
      stage_id: 'stage-f',
    },
  ]);
  assert.ok(fatal.length >= 1);
});

test('11. sweepOrphanScopes archives terminal/dead-owner scopes but preserves paused and active ones', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  await store.createScope({
    scope_id: 'terminal-scope',
    parent_task_id: 'task-terminal',
    owner_pid: process.pid,
  });
  await store.createScope({
    scope_id: 'orphan-scope',
    parent_task_id: 'task-orphan',
    owner_pid: 999999,
  });
  await store.createScope({
    scope_id: 'paused-scope',
    parent_task_id: 'task-paused',
    owner_pid: process.pid,
  });
  await store.createScope({
    scope_id: 'active-scope',
    parent_task_id: 'task-active',
    owner_pid: process.pid,
  });

  const result = await store.sweepOrphanScopes({
    isTaskTerminal: (scope) => scope.parent_task_id === 'task-terminal' || scope.parent_task_id === 'task-paused',
    isWorkflowPaused: (scope) => scope.parent_task_id === 'task-paused',
    isPidAlive: (pid) => pid === process.pid,
  });
  assert.deepEqual(result.archived_ids.sort(), ['orphan-scope', 'terminal-scope']);
  assert.equal((await store.getScope('terminal-scope')).archived, true);
  assert.equal((await store.getScope('orphan-scope')).archived, true);
  assert.equal((await store.getScope('paused-scope')).archived, false);
  assert.equal((await store.getScope('active-scope')).archived, false);

  const scopes = await store.listScopes();
  assert.equal(scopes.length, 4);
  assert.ok(scopes.every((s) => typeof s.scope_id === 'string'));

  const second = await store.sweepOrphanScopes({
    isTaskTerminal: () => true,
    isWorkflowPaused: (scope) => scope.scope_id === 'paused-scope',
    isPidAlive: () => true,
  });
  assert.deepEqual(second.archived_ids.sort(), ['active-scope']);
});

test('12. createScope rejects colliding active and archived scopes without mutating them', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  await store.createScope({
    scope_id: 'exclusive-scope',
    initial_entries: [{ type: 'contract', title: 'Pinned', content: 'Must survive collision' }],
  });
  await assert.rejects(
    () => store.createScope({ scope_id: 'exclusive-scope', initial_entries: [] }),
    (err) => err && err.code === 'SCOPE_ALREADY_EXISTS',
  );
  let scope = await store.getScope('exclusive-scope');
  assert.equal(scope.entries.length, 1);
  assert.equal(scope.entries[0].title, 'Pinned');
  assert.equal(scope.archived, false);

  await store.archiveScope('exclusive-scope');
  await assert.rejects(
    () => store.createScope({ scope_id: 'exclusive-scope', initial_entries: [] }),
    (err) => err && err.code === 'SCOPE_ALREADY_EXISTS',
  );
  scope = await store.getScope('exclusive-scope');
  assert.equal(scope.archived, true);
  assert.equal(scope.entries.length, 1);
  assert.equal(scope.entries[0].title, 'Pinned');
});

test('13. lock ownership token prevents stale holder from deleting a successor lock', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  await store.createScope({ scope_id: 'token-lock-scope' });
  const scopeFile = path.join(store.getBlackboardsDir(), 'token-lock-scope.json');
  const lockPath = `${scopeFile}.lock`;
  const origRename = fs.promises.rename;
  let replaced = false;
  fs.promises.rename = async function patchedRename(from, to) {
    const out = await origRename.call(fs.promises, from, to);
    if (!replaced && path.resolve(to) === path.resolve(scopeFile)) {
      replaced = true;
      // Simulate a successor acquiring the lock after our holder was deemed stale.
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, at: Date.now(), token: 'successor-token' }),
        'utf8',
      );
    }
    return out;
  };
  try {
    await store.appendEntry('token-lock-scope', {
      type: 'finding',
      title: 'Token ownership',
      content: 'Must not delete successor lock',
    });
  } finally {
    fs.promises.rename = origRename;
  }
  assert.equal(replaced, true);
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'successor-token');
  fs.rmSync(lockPath, { force: true });
});
