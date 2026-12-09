// What the re-push workflow, the slot driver and the collector agree on. No dependencies.
//
// A re-push job is named by its dispatch inputs. The name is the identity the collector
// trusts, because GitHub reports it and the inputs it is built from are validated by the
// workflow before any work starts. Every part of the name is a short token with no space.

export const ARMS = ['cold', 'warm'];
export const PHASES = ['prime', 'measure'];
export const OUR_BACKENDS = ['ci-router-geo-cache', 'ci-router-sticky-volume', 'ci-router-fork-warm', 'ci-router-stopped-pool', 'ci-router-snapshot-resume'];
export const DIRECT_BACKENDS = ['github-actions-cache', 'depot-cache', 'blacksmith-sticky-disk', 'namespace-cache-volume'];
export const WARM_BACKENDS = [...OUR_BACKENDS, ...DIRECT_BACKENDS];
// The backends the workflow reaches with a step. The other mechanisms are switched on the router side
// (volume listing, pool flag, image), so their warm arm runs the same steps as the cold arm.
export const CACHE_STEP_BACKENDS = ['ci-router-geo-cache', 'github-actions-cache', 'depot-cache', 'blacksmith-sticky-disk', 'namespace-cache-volume'];
export const ROUTER_SIDE_BACKENDS = OUR_BACKENDS.filter((b) => !CACHE_STEP_BACKENDS.includes(b));
// The one documented control that turns each router-side mechanism off for the cold arm of a slot.
export const COLD_CONTROLS = {
  'ci-router-sticky-volume': 'volumes-repo-unlisted',
  'ci-router-fork-warm': 'fork-flag-off',
  'ci-router-stopped-pool': 'pool-flag-off',
  'ci-router-snapshot-resume': 'image-stock',
};
export const DIRECT_COHORT = 'A1';
// node-deps is a re-push workload only: the same install as node-typescript with a short check instead of a build.
export const WORKLOADS = ['node-typescript', 'node-deps'];
export const MAX_ARM_ORDER = 20;

export const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const SLOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const EDIT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const COHORT_RE = /^[A-Z][A-Z0-9]{0,3}$/;
export const RUNS_ON_RE = /^[A-Za-z0-9._;=-]{1,100}$/;

/** The same text, as GitHub Actions expressions, in the workflow's `run-name` and job `name`. */
export const JOB_NAME_EXPRESSION =
  "repush ${{ inputs.phase }} ${{ inputs.cohort }} ${{ inputs.slotId }} ${{ inputs.arm }} ${{ inputs.armOrder }} ${{ inputs.backend || 'none' }} ${{ inputs.editId }} ${{ inputs.route }}";

function checked(o) {
  const fail = (field) => {
    throw new Error(`bad re-push identity: ${field}`);
  };
  if (!o || typeof o !== 'object') fail('identity');
  if (!PHASES.includes(o.phase)) fail('phase');
  if (typeof o.cohort !== 'string' || !COHORT_RE.test(o.cohort)) fail('cohort');
  if (typeof o.slotId !== 'string' || !SLOT_ID_RE.test(o.slotId)) fail('slotId');
  if (!ARMS.includes(o.arm)) fail('arm');
  if (!Number.isInteger(o.armOrder) || o.armOrder < 1 || o.armOrder > MAX_ARM_ORDER) fail('armOrder');
  if (o.arm === 'cold' ? o.backend !== null : !WARM_BACKENDS.includes(o.backend)) fail('backend');
  if (typeof o.editId !== 'string' || !EDIT_ID_RE.test(o.editId)) fail('editId');
  if (typeof o.route !== 'string' || !ID_RE.test(o.route)) fail('route');
  return o;
}

/** The job and run name for an identity; throws for one that parseRepushName would refuse. */
export function jobName(o) {
  checked(o);
  return `repush ${o.phase} ${o.cohort} ${o.slotId} ${o.arm} ${o.armOrder} ${o.backend ?? 'none'} ${o.editId} ${o.route}`;
}

/** The identity in a job or run name, or null for any other text. */
export function parseRepushName(name) {
  if (typeof name !== 'string' || name.length > 400) return null;
  const parts = name.split(' ');
  if (parts.length !== 9 || parts[0] !== 'repush') return null;
  const [, phase, cohort, slotId, arm, order, backend, editId, route] = parts;
  if (!/^(0|[1-9][0-9]{0,1})$/.test(order)) return null;
  const o = { phase, cohort, slotId, arm, armOrder: Number.parseInt(order, 10), backend: backend === 'none' ? null : backend, editId, route };
  try {
    checked(o);
  } catch {
    return null;
  }
  return o;
}

/**
 * The cache key a backend really uses, unique per slot, or null when it has none: a Namespace volume is
 * attached by label and a router-side mechanism is switched on the router.
 */
export function cacheKey({ slotId, backend, workload }) {
  if (typeof slotId !== 'string' || !SLOT_ID_RE.test(slotId)) throw new Error('bad slotId');
  if (!WARM_BACKENDS.includes(backend)) throw new Error('bad backend');
  if (!WORKLOADS.includes(workload)) throw new Error('bad workload');
  if (['ci-router-geo-cache', 'github-actions-cache', 'depot-cache'].includes(backend)) return `repush-${slotId}-${backend}-${workload}`;
  if (backend === 'blacksmith-sticky-disk') return `repush-${slotId}-${workload}`;
  return null;
}

/** The artifact name of a measured arm. */
export function artifactName({ slotId, arm, armOrder }) {
  if (typeof slotId !== 'string' || !SLOT_ID_RE.test(slotId)) throw new Error('bad slotId');
  if (!ARMS.includes(arm)) throw new Error('bad arm');
  if (!Number.isInteger(armOrder) || armOrder < 1 || armOrder > MAX_ARM_ORDER) throw new Error('bad armOrder');
  return `repush-${slotId}-${arm}-${armOrder}`;
}
