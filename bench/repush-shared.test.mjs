import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ARMS,
  CACHE_STEP_BACKENDS,
  DIRECT_BACKENDS,
  JOB_NAME_EXPRESSION,
  OUR_BACKENDS,
  PHASES,
  COLD_CONTROLS,
  ROUTER_SIDE_BACKENDS,
  WARM_BACKENDS,
  artifactName,
  cacheKey,
  jobName,
  parseRepushName,
} from './repush-shared.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ident = { phase: 'measure', cohort: 'A1', slotId: 'a1-202612091031-3f9a', arm: 'warm', armOrder: 2, backend: 'github-actions-cache', editId: 'edit-a1-202612091031-3f9a', route: 'github-hosted-4vcpu' };

test('the backends are the contract list, ours first, direct providers separate', () => {
  assert.deepEqual(ARMS, ['cold', 'warm']);
  assert.deepEqual(PHASES, ['prime', 'measure']);
  assert.deepEqual(OUR_BACKENDS, ['ci-router-geo-cache', 'ci-router-sticky-volume', 'ci-router-fork-warm', 'ci-router-stopped-pool', 'ci-router-snapshot-resume']);
  assert.deepEqual(DIRECT_BACKENDS, ['github-actions-cache', 'depot-cache', 'blacksmith-sticky-disk', 'namespace-cache-volume']);
  assert.deepEqual(WARM_BACKENDS, [...OUR_BACKENDS, ...DIRECT_BACKENDS]);
  assert.deepEqual(CACHE_STEP_BACKENDS, ['ci-router-geo-cache', 'github-actions-cache', 'depot-cache', 'blacksmith-sticky-disk', 'namespace-cache-volume']);
});

test('each router-side mechanism names the one documented control that turns it off', () => {
  assert.deepEqual(ROUTER_SIDE_BACKENDS, ['ci-router-sticky-volume', 'ci-router-fork-warm', 'ci-router-stopped-pool', 'ci-router-snapshot-resume']);
  assert.deepEqual(COLD_CONTROLS, {
    'ci-router-sticky-volume': 'volumes-repo-unlisted',
    'ci-router-fork-warm': 'fork-flag-off',
    'ci-router-stopped-pool': 'pool-flag-off',
    'ci-router-snapshot-resume': 'image-stock',
  });
});

test('jobName and parseRepushName round-trip a warm and a cold identity', () => {
  assert.equal(jobName(ident), 'repush measure A1 a1-202612091031-3f9a warm 2 github-actions-cache edit-a1-202612091031-3f9a github-hosted-4vcpu');
  assert.deepEqual(parseRepushName(jobName(ident)), ident);
  const cold = { ...ident, arm: 'cold', armOrder: 1, backend: null };
  assert.equal(jobName(cold), 'repush measure A1 a1-202612091031-3f9a cold 1 none edit-a1-202612091031-3f9a github-hosted-4vcpu');
  assert.deepEqual(parseRepushName(jobName(cold)), cold);
});

test('parseRepushName rejects hostile, malformed and inconsistent names', () => {
  const good = jobName(ident);
  const bad = [
    '',
    'run github-hosted-4vcpu node-typescript 1',
    `${good} extra`,
    ` ${good}`,
    `${good}\n`,
    good.replace('measure', 'other'),
    good.replace(' A1 ', ' a1 '),
    good.replace(' warm 2 ', ' lukewarm 2 '),
    good.replace(' warm 2 ', ' warm 0 '),
    good.replace(' warm 2 ', ' warm 21 '),
    good.replace(' warm 2 ', ' warm 02 '),
    good.replace('github-actions-cache', 'made-up-cache'),
    good.replace(' warm 2 github-actions-cache ', ' warm 2 none '),
    jobName({ ...ident, arm: 'cold', backend: null }).replace(' none ', ' depot-cache '),
    good.replace('a1-202612091031-3f9a', 'A1-bad'),
    good.replace('a1-202612091031-3f9a', `${'a'.repeat(41)}`),
    `${good}; rm -rf /`,
    good.replace('github-hosted-4vcpu', '../etc'),
    good.replace('github-hosted-4vcpu', '$(id)'),
    null,
    undefined,
    42,
    ['x'],
  ];
  for (const name of bad) assert.equal(parseRepushName(name), null, JSON.stringify(name));
});

test('jobName refuses an identity the parser would refuse', () => {
  assert.throws(() => jobName({ ...ident, backend: null }), /backend/);
  assert.throws(() => jobName({ ...ident, arm: 'cold', backend: 'depot-cache' }), /backend/);
  assert.throws(() => jobName({ ...ident, slotId: 'bad id' }), /slotId/);
  assert.throws(() => jobName({ ...ident, armOrder: 0 }), /armOrder/);
});

test('cacheKey carries the slot, the backend and the workload; artifactName the slot, arm and order', () => {
  assert.equal(cacheKey({ slotId: 'a1-1', backend: 'depot-cache', workload: 'node-typescript' }), 'repush-a1-1-depot-cache-node-typescript');
  assert.throws(() => cacheKey({ slotId: 'a1 1', backend: 'depot-cache', workload: 'node-typescript' }), /slotId/);
  // what each backend really uses: a sticky disk is keyed without the backend, a Namespace volume has no key,
  // and a mechanism switched on the router side has none either
  assert.equal(cacheKey({ slotId: 'a1-1', backend: 'blacksmith-sticky-disk', workload: 'node-typescript' }), 'repush-a1-1-node-typescript');
  for (const backend of ['namespace-cache-volume', 'ci-router-sticky-volume', 'ci-router-fork-warm', 'ci-router-stopped-pool', 'ci-router-snapshot-resume']) {
    assert.equal(cacheKey({ slotId: 'a1-1', backend, workload: 'node-typescript' }), null, backend);
  }
  assert.equal(artifactName({ slotId: 'a1-1', arm: 'cold', armOrder: 1 }), 'repush-a1-1-cold-1');
});

test('the workflow names its run and job with the shared expression, and keys with the shared key shape', () => {
  const wf = readFileSync(join(root, '.github', 'workflows', 'repush.yml'), 'utf8');
  assert.ok(wf.includes(`run-name: ${JOB_NAME_EXPRESSION}`), 'run-name');
  assert.ok(wf.includes(`name: ${JOB_NAME_EXPRESSION}`), 'job name');
  assert.ok(wf.includes('key: repush-${{ inputs.slotId }}-${{ inputs.backend }}-${{ inputs.workload }}'), 'cache key');
  assert.ok(wf.includes('name: repush-${{ inputs.slotId }}-${{ inputs.arm }}-${{ inputs.armOrder }}'), 'artifact name');
});
