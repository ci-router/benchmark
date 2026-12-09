// Builds re-push rows (contract v1) from finished runs of the re-push workflow. No dependencies.
//
// Trust model, as in collect.mjs: the job name, step timings and conclusions come from GitHub's
// API. The identity of a row (slot, arm, order, edit, backend, route) comes from the job NAME, which
// is built from validated dispatch inputs, and must equal the run's title. The artifact (repush.json,
// fingerprint.json) and the optional receipts file are untrusted data: they are parsed against a
// schema, only known fields survive, and nothing in them is ever used in a path or a command. An
// artifact that describes another arm is dropped. A failed, cancelled or fallback arm is never dropped:
// it is a row whose conclusion or reuse says so. Unknown is null, never 0.
//
// Usage (environment: GITHUB_TOKEN, GITHUB_API_URL optional, GITHUB_REPOSITORY optional):
//   node bench/repush-collect.mjs --runs <id,id,...> --artifacts <dir> --out <dir> \
//     [--receipts <file>] [--abandoned <marker.json>] [--repo owner/name] [--visibility public|private]
// The visibility comes from the repository's own private flag; --visibility must agree with it and is
// required only when the flag cannot be read.
// Artifacts: download each run first, for example `gh run download <id> --dir <dir>/<id>`. The files
// are read from <dir>/<id>/<artifact name>/ (or <dir>/<id>/ when GitHub flattened a single artifact).
// Writes, in the layout the publication reads: a public repository's rows to
// <out>/results/<suite>/<runId>-<attempt>.jsonl, a private repository's rows to
// <out>/internal/<suite>/repush.jsonl, and the checks to <out>/repush-checks.json.
// Nothing here pushes: publishing the output is a separate, explicit step (bench/publish.sh
// is append-only and takes only results/ and raw/).
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONCLUSIONS, fetchJobs, readFingerprintFile, readSuiteVersion, secondsBetween, stepSeconds, toIso } from './collect.mjs';
import {
  ARMS,
  COHORT_RE,
  COLD_CONTROLS,
  DIRECT_BACKENDS,
  DIRECT_COHORT,
  EDIT_ID_RE,
  ID_RE,
  MAX_ARM_ORDER,
  ROUTER_SIDE_BACKENDS,
  SLOT_ID_RE,
  WARM_BACKENDS,
  WORKLOADS,
  artifactName,
  cacheKey,
  parseRepushName,
} from './repush-shared.mjs';

export const WORKFLOW_PATH = '.github/workflows/repush.yml';
export const MAX_ARTIFACT_BYTES = 8192;
export const MAX_RECEIPTS_BYTES = 1024 * 1024;
const MAX_BYTES = 10 * 1024 ** 4;
const MAX_SECONDS = 24 * 3600;
const PRINTABLE_RE = /^[\x20-\x7e]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const RESTORE_STEPS = ['restore cache', 'mount sticky disk', 'mount cache volume'];
const SAVE_STEPS = ['Post mount sticky disk', 'Post mount cache volume'];
const MECHANISM_STEPS = ['restore cache', 'save cache', 'mount sticky disk', 'mount cache volume', ...SAVE_STEPS];
const HIT_BACKENDS = ['ci-router-geo-cache', 'github-actions-cache', 'depot-cache'];

const bool = (v) => (typeof v === 'boolean' ? v : null);
const int = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);
const seconds = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_SECONDS ? v : null);
const token = (v) => (typeof v === 'string' && v.length >= 1 && v.length <= 128 && PRINTABLE_RE.test(v) ? v : null);
const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The artifact of one measured arm, parsed against its schema, or null. */
export function readRepushArtifact(path) {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > MAX_ARTIFACT_BYTES) return null;
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!obj(raw) || raw.schema !== 'repush-arm-v1' || raw.phase !== 'measure') return null;
    if (typeof raw.cohort !== 'string' || !COHORT_RE.test(raw.cohort)) return null;
    if (typeof raw.slotId !== 'string' || !SLOT_ID_RE.test(raw.slotId)) return null;
    if (!ARMS.includes(raw.arm)) return null;
    if (!Number.isInteger(raw.armOrder) || raw.armOrder < 1 || raw.armOrder > MAX_ARM_ORDER) return null;
    if (raw.arm === 'cold' ? raw.backend !== null : !WARM_BACKENDS.includes(raw.backend)) return null;
    if (typeof raw.editId !== 'string' || !EDIT_ID_RE.test(raw.editId)) return null;
    if (typeof raw.route !== 'string' || !ID_RE.test(raw.route)) return null;
    if (!WORKLOADS.includes(raw.workload)) return null;
    const t = obj(raw.timings) ? raw.timings : {};
    const c = obj(raw.cache) ? raw.cache : {};
    return {
      schema: 'repush-arm-v1',
      phase: 'measure',
      cohort: raw.cohort,
      slotId: raw.slotId,
      arm: raw.arm,
      armOrder: raw.armOrder,
      backend: raw.backend,
      editId: raw.editId,
      route: raw.route,
      workload: raw.workload,
      cacheKey: token(raw.cacheKey),
      coldDisabledBy: Object.values(COLD_CONTROLS).includes(raw.coldDisabledBy) ? raw.coldDisabledBy : null,
      timings: {
        restoreSeconds: seconds(t.restoreSeconds),
        setupSeconds: seconds(t.setupSeconds),
        editSeconds: seconds(t.editSeconds),
        workSeconds: seconds(t.workSeconds),
        saveSeconds: seconds(t.saveSeconds),
      },
      cache: { hit: bool(c.hit), restoreBytes: int(c.restoreBytes, 0, MAX_BYTES), markerMatch: bool(c.markerMatch), ours: bool(c.ours) },
    };
  } catch {
    return null;
  }
}

/**
 * Receipts produced elsewhere (the router's job receipts, already redacted), keyed by run id. Known
 * fields only. A run id that appears twice is ambiguous and gets no receipt.
 */
export function parseReceipts(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.receipts) ? raw.receipts : [];
  const map = new Map();
  const dup = new Set();
  for (const r of list.slice(0, 5000)) {
    if (!obj(r) || !Number.isSafeInteger(r.runId) || r.runId < 1) continue;
    if (map.has(r.runId) || dup.has(r.runId)) {
      map.delete(r.runId);
      dup.add(r.runId);
      continue;
    }
    map.set(r.runId, {
      volume: obj(r.volume) ? { restored: bool(r.volume.restored) } : null,
      cache: obj(r.cache) ? { upgraded: bool(r.cache.upgraded), restoreBytes: int(r.cache.restoreBytes, 1, MAX_BYTES) } : null,
      pool: obj(r.pool) ? { claimId: token(r.pool.claimId) } : null,
      fork: obj(r.fork) ? { parentId: token(r.fork.parentId) } : null,
      snapshot: obj(r.snapshot) ? { resumed: bool(r.snapshot.resumed) } : null,
      rebound: bool(r.rebound),
      createAttempted: bool(r.createAttempted),
    });
  }
  return map;
}

/** The driver's abandoned-slot markers (one object or a list), known fields only. */
export function parseAbandoned(raw) {
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const m of list.slice(0, 200)) {
    if (!obj(m) || m.schema !== 'repush-slot-abandoned-v1') continue;
    if (typeof m.slotId !== 'string' || !SLOT_ID_RE.test(m.slotId)) continue;
    const planned = int(m.planned, 1, MAX_ARM_ORDER);
    if (planned === null) continue;
    const dispatched = (Array.isArray(m.dispatched) ? m.dispatched : []).slice(0, MAX_ARM_ORDER).flatMap((d) =>
      obj(d) && ARMS.includes(d.arm) && ['prime', 'measure'].includes(d.phase) && int(d.armOrder, 1, MAX_ARM_ORDER) !== null
        ? [{ phase: d.phase, arm: d.arm, armOrder: d.armOrder, runId: Number.isSafeInteger(d.runId) && d.runId > 0 ? d.runId : null }]
        : [],
    );
    out.push({ slotId: m.slotId, planned, dispatched });
  }
  return out;
}

export function readAbandonedFile(path) {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > 64 * 1024) throw new Error('abandoned file is not a regular file under 64 KB');
  return parseAbandoned(JSON.parse(readFileSync(path, 'utf8')));
}

export function readReceiptsFile(path) {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > MAX_RECEIPTS_BYTES) throw new Error('receipts file is not a regular file under 1 MB');
  return parseReceipts(JSON.parse(readFileSync(path, 'utf8')));
}

// What each router-side mechanism's receipt block says. For a pool or a fork a block with no id is a "no";
// for a volume or a snapshot a block with no answer is "cannot tell".
const RECEIPT_BLOCKS = {
  'ci-router-sticky-volume': { name: 'volume', key: 'restored', nullMeansNo: false, on: (b) => b.restored === true, evidence: 'receipt.volume.restored', no: 'volume-not-restored' },
  'ci-router-stopped-pool': { name: 'pool', key: 'claimId', nullMeansNo: true, on: (b) => b.claimId !== null, evidence: 'pool.claim', no: 'no-pool-claim' },
  'ci-router-fork-warm': { name: 'fork', key: 'parentId', nullMeansNo: true, on: (b) => b.parentId !== null, evidence: 'fork.parent', no: 'no-fork-parent' },
  'ci-router-snapshot-resume': { name: 'snapshot', key: 'resumed', nullMeansNo: false, on: (b) => b.resumed === true, evidence: 'snapshot.resumed', no: 'snapshot-not-resumed' },
};

/** true when the receipt says the mechanism ran, false when it says it did not, null when it says nothing. */
function receiptVerdict(backend, receipt) {
  const t = RECEIPT_BLOCKS[backend];
  const b = receipt?.[t.name] ?? null;
  if (b === null || (!t.nullMeansNo && b[t.key] === null)) return null;
  return t.on(b);
}

const unproven = (reason) => ({ status: 'unproven', evidence: [], reason });
const fallback = (reason) => ({ status: 'fallback', evidence: [], reason });
const proven = (evidence) => ({ status: 'proven', evidence, reason: null });

function negativeCache(cache) {
  if (cache?.hit === false) return 'cache-miss';
  if (cache?.markerMatch === false) return 'marker-mismatch';
  if (cache?.restoreBytes === 0) return 'restore-empty';
  return null;
}

/**
 * Whether a warm arm really reused something. A positive proof, a positive observation of
 * non-reuse (fallback) and "cannot tell" (unproven) are three different answers.
 */
export function deriveReuse(input) {
  if (input.arm === 'cold') return unproven(null);
  const reuse = mechanismReuse(input);
  // What the job recorded before it failed still counts: a miss is a fallback whatever happened after it.
  if (reuse.status === 'fallback') return reuse;
  if (input.conclusion !== 'success') return unproven(`job-${input.conclusion ?? 'unknown'}`);
  return reuse;
}

function mechanismReuse({ backend, artifact, receipt }) {
  const cache = artifact?.cache ?? null;
  switch (backend) {
    case 'ci-router-geo-cache': {
      // Two independent proofs that the router's cache served the restore: its receipt says the cache was
      // upgraded, or the job saw the router's cache URL (a /k/ path; never the URL itself).
      const upgraded = receipt?.cache?.upgraded ?? null;
      const ours = cache?.ours ?? null;
      const bytes = cache?.restoreBytes ?? receipt?.cache?.restoreBytes ?? null;
      const negative = negativeCache(cache) ?? (upgraded === false ? 'cache-not-upgraded' : null) ?? (ours === false ? 'cache-not-ours' : null);
      if (negative) return fallback(negative);
      if (upgraded === true && bytes !== null && bytes > 0) {
        return proven(['cache.upgraded', 'restoreBytes>0', ...(cache?.hit === true ? ['cache.hit'] : []), ...(cache?.markerMatch === true ? ['marker.slot'] : [])]);
      }
      if (ours === true && cache.hit === true && bytes !== null && bytes > 0 && cache.markerMatch === true) {
        return proven(['cache.url', 'restoreBytes>0', 'marker.slot', 'cache.hit']);
      }
      if (ours === true) return unproven('cache-proof-incomplete');
      if (upgraded === null) return unproven(receipt ? 'receipt-without-cache-upgrade' : 'no-receipt');
      return unproven('restore-bytes-unknown');
    }
    case 'github-actions-cache':
    case 'depot-cache': {
      if (!cache) return unproven('no-artifact');
      const negative = negativeCache(cache);
      if (negative) return fallback(negative);
      if (cache.hit === true && cache.restoreBytes !== null && cache.restoreBytes > 0) {
        return proven(['cache.hit', 'restoreBytes>0', ...(cache.markerMatch === true ? ['marker.slot'] : [])]);
      }
      return unproven('restore-bytes-unknown');
    }
    case 'blacksmith-sticky-disk':
    case 'namespace-cache-volume': {
      if (!cache) return unproven('no-artifact');
      const negative = negativeCache(cache);
      if (negative) return fallback(negative);
      if (cache.restoreBytes !== null && cache.restoreBytes > 0 && cache.markerMatch === true) {
        return proven([...(cache.hit === true ? ['cache.hit'] : []), 'restoreBytes>0', 'marker.slot']);
      }
      return unproven('restore-bytes-unknown');
    }
    default: {
      const t = RECEIPT_BLOCKS[backend];
      if (!t) return unproven('unknown-backend');
      if (!receipt) return unproven('no-receipt');
      const verdict = receiptVerdict(backend, receipt);
      if (verdict === null) return unproven(`receipt-without-${t.name}`);
      return verdict ? proven([t.evidence]) : fallback(t.no);
    }
  }
}

function stepConclusionRan(steps, name) {
  if (!Array.isArray(steps)) return false;
  return steps.some((s) => s && typeof s === 'object' && s.name === name && s.conclusion !== 'skipped' && s.status !== 'queued');
}

/** The one named step among `names` that really succeeded, as seconds, else null. */
function oneStepSeconds(steps, names) {
  if (!Array.isArray(steps)) return null;
  const done = names.filter((n) => steps.some((s) => s && typeof s === 'object' && s.name === n && s.conclusion === 'success'));
  return done.length === 1 ? stepSeconds(steps, done[0]) : null;
}

const positive = (v) => (typeof v === 'number' && v > 0 ? v : null);

function sameIdentity(a, b) {
  return ['cohort', 'slotId', 'arm', 'armOrder', 'backend', 'editId', 'route'].every((k) => a[k] === b[k]);
}

/**
 * Turn finished runs into rows and checks. `runs` is [{ run, jobs }] as the API returned them.
 * `ctx`: { suite, repo, visibility, artifactsDir, receipts, warn, readArtifact, readFingerprint }.
 * Returns { rows, checks }; checks are findings about the experiment, never reasons to drop a row.
 */
export function buildRepushRows(runs, ctx) {
  const warn = ctx.warn ?? (() => {});
  const readArtifact = ctx.readArtifact ?? readRepushArtifact;
  const readFingerprint = ctx.readFingerprint ?? readFingerprintFile;
  const receipts = ctx.receipts ?? new Map();
  const rows = [];
  const checks = [];
  const controls = [];
  const coldBy = new Map();
  const flag = (check, extra = {}) => checks.push({ check, ...extra });

  for (const { run, jobs } of runs) {
    const refuse = (what) => {
      warn(`refusing run ${String(run?.id).slice(0, 20)}: ${what}`);
      flag('refused-run', { runId: Number.isSafeInteger(run?.id) ? run.id : null, detail: what });
    };
    if (!run || typeof run !== 'object' || !Number.isSafeInteger(run.id) || run.id < 1) {
      refuse('the run could not be read');
      continue;
    }
    if (run.path !== WORKFLOW_PATH) {
      refuse('not the re-push workflow');
      continue;
    }
    if (typeof run.head_repository?.full_name !== 'string' || run.head_repository.full_name.toLowerCase() !== ctx.repo.toLowerCase()) {
      refuse('from another repository');
      continue;
    }
    if (run.head_branch !== 'main') {
      refuse('not on main');
      continue;
    }
    if (run.event !== 'workflow_dispatch') {
      refuse('not started by a dispatch');
      continue;
    }
    const runIdentity = parseRepushName(run.display_title);

    for (const job of Array.isArray(jobs) ? jobs : []) {
      if (!job || typeof job !== 'object' || typeof job.name !== 'string' || !job.name.startsWith('repush ')) continue;
      const id = parseRepushName(job.name);
      if (!id) {
        warn(`skipping a job with a malformed name ${JSON.stringify(job.name.slice(0, 80))}`);
        continue;
      }
      if (id.phase !== 'measure') continue;
      // Paid work happens on attempt 1 only; the jobs handed in must be that attempt, whatever the run's latest is.
      if ((job.run_attempt ?? 1) !== 1) {
        refuse('the job is not from attempt 1');
        continue;
      }
      if (job.run_id !== run.id || !runIdentity || !(runIdentity.phase === id.phase && sameIdentity(runIdentity, id))) {
        refuse('the job does not belong to this run title');
        continue;
      }
      if (job.status !== 'completed') {
        warn(`skipping unfinished job of run ${run.id}`);
        flag('unfinished-job', { runId: run.id, slotId: id.slotId });
        continue;
      }

      const dir = join(ctx.artifactsDir, String(run.id), artifactName(id));
      let artifact = readArtifact(join(dir, 'repush.json')) ?? readArtifact(join(ctx.artifactsDir, String(run.id), 'repush.json'));
      if (artifact && !sameIdentity(artifact, id)) {
        flag('artifact-identity-mismatch', { runId: run.id, slotId: id.slotId });
        artifact = null;
      }
      const fingerprint = readFingerprint(join(dir, 'fingerprint.json')) ?? readFingerprint(join(ctx.artifactsDir, String(run.id), 'fingerprint.json'));
      const warm = id.arm === 'warm';
      const receipt = receipts.get(run.id) ?? null;
      const conclusion = CONCLUSIONS.has(job.conclusion) ? job.conclusion : null;
      const reuse = deriveReuse({ arm: id.arm, backend: id.backend, conclusion, artifact, receipt });
      if (receipt && (receipt.rebound === true || receipt.createAttempted === false)) flag('arm-runner-rebound', { runId: run.id, slotId: id.slotId });

      if (!warm) {
        if (MECHANISM_STEPS.some((n) => stepConclusionRan(job.steps, n))) flag('cold-arm-ran-cache-step', { runId: run.id, slotId: id.slotId });
        if (artifact?.cacheKey) flag('cold-arm-has-cache-key', { runId: run.id, slotId: id.slotId });
      } else if (artifact) {
        if (artifact.cacheKey && !artifact.cacheKey.includes(id.slotId)) flag('cache-key-not-slot-unique', { runId: run.id, slotId: id.slotId });
        if (artifact.cacheKey !== cacheKey({ slotId: id.slotId, backend: id.backend, workload: artifact.workload })) flag('cache-key-mismatch', { runId: run.id, slotId: id.slotId });
      }
      if (warm && DIRECT_BACKENDS.includes(id.backend) && id.cohort !== DIRECT_COHORT) flag('direct-backend-outside-a1', { runId: run.id, slotId: id.slotId });

      const restoreApi = warm ? oneStepSeconds(job.steps, RESTORE_STEPS) : null;
      const saveApi = warm ? oneStepSeconds(job.steps, SAVE_STEPS) : null;
      const restoreBytesRaw = warm ? (artifact?.cache.restoreBytes ?? receipt?.cache?.restoreBytes ?? null) : null;
      coldBy.set(`${id.cohort} ${id.slotId} ${id.arm}`, artifact?.coldDisabledBy ?? null);
      const row = {
        suite: ctx.suite,
        scenario: 'repush',
        cohort: id.cohort,
        slotId: id.slotId,
        arm: id.arm,
        armOrder: id.armOrder,
        editId: id.editId,
        route: id.route,
        workload: artifact?.workload ?? null,
        rep: 1,
        cacheMode: warm ? 'warm' : 'cold',
        cacheBackend: warm ? id.backend : null,
        runId: run.id,
        ...(ctx.visibility === 'private'
          ? {
              population: 'INTERNAL',
              runUrl: null,
              runRef: { actionsRepository: ctx.repo, visibility: 'private', evidence: 'redacted-run' },
            }
          : { runUrl: `https://github.com/${ctx.repo}/actions/runs/${run.id}/attempts/1` }),
        attempt: 1,
        conclusion,
        jobCreatedAt: toIso(job.created_at),
        jobStartedAt: toIso(job.started_at),
        jobCompletedAt: toIso(job.completed_at),
        fullSeconds: secondsBetween(job.created_at, job.completed_at),
        waitSeconds: secondsBetween(job.created_at, job.started_at),
        setupSeconds: stepSeconds(job.steps, 'setup') ?? positive(artifact?.timings.setupSeconds),
        workSeconds: stepSeconds(job.steps, 'work') ?? positive(artifact?.timings.workSeconds),
        restoreSeconds: warm ? (restoreApi ?? positive(artifact?.timings.restoreSeconds)) : null,
        restoreBytes: restoreBytesRaw !== null && restoreBytesRaw > 0 ? restoreBytesRaw : null,
        saveSeconds: warm ? (saveApi ?? positive(artifact?.timings.saveSeconds)) : null,
        costUsd: null,
        reuse,
        fingerprint,
        headSha: typeof job.head_sha === 'string' && SHA_RE.test(job.head_sha) ? job.head_sha : null,
        jobId: Number.isSafeInteger(job.id) && job.id > 0 ? job.id : null,
      };
      rows.push(row);
    }
  }

  rows.sort((a, b) => a.slotId.localeCompare(b.slotId) || a.armOrder - b.armOrder || a.runId - b.runId);

  const slots = new Map();
  for (const r of rows) {
    const key = `${r.cohort} ${r.slotId}`;
    if (!slots.has(key)) slots.set(key, []);
    slots.get(key).push(r);
  }
  for (const group of slots.values()) {
    const slotId = group[0].slotId;
    const known = new Set(group.map((r) => r.workload).filter((w) => w !== null));
    if (known.size > 1) flag('slot-workload-mismatch', { slotId });
    else if (known.size === 0) flag('slot-workload-unknown', { slotId });
    else if (known.size === 1) {
      for (const r of group) {
        if (r.workload === null) {
          r.workload = [...known][0];
          flag('slot-workload-inferred', { slotId, runId: r.runId });
        }
      }
    }
    if (!group.some((r) => r.arm === 'cold')) flag('slot-missing-cold', { slotId });
    if (!group.some((r) => r.arm === 'warm')) flag('slot-missing-warm', { slotId });
    if (new Set(group.map((r) => r.editId)).size > 1) flag('slot-edit-mismatch', { slotId });
    if (new Set(group.map((r) => r.route)).size > 1) flag('slot-route-mismatch', { slotId });
    if (new Set(group.map((r) => `${r.arm} ${r.cacheBackend}`)).size < group.length || new Set(group.map((r) => r.armOrder)).size < group.length) {
      flag('slot-duplicate-arm', { slotId });
    }
    const cold = coldBy.get(`${group[0].cohort} ${slotId} cold`) ?? null;
    if (cold !== null) controls.push({ slotId, coldDisabledBy: cold });
    // A router-side warm arm is only a paired delta if the cold arm provably ran without the mechanism: the
    // control it names, and its own receipt saying the mechanism did not run. Silence is not a proof.
    const coldRow = group.find((x) => x.arm === 'cold');
    for (const r of group.filter((x) => x.arm === 'warm' && ROUTER_SIDE_BACKENDS.includes(x.cacheBackend))) {
      if (!coldRow) continue;
      if (cold !== COLD_CONTROLS[r.cacheBackend]) flag('cold-disable-unproven', { slotId, runId: coldRow.runId, detail: 'control-not-recorded' });
      const verdict = receiptVerdict(r.cacheBackend, receipts.get(coldRow.runId) ?? null);
      if (verdict === true) flag('cold-disable-unproven', { slotId, runId: coldRow.runId, detail: 'cold-receipt-shows-mechanism-on' });
      else if (verdict === null) flag('cold-disable-unproven', { slotId, runId: coldRow.runId, detail: 'cold-receipt-missing' });
    }
    const started = group.filter((r) => r.jobStartedAt !== null);
    const inverted = started.some((a) => started.some((b) => a.armOrder < b.armOrder && Date.parse(a.jobStartedAt) > Date.parse(b.jobStartedAt)));
    if (inverted) flag('slot-order-mismatch', { slotId });
  }
  for (const a of ctx.abandoned ?? []) {
    flag('slot-abandoned', { slotId: a.slotId, planned: a.planned, dispatched: a.dispatched });
    if (rows.filter((r) => r.slotId === a.slotId).length < a.planned) flag('slot-fewer-arms-than-planned', { slotId: a.slotId, planned: a.planned });
  }
  return { rows, checks, controls };
}

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
}

export function parseRunIds(text) {
  if (typeof text !== 'string' || text.length === 0) throw new Error('--runs is required: a comma-separated list of run ids');
  const ids = text.split(',').map((s) => {
    if (!/^[1-9][0-9]{0,18}$/.test(s) || !Number.isSafeInteger(Number(s))) throw new Error('--runs must be comma-separated run ids (integers)');
    return Number(s);
  });
  if (ids.length > 200) throw new Error('--runs: at most 200 run ids');
  return [...new Set(ids)];
}

async function fetchRun({ apiUrl, token: tok, repo }, runId, fetchFn = fetch) {
  const res = await fetchFn(`${apiUrl}/repos/${repo}/actions/runs/${runId}`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${tok}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ci-benchmark-repush-collect' },
  });
  if (!res.ok) throw new Error(`run API answered ${res.status} for run ${runId}`);
  return res.json();
}

/**
 * The visibility rows are written for. The repository's own flag decides; an explicit --visibility must agree
 * with it. When the flag cannot be read, an explicit value is required: no default may call a private repository public.
 */
export function resolveVisibility({ explicit, apiPrivate }) {
  if (explicit !== undefined && explicit !== 'public' && explicit !== 'private') throw new Error('--visibility must be public or private');
  if (apiPrivate === true || apiPrivate === false) {
    const actual = apiPrivate ? 'private' : 'public';
    if (explicit !== undefined && explicit !== actual) throw new Error(`--visibility ${explicit} does not match the repository, which is ${actual} (mismatch)`);
    return actual;
  }
  if (explicit === undefined) throw new Error("--visibility is required: the repository's visibility could not be read");
  return explicit;
}

async function fetchRepoPrivate({ apiUrl, token: tok, repo }, fetchFn) {
  try {
    const res = await fetchFn(`${apiUrl}/repos/${repo}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${tok}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ci-benchmark-repush-collect' },
    });
    if (!res.ok) return null;
    const body = await res.json();
    if (typeof body?.full_name !== 'string' || body.full_name.toLowerCase() !== repo.toLowerCase()) return null;
    return typeof body.private === 'boolean' ? body.private : null;
  } catch {
    return null;
  }
}

export async function main(argv, env, deps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const runIds = parseRunIds(arg(argv, 'runs'));
  const explicitVisibility = arg(argv, 'visibility');
  if (explicitVisibility !== undefined && explicitVisibility !== 'public' && explicitVisibility !== 'private') throw new Error('--visibility must be public or private');
  const repo = arg(argv, 'repo') ?? env.GITHUB_REPOSITORY ?? 'ci-router/benchmark';
  if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo)) throw new Error('--repo is not owner/name');
  const apiUrl = (env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
  if (!/^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/[A-Za-z0-9._/-]*)?$/.test(apiUrl)) throw new Error('GITHUB_API_URL is not an https URL');
  if (!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is not set');
  const artifactsDir = arg(argv, 'artifacts') ?? 'artifacts';
  const outDir = arg(argv, 'out') ?? 'out';
  const receiptsPath = arg(argv, 'receipts');
  const receipts = receiptsPath ? readReceiptsFile(receiptsPath) : new Map();
  const abandonedPath = arg(argv, 'abandoned');
  const abandoned = abandonedPath ? readAbandonedFile(abandonedPath) : [];
  const suite = readSuiteVersion(join(root, 'suite.json'));

  const api = { apiUrl, token: env.GITHUB_TOKEN, repo };
  const visibility = resolveVisibility({ explicit: explicitVisibility, apiPrivate: await fetchRepoPrivate(api, fetchFn) });
  const runs = [];
  for (const runId of runIds) {
    const run = await fetchRun(api, runId, fetchFn);
    const jobs = await fetchJobs({ ...api, runId, attempt: 1 }, fetchFn);
    runs.push({ run, jobs });
  }
  const { rows, checks, controls } = buildRepushRows(runs, { suite, repo, visibility, artifactsDir, receipts, abandoned, warn: (m) => process.stderr.write(`repush-collect: ${m}\n`) });
  process.stderr.write(`repush-collect: ${rows.length} rows, ${checks.length} checks from ${runs.length} runs\n`);

  mkdirSync(outDir, { recursive: true });
  const lines = (list) => list.map((r) => `${JSON.stringify(r)}\n`).join('');
  if (visibility === 'private') {
    // Routed rows from a private repository: one file, redacted evidence only.
    const dir = join(outDir, 'internal', suite);
    mkdirSync(dir, { recursive: true });
    if (rows.length > 0) writeFileSync(join(dir, 'repush.jsonl'), lines(rows));
  } else {
    // Direct rows: one file per run, named as collect.mjs names them.
    const dir = join(outDir, 'results', suite);
    const byRun = new Map();
    for (const r of rows) byRun.set(`${r.runId}-${r.attempt}`, [...(byRun.get(`${r.runId}-${r.attempt}`) ?? []), r]);
    if (byRun.size > 0) mkdirSync(dir, { recursive: true });
    for (const [name, list] of byRun) writeFileSync(join(dir, `${name}.jsonl`), lines(list));
  }
  writeFileSync(join(outDir, 'repush-checks.json'), `${JSON.stringify({ suite, repo, visibility, runs: runIds, checks, controls }, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).catch((err) => {
    process.stderr.write(`repush-collect: ${err.message}\n`);
    process.exit(1);
  });
}
