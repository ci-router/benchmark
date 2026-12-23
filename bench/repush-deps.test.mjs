import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readWorkloadIds } from './collect.mjs';
import { listWorkloads } from './plan.mjs';
import { WORKLOADS, cacheKey } from './repush-shared.mjs';
import { parseCohortConfig, planSlot } from './repush-slot.mjs';
import { readRepushArtifact } from './repush-collect.mjs';
import { readRoutes } from './plan.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = (w) => join(root, 'workloads', w);
const sh = (script, args, env = {}, cwd) => spawnSync('bash', [script, ...args], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, encoding: 'utf8' });

test('node-deps is a re-push workload: listed next to node-typescript, and nowhere else', () => {
  assert.deepEqual(WORKLOADS, ['node-typescript', 'node-deps']);
  assert.ok(existsSync(dir('node-deps')));
  // not scored: absent from the suite, the schedule and every list the benchmark workflow builds
  assert.ok(!('node-deps' in JSON.parse(readFileSync(join(root, 'suite.json'), 'utf8')).workloads));
  assert.ok(!readFileSync(join(root, 'schedule.json'), 'utf8').includes('node-deps'));
  assert.deepEqual(listWorkloads(join(root, 'workloads')), ['docker', 'docker-caddy', 'node-typescript', 'python', 'python-django', 'rust-analyzer']);
  assert.deepEqual([...readWorkloadIds(join(root, 'workloads'))].sort(), ['docker', 'docker-caddy', 'node-typescript', 'python', 'python-django', 'rust-analyzer']);
  assert.ok(existsSync(join(dir('node-deps'), 'repush-only')));
  assert.doesNotMatch(readFileSync(join(root, '.github', 'workflows', 'benchmark.yml'), 'utf8'), /node-deps/);
});

test('the directory listings skip a repush-only workload and keep every other one', () => {
  const base = mkdtempSync(join(tmpdir(), 'wl-'));
  for (const w of ['a-one', 'b-two', 'c-repush']) mkdirSync(join(base, w));
  writeFileSync(join(base, 'c-repush', 'repush-only'), '');
  assert.deepEqual(listWorkloads(base), ['a-one', 'b-two']);
  assert.deepEqual([...readWorkloadIds(base)].sort(), ['a-one', 'b-two']);
});

test('the directory listings skip an internal-only workload (SYL-778)', () => {
  const base = mkdtempSync(join(tmpdir(), 'wl-'));
  for (const w of ['a-one', 'b-two', 'c-internal']) mkdirSync(join(base, w));
  writeFileSync(join(base, 'c-internal', 'internal-only'), '');
  assert.deepEqual(listWorkloads(base), ['a-one', 'b-two']);
  assert.deepEqual([...readWorkloadIds(base)].sort(), ['a-one', 'b-two']);
  assert.ok(existsSync(join(root, 'workloads', 'rust-sccache', 'internal-only')));
  assert.ok(!('rust-sccache' in JSON.parse(readFileSync(join(root, 'suite.json'), 'utf8')).workloads));
  assert.ok(!listWorkloads(join(root, 'workloads')).includes('rust-sccache'));
});

test('node-deps shares the checkout, the npm ci setup, the cache paths and the edit with node-typescript', () => {
  assert.equal(readFileSync(join(dir('node-deps'), 'cache-paths.txt'), 'utf8'), readFileSync(join(dir('node-typescript'), 'cache-paths.txt'), 'utf8'));
  for (const f of ['setup.sh', 'edit.sh']) {
    assert.ok(statSync(join(dir('node-deps'), f)).mode & 0o100, `${f} is executable`);
    assert.match(readFileSync(join(dir('node-deps'), f), 'utf8'), /exec bash "\$here\/\.\.\/node-typescript\/(setup|edit)\.sh" "\$@"/, f);
  }
  const paths = sh(join(root, 'bench', 'cache-paths.sh'), ['node-deps'], { BENCH_DIR: '/tmp/b' }).stdout;
  assert.equal(paths, '/tmp/b/npm-cache\n');
});

test('node-deps edit applies the same one-line edit as node-typescript', () => {
  const tree = () => {
    const base = mkdtempSync(join(tmpdir(), 'edit-'));
    const src = join(base, 'typescript');
    mkdirSync(join(src, 'src', 'compiler'), { recursive: true });
    writeFileSync(join(src, 'src', 'compiler', 'utilities.ts'), 'export const a = 1;\n');
    const git = (...a) => execFileSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'c0');
    return { base, git };
  };
  const a = tree();
  const b = tree();
  assert.equal(sh(join(dir('node-typescript'), 'edit.sh'), ['e1'], { BENCH_DIR: a.base }).status, 0);
  assert.equal(sh(join(dir('node-deps'), 'edit.sh'), ['e1'], { BENCH_DIR: b.base }).status, 0);
  assert.equal(a.git('diff'), b.git('diff'));
  assert.notEqual(sh(join(dir('node-deps'), 'edit.sh'), ['a b'], { BENCH_DIR: tree().base }).status, 0);
});

test('node-deps work is a quick dependency check, not a build or a test run', () => {
  const work = readFileSync(join(dir('node-deps'), 'work.sh'), 'utf8');
  assert.ok(statSync(join(dir('node-deps'), 'work.sh')).mode & 0o100);
  assert.equal(spawnSync('bash', ['-n', join(dir('node-deps'), 'work.sh')]).status, 0);
  assert.match(work, /npm ls --depth=0/);
  assert.doesNotMatch(work, /hereby (local|runtests)|tsc |npm (run|test)|--build/);
  // it fails when the installed tree is not usable
  const base = mkdtempSync(join(tmpdir(), 'deps-'));
  const r = sh(join(dir('node-deps'), 'work.sh'), [], { BENCH_DIR: base });
  assert.notEqual(r.status, 0);
  // and it fails on the check itself, not on the missing environment: a tree that lacks its declared dependency
  const tree = mkdtempSync(join(tmpdir(), 'deps-tree-'));
  mkdirSync(join(tree, 'typescript'));
  writeFileSync(join(tree, 'node-env.sh'), ':\n');
  writeFileSync(join(tree, 'typescript', 'package.json'), JSON.stringify({ name: 'broken', version: '1.0.0', devDependencies: { esbuild: '^0.27.4' } }));
  const broken = sh(join(dir('node-deps'), 'work.sh'), [], { BENCH_DIR: tree });
  assert.equal(broken.status, 1);
  assert.match(String(broken.stderr), /missing|ELSPROBLEMS|invalid/i);
});

test('the workflow, the in-job validation, the driver and the collector accept node-deps', () => {
  const wf = readFileSync(join(root, '.github', 'workflows', 'repush.yml'), 'utf8');
  assert.match(wf, /type: choice\n {8}options:\n {10}- node-typescript\n {10}- node-deps\n/);
  const id = { COLD_DISABLED_BY: '', PHASE: 'measure', COHORT: 'A1', SLOT_ID: 'a1-1', ARM: 'warm', ARM_ORDER: '2', BACKEND: 'github-actions-cache', EDIT_ID: 'e1', ROUTE: 'github-hosted-4vcpu' };
  for (const w of ['node-typescript', 'node-deps']) assert.equal(sh(join(root, 'bench', 'repush-record.sh'), ['validate'], { ...id, WORKLOAD: w }).status, 0, w);
  assert.notEqual(sh(join(root, 'bench', 'repush-record.sh'), ['validate'], { ...id, WORKLOAD: 'rust-analyzer' }).status, 0);
  // the key carries the workload
  assert.equal(cacheKey({ slotId: 'a1-1', backend: 'depot-cache', workload: 'node-deps' }), 'repush-a1-1-depot-cache-node-deps');
  const out = mkdtempSync(join(tmpdir(), 'out-'));
  const r = sh(join(root, 'bench', 'repush-record.sh'), ['finish'], { ...id, WORKLOAD: 'node-deps', REPUSH_OUT: out });
  assert.equal(r.status, 0, r.stderr);
  const written = JSON.parse(readFileSync(join(out, 'repush.json'), 'utf8'));
  assert.equal(written.workload, 'node-deps');
  assert.equal(written.cacheKey, 'repush-a1-1-github-actions-cache-node-deps');
  assert.equal(readRepushArtifact(join(out, 'repush.json')).workload, 'node-deps');
  const cfg = JSON.parse(readFileSync(join(root, 'bench', 'repush-cohorts', 'A1-direct.json'), 'utf8'));
  cfg.workload = 'node-deps';
  const p = planSlot(parseCohortConfig(cfg), { offering: 'github-hosted-4vcpu', slotIndex: 0, routes: readRoutes(join(root, 'routes.json')) });
  assert.equal(p.workload, 'node-deps');
  assert.ok(p.arms.every((a) => a.inputs.workload === 'node-deps'));
  assert.throws(() => parseCohortConfig({ ...cfg, workload: 'rust-analyzer' }), /workload/);
});

test('a ready-to-run node-deps cohort config exists and plans on every offering', () => {
  const cfg = parseCohortConfig(JSON.parse(readFileSync(join(root, 'bench', 'repush-cohorts', 'A1-direct-deps.json'), 'utf8')));
  assert.equal(cfg.workload, 'node-deps');
  const routes = readRoutes(join(root, 'routes.json'));
  for (const o of cfg.offerings) assert.equal(planSlot(cfg, { offering: o.route, slotIndex: 0, routes }).workload, 'node-deps');
  // the estimate is for a short job, far below the node-typescript offerings
  const full = parseCohortConfig(JSON.parse(readFileSync(join(root, 'bench', 'repush-cohorts', 'A1-direct.json'), 'utf8')));
  for (const o of cfg.offerings) assert.ok(o.estimatedMicroUsdPerRun <= full.offerings.find((f) => f.route === o.route).estimatedMicroUsdPerRun);
});

test('a node-deps job is bounded to 10 minutes, and its cohort estimates are the list rate for that bound', () => {
  const wf = readFileSync(join(root, '.github', 'workflows', 'repush.yml'), 'utf8');
  assert.match(wf, /timeout-minutes: \$\{\{ inputs\.workload == 'node-deps' && 10 \|\| 30 \}\}/);
  const cfg = parseCohortConfig(JSON.parse(readFileSync(join(root, 'bench', 'repush-cohorts', 'A1-direct-deps.json'), 'utf8')));
  const perMinute = { 'github-hosted-4vcpu': 0, 'depot-ubuntu-4vcpu': 0.012, 'blacksmith-hosted-4vcpu': 0.008, 'namespace-hosted-4vcpu': 0.012 };
  for (const o of cfg.offerings) assert.equal(o.estimatedMicroUsdPerRun, Math.round(perMinute[o.route] * 10 * 1e6), o.route);
});
