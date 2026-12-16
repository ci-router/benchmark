// Dispatches the arms of one re-push slot through the GitHub API. No dependencies.
//
// One invocation = one slot on one offering: a prime for every warm arm (waited, not scored),
// then the measured arms back to back in the alternated order (ABBA across slots), then wait
// for them all and print the run ids. It never dispatches more arms than --max-arms and never
// plans more than --max-usd, and --dry-run prints the plan without touching the network or disk.
//
// Usage:
//   node bench/repush-slot.mjs --config <cohort.json> --offering <routeId> --slot-index <n> \
//     --max-arms <n> --max-usd <x> [--slot-id <id>] [--edit-id <id>] [--dry-run] \
//     [--timeout-minutes <n>] [--out <file>]
// Environment: GITHUB_TOKEN (never printed), GITHUB_API_URL (default https://api.github.com).
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRoutes } from './plan.mjs';
import {
  ARMS,
  COHORT_RE,
  COLD_CONTROLS,
  DIRECT_BACKENDS,
  DIRECT_COHORT,
  EDIT_ID_RE,
  ID_RE,
  ROUTER_SIDE_BACKENDS,
  RUNS_ON_RE,
  SLOT_ID_RE,
  WARM_BACKENDS,
  WORKLOADS,
  jobName,
  parseRepushName,
} from './repush-shared.mjs';

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const WORKFLOW_FILE = 'repush.yml';
const WINDOW_SECONDS = 60;

function fail(message) {
  throw new Error(message);
}

const MICRO = 1e6;

/** USD to whole micro-dollars, or null when the amount has more than six decimals (it could hide in a rounding). */
function toMicroUsd(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return null;
  const micro = Math.round(usd * MICRO);
  return Math.abs(usd * MICRO - micro) < 1e-6 ? micro : null;
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// One label, or a list of up to five labels (a self-hosted runner group, for example).
/** The labels of a runsOn value as a sorted list, so reordering or one-item lists cannot hide equality. */
const labelsOf = (value) => [value].flat().sort();

function runsOnOf(value, where) {
  const labels = Array.isArray(value) ? value : [value];
  if (labels.length < 1 || labels.length > 5 || labels.some((l) => typeof l !== 'string' || !RUNS_ON_RE.test(l))) fail(`${where}: bad runsOn`);
  return value;
}

/** Validate a cohort config and return it in one normalized shape. */
export function parseCohortConfig(raw) {
  if (!isObject(raw)) fail('cohort config must be an object');
  if (typeof raw.cohort !== 'string' || !COHORT_RE.test(raw.cohort)) fail('bad cohort');
  if (!WORKLOADS.includes(raw.workload)) fail(`bad workload (supported: ${WORKLOADS.join(', ')})`);
  const repository = raw.repository ?? 'ci-router/benchmark';
  if (typeof repository !== 'string' || !REPO_RE.test(repository)) fail('bad repository');
  const ref = raw.ref ?? 'main';
  if (ref !== 'main') fail('bad ref: the workflow runs paid jobs from main only');
  const workflow = raw.workflow ?? WORKFLOW_FILE;
  if (workflow !== WORKFLOW_FILE) fail(`bad workflow: only ${WORKFLOW_FILE}`);
  if (!Array.isArray(raw.offerings) || raw.offerings.length === 0) fail('offerings must be a non-empty array');
  const seen = new Set();
  const offerings = raw.offerings.map((o, i) => {
    const where = `offerings[${i}]`;
    if (!isObject(o)) fail(`${where} must be an object`);
    if (typeof o.route !== 'string' || !ID_RE.test(o.route)) fail(`${where}: bad route`);
    if (seen.has(o.route)) fail(`${where}: duplicate route ${o.route}`);
    seen.add(o.route);
    const runsOn = runsOnOf(o.runsOn, where);
    const microPerRun = toMicroUsd(o.estimatedUsdPerRun);
    if (microPerRun === null) fail(`${where}: estimatedUsdPerRun must be USD, 0 or more, with at most six decimals`);
    if (!Array.isArray(o.arms)) fail(`${where}: arms must be an array`);
    const arms = o.arms.map((a, j) => {
      const aw = `${where}.arms[${j}]`;
      if (!isObject(a) || !ARMS.includes(a.arm)) fail(`${aw}: bad arm`);
      const label = a.runsOn === undefined ? runsOn : runsOnOf(a.runsOn, aw);
      if (a.arm === 'cold') {
        if (a.backend !== undefined && a.backend !== null) fail(`${aw}: a cold arm has no backend`);
        if (a.coldDisabledBy !== undefined && !Object.values(COLD_CONTROLS).includes(a.coldDisabledBy)) fail(`${aw}: bad coldDisabledBy`);
        return { arm: 'cold', backend: null, runsOn: label, coldDisabledBy: a.coldDisabledBy ?? null };
      }
      if (a.coldDisabledBy !== undefined) fail(`${aw}: coldDisabledBy belongs to the cold arm`);
      if (!WARM_BACKENDS.includes(a.backend)) fail(`${aw}: bad backend`);
      if (DIRECT_BACKENDS.includes(a.backend) && raw.cohort !== DIRECT_COHORT) {
        fail(`${aw}: a direct provider feature belongs to cohort ${DIRECT_COHORT} only`);
      }
      return { arm: 'warm', backend: a.backend, runsOn: label };
    });
    if (arms.filter((a) => a.arm === 'cold').length !== 1) fail(`${where}: exactly one cold arm per slot`);
    const warm = arms.filter((a) => a.arm === 'warm');
    if (warm.length === 0) fail(`${where}: at least one warm arm per slot`);
    if (new Set(warm.map((a) => a.backend)).size !== warm.length) fail(`${where}: duplicate warm backend`);
    // A mechanism switched on the router cannot be left off by omitting a step: the cold arm must name the
    // documented control that turns it off, and reach it through a label of its own.
    const cold = arms.find((a) => a.arm === 'cold');
    const routerSide = warm.filter((a) => ROUTER_SIDE_BACKENDS.includes(a.backend));
    if (routerSide.length === 0 && cold.coldDisabledBy !== null) fail(`${where}: coldDisabledBy only applies next to a router-side warm arm`);
    for (const w of routerSide) {
      if (cold.coldDisabledBy !== COLD_CONTROLS[w.backend]) fail(`${where}: the cold arm needs coldDisabledBy "${COLD_CONTROLS[w.backend]}" for ${w.backend}`);
      if (JSON.stringify(labelsOf(cold.runsOn)) === JSON.stringify(labelsOf(w.runsOn))) fail(`${where}: the cold arm needs a runsOn distinct from the ${w.backend} arm, so the control can differ per arm`);
    }
    return { route: o.route, routed: o.routed === true, runsOn, estimatedMicroUsdPerRun: microPerRun, arms };
  });
  return { cohort: raw.cohort, workload: raw.workload, repository, ref, workflow, offerings };
}

/** The arms in execution order: as listed on even slots, reversed on odd ones. */
export function armOrderFor(arms, slotIndex) {
  if (!Number.isInteger(slotIndex) || slotIndex < 0) fail('slotIndex must be a non-negative integer');
  const ordered = slotIndex % 2 === 0 ? [...arms] : [...arms].reverse();
  return ordered.map((a, i) => ({ ...a, armOrder: i + 1 }));
}

const pad = (n) => String(n).padStart(2, '0');
const hex = (bytes) => randomBytes(bytes).toString('hex');

// Short ids: the identifier scan of the results rejects a long digit run, a 40-hex string or a slug shape.
/** A slot id unique per call: cohort, day and six random hex digits, such as a1-20261209-3f9a1c. */
export function defaultSlotId(cohort, date = new Date(), random = () => hex(3)) {
  const day = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;
  return `${cohort.toLowerCase()}-${day}-${random()}`;
}

/** A short edit id, such as e3f9a. One per slot, shared by every arm. */
export function defaultEditId(random = () => hex(2)) {
  return `e${random()}`;
}

function inputsOf(config, offering, slotId, editId, phase, arm) {
  return {
    phase,
    route: offering.route,
    runsOn: JSON.stringify(arm.runsOn),
    arm: arm.arm,
    backend: arm.backend ?? '',
    slotId,
    editId,
    armOrder: String(arm.armOrder),
    cohort: config.cohort,
    workload: config.workload,
    coldDisabledBy: arm.arm === 'cold' ? (arm.coldDisabledBy ?? '') : '',
  };
}

/** Everything one invocation would dispatch, validated; nothing is sent. */
export function planSlot(config, { offering: routeId, slotIndex, slotId, editId, routes, now = new Date() }) {
  const offering = config.offerings.find((o) => o.route === routeId);
  if (!offering) fail(`no offering ${JSON.stringify(String(routeId).slice(0, 63))} in the cohort config`);
  const labels = [offering.runsOn, ...offering.arms.map((a) => a.runsOn)].map((l) => JSON.stringify(l ?? ''));
  if (labels.some((l) => /avrea/i.test(l))) fail(`${offering.route}: Avrea is disabled, no slot runs on it`);
  if (labels.some((l) => /groundbox/i.test(l))) fail(`${offering.route}: Groundbox is disabled, no slot runs on it`);
  const disabledListed = routes.find((r) => r.id === offering.route);
  if (disabledListed && !disabledListed.enabled) fail(`route ${offering.route} is not enabled in routes.json`);
  if (!offering.routed) {
    const listed = routes.find((r) => r.id === offering.route);
    if (!listed) fail(`route ${offering.route} is not in routes.json (mark the offering routed for a router route)`);
    if (!listed.enabled) fail(`route ${offering.route} is not enabled in routes.json`);
  }
  const id = slotId ?? defaultSlotId(config.cohort, now);
  if (!SLOT_ID_RE.test(id)) fail('bad slotId');
  const edit = editId ?? defaultEditId();
  if (!EDIT_ID_RE.test(edit)) fail('bad editId');
  const ordered = armOrderFor(offering.arms, slotIndex);
  const describe = (phase, arm) => {
    const inputs = inputsOf(config, offering, id, edit, phase, arm);
    return {
      phase,
      arm: arm.arm,
      backend: arm.backend,
      armOrder: arm.armOrder,
      runsOn: arm.runsOn,
      inputs,
      runName: jobName({ phase, cohort: config.cohort, slotId: id, arm: arm.arm, armOrder: arm.armOrder, backend: arm.backend, editId: edit, route: offering.route }),
    };
  };
  const arms = ordered.map((a) => describe('measure', a));
  const primes = ordered.filter((a) => a.arm === 'warm').map((a) => describe('prime', a));
  return {
    cohort: config.cohort,
    slotId: id,
    editId: edit,
    workload: config.workload,
    route: offering.route,
    repository: config.repository,
    ref: config.ref,
    workflow: config.workflow,
    slotIndex,
    sequential: offering.routed === true,
    primes,
    arms,
    estimatedMicroUsd: (arms.length + primes.length) * offering.estimatedMicroUsdPerRun,
    estimatedUsd: ((arms.length + primes.length) * offering.estimatedMicroUsdPerRun) / MICRO,
  };
}

/** Refuse a plan above the caps. Both caps are required: no default can silently allow spend. */
export function checkCaps(plan, { maxArms, maxUsd }) {
  if (typeof maxArms !== 'number' || !Number.isInteger(maxArms) || maxArms < 1) fail('maxArms must be a positive integer');
  const maxMicro = toMicroUsd(maxUsd);
  if (maxMicro === null || maxMicro <= 0) fail('maxUsd must be a positive number with at most six decimals');
  if (plan.arms.length > maxArms) fail(`arm cap: the slot has ${plan.arms.length} arms, the cap is ${maxArms}`);
  if (plan.estimatedMicroUsd > maxMicro) fail(`usd cap: the slot is estimated at ${plan.estimatedUsd} USD, the cap is ${maxUsd}`);
}

/** The workflow_dispatch request body of one planned run. */
export function dispatchBody(plan, run) {
  return { ref: plan.ref, inputs: run.inputs };
}

function headers(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ci-benchmark-repush',
  };
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Prime, dispatch, wait. `deps` is injectable for tests:
 * { fetchFn, sleep, now, pollMs, timeoutMs }. Returns { slotId, cohort, runs, windowSeconds }.
 * A failed prime throws before any measured arm is sent; a failed measured arm is returned.
 */
export async function runSlot(plan, ctx, deps = {}) {
  const { fetchFn = fetch, sleep = realSleep, now = Date.now, pollMs = 20_000, timeoutMs = 90 * 60_000 } = deps;
  const base = `${ctx.apiUrl}/repos/${ctx.repo}`;
  const call = async (path, init = {}) => fetchFn(`${base}${path}`, { ...init, headers: headers(ctx.token) });
  const claimed = new Set();

  const dispatch = async (run) => {
    const sentAt = now();
    const res = await call(`/actions/workflows/${plan.workflow}/dispatches`, { method: 'POST', body: JSON.stringify(dispatchBody(plan, run)) });
    if (!res.ok) fail(`dispatch of ${run.runName} answered ${res.status}`);
    // GitHub answers a dispatch with the run id (200) or, on older behaviour, with nothing (204).
    let runId = null;
    if (res.status === 200) {
      const body = await res.json().catch(() => null);
      if (Number.isSafeInteger(body?.workflow_run_id) && body.workflow_run_id > 0) runId = body.workflow_run_id;
    }
    return { ...run, sentAt, dispatchedAt: now(), runId };
  };

  const locate = async (sent) => {
    if (sent.runId !== null) {
      claimed.add(sent.runId);
      return sent.runId;
    }
    const created = new Date(sent.sentAt - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const query = new URLSearchParams({ event: 'workflow_dispatch', branch: plan.ref, created: `>=${created}`, per_page: '50' });
    let waited = 0;
    const limit = Math.min(timeoutMs, 5 * 60_000);
    for (;;) {
      const res = await call(`/actions/workflows/${plan.workflow}/runs?${query}`);
      if (!res.ok) fail(`run list answered ${res.status}`);
      const body = await res.json();
      const hit = (Array.isArray(body?.workflow_runs) ? body.workflow_runs : []).find(
        (r) => r && r.display_title === sent.runName && Number.isSafeInteger(r.id) && !claimed.has(r.id),
      );
      if (hit) {
        claimed.add(hit.id);
        return hit.id;
      }
      if (waited >= limit) fail(`could not find the run for ${sent.runName}`);
      await sleep(pollMs);
      waited += pollMs;
    }
  };

  const finish = async (runId, expectedName) => {
    let waited = 0;
    for (;;) {
      const res = await call(`/actions/runs/${runId}`);
      if (!res.ok) fail(`run ${runId} answered ${res.status}`);
      const body = await res.json();
      if (typeof body?.display_title === 'string' && body.display_title !== expectedName) fail(`run ${runId} is not the run it dispatched`);
      if (body?.status === 'completed') return typeof body.conclusion === 'string' ? body.conclusion : null;
      if (waited >= timeoutMs) fail(`timed out waiting for run ${runId}`);
      await sleep(pollMs);
      waited += pollMs;
    }
  };

  const summary = (sent, runId, conclusion) => ({
    phase: sent.phase,
    arm: sent.arm,
    backend: sent.backend,
    armOrder: sent.armOrder,
    runId,
    conclusion,
    runName: sent.runName,
  });

  // A slot id names one slot. A second slot under the same id would share cache keys and run names.
  for (let page = 1; page <= 3; page++) {
    const res = await call(`/actions/workflows/${plan.workflow}/runs?${new URLSearchParams({ event: 'workflow_dispatch', per_page: '100', page: String(page) })}`);
    if (!res.ok) fail(`run list answered ${res.status}`);
    const list = (await res.json())?.workflow_runs;
    const used = (Array.isArray(list) ? list : []).find((r) => parseRepushName(r?.display_title)?.slotId === plan.slotId);
    if (used) fail(`slot id ${plan.slotId} is already used by run ${used.id}; pick another --slot-id`);
    if (!Array.isArray(list) || list.length < 100) break;
  }

  const runs = [];
  for (const prime of plan.primes) {
    const sent = await dispatch(prime);
    const runId = await locate(sent);
    const conclusion = await finish(runId, sent.runName);
    runs.push(summary(sent, runId, conclusion));
    if (conclusion !== 'success') fail(`the ${prime.backend} prime ended ${conclusion} (run ${runId}); no measured arm was dispatched`);
  }

  const sentArms = [];
  const outOfWindow = async (why, dispatchedAll) => {
    const known = [];
    for (const sent of sentArms) known.push(sent.runId ?? (await locate(sent).catch(() => null)));
    const names = sentArms.map((sent, i) => `${sent.phase} ${sent.arm} ${sent.armOrder}${known[i] ? ` run ${known[i]}` : ''}`).join(', ');
    const err = new Error(
      `the arms were not submitted within one minute (${why}); ` +
        `${dispatchedAll ? 'all arms were dispatched, discard this slot' : 'no further arm was dispatched'}; dispatched: ${names}`,
    );
    // What is already running cannot be recalled: leave a record of it, so the slot is never mistaken for a valid one.
    err.abandoned = {
      schema: 'repush-slot-abandoned-v1',
      slotId: plan.slotId,
      cohort: plan.cohort,
      planned: plan.arms.length,
      reason: 'one-minute-window',
      dispatched: sentArms.map((sent, i) => ({ phase: sent.phase, arm: sent.arm, armOrder: sent.armOrder, runId: known[i] ?? null })),
    };
    throw err;
  };
  if (plan.sequential) {
    // Two queued jobs with the same labels can be handed each other's runner (the receipt says `rebound`), which moves a
    // router-side arm's per-VM cache setup to the wrong job. A routed slot therefore has one job in the queue at a time.
    for (const arm of plan.arms) {
      const sent = await dispatch(arm);
      sentArms.push(sent);
      const runId = await locate(sent);
      runs.push(summary(sent, runId, await finish(runId, sent.runName)));
    }
    const windowSeconds = (now() - sentArms[0].sentAt) / 1000;
    return { slotId: plan.slotId, cohort: plan.cohort, runs, windowSeconds, sequential: true };
  }
  for (const arm of plan.arms) {
    if (sentArms.length > 0 && now() - sentArms[0].sentAt > WINDOW_SECONDS * 1000) await outOfWindow('the window passed before the next arm', false);
    sentArms.push(await dispatch(arm));
  }
  if (sentArms.at(-1).dispatchedAt - sentArms[0].sentAt > WINDOW_SECONDS * 1000) await outOfWindow('the last arm was accepted too late', true);
  const ids = [];
  for (const sent of sentArms) ids.push(await locate(sent));
  const conclusions = await Promise.all(ids.map((id, i) => finish(id, sentArms[i].runName)));
  sentArms.forEach((sent, i) => runs.push(summary(sent, ids[i], conclusions[i])));

  const windowSeconds = (sentArms.at(-1).dispatchedAt - sentArms[0].sentAt) / 1000;
  return { slotId: plan.slotId, cohort: plan.cohort, runs, windowSeconds };
}

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
}

function requiredNumber(argv, name, integer) {
  const raw = arg(argv, name);
  if (raw === undefined || !/^[0-9]+(\.[0-9]+)?$/.test(raw)) fail(`--${name} is required (a positive ${integer ? 'integer' : 'number'})`);
  const n = Number(raw);
  if (integer && !Number.isInteger(n)) fail(`--${name} is required (a positive integer)`);
  return n;
}

function describePlan(plan, caps, dry) {
  const lines = [];
  if (dry) lines.push('dry run: nothing is dispatched and nothing is written');
  lines.push(`slot ${plan.slotId} cohort ${plan.cohort} workload ${plan.workload} offering ${plan.route} (slot index ${plan.slotIndex})`);
  lines.push(`edit ${plan.editId}`);
  for (const p of plan.primes) lines.push(`prime ${p.arm} ${p.backend} runsOn ${p.inputs.runsOn}`);
  for (const a of plan.arms) lines.push(`measure ${a.armOrder} ${a.arm}${a.backend ? ` ${a.backend}` : ''} runsOn ${a.inputs.runsOn}`);
  lines.push(`estimated ${plan.estimatedUsd} USD for ${plan.primes.length + plan.arms.length} runs (${plan.arms.length} arms); caps: ${caps.maxArms} arms, ${caps.maxUsd} USD`);
  return lines.join('\n');
}

export async function main(argv, env, out = (s) => process.stdout.write(s), errOut = (s) => process.stderr.write(s), deps = {}) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const dry = argv.includes('--dry-run');
  const configPath = arg(argv, 'config');
  const offering = arg(argv, 'offering');
  if (!configPath || !offering) fail('--config and --offering are required');
  const caps = { maxArms: requiredNumber(argv, 'max-arms', true), maxUsd: requiredNumber(argv, 'max-usd', false) };
  const slotIndex = Number.parseInt(arg(argv, 'slot-index') ?? '', 10);
  if (!/^[0-9]+$/.test(arg(argv, 'slot-index') ?? '')) fail('--slot-index is required (a non-negative integer)');
  const config = parseCohortConfig(JSON.parse(readFileSync(configPath, 'utf8')));
  const plan = planSlot(config, {
    offering,
    slotIndex,
    slotId: arg(argv, 'slot-id'),
    editId: arg(argv, 'edit-id'),
    routes: readRoutes(join(root, 'routes.json')),
  });
  checkCaps(plan, caps);
  out(`${describePlan(plan, caps, dry)}\n`);
  if (dry) return;

  const token = env.GITHUB_TOKEN;
  if (!token) fail('GITHUB_TOKEN is not set');
  const apiUrl = (env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
  if (!/^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._/-]*)?$/.test(apiUrl)) fail('GITHUB_API_URL is not an https URL');
  const minutes = arg(argv, 'timeout-minutes');
  if (minutes !== undefined && !/^[1-9][0-9]{0,3}$/.test(minutes)) fail('--timeout-minutes must be an integer');
  const outFile = arg(argv, 'out');
  let result;
  try {
    result = await runSlot(plan, { apiUrl, token, repo: plan.repository, ref: plan.ref, workflow: plan.workflow }, { ...(minutes ? { timeoutMs: Number(minutes) * 60_000 } : {}), ...deps });
  } catch (err) {
    if (err.abandoned) {
      const text = `${JSON.stringify(err.abandoned)}\n`;
      errOut(`repush-slot: slot abandoned: ${text}`);
      if (outFile) writeFileSync(outFile, `${JSON.stringify(err.abandoned, null, 2)}\n`);
    }
    throw err;
  }
  const text = `${JSON.stringify(result, null, 2)}\n`;
  out(text);
  if (outFile) writeFileSync(outFile, text);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).catch((err) => {
    process.stderr.write(`repush-slot: ${err.message}\n`);
    process.exit(1);
  });
}
