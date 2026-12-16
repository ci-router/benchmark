import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wf = readFileSync(join(root, '.github', 'workflows', 'repush.yml'), 'utf8');
const lines = wf.split('\n');

test('the re-push workflow is dispatch-only and its workflow-level token has no permission', () => {
  assert.match(wf, /^on:\n {2}workflow_dispatch:/m);
  assert.doesNotMatch(wf, /^ {2}(schedule|push|pull_request|pull_request_target|workflow_run):/m);
  assert.match(wf, /^permissions: \{\}$/m);
  assert.doesNotMatch(wf, /secrets\./);
});

test('only the job reads the repository: contents read, every other scope none, credentials not persisted', () => {
  const job = wf.slice(wf.indexOf('\n  repush:'));
  const block = /\n {4}permissions:\n((?: {6}\S.*\n)+)/.exec(job);
  assert.ok(block, 'the job declares its permissions');
  assert.equal(block[1], '      contents: read\n');
  assert.doesNotMatch(wf.slice(0, wf.indexOf('\njobs:')), /contents:/);
  assert.match(wf, /uses: actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+\n {8}with:\n {10}persist-credentials: false/);
});

test('the re-push workflow takes exactly the agreed inputs', () => {
  const start = lines.indexOf('    inputs:');
  const names = [];
  for (let i = start + 1; i < lines.length && /^ {6}\S|^ {8}|^\s*$/.test(lines[i]); i++) {
    const m = /^ {6}([A-Za-z]+):$/.exec(lines[i]);
    if (m) names.push(m[1]);
  }
  assert.deepEqual(names, ['phase', 'route', 'runsOn', 'arm', 'backend', 'slotId', 'editId', 'armOrder', 'cohort', 'workload', 'coldDisabledBy']);
});

test('every action is pinned to a commit sha with its version in a comment', () => {
  const uses = lines.filter((l) => /^\s*(- )?uses:/.test(l));
  assert.ok(uses.length === 6, `found ${uses.length} uses lines`);
  for (const l of uses) assert.match(l, /uses: [A-Za-z0-9._/-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, l);
});

test('only a main run on its first attempt does paid work, and never on an Avrea or Groundbox label (SYL-858, SYL-524)', () => {
  assert.match(wf, /if: \$\{\{ github\.ref == 'refs\/heads\/main' && github\.run_attempt == 1 && !contains\(toJSON\(fromJSON\(inputs\.runsOn\)\), 'avrea'\) && !contains\(toJSON\(fromJSON\(inputs\.runsOn\)\), 'groundbox'\) && inputs\.route != 'groundbox-hosted-4vcpu' \}\}/);
});

test('inputs reach shell steps only through env, never inline in a run block', () => {
  let inRun = false;
  for (const l of lines) {
    if (/^\s+run: [|>]/.test(l)) inRun = true;
    else if (/^\s+run: /.test(l)) {
      assert.doesNotMatch(l, /\$\{\{/, l);
      inRun = false;
    } else if (/^ {6}- |^ {6}\S/.test(l)) inRun = false;
    else if (inRun) assert.doesNotMatch(l, /\$\{\{/, l);
  }
});

test('a cold arm never reaches a cache step: every mechanism step is gated on the warm arm and its backend', () => {
  const steps = wf.split(/\n {6}- name: /).slice(1);
  const mechanism = steps.filter((s) => /^(restore cache|save cache|mount sticky disk|mount cache volume)\n/.test(s));
  assert.equal(mechanism.length, 4);
  for (const s of mechanism) {
    assert.match(s, /if: \$\{\{[^\n]*inputs\.arm == 'warm'[^\n]*inputs\.backend/, s.split('\n')[0]);
  }
});

test('the timed steps carry the names the collector reads', () => {
  for (const name of ['setup', 'edit', 'work', 'restore cache', 'mount sticky disk', 'mount cache volume', 'save cache']) {
    assert.ok(lines.includes(`      - name: ${name}`), name);
  }
});

test('the benchmark workflow and the schedule are untouched by the re-push scenario', () => {
  const bench = readFileSync(join(root, '.github', 'workflows', 'benchmark.yml'), 'utf8');
  assert.doesNotMatch(bench, /repush/i);
  assert.doesNotMatch(readFileSync(join(root, 'schedule.json'), 'utf8'), /repush/i);
});

test('the workflow works from a copied repository: no hard-coded repository, owner or runner label', () => {
  assert.doesNotMatch(wf, /github\.repository\s*==/);
  assert.doesNotMatch(wf, /ci-router\//);
  assert.doesNotMatch(wf, /runs-on: (?!\$\{\{ fromJSON\(inputs\.runsOn\) \}\})/);
  assert.doesNotMatch(wf, /repository:/);
});

test('a mounted sticky disk is keyed by the slot, a Namespace volume by no key', () => {
  assert.ok(wf.includes('key: repush-${{ inputs.slotId }}-${{ inputs.workload }}'));
  const volume = wf.slice(wf.indexOf('- name: mount cache volume'), wf.indexOf('- name: restore cache'));
  assert.doesNotMatch(volume, /key:/);
});
