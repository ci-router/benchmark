import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRepushRows, deriveReuse, parseAbandoned, parseReceipts, readRepushArtifact, resolveVisibility } from './repush-collect.mjs';
import { jobName } from './repush-shared.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'repush-collect.mjs');

const step = (name, start, end, conclusion = 'success') => ({ name, status: 'completed', conclusion, started_at: start, completed_at: end });

const identity = (extra = {}) => ({ phase: 'measure', cohort: 'A1', slotId: 'a1-1', arm: 'warm', armOrder: 2, backend: 'github-actions-cache', editId: 'edit-1', route: 'github-hosted-4vcpu', ...extra });

function job(id, extra = {}, steps) {
  const i = identity(extra);
  const cold = i.arm === 'cold';
  return {
    id: id * 10,
    run_id: id,
    name: jobName(i),
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-09T10:00:00Z',
    started_at: '2026-12-09T10:00:05Z',
    completed_at: '2026-12-09T10:05:00Z',
    head_sha: 'a'.repeat(40),
    steps:
      steps ??
      [
        step('validate', '2026-12-09T10:00:05Z', '2026-12-09T10:00:06Z'),
        step('mount sticky disk', null, null, 'skipped'),
        step('restore cache', '2026-12-09T10:00:07Z', cold ? '2026-12-09T10:00:07Z' : '2026-12-09T10:00:12Z', cold ? 'skipped' : 'success'),
        step('setup', '2026-12-09T10:00:12Z', '2026-12-09T10:01:12Z'),
        step('edit', '2026-12-09T10:01:12Z', '2026-12-09T10:01:13Z'),
        step('work', '2026-12-09T10:01:13Z', '2026-12-09T10:04:43Z'),
      ],
    ...extra.api,
  };
}

const run = (id, extra = {}) => ({
  run: {
    id,
    run_attempt: 1,
    path: '.github/workflows/repush.yml',
    event: 'workflow_dispatch',
    head_branch: 'main',
    head_repository: { full_name: 'ci-router/benchmark' },
    display_title: jobName(identity(extra.identity)),
    ...extra.run,
  },
  jobs: extra.jobs ?? [job(id, extra.identity)],
});

const artifactFor = (extra = {}) => ({
  schema: 'repush-arm-v1',
  phase: 'measure',
  cohort: 'A1',
  slotId: 'a1-1',
  arm: 'warm',
  armOrder: 2,
  backend: 'github-actions-cache',
  editId: 'edit-1',
  route: 'github-hosted-4vcpu',
  workload: 'node-typescript',
  cacheKey: 'repush-a1-1-github-actions-cache-node-typescript',
  timings: { restoreSeconds: 5.2, setupSeconds: 60.1, editSeconds: 0.2, workSeconds: 210.4, saveSeconds: null },
  cache: { hit: true, restoreBytes: 123456, markerMatch: true },
  ...extra,
});

const ctx = (extra = {}) => ({
  suite: '0.2.0',
  repo: 'ci-router/benchmark',
  visibility: 'public',
  artifactsDir: '/nonexistent',
  receipts: new Map(),
  warn: () => {},
  readArtifact: () => null,
  readFingerprint: () => null,
  ...extra,
});

const build = (runs, c) => buildRepushRows(runs, ctx(c));

// ---- deriveReuse

test('a cold arm is unproven with no evidence', () => {
  assert.deepEqual(deriveReuse({ arm: 'cold', backend: null, conclusion: 'success', artifact: null, receipt: null }), { status: 'unproven', evidence: [], reason: null });
});

test('a direct provider cache that hit and restored bytes is proven, one that missed is a fallback', () => {
  const artifact = artifactFor();
  assert.deepEqual(deriveReuse({ arm: 'warm', backend: 'github-actions-cache', conclusion: 'success', artifact, receipt: null }), {
    status: 'proven',
    evidence: ['cache.hit', 'restoreBytes>0', 'marker.slot'],
    reason: null,
  });
  const miss = artifactFor({ cache: { hit: false, restoreBytes: 0, markerMatch: false } });
  assert.deepEqual(deriveReuse({ arm: 'warm', backend: 'depot-cache', conclusion: 'success', artifact: miss, receipt: null }), { status: 'fallback', evidence: [], reason: 'cache-miss' });
  const empty = artifactFor({ cache: { hit: true, restoreBytes: 0, markerMatch: true } });
  assert.equal(deriveReuse({ arm: 'warm', backend: 'depot-cache', conclusion: 'success', artifact: empty, receipt: null }).reason, 'restore-empty');
  const other = artifactFor({ cache: { hit: true, restoreBytes: 10, markerMatch: false } });
  assert.equal(deriveReuse({ arm: 'warm', backend: 'depot-cache', conclusion: 'success', artifact: other, receipt: null }).reason, 'marker-mismatch');
});

test('a mounted disk or volume needs bytes and this slot\'s marker', () => {
  const ok = artifactFor({ backend: 'blacksmith-sticky-disk', cache: { hit: null, restoreBytes: 9000, markerMatch: true } });
  assert.deepEqual(deriveReuse({ arm: 'warm', backend: 'blacksmith-sticky-disk', conclusion: 'success', artifact: ok, receipt: null }), { status: 'proven', evidence: ['restoreBytes>0', 'marker.slot'], reason: null });
  const first = artifactFor({ backend: 'namespace-cache-volume', cache: { hit: false, restoreBytes: 0, markerMatch: false } });
  assert.equal(deriveReuse({ arm: 'warm', backend: 'namespace-cache-volume', conclusion: 'success', artifact: first, receipt: null }).status, 'fallback');
  const unknown = artifactFor({ backend: 'blacksmith-sticky-disk', cache: { hit: null, restoreBytes: null, markerMatch: null } });
  assert.equal(deriveReuse({ arm: 'warm', backend: 'blacksmith-sticky-disk', conclusion: 'success', artifact: unknown, receipt: null }).status, 'unproven');
});

test('a warm arm without an artifact, or whose job failed, is unproven with a reason, never proven', () => {
  assert.deepEqual(deriveReuse({ arm: 'warm', backend: 'depot-cache', conclusion: 'success', artifact: null, receipt: null }), { status: 'unproven', evidence: [], reason: 'no-artifact' });
  assert.deepEqual(deriveReuse({ arm: 'warm', backend: 'depot-cache', conclusion: 'failure', artifact: artifactFor(), receipt: null }), { status: 'unproven', evidence: [], reason: 'job-failure' });
  assert.equal(deriveReuse({ arm: 'warm', backend: 'depot-cache', conclusion: null, artifact: artifactFor(), receipt: null }).reason, 'job-unknown');
});

test('a failed job keeps the negative evidence it recorded: a miss is a fallback, only the unknown stays unproven', () => {
  const failed = (backend, artifact, receipt = null) => deriveReuse({ arm: 'warm', backend, conclusion: 'failure', artifact, receipt });
  const miss = artifactFor({ cache: { hit: false, restoreBytes: 0, markerMatch: false } });
  assert.deepEqual(failed('github-actions-cache', miss), { status: 'fallback', evidence: [], reason: 'cache-miss' });
  assert.deepEqual(failed('blacksmith-sticky-disk', artifactFor({ cache: { hit: null, restoreBytes: 0, markerMatch: false } })), { status: 'fallback', evidence: [], reason: 'marker-mismatch' });
  assert.equal(failed('ci-router-sticky-volume', null, { volume: { restored: false } }).reason, 'volume-not-restored');
  assert.equal(failed('ci-router-stopped-pool', null, { pool: { claimId: null } }).reason, 'no-pool-claim');
  assert.equal(failed('ci-router-geo-cache', artifactFor(), { cache: { upgraded: false, restoreBytes: null } }).reason, 'cache-not-upgraded');
  assert.deepEqual(failed('github-actions-cache', artifactFor()), { status: 'unproven', evidence: [], reason: 'job-failure' });
  assert.equal(failed('github-actions-cache', null).reason, 'job-failure');
  assert.equal(deriveReuse({ arm: 'warm', backend: 'depot-cache', conclusion: 'cancelled', artifact: miss, receipt: null }).status, 'fallback');
});

test('the geo cache is proven only with a receipt that says the router upgraded the cache', () => {
  const artifact = artifactFor({ backend: 'ci-router-geo-cache' });
  const base = { arm: 'warm', backend: 'ci-router-geo-cache', conclusion: 'success', artifact };
  assert.deepEqual(deriveReuse({ ...base, receipt: { cache: { upgraded: true, restoreBytes: null } } }), {
    status: 'proven',
    evidence: ['cache.upgraded', 'restoreBytes>0', 'cache.hit', 'marker.slot'],
    reason: null,
  });
  // a hit served by GitHub's own cache is not our mechanism
  assert.deepEqual(deriveReuse({ ...base, receipt: { cache: { upgraded: false, restoreBytes: null } } }), { status: 'fallback', evidence: [], reason: 'cache-not-upgraded' });
  // a hit with no receipt cannot be attributed
  assert.deepEqual(deriveReuse({ ...base, receipt: null }), { status: 'unproven', evidence: [], reason: 'no-receipt' });
  assert.equal(deriveReuse({ ...base, receipt: { volume: { restored: true } } }).reason, 'receipt-without-cache-upgrade');
  // a miss is a fallback whatever the receipt says
  const miss = artifactFor({ backend: 'ci-router-geo-cache', cache: { hit: false, restoreBytes: 0, markerMatch: false } });
  assert.equal(deriveReuse({ ...base, artifact: miss, receipt: { cache: { upgraded: true, restoreBytes: null } } }).reason, 'cache-miss');
  // the receipt alone can carry the proof when the artifact is lost
  assert.deepEqual(deriveReuse({ ...base, artifact: null, receipt: { cache: { upgraded: true, restoreBytes: 777 } } }), { status: 'proven', evidence: ['cache.upgraded', 'restoreBytes>0'], reason: null });
});

test('the geo cache is proven by the shape of its own cache URL, no receipt needed', () => {
  const base = { arm: 'warm', backend: 'ci-router-geo-cache', conclusion: 'success', receipt: null };
  const art = (cache) => artifactFor({ backend: 'ci-router-geo-cache', cache: { hit: true, restoreBytes: 500, markerMatch: true, ours: true, ...cache } });
  assert.deepEqual(deriveReuse({ ...base, artifact: art({}) }), { status: 'proven', evidence: ['cache.url', 'restoreBytes>0', 'marker.slot', 'cache.hit'], reason: null });
  // a URL that is not ours means GitHub's cache served it, whatever else the arm saw
  assert.deepEqual(deriveReuse({ ...base, artifact: art({ ours: false }) }), { status: 'fallback', evidence: [], reason: 'cache-not-ours' });
  // not known is not proven
  assert.deepEqual(deriveReuse({ ...base, artifact: art({ ours: null }) }), { status: 'unproven', evidence: [], reason: 'no-receipt' });
  // a partial proof (ours, but no marker or no hit) is not a proof
  assert.equal(deriveReuse({ ...base, artifact: art({ markerMatch: null }) }).status, 'unproven');
  assert.equal(deriveReuse({ ...base, artifact: art({ hit: null }) }).status, 'unproven');
  assert.equal(deriveReuse({ ...base, artifact: art({ restoreBytes: null }) }).status, 'unproven');
  // a miss is still a fallback with its own reason
  assert.equal(deriveReuse({ ...base, artifact: art({ hit: false, restoreBytes: 0, markerMatch: false }) }).reason, 'cache-miss');
  // the receipt proof keeps working, alone or beside the URL proof
  assert.equal(deriveReuse({ ...base, artifact: art({ ours: null }), receipt: { cache: { upgraded: true, restoreBytes: null } } }).status, 'proven');
  assert.equal(deriveReuse({ ...base, artifact: art({}), receipt: { cache: { upgraded: true, restoreBytes: null } } }).status, 'proven');
  assert.equal(deriveReuse({ ...base, artifact: art({ ours: null }), receipt: { cache: { upgraded: false, restoreBytes: null } } }).reason, 'cache-not-upgraded');
  // a failed job after a recorded non-ours URL is still a fallback; the other backends ignore ours
  assert.equal(deriveReuse({ ...base, conclusion: 'failure', artifact: art({ ours: false }) }).reason, 'cache-not-ours');
  assert.equal(deriveReuse({ arm: 'warm', backend: 'github-actions-cache', conclusion: 'success', receipt: null, artifact: artifactFor({ cache: { hit: true, restoreBytes: 5, markerMatch: true, ours: false } }) }).status, 'proven');
});

test('a geo-cache slot collects with no receipts file, and its cold arm needs no URL proof', () => {
  const id = { backend: 'ci-router-geo-cache', route: 'ci-router-aws-ec2-4vcpu', cohort: 'A1' };
  const coldId = { arm: 'cold', armOrder: 1, backend: null, route: 'ci-router-aws-ec2-4vcpu', cohort: 'A1' };
  const warmArt = artifactFor({ ...id, cacheKey: 'repush-a1-1-ci-router-geo-cache-node-typescript', cache: { hit: true, restoreBytes: 9, markerMatch: true, ours: true } });
  const coldArt = artifactFor({ ...coldId, cacheKey: null, cache: { hit: null, restoreBytes: null, markerMatch: null, ours: null } });
  const r = build([run(100, { identity: coldId }), run(101, { identity: id })], { readArtifact: (p) => (p.includes('-cold-') ? coldArt : warmArt) });
  assert.deepEqual(r.rows.map((x) => [x.arm, x.reuse.status]), [['cold', 'unproven'], ['warm', 'proven']]);
  assert.deepEqual(r.checks.filter((c) => !/^slot-/.test(c.check)), []);
});

test('volume, pool, fork and snapshot mechanisms are proven by their receipt block only', () => {
  const d = (backend, receipt) => deriveReuse({ arm: 'warm', backend, conclusion: 'success', artifact: null, receipt });
  assert.deepEqual(d('ci-router-sticky-volume', { volume: { restored: true } }), { status: 'proven', evidence: ['receipt.volume.restored'], reason: null });
  assert.deepEqual(d('ci-router-sticky-volume', { volume: { restored: false } }), { status: 'fallback', evidence: [], reason: 'volume-not-restored' });
  assert.deepEqual(d('ci-router-sticky-volume', { volume: { restored: null } }), { status: 'unproven', evidence: [], reason: 'receipt-without-volume' });
  assert.deepEqual(d('ci-router-sticky-volume', null), { status: 'unproven', evidence: [], reason: 'no-receipt' });
  assert.deepEqual(d('ci-router-stopped-pool', { pool: { claimId: 'claim-1' } }), { status: 'proven', evidence: ['pool.claim'], reason: null });
  assert.deepEqual(d('ci-router-stopped-pool', { pool: { claimId: null } }), { status: 'fallback', evidence: [], reason: 'no-pool-claim' });
  assert.deepEqual(d('ci-router-fork-warm', { fork: { parentId: 'parent-1' } }), { status: 'proven', evidence: ['fork.parent'], reason: null });
  assert.deepEqual(d('ci-router-fork-warm', { fork: { parentId: null } }), { status: 'fallback', evidence: [], reason: 'no-fork-parent' });
  assert.deepEqual(d('ci-router-snapshot-resume', { snapshot: { resumed: true } }), { status: 'proven', evidence: ['snapshot.resumed'], reason: null });
  assert.deepEqual(d('ci-router-snapshot-resume', { snapshot: { resumed: false } }), { status: 'fallback', evidence: [], reason: 'snapshot-not-resumed' });
});

// ---- receipts

test('parseReceipts keeps known fields only and ignores what it cannot trust', () => {
  const map = parseReceipts({
    receipts: [
      { runId: 11, volume: { restored: true, secret: 'x' }, cache: { upgraded: true, restoreBytes: 5 }, pool: { claimId: 'c-1' }, fork: { parentId: 'p-1' }, snapshot: { resumed: true }, extra: 'drop' },
      { runId: 12, cache: { upgraded: 'yes', restoreBytes: -5 } },
      { runId: 'x' },
      { runId: 13, pool: { claimId: 'a\nb' } },
      { runId: 14 },
      { runId: 14 },
      'junk',
      null,
    ],
  });
  assert.deepEqual(map.get(11), { volume: { restored: true }, cache: { upgraded: true, restoreBytes: 5 }, pool: { claimId: 'c-1' }, fork: { parentId: 'p-1' }, snapshot: { resumed: true }, rebound: null, createAttempted: null });
  assert.deepEqual(map.get(12), { volume: null, cache: { upgraded: null, restoreBytes: null }, pool: null, fork: null, snapshot: null, rebound: null, createAttempted: null });
  assert.deepEqual(map.get(13).pool, { claimId: null });
  assert.equal(map.has(14), false, 'a run id that appears twice is ambiguous');
  assert.equal(map.size, 3);
  assert.equal(parseReceipts([{ runId: 5, volume: { restored: false } }]).get(5).volume.restored, false);
  assert.deepEqual([parseReceipts([{ runId: 6, rebound: true, createAttempted: false }]).get(6)].map((r) => [r.rebound, r.createAttempted]), [[true, false]]);
  assert.equal(parseReceipts('nope').size, 0);
  assert.equal(parseReceipts(null).size, 0);
});

// ---- the artifact

function artifactDir() {
  const dir = mkdtempSync(join(tmpdir(), 'repush-art-'));
  return dir;
}

test('readRepushArtifact parses against the schema and drops everything else', () => {
  const dir = artifactDir();
  const write = (name, content) => {
    writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
    return join(dir, name);
  };
  const good = readRepushArtifact(write('a.json', { ...artifactFor(), evil: '$(id)', timings: { ...artifactFor().timings, extra: 1 } }));
  assert.equal(good.slotId, 'a1-1');
  assert.deepEqual(Object.keys(good.timings).sort(), ['editSeconds', 'restoreSeconds', 'saveSeconds', 'setupSeconds', 'workSeconds']);
  assert.equal(good.evil, undefined);
  assert.deepEqual(good.cache, { hit: true, restoreBytes: 123456, markerMatch: true, ours: null });
  assert.equal(readRepushArtifact(write('ours.json', artifactFor({ cache: { hit: true, restoreBytes: 1, markerMatch: true, ours: true } }))).cache.ours, true);
  assert.equal(readRepushArtifact(write('ours2.json', artifactFor({ cache: { hit: true, restoreBytes: 1, markerMatch: true, ours: 'yes' } }))).cache.ours, null);
  assert.equal(good.coldDisabledBy, null);
  assert.equal(readRepushArtifact(write('cold.json', { ...artifactFor({ arm: 'cold', backend: null, cacheKey: null }), coldDisabledBy: 'volumes-repo-unlisted' })).coldDisabledBy, 'volumes-repo-unlisted');
  assert.equal(readRepushArtifact(write('cold2.json', { ...artifactFor({ arm: 'cold', backend: null, cacheKey: null }), coldDisabledBy: '../x' })).coldDisabledBy, null);
  for (const [name, content] of [
    ['wrong-schema.json', { ...artifactFor(), schema: 'other' }],
    ['array.json', []],
    ['text.json', 'not json'],
    ['bad-slot.json', { ...artifactFor(), slotId: '../x' }],
    ['bad-arm.json', { ...artifactFor(), arm: 'hot' }],
    ['huge.json', ' '.repeat(20000)],
  ]) {
    assert.equal(readRepushArtifact(write(name, content)), null, name);
  }
  const bad = readRepushArtifact(write('values.json', { ...artifactFor(), timings: { restoreSeconds: -1, setupSeconds: 'x', editSeconds: null, workSeconds: 1e12, saveSeconds: Number.NaN }, cache: { hit: 'true', restoreBytes: 1.5, markerMatch: 1 } }));
  assert.deepEqual(bad.timings, { restoreSeconds: null, setupSeconds: null, editSeconds: null, workSeconds: null, saveSeconds: null });
  assert.deepEqual(bad.cache, { hit: null, restoreBytes: null, markerMatch: null, ours: null });
  assert.equal(readRepushArtifact(join(dir, 'missing.json')), null);
  symlinkSync('/etc/passwd', join(dir, 'link.json'));
  assert.equal(readRepushArtifact(join(dir, 'link.json')), null);
});

// ---- rows

test('a measured warm job becomes one repush row with the agreed contract fields', () => {
  const { rows, checks } = build([run(101)], { readArtifact: () => artifactFor() });
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.deepEqual(
    { scenario: r.scenario, cohort: r.cohort, slotId: r.slotId, arm: r.arm, armOrder: r.armOrder, editId: r.editId, cacheMode: r.cacheMode, cacheBackend: r.cacheBackend, route: r.route, workload: r.workload, rep: r.rep },
    { scenario: 'repush', cohort: 'A1', slotId: 'a1-1', arm: 'warm', armOrder: 2, editId: 'edit-1', cacheMode: 'warm', cacheBackend: 'github-actions-cache', route: 'github-hosted-4vcpu', workload: 'node-typescript', rep: 1 },
  );
  assert.equal(r.suite, '0.2.0');
  assert.equal(r.runId, 101);
  assert.equal(r.attempt, 1);
  assert.equal(r.runUrl, 'https://github.com/ci-router/benchmark/actions/runs/101/attempts/1');
  assert.equal(r.runRef, undefined);
  assert.equal(r.conclusion, 'success');
  assert.equal(r.fullSeconds, 300);
  assert.equal(r.waitSeconds, 5);
  assert.equal(r.setupSeconds, 60);
  assert.equal(r.workSeconds, 210);
  assert.equal(r.restoreSeconds, 5);
  assert.equal(r.restoreBytes, 123456);
  assert.equal(r.saveSeconds, null);
  assert.equal(r.costUsd, null);
  assert.equal(r.jobId, 1010);
  assert.equal(r.headSha, 'a'.repeat(40));
  assert.deepEqual(r.reuse, { status: 'proven', evidence: ['cache.hit', 'restoreBytes>0', 'marker.slot'], reason: null });
  assert.deepEqual(checks.filter((c) => c.check !== 'slot-missing-cold'), []);
});

test('a cold arm has cacheMode cold, no backend, unproven reuse and no restore figures', () => {
  const cold = run(100, { identity: { arm: 'cold', armOrder: 1, backend: null } });
  const { rows } = build([cold], { readArtifact: () => artifactFor({ arm: 'cold', armOrder: 1, backend: null, cacheKey: null, cache: { hit: null, restoreBytes: null, markerMatch: null }, timings: { restoreSeconds: null, setupSeconds: 61, editSeconds: 0.1, workSeconds: 211, saveSeconds: null } }) });
  const r = rows[0];
  assert.equal(r.arm, 'cold');
  assert.equal(r.cacheMode, 'cold');
  assert.equal(r.cacheBackend, null);
  assert.deepEqual(r.reuse, { status: 'unproven', evidence: [], reason: null });
  assert.equal(r.restoreSeconds, null);
  assert.equal(r.restoreBytes, null);
  assert.equal(r.saveSeconds, null);
});

test('a routed run from a private repository carries the redacted-run evidence, not a run link', () => {
  const priv = ctx({ repo: 'ci-router/benchmark-internal', visibility: 'private', readArtifact: () => artifactFor() });
  const r = run(101, { run: { head_repository: { full_name: 'ci-router/benchmark-internal' } } });
  const { rows } = buildRepushRows([r], priv);
  assert.equal(rows[0].runUrl, null);
  assert.deepEqual(rows[0].runRef, { actionsRepository: 'ci-router/benchmark-internal', visibility: 'private', evidence: 'redacted-run' });
  assert.equal(rows[0].population, 'INTERNAL');
  assert.equal(rows[0].runId, 101);
});

test('timings the API lacks come from the artifact, and an unknown stays null, never 0', () => {
  const j = job(101, {}, [step('validate', '2026-12-09T10:00:05Z', '2026-12-09T10:00:06Z')]);
  const { rows } = build([run(101, { jobs: [j] })], { readArtifact: () => artifactFor({ timings: { restoreSeconds: 5.2, setupSeconds: 0, editSeconds: null, workSeconds: null, saveSeconds: null } }) });
  const r = rows[0];
  assert.equal(r.restoreSeconds, 5.2);
  assert.equal(r.setupSeconds, null);
  assert.equal(r.workSeconds, null);
  assert.equal(r.saveSeconds, null);
  const none = build([run(101, { jobs: [j] })], {}).rows[0];
  for (const k of ['restoreSeconds', 'setupSeconds', 'workSeconds', 'saveSeconds', 'restoreBytes']) assert.equal(none[k], null, k);
  assert.deepEqual(none.reuse, { status: 'unproven', evidence: [], reason: 'no-artifact' });
});

test('the post step of a mounted disk is the save time', () => {
  const steps = [
    step('mount sticky disk', '2026-12-09T10:00:07Z', '2026-12-09T10:00:10Z'),
    step('restore cache', null, null, 'skipped'),
    step('setup', '2026-12-09T10:00:12Z', '2026-12-09T10:01:12Z'),
    step('work', '2026-12-09T10:01:13Z', '2026-12-09T10:04:43Z'),
    step('Post mount sticky disk', '2026-12-09T10:04:50Z', '2026-12-09T10:04:57Z'),
  ];
  const id = { backend: 'blacksmith-sticky-disk' };
  const { rows } = build([run(101, { identity: id, jobs: [job(101, id, steps)] })], { readArtifact: () => artifactFor({ backend: 'blacksmith-sticky-disk', cache: { hit: null, restoreBytes: 500, markerMatch: true } }) });
  assert.equal(rows[0].restoreSeconds, 3);
  assert.equal(rows[0].saveSeconds, 7);
  assert.equal(rows[0].reuse.status, 'proven');
});

test('a failed, cancelled or skipped job still gives a row; an unfinished one is counted in the checks', () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped']) {
    const { rows } = build([run(101, { jobs: [job(101, { api: { conclusion } })] })], { readArtifact: () => null });
    assert.equal(rows.length, 1, conclusion);
    assert.equal(rows[0].conclusion, conclusion);
    assert.equal(rows[0].reuse.status, 'unproven');
  }
  const unfinished = build([run(101, { jobs: [job(101, { api: { status: 'in_progress', conclusion: null, completed_at: null } })] })], {});
  assert.equal(unfinished.rows.length, 0);
  assert.ok(unfinished.checks.some((c) => c.check === 'unfinished-job' && c.runId === 101));
});

test('a row with no artifact takes its workload from the other arm of the slot, flagged, and two workloads in one slot are flagged', () => {
  const coldId = { arm: 'cold', armOrder: 1, backend: null };
  const cold = () => run(100, { identity: coldId });
  const warmDeps = artifactFor({ workload: 'node-deps', cacheKey: 'repush-a1-1-github-actions-cache-node-deps' });
  const onlyWarm = build([cold(), run(101)], { readArtifact: (p) => (p.includes('-warm-') ? warmDeps : null) });
  assert.deepEqual(onlyWarm.rows.map((r) => r.workload), ['node-deps', 'node-deps']);
  assert.ok(onlyWarm.checks.some((c) => c.check === 'slot-workload-inferred' && c.runId === 100));
  const none = build([cold(), run(101)], { readArtifact: () => null });
  assert.deepEqual(none.rows.map((r) => r.workload), [null, null]);
  assert.ok(none.checks.some((c) => c.check === 'slot-workload-unknown'));
  const coldTs = artifactFor({ ...coldId, cacheKey: null, cache: { hit: null, restoreBytes: null, markerMatch: null, ours: null } });
  const mixed = build([cold(), run(101)], { readArtifact: (p) => (p.includes('-warm-') ? warmDeps : coldTs) });
  assert.ok(mixed.checks.some((c) => c.check === 'slot-workload-mismatch'));
});

test('an arm whose receipt says it ran on a runner booted for another job is flagged, and kept as a row', () => {
  const crossed = build([run(101)], { receipts: new Map([[101, { volume: null, cache: null, pool: null, fork: null, snapshot: null, rebound: true, createAttempted: true }]]) });
  assert.equal(crossed.rows.length, 1);
  assert.ok(crossed.checks.some((c) => c.check === 'arm-runner-rebound' && c.runId === 101));
  const noVm = build([run(101)], { receipts: new Map([[101, { volume: null, cache: null, pool: null, fork: null, snapshot: null, rebound: null, createAttempted: false }]]) });
  assert.ok(noVm.checks.some((c) => c.check === 'arm-runner-rebound'));
  const own = build([run(101)], { receipts: new Map([[101, { volume: null, cache: null, pool: null, fork: null, snapshot: null, rebound: false, createAttempted: true }]]) });
  assert.ok(!own.checks.some((c) => c.check === 'arm-runner-rebound'));
});

test('a warm arm that fell back is a row with status fallback and its reason, never dropped', () => {
  const miss = artifactFor({ cache: { hit: false, restoreBytes: 0, markerMatch: false } });
  const { rows } = build([run(101)], { readArtifact: () => miss });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].reuse, { status: 'fallback', evidence: [], reason: 'cache-miss' });
  assert.equal(rows[0].restoreBytes, null);
});

test('routed receipts map to reuse evidence by run id', () => {
  const id = { backend: 'ci-router-sticky-volume', route: 'ci-router-aws-ec2-4vcpu', cohort: 'B1' };
  const r = run(101, { identity: id });
  const receipts = parseReceipts({ receipts: [{ runId: 101, volume: { restored: true } }] });
  const { rows } = build([r], { receipts, readArtifact: () => null });
  assert.deepEqual(rows[0].reuse, { status: 'proven', evidence: ['receipt.volume.restored'], reason: null });
});

test('a run that is not this repository\'s re-push workflow on main, started by a dispatch, is refused', () => {
  const cases = {
    'another workflow': { path: '.github/workflows/benchmark.yml' },
    'a path with a ref': { path: '.github/workflows/repush.yml@refs/heads/x' },
    'a branch': { head_branch: 'feature' },
    'a push': { event: 'push' },
    'a fork': { head_repository: { full_name: 'someone/benchmark' } },
    'another id': { id: 999 },
    'a title that is not the job identity': { display_title: jobName(identity({ slotId: 'other-slot' })) },
  };
  for (const [what, change] of Object.entries(cases)) {
    const warns = [];
    const { rows, checks } = build([run(101, { run: change })], { warn: (m) => warns.push(m) });
    assert.equal(rows.length, 0, what);
    assert.ok(checks.some((c) => c.check === 'refused-run'), what);
    assert.ok(warns.length > 0, what);
  }
});

test('jobs whose names are not re-push names, prime jobs and hostile names make no row', () => {
  const prime = job(101, { phase: 'prime' });
  const hostile = { ...job(101), name: 'repush measure A1 a1-1 warm 2 github-actions-cache edit-1 ../../etc' };
  const other = { ...job(101), name: 'run github-hosted-4vcpu node-typescript 1' };
  const { rows } = build([run(101, { jobs: [prime, hostile, other] })], {});
  assert.equal(rows.length, 0);
});

test('an artifact that describes another arm is not trusted', () => {
  const warns = [];
  const { rows, checks } = build([run(101)], { readArtifact: () => artifactFor({ slotId: 'someone-elses-slot' }), warn: (m) => warns.push(m) });
  assert.equal(rows[0].reuse.reason, 'no-artifact');
  assert.equal(rows[0].restoreBytes, null);
  assert.ok(checks.some((c) => c.check === 'artifact-identity-mismatch'));
});

test('cold-vs-warm verification: a cold arm that ran a cache step or carries a cache key is flagged', () => {
  const coldId = { arm: 'cold', armOrder: 1, backend: null };
  const ranStep = job(100, coldId, [step('restore cache', '2026-12-09T10:00:07Z', '2026-12-09T10:00:12Z'), step('setup', '2026-12-09T10:00:12Z', '2026-12-09T10:01:12Z'), step('work', '2026-12-09T10:01:13Z', '2026-12-09T10:04:43Z')]);
  const a = build([run(100, { identity: coldId, jobs: [ranStep] })], { readArtifact: () => null });
  assert.ok(a.checks.some((c) => c.check === 'cold-arm-ran-cache-step' && c.runId === 100));
  assert.equal(a.rows.length, 1, 'the row is kept');
  const keyed = build([run(100, { identity: coldId })], { readArtifact: () => artifactFor({ arm: 'cold', armOrder: 1, backend: null, cacheKey: 'repush-a1-1-x-node-typescript' }) });
  assert.ok(keyed.checks.some((c) => c.check === 'cold-arm-has-cache-key'));
  const clean = build([run(100, { identity: coldId })], { readArtifact: () => artifactFor({ arm: 'cold', armOrder: 1, backend: null, cacheKey: null }) });
  assert.ok(!clean.checks.some((c) => /^cold-arm/.test(c.check)));
});

test('cold-vs-warm verification: a warm cache key must carry the slot id', () => {
  const { checks } = build([run(101)], { readArtifact: () => artifactFor({ cacheKey: 'repush-another-slot-github-actions-cache-node-typescript' }) });
  assert.ok(checks.some((c) => c.check === 'cache-key-not-slot-unique'));
  const ok = build([run(101)], { readArtifact: () => artifactFor() });
  assert.ok(!ok.checks.some((c) => c.check === 'cache-key-not-slot-unique'));
});

test('slot checks: a slot needs a cold and a warm arm, one edit, one arm of each order, in the declared start order', () => {
  const cold = (extra = {}) => run(100, { identity: { arm: 'cold', armOrder: 1, backend: null }, jobs: [job(100, { arm: 'cold', armOrder: 1, backend: null, ...extra })] });
  const warm = run(101);
  const coldArtifact = artifactFor({ arm: 'cold', armOrder: 1, backend: null, cacheKey: null, cache: { hit: null, restoreBytes: null, markerMatch: null, ours: null } });
  const clean = build([cold(), warm], { readArtifact: (p) => (p.includes('-warm-') ? artifactFor() : coldArtifact) });
  assert.deepEqual(clean.checks.filter((c) => c.check.startsWith('slot-')), []);
  assert.ok(build([warm], {}).checks.some((c) => c.check === 'slot-missing-cold'));
  assert.ok(build([cold()], {}).checks.some((c) => c.check === 'slot-missing-warm'));
  const otherEdit = run(100, { identity: { arm: 'cold', armOrder: 1, backend: null, editId: 'edit-2' } });
  assert.ok(build([otherEdit, warm], {}).checks.some((c) => c.check === 'slot-edit-mismatch'));
  // the warm arm (order 2) actually started before the cold arm (order 1)
  const early = run(101, { jobs: [{ ...job(101), started_at: '2026-12-09T09:59:00Z', created_at: '2026-12-09T09:58:00Z' }] });
  assert.ok(build([cold(), early], {}).checks.some((c) => c.check === 'slot-order-mismatch'));
  const dup = run(102);
  assert.ok(build([cold(), warm, dup], {}).checks.some((c) => c.check === 'slot-duplicate-arm'));
});

test('a direct provider feature outside cohort A1 is flagged', () => {
  const r = run(101, { identity: { cohort: 'B1' } });
  assert.ok(build([r], {}).checks.some((c) => c.check === 'direct-backend-outside-a1'));
});

test('rows are sorted by slot and arm order', () => {
  const rows = build([run(101), run(100, { identity: { arm: 'cold', armOrder: 1, backend: null } })], {}).rows;
  assert.deepEqual(rows.map((r) => r.armOrder), [1, 2]);
});

// ---- the CLI

test('the CLI refuses without a token and without runs, and never prints the token', () => {
  const env = { PATH: process.env.PATH, GITHUB_API_URL: 'https://127.0.0.1:1' };
  const noRuns = spawnSync(process.execPath, [script, '--artifacts', '/tmp', '--out', mkdtempSync(join(tmpdir(), 'o-'))], { env: { ...env, GITHUB_TOKEN: 't' }, encoding: 'utf8' });
  assert.notEqual(noRuns.status, 0);
  assert.match(noRuns.stderr, /--runs/);
  const noToken = spawnSync(process.execPath, [script, '--runs', '1', '--artifacts', '/tmp', '--out', mkdtempSync(join(tmpdir(), 'o-'))], { env, encoding: 'utf8' });
  assert.notEqual(noToken.status, 0);
  assert.match(noToken.stderr, /GITHUB_TOKEN/);
  const token = 'ghp_SECRETSECRETSECRETSECRET1234567890';
  const out = mkdtempSync(join(tmpdir(), 'o-'));
  const r = spawnSync(process.execPath, [script, '--runs', '1', '--artifacts', '/tmp', '--out', out], { env: { ...env, GITHUB_TOKEN: token }, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.ok(!r.stdout.includes(token) && !r.stderr.includes(token));
  assert.deepEqual(readdirSync(out), []);
});

test('the CLI rejects malformed run ids and unknown visibility', () => {
  const env = { PATH: process.env.PATH, GITHUB_TOKEN: 't', GITHUB_API_URL: 'https://127.0.0.1:1' };
  for (const args of [['--runs', '1,abc'], ['--runs', '1; id'], ['--runs', '0'], ['--runs', '1', '--visibility', 'secret']]) {
    const r = spawnSync(process.execPath, [script, ...args, '--artifacts', '/tmp', '--out', mkdtempSync(join(tmpdir(), 'o-'))], { env, encoding: 'utf8' });
    assert.notEqual(r.status, 0, args.join(' '));
  }
});

// ---- end to end

test('the artifact the in-job scripts write is the artifact the collector reads', () => {
  const record = join(dirname(script), 'repush-record.sh');
  const out = mkdtempSync(join(tmpdir(), 'e2e-'));
  writeFileSync(join(out, 'probe.json'), '{"restoreBytes":4096,"markerMatch":true}\n');
  const env = { PATH: process.env.PATH, PHASE: 'measure', COHORT: 'A1', SLOT_ID: 'a1-1', ARM: 'warm', ARM_ORDER: '2', BACKEND: 'blacksmith-sticky-disk', EDIT_ID: 'edit-1', ROUTE: 'blacksmith-hosted-4vcpu', WORKLOAD: 'node-typescript', REPUSH_OUT: out, CACHE_HIT: '' };
  assert.equal(spawnSync('bash', [record, 'finish'], { env, encoding: 'utf8' }).status, 0);
  const a = readRepushArtifact(join(out, 'repush.json'));
  assert.ok(a);
  assert.equal(a.backend, 'blacksmith-sticky-disk');
  assert.deepEqual(a.cache, { hit: null, restoreBytes: 4096, markerMatch: true, ours: null });
  assert.equal(a.cacheKey, 'repush-a1-1-node-typescript');
});

test('main collects public runs into results/<suite>/<run>-<attempt>.jsonl and the checks beside, not under results', async () => {
  const { main } = await import('./repush-collect.mjs');
  const arts = mkdtempSync(join(tmpdir(), 'arts-'));
  const out = mkdtempSync(join(tmpdir(), 'out-'));
  const coldId = { arm: 'cold', armOrder: 1, backend: null };
  const dirOf = (runId, i) => join(arts, String(runId), `repush-a1-1-${i.arm}-${i.armOrder}`);
  mkdirSync(dirOf(100, { arm: 'cold', armOrder: 1 }), { recursive: true });
  mkdirSync(dirOf(101, { arm: 'warm', armOrder: 2 }), { recursive: true });
  writeFileSync(join(dirOf(100, { arm: 'cold', armOrder: 1 }), 'repush.json'), JSON.stringify(artifactFor({ arm: 'cold', armOrder: 1, backend: null, cacheKey: null, cache: { hit: null, restoreBytes: null, markerMatch: null } })));
  writeFileSync(join(dirOf(101, { arm: 'warm', armOrder: 2 }), 'repush.json'), JSON.stringify(artifactFor()));
  const receipts = join(arts, 'receipts.json');
  writeFileSync(receipts, JSON.stringify({ receipts: [{ runId: 101, cache: { upgraded: true, restoreBytes: 1 } }] }));
  const fixtures = { 100: run(100, { identity: coldId }), 101: run(101) };
  const seen = [];
  const fetchFn = async (url) => {
    seen.push(url);
    const u = new URL(url);
    if (u.pathname === '/repos/ci-router/benchmark') return { ok: true, status: 200, json: async () => ({ full_name: 'ci-router/benchmark', private: false }) };
    const m = /\/actions\/runs\/(\d+)(\/attempts\/1\/jobs)?$/.exec(u.pathname);
    const f = fixtures[m[1]];
    return { ok: true, status: 200, json: async () => (m[2] ? { total_count: f.jobs.length, jobs: f.jobs } : f.run) };
  };
  await main(['--runs', '100,101', '--artifacts', arts, '--out', out, '--receipts', receipts], { GITHUB_TOKEN: 'tok', GITHUB_API_URL: 'https://api.github.com' }, { fetchFn });
  const dir = join(out, 'results', '0.2.0');
  assert.deepEqual(readdirSync(dir).sort(), ['100-1.jsonl', '101-1.jsonl']);
  assert.deepEqual(readdirSync(out).sort(), ['repush-checks.json', 'results']);
  const rows = ['100-1.jsonl', '101-1.jsonl'].map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8').trim()));
  assert.deepEqual(rows.map((r) => [r.arm, r.armOrder, r.reuse.status]), [['cold', 1, 'unproven'], ['warm', 2, 'proven']]);
  const checks = JSON.parse(readFileSync(join(out, 'repush-checks.json'), 'utf8'));
  assert.deepEqual(checks.checks, []);
  assert.deepEqual(checks.runs, [100, 101]);
  assert.ok(seen.every((u) => u.startsWith('https://api.github.com/repos/ci-router/benchmark')));
  assert.ok(!JSON.stringify(checks).includes('tok'));
});

test('main takes the visibility from the repository: a private repository without the flag still goes to internal/, a wrong flag is refused', async () => {
  const { main } = await import('./repush-collect.mjs');
  const arts = mkdtempSync(join(tmpdir(), 'arts-'));
  const out = mkdtempSync(join(tmpdir(), 'out-'));
  const priv = { run: { head_repository: { full_name: 'ci-router/benchmark-internal' } } };
  const fixtures = { 100: run(100, { identity: { arm: 'cold', armOrder: 1, backend: null }, ...priv }), 101: run(101, priv) };
  const fetchFn = async (url) => {
    if (new URL(url).pathname === '/repos/ci-router/benchmark-internal') return { ok: true, status: 200, json: async () => ({ full_name: 'ci-router/benchmark-internal', private: true }) };
    const m = /\/actions\/runs\/(\d+)(\/attempts\/1\/jobs)?$/.exec(new URL(url).pathname);
    const f = fixtures[m[1]];
    return { ok: true, status: 200, json: async () => (m[2] ? { total_count: f.jobs.length, jobs: f.jobs } : f.run) };
  };
  await main(['--runs', '100,101', '--artifacts', arts, '--out', out, '--repo', 'ci-router/benchmark-internal'], { GITHUB_TOKEN: 'tok' }, { fetchFn });
  await assert.rejects(() => main(['--runs', '100,101', '--artifacts', arts, '--out', mkdtempSync(join(tmpdir(), 'out-')), '--repo', 'ci-router/benchmark-internal', '--visibility', 'public'], { GITHUB_TOKEN: 'tok' }, { fetchFn }), /mismatch/);
  assert.deepEqual(readdirSync(out).sort(), ['internal', 'repush-checks.json']);
  const rows = readFileSync(join(out, 'internal', '0.2.0', 'repush.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.runId, r.runUrl, r.runRef.evidence]), [[100, null, 'redacted-run'], [101, null, 'redacted-run']]);
});

test('reuse reasons and evidence are fixed short tokens: no digit runs, no slashes, no hashes', () => {
  const cache = [null, { hit: false, restoreBytes: 0, markerMatch: false }, { hit: true, restoreBytes: 9, markerMatch: true }, { hit: null, restoreBytes: null, markerMatch: null }, { hit: true, restoreBytes: 9, markerMatch: true, ours: true }, { hit: true, restoreBytes: 9, markerMatch: true, ours: false }];
  const receipts = [null, { volume: { restored: false }, cache: { upgraded: false, restoreBytes: 5 }, pool: { claimId: null }, fork: { parentId: null }, snapshot: { resumed: false } }, { volume: { restored: true }, cache: { upgraded: true, restoreBytes: 5 }, pool: { claimId: 'x' }, fork: { parentId: 'y' }, snapshot: { resumed: true } }];
  for (const backend of ['ci-router-geo-cache', 'ci-router-sticky-volume', 'ci-router-fork-warm', 'ci-router-stopped-pool', 'ci-router-snapshot-resume', 'github-actions-cache', 'depot-cache', 'blacksmith-sticky-disk', 'namespace-cache-volume']) {
    for (const c of cache) for (const receipt of receipts) for (const conclusion of ['success', 'failure', null]) {
      const r = deriveReuse({ arm: 'warm', backend, conclusion, artifact: c ? artifactFor({ cache: c }) : null, receipt });
      for (const t of [...r.evidence, ...(r.reason ? [r.reason] : [])]) {
        assert.match(t, /^[a-z][A-Za-z0-9.>-]{1,40}$/, t);
        assert.doesNotMatch(t, /[0-9]{4,}/);
      }
    }
  }
});

test('the recorded cache key must be the one the backend really uses', () => {
  const key = (backend, cacheKey) => build([run(101, { identity: { backend } })], { readArtifact: () => artifactFor({ backend, cacheKey }) }).checks.some((c) => c.check === 'cache-key-mismatch');
  assert.equal(key('github-actions-cache', 'repush-a1-1-github-actions-cache-node-typescript'), false);
  assert.equal(key('blacksmith-sticky-disk', 'repush-a1-1-node-typescript'), false);
  assert.equal(key('namespace-cache-volume', null), false);
  assert.equal(key('blacksmith-sticky-disk', 'repush-a1-1-blacksmith-sticky-disk-node-typescript'), true);
  assert.equal(key('namespace-cache-volume', 'repush-a1-1-namespace-cache-volume-node-typescript'), true);
  assert.equal(key('github-actions-cache', 'repush-a1-1-node-typescript'), true);
});

test('only attempt 1 is collected, and always as attempt 1', () => {
  const afterRerun = build([run(101, { run: { run_attempt: 2 } })], {});
  assert.equal(afterRerun.rows.length, 1);
  assert.equal(afterRerun.rows[0].attempt, 1);
  assert.equal(afterRerun.rows[0].runUrl, 'https://github.com/ci-router/benchmark/actions/runs/101/attempts/1');
  const later = build([run(101, { jobs: [{ ...job(101), run_attempt: 2 }] })], {});
  assert.equal(later.rows.length, 0);
  assert.ok(later.checks.some((c) => c.check === 'refused-run' && /attempt 1/.test(c.detail)));
});

const routerSlot = (coldArtifact, coldReceipt = { volume: { restored: false } }, backend = 'ci-router-sticky-volume', warmReceipt = { volume: { restored: true } }) => {
  const coldId = { cohort: 'B1', arm: 'cold', armOrder: 1, backend: null, route: 'ci-router-aws-ec2-4vcpu' };
  const warmId = { cohort: 'B1', backend, route: 'ci-router-aws-ec2-4vcpu' };
  const cold = { ...artifactFor({ cohort: 'B1', arm: 'cold', armOrder: 1, backend: null, cacheKey: null, route: 'ci-router-aws-ec2-4vcpu', cache: { hit: null, restoreBytes: null, markerMatch: null } }), ...coldArtifact };
  const list = [{ runId: 101, ...warmReceipt }];
  if (coldReceipt) list.push({ runId: 100, ...coldReceipt });
  return build([run(100, { identity: coldId }), run(101, { identity: warmId })], {
    readArtifact: (path) => (path.includes('-cold-') ? cold : null),
    receipts: parseReceipts({ receipts: list }),
  });
};
const flagged = (r) => r.checks.filter((c) => c.check === 'cold-disable-unproven');

test('a slot of a router-side mechanism records its cold-disable control, and is flagged without a matching one', () => {
  const ok = routerSlot({ coldDisabledBy: 'volumes-repo-unlisted' });
  assert.deepEqual(ok.controls, [{ slotId: 'a1-1', coldDisabledBy: 'volumes-repo-unlisted' }]);
  assert.deepEqual(flagged(ok), []);
  for (const bad of [{ coldDisabledBy: null }, { coldDisabledBy: 'pool-flag-off' }]) {
    const r = routerSlot(bad);
    assert.ok(flagged(r).some((c) => c.slotId === 'a1-1'), JSON.stringify(bad));
    assert.equal(r.rows.length, 2, 'the rows are kept');
  }
  const cacheOnly = build([run(100, { identity: { arm: 'cold', armOrder: 1, backend: null } }), run(101)], {});
  assert.ok(!cacheOnly.checks.some((c) => c.check === 'cold-disable-unproven'));
});

test('the cold run\'s own receipt must show the mechanism off: a receipt that shows it on, or none, does not pass', () => {
  const control = { coldDisabledBy: 'volumes-repo-unlisted' };
  // the cold job restored a volume although its artifact claims the control
  assert.deepEqual(flagged(routerSlot(control, { volume: { restored: true } })).map((c) => c.detail), ['cold-receipt-shows-mechanism-on']);
  // no receipt for the cold run
  assert.deepEqual(flagged(routerSlot(control, null)).map((c) => c.detail), ['cold-receipt-missing']);
  // a receipt without the mechanism's block, or with a block that says nothing
  assert.deepEqual(flagged(routerSlot(control, { cache: { upgraded: false, restoreBytes: null } })).map((c) => c.detail), ['cold-receipt-missing']);
  assert.deepEqual(flagged(routerSlot(control, { volume: { restored: null } })).map((c) => c.detail), ['cold-receipt-missing']);
  assert.deepEqual(flagged(routerSlot(control, { volume: { restored: false } })), []);
  // the other mechanisms read the same way: an id on the cold run is the mechanism on, no id is off
  const cases = [
    ['ci-router-stopped-pool', 'pool-flag-off', { pool: { claimId: 'c-1' } }, { pool: { claimId: null } }, { pool: { claimId: 'c-2' } }],
    ['ci-router-fork-warm', 'fork-flag-off', { fork: { parentId: 'p-1' } }, { fork: { parentId: null } }, { fork: { parentId: 'p-2' } }],
    ['ci-router-snapshot-resume', 'image-stock', { snapshot: { resumed: true } }, { snapshot: { resumed: false } }, { snapshot: { resumed: true } }],
  ];
  for (const [backend, ctl, on, off, warm] of cases) {
    assert.equal(flagged(routerSlot({ coldDisabledBy: ctl }, on, backend, warm)).length, 1, `${backend} on`);
    assert.equal(flagged(routerSlot({ coldDisabledBy: ctl }, off, backend, warm)).length, 0, `${backend} off`);
    assert.equal(flagged(routerSlot({ coldDisabledBy: ctl }, null, backend, warm)).length, 1, `${backend} none`);
  }
});

// ---- abandoned slots

test('parseAbandoned reads the driver\'s markers and ignores anything else', () => {
  const marker = { schema: 'repush-slot-abandoned-v1', slotId: 'a1-1', cohort: 'A1', planned: 2, dispatched: [{ phase: 'measure', arm: 'cold', armOrder: 1, runId: 100 }], reason: 'one-minute-window' };
  assert.deepEqual(parseAbandoned(marker), [{ slotId: 'a1-1', planned: 2, dispatched: [{ phase: 'measure', arm: 'cold', armOrder: 1, runId: 100 }] }]);
  assert.equal(parseAbandoned([marker, { slotId: '../x' }, 'junk', null]).length, 1);
  assert.deepEqual(parseAbandoned({ schema: 'other' }), []);
  assert.deepEqual(parseAbandoned(null), []);
});

test('an abandoned slot is flagged, and a slot with fewer arms than planned says so, without dropping a row', () => {
  const cold = run(100, { identity: { arm: 'cold', armOrder: 1, backend: null } });
  const abandoned = [{ slotId: 'a1-1', planned: 2, dispatched: [{ phase: 'measure', arm: 'cold', armOrder: 1, runId: 100 }] }];
  const r = build([cold], { abandoned });
  assert.equal(r.rows.length, 1);
  assert.ok(r.checks.some((c) => c.check === 'slot-abandoned' && c.slotId === 'a1-1'));
  assert.ok(r.checks.some((c) => c.check === 'slot-fewer-arms-than-planned' && c.slotId === 'a1-1'));
  const none = build([], { abandoned });
  assert.ok(none.checks.some((c) => c.check === 'slot-abandoned'));
  assert.ok(!build([cold, run(101)], {}).checks.some((c) => c.check === 'slot-abandoned'));
});

test('resolveVisibility takes the API flag, refuses a mismatch and fails closed when it cannot tell', () => {
  assert.equal(resolveVisibility({ explicit: undefined, apiPrivate: true }), 'private');
  assert.equal(resolveVisibility({ explicit: undefined, apiPrivate: false }), 'public');
  assert.equal(resolveVisibility({ explicit: 'private', apiPrivate: true }), 'private');
  assert.equal(resolveVisibility({ explicit: 'public', apiPrivate: false }), 'public');
  assert.throws(() => resolveVisibility({ explicit: 'public', apiPrivate: true }), /mismatch/);
  assert.throws(() => resolveVisibility({ explicit: 'private', apiPrivate: false }), /mismatch/);
  assert.throws(() => resolveVisibility({ explicit: undefined, apiPrivate: null }), /--visibility/);
  assert.equal(resolveVisibility({ explicit: 'private', apiPrivate: null }), 'private');
  assert.throws(() => resolveVisibility({ explicit: 'secret', apiPrivate: true }), /--visibility/);
});
