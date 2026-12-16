import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { armOrderFor, checkCaps, defaultEditId, defaultSlotId, dispatchBody, parseCohortConfig, planSlot, runSlot } from './repush-slot.mjs';
import { jobName } from './repush-shared.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'repush-slot.mjs');

const routes = [
  { id: 'github-hosted-4vcpu', enabled: true, runsOn: 'ubuntu-24.04' },
  { id: 'namespace-hosted-4vcpu', enabled: true, runsOn: 'nscloud-ubuntu-24.04-amd64-4x16' },
  { id: 'boat-2vcpu', enabled: false, runsOn: 'boat-small' },
  { id: 'groundbox-hosted-4vcpu', enabled: false, runsOn: 'groundbox-4vcpu' },
];

const config = () => ({
  cohort: 'A1',
  workload: 'node-typescript',
  repository: 'ci-router/benchmark',
  ref: 'main',
  workflow: 'repush.yml',
  offerings: [
    { route: 'github-hosted-4vcpu', runsOn: 'ubuntu-24.04', estimatedUsdPerRun: 0.05, arms: [{ arm: 'cold' }, { arm: 'warm', backend: 'github-actions-cache' }] },
    {
      route: 'namespace-hosted-4vcpu',
      runsOn: 'nscloud-ubuntu-24.04-amd64-4x16',
      estimatedUsdPerRun: 0.1,
      arms: [{ arm: 'cold' }, { arm: 'warm', backend: 'namespace-cache-volume', runsOn: 'nscloud-ubuntu-24.04-amd64-4x16-with-cache' }],
    },
  ],
});

const plan = (extra = {}, offering = 'github-hosted-4vcpu', cfg = config()) =>
  planSlot(parseCohortConfig(cfg), { offering, slotIndex: 0, slotId: 'a1-20261209-3f9a', editId: 'edit-1', routes, ...extra });

test('armOrderFor puts the cold arm first on even slots and reverses on odd slots (ABBA)', () => {
  const arms = [{ arm: 'cold' }, { arm: 'warm', backend: 'depot-cache' }];
  assert.deepEqual(armOrderFor(arms, 0).map((a) => [a.arm, a.armOrder]), [['cold', 1], ['warm', 2]]);
  assert.deepEqual(armOrderFor(arms, 1).map((a) => [a.arm, a.armOrder]), [['warm', 1], ['cold', 2]]);
  assert.deepEqual(armOrderFor(arms, 2).map((a) => [a.arm, a.armOrder]), [['cold', 1], ['warm', 2]]);
  const three = [...arms, { arm: 'warm', backend: 'github-actions-cache' }];
  assert.deepEqual(armOrderFor(three, 1).map((a) => a.backend ?? 'cold'), ['github-actions-cache', 'depot-cache', 'cold']);
  assert.throws(() => armOrderFor(arms, -1), /slotIndex/);
  assert.throws(() => armOrderFor(arms, 1.5), /slotIndex/);
});

test('planSlot builds one prime per warm arm and the measured arms in the alternated order', () => {
  const even = plan();
  assert.equal(even.slotId, 'a1-20261209-3f9a');
  assert.deepEqual(even.arms.map((a) => [a.arm, a.armOrder, a.backend]), [['cold', 1, null], ['warm', 2, 'github-actions-cache']]);
  assert.deepEqual(even.primes.map((p) => [p.arm, p.armOrder, p.backend]), [['warm', 2, 'github-actions-cache']]);
  assert.deepEqual(even.primes[0].inputs.phase, 'prime');
  const odd = plan({ slotIndex: 1 });
  assert.deepEqual(odd.arms.map((a) => [a.arm, a.armOrder]), [['warm', 1], ['cold', 2]]);
  // 2 measured arms + 1 prime, each estimated at 0.05
  assert.equal(even.estimatedUsd, 0.15);
});

test('every arm of a slot carries the same slotId, editId, cohort, workload and route', () => {
  const p = plan();
  for (const a of [...p.primes, ...p.arms]) {
    assert.equal(a.inputs.slotId, 'a1-20261209-3f9a');
    assert.equal(a.inputs.editId, 'edit-1');
    assert.equal(a.inputs.cohort, 'A1');
    assert.equal(a.inputs.workload, 'node-typescript');
    assert.equal(a.inputs.route, 'github-hosted-4vcpu');
    for (const v of Object.values(a.inputs)) assert.equal(typeof v, 'string');
  }
  assert.equal(p.arms[0].inputs.backend, '');
  assert.equal(p.arms[1].inputs.backend, 'github-actions-cache');
  assert.equal(p.arms[0].inputs.runsOn, '"ubuntu-24.04"');
});

test('an arm may override the label (a Namespace cache volume is a label), the cold arm keeps the plain one', () => {
  const p = plan({}, 'namespace-hosted-4vcpu');
  assert.equal(p.arms[0].inputs.runsOn, '"nscloud-ubuntu-24.04-amd64-4x16"');
  assert.equal(p.arms[1].inputs.runsOn, '"nscloud-ubuntu-24.04-amd64-4x16-with-cache"');
  assert.equal(p.primes[0].inputs.runsOn, '"nscloud-ubuntu-24.04-amd64-4x16-with-cache"');
});

test('runsOn may be a label array, sent as JSON, for a private runner group', () => {
  const cfg = config();
  cfg.offerings[0] = { route: 'ci-router-aws-ec2-4vcpu', routed: true, runsOn: ['ci-router', '4cpu', 'pilot-ubicloud'], estimatedUsdPerRun: 0.04, arms: [{ arm: 'cold' }, { arm: 'warm', backend: 'ci-router-geo-cache' }] };
  const p = planSlot(parseCohortConfig(cfg), { offering: 'ci-router-aws-ec2-4vcpu', slotIndex: 0, slotId: 'a1-20261209-03', editId: 'e07', routes });
  assert.equal(p.arms[0].inputs.runsOn, '["ci-router","4cpu","pilot-ubicloud"]');
  for (const bad of [[], ['a', 'b', 'c', 'd', 'e', 'f'], ['a b'], [1], 'a b', {}]) {
    const c = config();
    c.offerings[0].runsOn = bad;
    assert.throws(() => parseCohortConfig(c), /runsOn/, JSON.stringify(bad));
  }
});

test('dispatchBody carries the ref and the string inputs, and the run name matches the shared job name', () => {
  const p = plan();
  const body = dispatchBody(p, p.arms[1]);
  assert.equal(body.ref, 'main');
  assert.deepEqual(Object.keys(body.inputs).sort(), ['arm', 'armOrder', 'backend', 'cohort', 'coldDisabledBy', 'editId', 'phase', 'route', 'runsOn', 'slotId', 'workload']);
  assert.equal(p.arms[1].runName, jobName({ phase: 'measure', cohort: 'A1', slotId: p.slotId, arm: 'warm', armOrder: 2, backend: 'github-actions-cache', editId: 'edit-1', route: 'github-hosted-4vcpu' }));
});

test('parseCohortConfig and planSlot refuse bad configurations', () => {
  const bad = (mutate, re, offering) => {
    const cfg = config();
    mutate(cfg);
    assert.throws(() => planSlot(parseCohortConfig(cfg), { offering: offering ?? 'github-hosted-4vcpu', slotIndex: 0, slotId: 'a1-1', editId: 'e-1', routes }), re);
  };
  bad((c) => { c.cohort = 'a1'; }, /cohort/);
  bad((c) => { c.workload = 'rust-analyzer'; }, /workload/);
  bad((c) => { c.ref = 'feature'; }, /ref/);
  bad((c) => { c.offerings = []; }, /offerings/);
  bad((c) => { c.offerings[0].arms = [{ arm: 'warm', backend: 'depot-cache' }]; }, /exactly one cold arm/);
  bad((c) => { c.offerings[0].arms = [{ arm: 'cold' }]; }, /warm arm/);
  bad((c) => { c.offerings[0].arms = [{ arm: 'cold' }, { arm: 'cold' }, { arm: 'warm', backend: 'depot-cache' }]; }, /exactly one cold arm/);
  bad((c) => { c.offerings[0].arms[0].backend = 'depot-cache'; }, /cold arm/);
  bad((c) => { c.offerings[0].arms[1].backend = undefined; }, /backend/);
  bad((c) => { c.offerings[0].arms[1].backend = 'made-up'; }, /backend/);
  bad((c) => { c.offerings[0].arms.push({ arm: 'warm', backend: 'github-actions-cache' }); }, /duplicate/);
  bad((c) => { c.offerings[0].estimatedUsdPerRun = undefined; }, /estimatedUsdPerRun/);
  bad((c) => { c.offerings[0].estimatedUsdPerRun = -1; }, /estimatedUsdPerRun/);
  bad((c) => { c.offerings[0].runsOn = 'ubuntu 24.04; rm -rf /'; }, /runsOn/);
  bad((c) => { c.offerings[0].route = 'unknown-route'; }, /not in routes\.json/, 'unknown-route');
  bad((c) => { c.offerings[0].route = 'boat-2vcpu'; }, /not enabled/, 'boat-2vcpu');
  bad((c) => { c.offerings[1].arms[1].runsOn = 'avrea-ubuntu-24.04-4-vcpu'; }, /Avrea is disabled/, 'namespace-hosted-4vcpu');
  bad((c) => { c.offerings[1].arms[1].runsOn = 'groundbox-4vcpu'; }, /Groundbox is disabled/, 'namespace-hosted-4vcpu');
  bad((c) => { c.offerings[0].route = 'groundbox-hosted-4vcpu'; c.offerings[0].routed = true; c.offerings[0].runsOn = 'ubuntu-24.04'; }, /not enabled/, 'groundbox-hosted-4vcpu');
  bad(() => {}, /no offering/, 'nope');
});

test('a direct provider feature is refused outside cohort A1', () => {
  const cfg = config();
  cfg.cohort = 'B1';
  assert.throws(() => planSlot(parseCohortConfig(cfg), { offering: 'github-hosted-4vcpu', slotIndex: 0, slotId: 'b1-1', editId: 'e-1', routes }), /A1/);
});

test('a routed offering may name a route that routes.json does not list', () => {
  const cfg = config();
  cfg.offerings[0] = { route: 'ci-router-aws-ec2-4vcpu', routed: true, runsOn: 'ci-router-4vcpu', estimatedUsdPerRun: 0.04, arms: [{ arm: 'cold' }, { arm: 'warm', backend: 'ci-router-geo-cache' }] };
  const p = planSlot(parseCohortConfig(cfg), { offering: 'ci-router-aws-ec2-4vcpu', slotIndex: 0, slotId: 'a1-1', editId: 'e-1', routes });
  assert.equal(p.arms[1].backend, 'ci-router-geo-cache');
});

test('checkCaps refuses above the arm cap and above the USD cap, and demands both parameters', () => {
  const p = plan(); // 2 arms, 3 runs, 0.15 USD
  assert.doesNotThrow(() => checkCaps(p, { maxArms: 2, maxUsd: 0.15 }));
  assert.throws(() => checkCaps(p, { maxArms: 1, maxUsd: 10 }), /arm cap/);
  assert.throws(() => checkCaps(p, { maxArms: 10, maxUsd: 0.14 }), /usd cap/i);
  for (const bad of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '3']) {
    assert.throws(() => checkCaps(p, { maxArms: bad, maxUsd: 1 }), /maxArms/, String(bad));
    assert.throws(() => checkCaps(p, { maxArms: 3, maxUsd: bad }), /maxUsd/, String(bad));
  }
  assert.throws(() => checkCaps(p, { maxArms: 2.5, maxUsd: 1 }), /maxArms/);
});

test('defaultSlotId is lowercase, unique per call and within the id limits', () => {
  const a = defaultSlotId('A1', new Date('2026-12-09T10:31:00Z'), () => 'ab12cd');
  assert.equal(a, 'a1-20261209-ab12cd');
  assert.notEqual(defaultSlotId('A1', new Date(), undefined), defaultSlotId('A1', new Date(), undefined));
});

test('default ids pass the repository identifier scan: no 40-hex sha, no long digit run, no slug shape', () => {
  for (let i = 0; i < 200; i++) {
    const slot = defaultSlotId('A1');
    const edit = defaultEditId();
    for (const id of [slot, edit]) {
      assert.doesNotMatch(id, /[0-9a-f]{40}/);
      assert.doesNotMatch(id, /[0-9]{9,}/);
      assert.doesNotMatch(id, /\//);
    }
    assert.match(slot, /^a1-[0-9]{8}-[0-9a-f]{6}$/);
    assert.match(edit, /^e[0-9a-f]{4}$/);
  }
});

// ---- runSlot against a fake GitHub

function fakeGitHub({ preexisting = [], conclusion = () => 'success', hide = () => false, returnRunId = false, titleOf = (r) => r.display_title } = {}) {
  const calls = [];
  const runs = [];
  let next = 9000;
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, path: u.pathname, search: u.search, body, auth: init.headers?.Authorization });
    const json = (status, data) => ({ ok: status < 300, status, json: async () => data });
    if (method === 'POST' && u.pathname === '/repos/ci-router/benchmark/actions/workflows/repush.yml/dispatches') {
      const i = body.inputs;
      runs.push({
        id: next++,
        display_title: jobName({ phase: i.phase, cohort: i.cohort, slotId: i.slotId, arm: i.arm, armOrder: Number(i.armOrder), backend: i.backend || null, editId: i.editId, route: i.route }),
        phase: i.phase,
        arm: i.arm,
        polls: 0,
      });
      const r = runs.at(-1);
      return returnRunId
        ? { ok: true, status: 200, json: async () => ({ workflow_run_id: r.id, run_url: 'x', html_url: 'y' }) }
        : { ok: true, status: 204, json: async () => ({}) };
    }
    if (method === 'GET' && u.pathname === '/repos/ci-router/benchmark/actions/workflows/repush.yml/runs') {
      return json(200, { workflow_runs: [...preexisting, ...runs.filter((r) => !hide(r)).map((r) => ({ id: r.id, display_title: r.display_title, event: 'workflow_dispatch', head_branch: 'main', status: 'queued' }))] });
    }
    const m = /^\/repos\/ci-router\/benchmark\/actions\/runs\/(\d+)$/.exec(u.pathname);
    if (method === 'GET' && m) {
      const r = runs.find((x) => x.id === Number(m[1]));
      r.polls += 1;
      return json(200, { id: r.id, display_title: titleOf(r), status: r.polls < 2 ? 'in_progress' : 'completed', conclusion: r.polls < 2 ? null : conclusion(r) });
    }
    return json(404, {});
  };
  return { fetchFn, calls, runs };
}

const deps = (gh) => ({ fetchFn: gh.fetchFn, sleep: async () => {}, now: () => 1_000_000, pollMs: 1, timeoutMs: 60_000 });
const ctx = { apiUrl: 'https://api.github.com', token: 'tok-not-printed', repo: 'ci-router/benchmark', ref: 'main', workflow: 'repush.yml' };
const posts = (gh) => gh.calls.filter((c) => c.method === 'POST').map((c) => `${c.body.inputs.phase}:${c.body.inputs.arm}:${c.body.inputs.armOrder}`);

test('runSlot primes first, dispatches the arms in the alternated order, waits and returns the run ids', async () => {
  const gh = fakeGitHub();
  const out = await runSlot(plan({ slotIndex: 1 }), ctx, deps(gh));
  assert.deepEqual(posts(gh), ['prime:warm:1', 'measure:warm:1', 'measure:cold:2']);
  assert.deepEqual(out.runs.map((r) => [r.phase, r.arm, r.armOrder, r.runId, r.conclusion]), [
    ['prime', 'warm', 1, 9000, 'success'],
    ['measure', 'warm', 1, 9001, 'success'],
    ['measure', 'cold', 2, 9002, 'success'],
  ]);
  assert.equal(out.slotId, 'a1-20261209-3f9a');
  assert.ok(gh.calls.every((c) => c.auth === 'Bearer tok-not-printed'));
});

test('runSlot does not dispatch a measured arm until every prime has succeeded', async () => {
  const gh = fakeGitHub();
  await runSlot(plan(), ctx, deps(gh));
  const firstMeasure = gh.calls.findIndex((c) => c.method === 'POST' && c.body.inputs.phase === 'measure');
  const primeDone = gh.calls.findIndex((c, i) => i > 0 && c.method === 'GET' && c.path === '/repos/ci-router/benchmark/actions/runs/9000' && gh.calls.slice(0, i + 1).filter((x) => x.path.endsWith('/runs/9000')).length >= 2);
  assert.ok(primeDone !== -1 && primeDone < firstMeasure, `${primeDone} < ${firstMeasure}`);
});

test('a failed prime stops the slot before any measured arm is dispatched', async () => {
  const gh = fakeGitHub({ conclusion: (r) => (r.phase === 'prime' ? 'failure' : 'success') });
  await assert.rejects(() => runSlot(plan(), ctx, deps(gh)), /prime.*failure/);
  assert.deepEqual(posts(gh), ['prime:warm:2']);
});

test('a failed measured arm is returned, never dropped, and the others still finish', async () => {
  const gh = fakeGitHub({ conclusion: (r) => (r.arm === 'warm' && r.phase === 'measure' ? 'failure' : 'success') });
  const out = await runSlot(plan(), ctx, deps(gh));
  assert.deepEqual(out.runs.filter((r) => r.phase === 'measure').map((r) => [r.arm, r.conclusion]), [['cold', 'success'], ['warm', 'failure']]);
});

test('runSlot uses the run id the dispatch answers with, checks its title, and does not search the run list', async () => {
  const gh = fakeGitHub({ returnRunId: true });
  const out = await runSlot(plan(), ctx, deps(gh));
  assert.deepEqual(out.runs.map((r) => r.runId), [9000, 9001, 9002]);
  const firstPost = gh.calls.findIndex((c) => c.method === 'POST');
  assert.ok(!gh.calls.slice(firstPost).some((c) => c.path.endsWith('/repush.yml/runs')));
  const wrong = fakeGitHub({ returnRunId: true, titleOf: () => 'repush measure A1 someone-else warm 2 depot-cache e-1 other-route' });
  await assert.rejects(() => runSlot(plan(), ctx, deps(wrong)), /not the run it dispatched/);
});

test('runSlot gives up, naming the arm, when GitHub never shows the dispatched run', async () => {
  const gh = fakeGitHub({ hide: () => true });
  await assert.rejects(() => runSlot(plan(), ctx, { ...deps(gh), timeoutMs: 5 }), /could not find the run/);
});

test('runSlot fails the slot, without dispatching the next arm, once the one-minute window has passed', async () => {
  const gh = fakeGitHub();
  let t = 0;
  const d = { ...deps(gh), now: () => (t += 40_000) };
  await assert.rejects(() => runSlot(plan(), ctx, d), (err) => {
    assert.match(err.message, /one minute/);
    assert.match(err.message, /no further arm was dispatched/);
    assert.match(err.message, /measure cold 1/);
    assert.match(err.message, /9001/);
    return true;
  });
  assert.deepEqual(posts(gh), ['prime:warm:2', 'measure:cold:1']);
});

test('runSlot dispatches every arm when each submission is quick', async () => {
  const gh = fakeGitHub();
  let t = 0;
  const out = await runSlot(plan(), ctx, { ...deps(gh), now: () => (t += 10) });
  assert.equal(out.runs.filter((r) => r.phase === 'measure').length, 2);
  assert.ok(out.windowSeconds < 1);
});

test('a routed offering plans a sequential slot, a direct provider keeps the one-minute window', () => {
  assert.equal(plan().sequential, false);
  const routed = planSlot(
    parseCohortConfig({ cohort: 'A1', workload: 'node-deps', repository: 'ci-router/benchmark', ref: 'main', workflow: 'repush.yml', offerings: [{ route: 'ci-router-ubicloud-medium', runsOn: ['ci-router', '4cpu'], estimatedUsdPerRun: 0.02, routed: true, arms: [{ arm: 'cold' }, { arm: 'warm', backend: 'ci-router-geo-cache' }] }] }),
    { offering: 'ci-router-ubicloud-medium', slotIndex: 0, routes: [] },
  );
  assert.equal(routed.sequential, true);
});

test('a sequential slot dispatches each arm only after the previous arm has finished', async () => {
  const gh = fakeGitHub();
  const out = await runSlot({ ...plan({ slotIndex: 1 }), sequential: true }, ctx, deps(gh));
  assert.deepEqual(posts(gh), ['prime:warm:1', 'measure:warm:1', 'measure:cold:2']);
  const secondPost = gh.calls.findLastIndex((c) => c.method === 'POST');
  const firstPolls = gh.calls.map((c, i) => (c.path.endsWith('/runs/9001') ? i : -1)).filter((i) => i >= 0);
  assert.ok(firstPolls.length >= 2, 'the first arm is polled to completion');
  assert.ok(firstPolls.at(1) < secondPost, 'the second arm is dispatched after the first arm completed');
  assert.equal(out.sequential, true);
  assert.deepEqual(out.runs.map((r) => [r.phase, r.arm, r.runId, r.conclusion]), [['prime', 'warm', 9000, 'success'], ['measure', 'warm', 9001, 'success'], ['measure', 'cold', 9002, 'success']]);
});

test('a sequential slot never trips the one-minute window, however slow each arm is', async () => {
  const gh = fakeGitHub();
  let t = 0;
  const out = await runSlot({ ...plan({ slotIndex: 1 }), sequential: true }, ctx, { ...deps(gh), now: () => (t += 40_000) });
  assert.equal(out.runs.filter((r) => r.phase === 'measure').length, 2);
});

test('runSlot refuses a slot id that an earlier run already used, before dispatching anything', async () => {
  const used = jobName({ phase: 'measure', cohort: 'A1', slotId: 'a1-20261209-3f9a', arm: 'cold', armOrder: 1, backend: null, editId: 'e-old', route: 'github-hosted-4vcpu' });
  const gh = fakeGitHub({ preexisting: [{ id: 5, display_title: used, event: 'workflow_dispatch', head_branch: 'main' }] });
  await assert.rejects(() => runSlot(plan(), ctx, deps(gh)), /already used/);
  assert.deepEqual(posts(gh), []);
  const other = fakeGitHub({ preexisting: [{ id: 6, display_title: used.replace('a1-20261209-3f9a', 'a1-20261209-0000'), event: 'workflow_dispatch', head_branch: 'main' }] });
  await runSlot(plan(), ctx, deps(other));
});

test('the USD cap is exact: estimates are whole micro-dollars, so no rounding can slip under the cap', () => {
  const cfg = config();
  cfg.offerings[0].estimatedUsdPerRun = 0.0000004;
  assert.throws(() => parseCohortConfig(cfg), /estimatedUsdPerRun/);
  cfg.offerings[0].estimatedUsdPerRun = 0.000001;
  const p = planSlot(parseCohortConfig(cfg), { offering: 'github-hosted-4vcpu', slotIndex: 0, slotId: 'a1-1', editId: 'e-1', routes });
  assert.equal(p.estimatedMicroUsd, 3);
  assert.throws(() => checkCaps(p, { maxArms: 2, maxUsd: 0.000002 }), /usd cap/i);
  assert.doesNotThrow(() => checkCaps(p, { maxArms: 2, maxUsd: 0.000003 }));
  assert.throws(() => checkCaps(p, { maxArms: 2, maxUsd: 0.0000001 }), /maxUsd/);
});

// ---- router-side arms need a proof that the cold arm has the mechanism off

const routerConfig = (mutate) => {
  const cfg = config();
  cfg.cohort = 'B1';
  cfg.offerings.length = 1;
  cfg.offerings[0] = {
    route: 'ci-router-aws-ec2-4vcpu',
    routed: true,
    runsOn: ['ci-router', '4cpu'],
    estimatedUsdPerRun: 0.04,
    arms: [
      { arm: 'cold', runsOn: ['ci-router', '4cpu', 'volumes-off'], coldDisabledBy: 'volumes-repo-unlisted' },
      { arm: 'warm', backend: 'ci-router-sticky-volume' },
    ],
  };
  mutate?.(cfg);
  return cfg;
};
const planRouter = (cfg) => planSlot(parseCohortConfig(cfg), { offering: 'ci-router-aws-ec2-4vcpu', slotIndex: 0, slotId: 'b1-20261209-03', editId: 'e07', routes });

test('a router-side warm arm runs only with a documented cold-disable control on a distinct cold label', () => {
  const p = planRouter(routerConfig());
  assert.equal(p.arms[0].inputs.coldDisabledBy, 'volumes-repo-unlisted');
  assert.equal(p.arms[1].inputs.coldDisabledBy, '');
  assert.equal(p.arms[0].inputs.runsOn, '["ci-router","4cpu","volumes-off"]');
  assert.equal(p.arms[1].inputs.runsOn, '["ci-router","4cpu"]');
  assert.throws(() => planRouter(routerConfig((c) => { delete c.offerings[0].arms[0].coldDisabledBy; })), /coldDisabledBy/);
  assert.throws(() => planRouter(routerConfig((c) => { c.offerings[0].arms[0].coldDisabledBy = 'pool-flag-off'; })), /coldDisabledBy/);
  assert.throws(() => planRouter(routerConfig((c) => { c.offerings[0].arms[0].coldDisabledBy = 'made-up'; })), /coldDisabledBy/);
  assert.throws(() => planRouter(routerConfig((c) => { delete c.offerings[0].arms[0].runsOn; })), /distinct/);
  // the same labels in another order, or as a string and a one-item list, are the same labels
  assert.throws(() => planRouter(routerConfig((c) => { c.offerings[0].arms[0].runsOn = ['4cpu', 'ci-router']; })), /distinct/);
  assert.throws(() => planRouter(routerConfig((c) => { c.offerings[0].runsOn = 'ci-router'; c.offerings[0].arms[0].runsOn = ['ci-router']; })), /distinct/);
  for (const [backend, control] of [['ci-router-stopped-pool', 'pool-flag-off'], ['ci-router-fork-warm', 'fork-flag-off'], ['ci-router-snapshot-resume', 'image-stock']]) {
    const cfg = routerConfig((c) => { c.offerings[0].arms[1].backend = backend; c.offerings[0].arms[0].coldDisabledBy = control; });
    assert.equal(planRouter(cfg).arms[0].inputs.coldDisabledBy, control);
  }
});

test('a window abort leaves a marker naming the arms that were dispatched, in stderr and in --out', async () => {
  const { main } = await import('./repush-slot.mjs');
  const { readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'abandon-'));
  const cfg = join(dir, 'cohort.json');
  writeFileSync(cfg, JSON.stringify(config()));
  const outFile = join(dir, 'slot.json');
  const gh = fakeGitHub();
  let t = 0;
  const errs = [];
  await assert.rejects(
    () => main(['--config', cfg, '--offering', 'github-hosted-4vcpu', '--slot-index', '0', '--slot-id', 'a1-1', '--edit-id', 'e1', '--max-arms', '5', '--max-usd', '5', '--out', outFile], { GITHUB_TOKEN: 'tok' }, () => {}, (e) => errs.push(e), { fetchFn: gh.fetchFn, sleep: async () => {}, now: () => (t += 40_000), pollMs: 1 }),
    /one minute/,
  );
  const marker = JSON.parse(readFileSync(outFile, 'utf8'));
  assert.deepEqual(marker, {
    schema: 'repush-slot-abandoned-v1',
    slotId: 'a1-1',
    cohort: 'A1',
    planned: 2,
    reason: 'one-minute-window',
    dispatched: [{ phase: 'measure', arm: 'cold', armOrder: 1, runId: 9001 }],
  });
  assert.ok(errs.join('').includes('"slot abandoned"') || errs.join('').includes('repush-slot-abandoned-v1'));
  assert.ok(!JSON.stringify(marker).includes('tok'));
});

test('a cache-step offering carries no cold-disable claim', () => {
  const cfg = config();
  cfg.offerings[0].arms[0].coldDisabledBy = 'volumes-repo-unlisted';
  assert.throws(() => parseCohortConfig(cfg), /coldDisabledBy/);
});

// ---- the CLI

function cli(args, env = {}, cwd) {
  return spawnSync(process.execPath, [script, ...args], { cwd, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
}

function workdir() {
  const dir = mkdtempSync(join(tmpdir(), 'repush-slot-'));
  const cfg = join(dir, 'cohort.json');
  writeFileSync(cfg, JSON.stringify(config()));
  const cwd = mkdtempSync(join(tmpdir(), 'repush-cwd-'));
  return { cfg, cwd, dir };
}

test('--dry-run prints the plan, needs no token, touches no network and writes nothing', () => {
  const { cfg, cwd } = workdir();
  const r = cli(['--config', cfg, '--offering', 'github-hosted-4vcpu', '--slot-index', '1', '--slot-id', 'a1-1', '--edit-id', 'e-1', '--max-arms', '5', '--max-usd', '5', '--dry-run'], { GITHUB_API_URL: 'https://api.invalid' }, cwd);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dry run/i);
  assert.match(r.stdout, /prime warm github-actions-cache/);
  assert.match(r.stdout, /measure 1 warm github-actions-cache/);
  assert.match(r.stdout, /measure 2 cold/);
  assert.match(r.stdout, /estimated 0\.15 USD/);
  assert.deepEqual(readdirSync(cwd), []);
});

test('--dry-run still refuses above a cap, so the preview matches what a live run would do', () => {
  const { cfg, cwd } = workdir();
  const r = cli(['--config', cfg, '--offering', 'github-hosted-4vcpu', '--slot-index', '0', '--max-arms', '1', '--max-usd', '5', '--dry-run'], {}, cwd);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /arm cap/);
  const usd = cli(['--config', cfg, '--offering', 'github-hosted-4vcpu', '--slot-index', '0', '--max-arms', '5', '--max-usd', '0.01', '--dry-run'], {}, cwd);
  assert.notEqual(usd.status, 0);
  assert.match(usd.stderr, /usd cap/i);
});

test('the caps are mandatory parameters', () => {
  const { cfg, cwd } = workdir();
  const r = cli(['--config', cfg, '--offering', 'github-hosted-4vcpu', '--slot-index', '0', '--dry-run'], {}, cwd);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--max-arms/);
});

test('a live run without a token stops, and a token is never printed', () => {
  const { cfg, cwd } = workdir();
  const args = ['--config', cfg, '--offering', 'github-hosted-4vcpu', '--slot-index', '0', '--max-arms', '5', '--max-usd', '5'];
  const none = cli(args, {}, cwd);
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /GITHUB_TOKEN/);
  const token = 'ghp_SECRETSECRETSECRETSECRET1234567890';
  const r = cli(args, { GITHUB_TOKEN: token, GITHUB_API_URL: 'https://127.0.0.1:1' }, cwd);
  assert.notEqual(r.status, 0);
  assert.ok(!r.stdout.includes(token) && !r.stderr.includes(token));
  assert.deepEqual(readdirSync(cwd), []);
});

test('every cohort config in bench/repush-cohorts parses and plans against routes.json', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const { readRoutes } = await import('./plan.mjs');
  const dir = join(dirname(script), 'repush-cohorts');
  const live = readRoutes(join(dirname(script), '..', 'routes.json'));
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 1);
  for (const f of files) {
    const cfg = parseCohortConfig(JSON.parse(readFileSync(join(dir, f), 'utf8')));
    for (const o of cfg.offerings) {
      for (const slotIndex of [0, 1]) {
        const p = planSlot(cfg, { offering: o.route, slotIndex, routes: live });
        assert.ok(p.arms.length >= 2, `${f} ${o.route}`);
        assert.doesNotThrow(() => checkCaps(p, { maxArms: 10, maxUsd: 100 }));
      }
    }
  }
});
