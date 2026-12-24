# Methodology

Suite version: see `suite.json`. Scores are only compared within one suite
version. A change to any pin, toolchain or script makes a new one.

Status: GitHub baseline collection plus bounded native Depot 2-vCPU and Boat
default (4-vCPU) pilots.
Six workloads are available; each paid pilot dispatch selects exactly one.

## Why this exists

- **A public comparison people can check.** Cost against duration for real CI
  work, per runner and size, with every number linked to a public GitHub
  Actions run.
- **A starting guess for placement.** A job that has never run before has no
  history. Internal benchmark results by workload type can seed a first guess for
  ci-router; external market references cannot. Measured runs of a customer's own
  job always win over the benchmark.
- **A standing end-to-end test.** Every pass exercises each route for real.

## External and internal benchmarks

These are two separate benchmark programs with different purposes. They may use
identical pinned workloads, but their results are not directly comparable and
must not be pooled into one ranking or statistical population.

- **External benchmarks** run on providers' own CI runner products. They provide
  market reference points, including providers such as Blacksmith that are not
  available as compute backends for ci-router. Their timings include that
  product's runner image, provisioning, caching and service configuration. They
  do not qualify a ci-router route and do not feed its placement scores or
  starting estimates. The current GitHub-hosted baseline belongs here.
- **Internal benchmarks** run through ci-router against an explicitly selected
  provider, size and image in its routing matrix. They compare and qualify those
  routes, including provisioning, reliability, workload performance and resource
  telemetry. Only eligible internal measurements can inform route qualification
  and future routing starting estimates; the customer's own job history takes
  precedence. Internal collection and routing ingestion are not implemented by
  the recurring external sampling change.

An external product and an internal backend from the same vendor are different
routes. Shared workloads enable consistent experiments within each program;
they do not remove differences in the execution path. A provider may participate
in either program or both. Blacksmith can therefore appear in external market
comparisons without an internal routing-matrix entry. Conversely, sandbox-only
providers such as agents37 belong in internal benchmarks through ci-router and
have no external hosted-CI product to benchmark. Neither program requires a
provider to participate in the other.

Keep program identity in future route/result contracts and separate statistical
aggregation, ranking and ingestion. Before collecting internal samples alongside
external ones, implement that separation in the collector and scorer. The
schema and scorer in this repository handle external samples only. Internal
samples are collected and scored outside it, with the same workloads and suite
version, and are never combined with external samples in one median.

## Principles

1. **Run in public.** The jobs run in this repository's GitHub Actions, so logs,
   timings and workflow files are visible. An external result without a public run
   link is not published. A via-CI-Router result is the one exception: it comes
   from a private repository and carries a redacted run reference and the dated
   public list price instead of a run link.
2. **Reproducible.** Workloads are public projects pinned to exact commits.
   Anyone can fork the repository and run it on their own account.
3. **We rank ourselves too, and say so.** ci-router sells a route that this
   benchmark will rank. The results page states that conflict of interest, and
   benchmark jobs get no special treatment.
4. **Unknown is null, never 0.** A missing price or sample stays missing and is
   left out of a score. It is never counted as free or fast.

## What is public

Workloads, pinned commits and scripts; the workflow files, route list and runner
labels; this methodology and the scoring code; price snapshots; the raw rows and
links to every run. Customer data of any kind is never part of the results, and
customer runs never feed the public results.

## What is saved

GitHub deletes run logs after 90 days and artifacts after at most 90 days, and a
row keeps only a few fields of what the jobs API returns. Everything below is
also copied to the `results` branch.

| What | Where | How long |
| --- | --- | --- |
| One row per job: timings, conclusion, fingerprint, `headSha`, `jobId` | `results/<suite>/<runId>-<attempt>.jsonl` | Permanent |
| The complete jobs-API response for the run attempt, every job and field | `raw/<runId>-<attempt>/jobs.json` | Permanent |
| The log of each job on a route marked `"archiveLogs": true` in `routes.json`, gzipped | `raw/<runId>-<attempt>/logs/<jobId>.log.gz` | Permanent |
| For every `run ...` job, whether its log was saved or why not (`route-not-enabled`, `missing`, `too-large`, `secret-shaped`) | `raw/<runId>-<attempt>/manifest.json` | Permanent |
| The fingerprint artifact | The Actions run | 90 days, then only the row remains |
| The original run page and its logs | GitHub | 90 days for logs |

- **The branch is permanent.** It is append-only: a file that is already on it
  is never overwritten, and a reviewed correction is a new file, not an edit.
  Treat anything saved there as public forever.
- **Logs are archived only for routes marked `archiveLogs`.** The default is
  not to archive, so a route added later gets no log saved until a reviewed
  change to `routes.json` says its logs are safe. Only the GitHub-hosted
  baseline is marked today.
- **A log is never saved if it looks like it holds a credential** (a GitHub
  token, or an HTTP basic authorization header), if it is over 50 MB, or if
  GitHub no longer has it. The manifest says which.
- **A run that was not archived at the time** can be saved later with the
  `archive` workflow (manual, default branch only), while GitHub still has its
  logs. It refuses any run that is not this repository's benchmark workflow on
  `main`, started by a dispatch or a schedule.
- **`jobs.json` is taken while the `collect` job is still running**, so that job
  shows as in progress in it.
- A change to the collector or the archive does not change what is measured, so
  it does not start a new suite version.

## How a run works

```
workflow_dispatch / schedule on the default branch
  -> plan: read routes.json and workloads/, build the matrix
  -> run: one job per route x workload x repeat, permissions: {}
       steps: fingerprint, setup, work, then upload the fingerprint
  -> collect: read GitHub's jobs API and the artifacts,
       append rows and raw copies to the `results` branch
```

- **Timings come from GitHub's jobs API:** the job's `created_at`, `started_at`
  and `completed_at`, and the start and end of the `setup` and `work` steps.
- **Fingerprint:** a script records CPU model, vCPUs, memory, disk, OS and
  kernel from named sources only (`/proc/cpuinfo`, `/proc/meminfo`, `df`,
  `uname`, `/etc/os-release`). A value it cannot read is `null`. It never prints
  the environment or the process list.
- **Artifacts are untrusted.** The collector parses the fingerprint as JSON,
  keeps only known fields with type and length limits, and never uses its
  content in a path or a shell command. A row's route, workload and repeat come
  from the job name as GitHub reports it, checked against `routes.json` and the
  `workloads/` directory, not from the artifact.

## Routes

A route is one way of getting a runner:
`{ id, provider, runsOn, vcpu, memoryGb, image, enabled }`.

- **GitHub-hosted (the baseline).** Free on public repositories. It uses
  `ubuntu-24.04`, not `-latest`, so an image change is explicit. A standard
  runner has **4 vCPUs and 16 GB on a public repository, but 2 vCPUs and 8 GB on
  a private one**. The baseline is therefore the 4-vCPU size, and other routes
  are compared at 4 vCPUs. Smaller and larger sizes are published as raw numbers
  and are not scored.
- **Providers with their own GitHub Actions integration**, using their own
  labels. This measures what a customer gets from that provider directly. The
  bounded Depot 2-vCPU and 4-vCPU, Boat default (4-vCPU), Instabox 4-vCPU, Namespace 4-vCPU (label `nscloud-ubuntu-24.04-amd64-4x16`), Celesto 4-vCPU (label `celesto-large`) and Blacksmith 4-vCPU (label `blacksmith-4vcpu-ubuntu-2404`) pilots are the currently enabled native integrations. `ubicloud-hosted-4vcpu` (label `ubicloud-standard-4-ubuntu-2404`) is
  declared in `routes.json` with `"enabled": false`: it is Ubicloud's own hosted
  runner, and it stays out of the dispatch matrix until the Ubicloud GitHub App
  is installed on the organization. Its `settings` object (`premiumCpu`,
  `transparentCache`) is where those two Ubicloud options are recorded before
  the route is enabled; `null` means not recorded. Both may change speed, so a
  result must be read together with them.
  `depot-ubuntu-2vcpu` (label `depot-ubuntu-24.04`, 2 vCPU, 8 GB) is Depot's
  own hosted runner. Its App was installed on 2026-11-08; the 2026-11-10
  pilot enables only this size with one explicit workload and repetition. At 2 vCPUs it is published as raw numbers and not scored, and its
  job logs are not archived (`archiveLogs` is only set on the GitHub-hosted
  baseline). A dispatch selects it with `route=depot-ubuntu-2vcpu` and an explicit `workload`.
  `boat-4vcpu` (label `boat`, 4 vCPU, 8 GB) and `boat-2vcpu` (label
  `boat-small`, 2 vCPU, 4 GB) are prepared Boat CI runner routes. The Boat
  GitHub App was installed on 2026-11-08. A `boat-2vcpu` job (run 42802720019)
  was refused for the $20/month plan; the owner reported starting the plan on
  2026-11-10.
  Only `boat-4vcpu` is now enabled, for two explicit jobs: one Node canary, then
  one Rust. The canary diagnoses repository/account/plan/public-job admission; a
  refusal is not a measurement. No subscription change is made by this suite. Boat runs each job in a fresh sandbox
  on shared vCPUs and does not promise a CPU model, so the CPU model each job
  reports matters more than usual when reading its numbers. `boat-4vcpu` is at
  the reference size; `boat-2vcpu` is disabled and has no measurement.
  Neither archives job logs.
  `instabox-4vcpu` (label `instabox-medium`, 4 vCPU, 8 GiB, Ubuntu 24.04 with the tools of
  GitHub's `ubuntu-24.04` image) is Instabox's own hosted runner, enabled for explicit
  one-workload, one-repeat dispatches after the owner installed its GitHub App on
  2026-11-14 (docs: instabox.sh/docs/ci.md, read 2026-11-14). Its architecture, CPU model and
  shared-versus-dedicated vCPUs are not documented, so they are read from each job's fingerprint
  and never assumed. Instabox gives no separate CI rate: the $0.034/hour used here is derived
  from its unit prices (instabox.sh/docs/pricing.md, read 2026-11-14) and is checked against the
  observed invoice charge before more than the canary runs. Its Terms of Service
  (instabox.sh/terms, last updated 2026-11-09) have no benchmark or publication clause.
  `instabox-2vcpu` (label `instabox-small`) is disabled and needs the Pro plan. Neither archives
  job logs.
- **Router routes.** These come later. A router route can only be started from a
  manual or scheduled run on the default branch: the router refuses to place
  jobs from anything else, including a pull request from a fork. Not in stage 1.

## Workloads

Each workload has a `setup.sh` (toolchain and dependencies) and a `work.sh` (the
part that is compared). Toolchains are pinned to exact versions and every job
starts on a fresh VM. The default is the cold mode: no caches. See "Cache modes".

### Cache modes

Every route can have two separate entries, `cold` and `warm`. A result row
without a `cacheMode` is cold. Cold and warm are never averaged together, and a
leaderboard shows them as separate entries.

- `cold`: no cache, a fresh VM. Unchanged from earlier suite versions.
- `warm`: a priming job per route and workload runs `setup.sh` (and `prime.sh`
  where a workload has one), then saves the workload's cache paths
  (`cache-paths.txt`) with `actions/cache` under a key that includes the run id.
  Each measured job restores that exact key in a separate step named
  `restore cache`, then runs `setup.sh` and `work.sh` as usual. A cache miss
  fails the job; it is never recorded as a warm result. The priming job is not
  scored.
- What is cached: `node-typescript` caches the npm cache (the workload installs
  with `npm ci`); `rust-analyzer` caches the cargo registry, the cargo git
  checkouts and the `target` directory. In warm mode `work.sh` keeps the restored
  `target` directory, so the build is an incremental build against cached
  dependencies. Source files are a fresh checkout, so their modification times
  differ from the cached build.
- Cache backend: part of the route identity, recorded as `cache.backend` in
  `routes.json` and as `cacheBackend` in every row (`null` when not recorded).
  Examples: `github-actions-cache`, `depot-cache`, a provider's transparent
  cache, later a router cache. A route with no recorded backend cannot run warm,
  and rows from different backends are separate entries.
- Metrics, recorded next to `setupSeconds` and `workSeconds` in warm rows:
  `restoreSeconds` (the duration of the `restore cache` step from the jobs API),
  `restoreBytes` (bytes on disk after the restore, not the compressed archive)
  and `restoreMBps` (`restoreBytes` / 10^6 / `restoreSeconds`). They are `null` in
  cold rows. The scorer reports them per cell. A warm job fails on a cache miss,
  so a `restoreBytes` of 0 means the size was not measured: it is recorded as
  `null`, and the scorer reads a `0` in any row as `null`. That covers the rows
  of run `43087157861`, published with `0` before the measurement was fixed; the
  file keeps the `0` (the branch is append-only), and its `restoreSeconds` stand.
- What warm shows: how a route's cache backend and network affect a job that can
  reuse its dependencies. What it does not show: hit rates over time, cache
  eviction, concurrent jobs sharing a cache, or any cache other than the one
  the route offers. One primed cache serves all repeats of a dispatch, so the
  repeats are not independent restores of different caches.
- A dispatch picks one mode (`cache` input). Scheduled runs are always cold.
  A warm sample costs a priming job plus the measured jobs, which counts
  against any paid-pilot allowance.

| Workload | Measures | Pin | Stage |
| --- | --- | --- | --- |
| `rust-analyzer`: release build | all-core compile | rust-analyzer tag `2026-11-02`, commit `b98172d80f0da12bbde3d6733c274e17cb6417aa`, Rust 1.98.0 | 1 |
| `node-typescript`: build and tests | single-thread speed, disk, npm I/O | TypeScript v7.0.2, commit `1e4744d68260a7cb91b62b12edc3f6a2187faaf1`, Node 22.23.4 | 1 |
| Go build and tests | parallel compile and test | to be chosen | later |
| Browser tests | memory, browser dependencies, image contents | to be chosen | later |
| `docker`: pull, build and run | registry network, disk I/O, Docker itself | images `node:22`, `python:3.12-slim`, `ubuntu:24.04` and `postgres:17`, each by digest (`suite.json`) | 1 |
| `python`: install and compute | package download and unpacking, a short compute | CPython 3.12.16 (python-build-standalone, checked against a SHA-256), packages pinned in `workloads/python/requirements.txt` | 1 |
| `docker-caddy`: image build and tests | multi-core compile inside Docker, disk I/O, registry and module downloads | Caddy v2.11.9, commit `0d98caea58f794f88e709b1bef2880996a471bca`, base images by digest (`suite.json`) | 1 |
| `python-django`: install and tests | four Python processes, package install | Django 6.1.4, commit `839abf0081a919cce3b73c11830df1a3482f2443`, CPython 3.12.16, packages pinned in `workloads/python-django/requirements.txt` | 1 |

- **rust-analyzer:** `cargo build --release --locked --offline --bin rust-analyzer`
  after `cargo fetch --locked` in setup. It is pure Rust, needs only a C linker,
  and compiles for minutes rather than seconds, so the 1-second step timings are
  a small share of the measured time. Rust 1.98.0 is the `rust-version` the
  pinned tag declares, pinned to that exact release.
- **docker:** setup checks the runner's Docker (it is never installed here) and
  starts Postgres. Work pulls `node:22` and `python:3.12-slim`, builds an Ubuntu
  image (`apt-get install curl git build-essential`; the apt packages are not
  pinned) and a Python image (pinned pip packages), runs one and queries Postgres
  from a container. Images come from Docker Hub or the runner's mirror of it, so a
  pull refused by a registry rate limit is a failed sample. A runner without Docker
  fails the workload. Cold only.
- **python:** setup downloads the pinned CPython. Work runs `pip install` of the
  pinned packages with an empty pip cache, imports them and runs one SVD. Cold only.
- **docker-caddy:** setup checks the runner's Docker and clones Caddy. Work is one
  `docker build` of a multi-stage Dockerfile: `go mod download`, a release build,
  `go test -short ./...` and a small final image. It then starts that image and
  checks that it answers. One test is left out (`TestFileRotationPreserveMode`,
  which reads a directory while the server still writes to it). Base images come
  from Docker Hub or the runner's mirror of it and Go modules from the Go proxy. A
  runner without Docker fails the workload. Cold only.
- **python-django:** setup downloads the pinned CPython and clones Django. Work
  installs the pinned packages with an empty pip cache and runs Django's own test
  suite on SQLite with four processes: 18,924 tests, checked on every run. Left out:
  the `migrations` app, whose tests import files written a moment earlier and
  sometimes miss them, and `gis_tests`, which need a spatial database. On a root
  runner the tests give up root's file permissions, which five of them check.
  Cold only.
- **TypeScript:** the tag `v7.0.2` points to a commit whose tree is the
  JavaScript code base (its `package.json` says version 6.0.0), so it is a Node
  project. Setup runs `npm ci`. Work runs `hereby local` (build the compiler) and
  `hereby runtests-parallel --light=false --lint=false` (build and run the compiler's own
  test suite). The tests need no browser, no network and no secrets.
- Setup uses the network (the Rust installer, npm, git, a Node tarball checked
  against a pinned SHA-256). It remains separately visible and is included in full job time.

## Metrics

- **Full job time (speed, `github-job-full-v2`):** GitHub job `completed_at - created_at`,
  including waiting to start, startup on the job's critical path, setup, work and final steps.
  It starts at job creation, not workflow dispatch, and ends before any post-job VM cleanup.
- **Work time:** the `work` step, retained as a separate diagnostic and as historical `work-v1`.
- **Setup time:** published separately. A runner image that already has the
  tools baked in shows its advantage here.
- **Wait to start:** the job's `started_at - created_at`. This includes benchmark matrix
  waiting and is not an isolated provider queue or boot measurement.
- **Cost:** billed minutes for the whole job, at the provider's rounding, times
  the dated price a customer pays. Each price snapshot records its source URL.
  A router route uses the router's published pay-as-you-go price, never the
  provider's list price. In stage 1 the cost column is `null` and nothing is
  scored on cost.
- **Reliability:** the share of attempts that finished (conclusion `success`
  out of `success`, `failure` and `timed_out`; cancelled and skipped jobs are not
  attempts). A workload's failure is not held against a route if it fails on
  every route in the same suite version and data set.

Speed uses the successful-sample median of full job time. Cost retains its separate
started-to-completed billing window; queue time is not added to the cost estimate.
Never add a separately recorded router boot duration to full job time.

Some benchmark jobs wait behind another job of the same run (`max-parallel: 1`),
while others are dispatched one workload at a time. That wait is the harness's, not the
provider's. The published website comparison has left it out since 2026-12-22
(`github-job-full-v3`): in a run whose jobs never overlapped, a job that was created
before another one finished and started after it is timed from that completion instead
of its own creation. Every other wait to start stays in. The rows on the `results`
branch are unchanged, and the standalone scorer (`bench/score.mjs`) still computes
`github-job-full-v2`, which includes that wait.
Medians describe published successes, not reliability or time to eventual success. Routed
publication separately requires successful settlement and cleanup; its published rows
are not all dispatch attempts.

Missing, malformed or reversed job timestamps leave full timing unknown; there is no
fallback to work, running time or zero. All three ordered UTC job timestamps are required.
The full timing sample count can differ from the published success count. Raw rows,
source revisions, route/cache identities and suite versions are unchanged.

Each published cell gives the sample count, p50, p90 and the coefficient of
variation (standard deviation of the successful samples divided by their mean).
Percentiles interpolate linearly between the closest ranks. p95 is published
only from 40 samples, because at 20 it is just the second-worst run.

**One route spans several CPU models.** A provider's pool of hosts is rarely
uniform, and the same route label can land on different processors from one run
to the next. The coefficient of variation of a cell is therefore partly hardware
mix and not only run-to-run noise on one machine. To make this visible, each
cell also carries `byCpu`: for every `fingerprint.cpuModel` seen among the
finished attempts, the sample count, p50, p90, mean and coefficient of
variation of the work time. A run whose fingerprint has no CPU model is grouped
as `cpuModel: null`; it is never dropped and never read as 0. `byCpu` is
published for reading only: `Speed`, `Value`, `Score`, the ranking rules and the
unstable flag use the selected timing method across the whole cell, not a selected CPU;
`byCpu` stays explicitly work-only.

## Suite versions

The suite version is in `suite.json`, and every row records the version it was
run under. Results are scored per version and never mixed.

- `docker` and `python` were added to 0.2.0 without a new version: no pin, toolchain or
  script of the two earlier workloads changed, so their rows stay comparable.
- `docker-caddy` and `python-django` were added the same way. They replace `docker` and
  `python` on ci-router.com, which ran for 23 to 62 seconds on GitHub's runner. The
  names are new so that rows never mix. The two short workloads stay for manual runs.
- **0.2.0** replaces the `rust-ripgrep` workload (a build of 18 to 29 seconds,
  too short to measure with 1-second step timings) with `rust-analyzer`.
- **0.1.0** rows under `results/0.1.0` keep their meaning: they were run with
  `rust-ripgrep`, and `suites/0.1.0.json` keeps that suite's workload list so
  that `node bench/score.mjs --suite 0.1.0` still scores them as before.

## Baselines

- **Public, measured:** the 4-vCPU standard runner. Free, so it has a time but no
  meaningful cost.
- **Private, measured:** the 2-vCPU standard runner most paying customers use,
  run from a private repository with the same workflow at its published price.
  **This is the reference for `Value`.** Its logs cannot be public, so its
  results are labelled as the one exception to principle 1.
- **4-core larger runner:** shown at its list price for reference.

## Scoring

Per workload:

- `time ratio = p50 full job time / p50 full job time of the same-sized baseline`
- `cost ratio = p50 job cost / p50 job cost of the private 2-vCPU baseline`

Per route, using the geometric mean across the workloads of the suite, so one
long build does not dominate:

- `Speed = 100 / geomean(time ratios)`
- `Value = 100 / geomean(cost ratios)`
- `Score = sqrt(Speed x Value)`

The baseline is 100 and higher is better. The main view stays cost against
duration per workload, highlighting the routes nothing else beats on both.
`Score` is a summary for people who want one number. It counts duration twice on
purpose, since a faster job is also a cheaper one: a route twice as fast at the
same rate scores 200, and one at half the rate scores 141.

Unknown stays unknown:

- A workload with no successful sample, or no baseline sample, gives no ratio,
  so Speed is `null`.
- A missing cost for any workload gives `null` for Value, and so for Score.
- A ratio of zero or less (a price of 0) is not scored, rather than producing an
  infinite Value.

The scoring code is `bench/score.mjs`; its tests show each rule. Its default timing method
is `github-job-full-v2`, recorded in the output independently of the workload suite.
`--timing-method work-v1` reproduces historical work-step scores; methods are never mixed
within a score. `cells.duration` and `unstableCells` follow the selected method;
`cells.work` and `byCpu` remain work-only diagnostics. Missing full timings on successful
samples prevent qualified composite ranking; the existing attempt/reliability thresholds remain.
The public website instead shows descriptive full-time medians, not this scorer's
baseline-normalized composite Speed/Value/Score.

## Ranking rules

A route is ranked only if it meets all of these:

- at least 20 attempts per workload, spread across at least 3 days and different
  times of day (reading used by the code: at least 3 distinct UTC days and at
  least 2 of the four 6-hour UTC windows)
- at least 95% reliability (at 20 attempts, that allows exactly one failure)
- a result for every workload in the suite version
- a Score (so a route with no known cost is shown but not ranked)

Otherwise it is shown unranked, with the reason. Equal scores share a rank. A
cell whose coefficient of variation is above 15% is flagged as unstable.

## Re-push scenario (warm path, paired)

Cold results say nothing about what a team feels on its second push. The re-push
scenario measures that: the same one-line change, built once with a mechanism that
reuses earlier work and once without it, in one slot, on the same provider and
size (the two arms start together for a direct provider, one after the other for a routed one). It is a separate view. It never changes a cold or a warm score: its rows carry
`"scenario": "repush"`, `score.mjs` ignores any row that has a `scenario`, and
`schedule.json` and `benchmark.yml` are untouched, so scheduled runs stay cold-only.

### A slot

One slot is one cycle on one provider, size and workload. In order:

1. **Prime (not scored).** Each warm arm runs `setup.sh` with its mechanism
   attached (a cache step or a mounted disk or volume), writes a marker file with the
   slot id into the cached directory, and saves. A failed prime stops the slot.
2. **Measured arms, submitted in the same minute window** (direct providers) **or one
   at a time** (a routed offering). One cold arm and one or
   more warm arms are dispatched back to back; a routed slot dispatches the next arm only
   after the previous arm's run finished. Two queued jobs with the same labels can be handed
   each other's runner (the receipt then says `rebound`), which moved a router-side arm's
   per-VM cache setup to the wrong job in 3 of 10 staging slots of the first A1 screening, so the router never
   has two arms of one slot in its queue together. The collector also raises
   `arm-runner-rebound` when a router receipt says the arm ran on a runner booted for another job. Every arm runs `setup.sh`, then the
   same one-line edit (`edit.sh <editId>`, an appended comment line in
   `src/compiler/utilities.ts`, derived only from `editId`), then `work.sh`. The cold arm
   builds the same changed commit as the warm arm.
3. **Order alternates (ABBA).** Even slots dispatch the cold arm first, odd slots the
   warm arm first. `armOrder` records the dispatch order; the collector flags a slot
   whose jobs started in another order. For a direct provider the driver enforces the
   one-minute window: it dispatches no further arm once a minute has passed since the
   first arm was sent, and fails the slot (printing the run ids already dispatched)
   instead of warning, so a slot that was not submitted together does not reach the
   collector looking valid. A routed slot has no window: the second arm starts after the
   first has finished, so the arms are separated by the first arm's whole run and the
   alternation of the order is the only control for drift between them.
4. **Delta.** Each warm arm is compared with the cold arm of the same slot, never with a
   pooled cold median.

The driver is `bench/repush-slot.mjs`, the workflow `.github/workflows/repush.yml`
(`workflow_dispatch` only, workflow-level `permissions: {}`, job-level
`contents: read` for the checkout alone, paid jobs only from `main` on the first
attempt), the collector `bench/repush-collect.mjs`. Cohort configs live in
`bench/repush-cohorts/`.

### The workloads

- `node-typescript` (the suite's workload): a full build and test run, about eight
  minutes of `work`. It shows what a re-push costs end to end, but a dependency cache
  can change only the install (seconds) next to it, so the effect hides in the job time.
- `node-deps` (re-push only, not a suite workload): the same pinned Node, TypeScript
  checkout, `npm ci` install, cache paths and one-line edit, with a `work.sh` that
  takes seconds: `npm ls --depth=0`, loading `esbuild` (a package with a native binary)
  and starting `hereby`. It proves `node_modules` is usable and leaves the job time to
  what the cache changes: restore and install. A job is bounded to 10 minutes, and the
  cohort config `A1-direct-deps.json` estimates each run at the list rate for 10 minutes.
  It is not scored: its directory holds a `repush-only` file, so `listWorkloads` in
  `plan.mjs` and the collector's workload list skip it, it is absent from `suite.json`
  and `schedule.json`, and the benchmark workflow can neither plan nor collect it.
  Suite 0.2.0 is unchanged.
- `rust-sccache` (private pilot only, not a suite workload; SYL-778): a release build of ripgrep 15.2.0
  (`e89fff89ac9af12e8d4ce9d5fd07beb408ca730f`) with Rust 1.98.0 and a pinned sccache 0.21.0 as `RUSTC_WRAPPER`, from an
  empty `target` directory. It exists to prove a provider's own compiler cache (Depot Cache: a sandbox that has it sets
  `SCCACHE_WEBDAV_ENDPOINT`): `work.sh` prints `sccache --show-stats`, whose `Cache location` says where the hits came from
  (`webdav` for the remote store, `Local disk` for the restored directory). It is not scored: its directory holds an
  `internal-only` file, so `plan.mjs` and the collector skip it, and it is absent from `suite.json` and `schedule.json`.
  Suite 0.2.0 is unchanged.

### The arms

| `cacheBackend` | What the warm arm does | Runner |
| --- | --- | --- |
| `ci-router-geo-cache` | The same `actions/cache` restore step; the router serves the cache protocol transparently on an eligible route. | A router route |
| `ci-router-sticky-volume`, `ci-router-fork-warm`, `ci-router-stopped-pool`, `ci-router-snapshot-resume` | No step in the workflow: the mechanism is switched on the router side (repository volume opt-in, pool or fork flag, image). The warm and the cold arm run the same steps. | A router route |
| `github-actions-cache` | `actions/cache/restore` (v6.1.0). | `ubuntu-24.04` |
| `depot-cache` | The same `actions/cache/restore` step; Depot runners route the GitHub cache API to Depot Cache without a workflow change. | `depot-ubuntu-24.04-4` |
| `blacksmith-sticky-disk` | `useblacksmith/stickydisk` v1.8.0 mounts a disk snapshot at the npm cache directory and commits it after the job. | `blacksmith-4vcpu-ubuntu-2404` |
| `namespace-cache-volume` | `namespacelabs/nscloud-cache-action` v1.7.0 binds the npm cache directory to a cache volume; the runner label carries `-with-cache`. | `nscloud-ubuntu-24.04-amd64-4x16-with-cache` |

The four direct providers' own features appear only in cohort `A1`, as a separate
public group, next to the router's cache; they are never mixed into the router's
mechanisms. What is cached is the npm cache of `node-typescript` (as in the warm mode
above); `node_modules` is installed fresh by `npm ci`. Actions are pinned by commit
sha in the workflow; the workflow lists each version in a comment.

Every `actions/cache` arm (`github-actions-cache`, `depot-cache`, `ci-router-geo-cache`)
uses the key `repush-<slotId>-<backend>-<workload>`. A Blacksmith sticky disk uses
`repush-<slotId>-<workload>`. A Namespace cache volume has no key: it belongs to the
repository, so it can hold an earlier slot's data, and its reuse is proven only by the
marker the slot's own prime wrote. A router-side mechanism has no key either. The job
records the key it really used and the collector compares it with the key that backend
should use (`cache-key-mismatch`). Job names are the arm's
identity: `repush <phase> <cohort> <slotId> <arm> <armOrder> <backend|none> <editId> <route>`.

### Cold versus warm, verified

- The cold arm has no cache step: every mechanism step of the workflow
  (`restore cache`, `save cache`, `mount sticky disk`, `mount cache volume`) is
  gated on `inputs.arm == 'warm'` and the backend, a test pins that, and the
  collector flags a cold job in which any of those steps ran
  (`cold-arm-ran-cache-step`).
- A cache key is unique per slot, so no earlier slot can satisfy it. The collector
  flags a warm key that does not contain its slot id or is not the key its backend
  uses, and a cold arm that carries a key.
- A mechanism switched on the router (`ci-router-sticky-volume`, `-fork-warm`,
  `-stopped-pool`, `-snapshot-resume`) leaves no step to omit, so the cold arm must
  prove the mechanism is off. The cohort config gives the cold arm a documented
  `coldDisabledBy` control (`volumes-repo-unlisted`, `fork-flag-off`, `pool-flag-off`,
  `image-stock`, one per mechanism) and a `runsOn` of its own, so that the control can
  differ between the two arms of a slot. The driver refuses
  a router-side warm arm without both. The workflow passes the control to the job,
  which records it in its artifact; the collector lists each slot's control in
  `controls` of `repush-checks.json`. The control alone is only a claim about how
  the cold label is configured, which the repository cannot inspect, so the cold
  run's own router receipt must back it: the receipt block of that mechanism must
  say the mechanism did not run (a volume not restored, no pool claim, no fork
  parent, no snapshot resume). The collector flags the slot
  (`cold-disable-unproven`, with a `detail`) when the cold artifact does not carry
  the matching control, when the cold receipt shows the mechanism on, and when the
  cold run has no receipt or its block says nothing. The rows are kept; the slot is
  not a paired delta until it is cleared.
- A warm arm proves it reused something. The prime leaves the slot id in the cached
  directory and the measured arm checks it: `markerMatch`. A cache step also records
  `cache-hit`; every arm with a cache step, disk or volume records `restoreBytes`
  (bytes on disk after the restore).
  A cache miss does not fail the job, so the arm is measured and recorded as a
  fallback (below), unlike the warm mode above, where a miss fails the job.
- The geo cache is proven in the job itself, with no receipt: the probe step records a
  boolean, `cache.ours`, from the shape of `ACTIONS_CACHE_URL` (the router's cache URL has
  a `/k/` path; another URL, GitHub's for example, is `false`; unset is `null`). The URL
  and its keys are never printed or written. `ci-router-geo-cache` is `proven` when
  `cache.ours` is true and the restore hit, restored bytes and carries this slot's
  marker (evidence `cache.url`, `restoreBytes>0`, `marker.slot`, `cache.hit`); it is a
  `fallback` (`cache-not-ours`) when the URL is not the router's, and `unproven` when
  it is not known. A receipt with `cache.upgraded` stays an alternative proof, and the
  cold arm of a geo-cache slot needs neither; `--receipts` is optional for it.
- The other router mechanisms are proven by receipts that the router produced
  elsewhere. The collector takes an optional receipts file (`--receipts`) keyed by run
  id and maps `volume.restored`, a pool claim, a fork parent and a snapshot resume to
  `reuse.evidence`. Without a receipt those arms are `unproven`, not `proven`: a
  cache hit alone cannot say which mechanism served it.
- The collector checks, per slot, that a cold and a warm arm are present, that
  every arm has the same `editId` and route, that no arm repeats, and that the
  start order matches `armOrder`. A row's `workload` comes from the arm's own artifact, never
  from a default: an arm with no artifact takes the workload its slot's other arm recorded
  (`slot-workload-inferred`), two different workloads in one slot are `slot-workload-mismatch`,
  and a slot where no arm has an artifact is `slot-workload-unknown` with `workload: null`.
  Findings go to `checks.json`; they never remove a row.

### Rows

One JSON line per measured job, in the existing row shape plus `scenario`,
`cohort`, `slotId`, `arm`, `armOrder`, `editId`, `fullSeconds`, `waitSeconds`,
`saveSeconds`, `reuse` and, for a routed run from a private repository,
`population: "INTERNAL"`, `runUrl: null` and the redacted `runRef`. `reuse` is
`{ status, evidence, reason }`:

- `proven`: the mechanism reused earlier work, with its evidence tokens
  (`cache.hit`, `restoreBytes>0`, `marker.slot`, `cache.upgraded`,
  `receipt.volume.restored`, `pool.claim`, `fork.parent`, `snapshot.resumed`).
- `fallback`: the arm ran but the mechanism did not reuse (`cache-miss`,
  `marker-mismatch`, `restore-empty`, `cache-not-upgraded`, `volume-not-restored`,
  `no-pool-claim`, `no-fork-parent`, `snapshot-not-resumed`). It is shown and
  counted, and never enters a warm median.
- `unproven`: cannot tell (no artifact, no receipt, a failed job that recorded no
  miss). Cold arms are always `unproven` with no evidence. What a job recorded before
  it failed still counts: a recorded miss followed by a failed step is a `fallback`.

Timings are seconds, `null` when unknown and never 0 for unknown. `fullSeconds` is the
job's `created_at` to `completed_at` (`github-job-full-v2`), `waitSeconds` its
`created_at` to `started_at`. Step times come from the jobs API; the job's own
artifact (`repush.json`, `fingerprint.json`) fills a step the API did not report.
`saveSeconds` is the post step of a mounted disk or volume; a cache arm saves in the
prime, so its measured arm has no save time. `costUsd` is `null` until a cost is
checked against an invoice or a price snapshot.

Artifacts and receipts are untrusted data: the collector parses them against a
schema, keeps known fields with type and size limits, ignores an artifact that
describes another arm, never uses their content in a path or a command, and refuses
a run that is not this repository's re-push workflow on `main` started by a
dispatch. The row's identity comes from the job name, which must equal the run's
title.

### What is published

- Only hand-curated offerings are published.
- A slot is shown only when its cold arm and at least one warm arm succeeded.
- Deltas are per slot (warm minus cold of the same slot), summarized as the median
  of per-slot differences and "warm faster in k of n slots", with p50, p90 and the
  coefficient of variation per arm; p95 only from 40 samples.
- Fallback warm arms are listed as fallbacks with counts and never enter the warm
  median. Unpaired rows are counted and not used for deltas.
- The identifier scan and the duplicate rules of the other views apply.

### Running one slot

```
node bench/repush-slot.mjs --config bench/repush-cohorts/A1-direct.json \
  --offering blacksmith-hosted-4vcpu --slot-index 0 --max-arms 2 --max-usd 1 --dry-run
GITHUB_TOKEN=... node bench/repush-slot.mjs ... --max-arms 2 --max-usd 1     # prints the run ids
GITHUB_TOKEN=... node bench/repush-collect.mjs --runs <id,id> --artifacts artifacts \
  --out out [--receipts receipts.json] [--repo owner/name --visibility private]
```

`--max-arms` and `--max-usd` are required. The arm cap counts measured arms; the
USD cap counts every run of the slot, primes included, at the offering's
`estimatedUsdPerRun` (an upper bound: the list rate for the 30-minute job
timeout). Amounts are whole micro-dollars (at most six decimals), compared as
integers, so rounding cannot slip under a cap. The driver also refuses a slot id that
an earlier run of the workflow already used, so two invocations cannot share cache
keys or run names. A slot id is date-stamped and must not be reused: the prime writes
the slot id as its marker, and the duplicate scan reads only the 300 most recent
dispatched runs, so an old id is not guaranteed to be caught. If the one-minute
window is missed, the arms already dispatched keep running and cannot be recalled;
the driver then writes a `repush-slot-abandoned-v1` marker (the slot id, the arms
planned, the run ids dispatched) to stderr and to `--out`, and the collector takes it
with `--abandoned <file>` and flags the slot (`slot-abandoned`,
`slot-fewer-arms-than-planned`) so it is never read as a valid slot. The driver refuses a plan above either cap, also in `--dry-run`, which
prints the plan and writes nothing and needs no token. The token comes from the
environment and is never printed. Artifacts are downloaded first (for example
`gh run download <id> --dir artifacts/<id>`). The collector writes the rows in the
layout the publication reads and nothing else: a public repository's rows to
`out/results/<suite>/<runId>-<attempt>.jsonl`, a private repository's rows
(redacted `runRef`, no run link) to
`out/internal/<suite>/repush.jsonl`, and its findings to `out/repush-checks.json`.
The collector reads the repository's own `private` flag from the API and writes for
that visibility; `--visibility` is optional, must agree with the flag, and is
required only when the token cannot read it, so a private repository is never
written as public by omission. It collects attempt 1 of each run (the only attempt
the workflow works on). It does not push. `bench/publish.sh` is the existing append-only step for
`out/results`; running it is a separate, explicit decision.

Ids are short on purpose, because every id goes through the identifier scan of the
published rows: a slot id such as `a1-20261209-3f9a1c`, an edit id such as `e3f9a`;
`--slot-id` and `--edit-id` override them. No id may be a 40-hex string, a long digit
run or shaped like `owner/name`.

The workflow does not name this repository: a copy of the repository (a private
staging repository, for example) runs it unchanged, from its own checkout at its
default branch. `runsOn` is a JSON label or label list, so a private runner group
(`["ci-router","4cpu","pilot-ubicloud"]`) works. A router route that `routes.json`
does not list is a `"routed": true` offering in the cohort config.

### Caveats

- **One region, one workload, small n.** Slots run in one region on one workload
  (`node-typescript` or `node-deps`, never mixed in one view). A few slots show a direction, not a distribution; a view
  needs repeated slots across days before it claims more than "faster in k of n".
- **A dispatch with an in-job edit stands in for a push.** The workflow is started
  by `workflow_dispatch` and applies the edit inside the job. A real push also pays
  event delivery, a fresh checkout of a new commit, and whatever the provider does
  on a push (for example Namespace and Blacksmith attach disks per job, a router
  may route on repository history). Those costs are not measured here.
- **The cache covers dependencies only.** A build-output cache (the `target`
  directory of `rust-analyzer`, a Docker layer cache) is a different mechanism and
  is not part of this scenario.
- **Ramp-up.** Namespace documents a ramp-up period in which cache volume hits
  are lower until enough data is distributed; Blacksmith commits a sticky disk after
  a successful job. A first miss is a fallback, kept and counted.
- **The cold and warm labels differ on Namespace** (`-with-cache` selects a cache
  volume); the machine shape is the same. Arms of one direct-provider slot run at the same time, so
  they may share a provider's capacity; the alternation of the order addresses
  position effects only. The arms of a routed slot run one after the other.
- **Third-party actions.** The re-push workflow uses `useblacksmith/stickydisk` and
  `namespacelabs/nscloud-cache-action`, pinned by commit sha, only in the arm that
  measures that provider's own feature. The job has no secrets.
- **Why the job has `contents: read`.** The workflow-level token has no permission
  and the job asks for one scope, read access to this repository's contents, for
  `actions/checkout`: without it a private copy cannot be checked out and no arm
  starts. GitHub grants permissions per job, not per step, so the read token exists for
  the whole job, but checkout does not persist it (`persist-credentials: false`), no
  other scope is granted, and the workflow writes nothing back. The token is
  repository-scoped and ends with the job. On a private copy, a third-party action in
  the warm arm (`nscloud-cache-action` takes the token as an optional input for its
  own release lookup) can therefore see a read-only token for that one repository;
  the public repository gives it nothing it cannot already read.
- **What needs an account step, a plan or a paid add-on is not worked around.**
  Namespace cache volumes need the `-with-cache` label to be accepted by the
  workspace (the cache volume's size and price are the provider's; the runner
  profile documents a 20 GB minimum). Depot Cache needs the Depot GitHub App on the
  repository and is billed per GB beyond the plan's included storage. Blacksmith's
  documentation names no plan for sticky disks; an arm that is refused fails and is
  recorded as a failed arm. The router's arms need a private repository that has the
  router, a copy of this workflow and receipts produced there.

### Sources (read 9 December 2026)

- https://docs.blacksmith.sh/blacksmith-caching/dependencies-sticky-disks.md:
  sticky disk behaviour (ext4, committed after the job, key, branch protection).
- https://github.com/useblacksmith/stickydisk: `action.yml` at `v1.8.0`
  (`61dac6a8aa5927f7d3343d9dbdc8153787d08a1c`): inputs `key`, `path`, `commit`.
- https://namespace.so/docs/solutions/github-actions/caching and
  https://namespace.so/docs/reference/github-actions/nscloud-cache-action.md: cache
  volumes, the action, ramp-up.
- https://namespace.so/docs/reference/github-actions/runner-configuration.md: the
  `-with-cache` label suffix.
- https://namespace.so/docs/architecture/storage/cache-volumes.md: lineage and
  commit rules.
- https://github.com/namespacelabs/nscloud-cache-action: `action.yml` at `v1.7.0`
  (`1124a6f3ce44e5cf84cc22111530961f4d2a15f9`): inputs `path`, `cache`,
  `fail-on-cache-miss`, output `cache-hit`.
- https://depot.dev/docs/cache/integrations/github-actions,
  https://depot.dev/docs/github-actions/overview and
  https://depot.dev/docs/cache/overview: Depot runners use Depot Cache for the GitHub
  cache API without a workflow change; pricing per GB over the plan.
- https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching:
  exact-key hit and miss semantics of `actions/cache`.
- https://github.com/actions/cache `v6.1.0` (`55cc8345863c7cc4c66a329aec7e433d2d1c52a9`),
  already pinned by the warm mode.
- https://docs.github.com/en/rest/actions/workflows (create a workflow dispatch event)
  and https://docs.github.com/en/rest/actions/workflow-runs (list workflow runs,
  `created` filter): the driver's API calls.
- Prior art (cicdbench.com, runnersbench.com) and the design of this scenario: the
  CIR-1000 report, sections "Prior art" and "Proposed warm-path benchmark"; the sites
  themselves were not re-read for this change.

## Safety of the benchmark itself

- Only `workflow_dispatch` and the schedule start the workflow. It
  has no `pull_request` trigger, so a fork's pull request cannot add its own run.
- The default branch is protected: no direct pushes, changes need a review.
- Benchmark jobs have no secrets and `permissions: {}`. Only the GitHub-hosted
  `collect` job (and the manual `archive` workflow, which checks the run it is
  given) can write, only on the default branch, and only to the `results`
  branch.
- Actions are pinned by full commit SHA and change only in a reviewed suite
  version. No third-party actions in the benchmark workflow; the only cache is
  `actions/cache` in the opt-in warm mode. The separate re-push workflow also
  uses two providers' own cache actions in the arm that measures them (see
  "Re-push scenario").
- Scripts avoid printing the environment or the process list. Workloads run
  third-party test suites that we do not control, so this alone is not a
  guarantee that nothing sensitive reaches a public log; that is why the jobs
  carry no secrets.

## Limits to state publicly

- Step timings are reported by the runner software through GitHub. On a
  provider's own runner we do not control that software, and on a router route
  we ship it. Job-level `created_at` and `completed_at` are harder for us to
  influence, so they are published alongside.
- A fingerprint is self-reported by the machine.
- A provider, or we ourselves, could recognise benchmark jobs (the repository
  name is visible when a runner boots) and favour them, for example by keeping a
  host idle. We say we do not, and anyone can reproduce the run on their own
  account.
- Results describe the workloads in the suite. I/O-heavy or cache-heavy jobs
  can behave differently. Cold results give a provider's cache no credit; warm
  results do, for the dependency caches described above only.
- The public hosted runner has more CPU than the private one most paying
  customers get.
- With few runs per route, conclusions about the spread of results remain limited.
  Repeated observations are retained to show that variation.

## Stages

1. **Baseline:** GitHub-hosted measurements established the two-workload harness
   and recorded repeated-run variation.
2. **Native provider pilots (current):** Depot 2-vCPU and 4-vCPU, Boat 4-vCPU, Instabox 4-vCPU, Namespace 4-vCPU, Celesto 4-vCPU and Blacksmith 4-vCPU pilots are enabled
   for explicit one-workload, one-repeat jobs. Other native routes remain disabled.
3. Router routes, once the router's checks for these runs are in place.
4. The full suite, a schedule and a results page, after each provider's terms
   are checked for restrictions on publishing benchmarks.

## Recurring samples

The free public GitHub baseline is sampled every six hours, at 00:23, 06:23,
12:23 and 18:23 UTC. GitHub may delay or skip scheduled workflows, and the
workflow's global concurrency group can drop a pending pass when a newer one
queues; these times are sampling targets, not availability guarantees. The
schedule is enabled for this public repository on `main`; forks do not run it.
Manual dispatch remains available.

`schedule.json` is an explicit external-program enrollment: `program` is
`external`, `suite` is `0.2.0`, the routes are exactly the public
`github-hosted-4vcpu` baseline, the workloads are exactly `docker-caddy`,
`node-typescript`, `python-django` and `rust-analyzer` (`docker` and `python` are marked `unscheduled`), and there is exactly one repeat. The schedule assumes the
public repository's standard GitHub-hosted runner has no execution charge
(`$0/day`). Adding or enabling an unrelated route does not enroll it or stop
baseline planning. Changes to the workload set or the enrolled baseline's runner
label, image or size fail closed until reviewed. The baseline is pinned to
`ubuntu-24.04`, 4 vCPUs and 16 GB; paid routes are rejected by the schedule entirely.

The owner-approved operational allocation is $10/day combined ($2 external /
$8 internal). This external schedule reserves $0/day. The $1 Depot allocation
remains retained and the remaining $1 external headroom is reserved for the two
`boat-4vcpu` pilot jobs. Together these consume the $2 external allocation; they are
operational holds, not refunds or actual invoices. No paid schedule and no
paid retry are authorized by this change. Scheduled reruns are skipped; a
replacement sample needs a fresh explicit allocation and is not automatic.

The workflow runs at most one matrix job at a time with a 15-minute timeout and
serializes benchmark workflows without cancelling running samples. It keeps the
existing immutable raw results and collector. At four successful passes per day
a workload reaches 20 samples in five days and 40 in ten; missing, skipped and
failed runs can extend that. Existing scoring thresholds still apply. Scheduling
does not establish comparative performance, adequate coverage or routing
integration.

External hosted runner results describe their CI product and settings. Only
qualified internal ci-router samples can inform future routing starting estimates.
Customer job history remains private and takes precedence over those estimates.
