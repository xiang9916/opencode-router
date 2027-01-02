import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { createBlackboardStore } from '../scripts/router_blackboard.mjs';
import { createStateStore } from '../scripts/router_state.mjs';
import {
  DEFAULT_WORKFLOW,
  WORKFLOW_STAGE_KINDS,
  executeWorkflow,
  validateWorkflowPlan,
  normalizeStageResult,
  evaluateWhenCondition,
  sanitizeWorkflowId,
  getWorkflowCheckpointPath,
  saveWorkflowCheckpoint,
  loadWorkflowCheckpoint,
} from '../scripts/router_workflow.mjs';

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-workflow-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseCfg(overrides = {}) {
  return {
    workflow: { ...DEFAULT_WORKFLOW, ...(overrides.workflow || {}) },
    blackboard: overrides.blackboard || {},
    concurrency: {
      max_parallel_writes: 2,
      max_parallel_tasks: 4,
      ...(overrides.concurrency || {}),
    },
  };
}

function fence(entries) {
  return `\n\`\`\`blackboard-entries\n${JSON.stringify(entries)}\n\`\`\`\n`;
}

test('constants and checkpoint helpers validate ids and paths safely', (t) => {
  const dir = makeTmpDir(t);
  assert.equal(Object.isFrozen(DEFAULT_WORKFLOW), true);
  assert.deepEqual(WORKFLOW_STAGE_KINDS, ['explore', 'implement', 'verify', 'review', 'swarm', 'parallel']);
  assert.equal(DEFAULT_WORKFLOW.max_stages, 16);
  assert.throws(() => sanitizeWorkflowId('../evil'), (err) => err.code === 'INVALID_WORKFLOW_ID');
  assert.throws(() => sanitizeWorkflowId(''), (err) => err.code === 'INVALID_WORKFLOW_ID');
  assert.equal(sanitizeWorkflowId('  wf_ok-1  '), 'wf_ok-1');
  const cpPath = getWorkflowCheckpointPath(dir, 'wf_ok-1');
  assert.equal(cpPath, path.join(path.resolve(dir), 'workflows', 'wf_ok-1.json'));
  saveWorkflowCheckpoint(dir, { workflow_id: 'wf_ok-1', status: 'paused_for_orchestrator' });
  const loaded = loadWorkflowCheckpoint(dir, 'wf_ok-1');
  assert.equal(loaded.status, 'paused_for_orchestrator');
  assert.throws(() => loadWorkflowCheckpoint(dir, 'missing_wf'), (err) => err.code === 'WORKFLOW_NOT_FOUND');
});

test('1. linear workflow passes filtered context, blackboard entries, safe call options and archives scope', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  const calls = [];
  const routerFns = {
    explore: async (payload, callOptions) => {
      calls.push({ kind: 'explore', payload, callOptions });
      return {
        status: 'ok',
        summary: `Located bug in src/a.js${fence([{ type: 'finding', title: 'Bug location', content: 'line 42 in src/a.js' }])}`,
        modified_files: [],
        duration_ms: 5,
      };
    },
    implement: async (payload, callOptions) => {
      calls.push({ kind: 'implement', payload, callOptions });
      assert.match(payload.spec, /Bug location|line 42/);
      assert.ok(payload.max_fix_rounds <= DEFAULT_WORKFLOW.default_verify_fix_rounds);
      return {
        status: 'ok',
        summary: 'Implemented fix',
        modified_files: ['src/a.js'],
        verify_exit_code: 0,
        duration_ms: 7,
      };
    },
    verify: async (payload, callOptions) => {
      calls.push({ kind: 'verify', payload, callOptions });
      assert.equal(payload.command, 'node --test');
      assert.match(payload.goal || '', /Implemented fix|workflow/i);
      return { status: 'passed', exit_code: 0, summary: 'All tests pass', duration_ms: 3 };
    },
    review: async (payload, callOptions) => {
      calls.push({ kind: 'review', payload, callOptions });
      assert.match(payload.content, /Shared Blackboard|Bug location/);
      return {
        status: 'ok',
        parsed_json: true,
        verdict: 'PASS',
        blocking_issues: [],
        summary: 'Looks good',
        duration_ms: 4,
      };
    },
  };

  const result = await executeWorkflow({
    input: {
      title: 'linear',
      stages: [
        { id: 'explore', kind: 'explore', question: 'Inspect src/a.js' },
        { id: 'implement', kind: 'implement', spec: 'Fix bug', allowed_files: ['src/a.js'] },
        { id: 'verify', kind: 'verify', command: 'node --test' },
        { id: 'review', kind: 'review', content: 'Review the fix', mode: 'diff_review' },
      ],
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    taskId: 'wf-linear-1',
    logDir: dir,
  });

  assert.equal(result.status, 'ok');
  assert.equal(result.workflow_id, 'wf-linear-1');
  assert.equal(result.blackboard_archived, true);
  assert.equal(result.blackboard_summary.archived, true);
  assert.equal(result.total_reworks, 0);
  assert.deepEqual(
    result.completed_stage_ids,
    ['explore', 'implement', 'verify', 'review'],
  );
  assert.ok(result.modified_files.includes('src/a.js'));
  assert.deepEqual(calls.map((c) => c.kind), ['explore', 'implement', 'verify', 'review']);
  for (const call of calls) {
    assert.equal(call.callOptions.enforceSyncDeadline, false);
    assert.equal(call.callOptions.asyncTask, true);
    assert.equal(call.callOptions.parentTaskId, 'wf-linear-1');
    assert.equal(typeof call.callOptions.onProgress, 'function');
  }
  const scope = await store.getScope(result.blackboard_id);
  assert.equal(scope.archived, true);
  assert.ok(scope.entries.some((e) => e.type === 'finding' && e.stage_id === 'explore'));
  assert.ok(scope.entries.some((e) => e.type === 'review' && e.stage_id === 'review'));
  assert.ok(fs.existsSync(result.checkpoint_path));
});

test('2. declarative when conditions skip unmatched stages and run matched stages', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  const ran = [];
  const routerFns = {
    implement: async () => {
      ran.push('implement');
      return {
        status: 'ok',
        verify_exit_code: 0,
        summary: `Changed${fence([{ type: 'finding', title: 'Fact', content: 'known fact' }])}`,
        modified_files: ['src/x.js'],
      };
    },
    review: async () => {
      ran.push('review');
      return {
        status: 'ok',
        parsed_json: true,
        verdict: 'CHANGES_REQUESTED',
        blocking_issues: [{ title: 'Polish' }],
        summary: 'Needs polish',
      };
    },
    explore: async (payload) => {
      ran.push(payload.question.includes('alt-branch') ? 'alt' : 'matched');
      return { status: 'ok', summary: `explored ${payload.question.slice(0, 20)}` };
    },
  };

  const result = await executeWorkflow({
    input: {
      stages: [
        { id: 'impl', kind: 'implement', spec: 'do work', allowed_files: ['src/x.js'] },
        { id: 'rev', kind: 'review', content: 'review work', mode: 'diff_review' },
        {
          id: 'matched_stage',
          kind: 'explore',
          question: 'matched branch',
          when: {
            all: [
              { stage: 'impl', status: ['ok', 'partial'] },
              { stage: 'impl', verify_passed: true },
              {
                any: [
                  { stage: 'rev', verdict: 'PASS' },
                  { stage: 'rev', verdict: 'CHANGES_REQUESTED' },
                ],
              },
              { blackboard_has: { type: 'finding', min_count: 1 } },
              { not: { blackboard_has: { type: 'blocker', status: 'open' } } },
            ],
          },
        },
        {
          id: 'skipped_status',
          kind: 'explore',
          question: 'should skip status',
          depends_on: ['impl'],
          when: { stage: 'impl', status: 'failed' },
        },
        {
          id: 'skipped_verdict',
          kind: 'explore',
          question: 'should skip verdict',
          depends_on: ['impl'],
          when: { stage: 'rev', verdict: 'PASS' },
        },
        {
          id: 'skipped_blackboard',
          kind: 'explore',
          question: 'should skip bb',
          depends_on: ['impl'],
          when: { blackboard_has: { type: 'finding', min_count: 99 } },
        },
      ],
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    taskId: 'wf-when',
    logDir: dir,
  });

  assert.equal(result.status, 'ok');
  assert.ok(ran.includes('matched'));
  assert.ok(!ran.includes('alt'));
  const byId = Object.fromEntries(result.stages.map((s) => [s.id, s]));
  assert.equal(byId.matched_stage.state, 'ok');
  assert.equal(byId.skipped_status.state, 'skipped');
  assert.equal(byId.skipped_verdict.state, 'skipped');
  assert.equal(byId.skipped_blackboard.state, 'skipped');
  assert.equal(result.blackboard_archived, true);

  const map = {
    a: { status: 'verify_failed', raw_status: 'diagnosed', verdict: null, verify_passed: false },
    b: { status: 'ok', raw_status: 'ok', verdict: 'BLOCK', verify_passed: true },
  };
  const scope = { entries: [{ type: 'contract', status: 'open' }] };
  assert.equal(evaluateWhenCondition(null, map, scope).matched, true);
  assert.equal(evaluateWhenCondition({ stage: 'a', status: 'verify_failed' }, map, scope).matched, true);
  assert.equal(evaluateWhenCondition({ stage: 'b', verdict: ['PASS', 'BLOCK'] }, map, scope).matched, true);
  assert.equal(evaluateWhenCondition({ stage: 'b', verdict: 'PASS' }, map, scope).matched, false);
  assert.equal(evaluateWhenCondition({ stage: 'a', verify_passed: true }, map, scope).matched, false);
  assert.equal(evaluateWhenCondition({ blackboard_has: { type: 'contract' } }, map, scope).matched, true);
  assert.equal(evaluateWhenCondition({ blackboard_has: { type: 'contract', max_count: 0 } }, map, scope).matched, false);
  assert.equal(
    evaluateWhenCondition({ not: { any: [{ stage: 'a', status: 'ok' }, { stage: 'b', status: 'ok' }] } }, map, scope).matched,
    false,
  );
});

test('3. validateWorkflowPlan rejects cycles, unknown deps, caps and overlapping parallel writes', () => {
  assert.throws(
    () => validateWorkflowPlan({ stages: [
      { id: 'a', kind: 'explore', depends_on: ['b'] },
      { id: 'b', kind: 'explore', depends_on: ['a'] },
    ] }),
    (err) => err.code === 'WORKFLOW_CYCLE',
  );
  assert.throws(
    () => validateWorkflowPlan({ stages: [{ id: 'a', kind: 'explore', depends_on: ['nope'] }] }),
    (err) => err.code === 'INVALID_WORKFLOW_PLAN',
  );
  assert.throws(
    () => validateWorkflowPlan(
      { stages: [
        { id: 'a', kind: 'explore' },
        { id: 'b', kind: 'explore' },
        { id: 'c', kind: 'explore' },
      ] },
      { workflow: { max_stages: 2 } },
    ),
    (err) => err.code === 'INVALID_WORKFLOW_PLAN',
  );
  assert.throws(
    () => validateWorkflowPlan(
      {
        stages: [{
          id: 'p',
          kind: 'parallel',
          branches: [
            { id: 'b1', kind: 'explore' },
            { id: 'b2', kind: 'explore' },
          ],
        }],
      },
      { workflow: { max_parallel_per_stage: 1 } },
    ),
    (err) => err.code === 'INVALID_WORKFLOW_PLAN',
  );
  assert.throws(
    () => validateWorkflowPlan({
      stages: [{
        id: 'p',
        kind: 'parallel',
        branches: [
          { id: 'b1', kind: 'implement', allowed_files: ['src/a.js'] },
          { id: 'b2', kind: 'implement', allowed_files: ['./src/a.js'] },
        ],
      }],
    }),
    (err) => err.code === 'OVERLAPPING_ALLOWED_FILES',
  );
  assert.throws(
    () => validateWorkflowPlan({
      stages: [{
        id: 'p',
        kind: 'parallel',
        branches: [
          { id: 'b1', kind: 'implement' },
          { id: 'b2', kind: 'implement', allowed_files: ['src/b.js'] },
        ],
      }],
    }),
    (err) => err.code === 'INVALID_WORKFLOW_PLAN',
  );
  assert.throws(
    () => validateWorkflowPlan({
      stages: [
        { id: 'r', kind: 'review' },
        { id: 'v', kind: 'verify', rework_target: 'r' },
      ],
    }),
    (err) => err.code === 'INVALID_WORKFLOW_PLAN',
  );
  const ok = validateWorkflowPlan({
    stages: [
      { id: 'a', kind: 'explore' },
      {
        id: 'p',
        kind: 'parallel',
        branches: [
          { id: 'b1', kind: 'implement', allowed_files: ['src/a.js'] },
          { id: 'b2', kind: 'implement', allowed_files: ['src/b.js'] },
        ],
      },
      { id: 'r', kind: 'review', rework_target: 'b1' },
    ],
  });
  assert.equal(ok.stages[0].depends_on.length, 0);
  assert.deepEqual(ok.stages[1].depends_on, ['a']);
  assert.equal(ok.totalExecutableStages, 4);
  assert.equal(ok.maxTotalReworks, DEFAULT_WORKFLOW.max_total_reworks);
});

async function runPausedParallelScenario(t, dir, store, calls) {
  const routerFns = {
    implement: async (payload) => {
      calls.push({ branch: payload.allowed_files[0], spec: payload.spec });
      if (payload.allowed_files.includes('b.js')) {
        await sleep(10);
        return {
          status: 'ok',
          summary: `Branch B blocked${fence([{ type: 'blocker', severity: 'fatal', title: 'Need L0 choice', content: 'Choose option X or Y' }])}`,
          modified_files: [],
        };
      }
      await sleep(45);
      return {
        status: 'ok',
        summary: 'Branch A finished',
        modified_files: ['a.js'],
      };
    },
    explore: async (payload) => {
      calls.push({ branch: 'downstream', question: payload.question });
      return { status: 'ok', summary: 'downstream done', modified_files: ['downstream.txt'] };
    },
  };
  const result = await executeWorkflow({
    input: {
      title: 'parallel pause',
      stages: [
        {
          id: 'fanout',
          kind: 'parallel',
          branches: [
            { id: 'A', kind: 'implement', spec: 'Do branch A', allowed_files: ['a.js'] },
            { id: 'B', kind: 'implement', spec: 'Do branch B', allowed_files: ['b.js'] },
          ],
        },
        { id: 'downstream', kind: 'explore', question: 'Continue after fanout' },
      ],
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    taskId: `wf-par-${Date.now()}`,
    logDir: dir,
  });
  return { result, routerFns };
}

test('4. parallel branch blocker preserves in-flight sibling output and pauses unarchived', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  const calls = [];
  const { result } = await runPausedParallelScenario(t, dir, store, calls);

  assert.equal(result.status, 'paused_for_orchestrator');
  assert.equal(result.blackboard_archived, false);
  assert.ok(result.paused_stage_ids.includes('B'));
  assert.ok(result.completed_stage_ids.includes('A'));
  assert.ok(!result.completed_stage_ids.includes('downstream'));
  assert.ok(result.pending_stage_ids.includes('downstream'));
  assert.ok(result.modified_files.includes('a.js'));
  assert.equal(calls.filter((c) => c.branch === 'downstream').length, 0);
  const byId = Object.fromEntries(result.stages.map((s) => [s.id, s]));
  assert.equal(byId.fanout.state, 'paused');
  assert.equal(byId.downstream.state, 'pending');
  const branchA = byId.fanout.branches.find((b) => b.id === 'A');
  const branchB = byId.fanout.branches.find((b) => b.id === 'B');
  assert.equal(branchA.state, 'ok');
  assert.equal(branchB.state, 'paused');
  assert.ok(branchA.modified_files.includes('a.js'));

  const scope = await store.getScope(result.blackboard_id);
  assert.equal(scope.archived, false);
  const blocker = scope.entries.find((e) => e.type === 'blocker' && e.severity === 'fatal');
  assert.ok(blocker);
  assert.equal(blocker.stage_id, 'B');
  assert.equal(blocker.status, 'open');

  const cp = loadWorkflowCheckpoint(dir, result.workflow_id);
  assert.equal(cp.status, 'paused_for_orchestrator');
  assert.ok(cp.paused_stage_ids.includes('B'));
  assert.equal(cp.blackboard_id, result.blackboard_id);
});

test('5. in-place resume applies L0 decisions, skips completed branch A and finishes workflow', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  const calls = [];
  const { result: paused } = await runPausedParallelScenario(t, dir, store, calls);
  assert.equal(paused.status, 'paused_for_orchestrator');
  const callsBefore = calls.length;

  const resumedCalls = [];
  const routerFns = {
    implement: async (payload) => {
      resumedCalls.push({ kind: 'implement', payload });
      if (payload.allowed_files.includes('b.js')) {
        assert.match(payload.spec, /Use option X/);
        assert.match(payload.spec, /L0 AUTHORITATIVE/);
        assert.match(payload.spec, /extra guidance for B/);
        return { status: 'ok', summary: 'Branch B completed', modified_files: ['b.js'] };
      }
      throw new Error('Branch A must not be re-run after completion');
    },
    explore: async (payload) => {
      resumedCalls.push({ kind: 'explore', payload });
      return { status: 'ok', summary: 'downstream resumed done', modified_files: ['downstream.txt'] };
    },
  };

  const resumed = await executeWorkflow({
    input: {
      resume: true,
      workflow_id: paused.workflow_id,
      decisions: [
        { type: 'finding', title: 'L0 Decision', content: 'Use option X for branch B implementation' },
      ],
      stage_overrides: {
        B: { spec_append: 'extra guidance for B' },
      },
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    logDir: dir,
  });

  assert.equal(calls.length, callsBefore, 'paused first run must not receive new calls');
  assert.equal(resumed.status, 'ok');
  assert.equal(resumed.workflow_id, paused.workflow_id);
  assert.equal(resumed.blackboard_id, paused.blackboard_id);
  assert.equal(resumed.blackboard_archived, true);
  assert.equal(resumed.blackboard_summary.archived, true);
  assert.deepEqual(
    resumedCalls.map((c) => c.kind),
    ['implement', 'explore'],
  );
  assert.ok(resumed.completed_stage_ids.includes('A'));
  assert.ok(resumed.completed_stage_ids.includes('B'));
  assert.ok(resumed.completed_stage_ids.includes('fanout'));
  assert.ok(resumed.completed_stage_ids.includes('downstream'));
  assert.ok(resumed.modified_files.includes('a.js'));
  assert.ok(resumed.modified_files.includes('b.js'));
  assert.ok(resumed.modified_files.includes('downstream.txt'));
  assert.ok(resumed.stages.find((s) => s.id === 'fanout').branches.find((b) => b.id === 'A').state === 'ok');

  const scope = await store.getScope(resumed.blackboard_id);
  assert.equal(scope.archived, true);
  const decision = scope.entries.find((e) => e.authority === 'orchestrator' && e.author === 'L0');
  assert.ok(decision);
  const blocker = scope.entries.find((e) => e.type === 'blocker');
  assert.equal(blocker.status, 'resolved');
});

test('6. review BLOCK rework loop succeeds, then trips limit and persists counts across resume', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });

  // Part A: succeeds after one controlled rework (implement -> verify -> review).
  const callsA = { impl: 0, verify: 0, review: 0 };
  const implPayloads = [];
  const routerFnsA = {
    implement: async (payload) => {
      callsA.impl += 1;
      implPayloads.push(payload);
      return {
        status: 'ok',
        summary: `impl v${callsA.impl}`,
        modified_files: ['src/a.js'],
        verify_exit_code: 0,
      };
    },
    verify: async () => {
      callsA.verify += 1;
      return { status: 'passed', exit_code: 0, summary: 'tests green' };
    },
    review: async () => {
      callsA.review += 1;
      if (callsA.review === 1) {
        return {
          status: 'ok',
          parsed_json: true,
          verdict: 'BLOCK',
          blocking_issues: [{ title: 'Fix Bug X', content: 'must handle null' }],
          summary: 'Blocking issues found',
        };
      }
      return {
        status: 'ok',
        parsed_json: true,
        verdict: 'PASS',
        blocking_issues: [],
        summary: 'Now clean',
      };
    },
  };
  const okResult = await executeWorkflow({
    input: {
      title: 'review rework ok',
      stages: [
        { id: 'impl', kind: 'implement', spec: 'Implement feature', allowed_files: ['src/a.js'] },
        { id: 'verify', kind: 'verify', command: 'node --test', rework_target: 'impl' },
        { id: 'review', kind: 'review', content: 'Review feature', mode: 'diff_review', rework_target: 'impl' },
      ],
    },
    cfg: baseCfg(),
    routerFns: routerFnsA,
    blackboardStore: store,
    taskId: 'wf-rework-ok',
    logDir: dir,
  });
  assert.equal(okResult.status, 'ok');
  assert.equal(okResult.total_reworks, 1);
  assert.equal(callsA.impl, 2);
  assert.equal(callsA.verify, 2);
  assert.equal(callsA.review, 2);
  assert.match(implPayloads[1].spec, /Fix Bug X|must handle null/);
  assert.equal(okResult.blackboard_archived, true);

  // Part B: always BLOCK hits rework limit and resume cannot bypass persisted budget.
  const callsB = { impl: 0, review: 0 };
  const routerFnsB = {
    implement: async () => {
      callsB.impl += 1;
      return { status: 'ok', summary: 'impl', modified_files: ['src/b.js'], verify_exit_code: 0 };
    },
    review: async () => {
      callsB.review += 1;
      return {
        status: 'ok',
        parsed_json: true,
        verdict: 'BLOCK',
        blocking_issues: [{ title: 'Still broken' }],
        summary: 'Still blocked',
      };
    },
  };
  const paused = await executeWorkflow({
    input: {
      title: 'review rework limit',
      stages: [
        { id: 'impl', kind: 'implement', spec: 'Implement feature B', allowed_files: ['src/b.js'] },
        { id: 'review', kind: 'review', content: 'Review feature B', mode: 'diff_review' },
      ],
    },
    cfg: baseCfg(),
    routerFns: routerFnsB,
    blackboardStore: store,
    taskId: 'wf-rework-limit',
    logDir: dir,
  });
  assert.equal(paused.status, 'paused_for_orchestrator');
  assert.equal(paused.pause_reason, 'rework_limit_exceeded');
  assert.equal(paused.total_reworks, 1);
  assert.equal(callsB.impl, 2);
  assert.equal(callsB.review, 2);
  assert.equal(paused.blackboard_archived, false);
  const cp = loadWorkflowCheckpoint(dir, paused.workflow_id);
  assert.equal(cp.total_reworks, 1);
  assert.equal(cp.rework_counts_by_stage.review, 1);

  // Editing config to raise budgets during resume must NOT reset/raise snapshot caps.
  const resumed = await executeWorkflow({
    input: { resume: true, workflow_id: paused.workflow_id },
    cfg: baseCfg({
      workflow: { max_total_reworks: 99, default_review_rework_rounds: 99 },
    }),
    routerFns: routerFnsB,
    blackboardStore: store,
    logDir: dir,
  });
  assert.equal(resumed.status, 'paused_for_orchestrator');
  assert.equal(resumed.pause_reason, 'rework_limit_exceeded');
  assert.equal(resumed.total_reworks, 1);
  assert.equal(resumed.max_total_reworks, DEFAULT_WORKFLOW.max_total_reworks);
  assert.equal(callsB.impl, 2, 'resume must not execute another implement rework');
  assert.equal(callsB.review, 3);
  assert.equal(resumed.blackboard_archived, false);
});

test('7. review plumbing error does not trigger BLOCK rework and pauses after one retry', async (t) => {
  assert.equal(normalizeStageResult('review', { status: 'failed', verdict: 'BLOCK' }).verdict, null);
  const plumbing = normalizeStageResult('review', { status: 'ok', parsed_json: false, verdict: 'BLOCK' });
  assert.equal(plumbing.verdict, null);
  assert.equal(plumbing.review_plumbing_error, true);
  assert.equal(plumbing.status, 'failed');

  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  let implCalls = 0;
  let reviewCalls = 0;
  const routerFns = {
    implement: async () => {
      implCalls += 1;
      return { status: 'ok', summary: 'impl done', modified_files: ['src/a.js'], verify_exit_code: 0 };
    },
    review: async () => {
      reviewCalls += 1;
      if (reviewCalls === 1) {
        return { status: 'ok', parsed_json: false, verdict: 'BLOCK', summary: 'malformed output' };
      }
      return { status: 'failed', verdict: 'BLOCK', summary: 'critic runner failed' };
    },
  };
  const result = await executeWorkflow({
    input: {
      title: 'plumbing error',
      stages: [
        { id: 'impl', kind: 'implement', spec: 'Implement', allowed_files: ['src/a.js'] },
        { id: 'review', kind: 'review', content: 'Review', mode: 'diff_review', rework_target: 'impl' },
      ],
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    taskId: 'wf-plumbing',
    logDir: dir,
  });
  assert.equal(result.status, 'paused_for_orchestrator');
  assert.equal(result.pause_reason, 'stage_failed');
  assert.equal(implCalls, 1);
  assert.equal(reviewCalls, 2);
  assert.equal(result.total_reworks, 0);
  assert.equal(result.blackboard_archived, false);
});

test('8. contract conflict across stages raises fatal blocker and pauses for L0 arbitration', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  const routerFns = {
    explore: async (payload) => {
      if (payload.question.includes('Stage A')) {
        return {
          status: 'ok',
          summary: `Contract A${fence([{
            type: 'contract',
            title: 'API shape',
            content: 'GET /health returns JSON {ok:true}',
            contract_key: 'api.health',
          }])}`,
        };
      }
      return {
        status: 'ok',
        summary: `Contract B${fence([{
          type: 'contract',
          title: 'API shape',
          content: 'GET /health returns plain text OK',
          contract_key: 'api.health',
        }])}`,
      };
    },
  };
  const result = await executeWorkflow({
    input: {
      title: 'contract conflict',
      stages: [
        { id: 'stage_a', kind: 'explore', question: 'Stage A discover API' },
        { id: 'stage_b', kind: 'explore', question: 'Stage B discover API' },
        { id: 'stage_c', kind: 'explore', question: 'Stage C after conflict' },
      ],
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    taskId: 'wf-conflict',
    logDir: dir,
  });
  assert.equal(result.status, 'paused_for_orchestrator');
  assert.equal(result.pause_reason, 'contract_conflict');
  assert.ok(result.paused_stage_ids.includes('stage_b'));
  assert.equal(result.blackboard_archived, false);
  const fatal = result.blockers.find((b) => b.title === 'Contract conflict detected');
  assert.ok(fatal);
  assert.equal(fatal.severity, 'fatal');
  assert.equal(fatal.stage_id, 'stage_b');
  const byId = Object.fromEntries(result.stages.map((s) => [s.id, s]));
  assert.equal(byId.stage_a.state, 'ok');
  assert.equal(byId.stage_b.state, 'paused');
  assert.equal(byId.stage_c.state, 'pending');
  const scope = await store.getScope(result.blackboard_id);
  assert.equal(scope.archived, false);
});

test('9. cross-process cancellation mid-workflow halts before next stage and archives scope', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  const stateStore = createStateStore({ logDir: dir });
  const killerStore = createStateStore({ logDir: dir });
  const ran = [];
  let workflowId = 'wf-cancel-1';
  const routerFns = {
    explore: async (payload) => {
      ran.push(payload.question.includes('third') ? 'third' : payload.question.includes('second') ? 'second' : 'first');
      if (payload.question.includes('second')) {
        killerStore.reloadFromDisk();
        killerStore.finishTask(workflowId, {
          status: 'cancelled',
          cancel_reason: 'L0 cancelled from another process',
        });
      }
      return { status: 'ok', summary: 'ok stage', modified_files: [] };
    },
  };
  const result = await executeWorkflow({
    input: {
      title: 'cancel test',
      stages: [
        { id: 'first', kind: 'explore', question: 'first stage' },
        { id: 'second', kind: 'explore', question: 'second stage' },
        { id: 'third', kind: 'explore', question: 'third stage' },
      ],
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    stateStore,
    taskId: workflowId,
    logDir: dir,
  });
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(ran, ['first', 'second']);
  assert.equal(result.blackboard_archived, true);
  assert.equal(result.blackboard_summary.archived, true);
  const scope = await store.getScope(result.blackboard_id);
  assert.equal(scope.archived, true);
  const task = stateStore.getTask(workflowId);
  assert.equal(task.status, 'cancelled');
});

test('10. unhandled stage exception still archives blackboard in finally (zero leaked scopes)', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  const routerFns = {
    explore: async () => {
      throw new Error('unexpected stage explosion');
    },
  };
  await assert.rejects(
    () => executeWorkflow({
      input: {
        title: 'explode',
        stages: [{ id: 'boom', kind: 'explore', question: 'boom' }],
      },
      cfg: baseCfg(),
      routerFns,
      blackboardStore: store,
      taskId: 'wf-explode',
      logDir: dir,
    }),
    /unexpected stage explosion/,
  );
  const scopes = await store.listScopes();
  assert.equal(scopes.length, 1);
  assert.equal(scopes[0].archived, true);
  const cp = loadWorkflowCheckpoint(dir, 'wf-explode');
  assert.equal(cp.status, 'failed');
});

test('11. parallel implement write concurrency respects max_parallel_writes cap', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  let active = 0;
  let peak = 0;
  const calls = [];
  const routerFns = {
    implement: async (payload) => {
      calls.push(payload.allowed_files[0]);
      active += 1;
      peak = Math.max(peak, active);
      await sleep(35);
      active -= 1;
      return {
        status: 'ok',
        summary: `done ${payload.allowed_files[0]}`,
        modified_files: [...payload.allowed_files],
      };
    },
  };
  const result = await executeWorkflow({
    input: {
      title: 'write cap',
      stages: [{
        id: 'fanout',
        kind: 'parallel',
        branches: [
          { id: 'A', kind: 'implement', spec: 'A', allowed_files: ['a.js'] },
          { id: 'B', kind: 'implement', spec: 'B', allowed_files: ['b.js'] },
          { id: 'C', kind: 'implement', spec: 'C', allowed_files: ['c.js'] },
        ],
      }],
    },
    cfg: baseCfg({ concurrency: { max_parallel_writes: 2, max_parallel_tasks: 4 } }),
    routerFns,
    blackboardStore: store,
    taskId: 'wf-write-cap',
    logDir: dir,
  });
  assert.equal(result.status, 'ok');
  assert.equal(calls.length, 3);
  assert.ok(peak <= 2, `peak concurrent implement calls ${peak} exceeded cap 2`);
  assert.equal(peak, 2);
  assert.ok(result.modified_files.includes('a.js'));
  assert.ok(result.modified_files.includes('b.js'));
  assert.ok(result.modified_files.includes('c.js'));
  assert.equal(result.blackboard_archived, true);
});

test('12. concurrent double-resume rejects second caller without duplicate stage execution', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  let implCalls = 0;
  let resumeCalls = 0;
  let pausedOnce = false;
  const routerFns = {
    implement: async () => {
      implCalls += 1;
      if (!pausedOnce) {
        pausedOnce = true;
        return { status: 'failed', summary: 'Need L0 decision' };
      }
      resumeCalls += 1;
      await sleep(120);
      return { status: 'ok', summary: 'Resumed done', modified_files: ['x.js'] };
    },
  };
  const paused = await executeWorkflow({
    input: {
      title: 'double resume',
      stages: [{ id: 'impl', kind: 'implement', spec: 'Work', allowed_files: ['x.js'] }],
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    taskId: 'wf-double-resume',
    logDir: dir,
  });
  assert.equal(paused.status, 'paused_for_orchestrator');

  const first = executeWorkflow({
    input: { resume: true, workflow_id: paused.workflow_id },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    logDir: dir,
  });
  await sleep(25);
  const second = executeWorkflow({
    input: { resume: true, workflow_id: paused.workflow_id },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    logDir: dir,
  });
  await assert.rejects(
    second,
    (err) => err && (err.code === 'WORKFLOW_ALREADY_RUNNING' || err.code === 'WORKFLOW_NOT_PAUSED'),
  );
  const resumed = await first;
  assert.equal(resumed.status, 'ok');
  assert.equal(implCalls, 2);
  assert.equal(resumeCalls, 1, 'duplicate stage execution must never occur');
  assert.equal(fs.existsSync(`${resumed.checkpoint_path}.run.lock`), false);
});

test('13. stage_overrides reject structural mutation and overlapping parallel allowed_files', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  const calls = [];
  const { result: paused } = await runPausedParallelScenario(t, dir, store, calls);
  assert.equal(paused.status, 'paused_for_orchestrator');
  const routerFns = {
    implement: async () => ({ status: 'ok', summary: 'should not run', modified_files: [] }),
    explore: async () => ({ status: 'ok', summary: 'should not run', modified_files: [] }),
  };

  await assert.rejects(
    () => executeWorkflow({
      input: {
        resume: true,
        workflow_id: paused.workflow_id,
        stage_overrides: { B: { kind: 'explore' } },
      },
      cfg: baseCfg(),
      routerFns,
      blackboardStore: store,
      logDir: dir,
    }),
    (err) => err && err.code === 'INVALID_STAGE_OVERRIDE',
  );
  await assert.rejects(
    () => executeWorkflow({
      input: {
        resume: true,
        workflow_id: paused.workflow_id,
        stage_overrides: { B: { depends_on: ['A'] } },
      },
      cfg: baseCfg(),
      routerFns,
      blackboardStore: store,
      logDir: dir,
    }),
    (err) => err && err.code === 'INVALID_STAGE_OVERRIDE',
  );
  await assert.rejects(
    () => executeWorkflow({
      input: {
        resume: true,
        workflow_id: paused.workflow_id,
        stage_overrides: { B: { allowed_files: ['a.js'] } },
      },
      cfg: baseCfg(),
      routerFns,
      blackboardStore: store,
      logDir: dir,
    }),
    (err) => err && err.code === 'OVERLAPPING_ALLOWED_FILES',
  );
  assert.equal(loadWorkflowCheckpoint(dir, paused.workflow_id).status, 'paused_for_orchestrator');
  assert.equal(fs.existsSync(`${paused.checkpoint_path}.run.lock`), false);
});

test('14. explicit max_total_reworks 0 prevents all automatic rework on review BLOCK', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  let implCalls = 0;
  let reviewCalls = 0;
  const routerFns = {
    implement: async () => {
      implCalls += 1;
      return { status: 'ok', summary: 'impl', modified_files: ['src/a.js'], verify_exit_code: 0 };
    },
    review: async () => {
      reviewCalls += 1;
      return {
        status: 'ok',
        parsed_json: true,
        verdict: 'BLOCK',
        blocking_issues: [{ title: 'Must fix' }],
        summary: 'Blocked',
      };
    },
  };
  const result = await executeWorkflow({
    input: {
      title: 'zero rework budget',
      max_total_reworks: 0,
      stages: [
        { id: 'impl', kind: 'implement', spec: 'Implement', allowed_files: ['src/a.js'] },
        { id: 'review', kind: 'review', content: 'Review', rework_target: 'impl' },
      ],
    },
    cfg: baseCfg({ workflow: { max_total_reworks: 5 } }),
    routerFns,
    blackboardStore: store,
    taskId: 'wf-zero-rework',
    logDir: dir,
  });
  assert.equal(result.status, 'paused_for_orchestrator');
  assert.equal(result.total_reworks, 0);
  assert.equal(result.max_total_reworks, 0);
  assert.equal(implCalls, 1);
  assert.equal(reviewCalls, 1);
  const cp = loadWorkflowCheckpoint(dir, result.workflow_id);
  assert.equal(cp.max_total_reworks, 0);
  assert.equal(cp.config_snapshot.workflow.max_total_reworks, 0);
});

test('15. top-level prefer_paid propagates to every child stage payload unless explicitly disabled', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  const seen = [];
  const routerFns = {
    explore: async (payload) => {
      seen.push({ kind: 'explore', question: payload.question, prefer_paid: payload.prefer_paid });
      return { status: 'ok', summary: 'explored' };
    },
    implement: async (payload) => {
      seen.push({ kind: 'implement', prefer_paid: payload.prefer_paid });
      return { status: 'ok', summary: 'impl', modified_files: ['a.js'], verify_exit_code: 0 };
    },
    verify: async (payload) => {
      seen.push({ kind: 'verify', prefer_paid: payload.prefer_paid });
      return { status: 'passed', exit_code: 0, summary: 'ok' };
    },
    review: async (payload) => {
      seen.push({ kind: 'review', prefer_paid: payload.prefer_paid });
      return { status: 'ok', parsed_json: true, verdict: 'PASS', summary: 'ok' };
    },
    swarm: async (payload) => {
      seen.push({ kind: 'swarm', prefer_paid: payload.prefer_paid });
      return { status: 'ok', summary: 'ok' };
    },
  };
  const result = await executeWorkflow({
    input: {
      title: 'prefer paid',
      prefer_paid: true,
      stages: [
        { id: 'ex', kind: 'explore', question: 'q1' },
        { id: 'im', kind: 'implement', spec: 'do', allowed_files: ['a.js'] },
        { id: 've', kind: 'verify', command: 'true' },
        { id: 're', kind: 'review', content: 'review' },
        { id: 'sw', kind: 'swarm', shared_sop: 'sop' },
        { id: 'ex2', kind: 'explore', question: 'q2', input: { prefer_paid: false } },
      ],
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    taskId: 'wf-prefer-paid',
    logDir: dir,
  });
  assert.equal(result.status, 'ok');
  const byKind = seen.filter((s) => !(s.kind === 'explore' && String(s.question).startsWith('q2')));
  assert.deepEqual(new Set(byKind.map((s) => s.kind)), new Set(['explore', 'implement', 'verify', 'review', 'swarm']));
  assert.ok(byKind.every((s) => s.prefer_paid === true));
  const disabled = seen.find((s) => s.kind === 'explore' && String(s.question).startsWith('q2'));
  assert.equal(disabled.prefer_paid, false);
  assert.equal(loadWorkflowCheckpoint(dir, result.workflow_id).prefer_paid, true);
});

test('16. retry_paused_stages false marks paused stages skipped and runs remaining stages', async (t) => {
  const dir = makeTmpDir(t);
  const store = createBlackboardStore({ logDir: dir });
  let implCalls = 0;
  let exploreCalls = 0;
  let failOnce = true;
  const routerFns = {
    implement: async () => {
      implCalls += 1;
      if (failOnce) {
        failOnce = false;
        return { status: 'failed', summary: 'Implement paused' };
      }
      throw new Error('Paused implement stage must not be retried when retry_paused_stages=false');
    },
    explore: async () => {
      exploreCalls += 1;
      return { status: 'ok', summary: 'Downstream ran after skip' };
    },
  };
  const paused = await executeWorkflow({
    input: {
      title: 'no retry paused',
      stages: [
        { id: 'impl', kind: 'implement', spec: 'Work', allowed_files: ['a.js'] },
        { id: 'down', kind: 'explore', question: 'Continue' },
      ],
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    taskId: 'wf-no-retry-paused',
    logDir: dir,
  });
  assert.equal(paused.status, 'paused_for_orchestrator');
  assert.equal(implCalls, 1);

  const resumed = await executeWorkflow({
    input: {
      resume: true,
      workflow_id: paused.workflow_id,
      retry_paused_stages: false,
    },
    cfg: baseCfg(),
    routerFns,
    blackboardStore: store,
    logDir: dir,
  });
  assert.equal(resumed.status, 'ok');
  assert.equal(implCalls, 1);
  assert.equal(exploreCalls, 1);
  const implStage = resumed.stages.find((s) => s.id === 'impl');
  assert.equal(implStage.state, 'skipped');
  assert.equal(implStage.skip_reason, 'retry_paused_stages=false');
  assert.equal(resumed.stages.find((s) => s.id === 'down').state, 'ok');
});
