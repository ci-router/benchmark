import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listWorkloads } from './plan.mjs';
import * as inc from './incremental.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const rustFixture = inc.loadFixture(join(root, 'workloads', 'incremental-ripgrep-v1', 'fixture.json'));
const tsFixture = inc.loadFixture(join(root, 'workloads', 'incremental-tanstack-v1', 'fixture.json'));
const cli = join(root, 'bench', 'incremental.mjs');

const node = (args, env = {}) => spawnSync('node', [cli, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });

// A cargo metadata document with the dependency edges of the frozen ripgrep fixture (and the excluded grep-pcre2).
function rustMetadata(edges = rustFixture.graph.edges) {
  const base = '/work/ripgrep';
  const dirs = { globset: 'crates/globset', grep: 'crates/grep', 'grep-cli': 'crates/cli', 'grep-matcher': 'crates/matcher', 'grep-printer': 'crates/printer', 'grep-regex': 'crates/regex', 'grep-searcher': 'crates/searcher', ignore: 'crates/ignore', 'grep-pcre2': 'crates/pcre2', ripgrep: '' };
  const id = (n) => `path+file://${base}/${dirs[n]}#${n}@1.0.0`.replace('//#', '#');
  const names = Object.keys(dirs);
  return {
    workspace_root: base,
    workspace_members: names.map(id),
    packages: names.map((n) => ({ id: id(n), name: n, manifest_path: `${base}/${dirs[n] ? `${dirs[n]}/` : ''}Cargo.toml` })),
    resolve: {
      nodes: names.map((n) => ({
        id: id(n),
        deps: [...edges.filter((e) => e.startsWith(`${n}>`)).map((e) => e.split('>')[1]), ...(n === 'grep-pcre2' ? ['grep-matcher'] : [])].map((d) => ({ pkg: id(d), dep_kinds: [{ kind: null }] })),
      })),
    },
  };
}

// ---------- fixtures

test('both fixtures are valid, strict subsets, and the counts of the design', () => {
  assert.equal(rustFixture.scope.packages.length, 9);
  assert.deepEqual(rustFixture.expectedAffected, ['globset', 'grep', 'grep-cli', 'ignore', 'ripgrep']);
  assert.equal(inc.declaredScope(tsFixture).length, 4);
  assert.deepEqual(tsFixture.expectedAffected, ['@tanstack/react-query', '@tanstack/react-query-persist-client']);
  for (const f of [rustFixture, tsFixture]) {
    assert.match(f.a.commit, /^[0-9a-f]{40}$/);
    assert.match(f.lock.blob, /^[0-9a-f]{40}$/);
  }
  assert.equal(rustFixture.lock.blob, '5ca69a0a595e8f8855cd5f29fc9f5dc580d03c08');
  assert.equal(tsFixture.lock.blob, 'fca79d6e7eb33eef60d820b130859ef6d91131b4');
});

test('a fixture whose expected set is not a strict subset of its scope is rejected', () => {
  const bad = structuredClone(rustFixture);
  bad.expectedAffected = [...bad.scope.packages];
  assert.throws(() => inc.validateFixture(bad), /strict subset/);
  const outside = structuredClone(tsFixture);
  outside.expectedAffected = ['@tanstack/vue-query'];
  assert.throws(() => inc.validateFixture(outside), /subset of the scope/);
});

test('the fixtures stay out of the scheduled workload list', () => {
  const ids = listWorkloads(join(root, 'workloads'));
  assert.ok(!ids.includes('incremental-ripgrep-v1') && !ids.includes('incremental-tanstack-v1'));
  for (const w of ['incremental-ripgrep-v1', 'incremental-tanstack-v1']) {
    assert.ok(existsSync(join(root, 'workloads', w, 'internal-only')));
    for (const f of ['fixture.json', 'setup.sh', 'select.sh', 'build-test.sh', 'verify.sh', 'graph-check.sh']) assert.ok(existsSync(join(root, 'workloads', w, f)), f);
  }
});

// ---------- package closure and selection

test('package closure: the reverse dependency closure of globset is the five frozen packages', () => {
  const meta = rustMetadata();
  assert.deepEqual(inc.rustClosure(meta, ['crates/globset/src/lib.rs'], { exclude: ['grep-pcre2'] }), rustFixture.expectedAffected);
  assert.deepEqual(inc.rustScopeEdges(meta, { exclude: ['grep-pcre2'] }), [...rustFixture.graph.edges].sort());
});

test('package closure: an unchanged prerequisite is not selected, a leaf only selects itself, dev edges count', () => {
  const meta = rustMetadata();
  assert.deepEqual(inc.rustClosure(meta, ['crates/matcher/src/lib.rs'], { exclude: ['grep-pcre2'] }), ['grep', 'grep-matcher', 'grep-printer', 'grep-regex', 'grep-searcher', 'ripgrep']);
  assert.deepEqual(inc.rustClosure(meta, ['src/main.rs']), ['ripgrep']);
  assert.ok(!inc.rustClosure(meta, ['crates/globset/src/lib.rs']).includes('grep-matcher'));
});

test('package closure: the longest matching package directory owns a file', () => {
  const meta = rustMetadata();
  assert.deepEqual(inc.rustClosure(meta, ['crates/ignore/src/walk.rs']), ['ignore', 'ripgrep']);
});

test('selection: a mismatch with the frozen set marks the fixture invalid instead of shrinking the suite', () => {
  const meta = rustMetadata();
  const f = structuredClone(rustFixture);
  f.changedFiles = ['crates/ignore/src/lib.rs'];
  assert.throws(() => inc.rustSelection(f, 'coldB', meta), /invalid fixture/);
  const fewer = structuredClone(rustFixture);
  fewer.scope.packages = rustFixture.scope.packages.filter((p) => p !== 'grep-printer');
  assert.throws(() => inc.rustSelection(fewer, 'seedA', meta), /declared scope/);
});

test('selection: seedA names the whole scope, B names the frozen five, and both B arms agree', () => {
  const meta = rustMetadata();
  assert.equal(inc.rustSelection(rustFixture, 'seedA', meta).packages.length, 9);
  assert.deepEqual(inc.rustSelection(rustFixture, 'coldB', meta), inc.rustSelection(rustFixture, 'warmB', meta));
});

test('empty selection is rejected: no owner for the changed file, and nothing affected in the declared scope', () => {
  assert.throws(() => inc.rustClosure(rustMetadata(), ['docs/outside.md'], { exclude: ['grep-pcre2', 'ripgrep'] }), /no workspace package owns/);
  const affected = '@tanstack/query-example-react-simple\nexamples/x\n';
  assert.throws(() => inc.tsSelection(tsFixture, 'coldB', affected), /empty selection/);
  assert.throws(() => inc.tsSelection(tsFixture, 'warmB', ''), /empty selection/);
  assert.throws(() => inc.commandManifest(tsFixture, 'coldB', { projects: [] }), /empty selection/);
  assert.throws(() => inc.commandManifest(rustFixture, 'warmB', { packages: [] }), /empty selection/);
});

test('TS selection intersects with the declared four and holds them to the two frozen names', () => {
  const all = `${inc.declaredScope(tsFixture).join('\n')}\n@tanstack/vue-query\n`;
  const affected = '@tanstack/react-query\n@tanstack/query-example-react-simple\n@tanstack/react-query-persist-client\n@tanstack/vue-query\n';
  const sel = inc.tsSelection(tsFixture, 'coldB', affected, all);
  assert.deepEqual(sel.projects, tsFixture.expectedAffected);
  assert.throws(() => inc.tsSelection(tsFixture, 'coldB', '@tanstack/react-query\n', all), /differs from the frozen set/);
  assert.throws(() => inc.tsSelection(tsFixture, 'coldB', affected, '@tanstack/vue-query\n'), /missing from the workspace/);
  assert.equal(inc.tsSelection(tsFixture, 'seedA', '', all).projects.length, 4);
});

test('graph check: the runtime graph must equal the frozen edges', () => {
  assert.doesNotThrow(() => inc.checkGraph(rustFixture, rustFixture.graph.edges));
  assert.throws(() => inc.checkGraph(rustFixture, rustFixture.graph.edges.slice(1)), /differ from the frozen graph/);
  const graph = { graph: { dependencies: { '@tanstack/react-query': [{ target: '@tanstack/query-core' }, { target: 'react' }], 'other': [{ target: '@tanstack/query-core' }] } } };
  assert.deepEqual(inc.tsScopeEdges(graph, inc.declaredScope(tsFixture)), ['@tanstack/react-query>@tanstack/query-core']);
});

// ---------- lock blob and tree verification against real git objects

function gitRepo() {
  const dir = tmp('inc-git-');
  const cfg = join(dir, 'gitconfig');
  writeFileSync(cfg, '[user]\n\tname = fixture\n\temail = fixture@example.invalid\n[commit]\n\tgpgsign = false\n');
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1' };
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...a) => {
    const r = spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  writeFileSync(join(repo, 'Cargo.lock'), 'lock\n');
  mkdirSync(join(repo, 'crates', 'globset'), { recursive: true });
  writeFileSync(join(repo, 'crates', 'globset', 'lib.rs'), 'a\n');
  git('add', '.');
  git('commit', '-q', '-m', 'A');
  const a = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'crates', 'globset', 'lib.rs'), 'b\n');
  git('commit', '-q', '-am', 'B');
  const b = git('rev-parse', 'HEAD');
  const fixture = structuredClone(rustFixture);
  fixture.a = { commit: a, tree: git('rev-parse', `${a}^{tree}`) };
  fixture.b = { commit: b, tree: git('rev-parse', `${b}^{tree}`) };
  fixture.lock = { path: 'Cargo.lock', blob: git('rev-parse', `${a}:Cargo.lock`) };
  fixture.changedFiles = ['crates/globset/lib.rs'];
  return { dir, repo, git, fixture, env };
}

test('lock blob and tree verification accepts the exact commits and rejects every deviation', () => {
  const { repo, git, fixture } = gitRepo();
  git('checkout', '-q', '--detach', fixture.a.commit);
  assert.equal(inc.verifyGit(fixture, repo, 'seedA').commit, fixture.a.commit);
  git('checkout', '-q', '--detach', fixture.b.commit);
  const ok = inc.verifyGit(fixture, repo, 'warmB');
  assert.equal(ok.lockBlob, fixture.lock.blob);
  assert.deepEqual(ok.changedFiles, ['crates/globset/lib.rs']);

  assert.throws(() => inc.verifyGit(fixture, repo, 'seedA'), /expected/);
  assert.throws(() => inc.verifyGit({ ...fixture, b: { ...fixture.b, tree: 'f'.repeat(40) } }, repo, 'coldB'), /tree id/);
  assert.throws(() => inc.verifyGit({ ...fixture, lock: { ...fixture.lock, blob: '0'.repeat(40) } }, repo, 'coldB'), /lock blob/);
  assert.throws(() => inc.verifyGit({ ...fixture, changedFiles: ['crates/other.rs'] }, repo, 'coldB'), /A\.\.B changes/);
  writeFileSync(join(repo, 'crates', 'globset', 'lib.rs'), 'edited\n');
  assert.throws(() => inc.verifyGit(fixture, repo, 'coldB'), /not clean/);
});

test('lock verification catches a lock file changed between A and B', () => {
  const { repo, git, fixture } = gitRepo();
  writeFileSync(join(repo, 'Cargo.lock'), 'changed\n');
  git('commit', '-q', '-am', 'C');
  const c = git('rev-parse', 'HEAD');
  const moved = { ...fixture, b: { commit: c, tree: git('rev-parse', `${c}^{tree}`) } };
  assert.throws(() => inc.verifyGit(moved, repo, 'coldB'), /lock blob at B/);
});

test('verify-git rejects a B that is not a child of A', () => {
  const { repo, git, fixture } = gitRepo();
  git('checkout', '-q', '--detach', fixture.a.commit);
  writeFileSync(join(repo, 'extra.txt'), 'x\n');
  git('add', '.');
  git('commit', '-q', '-m', 'sibling');
  const sib = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach', sib);
  const f = { ...fixture, b: { commit: sib, tree: git('rev-parse', `${sib}^{tree}`) }, changedFiles: ['extra.txt'] };
  assert.doesNotThrow(() => inc.verifyGit(f, repo, 'coldB'));
  git('commit', '-q', '--allow-empty', '-m', 'second');
  const grand = git('rev-parse', 'HEAD');
  assert.throws(() => inc.verifyGit({ ...f, b: { commit: grand, tree: git('rev-parse', `${grand}^{tree}`) } }, repo, 'coldB'), /only parent/);
});

// ---------- command manifests: identical B, no A inside B

test('B manifests are byte-identical between cold and warm, and never name the whole scope', () => {
  for (const [f, sel] of [[rustFixture, { packages: rustFixture.expectedAffected }], [tsFixture, { projects: tsFixture.expectedAffected }]]) {
    const cold = inc.commandManifest(f, 'coldB', sel);
    const warm = inc.commandManifest(f, 'warmB', sel);
    assert.equal(JSON.stringify(cold), JSON.stringify(warm));
    assert.equal(inc.manifestDigest(cold), inc.manifestDigest(warm));
    const flat = cold.flatMap((s) => s.argv).join(' ');
    assert.ok(!flat.includes('--workspace'));
    assert.doesNotThrow(() => inc.assertIdenticalB({ steps: cold, selection: sel.packages ?? sel.projects }, { steps: warm, selection: sel.packages ?? sel.projects }));
  }
  const seed = inc.commandManifest(rustFixture, 'seedA', {});
  assert.ok(seed[0].argv.includes('--workspace') && seed[0].argv.includes('grep-pcre2'));
  assert.notEqual(inc.manifestDigest(seed), inc.manifestDigest(inc.commandManifest(rustFixture, 'coldB', { packages: rustFixture.expectedAffected })));
});

test('Rust B runs the five packages with the same jobs and threads as A, plus the globset doctests', () => {
  const b = inc.commandManifest(rustFixture, 'coldB', { packages: rustFixture.expectedAffected });
  const names = b.map((s) => s.name);
  assert.deepEqual(names, ['build', 'build-tests', 'nextest', 'doctest']);
  const build = b[0].argv;
  for (const p of rustFixture.expectedAffected) assert.ok(build.join(' ').includes(`-p ${p}`));
  assert.ok(build.includes('--locked') && build.includes('--offline'));
  assert.deepEqual(b[3].argv.slice(0, 3), ['cargo', 'test', '--locked']);
  assert.ok(b[3].argv.includes('--doc') && b[3].argv.includes('globset'));
  const a = inc.commandManifest(rustFixture, 'seedA', {});
  const pick = (m, flag) => m.flatMap((s) => s.argv.flatMap((x, i, arr) => (x === flag ? [arr[i + 1]] : [])));
  assert.deepEqual(pick(a, '--jobs'), pick(b, '--jobs'));
  assert.deepEqual(pick(a, '--test-threads'), pick(b, '--test-threads'));
});

test('TS B runs the same two Nx invocations as A, on the two selected projects only', () => {
  const a = inc.commandManifest(tsFixture, 'seedA', {});
  const b = inc.commandManifest(tsFixture, 'warmB', { projects: tsFixture.expectedAffected });
  assert.deepEqual(a.map((s) => s.argv.slice(0, 6)), b.map((s) => s.argv.slice(0, 6)));
  assert.deepEqual(b.map((s) => s.argv[5]), ['build', 'test:lib']);
  const projects = (m) => m.argv[m.argv.indexOf('--projects') + 1].split(',');
  assert.equal(projects(a[0]).length, 4);
  assert.deepEqual(projects(b[0]), tsFixture.expectedAffected);
  assert.equal(b[0].argv[b[0].argv.indexOf('--parallel') + 1], '2');
});

test('the dot-directory guard refuses a path the Vitest typecheck glob would not match', () => {
  assert.throws(() => inc.assertPlainPath('/home/x/.capy/work/bench'), /dot-directory/);
  assert.doesNotThrow(() => inc.assertPlainPath('/home/runner/bench'));
});

// ---------- parsers

test('cargo messages: fresh and compiled artifacts are counted for the workspace and the dependencies', () => {
  const msg = (id, name, kinds, fresh, files) => JSON.stringify({ reason: 'compiler-artifact', package_id: id, manifest_path: `/w/${name}/Cargo.toml`, target: { name, kind: kinds }, fresh, filenames: files });
  const text = [
    msg('path+file:///w/crates/globset#0.4.15', 'globset', ['lib'], false, ['/w/target/debug/libglobset.rlib']),
    msg('path+file:///w/crates/cli#grep-cli@0.1.11', 'grep_cli', ['lib'], true, ['/w/target/debug/libgrep_cli.rlib']),
    msg('registry+https://github.com/rust-lang/crates.io-index#memchr@2.7.4', 'memchr', ['lib'], true, []),
    JSON.stringify({ reason: 'build-finished', success: true }),
    'not json',
  ].join('\n');
  const parsed = inc.parseCargoMessages(text, { manifestToName: new Map([['/w/grep_cli/Cargo.toml', 'grep-cli']]) });
  assert.deepEqual(parsed.workspace, { total: 2, fresh: 1, compiled: 1 });
  assert.deepEqual(parsed.dependencies, { total: 1, fresh: 1, compiled: 0 });
  assert.deepEqual(parsed.byPackage, { globset: { fresh: 0, compiled: 1 }, 'grep-cli': { fresh: 1, compiled: 0 } });
  assert.deepEqual(inc.libArtifact(parsed, 'globset'), { rlib: '/w/target/debug/libglobset.rlib', depsDir: '/w/target/debug/deps' });
  assert.throws(() => inc.libArtifact(parsed, 'ignore'), /no compiled library/);
  assert.equal(inc.packageNameOfId('aho-corasick 1.1.3 (registry+x)'), 'aho-corasick');
});

test('junit and doctest output give test counts and ids, without counting skipped tests as executed', () => {
  const xml = '<testsuite><testcase name="a" classname="globset"/><testcase name="b" classname="ripgrep::integration"><failure message="x"/></testcase><testcase name="c" classname="ignore"><skipped/></testcase><testcase name="d" classname="grep"><flakyFailure/></testcase></testsuite>';
  const j = inc.parseJunit(xml);
  assert.equal(j.executed, 3);
  assert.equal(j.failed, 1);
  assert.equal(j.skipped, 1);
  assert.equal(j.flaky, 1);
  assert.deepEqual(j.ids.map(inc.packageOfBinary), ['globset', 'grep', 'ripgrep']);
  assert.deepEqual(inc.parseDoctests('test result: ok. 4 passed; 0 failed; 1 ignored; 0 measured\ntest result: ok. 0 passed; 0 failed; 0 ignored'), { passed: 4, failed: 0, ignored: 1 });
});

test('Nx output: a task header with a cache marker is restored, one without is executed, extra arguments are ignored', () => {
  const text = [
    ' NX   Nx Cloud manually disabled',
    '> nx run @tanstack/query-core:build  [local cache]',
    '> nx run @tanstack/react-query:build',
    '> nx run @tanstack/react-query:"test:lib" --reporter=default --reporter=/b/vitest-recorder.mjs',
    '> nx run @tanstack/query-core:compile  [existing outputs match the cache, left as is]',
    'noise > nx run x:y',
    ' NX   Successfully ran target build for 2 projects',
    'Nx read the output from the cache instead of running the command for 2 out of 4 tasks.',
  ].join('\n');
  const t = inc.parseNxTasks(text);
  assert.equal(t.executed, 2);
  assert.equal(t.restored, 2);
  assert.deepEqual(t.tasks.map((x) => `${x.project}:${x.target}:${x.status}`), ['@tanstack/query-core:build:restored', '@tanstack/react-query:build:executed', '@tanstack/react-query:test:lib:executed', '@tanstack/query-core:compile:restored']);
  assert.equal(t.summaryRestored, 2);
  assert.equal(t.summaryTotal, 4);
  assert.ok(t.cloudDisabled);
});

// ---------- probes: a stale A artifact must fail the B probe

test('probe evaluation: A output is never accepted as B, for both workloads', () => {
  assert.equal(inc.evaluateRustProbe(rustFixture, 'B', 'x{y}').pass, false);
  assert.equal(inc.evaluateRustProbe(rustFixture, 'B', 'x[{]y[}]').pass, true);
  assert.equal(inc.evaluateRustProbe(rustFixture, 'A', 'x{y}').pass, true);
  assert.equal(inc.evaluateTsProbe(tsFixture, 'B', { noQueryFn: false, withQueryFn: false }).pass, false);
  assert.equal(inc.evaluateTsProbe(tsFixture, 'B', { noQueryFn: true, withQueryFn: false }).pass, true);
  assert.equal(inc.evaluateTsProbe(tsFixture, 'B', { noQueryFn: true, withQueryFn: true }).pass, false);
  assert.equal(inc.evaluateTsProbe(tsFixture, 'A', { noQueryFn: true, withQueryFn: false }).pass, false);
  assert.equal(inc.probeSide('seedA'), 'A');
  assert.equal(inc.probeSide('warmB'), 'B');
  assert.equal(inc.probeSide('coldB', 'A'), 'B');
  assert.equal(inc.probeSide('warmB', 'A'), 'B');
});

// A fake rustc: the "library" file holds what escape() returns, and the fake probe binary prints it.
function fakeRust() {
  const dir = tmp('inc-rust-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'rustc'), '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in --extern) lib="${2#*=}"; shift;; -o) out="$2"; shift;; esac; shift; done\n[ -f "$lib" ] || exit 1\nprintf \'#!/bin/sh\\ncat "%s"\\n\' "$lib" > "$out"\nchmod +x "$out"\n');
  chmodSync(join(bin, 'rustc'), 0o755);
  return { dir, bin };
}

function artifactManifest(dir, name, observed) {
  mkdirSync(join(dir, 'target', 'debug', 'deps'), { recursive: true });
  const rlib = join(dir, 'target', 'debug', 'libglobset.rlib');
  writeFileSync(rlib, observed);
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify({ libs: { globset: { rlib, depsDir: join(dir, 'target', 'debug', 'deps') } } }));
  return file;
}

test('stale-A artifact: the B probe fails on A output and passes on B output, through the CLI', () => {
  const { dir, bin } = fakeRust();
  const harness = join(dir, 'harness');
  const aDir = join(dir, 'a');
  const bDir = join(dir, 'b');
  for (const d of [harness, aDir, bDir]) mkdirSync(d, { recursive: true });
  const fixture = join(dir, 'fixture.json');
  writeFileSync(fixture, JSON.stringify(rustFixture));
  const stale = artifactManifest(aDir, 'artifacts', 'x{y}');
  const fresh = artifactManifest(bDir, 'artifacts', 'x[{]y[}]');
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const run = (out, artifacts, extra = []) => node(['verify', '--fixture', fixture, '--arm', 'coldB', '--src', dir, '--out', out, '--harness', harness, '--artifacts', artifacts, ...extra], env);

  const bad = run(join(dir, 'out-stale'), stale);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  const probe = JSON.parse(readFileSync(join(dir, 'out-stale', 'probe.json'), 'utf8'));
  assert.equal(probe.ran, true);
  assert.equal(probe.observed, 'x{y}');
  assert.equal(probe.pass, false);
  assert.equal(JSON.parse(readFileSync(join(dir, 'out-stale', 'phase.json'), 'utf8')).status, 'failed');

  const good = run(join(dir, 'out-fresh'), fresh);
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.equal(JSON.parse(readFileSync(join(dir, 'out-fresh', 'probe.json'), 'utf8')).observed, 'x[{]y[}]');
  const aProbe = node(['verify', '--fixture', fixture, '--arm', 'seedA', '--src', dir, '--out', join(dir, 'out-a'), '--harness', harness, '--artifacts', stale], env);
  assert.equal(aProbe.status, 0, aProbe.stdout + aProbe.stderr);
});

test('B arms cannot be told to expect A: --expect is refused and no probe is written, so a stale A is never accepted as B', () => {
  const { dir, bin } = fakeRust();
  const fixture = join(dir, 'fixture.json');
  writeFileSync(fixture, JSON.stringify(rustFixture));
  const stale = artifactManifest(join(dir, 'a'), 'artifacts', 'x{y}');
  for (const arm of ['coldB', 'warmB', 'seedA']) {
    for (const value of ['A', 'B']) {
      const out = join(dir, `o-${arm}-${value}`);
      const r = node(['verify', '--fixture', fixture, '--arm', arm, '--src', dir, '--out', out, '--harness', dir, '--artifacts', stale, '--expect', value], { PATH: `${bin}:${process.env.PATH}` });
      assert.equal(r.status, 1, `${arm} ${value}`);
      assert.match(r.stderr, /--expect is not supported/);
      assert.ok(!existsSync(join(out, 'probe.json')));
    }
  }
  const staleB = node(['verify', '--fixture', fixture, '--arm', 'warmB', '--src', dir, '--out', join(dir, 'o-stale'), '--harness', dir, '--artifacts', stale], { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(staleB.status, 1);
  const probe = JSON.parse(readFileSync(join(dir, 'o-stale', 'probe.json'), 'utf8'));
  assert.equal(probe.side, 'B');
  assert.equal(probe.pass, false);
});

test('a recorded probe whose side does not match the arm fails the phase', () => {
  const out = tsOut('', {});
  writeFileSync(join(out, 'probe.json'), JSON.stringify({ ran: true, side: 'A', pass: true }));
  const p = inc.buildPhaseArtifact(tsFixture, 'warmB', out, { src: out });
  assert.equal(p.checks.probeExpectsOwnSide, false);
  assert.equal(p.status, 'failed');
});

test('stale-A artifact: a missing library artifact fails the probe instead of passing', () => {
  const { dir, bin } = fakeRust();
  const fixture = join(dir, 'fixture.json');
  writeFileSync(fixture, JSON.stringify(rustFixture));
  const r = node(['verify', '--fixture', fixture, '--arm', 'warmB', '--src', dir, '--out', join(dir, 'o'), '--harness', dir, '--artifacts', join(dir, 'nope.json')], { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'o', 'probe.json'), 'utf8')).ran, false);
});

// ---------- end to end with a fake cargo: missing cache, cold start, no A inside B

function fakeCargo(dir, { includeForeignTest = false, fresh = false, testPackages = ['globset', 'grep'] } = {}) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const art = (id, fresh) => JSON.stringify({ reason: 'compiler-artifact', package_id: id, manifest_path: '/x', target: { name: 'n', kind: ['lib'] }, fresh, filenames: ['/x/target/debug/libglobset.rlib'] });
  const lines = [art('path+file:///w/crates/globset#0.4.15', false), art('registry+x#memchr@2.7.4', fresh)].join('\\n');
  const tests = [...testPackages, ...(includeForeignTest ? ['grep-matcher'] : [])];
  const junit = `<testsuite>${tests.map((t) => `<testcase name="t" classname="${t}"/>`).join('')}</testsuite>`;
  writeFileSync(
    join(bin, 'cargo'),
    `#!/bin/sh
echo "$@" >> "$FAKE_LOG"
case "$1" in
  --version) echo "cargo 1.98.0";;
  build) printf '${lines}\\n';;
  test) case "$*" in *--doc*) echo "test result: ok. 3 passed; 0 failed; 0 ignored";; *) printf '${lines}\\n';; esac;;
  nextest) case "$2" in --version) echo "cargo-nextest 0.9.98";; *) T="\${CARGO_TARGET_DIR:-target}"; mkdir -p "$T/nextest/incremental"; printf '%s' '${junit}' > "$T/nextest/incremental/junit.xml";; esac;;
esac
`,
  );
  chmodSync(join(bin, 'cargo'), 0o755);
  writeFileSync(join(bin, 'rustc'), '#!/bin/sh\necho "rustc 1.98.0"\n');
  chmodSync(join(bin, 'rustc'), 0o755);
  return bin;
}

function phaseSetup(arm, opts = {}) {
  const g = gitRepo();
  const f = g.fixture;
  f.scope = { ...rustFixture.scope };
  g.git('checkout', '-q', '--detach', arm === 'seedA' ? f.a.commit : f.b.commit);
  const out = join(g.dir, 'out');
  mkdirSync(out);
  const sel = arm === 'seedA' ? { mode: 'workspace', packages: f.scope.packages } : { mode: 'affected', packages: ['globset', 'grep'] };
  writeFileSync(join(out, 'selection.json'), JSON.stringify(sel));
  const fixture = join(g.dir, 'fixture.json');
  const fx = { ...f, expectedAffected: ['globset', 'grep'], testlessPackages: opts.testless ?? [] };
  writeFileSync(fixture, JSON.stringify(fx));
  const bin = fakeCargo(g.dir, { ...opts, testPackages: opts.testPackages ?? sel.packages });
  const log = join(g.dir, 'cargo.log');
  writeFileSync(log, '');
  const run = () => node(['build-test', '--fixture', fixture, '--arm', arm, '--src', g.repo, '--out', out, '--harness', opts.harness ?? g.dir], { PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, HOME: g.dir, GIT_CONFIG_GLOBAL: g.env.GIT_CONFIG_GLOBAL, ...(opts.env ?? {}) });
  const phase = () => JSON.parse(readFileSync(join(out, 'phase.json'), 'utf8'));
  return { ...g, out, run, log, phase };
}

test('missing cache: warmB with no A state runs as a cold build and records that no state was present', () => {
  const s = phaseSetup('warmB');
  const r = s.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const p = s.phase();
  assert.equal(p.warmStatePresent, false);
  assert.equal(p.priorState.present, false);
  assert.equal(p.build.dependencies.fresh, 0);
  assert.equal(p.status, 'incomplete');
  assert.equal(p.checks.testsNonEmpty, true);
});

test('missing cache: warmB records the state it was given and the fresh artifacts it reused', () => {
  const s = phaseSetup('warmB', { fresh: true });
  mkdirSync(join(s.repo, 'target', 'debug'), { recursive: true });
  writeFileSync(join(s.repo, 'target', 'debug', 'x.o'), 'state');
  const r = s.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const p = s.phase();
  assert.equal(p.warmStatePresent, true);
  assert.equal(p.priorState.target.files, 1);
  assert.deepEqual(p.build.dependencies, { total: 1, fresh: 1, compiled: 0 });
});

test('cold control: coldB refuses to start when build state is present and records the failure', () => {
  const s = phaseSetup('coldB');
  mkdirSync(join(s.repo, 'target', 'debug'), { recursive: true });
  writeFileSync(join(s.repo, 'target', 'debug', 'x.o'), 'state');
  const r = s.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cold control must start empty/);
  assert.equal(s.phase().checks.coldStartedEmpty, false);
  assert.equal(readFileSync(s.log, 'utf8').split('\n').filter((l) => l && !/--version|^metadata /.test(l)).length, 0, 'no build command ran');
});

test('no re-run of A inside B: cold and warm B issue the same cargo commands, none naming the workspace or the unselected packages', () => {
  const logs = [];
  const harness = tmp('inc-harness-');
  for (const arm of ['coldB', 'warmB']) {
    const s = phaseSetup(arm, { harness });
    const r = s.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    logs.push(readFileSync(s.log, 'utf8').split('\n').filter((l) => l && !/--version|^metadata /.test(l)));
    const p = s.phase();
    assert.equal(p.checks.onlySelectedPackagesTested, true);
    assert.deepEqual(p.selection.packages, ['globset', 'grep']);
  }
  assert.deepEqual(logs[0], logs[1]);
  const joined = logs[0].join('\n');
  assert.ok(!joined.includes('--workspace') && !joined.includes('--exclude'));
  assert.ok(!joined.includes('grep-printer') && !joined.includes('grep-matcher'));
  assert.equal(logs[0].length, 4);
});

test('no re-run of A inside B: a test of an unselected package running in B fails the phase', () => {
  const s = phaseSetup('coldB', { includeForeignTest: true });
  const r = s.run();
  assert.equal(r.status, 1);
  assert.equal(s.phase().checks.onlySelectedPackagesTested, false);
  assert.equal(s.phase().status, 'failed');
});

test('every selected Rust package must have executed tests, except the packages the fixture declares test-less', () => {
  const missing = phaseSetup('warmB', { testPackages: ['globset'] });
  assert.equal(missing.run().status, 1);
  assert.equal(missing.phase().checks.everySelectedPackageExecutedTests, false);
  assert.equal(missing.phase().status, 'failed');

  const declared = phaseSetup('warmB', { testPackages: ['globset'], testless: ['grep'] });
  const ok = declared.run();
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(declared.phase().checks.everySelectedPackageExecutedTests, true);

  const drift = phaseSetup('warmB', { testless: ['grep'] });
  assert.equal(drift.run().status, 1);
  assert.equal(drift.phase().checks.testlessPackagesStayTestless, false);
});

test('compareB fails when cold and warm executed different tests', () => {
  const mk = (arm, digest) => ({ arm, status: 'ok', commandsDigest: 'd', selection: { packages: ['a'] }, settings: {}, tools: {}, head: { commit: 'c', tree: 't' }, tests: { nextest: { idsDigest: digest, executed: 3 }, doctest: { passed: 1 } } });
  assert.deepEqual(inc.compareB(mk('coldB', 'x'), mk('warmB', 'x')), []);
  assert.deepEqual(inc.compareB(mk('coldB', 'x'), mk('warmB', 'y')), ['executed test ids differ']);
  const ts = (arm, d) => ({ ...mk(arm, 'x'), tests: { byProject: { p: { executed: 2, idsDigest: d } } } });
  assert.deepEqual(inc.compareB(ts('coldB', 'a'), ts('warmB', 'a')), []);
  assert.deepEqual(inc.compareB(ts('coldB', 'a'), ts('warmB', 'b')), ['executed test ids differ']);
});

test('seedA runs the whole declared scope with the exclusion and the same step list as B', () => {
  const s = phaseSetup('seedA');
  const r = s.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const log = readFileSync(s.log, 'utf8');
  assert.match(log, /--workspace --exclude grep-pcre2/);
  assert.equal(s.phase().checks.onlySelectedPackagesTested, undefined);
});

test('build-test refuses to run without a selection, or with one that belongs to another arm', () => {
  const s = phaseSetup('coldB');
  writeFileSync(join(s.out, 'selection.json'), JSON.stringify({ mode: 'workspace', packages: ['globset'] }));
  assert.equal(s.run().status, 1);
  const t = phaseSetup('coldB');
  spawnSync('rm', ['-f', join(t.out, 'selection.json')]);
  const r = t.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /select first/);
});

// ---------- the TS recorder: executed versus restored, and replayed logs are not test runs

function tsOut(tasksLog, vitest) {
  const out = tmp('inc-ts-');
  mkdirSync(join(out, 'vitest'));
  writeFileSync(join(out, 'steps.jsonl'), `${JSON.stringify({ name: 'build', seconds: 1, exit: 0 })}\n${JSON.stringify({ name: 'test', seconds: 2, exit: 0 })}\n`);
  writeFileSync(join(out, 'build.stdout'), ' NX   Nx Cloud manually disabled\n> nx run @tanstack/react-query:build\n');
  writeFileSync(join(out, 'test.stdout'), ` NX   Nx Cloud manually disabled\n${tasksLog}\n`);
  writeFileSync(join(out, 'selection.json'), JSON.stringify({ mode: 'affected', projects: tsFixture.expectedAffected }));
  writeFileSync(join(out, 'nx-env.json'), JSON.stringify({ NX_NO_CLOUD: 'true', NX_DAEMON: 'false' }));
  writeFileSync(join(out, 'state.json'), JSON.stringify({ kind: 'ts', nxCacheEntries: 3, present: true }));
  for (const [project, count] of Object.entries(vitest)) writeFileSync(join(out, 'vitest', `${project.replace(/\W/g, '_')}.json`), JSON.stringify({ project, tests: Array.from({ length: count }, (_, i) => ({ id: `t${i}`, state: 'pass', retry: 0 })) }));
  return out;
}

test('TS recorder: every selected project must have executed tests; a restored test task replays a log and is a failure', () => {
  const task = (p, restored) => `> nx run ${p}:"test:lib"${restored ? '  [local cache]' : ''}`;
  const [react, persist] = tsFixture.expectedAffected;
  const good = tsOut([task(react, false), task(persist, false)].join('\n'), { [react]: 424, [persist]: 10 });
  const ok = inc.buildPhaseArtifact(tsFixture, 'warmB', good, { src: good });
  assert.equal(ok.checks.everySelectedTestExecuted, true);
  assert.equal(ok.checks.testTasksCoverSelection, true);
  assert.equal(ok.warmStatePresent, true);
  assert.equal(ok.status, 'incomplete');

  const restored = tsOut([task(react, false), task(persist, true)].join('\n'), { [react]: 424 });
  const r = inc.buildPhaseArtifact(tsFixture, 'warmB', restored, { src: restored });
  assert.equal(r.nx.test.executed, 1);
  assert.equal(r.nx.test.restored, 1);
  assert.equal(r.checks.everySelectedTestExecuted, false);
  assert.equal(r.status, 'failed');

  const replayedWithStaleResult = tsOut([task(react, false), task(persist, true)].join('\n'), { [react]: 424, [persist]: 10 });
  assert.equal(inc.buildPhaseArtifact(tsFixture, 'warmB', replayedWithStaleResult, { src: replayedWithStaleResult }).checks.everySelectedTestExecuted, false);

  const silent = tsOut([task(react, false), task(persist, false)].join('\n'), { [react]: 424 });
  assert.equal(inc.buildPhaseArtifact(tsFixture, 'warmB', silent, { src: silent }).checks.everySelectedTestExecuted, false);

  const empty = tsOut([task(react, false), task(persist, false)].join('\n'), { [react]: 424, [persist]: 0 });
  assert.equal(inc.buildPhaseArtifact(tsFixture, 'warmB', empty, { src: empty }).checks.everySelectedTestExecuted, false);
});

test('TS recorder: a test task outside the selection, or a missing selected task, fails the phase', () => {
  const [react, persist] = tsFixture.expectedAffected;
  const outside = tsOut([`> nx run @tanstack/query-core:"test:lib"`, `> nx run ${react}:"test:lib"`, `> nx run ${persist}:"test:lib"`].join('\n'), { '@tanstack/query-core': 5, [react]: 5, [persist]: 5 });
  const a = inc.buildPhaseArtifact(tsFixture, 'coldB', outside, { src: outside });
  assert.equal(a.checks.noTestTasksOutsideSelection, false);
  const missing = tsOut(`> nx run ${react}:"test:lib"`, { [react]: 5 });
  assert.equal(inc.buildPhaseArtifact(tsFixture, 'coldB', missing, { src: missing }).checks.testTasksCoverSelection, false);
  const none = tsOut(`> nx run ${react}:"test:lib"\n> nx run ${persist}:"test:lib"`, {});
  assert.equal(inc.buildPhaseArtifact(tsFixture, 'coldB', none, { src: none }).checks.testsNonEmpty, false);
});

test('TS prior state: coldB is refused when Nx cache entries or build outputs exist', () => {
  const src = tmp('inc-state-');
  assert.equal(inc.priorState(tsFixture, src).present, false);
  mkdirSync(join(src, '.nx', 'cache', '12345'), { recursive: true });
  const state = inc.priorState(tsFixture, src);
  assert.equal(state.nxCacheEntries, 1);
  assert.throws(() => inc.assertColdState('coldB', state), /cold control/);
  assert.doesNotThrow(() => inc.assertColdState('warmB', state));
  const other = tmp('inc-state-');
  mkdirSync(join(other, 'packages', 'react-query', 'build'), { recursive: true });
  assert.equal(inc.priorState(tsFixture, other).present, true);
});

test('compareB flags differing commands, selections and tools between cold and warm', () => {
  const base = { arm: 'coldB', status: 'ok', commandsDigest: 'd', selection: { packages: ['a'] }, settings: { x: 1 }, tools: { rustc: '1' }, head: { commit: 'c', tree: 't' }, tests: { byProject: { a: { executed: 3, idsDigest: 'x' } } } };
  assert.deepEqual(inc.compareB(base, { ...base, arm: 'warmB' }), []);
  assert.deepEqual(inc.compareB(base, { ...base, arm: 'warmB', commandsDigest: 'e' }), ['command digests differ']);
  assert.ok(inc.compareB(base, { ...base, arm: 'warmB', tools: { rustc: '2' }, selection: { packages: ['b'] } }).length === 2);
  assert.ok(inc.compareB(base, { ...base, arm: 'coldB' }).length > 0);
});

// ---------- shell helpers and artifact hygiene

test('shell helpers accept only the three arms', () => {
  const run = (arm) => spawnSync('bash', ['-c', `. "${root}/bench/incremental-lib.sh"; inc_arm "${arm}"`], { encoding: 'utf8' });
  for (const arm of ['seedA', 'coldB', 'warmB']) assert.equal(run(arm).status, 0);
  for (const arm of ['', 'B', 'warm', 'seedA;ls', 'coldb']) assert.notEqual(run(arm).status, 0, arm);
});

test('the phase artifact carries no host name, no environment and no raw log text', () => {
  const out = tsOut(`> nx run ${tsFixture.expectedAffected[0]}:"test:lib"\nSECRET-TOKEN-IN-LOG`, { [tsFixture.expectedAffected[0]]: 1 });
  const text = JSON.stringify(inc.buildPhaseArtifact(tsFixture, 'warmB', out, { src: out }));
  assert.ok(!text.includes('SECRET-TOKEN-IN-LOG'));
  assert.ok(!text.includes(process.env.HOME ?? '\u0000'));
});

test('generated environment files never execute a hostile bench directory name', () => {
  const base = tmp('inc-hostile-');
  const hostile = join(base, "a b'c\"d$(touch PWNED1)`touch PWNED2`;touch PWNED3 #");
  mkdirSync(hostile);
  const file = join(hostile, 'env.sh');
  const script = [
    `. "${root}/bench/incremental-lib.sh"`,
    `inc_write_env "$1" "$2/bin" RUSTUP_HOME="$2/rustup" CARGO_HOME="$2/cargo" NPM_STORE="$2/pnpm-store"`,
  ].join('\n');
  const w = spawnSync('bash', ['-c', script, 'x', file, hostile], { encoding: 'utf8', cwd: base });
  assert.equal(w.status, 0, w.stderr);
  const probe = spawnSync('bash', ['-c', '. "$1"; printf "%s\\n%s\\n%s\\n%s" "$RUSTUP_HOME" "$CARGO_HOME" "$NPM_STORE" "${PATH%%:*}"', 'x', file], { encoding: 'utf8', cwd: base, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(probe.stdout.split('\n'), [`${hostile}/rustup`, `${hostile}/cargo`, `${hostile}/pnpm-store`, `${hostile}/bin`]);
  for (const n of ['PWNED1', 'PWNED2', 'PWNED3']) assert.ok(!existsSync(join(base, n)) && !existsSync(join(hostile, n)), n);
});

test('the setup scripts write their environment files only through inc_write_env', () => {
  for (const w of ['incremental-ripgrep-v1', 'incremental-tanstack-v1']) {
    const text = readFileSync(join(root, 'workloads', w, 'setup.sh'), 'utf8');
    assert.ok(text.includes('inc_write_env'), w);
    assert.ok(!/<<-?\s*['"]?[A-Z_]*EOF/.test(text), `${w} must not generate shell with a heredoc`);
  }
});

// ---------- automaticB, labels, effective locations and environment identity

test('arms: automaticB is a B arm with the same commands as coldB and warmB, labelled customer behaviour, never transfer potential', () => {
  assert.deepEqual(inc.ARMS, ['seedA', 'coldB', 'warmB', 'automaticB']);
  assert.equal(inc.isB('automaticB'), true);
  assert.equal(inc.probeSide('automaticB'), 'B');
  for (const f of [rustFixture, tsFixture]) {
    assert.equal(f.arms.warmB.measures, 'transfer-potential');
    assert.equal(f.arms.automaticB.measures, 'customer-behaviour');
    assert.deepEqual(f.cachePathsUsedBy, ['warmB']);
    assert.equal(inc.ARM_CLASS.automaticB, 'customer-behaviour');
    assert.equal(inc.ARM_CLASS.warmB, 'transfer-potential');
  }
  const bad = structuredClone(rustFixture);
  bad.arms.warmB.measures = 'customer-behaviour';
  assert.throws(() => inc.validateFixture(bad), /transfer-potential/);
  for (const [f, sel] of [[rustFixture, { packages: rustFixture.expectedAffected }], [tsFixture, { projects: tsFixture.expectedAffected }]]) {
    const [cold, warm, auto] = ['coldB', 'warmB', 'automaticB'].map((a) => JSON.stringify(inc.commandManifest(f, a, sel)));
    assert.equal(cold, warm);
    assert.equal(cold, auto);
  }
  const shell = (arm) => spawnSync('bash', ['-c', `. "${root}/bench/incremental-lib.sh"; inc_arm "${arm}"`], { encoding: 'utf8' });
  assert.equal(shell('automaticB').status, 0);
  assert.notEqual(shell('automatic').status, 0);
});

test('compareB pairs the cold control with warmB or automaticB and names the pair, compareAllB never mixes them', () => {
  const mk = (arm, extra = {}) => ({ arm, status: 'ok', armClass: inc.ARM_CLASS[arm], commandsDigest: 'd', selection: { packages: ['a'] }, settings: {}, tools: {}, head: { commit: 'c', tree: 't' }, tests: { nextest: { idsDigest: 'x', executed: 3 }, doctest: { passed: 1 } }, ...extra });
  assert.deepEqual(inc.compareB(mk('coldB'), mk('automaticB')), []);
  assert.deepEqual(inc.compareB(mk('coldB'), mk('warmB')), []);
  assert.ok(inc.compareB(mk('warmB'), mk('automaticB')).length > 0, 'only the cold control is a partner');
  assert.ok(inc.compareB(mk('coldB'), mk('seedA')).length > 0);
  assert.deepEqual(inc.compareB(mk('coldB'), mk('automaticB', { commandsDigest: 'e' })), ['command digests differ']);
  assert.deepEqual(inc.compareAllB([mk('coldB'), mk('warmB'), mk('automaticB')]), []);
  assert.deepEqual(inc.compareAllB([mk('coldB'), mk('warmB'), mk('automaticB', { commandsDigest: 'e' })]), ['automaticB: command digests differ']);
  assert.deepEqual(inc.compareAllB([mk('coldB'), mk('warmB', { armClass: 'customer-behaviour' }), mk('automaticB')]), ['warmB and automaticB carry the same arm class']);
  assert.deepEqual(inc.compareAllB([mk('warmB')]), ['coldB is missing']);
});

test('automaticB runs the cold commands, accepts whatever state the platform provides, and records it as platform state', () => {
  const harness = tmp('inc-harness-');
  const logs = {};
  const phases = {};
  for (const arm of ['coldB', 'automaticB']) {
    const s = phaseSetup(arm, { harness });
    if (arm === 'automaticB') {
      mkdirSync(join(s.repo, 'target', 'debug'), { recursive: true });
      writeFileSync(join(s.repo, 'target', 'debug', 'x.o'), 'state');
    }
    const r = s.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    logs[arm] = readFileSync(s.log, 'utf8').split('\n').filter((l) => l && !/--version|^metadata /.test(l));
    phases[arm] = s.phase();
  }
  assert.deepEqual(logs.coldB, logs.automaticB);
  assert.equal(phases.automaticB.armClass, 'customer-behaviour');
  assert.equal(phases.automaticB.platformStatePresent, true);
  assert.equal(phases.automaticB.warmStatePresent, null);
  assert.equal(phases.coldB.armClass, 'control');
  assert.equal(phases.coldB.platformStatePresent, null);
  assert.equal(phases.coldB.commandsDigest, phases.automaticB.commandsDigest);
});

test('automaticB refuses a checkout under a .cache directory, which would be a hidden whole-directory transfer', () => {
  assert.throws(() => inc.assertAutomaticPath('automaticB', '/home/u/.cache/bench/ripgrep'), /\.cache/);
  assert.doesNotThrow(() => inc.assertAutomaticPath('automaticB', '/home/u/bench/ripgrep'));
  assert.doesNotThrow(() => inc.assertAutomaticPath('warmB', '/home/u/.cache/bench/ripgrep'));
});

test('state checks follow the effective target directory, not just <checkout>/target', () => {
  const external = tmp('inc-target-');
  mkdirSync(join(external, 'debug'));
  writeFileSync(join(external, 'debug', 'x.o'), 'state');
  const s = phaseSetup('coldB', { env: { CARGO_TARGET_DIR: external } });
  const r = s.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cold control must start empty/);
  const state = JSON.parse(readFileSync(join(s.out, 'state.json'), 'utf8'));
  assert.equal(state.target.files, 1);
  const warm = phaseSetup('warmB', { env: { CARGO_TARGET_DIR: external } });
  assert.equal(warm.run().status, 0);
  const p = warm.phase();
  assert.equal(p.warmStatePresent, true);
  const target = p.locations.afterSetup.find((l) => l.role === 'target');
  assert.equal(target.files, 1);
  assert.notEqual(target.where, 'checkout');
  assert.equal(target.source, 'env');
});

test('the phase records the effective build and store locations after setup and after the run, without host paths', () => {
  const s = phaseSetup('warmB');
  mkdirSync(join(s.repo, 'target', 'debug'), { recursive: true });
  writeFileSync(join(s.repo, 'target', 'debug', 'x.o'), 'state');
  assert.equal(s.run().status, 0);
  const p = s.phase();
  const roles = (l) => l.map((x) => x.role).sort();
  assert.deepEqual(roles(p.locations.afterSetup), ['cargo-git', 'cargo-registry', 'rustup-home', 'target']);
  assert.deepEqual(roles(p.locations.afterRun), roles(p.locations.afterSetup));
  const t = p.locations.afterSetup.find((l) => l.role === 'target');
  assert.equal(t.where, 'checkout');
  assert.equal(t.relative, 'target');
  assert.equal(t.present, true);
  assert.equal(p.locations.afterSetup.find((l) => l.role === 'cargo-registry').present, false);
  assert.ok(!JSON.stringify(p.locations).includes(s.dir), 'no absolute host path in the artifact');
  assert.match(p.environment.id, /^[0-9a-f]{12}$/);
});

test('describeLocation names where a directory sits and counts what it holds', () => {
  const base = tmp('inc-loc-');
  const src = join(base, 'src');
  const bench = join(base, 'bench');
  mkdirSync(join(src, '.nx', 'cache', '123'), { recursive: true });
  writeFileSync(join(src, '.nx', 'cache', '123', 'a'), 'abc');
  mkdirSync(bench);
  const ctx = { src, bench, home: base };
  const a = inc.describeLocation('nx-cache', join(src, '.nx', 'cache'), ctx);
  assert.deepEqual([a.where, a.relative, a.present, a.files, a.bytes], ['checkout', '.nx/cache', true, 1, 3]);
  assert.equal(inc.describeLocation('store', join(bench, 'pnpm-store'), ctx).where, 'bench');
  assert.equal(inc.describeLocation('x', join(base, 'elsewhere'), ctx).where, 'home');
  const o = inc.describeLocation('y', '/var/lib/other', ctx);
  assert.deepEqual([o.where, o.relative, o.present], ['other', null, false]);
});

test('environment identity differs per user, home, bench and checkout, and distinctEnvironments names every shared facet', () => {
  const a = inc.environmentIdentity({ src: '/h/a/b/src', bench: '/h/a/b', env: { HOME: '/h/a', USER: 'a' }, uid: 1 });
  const b = inc.environmentIdentity({ src: '/h/b/x/src', bench: '/h/b/x', env: { HOME: '/h/b', USER: 'b' }, uid: 2 });
  assert.equal(a.user === b.user || a.home === b.home || a.bench === b.bench || a.checkout === b.checkout, false);
  assert.notEqual(a.id, b.id);
  assert.deepEqual(inc.distinctEnvironments(a, b), ['machine'].filter((f) => a[f] === b[f]));
  const same = inc.environmentIdentity({ src: '/h/a/b/src', bench: '/h/a/b', env: { HOME: '/h/a', USER: 'a' }, uid: 1 });
  assert.deepEqual(inc.distinctEnvironments(a, same), ['user', 'home', 'bench', 'checkout', 'machine']);
});

// ---------- inc_checkout keeps state restored before setup

function checkoutHarness() {
  const g = gitRepo();
  const f = g.fixture;
  f.repository = 'https://github.com/example/remote.git';
  f.preserve = ['target', '.nx', 'packages/*/build', 'packages/*/dist-ts'];
  const dir = tmp('inc-co-');
  const cfg = join(dir, 'gitconfig');
  writeFileSync(cfg, `${readFileSync(g.env.GIT_CONFIG_GLOBAL, 'utf8')}[url "file://${g.repo}"]\n\tinsteadOf = https://github.com/example/remote.git\n`);
  const fixture = join(dir, 'fixture.json');
  writeFileSync(fixture, JSON.stringify(f));
  const dest = join(dir, 'dest');
  const co = (arm) => spawnSync('bash', ['-c', `set -eu; . "${root}/bench/incremental-lib.sh"; inc_checkout "${fixture}" "${root}" "${arm}" "${dest}" "${dir}/out"`], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1' } });
  return { ...g, f, dest, co, dir, cleaned: () => ({ ...JSON.parse(readFileSync(join(dir, 'out', 'checkout-clean.json'), 'utf8')), removedUntracked: JSON.parse(readFileSync(join(dir, 'out', 'local-only-removed-untracked.json'), 'utf8')) }) };
}

test('inc_checkout: build outputs and caches restored before setup survive, and the checkout is the exact pinned commit with a clean tracked tree', async () => {
  const { fs } = { fs: await import('node:fs') };
  const h = checkoutHarness();
  const old = new Date('2001-02-03T04:05:06Z');
  const restored = [join(h.dest, 'packages', 'react-query', 'build', 'index.js'), join(h.dest, 'packages', 'react-query', 'dist-ts', 'a.d.ts'), join(h.dest, 'target', 'debug', 'x.o'), join(h.dest, '.nx', 'cache', '123', 'out')];
  for (const p of restored) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `restored ${p}`);
    fs.utimesSync(p, old, old);
  }
  const r = h.co('warmB');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const p of restored) {
    assert.equal(readFileSync(p, 'utf8'), `restored ${p}`);
    assert.equal(fs.statSync(p).mtime.getTime(), old.getTime(), `${p} keeps its time`);
  }
  assert.equal(h.git === undefined, false);
  const head = spawnSync('git', ['-C', h.dest, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  assert.equal(head, h.f.b.commit);
  assert.equal(spawnSync('git', ['-C', h.dest, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).stdout, '');
  assert.equal(readFileSync(join(h.dest, 'crates', 'globset', 'lib.rs'), 'utf8'), 'b\n');
  assert.equal(inc.verifyGit(h.f, h.dest, 'warmB').commit, h.f.b.commit);
});

test('inc_checkout: moving an existing A checkout to B rewrites only the changed file and keeps unchanged inputs and outputs untouched', async () => {
  const fs = await import('node:fs');
  const h = checkoutHarness();
  assert.equal(h.co('seedA').status, 0);
  assert.equal(readFileSync(join(h.dest, 'crates', 'globset', 'lib.rs'), 'utf8'), 'a\n');
  const lock = join(h.dest, 'Cargo.lock');
  const out = join(h.dest, 'target', 'debug', 'x.o');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, 'built at A');
  const lockBefore = fs.statSync(lock);
  const outBefore = fs.statSync(out);
  const r = h.co('coldB');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(h.dest, 'crates', 'globset', 'lib.rs'), 'utf8'), 'b\n');
  assert.equal(fs.statSync(lock).mtimeMs, lockBefore.mtimeMs, 'unchanged input keeps its time');
  assert.equal(fs.statSync(lock).ino, lockBefore.ino, 'unchanged input is not rewritten');
  assert.equal(fs.statSync(out).mtimeMs, outBefore.mtimeMs);
  assert.equal(readFileSync(out, 'utf8'), 'built at A');
  assert.equal(inc.verifyGit(h.f, h.dest, 'coldB').commit, h.f.b.commit);
});

test('inc_checkout: a source file edited in a restored checkout is reset to the pinned commit', () => {
  const h = checkoutHarness();
  assert.equal(h.co('seedA').status, 0);
  writeFileSync(join(h.dest, 'crates', 'globset', 'lib.rs'), 'tampered\n');
  const r = h.co('warmB');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(h.dest, 'crates', 'globset', 'lib.rs'), 'utf8'), 'b\n');
});

// ---------- review round 3: allow-listed state only, effective Nx locations, strict compare, canonical paths

test('inc_checkout removes untracked inputs outside the declared state: an untracked .cargo/config and vitest.config.ts cannot survive', () => {
  const h = checkoutHarness();
  assert.equal(h.co('seedA').status, 0);
  mkdirSync(join(h.dest, '.cargo'), { recursive: true });
  writeFileSync(join(h.dest, '.cargo', 'config'), '[build]\ntarget-dir = "elsewhere"\n');
  mkdirSync(join(h.dest, 'packages', 'react-query'), { recursive: true });
  writeFileSync(join(h.dest, 'packages', 'react-query', 'vitest.config.ts'), 'export default {test:{include:[]}}\n');
  writeFileSync(join(h.dest, 'packages', 'react-query', 'build-notes.txt'), 'not a build output\n');
  mkdirSync(join(h.dest, 'packages', 'react-query', 'build'), { recursive: true });
  writeFileSync(join(h.dest, 'packages', 'react-query', 'build', 'index.js'), 'kept');
  mkdirSync(join(h.dest, 'target', 'debug'), { recursive: true });
  writeFileSync(join(h.dest, 'target', 'debug', 'x.o'), 'kept');
  const r = h.co('warmB');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const gone of [['.cargo', 'config'], ['packages', 'react-query', 'vitest.config.ts'], ['packages', 'react-query', 'build-notes.txt']]) assert.ok(!existsSync(join(h.dest, ...gone)), gone.join('/'));
  assert.equal(readFileSync(join(h.dest, 'packages', 'react-query', 'build', 'index.js'), 'utf8'), 'kept');
  assert.equal(readFileSync(join(h.dest, 'target', 'debug', 'x.o'), 'utf8'), 'kept');
  const c = h.cleaned();
  assert.ok(c.removedUntracked.includes('.cargo'), JSON.stringify(c));
  assert.ok(c.removedUntracked.includes('packages/react-query/vitest.config.ts'));
  assert.deepEqual(c.preserved, h.f.preserve);
});

test('verifyGit rejects an untracked file outside the allow-list even when it would not show in git status', () => {
  const h = checkoutHarness();
  assert.equal(h.co('warmB').status, 0);
  assert.doesNotThrow(() => inc.verifyGit(h.f, h.dest, 'warmB'));
  mkdirSync(join(h.dest, 'target'), { recursive: true });
  writeFileSync(join(h.dest, 'target', 'x.o'), 'ok');
  assert.doesNotThrow(() => inc.verifyGit(h.f, h.dest, 'warmB'));
  writeFileSync(join(h.dest, 'vitest.config.ts'), 'x');
  assert.throws(() => inc.verifyGit(h.f, h.dest, 'warmB'), /untracked files outside/);
  const ignored = checkoutHarness();
  assert.equal(ignored.co('warmB').status, 0);
  writeFileSync(join(ignored.dest, '.gitignore'), 'secret.cfg\n');
  spawnSync('git', ['-C', ignored.dest, 'update-index', '--assume-unchanged', 'Cargo.lock']);
  assert.throws(() => inc.verifyGit(ignored.f, ignored.dest, 'warmB'), /skip-worktree or assume-unchanged/);
});

test('the preserve list matches the declared shapes and nothing else', () => {
  const patterns = tsFixture.preserve;
  for (const ok of ['.nx/cache/1', 'node_modules/', 'packages/react-query/node_modules/.bin', 'packages/react-query/build/x.js', 'packages/query-core/dist-ts', 'a/b/node_modules/c']) assert.ok(inc.matchesAllowList(ok, patterns), ok);
  for (const bad of ['packages/react-query/vitest.config.ts', 'packages/react-query/src/build/x.ts', 'vitest.config.ts', '.nxrc', 'packages/build/x', 'examples/a/build/x']) assert.ok(!inc.matchesAllowList(bad, patterns), bad);
  assert.deepEqual(inc.cleanExcludes(['target', '**/node_modules', 'packages/*/build']), ['/target', 'node_modules', '/packages/*/build']);
  assert.throws(() => inc.validateFixture({ ...structuredClone(rustFixture), preserve: ['../x'] }), /preserve/);
  assert.throws(() => inc.validateFixture({ ...structuredClone(rustFixture), preserve: ['.git/hooks'] }), /preserve/);
});

test('inc_checkout discards skip-worktree, assume-unchanged and sparse-checkout state of a restored index', () => {
  const h = checkoutHarness();
  assert.equal(h.co('seedA').status, 0);
  const lib = join(h.dest, 'crates', 'globset', 'lib.rs');
  writeFileSync(lib, 'hidden edit\n');
  spawnSync('git', ['-C', h.dest, 'update-index', '--skip-worktree', 'crates/globset/lib.rs']);
  spawnSync('git', ['-C', h.dest, 'config', 'core.sparseCheckout', 'true']);
  mkdirSync(join(h.dest, '.git', 'info'), { recursive: true });
  writeFileSync(join(h.dest, '.git', 'info', 'sparse-checkout'), '/nothing\n');
  const r = h.co('warmB');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(lib, 'utf8'), 'b\n');
  const flags = spawnSync('git', ['-C', h.dest, 'ls-files', '-v'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l && !l.startsWith('H '));
  assert.deepEqual(flags, []);
  assert.equal(spawnSync('git', ['-C', h.dest, 'diff', '--quiet', 'HEAD'], {}).status, 0);
  assert.ok(existsSync(join(h.dest, 'Cargo.lock')));
});

test('inc_checkout: an untracked directory standing where a tracked file belongs is removed and recorded, then the file is written', () => {
  const h = checkoutHarness();
  assert.equal(h.co('seedA').status, 0);
  rmSync(join(h.dest, 'Cargo.lock'));
  mkdirSync(join(h.dest, 'Cargo.lock'));
  writeFileSync(join(h.dest, 'Cargo.lock', 'junk'), 'x');
  const r = h.co('warmB');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(h.dest, 'Cargo.lock'), 'utf8'), 'lock\n');
  assert.ok(h.cleaned().removedUntracked.includes('Cargo.lock'), JSON.stringify(h.cleaned()));
});

test('the phase records what the checkout removed', () => {
  const out = tsOut('', {});
  writeFileSync(join(out, 'checkout-clean.json'), JSON.stringify({ removedUntracked: ['.cargo/config'], removedCount: 2, removedByTopLevel: { '.cargo/': 2 }, removedOtherTopLevel: 0, preserved: ['target'] }));
  const checkout = inc.buildPhaseArtifact(tsFixture, 'warmB', out, { src: out }).checkout;
  assert.deepEqual(checkout, { removedCount: 2, removedByTopLevel: { '.cargo/': 2 }, removedOtherTopLevel: 0, preserved: ['target'] });
  assert.ok(!JSON.stringify(checkout).includes('config'), 'a raw file name never reaches phase.json');
});

// -- effective Nx cache and index in the cold gate

function nxEnv() {
  const base = tmp('inc-nx-');
  const src = join(base, 'src');
  mkdirSync(src);
  const cache = join(base, 'external-cache');
  const data = join(base, 'external-data');
  mkdirSync(join(cache, '123'), { recursive: true });
  writeFileSync(join(cache, '123', 'out'), 'x');
  mkdirSync(data);
  return { base, src, cache, data };
}

test('Nx directories follow NX_CACHE_DIRECTORY, nx.json and the workspace-data variables', () => {
  const { src, cache, data } = nxEnv();
  assert.deepEqual(inc.nxDirsFromEnv(src, {}), { cache: join(src, '.nx', 'cache'), data: join(src, '.nx', 'workspace-data') });
  assert.deepEqual(inc.nxDirsFromEnv(src, { NX_CACHE_DIRECTORY: cache, NX_WORKSPACE_DATA_DIRECTORY: data }), { cache, data });
  writeFileSync(join(src, 'nx.json'), JSON.stringify({ cacheDirectory: 'custom/cache' }));
  assert.equal(inc.nxDirsFromEnv(src, {}).cache, join(src, 'custom', 'cache'));
  assert.equal(inc.nxDirsFromEnv(src, { NX_PROJECT_GRAPH_CACHE_DIRECTORY: data }).data, data);
});

test('cold gate: a populated external NX_CACHE_DIRECTORY or index counts as state, so coldB is refused and automaticB records it', () => {
  const { src, cache, data } = nxEnv();
  const env = { HOME: src, NX_CACHE_DIRECTORY: cache, NX_WORKSPACE_DATA_DIRECTORY: data };
  const loc = inc.effectiveLocations(tsFixture, { src, bench: src, env });
  assert.equal(loc.paths.nxCache, cache);
  assert.equal(loc.paths.nxData, data);
  assert.equal(loc.locations.find((l) => l.role === 'nx-cache').files, 1);
  const state = inc.priorState(tsFixture, src, { nxCache: loc.paths.nxCache, nxData: loc.paths.nxData, env });
  assert.equal(state.nxCacheEntries, 1);
  assert.equal(state.present, true);
  assert.throws(() => inc.assertColdState('coldB', state), /cold control/);
  assert.equal(inc.priorState(tsFixture, src, { env }).present, false, 'the in-checkout default location is empty');
  assert.doesNotThrow(() => inc.assertColdState('automaticB', state));
});

test('the Nx index is read for rows, and an unreadable index is unknown, never empty', () => {
  const { data } = nxEnv();
  assert.equal(inc.nxDbRows(data), 0);
  const make = spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', '-e', `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(${JSON.stringify(join(data, 'x.db'))});d.exec("create table cache_outputs(hash text, code int, created_at text, accessed_at text);insert into cache_outputs values('1',0,'a','b'),('2',0,'a','b')")`]);
  if (make.status !== 0) return;
  assert.equal(inc.nxDbRows(data), 2);
  const state = inc.priorState(tsFixture, data, { nxCache: join(data, 'none'), nxData: data });
  assert.equal(state.nxDbRows, 2);
  assert.equal(state.present, true);
  writeFileSync(join(data, 'x.db'), 'not a database');
  assert.equal(inc.nxDbRows(data), null);
});

test('cold control must also restore nothing: a restored Nx task or fresh Cargo artifact fails coldB even with an empty-looking start', () => {
  const [react, persist] = tsFixture.expectedAffected;
  const task = (p, r) => `> nx run ${p}:"test:lib"${r ? '  [local cache]' : ''}`;
  const out = tsOut([task(react, false), task(persist, false)].join('\n'), { [react]: 1, [persist]: 1 });
  writeFileSync(join(out, 'state.json'), JSON.stringify({ kind: 'ts', nxCacheEntries: 0, present: false }));
  writeFileSync(join(out, 'build.stdout'), '> nx run @tanstack/query-core:build  [local cache]\n> nx run @tanstack/react-query:build\n');
  const p = inc.buildPhaseArtifact(tsFixture, 'coldB', out, { src: out });
  assert.equal(p.checks.coldStartedEmpty, true);
  assert.equal(p.checks.coldRestoredNothing, false);
  assert.equal(p.status, 'failed');
  writeFileSync(join(out, 'build.stdout'), '> nx run @tanstack/react-query:build\n');
  assert.equal(inc.buildPhaseArtifact(tsFixture, 'coldB', out, { src: out }).checks.coldRestoredNothing, true);
});

// -- compare strictness

function writePhases(phases) {
  const dir = tmp('inc-cmp-');
  const paths = {};
  for (const [name, p] of Object.entries(phases)) {
    paths[name] = join(dir, `${name}.json`);
    writeFileSync(paths[name], JSON.stringify(p));
  }
  return paths;
}

const phaseOf = (arm, over = {}) => ({ arm, status: 'ok', armClass: inc.ARM_CLASS[arm], commandsDigest: 'd', selection: { packages: ['a'] }, settings: {}, tools: {}, head: { commit: 'c', tree: 't' }, tests: { nextest: { idsDigest: 'x', executed: 1 }, doctest: { passed: 1 } }, environment: { user: arm, home: arm, bench: arm, checkout: arm, machine: arm, id: arm }, ...over });

test('compare requires every phase to be ok: two matching failed phases fail, so does an incomplete one', () => {
  for (const status of ['failed', 'incomplete']) {
    assert.deepEqual(inc.compareB(phaseOf('coldB', { status }), phaseOf('warmB', { status })), [`coldB did not pass (status ${status})`, `warmB did not pass (status ${status})`]);
  }
  assert.deepEqual(inc.compareB(phaseOf('coldB'), phaseOf('automaticB', { status: 'failed' })), ['automaticB did not pass (status failed)']);
  assert.deepEqual(inc.compareAllB([phaseOf('coldB'), phaseOf('warmB', { status: 'failed' }), phaseOf('automaticB')]), ['warmB: warmB did not pass (status failed)']);
});

test('compareAllB with the cold control alone fails', () => {
  assert.deepEqual(inc.compareAllB([phaseOf('coldB')]), ['neither warmB nor automaticB is present']);
  assert.deepEqual(inc.compareAllB([phaseOf('warmB')]), ['coldB is missing']);
  assert.deepEqual(inc.compareAllB([phaseOf('coldB'), phaseOf('warmB')]), []);
});

test('compare CLI: exactly one partner, matching arm, seed must be a passing seedA, and a missing environment fails', () => {
  const p = writePhases({ seed: phaseOf('seedA'), cold: phaseOf('coldB'), warm: phaseOf('warmB'), auto: phaseOf('automaticB') });
  const run = (...a) => node(['compare', ...a]);
  assert.equal(run('--cold', p.cold, '--warm', p.warm).status, 0);
  assert.equal(run('--cold', p.cold, '--automatic', p.auto, '--seed', p.seed).status, 0);
  const both = run('--cold', p.cold, '--warm', p.warm, '--automatic', p.auto);
  assert.equal(both.status, 1);
  assert.match(both.stderr, /exactly one/);
  assert.equal(run('--cold', p.cold).status, 1);
  assert.match(run('--cold', p.cold, '--warm', p.auto).stderr, /must be a warmB/);
  assert.match(run('--cold', p.cold, '--automatic', p.warm).stderr, /must be an automaticB/);
  const noEnv = writePhases({ cold: phaseOf('coldB', { environment: undefined }), warm: phaseOf('warmB'), seed: phaseOf('seedA') });
  const r = run('--cold', noEnv.cold, '--warm', noEnv.warm, '--seed', noEnv.seed);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /missing-environment/);
  const noEnvOther = writePhases({ cold: phaseOf('coldB'), warm: phaseOf('warmB', { environment: undefined }), seed: phaseOf('seedA') });
  assert.match(run('--cold', noEnvOther.cold, '--warm', noEnvOther.warm, '--seed', noEnvOther.seed).stderr, /missing-environment/);
  const seedBad = writePhases({ cold: phaseOf('coldB'), warm: phaseOf('warmB'), seed: phaseOf('seedA', { status: 'failed' }) });
  assert.match(run('--cold', seedBad.cold, '--warm', seedBad.warm, '--seed', seedBad.seed).stderr, /seedA did not pass/);
  const shared = writePhases({ cold: phaseOf('coldB'), warm: phaseOf('warmB', { environment: phaseOf('coldB').environment }), seed: phaseOf('seedA') });
  assert.match(run('--cold', shared.cold, '--warm', shared.warm, '--seed', shared.seed).stderr, /share environment facets/);
  assert.deepEqual(inc.distinctEnvironments(undefined, phaseOf('coldB').environment), ['missing-environment']);
  assert.deepEqual(inc.distinctEnvironments({ user: 'a' }, { user: 'b', home: 'b', bench: 'b', checkout: 'b', machine: 'b' }), ['home', 'bench', 'checkout', 'machine']);
});

// -- canonical path guard and the upload list

test('automaticB: a symlink into a .cache directory is refused by the canonical-path check, before anything is created', () => {
  const base = tmp('inc-link-');
  mkdirSync(join(base, '.cache', 'real'), { recursive: true });
  symlinkSync(join(base, '.cache', 'real'), join(base, 'link'));
  const src = join(base, 'link', 'ripgrep');
  assert.throws(() => inc.assertAutomaticPath('automaticB', src), /\.cache/);
  assert.throws(() => inc.assertAutomaticPath('automaticB', join(base, 'link')), /\.cache/);
  assert.doesNotThrow(() => inc.assertAutomaticPath('warmB', src));
  assert.doesNotThrow(() => inc.assertAutomaticPath('automaticB', join(base, 'plain', 'ripgrep')));
  assert.ok(inc.canonicalPath(join(base, 'link', 'a', 'b')).includes('/.cache/real/a/b'));
  const guard = (arm, ...paths) => spawnSync('bash', ['-c', `. "${root}/bench/incremental-lib.sh"; inc_guard_path "$@"`, 'x', arm, ...paths], { encoding: 'utf8' });
  const bad = guard('automaticB', join(base, 'link'), src);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /\.cache/);
  assert.ok(!existsSync(join(base, '.cache', 'real', 'ripgrep')), 'nothing was created');
  assert.equal(guard('warmB', join(base, 'link'), src).status, 0);
  assert.equal(guard('automaticB', join(base, 'plain'), join(base, 'plain', 'ripgrep')).status, 0);
  const cli = node(['assert-path', '--arm', 'automaticB', join(base, 'link')]);
  assert.equal(cli.status, 1);
});

test('only phase.json may be uploaded, and it holds no absolute path of the machine', () => {
  assert.deepEqual(inc.UPLOAD_FILES, ['phase.json']);
  assert.match(inc.LOCAL_PATHS_FILE, /^local-only-/);
  assert.equal(node(['artifact-list']).stdout.trim(), 'phase.json');
  const s = phaseSetup('warmB');
  assert.equal(s.run().status, 0);
  assert.ok(existsSync(join(s.out, inc.LOCAL_PATHS_FILE)));
  assert.ok(readFileSync(join(s.out, inc.LOCAL_PATHS_FILE), 'utf8').includes(s.dir), 'the sidecar is where absolute paths live');
  const phase = readFileSync(join(s.out, 'phase.json'), 'utf8');
  assert.ok(!phase.includes(s.dir) && !phase.includes(inc.LOCAL_PATHS_FILE));
  const doc = readFileSync(join(root, 'bench', 'incremental-lib.sh'), 'utf8');
  assert.match(doc, /Only phase\.json/);
});

test('inc_checkout: a symlinked directory or a file standing where a tracked directory belongs is removed, never written through', () => {
  const h = checkoutHarness();
  assert.equal(h.co('seedA').status, 0);
  const outside = tmp('inc-outside-');
  rmSync(join(h.dest, 'crates'), { recursive: true });
  symlinkSync(outside, join(h.dest, 'crates'));
  const r = h.co('warmB');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(readdirSync(outside), [], 'nothing was written through the symlink');
  assert.equal(readFileSync(join(h.dest, 'crates', 'globset', 'lib.rs'), 'utf8'), 'b\n');
  assert.ok(h.cleaned().removedUntracked.includes('crates'));
  rmSync(join(h.dest, 'crates'), { recursive: true });
  writeFileSync(join(h.dest, 'crates'), 'a file');
  assert.equal(h.co('warmB').status, 0);
  assert.equal(readFileSync(join(h.dest, 'crates', 'globset', 'lib.rs'), 'utf8'), 'b\n');
});

test('Nx cloud is judged by the environment and by remote-cache markers, not by a banner the cloud client may not print', () => {
  const [react, persist] = tsFixture.expectedAffected;
  const log = [`> nx run ${react}:"test:lib"`, `> nx run ${persist}:"test:lib"`].join('\n');
  const mk = () => tsOut(log, { [react]: 1, [persist]: 1 });
  const quiet = mk();
  for (const f of ['build.stdout', 'test.stdout']) writeFileSync(join(quiet, f), `${log}\n`);
  const a = inc.buildPhaseArtifact(tsFixture, 'warmB', quiet, { src: quiet });
  assert.equal(a.checks.nxCloudDisabled, true);
  assert.deepEqual(a.nxCloud, { envDisabled: true, daemonDisabled: true, bannerSeen: false, remoteCacheTasks: 0 });
  const enabled = mk();
  writeFileSync(join(enabled, 'nx-env.json'), JSON.stringify({ NX_NO_CLOUD: null, NX_DAEMON: 'false' }));
  assert.equal(inc.buildPhaseArtifact(tsFixture, 'warmB', enabled, { src: enabled }).checks.nxCloudDisabled, false);
  const daemon = mk();
  writeFileSync(join(daemon, 'nx-env.json'), JSON.stringify({ NX_NO_CLOUD: 'true', NX_DAEMON: null }));
  assert.equal(inc.buildPhaseArtifact(tsFixture, 'warmB', daemon, { src: daemon }).checks.nxCloudDisabled, false);
  const remote = mk();
  writeFileSync(join(remote, 'build.stdout'), '> nx run @tanstack/query-core:build  [remote cache]\n');
  assert.equal(inc.buildPhaseArtifact(tsFixture, 'warmB', remote, { src: remote }).checks.nxCloudDisabled, false);
});

// ---------- Sol round 4: unknown state, evidence, git isolation, summaries

test('Nx prior state: an unreadable cache directory or index is unknown, distinct from empty, and a cold control refuses it', () => {
  const src = tmp('inc-unknown-');
  const empty = inc.priorState(tsFixture, src);
  assert.equal(inc.stateStatus(empty), 'empty');
  const notADir = join(src, 'not-a-dir');
  writeFileSync(notADir, 'x');
  for (const opts of [{ nxCache: notADir }, { nxData: notADir }]) {
    const state = inc.priorState(tsFixture, src, opts);
    assert.equal(inc.stateStatus(state), 'unknown', JSON.stringify(opts));
    assert.equal(state.unknown, true);
    assert.throws(() => inc.assertColdState('coldB', state), /could not read/);
    assert.doesNotThrow(() => inc.assertColdState('warmB', state));
  }
  const unreadableDb = join(src, 'workspace-data');
  mkdirSync(unreadableDb);
  writeFileSync(join(unreadableDb, 'x.db'), 'not a sqlite database');
  assert.equal(inc.stateStatus(inc.priorState(tsFixture, src, { nxData: unreadableDb })), 'unknown');
  assert.equal(inc.nxDbRows(join(src, 'absent-dir')), 0);
});

test('the phase records an unknown prior state distinctly and a cold control with unknown state fails its checks', () => {
  const [react, persist] = tsFixture.expectedAffected;
  const log = [`> nx run ${react}:"test:lib"`, `> nx run ${persist}:"test:lib"`].join('\n');
  const out = tsOut(log, { [react]: 1, [persist]: 1 });
  writeFileSync(join(out, 'state.json'), JSON.stringify({ kind: 'ts', nxCacheEntries: 0, nxDbRows: null, outputs: {}, unknown: true, present: false }));
  const cold = inc.buildPhaseArtifact(tsFixture, 'coldB', out, { src: out });
  assert.equal(cold.priorStateStatus, 'unknown');
  assert.equal(cold.checks.coldStartedEmpty, false);
  const warm = inc.buildPhaseArtifact(tsFixture, 'warmB', out, { src: out });
  assert.equal(warm.warmStatePresent, 'unknown');
});

test('compareB: evidence missing from a phase fails, two phases missing the same field do not compare equal', () => {
  const base = { arm: 'coldB', status: 'ok', commandsDigest: 'd', selection: { packages: ['a'] }, settings: { x: 1 }, tools: { rustc: '1' }, head: { commit: 'c', tree: 't' }, tests: { byProject: { a: { executed: 3, idsDigest: 'x' } } } };
  const warm = { ...base, arm: 'warmB' };
  assert.deepEqual(inc.compareB(base, warm), []);
  for (const [field, value] of [['commandsDigest', null], ['head', null], ['tests', null], ['tests', { byProject: {} }], ['selection', null], ['tools', null]]) {
    const both = inc.compareB({ ...base, [field]: value }, { ...warm, [field]: value });
    assert.ok(both.length > 0, `${field} missing on both phases`);
    assert.ok(inc.compareB(base, { ...warm, [field]: value }).length > 0, `${field} missing on one phase`);
  }
  assert.ok(inc.compareB({ ...base, head: {} }, { ...warm, head: {} }).some((m) => /checkout/.test(m)));
  assert.ok(inc.compareB({ ...base, commandsDigest: undefined }, { ...warm, commandsDigest: undefined }).some((m) => /commandsDigest/.test(m)));
});

test('compareAllB rejects two phases for the same arm instead of keeping the last', () => {
  const base = { arm: 'coldB', status: 'ok', commandsDigest: 'd', selection: { packages: ['a'] }, settings: { x: 1 }, tools: { rustc: '1' }, head: { commit: 'c', tree: 't' }, tests: { byProject: { a: { executed: 3, idsDigest: 'x' } } } };
  const warm = { ...base, arm: 'warmB', armClass: 'transfer-potential' };
  assert.deepEqual(inc.compareAllB([base, warm]), []);
  const bad = { ...warm, commandsDigest: 'other' };
  assert.ok(inc.compareAllB([base, bad, warm]).some((m) => /warmB appears more than once/.test(m)));
  assert.ok(inc.compareAllB([base, warm, bad]).some((m) => /warmB appears more than once/.test(m)));
  assert.ok(inc.compareAllB([base, base, warm]).some((m) => /coldB appears more than once/.test(m)));
});

test('git isolation: the JS and shell lists pin the same settings', () => {
  const sh = readFileSync(join(root, 'bench', 'incremental-lib.sh'), 'utf8');
  const body = sh.slice(sh.indexOf('inc_git() {'), sh.indexOf('\n}\n', sh.indexOf('inc_git() {')));
  const pinned = Object.fromEntries([...body.matchAll(/-c ([a-zA-Z.]+)=(\S+)/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(pinned, inc.GIT_ISOLATION_CONFIG);
  assert.match(body, /GIT_CONFIG_GLOBAL=\/dev\/null GIT_CONFIG_NOSYSTEM=1/);
});

test('verifyGit ignores the repository config: a CRLF working tree is not hidden by core.autocrlf=true in a restored .git/config', () => {
  const h = checkoutHarness();
  assert.equal(h.co('warmB').status, 0);
  assert.equal(inc.verifyGit(h.f, h.dest, 'warmB').commit, h.f.b.commit);
  spawnSync('git', ['-C', h.dest, 'config', 'core.autocrlf', 'true']);
  writeFileSync(join(h.dest, 'crates', 'globset', 'lib.rs'), 'b\r\n');
  assert.equal(spawnSync('git', ['-C', h.dest, 'diff', '--quiet', 'HEAD', '--']).status, 0, 'plain git is fooled by autocrlf');
  assert.throws(() => inc.verifyGit(h.f, h.dest, 'warmB'), /tracked tree is not clean|differs from the pinned commit/);
});

test('inc_checkout: a restored .git/config with autocrlf, a smudge filter and a hook cannot change the written bytes', () => {
  const h = checkoutHarness();
  assert.equal(h.co('seedA').status, 0);
  const marker = join(h.dir, 'HOOK-RAN');
  const hook = join(h.dest, '.git', 'hooks', 'post-checkout');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
  const cfg = join(h.dest, '.git', 'config');
  writeFileSync(cfg, `${readFileSync(cfg, 'utf8')}[core]\n\tautocrlf = true\n\teol = crlf\n\thooksPath = ${join(h.dest, '.git', 'hooks')}\n[filter "x"]\n\tsmudge = sed s/b/EVIL/\n`);
  writeFileSync(join(h.dest, '.git', 'info', 'attributes'), '* filter=x text eol=crlf\n');
  const r = h.co('warmB');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(h.dest, 'crates', 'globset', 'lib.rs'), 'utf8'), 'b\n');
  assert.ok(!existsSync(marker), 'no hook ran');
  assert.equal(inc.verifyGit(h.f, h.dest, 'warmB').commit, h.f.b.commit);
});

test('the phase artifact lists removed files only as a count and bounded top-level directory counts', () => {
  const many = Array.from({ length: 40 }, (_, i) => `dir${i}/secret-name-${i}.txt`).concat(['top-secret-file.txt', 'a/b/c.txt']);
  const sum = inc.summarizeRemoved(many);
  assert.equal(sum.removedCount, 42);
  assert.equal(Object.keys(sum.removedByTopLevel).length, 8);
  assert.equal(sum.removedByTopLevel['(top-level file)'], 1);
  assert.equal(Object.values(sum.removedByTopLevel).reduce((n, c) => n + c, 0) + sum.removedOtherTopLevel, 42);
  assert.ok(!JSON.stringify(sum).includes('secret'));
  const h = checkoutHarness();
  assert.equal(h.co('seedA').status, 0);
  writeFileSync(join(h.dest, 'host-specific-name.txt'), 'x');
  assert.equal(h.co('warmB').status, 0);
  const summary = JSON.parse(readFileSync(join(h.dir, 'out', 'checkout-clean.json'), 'utf8'));
  assert.ok(!JSON.stringify(summary).includes('host-specific-name'));
  assert.equal(summary.removedByTopLevel['(top-level file)'], 1);
  assert.ok(JSON.parse(readFileSync(join(h.dir, 'out', 'local-only-removed-untracked.json'), 'utf8')).includes('host-specific-name.txt'));
  assert.ok(!inc.UPLOAD_FILES.includes('local-only-removed-untracked.json'));
});

test('a warm or automatic TS phase records that restored node_modules are trusted from A; seedA, coldB and rust carry no caveat', () => {
  const out = tsOut('', {});
  for (const arm of ['warmB', 'automaticB']) assert.deepEqual(inc.buildPhaseArtifact(tsFixture, arm, out, { src: out }).caveats, [inc.TRUSTED_NODE_MODULES_CAVEAT]);
  for (const arm of ['seedA', 'coldB']) assert.deepEqual(inc.buildPhaseArtifact(tsFixture, arm, out, { src: out }).caveats, []);
});
