import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const timing = join(root, 'bench', 'repush-timing.sh');
const record = join(root, 'bench', 'repush-record.sh');
const edit = join(root, 'workloads', 'node-typescript', 'edit.sh');

const sh = (script, args, env = {}, cwd) =>
  spawnSync('bash', [script, ...args], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, encoding: 'utf8' });

const tmp = (p) => mkdtempSync(join(tmpdir(), p));

// ---- repush-timing.sh

test('timing: run records the duration of a command and keeps its exit status', () => {
  const out = tmp('timing-');
  const env = { REPUSH_OUT: out };
  assert.equal(sh(timing, ['run', 'work', '--', 'sleep', '1'], env).status, 0);
  const failed = sh(timing, ['run', 'setup', '--', 'bash', '-c', 'exit 7'], env);
  assert.equal(failed.status, 7);
  const j = JSON.parse(sh(timing, ['json'], env).stdout);
  assert.ok(j.workSeconds >= 1 && j.workSeconds < 4, String(j.workSeconds));
  assert.ok(j.setupSeconds >= 0 && j.setupSeconds < 3, String(j.setupSeconds));
  // a step that did not run is unknown, never 0
  assert.equal(j.restoreSeconds, null);
  assert.equal(j.editSeconds, null);
  assert.equal(j.saveSeconds, null);
});

test('timing: mark start and mark end bracket a step that is not a shell command', () => {
  const out = tmp('timing-');
  const env = { REPUSH_OUT: out };
  assert.equal(sh(timing, ['mark', 'start', 'restore'], env).status, 0);
  spawnSync('sleep', ['1']);
  assert.equal(sh(timing, ['mark', 'end', 'restore'], env).status, 0);
  const j = JSON.parse(sh(timing, ['json'], env).stdout);
  assert.ok(j.restoreSeconds >= 1 && j.restoreSeconds < 4);
  // a start with no end is unknown
  sh(timing, ['mark', 'start', 'save'], env);
  assert.equal(JSON.parse(sh(timing, ['json'], env).stdout).saveSeconds, null);
});

test('timing: only known labels and verbs are accepted', () => {
  const env = { REPUSH_OUT: tmp('timing-') };
  for (const args of [['mark', 'start', 'Work'], ['mark', 'start', '../x'], ['mark', 'middle', 'work'], ['run', 'work', 'sleep', '1'], ['nope'], []]) {
    assert.notEqual(sh(timing, args, env).status, 0, JSON.stringify(args));
  }
});

// ---- repush-record.sh

const identity = { COLD_DISABLED_BY: '', PHASE: 'measure', COHORT: 'A1', SLOT_ID: 'a1-1', ARM: 'warm', ARM_ORDER: '2', BACKEND: 'github-actions-cache', EDIT_ID: 'edit-1', ROUTE: 'github-hosted-4vcpu', WORKLOAD: 'node-typescript' };

test('record validate accepts the agreed identities and refuses the rest, naming the field and not the value', () => {
  assert.equal(sh(record, ['validate'], identity).status, 0);
  assert.equal(sh(record, ['validate'], { ...identity, ARM: 'cold', BACKEND: '' }).status, 0);
  const refuse = (change, field) => {
    const r = sh(record, ['validate'], { ...identity, ...change });
    assert.notEqual(r.status, 0, JSON.stringify(change));
    assert.match(r.stderr, new RegExp(field));
    for (const v of Object.values(change)) if (v.length > 3) assert.ok(!r.stderr.includes(v), 'the value is not echoed');
  };
  refuse({ PHASE: 'other' }, 'PHASE');
  refuse({ ARM: 'lukewarm' }, 'ARM');
  refuse({ ARM_ORDER: '0' }, 'ARM_ORDER');
  refuse({ BACKEND: 'made-up' }, 'BACKEND');
  refuse({ BACKEND: '' }, 'BACKEND');
  refuse({ ARM: 'cold', BACKEND: 'depot-cache' }, 'BACKEND');
  refuse({ SLOT_ID: 'bad slot; id' }, 'SLOT_ID');
  refuse({ SLOT_ID: '$(id)' }, 'SLOT_ID');
  refuse({ EDIT_ID: '../x' }, 'EDIT_ID');
  refuse({ COHORT: 'a1' }, 'COHORT');
  refuse({ ROUTE: 'a b' }, 'ROUTE');
  refuse({ WORKLOAD: 'rust-analyzer' }, 'WORKLOAD');
  refuse({ BACKEND: 'depot-cache', COHORT: 'B1' }, 'COHORT');
  refuse({ COLD_DISABLED_BY: 'volumes-repo-unlisted' }, 'COLD_DISABLED_BY');
  refuse({ ARM: 'cold', BACKEND: '', COLD_DISABLED_BY: 'made-up' }, 'COLD_DISABLED_BY');
  assert.equal(sh(record, ['validate'], { ...identity, ARM: 'cold', BACKEND: '', COLD_DISABLED_BY: 'volumes-repo-unlisted' }).status, 0);
});

function benchDirWithCache(content = 'x'.repeat(2000)) {
  const dir = tmp('bench-');
  mkdirSync(join(dir, 'npm-cache'), { recursive: true });
  writeFileSync(join(dir, 'npm-cache', 'blob'), content);
  return dir;
}

test('record marker-write then probe proves the data came from this slot', () => {
  const dir = benchDirWithCache();
  const out = tmp('out-');
  const env = { ...identity, BENCH_DIR: dir, REPUSH_OUT: out };
  assert.equal(sh(record, ['marker-write'], env, root).status, 0);
  assert.equal(readFileSync(join(dir, 'npm-cache', '.repush-slot'), 'utf8').trim(), 'a1-1');
  assert.equal(sh(record, ['probe'], env, root).status, 0);
  const probe = JSON.parse(readFileSync(join(out, 'probe.json'), 'utf8'));
  assert.equal(probe.markerMatch, true);
  assert.ok(probe.restoreBytes >= 2000);
});

test('record probe reports a marker from another slot, a missing marker and an empty restore', () => {
  const dir = benchDirWithCache();
  const out = tmp('out-');
  assert.equal(sh(record, ['marker-write'], { ...identity, SLOT_ID: 'a1-0', BENCH_DIR: dir, REPUSH_OUT: out }, root).status, 0);
  assert.equal(sh(record, ['probe'], { ...identity, BENCH_DIR: dir, REPUSH_OUT: out }, root).status, 0);
  assert.equal(JSON.parse(readFileSync(join(out, 'probe.json'), 'utf8')).markerMatch, false);
  const empty = tmp('bench-');
  assert.equal(sh(record, ['probe'], { ...identity, BENCH_DIR: empty, REPUSH_OUT: out }, root).status, 0);
  const p = JSON.parse(readFileSync(join(out, 'probe.json'), 'utf8'));
  assert.equal(p.markerMatch, false);
  assert.equal(p.restoreBytes, 0);
});

test('record finish writes the artifact: identity, timings, cache proof and the slot-unique cache key', () => {
  const out = tmp('out-');
  const env = { ...identity, REPUSH_OUT: out, CACHE_HIT: 'true' };
  sh(timing, ['run', 'work', '--', 'sleep', '1'], { REPUSH_OUT: out });
  writeFileSync(join(out, 'probe.json'), '{"restoreBytes":4096,"markerMatch":true}\n');
  const r = sh(record, ['finish'], env, root);
  assert.equal(r.status, 0, r.stderr);
  const a = JSON.parse(readFileSync(join(out, 'repush.json'), 'utf8'));
  assert.equal(a.schema, 'repush-arm-v1');
  assert.deepEqual({ phase: a.phase, cohort: a.cohort, slotId: a.slotId, arm: a.arm, armOrder: a.armOrder, backend: a.backend, editId: a.editId, route: a.route, workload: a.workload }, {
    phase: 'measure', cohort: 'A1', slotId: 'a1-1', arm: 'warm', armOrder: 2, backend: 'github-actions-cache', editId: 'edit-1', route: 'github-hosted-4vcpu', workload: 'node-typescript',
  });
  assert.equal(a.cacheKey, 'repush-a1-1-github-actions-cache-node-typescript');
  assert.deepEqual(a.cache, { hit: true, restoreBytes: 4096, markerMatch: true, ours: null });
  assert.ok(a.timings.workSeconds >= 1);
  assert.equal(a.timings.restoreSeconds, null);
});

test('record finish for a cold arm has no cache key and no cache proof', () => {
  const out = tmp('out-');
  const r = sh(record, ['finish'], { ...identity, ARM: 'cold', BACKEND: '', ARM_ORDER: '1', REPUSH_OUT: out, CACHE_HIT: '' }, root);
  assert.equal(r.status, 0, r.stderr);
  const a = JSON.parse(readFileSync(join(out, 'repush.json'), 'utf8'));
  assert.equal(a.arm, 'cold');
  assert.equal(a.backend, null);
  assert.equal(a.cacheKey, null);
  assert.deepEqual(a.cache, { hit: null, restoreBytes: null, markerMatch: null, ours: null });
});

test('record finish reads a damaged probe file as unknown and an odd CACHE_HIT as null', () => {
  const out = tmp('out-');
  writeFileSync(join(out, 'probe.json'), '{"restoreBytes":"; rm -rf /","markerMatch":"yes"}\n');
  const r = sh(record, ['finish'], { ...identity, REPUSH_OUT: out, CACHE_HIT: 'maybe' }, root);
  assert.equal(r.status, 0, r.stderr);
  const a = JSON.parse(readFileSync(join(out, 'repush.json'), 'utf8'));
  assert.deepEqual(a.cache, { hit: null, restoreBytes: null, markerMatch: null, ours: null });
});

// ---- the edit

function sourceTree() {
  const dir = tmp('edit-');
  const src = join(dir, 'typescript');
  mkdirSync(join(src, 'src', 'compiler'), { recursive: true });
  writeFileSync(join(src, 'src', 'compiler', 'utilities.ts'), 'export const a = 1;\n');
  const git = (...a) => execFileSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'c0');
  return { dir, src, git };
}

test('edit.sh appends exactly one comment line, derived only from the editId', () => {
  const a = sourceTree();
  const b = sourceTree();
  assert.equal(sh(edit, ['edit-1'], { BENCH_DIR: a.dir }).status, 0);
  assert.equal(sh(edit, ['edit-1'], { BENCH_DIR: b.dir }).status, 0);
  assert.equal(a.git('diff', '--numstat').trim(), '1\t0\tsrc/compiler/utilities.ts');
  assert.equal(readFileSync(join(a.src, 'src/compiler/utilities.ts'), 'utf8'), 'export const a = 1;\n// repush edit edit-1\n');
  assert.equal(a.git('diff'), b.git('diff'));
});

test('edit.sh refuses a bad editId, a dirty tree and a missing source', () => {
  const t = sourceTree();
  for (const id of ['', 'a b', '../x', '$(id)', 'A']) assert.notEqual(sh(edit, [id], { BENCH_DIR: t.dir }).status, 0, id);
  assert.equal(existsSync(join(t.src, '.git')), true);
  assert.equal(t.git('status', '--porcelain').trim(), '');
  writeFileSync(join(t.src, 'dirty.txt'), 'x');
  assert.notEqual(sh(edit, ['edit-1'], { BENCH_DIR: t.dir }).status, 0);
  assert.notEqual(sh(edit, ['edit-1'], { BENCH_DIR: tmp('empty-') }).status, 0);
});

test('record finish writes the key each backend really uses, and the cold-disable control of a cold arm', () => {
  const key = (env) => {
    const out = tmp('out-');
    const r = sh(record, ['finish'], { ...identity, REPUSH_OUT: out, ...env }, root);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(readFileSync(join(out, 'repush.json'), 'utf8'));
  };
  assert.equal(key({}).cacheKey, 'repush-a1-1-github-actions-cache-node-typescript');
  assert.equal(key({ BACKEND: 'depot-cache' }).cacheKey, 'repush-a1-1-depot-cache-node-typescript');
  assert.equal(key({ BACKEND: 'blacksmith-sticky-disk' }).cacheKey, 'repush-a1-1-node-typescript');
  assert.equal(key({ BACKEND: 'namespace-cache-volume' }).cacheKey, null);
  assert.equal(key({ COHORT: 'B1', BACKEND: 'ci-router-sticky-volume' }).cacheKey, null);
  assert.equal(key({}).coldDisabledBy, null);
  const cold = key({ ARM: 'cold', BACKEND: '', ARM_ORDER: '1', COLD_DISABLED_BY: 'volumes-repo-unlisted' });
  assert.equal(cold.coldDisabledBy, 'volumes-repo-unlisted');
  assert.equal(cold.cacheKey, null);
});

test('probe records only whether the cache URL is ours (a /k/ path), as a boolean, and never the URL', () => {
  const run = (url) => {
    const dir = benchDirWithCache();
    const out = tmp('out-');
    const env = { ...identity, BENCH_DIR: dir, REPUSH_OUT: out, ...(url === undefined ? {} : { ACTIONS_CACHE_URL: url }) };
    assert.equal(sh(record, ['marker-write'], env, root).status, 0);
    const p = sh(record, ['probe'], env, root);
    assert.equal(p.status, 0, p.stderr);
    const f = sh(record, ['finish'], env, root);
    assert.equal(f.status, 0, f.stderr);
    const text = readFileSync(join(out, 'repush.json'), 'utf8') + readFileSync(join(out, 'probe.json'), 'utf8') + p.stdout + p.stderr + f.stdout + f.stderr;
    if (url) assert.ok(!text.includes(url) && !text.includes('secret-key'), 'the URL is never recorded');
    return JSON.parse(readFileSync(join(out, 'repush.json'), 'utf8')).cache;
  };
  assert.equal(run('https://cache.example.test/k/secret-key/').ours, true);
  assert.equal(run('https://acache.example.test/xyz/secret-key/').ours, false);
  assert.equal(run('https://results-receiver.actions.githubusercontent.com/').ours, false);
  assert.equal(run(undefined).ours, null);
  assert.equal(run('').ours, null);
  assert.deepEqual(run('https://cache.example.test/k/secret-key/'), { hit: null, restoreBytes: run('https://cache.example.test/k/secret-key/').restoreBytes, markerMatch: true, ours: true });
});

test('finish still reads a probe file written before the URL proof existed', () => {
  const out = tmp('out-');
  writeFileSync(join(out, 'probe.json'), '{"restoreBytes":10,"markerMatch":true}\n');
  assert.equal(sh(record, ['finish'], { ...identity, REPUSH_OUT: out, CACHE_HIT: 'true' }, root).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'repush.json'), 'utf8')).cache, { hit: true, restoreBytes: 10, markerMatch: true, ours: null });
});
