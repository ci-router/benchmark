#!/usr/bin/env node
// Incremental-v1 fixtures (ripgrep, TanStack Query): fixture identity checks, affected selection, the per-arm command
// manifest, a step runner and the per-phase artifact recorder. Logic lives here so the shell scripts stay thin and
// the checks run without a toolchain. No raw logs, hostnames or secrets are ever written to the artifact.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, hostname, arch as osArch, platform } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ARMS = ['seedA', 'coldB', 'warmB', 'automaticB'];
/**
 * What each arm measures. warmB places state from cache-paths.txt before the build and so measures the transfer
 * potential of a mechanism; automaticB places nothing and records whatever the customer's normal tools do with the paths
 * the platform persists. The two are never pooled.
 */
export const ARM_CLASS = { seedA: 'seed', coldB: 'control', warmB: 'transfer-potential', automaticB: 'customer-behaviour' };
/**
 * The only file of a phase that may leave the machine. Everything else in the out directory is local scratch: raw
 * stdout, and the sidecar below, which holds unredacted absolute paths so the recorder can find junit and the Nx index.
 */
export const UPLOAD_FILES = ['phase.json'];
export const LOCAL_PATHS_FILE = 'local-only-effective-paths.json';
export const LOCAL_REMOVED_FILE = 'local-only-removed-untracked.json';
export const TRUSTED_NODE_MODULES_CAVEAT = 'restored node_modules trusted from A';
export const FIXTURE_SCHEMA = 'incremental-fixture-v1';
export const PHASE_SCHEMA = 'incremental-phase-v1';
const SHA1 = /^[0-9a-f]{40}$/;
const NAME = /^[@A-Za-z0-9][@A-Za-z0-9._/-]{0,100}$/;

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '..');

export function fail(message) {
  const e = new Error(message);
  e.incremental = true;
  return e;
}

export function assertArm(arm) {
  if (!ARMS.includes(arm)) throw fail('arm must be seedA, coldB, warmB or automaticB');
  return arm;
}

export const isB = (arm) => assertArm(arm) !== 'seedA';

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function sortedUnique(list) {
  return [...new Set(list)].sort();
}

// ---------- fixture

export function loadFixture(path) {
  return validateFixture(JSON.parse(readFileSync(path, 'utf8')));
}

export function validateFixture(f) {
  const bad = (why) => {
    throw fail(`fixture: ${why}`);
  };
  if (!f || typeof f !== 'object' || f.schema !== FIXTURE_SCHEMA) bad('schema');
  if (!/^incremental-[a-z0-9-]+-v[0-9]+$/.test(f.id ?? '')) bad('id');
  if (f.kind !== 'rust' && f.kind !== 'ts') bad('kind');
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\.git)?$/.test(f.repository ?? '')) bad('repository');
  for (const side of ['a', 'b']) {
    if (!SHA1.test(f[side]?.commit ?? '') || !SHA1.test(f[side]?.tree ?? '')) bad(`${side} needs a commit and a tree id`);
  }
  if (f.a.commit === f.b.commit) bad('A and B must differ');
  if (typeof f.lock?.path !== 'string' || !SHA1.test(f.lock?.blob ?? '')) bad('lock');
  if (!Array.isArray(f.changedFiles) || f.changedFiles.length === 0 || f.changedFiles.some((p) => typeof p !== 'string' || p.startsWith('/') || p.includes('..'))) bad('changedFiles');
  const scope = f.kind === 'rust' ? f.scope?.packages : f.scope?.projects;
  if (!Array.isArray(scope) || scope.length === 0 || scope.some((n) => !NAME.test(n)) || new Set(scope).size !== scope.length) bad('scope');
  const expected = f.expectedAffected;
  if (!Array.isArray(expected) || expected.length === 0 || expected.some((n) => !scope.includes(n))) bad('expectedAffected must be a non-empty subset of the scope');
  if (expected.length >= scope.length) bad('expectedAffected must be a strict subset of the scope');
  if (!Array.isArray(f.preserve) || f.preserve.length === 0 || f.preserve.some((x) => typeof x !== 'string' || x === '' || x.startsWith('/') || x.includes('..') || x.startsWith('.git'))) bad('preserve must list the cache and output paths a checkout may keep');
  if (f.testlessPackages !== undefined && (!Array.isArray(f.testlessPackages) || f.testlessPackages.some((n) => !scope.includes(n)))) bad('testlessPackages must be a subset of the scope');
  if (f.arms?.warmB?.measures !== 'transfer-potential' || f.arms?.automaticB?.measures !== 'customer-behaviour') bad('arms must label warmB as transfer-potential and automaticB as customer-behaviour');
  if (!f.tools || typeof f.tools !== 'object') bad('tools');
  return f;
}

export function declaredScope(f) {
  return f.kind === 'rust' ? f.scope.packages : f.scope.projects;
}

export function fixtureField(f, path) {
  let v = f;
  for (const key of path.split('.')) {
    if (v === null || typeof v !== 'object' || !(key in v)) throw fail(`fixture has no field ${path}`);
    v = v[key];
  }
  if (typeof v !== 'string' && typeof v !== 'number') throw fail(`fixture field ${path} is not a scalar`);
  return String(v);
}

/**
 * Git runs against a restored .git with its own config, hooks, attributes and replace refs, none of which may change what
 * the working tree bytes are. Every checkout and verification command ignores the global and system config, pins the
 * settings that rewrite line endings, modes, filters or hooks, and ignores replace refs. bench/incremental-lib.sh pins the
 * same list for the commands that write the tree.
 */
export const GIT_ISOLATION_CONFIG = {
  'core.autocrlf': 'false',
  'core.eol': 'lf',
  'core.safecrlf': 'false',
  'core.filemode': 'true',
  'core.symlinks': 'true',
  'core.sparseCheckout': 'false',
  'core.fsmonitor': 'false',
  'core.untrackedCache': 'false',
  'core.attributesFile': '/dev/null',
  'core.hooksPath': '/dev/null',
  'diff.ignoreSubmodules': 'none',
};
const GIT_ISOLATION_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1' };

function gitSpawn(repo, args, options = {}) {
  const pins = Object.entries(GIT_ISOLATION_CONFIG).flatMap(([k, v]) => ['-c', `${k}=${v}`]);
  return spawnSync('git', [...pins, '-C', repo, ...args], { encoding: 'utf8', ...options, env: { ...process.env, ...GIT_ISOLATION_ENV } });
}

function git(repo, args) {
  const r = gitSpawn(repo, args);
  if (r.status !== 0) throw fail(`git ${args[0]} failed`);
  return r.stdout.trim();
}

// ---------- the checkout holds only the pinned sources plus declared cache and output state

/** Glob of the preserve list as a regular expression: `*` is one path segment part, a leading double-star segment means at any depth. A match covers everything below it. */
export function globToRegExp(pattern) {
  const body = pattern
    .split('/')
    .map((seg) => (seg === '**' ? '(?:.*/)?' : `${seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}/`))
    .join('')
    .replace(/\/$/, '');
  return new RegExp(`^${body}(?:/.*)?$`);
}

export function matchesAllowList(path, patterns) {
  const clean = path.replace(/\/$/, '');
  return patterns.some((p) => globToRegExp(p).test(clean));
}

/** The same list as git ignore rules for `git clean -x -e`: anchored at the root unless it starts with a any-depth marker. */
export function cleanExcludes(patterns) {
  return patterns.map((p) => (p.startsWith('**/') ? p.slice(3) : `/${p}`));
}

function gitRaw(repo, args) {
  return gitSpawn(repo, args, { maxBuffer: 512 * 1024 * 1024 });
}

/** Every file git sees as untracked, ignored or not. */
export function untrackedPaths(repo) {
  const r = gitRaw(repo, ['ls-files', '--others', '-z']);
  if (r.status !== 0) throw fail('git ls-files failed');
  return r.stdout.split('\0').filter(Boolean);
}

export function untrackedOutsideAllowList(repo, patterns) {
  return untrackedPaths(repo).filter((p) => !matchesAllowList(p, patterns));
}

/**
 * Anything standing where a tracked path needs to be: a directory where a tracked file belongs, or a file or a symlink
 * where a tracked directory belongs (a symlinked directory would let the checkout write outside the repository). They are
 * removed so the checkout writes what the commit says, and returned by name.
 */
export function removeBlockers(repo) {
  const r = gitRaw(repo, ['ls-files', '-z']);
  if (r.status !== 0) throw fail('git ls-files failed');
  const removed = [];
  const checked = new Set();
  for (const path of r.stdout.split('\0').filter(Boolean)) {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i).join('/');
      if (checked.has(sub)) continue;
      checked.add(sub);
      let st;
      try {
        st = lstatSync(join(repo, sub));
      } catch {
        break;
      }
      const wantsDir = i < parts.length;
      if (wantsDir ? !st.isDirectory() : st.isDirectory()) {
        rmSync(join(repo, sub), { recursive: true, force: true });
        removed.push(sub);
        break;
      }
    }
  }
  return removed;
}

/**
 * Remove every untracked file, ignored or not, except the declared cache and output state, and say what went. An
 * untracked .cargo/config or vitest.config.ts could change what a tracked build or test does, and an untracked directory
 * in the way of a tracked file would block or be replaced by the checkout, so none of them may survive.
 */
export function cleanUntracked(f, repo) {
  const blockers = removeBlockers(repo);
  const excludes = cleanExcludes(f.preserve).flatMap((e) => ['-e', e]);
  const dry = gitRaw(repo, ['clean', '-ffdxn', ...excludes]);
  if (dry.status !== 0) throw fail('git clean failed');
  const removed = [...blockers, ...dry.stdout.split('\n').map((l) => l.replace(/^Would remove /, '').replace(/\/$/, '')).filter(Boolean)].sort();
  const real = gitRaw(repo, ['clean', '-ffdxq', ...excludes]);
  if (real.status !== 0) throw fail('git clean failed');
  return { removed, preserved: [...f.preserve] };
}

/** The part of a deleted-file list that may enter phase.json: a count and the biggest top-level directories, never a file name. */
export function summarizeRemoved(paths, { top = 8 } = {}) {
  const byDir = new Map();
  for (const p of paths) {
    const key = p.includes('/') ? `${p.split('/')[0].slice(0, 48)}/` : '(top-level file)';
    byDir.set(key, (byDir.get(key) ?? 0) + 1);
  }
  const sorted = [...byDir.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
  return { removedCount: paths.length, removedByTopLevel: Object.fromEntries(sorted.slice(0, top)), removedOtherTopLevel: sorted.slice(top).reduce((n, [, c]) => n + c, 0) };
}

/**
 * The checkout must be the exact fixture: HEAD is A (seedA) or B (coldB, warmB), the tree id and the lock blob are the
 * recorded ones for both commits, B has A as its only parent, the diff is exactly the declared files, and the tracked
 * tree is clean. Returns what it verified.
 */
export function verifyGit(f, repo, arm, run = git) {
  assertArm(arm);
  const side = arm === 'seedA' ? f.a : f.b;
  const head = run(repo, ['rev-parse', 'HEAD']);
  if (head !== side.commit) throw fail(`checkout is ${head}, expected ${side.commit}`);
  const tree = run(repo, ['rev-parse', 'HEAD^{tree}']);
  if (tree !== side.tree) throw fail(`tree id ${tree} is not the recorded ${side.tree}`);
  for (const [name, commit] of [['A', f.a.commit], ['B', f.b.commit]]) {
    const blob = run(repo, ['rev-parse', `${commit}:${f.lock.path}`]);
    if (blob !== f.lock.blob) throw fail(`lock blob at ${name} is ${blob}, expected ${f.lock.blob}`);
  }
  const parents = run(repo, ['rev-list', '--parents', '-n', '1', f.b.commit]).split(' ').slice(1);
  if (parents.length !== 1 || parents[0] !== f.a.commit) throw fail('B must have A as its only parent');
  const changed = run(repo, ['diff', '--name-only', f.a.commit, f.b.commit]).split('\n').filter(Boolean);
  if (JSON.stringify(changed.sort()) !== JSON.stringify([...f.changedFiles].sort())) throw fail(`A..B changes ${changed.join(', ')}, expected ${f.changedFiles.join(', ')}`);
  const lockHead = run(repo, ['rev-parse', `HEAD:${f.lock.path}`]);
  if (lockHead !== f.lock.blob) throw fail('lock blob of the checkout differs');
  const dirty = run(repo, ['status', '--porcelain', '--untracked-files=no']);
  if (dirty !== '') throw fail('tracked tree is not clean');
  const flagged = gitRaw(repo, ['ls-files', '-v', '-z']).stdout.split('\0').filter((l) => l && !l.startsWith('H '));
  if (flagged.length > 0) throw fail(`tracked paths carry skip-worktree or assume-unchanged flags: ${flagged.slice(0, 3).map((l) => l.slice(2)).join(', ')}`);
  if (gitRaw(repo, ['diff', '--quiet', 'HEAD', '--']).status !== 0) throw fail('the working tree differs from the pinned commit');
  const stray = untrackedOutsideAllowList(repo, f.preserve ?? []);
  if (stray.length > 0) throw fail(`untracked files outside the declared cache and output state: ${stray.slice(0, 5).join(', ')}`);
  return { commit: head, tree, lockBlob: lockHead, changedFiles: changed.sort() };
}

// ---------- selection (Rust)

/**
 * Reverse transitive closure, over workspace members, of the packages that own the changed files. `metadata` is the
 * output of `cargo metadata --format-version 1`; edges of every kind (normal, build, dev) count because dev
 * dependencies are compiled into a package's tests. Excluded packages are ignored on both sides.
 */
export function rustClosure(metadata, changedFiles, { exclude = [] } = {}) {
  const root = String(metadata.workspace_root).replace(/\/$/, '');
  const members = new Set(metadata.workspace_members);
  const byId = new Map(metadata.packages.map((p) => [p.id, p]));
  const memberPackages = metadata.workspace_members.map((id) => byId.get(id)).filter(Boolean).filter((p) => !exclude.includes(p.name));
  const memberIds = new Set(memberPackages.map((p) => p.id));
  const dirOf = (p) => dirname(p.manifest_path).slice(root.length + 1);
  const owners = new Set();
  for (const file of changedFiles) {
    let best = null;
    for (const p of memberPackages) {
      const d = dirOf(p);
      const inside = d === '' || file === d || file.startsWith(`${d}/`);
      if (inside && (best === null || dirOf(best).length < d.length)) best = p;
    }
    if (best === null) throw fail(`no workspace package owns ${file}`);
    owners.add(best.id);
  }
  const reverse = new Map();
  for (const node of metadata.resolve?.nodes ?? []) {
    if (!memberIds.has(node.id)) continue;
    for (const dep of node.deps ?? []) {
      if (!memberIds.has(dep.pkg) || !members.has(dep.pkg)) continue;
      if (!reverse.has(dep.pkg)) reverse.set(dep.pkg, new Set());
      reverse.get(dep.pkg).add(node.id);
    }
  }
  const seen = new Set(owners);
  const queue = [...owners];
  while (queue.length > 0) {
    for (const parent of reverse.get(queue.pop()) ?? []) {
      if (!seen.has(parent)) {
        seen.add(parent);
        queue.push(parent);
      }
    }
  }
  return sortedUnique([...seen].map((id) => byId.get(id).name));
}

export function rustMemberNames(metadata, { exclude = [] } = {}) {
  const byId = new Map(metadata.packages.map((p) => [p.id, p]));
  return sortedUnique(metadata.workspace_members.map((id) => byId.get(id)?.name).filter((n) => n && !exclude.includes(n)));
}

/** Edges among the declared workspace packages, as sorted "from>to" names, from `cargo metadata`. */
export function rustScopeEdges(metadata, { exclude = [] } = {}) {
  const byId = new Map(metadata.packages.map((p) => [p.id, p]));
  const members = new Set(metadata.workspace_members.filter((id) => !exclude.includes(byId.get(id)?.name)));
  const edges = [];
  for (const node of metadata.resolve?.nodes ?? []) {
    if (!members.has(node.id)) continue;
    for (const dep of node.deps ?? []) if (members.has(dep.pkg)) edges.push(`${byId.get(node.id).name}>${byId.get(dep.pkg).name}`);
  }
  return sortedUnique(edges);
}

/** Frozen-fixture check: the workspace is the declared scope and the closure is the expected set. Mismatch = invalid fixture. */
export function rustSelection(f, arm, metadata) {
  assertArm(arm);
  const exclude = f.scope.excluded ?? [];
  const members = rustMemberNames(metadata, { exclude });
  if (JSON.stringify(members) !== JSON.stringify(sortedUnique(f.scope.packages))) {
    throw fail(`workspace packages ${members.join(', ')} differ from the declared scope ${f.scope.packages.join(', ')}`);
  }
  if (arm === 'seedA') return { mode: 'workspace', packages: members, changedFiles: [], expectedAffected: sortedUnique(f.expectedAffected) };
  const closure = rustClosure(metadata, f.changedFiles, { exclude });
  if (closure.length === 0) throw fail('empty selection: the change affects no package');
  if (JSON.stringify(closure) !== JSON.stringify(sortedUnique(f.expectedAffected))) {
    throw fail(`selection ${closure.join(', ')} differs from the frozen set ${f.expectedAffected.join(', ')}: invalid fixture`);
  }
  return { mode: 'affected', packages: closure, changedFiles: [...f.changedFiles], expectedAffected: sortedUnique(f.expectedAffected) };
}

// ---------- selection (TypeScript, Nx)

/** Project names an `nx show projects` listing contains, ignoring any banner or notice lines. */
export function parseNxProjects(text) {
  return sortedUnique(text.split('\n').map((l) => l.trim()).filter((l) => NAME.test(l) && !/\s/.test(l)));
}

/** Intersect the affected listing with the declared scope and hold it to the frozen expectation. */
export function tsSelection(f, arm, affectedText, allProjectsText) {
  assertArm(arm);
  const scope = sortedUnique(declaredScope(f));
  if (allProjectsText !== undefined) {
    const known = parseNxProjects(allProjectsText);
    const missing = scope.filter((n) => !known.includes(n));
    if (missing.length > 0) throw fail(`declared projects missing from the workspace: ${missing.join(', ')}`);
  }
  if (arm === 'seedA') return { mode: 'scope', projects: scope, changedFiles: [], expectedAffected: sortedUnique(f.expectedAffected) };
  const affected = parseNxProjects(affectedText);
  const selected = affected.filter((n) => scope.includes(n));
  if (selected.length === 0) throw fail('empty selection: the change affects none of the declared projects');
  if (JSON.stringify(selected) !== JSON.stringify(sortedUnique(f.expectedAffected))) {
    throw fail(`selection ${selected.join(', ')} differs from the frozen set ${f.expectedAffected.join(', ')}: invalid fixture`);
  }
  return { mode: 'affected', projects: selected, changedFiles: [...f.changedFiles], expectedAffected: sortedUnique(f.expectedAffected) };
}

/** Edges among the declared projects of an `nx graph --file` JSON, as sorted "from>to" strings. */
export function tsScopeEdges(graph, scope) {
  const edges = [];
  for (const [from, deps] of Object.entries(graph.graph?.dependencies ?? {})) {
    if (!scope.includes(from)) continue;
    for (const d of deps) if (scope.includes(d.target)) edges.push(`${from}>${d.target}`);
  }
  return sortedUnique(edges);
}

/** The runtime graph must match the frozen one: same edges among the scope, and the affected set is the reverse closure of the changed project. */
export function checkGraph(f, edges) {
  const frozen = sortedUnique(f.graph?.edges ?? []);
  if (JSON.stringify(sortedUnique(edges)) !== JSON.stringify(frozen)) {
    throw fail(`dependency edges ${sortedUnique(edges).join(', ')} differ from the frozen graph ${frozen.join(', ')}`);
  }
  return sortedUnique(edges);
}

// ---------- the per-arm command manifest

const HARNESS = '{harness}';

/**
 * The exact commands of an arm. B arms (coldB, warmB) build the same manifest from the same selection, so cold and warm
 * are byte-identical; seedA differs only by naming the whole declared scope. `{harness}` expands to the workload
 * directory when the step runs and is never part of a recorded digest.
 */
export function commandManifest(f, arm, selection) {
  assertArm(arm);
  if (f.kind === 'rust') return rustManifest(f, arm, selection);
  return tsManifest(f, arm, selection);
}

function rustManifest(f, arm, selection) {
  const jobs = String(f.settings.cargoJobs);
  const threads = String(f.settings.nextestThreads);
  const common = ['--locked', '--offline'];
  const select = arm === 'seedA' ? ['--workspace', ...f.scope.excluded.flatMap((e) => ['--exclude', e])] : selection.packages.flatMap((p) => ['-p', p]);
  if (arm !== 'seedA' && selection.packages.length === 0) throw fail('empty selection');
  return [
    { name: 'build', argv: ['cargo', 'build', ...common, '--jobs', jobs, '--message-format', 'json-render-diagnostics', ...select], capture: 'file' },
    { name: 'build-tests', argv: ['cargo', 'test', '--no-run', ...common, '--jobs', jobs, '--message-format', 'json-render-diagnostics', ...select], capture: 'file' },
    {
      name: 'nextest',
      argv: ['cargo', 'nextest', 'run', ...common, '--build-jobs', jobs, '--test-threads', threads, '--no-tests', 'fail', '--status-level', 'fail', '--profile', 'incremental', '--config-file', `${HARNESS}/nextest.toml`, ...select],
      capture: 'inherit',
    },
    { name: 'doctest', argv: ['cargo', 'test', ...common, '--jobs', jobs, '-p', f.doctest.package, '--doc', '--', '--test-threads', threads], capture: 'tee' },
  ];
}

function tsManifest(f, arm, selection) {
  const list = arm === 'seedA' ? declaredScope(f) : selection.projects;
  if (list.length === 0) throw fail('empty selection');
  const projects = [...list].sort().join(',');
  const parallel = String(f.settings.nxParallel);
  const base = ['pnpm', 'exec', 'nx', 'run-many', '--projects', projects, '--parallel', parallel, '--outputStyle', 'stream'];
  return [
    { name: 'build', argv: [...base.slice(0, 4), '-t', 'build', ...base.slice(4)], capture: 'tee' },
    { name: 'test', argv: [...base.slice(0, 4), '-t', 'test:lib', ...base.slice(4), '--', '--reporter=default', `--reporter=${HARNESS}/vitest-recorder.mjs`], capture: 'tee' },
  ];
}

export function manifestDigest(steps) {
  return sha256(JSON.stringify(steps.map((s) => s.argv)));
}

/** Two B manifests must be byte-identical; seedA must never be mistaken for a B. */
export function assertIdenticalB(cold, warm) {
  if (JSON.stringify(cold.steps.map((s) => s.argv)) !== JSON.stringify(warm.steps.map((s) => s.argv))) throw fail('coldB and warmB commands differ');
  if (cold.selection?.join(',') !== warm.selection?.join(',')) throw fail('coldB and warmB selections differ');
}

// ---------- parsers

/** The package name in a Cargo package id: `path+file:///x/crates/cli#grep-cli@0.1.11`, `...#globset@0.4.15`, `...crates/globset#0.4.15` or the old `name 1.0.0 (source)`. */
export function packageNameOfId(id) {
  if (!id.includes('#')) return id.includes(' ') ? id.split(' ')[0] : null;
  const [path, frag] = id.split('#');
  if (frag.includes('@')) return frag.split('@')[0];
  return path.split('/').pop() || null;
}

/** Cargo's JSON messages: fresh versus compiled artifacts per workspace package, and the file names a later probe links. */
export function parseCargoMessages(text, { root, manifestToName = new Map() } = {}) {
  const artifacts = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.reason !== 'compiler-artifact') continue;
    const id = String(m.package_id ?? '');
    const workspace = id.startsWith('path+file://') && (root === undefined || id.includes(root));
    const name = manifestToName.get(m.manifest_path) ?? packageNameOfId(id) ?? m.target?.name;
    artifacts.push({ package: name, target: m.target?.name, kinds: m.target?.kind ?? [], workspace, fresh: m.fresh === true, filenames: (m.filenames ?? []).map(String) });
  }
  const summarise = (list) => ({ total: list.length, fresh: list.filter((a) => a.fresh).length, compiled: list.filter((a) => !a.fresh).length });
  const workspaceList = artifacts.filter((a) => a.workspace);
  const byPackage = {};
  for (const a of workspaceList) {
    const key = a.package;
    byPackage[key] ??= { fresh: 0, compiled: 0 };
    byPackage[key][a.fresh ? 'fresh' : 'compiled']++;
  }
  return { artifacts, all: summarise(artifacts), workspace: summarise(workspaceList), dependencies: summarise(artifacts.filter((a) => !a.workspace)), byPackage };
}

/** The lib artifact (rlib) of a package and the directory holding its dependencies, from parsed cargo messages. */
export function libArtifact(parsed, pkg) {
  const lib = parsed.artifacts.filter((a) => a.package === pkg && a.workspace && a.kinds.includes('lib'));
  const file = lib.flatMap((a) => a.filenames).find((n) => n.endsWith('.rlib'));
  if (!file) throw fail(`no compiled library artifact for ${pkg}`);
  return { rlib: file, depsDir: join(dirname(file), 'deps') };
}

export function parseJunit(xml) {
  const ids = [];
  let failed = 0;
  let skipped = 0;
  let flaky = 0;
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1];
    const name = /\bname="([^"]*)"/.exec(attrs)?.[1];
    const cls = /\bclassname="([^"]*)"/.exec(attrs)?.[1];
    if (name === undefined) continue;
    const body = m[3] ?? '';
    const id = cls ? `${cls} ${name}` : name;
    if (/<skipped\b/.test(body)) {
      skipped++;
      continue;
    }
    ids.push(id);
    if (/<(failure|error)\b/.test(body)) failed++;
    else if (/<flakyFailure\b/.test(body)) flaky++;
  }
  ids.sort();
  return { executed: ids.length, passed: ids.length - failed, failed, skipped, flaky, ids, idsDigest: sha256(ids.join('\n')) };
}

export function parseDoctests(text) {
  let passed = 0;
  let failed = 0;
  let ignored = 0;
  for (const m of text.matchAll(/test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored/g)) {
    passed += Number(m[1]);
    failed += Number(m[2]);
    ignored += Number(m[3]);
  }
  return { passed, failed, ignored };
}

const NX_TASK = /^> nx run (\S+?):("[^"]+"|[^\s"]+)(.*)$/;

/** executed versus restored Nx tasks from the task header lines of a run. A restored task replays its log; it did not run. */
export function parseNxTasks(text) {
  const tasks = [];
  for (const line of text.split('\n')) {
    const m = NX_TASK.exec(line);
    if (!m) continue;
    const marker = /\[([^\]]+)\]\s*$/.exec(m[3])?.[1] ?? null;
    const restored = marker !== null && /cache|left as is/.test(marker);
    tasks.push({ project: m[1], target: m[2].replaceAll('"', ''), status: restored ? 'restored' : 'executed', source: restored ? marker : null });
  }
  const summary = /Nx read the output from the cache instead of running the command for (\d+) out of (\d+) tasks/.exec(text);
  return {
    tasks,
    executed: tasks.filter((t) => t.status === 'executed').length,
    restored: tasks.filter((t) => t.status === 'restored').length,
    summaryRestored: summary ? Number(summary[1]) : tasks.some((t) => t.status === 'restored') ? null : 0,
    summaryTotal: summary ? Number(summary[2]) : null,
    cloudDisabled: /Nx Cloud manually disabled|NX_NO_CLOUD/.test(text),
  };
}

// ---------- guards

/** Vitest sends type tests to its typecheck pool through a glob that never matches a dot-directory, so a checkout under one runs them as runtime tests and fails. */
export function assertPlainPath(path) {
  if (resolve(path).split('/').some((seg) => seg.startsWith('.') && seg.length > 1)) {
    throw fail('the benchmark directory must not sit under a dot-directory: the Vitest typecheck glob does not match there');
  }
}

// ---------- state, tools, host

function walk(dir, visit, onError = () => {}) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code !== 'ENOENT') onError(dir);
    return;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, visit, onError);
    else if (e.isFile()) visit(full);
  }
}

export function dirStats(dir) {
  let files = 0;
  let bytes = 0;
  let unreadable = 0;
  if (!existsSync(dir)) return { present: false, unknown: false, files: 0, bytes: 0 };
  walk(dir, (f) => {
    files++;
    try {
      bytes += statSync(f).size;
    } catch {
      /* a file vanished */
    }
  }, () => unreadable++);
  return { present: files > 0, unknown: unreadable > 0, files, bytes };
}

/**
 * Rows in the Nx task-cache index (cache_outputs) of every database under the effective workspace-data directory, or null
 * when they cannot be read. Needs a Node with the built-in sqlite module; unknown is never reported as empty.
 */
export function nxDbRows(dir, env = process.env) {
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.db'));
  } catch (e) {
    return e.code === 'ENOENT' ? 0 : null;
  }
  let total = 0;
  for (const n of names) {
    const script = "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1],{readOnly:true});let n=0;try{n=d.prepare('select count(*) c from cache_outputs').get().c}catch(e){if(!/no such table/.test(String(e.message)))process.exit(3)};process.stdout.write(String(n))";
    const r = spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', '-e', script, join(dir, n)], { encoding: 'utf8', env });
    if (r.status !== 0 || !/^[0-9]+$/.test(r.stdout)) return null;
    total += Number(r.stdout);
  }
  return total;
}

/**
 * Build and task state before the arm runs, read from the locations the tools will actually use: Cargo's effective target
 * directory, or the effective Nx cache and index directories (NX_CACHE_DIRECTORY, nx.json, NX_WORKSPACE_DATA_DIRECTORY) and
 * the declared outputs. coldB must find none; warmB and automaticB record what they were given (possibly nothing).
 */
export function priorState(f, src, { targetDir, nxCache, nxData, env = process.env } = {}) {
  if (f.kind === 'rust') {
    const target = dirStats(targetDir ?? join(src, 'target'));
    return { kind: 'rust', target, unknown: target.unknown, present: target.present };
  }
  let nxEntries = 0;
  try {
    nxEntries = readdirSync(nxCache ?? join(src, '.nx', 'cache')).filter((n) => /^[0-9]+$/.test(n)).length;
  } catch (e) {
    nxEntries = e.code === 'ENOENT' ? 0 : null;
  }
  const dbRows = nxDbRows(nxData ?? join(src, '.nx', 'workspace-data'), env);
  const outputs = {};
  for (const name of declaredScope(f)) {
    const dir = name.includes('/') ? name.split('/')[1] : name;
    if (!existsSync(join(src, 'packages', dir))) continue;
    outputs[name] = { build: existsSync(join(src, 'packages', dir, 'build')), distTs: existsSync(join(src, 'packages', dir, 'dist-ts')) };
  }
  const anyOutputs = Object.values(outputs).some((o) => o.build || o.distTs);
  const unknown = nxEntries === null || dbRows === null;
  const present = (nxEntries ?? 0) > 0 || (dbRows ?? 0) > 0 || anyOutputs;
  return { kind: 'ts', nxCacheEntries: nxEntries, nxDbRows: dbRows, outputs, unknown, present };
}

/** 'unknown' when a cache, index or directory could not be read; never reported as empty, and refused by a cold control. */
export function stateStatus(state) {
  if (!state) return 'unknown';
  if (state.unknown) return 'unknown';
  return state.present ? 'present' : 'empty';
}

export function assertColdState(arm, state) {
  if (arm === 'coldB' && stateStatus(state) === 'unknown') throw fail('coldB could not read its prior build/task state (unreadable cache, index or directory): a cold control must prove it starts empty');
  if (arm === 'coldB' && state.present) throw fail('coldB found build/task state from an earlier run: a cold control must start empty');
}


/** Canonical form of a path that may not exist yet: the real path of its deepest existing ancestor plus the rest. */
export function canonicalPath(path) {
  const rest = [];
  let cur = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(path);
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * An automaticB checkout and bench directory must not live under a .cache directory, which would make the whole
 * directory a hidden state transfer. The canonical path is checked, so a symlink into a .cache is refused, and it is
 * checked before setup changes anything.
 */
export function assertAutomaticPath(arm, ...paths) {
  if (arm !== 'automaticB') return;
  for (const p of paths) {
    if (resolve(p).split('/').includes('.cache') || canonicalPath(p).split('/').includes('.cache')) throw fail('an automaticB checkout must not live under a .cache directory, directly or through a symlink');
  }
}

function under(path, base) {
  const rel = relative(base, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) ? rel : null;
}

/** Where a build or store directory sits and what it holds: names, never host paths outside the checkout, bench directory or home. */
export function describeLocation(role, path, { src, bench, home }) {
  const place = (base, where) => {
    const rel = base === undefined ? null : under(resolve(path), resolve(base));
    return rel === null ? null : { where, relative: rel === '' ? '.' : rel };
  };
  const found = place(src, 'checkout') ?? place(bench, 'bench') ?? place(home, 'home') ?? { where: 'other', relative: null };
  return { role, ...found, ...dirStats(path) };
}

/**
 * The locations the tools will actually use, asked of the tools themselves after setup: Cargo's target directory and
 * homes, or pnpm's store and Nx's cache and database directories. Environment variables and config files override the
 * defaults, so nothing here is assumed from the fixture.
 */
/** Nx 20's own rules, for when its module cannot be loaded: NX_CACHE_DIRECTORY, nx.json cacheDirectory, then .nx/cache; and NX_WORKSPACE_DATA_DIRECTORY, NX_PROJECT_GRAPH_CACHE_DIRECTORY, then .nx/workspace-data. */
export function nxDirsFromEnv(src, env = process.env) {
  let fromJson;
  try {
    const nxJson = JSON.parse(readFileSync(join(src, 'nx.json'), 'utf8'));
    fromJson = nxJson.cacheDirectory ?? nxJson.tasksRunnerOptions?.default?.options?.cacheDirectory;
  } catch {
    /* no nx.json */
  }
  const abs = (p) => resolve(src, p);
  return {
    cache: abs(env.NX_CACHE_DIRECTORY ?? fromJson ?? join('.nx', 'cache')),
    data: abs(env.NX_WORKSPACE_DATA_DIRECTORY ?? env.NX_PROJECT_GRAPH_CACHE_DIRECTORY ?? join('.nx', 'workspace-data')),
  };
}

export function effectiveLocations(f, { src, bench, env = process.env }) {
  const home = env.HOME ?? '';
  const ctx = { src, bench, home };
  if (f.kind === 'rust') {
    let targetDir = env.CARGO_TARGET_DIR ? resolve(src, env.CARGO_TARGET_DIR) : join(src, 'target');
    let targetSource = env.CARGO_TARGET_DIR ? 'env' : 'default';
    const r = spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1', '--locked', '--offline'], { cwd: src, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (r.status === 0) {
      try {
        targetDir = JSON.parse(r.stdout).target_directory;
        targetSource = 'cargo';
      } catch {
        /* keep the default */
      }
    }
    const cargoHome = env.CARGO_HOME ?? join(home, '.cargo');
    return {
      paths: { targetDir, cargoHome },
      locations: [
        { ...describeLocation('target', targetDir, ctx), source: targetSource },
        describeLocation('cargo-registry', join(cargoHome, 'registry'), ctx),
        describeLocation('cargo-git', join(cargoHome, 'git'), ctx),
        describeLocation('rustup-home', env.RUSTUP_HOME ?? join(home, '.rustup'), ctx),
      ],
    };
  }
  const run = (cmd, args) => spawnSync(cmd, args, { cwd: src, env, encoding: 'utf8' });
  const store = run('pnpm', ['store', 'path']);
  const nx = run('node', ['-e', "const d=require('nx/src/utils/cache-directory');process.stdout.write(JSON.stringify({cache:d.cacheDir,data:d.workspaceDataDirectory}))"]);
  let nxDirs = nxDirsFromEnv(src, env);
  let nxSource = 'env-or-default';
  if (nx.status === 0) {
    try {
      nxDirs = JSON.parse(nx.stdout);
      nxSource = 'nx';
    } catch {
      /* keep the default */
    }
  }
  const storeDir = store.status === 0 ? store.stdout.trim() : join(bench, 'pnpm-store');
  const outputs = declaredScope(f).flatMap((n) => {
    const dir = join(src, 'packages', n.includes('/') ? n.split('/')[1] : n);
    return ['build', 'dist-ts'].map((d) => describeLocation(`output:${n}:${d}`, join(dir, d), ctx));
  });
  return {
    paths: { nxCache: nxDirs.cache, nxData: nxDirs.data, pnpmStore: storeDir },
    nxDbRows: nxDbRows(nxDirs.data, env),
    locations: [
      describeLocation('pnpm-store', storeDir, ctx),
      { ...describeLocation('nx-cache', nxDirs.cache, ctx), source: nxSource },
      { ...describeLocation('nx-database', nxDirs.data, ctx), source: nxSource, rows: nxDbRows(nxDirs.data, env) },
      ...outputs,
    ],
  };
}

/** A digest per identity facet, so a collector can show that two phases ran in different environments without learning who or where. */
export function environmentIdentity({ src, bench, env = process.env, uid = process.getuid?.() ?? null }) {
  const short = (t) => sha256(String(t)).slice(0, 12);
  let machine = '';
  try {
    machine = readFileSync('/etc/machine-id', 'utf8').trim();
  } catch {
    /* none */
  }
  const identity = { user: short(`${uid}:${env.USER ?? env.LOGNAME ?? ''}`), home: short(env.HOME ?? ''), bench: short(resolve(bench ?? src)), checkout: short(resolve(src)), machine: short(`${machine}:${hostname()}`) };
  return { ...identity, id: short(Object.values(identity).join('|')) };
}

/** Facets two phases share. A missing identity on either side counts as everything shared: distinctness cannot be shown. */
export function distinctEnvironments(a, b) {
  const facets = ['user', 'home', 'bench', 'checkout', 'machine'];
  if (!a || !b) return ['missing-environment'];
  return facets.filter((k) => a[k] === undefined || b[k] === undefined || a[k] === b[k]);
}

export function toolVersions(f, cwd, env = process.env) {
  const opts = { cwd };
  const v = (c, a) => {
    const r = spawnSync(c, a, { encoding: 'utf8', env, ...opts });
    return r.status === 0 ? r.stdout.trim().split('\n')[0] : null;
  };
  if (f.kind === 'rust') return { rustc: v('rustc', ['--version']), cargo: v('cargo', ['--version']), cargoNextest: v('cargo', ['nextest', '--version']) };
  return { node: v('node', ['--version']), pnpm: v('pnpm', ['--version']), nx: v('pnpm', ['exec', 'nx', '--version']) };
}

export function hostInfo(dir) {
  const info = { os: platform(), arch: osArch(), cpus: cpus().length };
  try {
    const st = statfsSync(dir);
    info.diskFreeBytes = st.bavail * st.bsize;
  } catch {
    info.diskFreeBytes = null;
  }
  return info;
}

// ---------- the step runner

function expand(argv, harness) {
  return argv.map((a) => a.replaceAll('{harness}', harness));
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** Run the steps in order, timing each and stopping at the first failure. Raw stdout stays in the out directory; only the phase artifact leaves. */
export async function runSteps(steps, { cwd, env, out, harness }) {
  mkdirSync(out, { recursive: true });
  const results = [];
  for (const step of steps) {
    const argv = expand(step.argv, harness);
    const started = process.hrtime.bigint();
    const startedAt = new Date().toISOString();
    const exit = await new Promise((done) => {
      const sink = step.capture === 'inherit' ? null : createWriteStream(join(out, `${step.name}.stdout`));
      const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', sink ? 'pipe' : 'inherit', 'inherit'] });
      child.on('error', () => {
        sink?.end();
        done(127);
      });
      if (sink) {
        child.stdout.on('data', (d) => {
          sink.write(d);
          if (step.capture === 'tee') process.stdout.write(d);
        });
      }
      child.on('close', (code) => {
        if (sink) sink.end(() => done(code ?? 1));
        else done(code ?? 1);
      });
    });
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    const result = { name: step.name, startedAt, seconds: Math.round(seconds * 1000) / 1000, exit };
    appendFileSync(join(out, 'steps.jsonl'), `${JSON.stringify(result)}\n`);
    results.push(result);
    if (exit !== 0) break;
  }
  return results;
}

// ---------- probes

/** Compare an observed probe with the side (A or B) the arm expects. A is never accepted as B. */
export function evaluateRustProbe(f, side, observed) {
  const expected = f.probe.expected[side];
  return { side, input: f.probe.input, expected, observed, pass: observed === expected };
}

export function evaluateTsProbe(f, side, observed) {
  const expected = f.probe.expected[side];
  const noQueryFn = observed?.noQueryFn === true;
  const withQueryFn = observed?.withQueryFn === true;
  return { side, expectedWarning: expected, noQueryFnWarned: noQueryFn, withQueryFnWarned: withQueryFn, pass: noQueryFn === expected && withQueryFn === false };
}

/** The expectation is fixed by the arm: seedA expects A, coldB and warmB always expect B. There is no override. */
export function probeSide(arm) {
  return arm === 'seedA' ? 'A' : 'B';
}

/** Rust probe: link the built globset rlib from the artifact manifest outside the checkout, never rebuilding it. */
export function runRustProbe(f, { artifacts, harness, out, side, env }) {
  const meta = JSON.parse(readFileSync(artifacts, 'utf8'));
  const lib = meta.libs?.[f.doctest.package];
  if (!lib) throw fail(`no built ${f.doctest.package} library recorded in ${basename(artifacts)}`);
  const bin = join(out, 'probe-bin');
  const c = spawnSync('rustc', ['--edition', '2021', '--crate-name', 'escape_probe', join(harness, 'probe', 'escape.rs'), '--extern', `${f.doctest.package}=${lib.rlib}`, '-L', `dependency=${lib.depsDir}`, '-o', bin], { encoding: 'utf8', env });
  if (c.status !== 0) return { ran: false, side, pass: false, error: 'probe did not compile against the recorded library artifact' };
  const r = spawnSync(bin, [f.probe.input], { encoding: 'utf8', env });
  if (r.status !== 0) return { ran: false, side, pass: false, error: 'probe did not run' };
  return { ran: true, ...evaluateRustProbe(f, side, r.stdout.replace(/\n$/, '')), library: basename(lib.rlib) };
}

/** TS probe: render useQuery from the built package in jsdom and capture only the no-queryFn warning. */
export function runTsProbe(f, { src, harness, side, env }) {
  const pkg = join(src, f.probe.package);
  const r = spawnSync('node', [join(harness, 'probe', 'query-warning.mjs'), '--package', pkg, '--needle', f.probe.warning], { encoding: 'utf8', env: { ...env, NODE_ENV: 'development' }, timeout: 120000 });
  if (r.status !== 0) return { ran: false, side, pass: false, error: 'probe did not run' };
  let observed;
  try {
    observed = JSON.parse(r.stdout.trim().split('\n').pop());
  } catch {
    return { ran: false, side, pass: false, error: 'probe output was not JSON' };
  }
  return { ran: true, ...evaluateTsProbe(f, side, observed) };
}

// ---------- the recorder

function readIf(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

export function packageOfBinary(id) {
  return id.split(' ')[0].split('::')[0];
}

function pickCheckoutSummary(c) {
  if (!c) return null;
  return { removedCount: c.removedCount ?? null, removedByTopLevel: c.removedByTopLevel ?? {}, removedOtherTopLevel: c.removedOtherTopLevel ?? 0, preserved: c.preserved ?? [] };
}

/** Everything a later collector needs, from one arm's out directory. No raw logs, only names, counts, digests and timings. */
export function buildPhaseArtifact(f, arm, out, { src, harness } = {}) {
  assertArm(arm);
  const selection = readJson(join(out, 'selection.json'));
  const commands = readJson(join(out, 'commands.json'));
  const steps = readJsonl(join(out, 'steps.jsonl'));
  const head = readJson(join(out, 'head.json'));
  const probe = readJson(join(out, 'probe.json'));
  const checks = {};
  const phase = {
    schema: PHASE_SCHEMA,
    fixture: { id: f.id, kind: f.kind, a: f.a, b: f.b, lock: f.lock },
    arm,
    head,
    tools: readJson(join(out, 'tools.json')),
    host: readJson(join(out, 'host.json')),
    settings: f.settings,
    selection,
    commandsDigest: commands?.digest ?? null,
    armClass: ARM_CLASS[arm],
    checkout: pickCheckoutSummary(readJson(join(out, 'checkout-clean.json'))),
    environment: readJson(join(out, 'environment.json')),
    priorState: readJson(join(out, 'state.json')),
    locations: { afterSetup: readJson(join(out, 'locations-after-setup.json')), afterRun: readJson(join(out, 'locations-after-run.json')) },
    steps: steps.map(({ name, seconds, exit }) => ({ name, seconds, exit })),
    probe,
  };
  const failedStep = steps.find((s) => s.exit !== 0);
  const names = isB(arm) ? (selection?.packages ?? selection?.projects ?? []) : [];

  if (f.kind === 'rust') {
    const meta = readJson(join(out, 'cargo-meta.json')) ?? {};
    const parsed = parseCargoMessages(readIf(join(out, 'build.stdout')), { root: meta.root, manifestToName: new Map(Object.entries(meta.manifestToName ?? {})) });
    phase.build = { artifacts: parsed.all, workspace: parsed.workspace, dependencies: parsed.dependencies, byPackage: parsed.byPackage };
    if (steps.some((x) => x.name === 'build-tests')) {
      const t = parseCargoMessages(readIf(join(out, 'build-tests.stdout')), { root: meta.root, manifestToName: new Map(Object.entries(meta.manifestToName ?? {})) });
      phase.buildTests = { artifacts: t.all, workspace: t.workspace, dependencies: t.dependencies, byPackage: t.byPackage };
    }
    const effective = readJson(join(out, LOCAL_PATHS_FILE));
    const junit = src ? join(effective?.targetDir ?? join(src, 'target'), 'nextest', 'incremental', 'junit.xml') : null;
    const j = junit && existsSync(junit) && steps.some((s) => s.name === 'nextest') ? parseJunit(readFileSync(junit, 'utf8')) : null;
    phase.tests = { nextest: j, doctest: steps.some((s) => s.name === 'doctest') ? parseDoctests(readIf(join(out, 'doctest.stdout'))) : null };
    checks.testsNonEmpty = j !== null && j.executed > 0;
    checks.doctestsRan = phase.tests.doctest !== null && phase.tests.doctest.passed > 0 && phase.tests.doctest.failed === 0;
    const wantedPackages = isB(arm) ? names : (selection?.packages ?? []);
    const testless = f.testlessPackages ?? [];
    const perPackage = {};
    for (const id of j?.ids ?? []) perPackage[packageOfBinary(id)] = (perPackage[packageOfBinary(id)] ?? 0) + 1;
    if (j) j.byPackage = perPackage;
    checks.everySelectedPackageExecutedTests = j !== null && wantedPackages.length > 0 && wantedPackages.filter((n) => !testless.includes(n)).every((n) => (perPackage[n] ?? 0) > 0);
    checks.testlessPackagesStayTestless = j !== null && testless.every((n) => (perPackage[n] ?? 0) === 0);
    if (isB(arm)) checks.onlySelectedPackagesTested = j !== null && j.ids.every((id) => names.includes(packageOfBinary(id)));
    checks.noTestFailures = j !== null && j.failed === 0;
  } else {
    const nx = {};
    for (const step of ['build', 'test']) {
      if (!steps.some((s) => s.name === step)) continue;
      const t = parseNxTasks(readIf(join(out, `${step}.stdout`)));
      nx[step] = { executed: t.executed, restored: t.restored, summaryRestored: t.summaryRestored, summaryTotal: t.summaryTotal, cloudDisabled: t.cloudDisabled, tasks: t.tasks };
    }
    phase.nx = nx;
    const byProject = {};
    const dir = join(out, 'vitest');
    if (existsSync(dir)) {
      for (const file of readdirSync(dir)) {
        const r = readJson(join(dir, file));
        if (!r) continue;
        const ids = r.tests.map((t) => t.id).sort();
        byProject[r.project] = { executed: r.tests.length, passed: r.tests.filter((t) => t.state === 'pass').length, failed: r.tests.filter((t) => t.state === 'fail').length, retried: r.tests.filter((t) => (t.retry ?? 0) > 0).length, ids, idsDigest: sha256(ids.join('\n')) };
      }
    }
    phase.tests = { byProject };
    const testTasks = nx.test?.tasks.filter((t) => t.target === 'test:lib') ?? [];
    const testProjects = testTasks.map((t) => t.project);
    const wanted = isB(arm) ? names : declaredScope(f);
    checks.testTasksCoverSelection = wanted.every((n) => testProjects.includes(n));
    if (isB(arm)) checks.noTestTasksOutsideSelection = testProjects.every((n) => names.includes(n));
    checks.everySelectedTestExecuted = wanted.length > 0 && wanted.every((n) => {
      const task = testTasks.find((t) => t.project === n);
      return task !== undefined && task.status === 'executed' && (byProject[n]?.executed ?? 0) > 0;
    });
    checks.testsNonEmpty = Object.values(byProject).some((p) => p.executed > 0);
    checks.noTestFailures = Object.values(byProject).every((p) => p.failed === 0);
    const nxEnv = readJson(join(out, 'nx-env.json')) ?? {};
    const remoteTasks = Object.values(nx).flatMap((n) => n.tasks).filter((t) => /remote/i.test(t.source ?? '')).length;
    phase.nxCloud = { envDisabled: nxEnv.NX_NO_CLOUD === 'true', daemonDisabled: nxEnv.NX_DAEMON === 'false', bannerSeen: Object.values(nx).some((n) => n.cloudDisabled), remoteCacheTasks: remoteTasks };
    checks.nxCloudDisabled = phase.nxCloud.envDisabled && phase.nxCloud.daemonDisabled && remoteTasks === 0;
  }
  checks.allStepsPassed = steps.length > 0 && failedStep === undefined;
  if (probe) {
    checks.probePassed = probe.pass === true;
    checks.probeExpectsOwnSide = probe.side === probeSide(arm);
  }
  if (arm === 'coldB') {
    checks.coldStartedEmpty = stateStatus(phase.priorState) === 'empty';
    const reused = f.kind === 'rust' ? (phase.build?.workspace.fresh ?? 0) + (phase.build?.dependencies.fresh ?? 0) : Object.values(phase.nx ?? {}).reduce((n, x) => n + x.restored, 0);
    checks.coldRestoredNothing = reused === 0;
  }
  phase.priorStateStatus = stateStatus(phase.priorState);
  const presence = phase.priorStateStatus === 'unknown' ? 'unknown' : phase.priorStateStatus === 'present';
  phase.warmStatePresent = arm === 'warmB' ? presence : null;
  phase.platformStatePresent = arm === 'automaticB' ? presence : null;
  phase.caveats = f.kind === 'ts' && (arm === 'warmB' || arm === 'automaticB') ? [TRUSTED_NODE_MODULES_CAVEAT] : [];
  phase.checks = checks;
  phase.failedStep = failedStep?.name ?? null;
  phase.status = !Object.values(checks).every(Boolean) ? 'failed' : probe ? 'ok' : 'incomplete';
  return phase;
}

/**
 * Cold B and either warm B (transfer potential) or automatic B (customer behaviour) must have run identical commands,
 * selection, settings, tools and executed tests. The result says which pair it is, so a collector never pools the two.
 */
/** The fields compareB compares. A phase missing any of them proves nothing, so it fails instead of comparing equal to another phase missing the same one. */
export function missingEvidence(p) {
  const missing = [];
  if (typeof p.commandsDigest !== 'string' || p.commandsDigest === '') missing.push('commandsDigest');
  if (!p.selection) missing.push('selection');
  if (!p.settings) missing.push('settings');
  if (!p.tools) missing.push('tools');
  if (!p.head?.commit || !p.head?.tree) missing.push('checkout (head)');
  const executed = p.tests?.nextest ? p.tests.nextest.executed : Object.values(p.tests?.byProject ?? {}).reduce((n, v) => n + v.executed, 0);
  if (!(executed > 0)) missing.push('tests manifest');
  return missing;
}

export function compareB(cold, other) {
  const problems = [];
  for (const p of [cold, other]) {
    const missing = missingEvidence(p);
    if (missing.length) problems.push(`${p.arm} lacks evidence: ${missing.join(', ')}`);
  }
  if (cold.arm !== 'coldB' || !['warmB', 'automaticB'].includes(other.arm)) problems.push('arms are not coldB and warmB or automaticB');
  for (const p of [cold, other]) if (p.status !== 'ok') problems.push(`${p.arm} did not pass (status ${p.status})`);
  if (cold.commandsDigest !== other.commandsDigest) problems.push('command digests differ');
  if (JSON.stringify(cold.selection) !== JSON.stringify(other.selection)) problems.push('selections differ');
  if (JSON.stringify(cold.settings) !== JSON.stringify(other.settings)) problems.push('settings differ');
  if (JSON.stringify(cold.tools) !== JSON.stringify(other.tools)) problems.push('tool versions differ');
  if (cold.head?.commit !== other.head?.commit || cold.head?.tree !== other.head?.tree) problems.push('checkouts differ');
  const manifest = (p) => JSON.stringify(p.tests?.nextest ? { nextest: p.tests.nextest.idsDigest, executed: p.tests.nextest.executed, doctest: p.tests.doctest } : Object.fromEntries(Object.entries(p.tests?.byProject ?? {}).map(([k, v]) => [k, [v.executed, v.idsDigest]])));
  if (manifest(cold) !== manifest(other)) problems.push('executed test ids differ');
  return problems;
}

/** All B-side arms of one slot: every phase ok, identical commands everywhere, and warmB and automaticB each paired only with the cold control. At least one of them must be present. */
export function compareAllB(phases) {
  const byArm = Object.fromEntries(phases.map((p) => [p.arm, p]));
  const problems = [];
  const seen = new Set();
  for (const p of phases) {
    if (seen.has(p.arm)) problems.push(`${p.arm} appears more than once: one phase per arm`);
    seen.add(p.arm);
  }
  if (problems.length) return problems;
  if (!byArm.coldB) return ['coldB is missing'];
  if (!byArm.warmB && !byArm.automaticB) return ['neither warmB nor automaticB is present'];
  for (const arm of ['warmB', 'automaticB']) if (byArm[arm]) problems.push(...compareB(byArm.coldB, byArm[arm]).map((m) => `${arm}: ${m}`));
  if (byArm.warmB && byArm.automaticB && byArm.warmB.armClass === byArm.automaticB.armClass) problems.push('warmB and automaticB carry the same arm class');
  return problems;
}

// ---------- CLI

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      out[argv[i].slice(2)] = argv[i + 1];
      i++;
    } else out._.push(argv[i]);
  }
  return out;
}

const need = (args, ...keys) => {
  for (const k of keys) if (!args[k]) throw fail(`--${k} is required`);
};

function sh(cmd, argv, cwd, env = process.env) {
  const r = spawnSync(cmd, argv, { cwd, env, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) throw fail(`${cmd} ${argv.slice(0, 2).join(' ')} failed`);
  return r.stdout;
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function context(args) {
  need(args, 'fixture', 'arm', 'src', 'out', 'harness');
  const f = loadFixture(args.fixture);
  assertArm(args.arm);
  return { f, arm: args.arm, src: resolve(args.src), out: resolve(args.out), harness: resolve(args.harness) };
}

function rustMeta(src) {
  return JSON.parse(sh('cargo', ['metadata', '--locked', '--offline', '--format-version', '1'], src));
}

function doSelect({ f, arm, src, out }) {
  mkdirSync(out, { recursive: true });
  let selection;
  if (f.kind === 'rust') {
    const meta = rustMeta(src);
    selection = rustSelection(f, arm, meta);
    const byId = new Map(meta.packages.map((p) => [p.id, p]));
    writeJson(join(out, 'cargo-meta.json'), { root: meta.workspace_root, manifestToName: Object.fromEntries(meta.workspace_members.map((id) => [byId.get(id).manifest_path, byId.get(id).name])) });
  } else {
    const all = sh('pnpm', ['exec', 'nx', 'show', 'projects'], src);
    const affected = isB(arm) ? sh('pnpm', ['exec', 'nx', 'show', 'projects', '--affected', `--base=${f.a.commit}`, `--head=${f.b.commit}`], src) : '';
    selection = tsSelection(f, arm, affected, all);
  }
  writeJson(join(out, 'selection.json'), selection);
  return selection;
}

function writePhase(ctx) {
  const phase = buildPhaseArtifact(ctx.f, ctx.arm, ctx.out, { src: ctx.src, harness: ctx.harness });
  writeJson(join(ctx.out, 'phase.json'), phase);
  return phase;
}

function summary(phase) {
  const bad = Object.entries(phase.checks).filter(([, v]) => !v).map(([k]) => k);
  return `phase ${phase.arm}: ${phase.status}${bad.length ? ` (failed checks: ${bad.join(', ')})` : ''}`;
}

const COMMANDS = {
  'fixture-field'(args) {
    console.log(fixtureField(loadFixture(args.fixture), args.field));
  },
  'scope-filters'(args) {
    const f = loadFixture(args.fixture);
    console.log(declaredScope(f).flatMap((n) => ['--filter', `${n}...`]).join(' '));
  },
  'verify-git'(args) {
    const r = verifyGit(loadFixture(args.fixture), args.repo, args.arm);
    console.log(`verified ${args.arm}: commit ${r.commit}, tree ${r.tree}, lock blob ${r.lockBlob}`);
  },
  'select'(args) {
    const ctx = context(args);
    verifyGit(ctx.f, ctx.src, ctx.arm);
    const sel = doSelect(ctx);
    console.log(`${ctx.arm} selection (${sel.mode}): ${(sel.packages ?? sel.projects).join(' ')}`);
  },
  'graph-check'(args) {
    const { f, src, out } = context(args);
    let edges;
    if (f.kind === 'rust') edges = rustScopeEdges(rustMeta(src), { exclude: f.scope.excluded ?? [] });
    else {
      const file = join(out, 'nx-graph.json');
      mkdirSync(out, { recursive: true });
      sh('pnpm', ['exec', 'nx', 'graph', `--file=${file}`], src);
      edges = tsScopeEdges(JSON.parse(readFileSync(file, 'utf8')), declaredScope(f));
    }
    console.log(`graph edges: ${checkGraph(f, edges).join(' ')}`);
  },
  'commands'(args) {
    need(args, 'fixture', 'arm', 'selection');
    const f = loadFixture(args.fixture);
    const steps = commandManifest(f, args.arm, JSON.parse(readFileSync(args.selection, 'utf8')));
    console.log(JSON.stringify({ digest: manifestDigest(steps), steps }, null, 2));
  },
  async 'build-test'(args) {
    const ctx = context(args);
    const { f, arm, src, out, harness } = ctx;
    if (f.kind === 'ts') assertPlainPath(src);
    const bench = resolve(args.bench ?? dirname(harness));
    assertAutomaticPath(arm, src, bench);
    mkdirSync(out, { recursive: true });
    for (const n of ['steps.jsonl', 'probe.json', 'phase.json', 'build-artifacts.json']) rmSync(join(out, n), { force: true });
    rmSync(join(out, 'vitest'), { recursive: true, force: true });
    for (const n of readdirSync(out)) if (n.endsWith('.stdout')) rmSync(join(out, n));
    const effective = effectiveLocations(f, { src, bench });
    writeJson(join(out, LOCAL_PATHS_FILE), effective.paths);
    writeJson(join(out, 'locations-after-setup.json'), effective.locations);
    writeJson(join(out, 'environment.json'), environmentIdentity({ src, bench }));
    if (f.kind === 'rust') rmSync(join(effective.paths.targetDir, 'nextest', 'incremental', 'junit.xml'), { force: true });
    writeJson(join(out, 'head.json'), verifyGit(f, src, arm));
    writeJson(join(out, 'tools.json'), toolVersions(f, src));
    writeJson(join(out, 'host.json'), hostInfo(src));
    const state = priorState(f, src, { targetDir: effective.paths.targetDir, nxCache: effective.paths.nxCache, nxData: effective.paths.nxData });
    writeJson(join(out, 'state.json'), state);
    try {
      assertColdState(arm, state);
    } catch (e) {
      writeFileSync(join(out, 'steps.jsonl'), '');
      writePhase(ctx);
      throw e;
    }
    const selPath = join(out, 'selection.json');
    if (!existsSync(selPath)) throw fail('run select first: selection.json is missing');
    const selection = JSON.parse(readFileSync(selPath, 'utf8'));
    if ((isB(arm) && selection.mode !== 'affected') || (arm === 'seedA' && selection.mode === 'affected')) throw fail(`selection mode ${selection.mode} does not belong to ${arm}`);
    const steps = commandManifest(f, arm, selection);
    writeJson(join(out, 'commands.json'), { digest: manifestDigest(steps), steps: steps.map(({ name, argv }) => ({ name, argv })) });
    const env = { ...process.env, INC_OUT: out };
    if (f.kind === 'ts') writeJson(join(out, 'nx-env.json'), { NX_NO_CLOUD: env.NX_NO_CLOUD ?? null, NX_DAEMON: env.NX_DAEMON ?? null });
    if (f.kind === 'ts') mkdirSync(join(out, 'vitest'), { recursive: true });
    await runSteps(steps, { cwd: src, env, out, harness });
    if (f.kind === 'rust') {
      const meta = readJson(join(out, 'cargo-meta.json')) ?? {};
      const parsed = parseCargoMessages(readIf(join(out, 'build.stdout')), { root: meta.root, manifestToName: new Map(Object.entries(meta.manifestToName ?? {})) });
      try {
        writeJson(join(out, 'build-artifacts.json'), { libs: { [f.doctest.package]: libArtifact(parsed, f.doctest.package) } });
      } catch {
        /* the build failed or produced no library: verify reports it */
      }
    }
    writeJson(join(out, 'locations-after-run.json'), effectiveLocations(f, { src, bench }).locations);
    const phase = writePhase(ctx);
    console.log(summary(phase));
    if (phase.failedStep) throw fail(`step ${phase.failedStep} failed`);
    if (phase.status === 'failed') throw fail(`checks failed: ${Object.entries(phase.checks).filter(([, v]) => !v).map(([k]) => k).join(', ')}`);
  },
  'verify'(args) {
    const ctx = context(args);
    const { f, arm, src, out, harness } = ctx;
    if (args.expect !== undefined) throw fail('--expect is not supported: the probe expectation is fixed by the arm');
    const side = probeSide(arm);
    mkdirSync(out, { recursive: true });
    let probe;
    if (f.kind === 'rust') {
      const artifacts = args.artifacts ?? join(out, 'build-artifacts.json');
      probe = existsSync(artifacts) ? runRustProbe(f, { artifacts, harness, out, side, env: process.env }) : { ran: false, side, pass: false, error: 'no build artifact manifest: the build did not produce the library' };
    } else {
      probe = runTsProbe(f, { src: args.artifacts ? resolve(args.artifacts) : src, harness, side, env: process.env });
    }
    writeJson(join(out, 'probe.json'), probe);
    const phase = writePhase(ctx);
    console.log(`probe (${side}): ${probe.pass ? 'pass' : 'FAIL'}; ${summary(phase)}`);
    if (!probe.pass) throw fail('probe failed');
  },
  'record'(args) {
    const phase = writePhase(context(args));
    console.log(summary(phase));
  },
  'compare'(args) {
    need(args, 'cold');
    const others = [args.warm, args.automatic, args.other].filter((x) => x !== undefined);
    if (others.length !== 1) throw fail('give exactly one of --warm, --automatic or --other: warmB and automaticB are never compared together');
    const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
    const cold = read(args.cold);
    const other = read(others[0]);
    if (args.warm && other.arm !== 'warmB') throw fail('--warm must be a warmB phase');
    if (args.automatic && other.arm !== 'automaticB') throw fail('--automatic must be an automaticB phase');
    const problems = compareB(cold, other);
    if (args.seed) {
      const seed = read(args.seed);
      if (seed.arm !== 'seedA') problems.push('--seed must be a seedA phase');
      if (seed.status !== 'ok') problems.push(`seedA did not pass (status ${seed.status})`);
      for (const [name, x, y] of [['seedA and coldB', seed, cold], ['seedA and the other B', seed, other], ['coldB and the other B', cold, other]]) {
        const shared = distinctEnvironments(x.environment, y.environment);
        if (shared.length) problems.push(`${name} share environment facets: ${shared.join(', ')}`);
      }
    }
    if (problems.length) throw fail(problems.join('; '));
    console.log(`coldB and ${other.arm} (${other.armClass}) ran identical commands`);
  },
  'checkout-clean'(args) {
    need(args, 'fixture', 'repo', 'out');
    const f = loadFixture(args.fixture);
    const r = cleanUntracked(f, args.repo);
    writeJson(join(resolve(args.out), LOCAL_REMOVED_FILE), r.removed);
    writeJson(join(resolve(args.out), 'checkout-clean.json'), { ...summarizeRemoved(r.removed), preserved: r.preserved });
    console.log(`checkout clean: removed ${r.removed.length} untracked path(s), preserved ${r.preserved.join(', ')}`);
  },
  'assert-path'(args) {
    need(args, 'arm');
    assertArm(args.arm);
    assertAutomaticPath(args.arm, ...(args._ ?? []));
  },
  'artifact-list'() {
    console.log(UPLOAD_FILES.join('\n'));
  },
};

export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!COMMANDS[cmd]) {
    console.error(`usage: incremental.mjs <${Object.keys(COMMANDS).join('|')}> [--key value ...]`);
    return 2;
  }
  try {
    await COMMANDS[cmd](parseArgs(rest));
    return 0;
  } catch (e) {
    console.error(e.incremental ? `incremental: ${e.message}` : `incremental: unexpected error: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)));
