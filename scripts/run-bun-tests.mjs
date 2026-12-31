#!/usr/bin/env node
// Run the unit suite on `bun test` — the only runner that executes test BODIES
// on Bun. `vitest` forks Node workers even when launched via `bun x vitest`
// (measured), so Bun-specific behaviour (its `fetch` error taxonomy, the
// startup-frozen `os.homedir()`, `Bun.file`, compiled-binary paths) is invisible
// to `bun run test` and can only regress silently there.
//
// ISOLATION + CONSERVATIVE BATCHING. `bun test a.ts b.ts …` runs every file in
// a SINGLE process (measured: two files report the same `process.pid`), unlike
// vitest which forks a worker per file. Files with module mocks, spies, global
// writes, fake clocks, process-wide state, or integration filenames therefore
// retain the one-file-per-process boundary. Only files that expose none of
// those features are batched, amortising Bun's cold start across fast units.
//
// A batch is never allowed to launder a failure into green evidence. Any
// non-zero exit, timeout, malformed summary, or incomplete JUnit evidence causes
// every file in that batch to be retried in its own fenced process. A real
// failure is attributed to its file; if every isolated retry passes, the whole
// batch is still FAILED as a possible cross-file pollution interaction and must
// be diagnosed for BUN_ISOLATED_FILES. Batched JUnit suites prove that every
// file collected at least one test; legitimate conditional skips stay green,
// while an empty file cannot hide behind the aggregate exit code.
//
// Startup per file is expensive. CI distributes duration-balanced shards;
// batches keep the file-count cap AND a recorded-duration cap, so fifty medium
// files cannot become a multi-minute serial tail after sharding.
// --timings-output records per-file JUnit time plus its share of batch startup,
// preserving total wall time and the existing merge schema.
//
// A subset of files cannot run here yet: `vi.doMock` / `vi.doUnmock` still
// re-point the module registry mid-file, and Vitest's globalSetup `inject`
// channel is unavailable. Bun 1.5 covers hoisted vi.mock/jest.mock, vi.hoisted,
// vi.resetModules, importOriginal/importActual and per-file mock isolation.
// `test/bun-test-shim.ts` deliberately does NOT fake the remaining registry
// APIs — a fake would report success while silently not mocking, which is worse
// than the current red. Those files keep running under vitest until Bun supports
// them or they are rewritten to use dependency injection.
//
// The exclusion list is COMPUTED, never hardcoded: a stale literal list would
// quietly start skipping files (or fail on files that have since been fixed).

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { availableParallelism, tmpdir as realTmpdir } from 'node:os';
import { acquireTestSlot, resolveTestConcurrency } from './test-concurrency.mjs';
import { resolveTmuxBinary, reapRegisteredTestProcesses, TMUX_FENCE_ROOTS_BASENAME } from './test-process-reaper.mjs';
import { bunSuiteHash, collectBunTestFiles, createBunPostResultIdleMonitor, diffDeferredAllowlist, loadBunShardTimings, parseBunRunnerArgs, partitionBunTestFiles, selectBunShard, selectBunTargetFiles, writeBunTimingReport } from './bun-test-shards.mjs';
import { createLaneController } from './bun-test-lanes.mjs';
import { createDurationWeigher } from './duration-shards.mjs';
import {
  allocateBunBatchDurations, BUN_BATCH_ONLY_FAILURE_MESSAGE, bunBatchWallLimit, chunkBunTestFilesByDuration,
  parseBunBatchJunit, parseBunBatchSummary, resolveBunTestBatchSize, runBunGroup,
} from './bun-test-batch.mjs';

let options;
try {
  options = parseBunRunnerArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

// Invalidate an old successful output BEFORE collection or selector startup.
// A setup failure must never leave reusable green evidence from a previous run.
const timingReport = {
  schemaVersion: 1,
  runtime: 'bun',
  revision: process.env.GITHUB_SHA ?? null,
  runId: process.env.GITHUB_RUN_ID ?? null,
  shard: options.shard ?? { index: 1, count: 1 },
  suite: null,
  plannedCount: 0,
  complete: false,
  files: [],
};
function checkpointTimings() {
  if (options.timingsOutput) writeBunTimingReport(options.timingsOutput, timingReport);
}
checkpointTimings();

// Environment validation is also setup: perform it only after invalidating any
// previous green report at this path. Otherwise a typo could exit 2 while
// leaving an earlier complete:true artifact eligible for the timing merge.
let batchSize;
try {
  batchSize = resolveBunTestBatchSize();
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

const TEST_DIR = 'test';

/**
 * Compile caches shared by every child of this run, and by nothing else.
 *
 * Each child gets a fresh HOME and TMPDIR, so without this it re-transpiles the
 * same src files (Bun, Node, tsx), worker fixtures re-emit the whole of src and the
 * function harnesses re-parse worker.ts (test/helpers/source-slices.ts). The
 * entries are keyed by content and never hold test state. Created per run, so a
 * stale or foreign cache cannot influence a result, and removed on every exit.
 */
const compileCache = mkdtempSync(join(realTmpdir(), 'botmux-bun-cache-'));
const tsxCache = join(compileCache, 'tsx');
/** dist/worker.js of this run's snapshot once precompileWorker() has published it. */
let compiledWorker;
mkdirSync(tsxCache);
process.once('exit', () => {
  // Published worker snapshots are read-only trees; a non-root rm needs the bits back.
  const unlock = directory => {
    chmodSync(directory, 0o700);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) unlock(join(directory, entry.name));
    }
  };
  try {
    unlock(compileCache);
    rmSync(compileCache, { recursive: true, force: true });
  } catch (error) {
    // A leftover cache is litter, not a test result: never change the exit code for it.
    console.error(`[runner] could not remove ${compileCache}: ${error.message}`);
  }
});

/**
 * A scratch dir plus the env that confines a Bun process to it from BIRTH.
 *
 * Bun boots, resolves its preload's imports and touches its user-level caches
 * BEFORE any of our JS runs, so an in-process fence cannot cover that window —
 * only the spawn env can. Every `bun` this script starts must go through here;
 * a single unfenced spawn writes into the developer's real home and defeats the
 * whole point of the leg (measured: an unfenced probe left
 * `.bun/install/cache/@t@/*.pile` in the inherited HOME).
 *
 * Returns the dir so the caller can delete it — `mkdtemp` never reuses a name,
 * so a leaked one accumulates rather than being overwritten.
 */
function mintFencedEnv() {
  const scratch = mkdtempSync(join(realTmpdir(), 'botmux-bun-child-'));
  const childTmp = join(scratch, 'tmp');
  const childHome = join(scratch, 'home');
  mkdirSync(childTmp);
  mkdirSync(childHome);

  const env = {
    ...process.env,
    TMPDIR: childTmp,
    TMP: childTmp,
    TEMP: childTmp,
    HOME: childHome,
    USERPROFILE: childHome,
  };
  // Exact-path pointers at a live Botmux home never go through `homedir()`, so
  // they have to be dropped in the spawn env too — not just in the preload.
  // Mirrors test/helpers/fence-home-env.ts; kept here as well because that file
  // only runs after Bun has started.
  for (const name of ['BOTS_CONFIG', 'PM2_HOME', 'PLUGIN_PM2_HOME']) delete env[name];
  env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = join(compileCache, 'bun');
  // Bun also honours Node's compile cache, but writes it inside process.exit(): a child
  // that has loaded much of src then lingers for seconds, and tests that bound a child's
  // exit fail. It saves nothing measurable on top of the transpiler cache above.
  delete env.NODE_COMPILE_CACHE;
  env.BOTMUX_TEST_WORKER_SNAPSHOT_DIR = join(compileCache, 'worker');
  env.BOTMUX_TEST_SLICE_CACHE_DIR = join(compileCache, 'slices');
  if (compiledWorker) env.BOTMUX_TEST_COMPILED_WORKER = compiledWorker;
  // tsx has no cache-location setting; it always uses <tmpdir>/tsx-<uid>.
  if (process.platform !== 'win32') symlinkSync(tsxCache, join(childTmp, `tsx-${process.geteuid()}`));
  // Keep the tmux socket topology short on POSIX: the child's fence root is
  // /tmp/bmxt-*, NOT scratch/bmxt-*. The latter adds the scratch path to every
  // sun_path and pushes long but valid -L labels over Linux's 108-byte limit.
  // Windows has no tmux socket here and its \tmp directory is not guaranteed
  // to exist, so retain the original scratch/PARENT topology there.
  if (process.platform === 'win32') {
    env.BOTMUX_TMUX_FENCE_PARENT = scratch;
    delete env.BOTMUX_TMUX_FENCE_ROOT;
    delete env.BOTMUX_TMUX_FENCE_ROOTS;
  } else {
    // The preload appends each root to this manifest so removeScratch can still
    // reap a child SIGKILLed before its own teardown. Clear inherited pointers:
    // a nested runner must not silently reintroduce the long topology.
    delete env.BOTMUX_TMUX_FENCE_PARENT;
    delete env.BOTMUX_TMUX_FENCE_ROOT;
    env.BOTMUX_TMUX_FENCE_ROOTS = join(scratch, TMUX_FENCE_ROOTS_BASENAME);
  }

  return { scratch, env };
}

// The exclusion selectors live in test/helpers/bun-leg-selectors.ts so that a guard
// can import and exercise the REAL logic (test/bun-runner-selectors.test.ts) instead
// of a hand-copied duplicate that drifts. They are loaded through Bun because this
// script runs under Node, which cannot import TypeScript directly.
//
// Why a subprocess rather than a loader: this script is the thing that launches bun,
// so it is already a hard dependency, and shelling out keeps the runner free of a
// TS-transform requirement of its own.
async function runDeferredSelectorChunk(files, probe) {
  const { scratch, env } = mintFencedEnv();
  try {
    return await new Promise((resolveResult, reject) => {
      const child = spawn('bun', ['-e', probe], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      // A selector that fails at import/parse exits before reading the file
      // list; writing the (possibly large) list then fails with EPIPE on stdin.
      // That write error is secondary — the close handler below reports the
      // child's real exit code and stderr. Swallow EPIPE so it cannot become an
      // uncaught exception that replaces the actionable diagnostic; other stdin
      // errors still reject.
      child.stdin.on('error', error => {
        if (error.code !== 'EPIPE') reject(error);
      });
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', code => {
        if (code !== 0) {
          reject(new Error(`selector worker exited ${code}: ${stderr || stdout}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          if (!Array.isArray(parsed)) throw new Error('selector worker did not return an array');
          resolveResult(parsed);
        } catch (error) {
          reject(new Error(`selector worker returned unparseable output: ${error.message}; ${stdout.slice(0, 200)}`));
        }
      });
      child.stdin.end(JSON.stringify(files));
    });
  } finally {
    removeScratch(scratch);
  }
}

async function loadDeferredSet(files) {
  // The selector parses/scans every test source. On a loaded CI slot this serial
  // pass took ~60s in BOTH self-check and the real suite. Four independent Bun
  // workers use the slot's existing CPU budget; every file is still scanned and
  // any worker failure rejects the whole selection rather than dropping a slice.
  // Tiny synthetic/targeted repositories keep one worker: spawning several Bun
  // processes there costs more than the scan itself. The real suite uses four.
  const workerCount = files.length < 32 ? 1 : Math.min(4, files.length);
  const chunks = Array.from({ length: workerCount }, () => []);
  files.forEach((file, index) => chunks[index % workerCount].push(file));
  const probe = [
    "const { isDeferredFromBunLeg } = await import('./test/helpers/bun-leg-selectors.ts');",
    "const { readFileSync } = await import('node:fs');",
    'const out = [];',
    "for (const f of JSON.parse(readFileSync(0, 'utf8') || '[]')) {",
    "  if (isDeferredFromBunLeg(readFileSync(f, 'utf8'))) out.push(f);",
    '}',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');
  const settled = await Promise.allSettled(chunks.map(chunk => runDeferredSelectorChunk(chunk, probe)));
  const failed = settled.find(result => result.status === 'rejected');
  if (failed) throw new Error(failed.reason instanceof Error ? failed.reason.message : String(failed.reason));
  return new Set(settled.flatMap(result => result.value));
}

// Bun's per-test default is 5s, but the unit project runs at vitest's 30s and
// individual files raise it further via `vi.setConfig({ testTimeout })` — up to
// 180s for the mojo suites. `bun test` has no runtime equivalent for that
// per-file call (the shim accepts it as a no-op), so the ceiling comes from the
// CLI. A generous timeout cannot turn a failing test green; it only stops a slow
// one from being cut short.
const TEST_TIMEOUT_MS = 180_000;
// Hard wall per file, above the per-test ceiling: a file that wedges (waiting on
// a pty, a lock, a socket) must not hold the whole leg open.
//
// MUST stay well above `2 × TEST_TIMEOUT_MS`. At the previous 240_000 the wall sat
// BELOW two per-test timeouts (2 × 180_000 = 360_000), so a file with two or more
// timing-out tests was SIGKILLed after printing only the FIRST one — making "one test
// timed out" and "twenty-seven tests timed out" indistinguishable in the log. That is
// not hypothetical: test/write-input.test.ts reported exactly 1 timeout here while a
// locally uncapped run of the same file showed 13+, and the smaller number was read as
// the real failure count. The wall's job is to stop a wedged file from holding the leg
// open, not to truncate a file that is legitimately reporting many slow failures.
const FILE_WALL_MS = TEST_TIMEOUT_MS * 4;
// Bun may leave handles open after its final "Ran N tests" summary. Only
// then arm idle cleanup: an earlier per-case result can precede a legitimate
// silent integration test whose explicit timeout exceeds this idle budget.
const POST_RESULT_IDLE_MS = TEST_TIMEOUT_MS;

const all = collectBunTestFiles(TEST_DIR);

// Parsed before anything spawns bun: the canary home below depends on it, and a `const`
// read before its declaration is a TDZ ReferenceError — the same runtime-only failure
// class that made an earlier commit run 0 of 994 files.
const selfCheck = options.selfCheck;

// In self-check mode, point the RUNNER's own home at a fresh empty directory before
// anything spawns bun. Every `bun` this script starts is supposed to get its env from
// `mintFencedEnv()`; if one does not, it inherits this canary and writes `.bun` into
// it, which a cheap top-level listing then catches.
//
// WHY NOT SNAPSHOT THE REAL HOME: that was the first attempt and it was vacuous. A
// top-level name diff only sees a `.bun` that did not exist BEFORE — and CI runs
// `setup-bun` + `bun install` earlier in the job, so `.bun` always exists by then, as
// it does on any developer machine. Measured: with a pre-created empty `.bun/`, an
// unfenced probe wrote `.bun/install/cache/@t@/*.pile` and the top-level diff was
// EMPTY, so the check reported "untouched" and the fence mutation stayed green. A
// recursive snapshot would fix the blindness but is slow and picks up concurrent
// noise from anything else using the home. An empty canary makes the invariant
// top-level and unambiguous, and never touches the live home at all.
const canaryHome = selfCheck ? mkdtempSync(join(realTmpdir(), 'botmux-bun-canary-')) : null;
if (canaryHome) {
  process.env.HOME = canaryHome;
  process.env.USERPROFILE = canaryHome;
}
function canaryEntries() {
  if (!canaryHome) return [];
  try {
    return readdirSync(canaryHome);
  } catch {
    return [];
  }
}
/**
 * Exit, always removing the canary first.
 *
 * Used by EVERY exit path past the canary's creation rather than by each one
 * remembering to clean up: the failure exits (selector probe throwing, no runnable
 * files, the guard being deferred, an incomplete join) are exactly the ones a person
 * adding a new early return forgets, and each leak is a permanent `mkdtemp` directory
 * — the same lifecycle gap that leaked 51 scratch dirs earlier in this work.
 */
function exitCleanly(code) {
  if (canaryHome) removeScratch(canaryHome);
  process.exit(code);
}

let deferred;
try {
  deferred = await loadDeferredSet(all);
} catch (error) {
  console.error(`Failed to evaluate the bun-leg selectors: ${error instanceof Error ? error.message : String(error)}`);
  exitCleanly(1);
}
const allRunnable = all.filter(f => !deferred.has(f));
const skipped = all.filter(f => deferred.has(f));

// Partition integrity gate (R3 review fix): the REAL content-deferred set must
// exactly equal the checked-in Vitest-only allowlist. Enforcing this inside the
// Bun runner — for self-check, full shards and targeted runs alike — means the
// invariant cannot be bypassed when the guard suite file is deleted OR itself
// becomes deferred (e.g. a future edit adds a `vi.doMock` call to the guard,
// so Bun skips it and the allowlist-only Vitest leg never selects it).
// Synthetic runner fixtures (integration tests) ship no allowlist JSON; the
// standalone scripts/check-vitest-partition.mjs CI step owns the real repo.
const allowlistRel = 'test/vitest-only-allowlist.json';
const allowlistPath = resolve(process.cwd(), allowlistRel);
if (existsSync(allowlistPath)) {
  let allowlist;
  try {
    allowlist = JSON.parse(readFileSync(allowlistPath, 'utf8'));
  } catch (error) {
    console.error(`[partition-gate] cannot parse ${allowlistRel}: ${error instanceof Error ? error.message : String(error)}`);
    exitCleanly(1);
  }
  if (!Array.isArray(allowlist)) {
    console.error(`[partition-gate] ${allowlistRel} must be a JSON array of repo-relative test paths`);
    exitCleanly(1);
  }
  const partitionDiff = diffDeferredAllowlist([...deferred], allowlist);
  if (partitionDiff.extraDeferred.length > 0 || partitionDiff.missingDeferred.length > 0 || partitionDiff.duplicateAllowlist.length > 0) {
    console.error('[partition-gate] real Bun deferral set != test/vitest-only-allowlist.json; the two must be exactly equal:');
    for (const file of partitionDiff.extraDeferred) {
      console.error(`  new-deferred (Bun skips it but it is not allowlisted): ${file}`);
    }
    for (const file of partitionDiff.missingDeferred) {
      console.error(`  stale-missing (allowlisted but the Bun selector now runs it): ${file}`);
    }
    for (const file of partitionDiff.duplicateAllowlist) {
      console.error(`  duplicate allowlist entry: ${file}`);
    }
    console.error('Make the test Bun-runnable or fix a stale selector; the completed Vitest-only allowlist is capped at zero. Do not bypass this gate.');
    exitCleanly(1);
  }
}

if (allRunnable.length === 0) {
  console.error('Refusing to report success: no runnable files were found. Is the test/ directory present?');
  exitCleanly(1);
}

const extraArgs = options.extraArgs;
// `--self-check` runs ONE trivially-passing file instead of the suite, so every code
// path the real run needs — selector probe, fenced spawn env, per-file constants, the
// close handler, the completeness accounting — actually EXECUTES in a few seconds.
//
// WHY THIS EXISTS: a commit of mine deleted `TEST_TIMEOUT_MS`/`FILE_WALL_MS` while
// leaving their uses. `node --check` passes (a missing binding is a RUNTIME
// ReferenceError, verified), the count line still printed `994 files`, and the leg then
// ran **0 of 994** — caught only by CI, on a green-looking headline. The failure lives
// inside `runOne`, so nothing short of launching a child can see it.
const hasOwnTimeout = extraArgs.some(a => a === '--timeout' || a.startsWith('--timeout='));
// A caller-supplied reporter owns stdout/file output. Batches need their own
// private JUnit report for per-file execution proof, so preserve custom reporter
// behaviour by keeping the old one-process-per-file mode instead.
const hasOwnReporter = extraArgs.some(a => a === '--reporter' || a === '--reporter-outfile'
  || a.startsWith('--reporter=') || a.startsWith('--reporter-outfile='));
// Bun's default `--max-concurrency` is 20, which oversubscribes 2-4 vCPU CI
// runners that already run several runner groups concurrently. Bounding each
// bun child's internal test concurrency to 2 keeps `it.concurrent` suites (such
// as CLI capture tests) bounded without starting extra per-test timeout clocks
// early. Ported from master (#4313) where it guarded the one-file-per-process
// path; in the batch architecture every child (batch or isolated retry) goes
// through runFiles, so the same bound applies to all of them.
const hasOwnMaxConcurrency = extraArgs.some(a => a === '--max-concurrency' || a.startsWith('--max-concurrency='));

// In self-check mode, run the guard for the selectors themselves: it is fast, has no
// external dependencies, and asserts a real result — so "the runner works" and "the
// selectors work" are established by the same few seconds.
const SELF_CHECK_FILE = 'test/bun-runner-selectors.test.ts';
if (selfCheck && !allRunnable.includes(SELF_CHECK_FILE)) {
  console.error(
    `Refusing to self-check: ${SELF_CHECK_FILE} is not in the runnable set. `
    + 'Either it was deleted or the selectors now defer it — both mean the leg is unguarded.',
  );
  exitCleanly(1);
}
// Serial-after files affect shard planning as well as execution. Weigh their
// measured duration by the actual file parallelism so the planner balances
// critical-path wall time instead of treating the final serial tail as free.
//
// These heavy real-worker/tmux recovery suites already run in their own Bun
// process (the `.integration.test.ts` filename rule isolates them), but the
// shard worker pool still runs up to `concurrency` of them at once. On a
// saturated self-hosted slot the concurrent real-worker/fake-CLI/tmux process
// trees starve their fixed readiness windows and the failures migrate between
// files/shards across runs (CI run 49944584328 shards 6/10, run 49950388433
// shard 11; each file passes one-at-a-time). Pin the evidence-backed heaviest
// suites to the post-parallel serial phase so they do not overlap sibling
// process-spawning files. Do NOT add them to BUN_ISOLATED_FILES: that list only
// changes scheduling for files the AST does not already isolate, and is a
// no-op for `.integration.test.ts`. The broader pool-capacity fix is #5056;
// keep this set minimal and add a file only with a real contention failure.
const DEFAULT_SERIAL_AFTER_FILES = [
  // Run 49809659417, Bun 2/8 retry (job 153500153099): real Pi workers
  // missed their first prompt and temp-directory observation under load.
  // Keep both readiness deadlines intact and isolate their startup windows.
  'test/worker-restart-interruption.integration.test.ts',
  'test/session-temp-worker.integration.test.ts',
  // Run 49973913914, Bun 1/12 attempts 1/2 (jobs 154040605908 and
  // 154053379621): the first restored PTY prompt missed its 22s window on two
  // slots, while all five cases passed alone. Keep that deadline intact
  // and remove sibling process-tree overlap instead of relaxing the assertion.
  'test/worker-deployment-continuation.integration.test.ts',
  // Existing serial tail: real antigravity scheduled-turn recovery.
  'test/worker-antigravity-scheduled-turn.integration.test.ts',
  // ~172s measured; CI shard 6 missed the compact-capability user_notify
  // window under 4-way heavy contention, 45/45 alone (run 49944584328).
  'test/worker-codex-app-turn-routing.integration.test.ts',
  // Split from the file above (same fixture and real-worker load), so that the two
  // halves can land on different shards.
  'test/worker-codex-app-replacement.integration.test.ts',
  // ~126s measured; the first-prompt-timeout notice hit its 40s bound in two
  // attempts on shard 10, 8/8 alone (runs 49944584328 a1/a2).
  'test/worker-restart-interruption-claude-notice.integration.test.ts',
  // ~33s but a multi-step resume/recovery readiness suite; shard 11 never saw
  // the "Startup command skipped (empty-hold-cap)" log in its window under load
  // (run 49950388433). Same readiness-sensitive tier as the antigravity entry.
  'test/worker-claude-resume-startup-recovery.integration.test.ts',
  // worker-pi-cot's first case (pty, singleBatch=false) waits on the exact
  // "Codex bridge fresh-empty:" attach event with a 15s boot budget. It times out
  // only as the FIRST case of the file under the shard's cold-start herd: the
  // same case passes 8/8 alone and in a full run with healthy capacity, and the
  // identical assertion recurred on runs 50004238762 (shard 10, job
  // 154139210235 and rerun 154176128557) and 50044654231 (shard 1, job
  // 154276787955), while other heavy files were the victim on intervening runs.
  // Controlled same-SHA probe (isolated, --cpus 2): one cold worker boot is
  // 0.86-0.91s serially but 6.14-6.79s for eight simultaneous cold boots
  // (~7.3x) — cross-file cold-start contention, not a wrong/absent signal.
  // Keep the 15s deadline intact and remove sibling overlap instead.
  'test/worker-pi-cot.integration.test.ts',
  // TraeX auto-model suites spawn a real Worker + terminal backend + fake TraeX CLI +
  // app-server RPC tree per case and share one heavy fixture helper. Under the
  // self-hosted pool's 30/30 slot saturation their cold-start herds stretch
  // the attribution/readiness windows; each file passes alone and the victim
  // migrates between cases/shards (issue #5518).
  // input-queue: run 50171389068 bun 4/12 (job 154720068208) the "attribution
  // timeout with off native status" case died at 38.9s on "timeout: first
  // attribution expired" while the worker re-armed the 2s quarantine recheck
  // ("unattributed same-text receipt — keeping TRAE draft quarantine") for
  // 34s; runs 50227364307 (job 154910528435, two more occurrences) and
  // 50237641710 (job 154942357073, 37.7s) recurred. The same contention family
  // stretched the warm "healthy running follow-ups" burst past its 1.5s budget
  // (2.5-4.1s vs 0.25-0.76s alone, run 50168543004). Keep the attribution
  // fallback assertion and remove sibling process-tree overlap.
  'test/traex-auto-model-input-queue.integration.test.ts',
  // capacity-policy: same job 154720068208, the all-high allowlist walk
  // completed core->backup->last (launch/order assertions passed) but the
  // immediate notice count saw one "120%" load notice instead of two at
  // 13.3s: under herd contention one hop's display-only load read took the
  // load-less fallback, so the per-hop percentage count is contention-sensitive
  // even though model order/identity are correct. Run 50237641710's
  // capacity-recovery sibling (job 154942356940) then timed out at 48s on the
  // preferred-model relaunch; both go green on a single-job rerun.
  'test/traex-auto-model-capacity-policy.integration.test.ts',
  'test/traex-auto-model-capacity-recovery.integration.test.ts',
  // traex-terminal-pty-desync.repro spawns the same real Worker + terminal backend +
  // fake TraeX tree with several long restart/reselect cases (~98s measured)
  // and tight 12s IPC-delivery barriers. On PR #5560 head c66bfaf its parallel
  // shard failed twice under the 30/30 self-hosted saturation with migrating
  // barrier timeouts (run 50254785585 jobs 155003222362 / rerun 155023520854,
  // issue #3745): "timed out waiting for type-ahead into an already-started
  // native successor" and "healthy corrections delivered before the active
  // turn completes", alongside an 8s model-load helper RPC timeout. The final
  // quarantine/no-replay assertions never failed; this is cold-start herd
  // starvation, so remove sibling overlap with the same serial tail.
  'test/traex-terminal-pty-desync.repro.integration.test.ts',
  // worker-dsh-turn spawns a real Worker + PTY + dsh-runner + fake dsh server;
  // the happy file alone is ~54s (6/6) and its single final_output gate is a
  // 30s wall budget. Under the shard cold-start herd the dsh-runner can stall
  // after "CLI PID marker written" with no prompt-ready until that budget
  // fires ("worker dsh timeout", test line 72). Recurred on hosted run
  // 50311157263 bun 7/12 (issue #5591, job 155190650320, 30384ms) and again
  // on run 50277743564 attempt 3 bun 7/12 (job 155287712671, 30174ms) while
  // the same file passes in isolation and on a single-job rerun. The
  // final_output IPC is already deterministic; this is sibling process-tree
  // starvation, so remove overlap with the serial tail instead of raising the
  // deadline.
  'test/worker-dsh-turn.integration.test.ts',
  // worker-agy-acp spawns a real Worker + Antigravity ACP app-server; its ACP
  // condition wait is a tight 20s wall budget. Under the shard cold-start herd
  // the worker can finish init/HTTP/CLI spawn but the ACP handshake stalls
  // past that budget ("Worker ACP condition timed out", test line 68) on
  // hosted run 50368458021 bun 8/12 jobs 155388944492 / rerun 155403927373,
  // while the same file passes 4/4 serially on the merged tree. Same sibling
  // process-tree starvation as worker-dsh-turn; pin to the serial tail.
  'test/worker-agy-acp.integration.test.ts',
  // worker-doubao-acp spawns a real Worker + node-pty + doubao ACP runner +
  // fake ACP peer per case; the first PTY case streams ~14KB of multibyte text
  // through the PTY and its condition wait is a wall budget that the shard
  // cold-start herd starves. It fired at 20.4-20.6s on hosted run
  // 50470767006 bun 3/12 (issue #5647) and recurred on run 50568594575 bun
  // 3/12 (PR #5701 head d826699), while the same file passes 5/5 alone in
  // ~16s. Same sibling process-tree starvation as worker-dsh-turn and
  // worker-agy-acp; remove overlap with the serial tail instead of relying on
  // the widened budget alone. The 45s budget stays as host-load margin and the
  // early-exit guard keeps worker crashes failing fast.
  'test/worker-doubao-acp.integration.test.ts',
  // --- 2026-12-24 self-hosted botmux-ci high-load wave (#6119/#6134/#6145/#6146) ---
  // Evidence comments below cite the exact run/job where each file failed while
  // passing in isolation; the shared mechanism is sibling process-tree/CPU
  // starvation on the saturated 30-slot pool, and several also surfaced the
  // tmux cleanup pid-0 false failure (root-sweep reconciliation fixed
  // separately). Keep this set evidence-driven; do not bulk-add all
  // integration files (serial tail is weighted into shard planning).
  // argv-reaction-status (80.6s measured): the working-card admission
  // assertion read turn_execution_started before its IPC message was ingested
  // under load. Test now waits for the admission; serial placement removes the
  // sibling process-tree overlap. #6134 run 51565285767 attempt 1 bun 1/12
  // job 159402753998.
  'test/worker-argv-reaction-status.integration.test.ts',
  // doubao-parked-draft-clear is the heaviest suite in the wave (~172s measured,
  // real Worker+tmux tree); it failed on the same run 51565285767 attempt 1
  // bun 11/12 job 159402753971, alongside pid-0 tmux cleanup records.
  'test/worker-doubao-parked-draft-clear.integration.test.ts',
  // desktop-zero-bot-cli spawns the compiled CLI + Supervisor + Dashboard and
  // asserts loopback/Desktop-lease lifecycle; its start/stop cases ran
  // 28-46s under load vs the 25s exec budget and exited 1. #6134 run
  // 51565285767 attempt 1 bun 9/12 job 159402753966; run 51640467708 bun 9/12
  // job 159634316705 (30.4/32.1s code 1; #6038 family).
  'test/desktop-zero-bot-cli.integration.test.ts',
  // plugin-supervisor tears down a real built-in supervisor/recovery host;
  // the torn-capability compensation case timed out under the herd. #6134 run
  // 51565285767 attempt 1 bun 9/12 job 159402753966.
  'test/plugin-supervisor.integration.test.ts',
  // grok activity worker tree failed on master push run 51627402193 bun 6/12
  // job 159579918443 (zero intersection with the merged PR).
  'test/worker-grok-activity.integration.test.ts',
  // structured-missing-final late/progress worker tree failed on the same
  // master push run bun 11/12 job 159579918725; its two sibling suites share
  // the harness and stay in the parallel pool unless they recur with evidence.
  'test/worker-structured-missing-final-late-and-progress.integration.test.ts',
  // restart-startup-commands: the case itself passed but the file was red on
  // unconfirmed tmux cleanup ("tmux server pid 0 is still alive"). #6134
  // run 51640467708 bun 5/12 (issue comment 2026-12-24 18:30 UTC; #5785).
  // Reconciliation clears dead sockets; serial placement removes overlap.
  'test/worker-restart-startup-commands.integration.test.ts',
  // pi-sandbox-session-dir: 11 pass / 3 skip / 0 fail but the file was judged
  // failed on pid-0 tmux cleanup across its sandbox dirs. #6146 run
  // 51625569713 bun 7/12 job 159571852558.
  'test/worker-pi-sandbox-session-dir.integration.test.ts',
  // claude-carryover restart tree hit its 55s worker timeout on baseline master
  // run 51549655480 bun 9/12 (same window as #6119 companion).
  'test/worker-restart-interruption-claude-carryover.integration.test.ts',
  // atomcode-program-status: all 6 cases passed but the file was red on pid-0
  // tmux cleanup (#6134 run 51570919813 bun 8/12 job 159421145474). It also
  // remains pinned in BUN_ISOLATED_FILES for the classifier guard; the serial
  // phase is what removes sibling overlap for this integration suite.
  'test/worker-atomcode-program-status.integration.test.ts',
  // --- 2026-12-25 snapshot-compile herd follow-up (post-#6150 master runs) ---
  // worker-runtime-reservation-late runs a real Worker + private tmux backend +
  // fake Claude per generation and compiles its own tsc worker snapshot on the
  // first startWorker (~82s measured in test/bun-shard-timings.json). In the
  // parallel pool its cold compile herds with sibling integration files:
  // run 51699399590 (master cdb6e64527) bun-test 8/12 job 159816894525 hit the
  // 120s WORKER_SNAPSHOT_COMPILE_TIMEOUT_MS spawnSync ETIMEDOUT in four files
  // at once (worker-traex-startup-admission-guards, worker-agy-native-consumption,
  // traex-auto-model-quota and this file; stack createWorkerSnapshot <-
  // workerTestModules <- startWorker, test line 73). Run 51715331673 (master
  // 24c1810fe9) bun-test 8/12 job 159869626993 then failed both cases of this
  // file at ~39s with the compiler child exiting 1 with empty output while the
  // other 383 files in the shard passed; it had run in the parallel pool (only
  // the pre-existing 4 serial-after files ran late). The integration filename
  // rule already gives it one process per file; pin it to the serial tail so its
  // compile/worker/tmux process tree no longer overlaps sibling cold compiles.
  // Readiness/test budgets stay intact; the harness afterEach kills every
  // generation's worker/CLI/tmux server and removes its temp root.
  'test/worker-runtime-reservation-late.integration.test.ts',
  // --- 2026-12-25 tmux cleanup protocol wave (run 51781908749 head c87ec6e) ---
  // The reaper unit suite spawns many real tmux servers/holders and the runner
  // integration spawns the full Bun runner; both run real process trees with
  // wall-clock settle budgets (5-30s). In the parallel pool under the #6134
  // self-hosted saturation wave their sibling files starve spawns and fd
  // release, so cases hit their budgets (shard 10/12: holder release,
  // dead+live sweep, custom-socket registry, client-exit recheck). Pin both to
  // the serial tail; the runner integration also remains the #6225 subject.
  'test/tmux-process-reaper.test.ts',
  'test/bun-runner-process-reaper.integration.test.ts',
  // #4937: even in a separate process the native capacity fixture timed
  // out at durable-wait and at normal child exit under shard contention.
  // Keep both deadlines intact and let the parallel pool drain first.
  'test/guard-adequacy-224a.test.ts',
];
const serialAfterFiles = new Set((process.env.BOTMUX_BUN_TEST_SERIAL_AFTER_FILES
  ?? DEFAULT_SERIAL_AFTER_FILES.join(','))
  .split(',').map(file => file.trim()).filter(Boolean));
const envConcurrency = Number.parseInt(process.env.BOTMUX_BUN_TEST_CONCURRENCY ?? '', 10);
const hasOwnConcurrency = Number.isFinite(envConcurrency) && envConcurrency > 0;
const concurrency = hasOwnConcurrency
  ? envConcurrency
  : Math.max(4, Math.min(8, Math.floor(availableParallelism() / 4)));
// Lanes on top of `concurrency`, open only while the CPUs are measurably idle
// (bun-test-lanes.mjs). Opt-in: enabled everywhere, they made shards fail far more often
// in assorted timing-sensitive files, on 8-CPU slots (6 of 15) and on 16-CPU ones alike.
// An explicit concurrency is an exact number: no extra lanes.
const extraLanes = !hasOwnConcurrency && process.env.BOTMUX_BUN_TEST_EXTRA_LANES === '1';
const EXTRA_LANES = { extraLanes: extraLanes ? 6 : 0, openAt: 0.25, closeAt: 0.07 };
// The serial-after files used 0.38 of a CPU on average, one at a time, for a quarter of
// every shard. What broke them was a herd of cold starts on a saturated runner: they may
// overlap each other, but only while well over half of the machine is idle.
const SERIAL_AFTER_EXTRA_LANES = { extraLanes: extraLanes ? 2 : 0, openAt: 0.6, closeAt: 0.3 };

let targetSelectionSkipped = [];
let runnable;
if (selfCheck) {
  runnable = [SELF_CHECK_FILE];
} else if (options.filesFrom) {
  let rawList;
  try {
    rawList = readFileSync(options.filesFrom, 'utf8');
  } catch (error) {
    console.error(`Refusing to report success: cannot read --files-from "${options.filesFrom}": ${error instanceof Error ? error.message : String(error)}`);
    exitCleanly(1);
  }
  const selection = selectBunTargetFiles(allRunnable, rawList.split(/\r?\n/));
  // Longest first, as a shard does: a slow file started last would run on alone.
  const weightOf = createDurationWeigher(allRunnable, loadBunShardTimings());
  runnable = selection.selected.sort((a, b) => weightOf(b) - weightOf(a));
  targetSelectionSkipped = selection.skipped;
  if (runnable.length === 0) {
    console.error(`Refusing to report success: --files-from "${options.filesFrom}" resolved to 0 runnable Bun test files`);
    exitCleanly(1);
  }
  // An explicitly requested target that the runner cannot execute (content
  // deferred or missing) must fail the leg instead of being counted as a
  // harmless skip: otherwise a guard/canary that lost Bun eligibility would
  // vanish from the run while the rest of the targeted files stay green.
  if (targetSelectionSkipped.length > 0) {
    console.error(`Refusing targeted run: ${targetSelectionSkipped.length} explicitly requested file(s) are deferred or absent from the Bun runnable set:`);
    for (const file of targetSelectionSkipped) {
      console.error(`  - ${file}`);
    }
    console.error('The CI classifier must only target Bun-runnable files; a skipped explicit target means the partition/allowlist is stale.');
    exitCleanly(1);
  }
} else {
  runnable = selectBunShard(allRunnable, options.shard, loadBunShardTimings(), { serialAfterFiles, parallelism: concurrency });
  if (runnable.length === 0) {
    console.error('Refusing to report success: the selected Bun shard contains no runnable files');
    exitCleanly(1);
  }
}
timingReport.suite = { count: allRunnable.length, hash: bunSuiteHash(allRunnable) };
timingReport.plannedCount = runnable.length;
checkpointTimings();

// Selection and suite accounting stay on the full runnable list. Only the
// parallel execution groups exclude serial-after files. The env override lets
// real runner integration tests use synthetic files for success/failure paths.
const serialAfterGroups = runnable.filter(file => serialAfterFiles.has(file)).map(file => [file]);
const parallelFiles = runnable.filter(file => !serialAfterFiles.has(file));
let classification;
try {
  classification = partitionBunTestFiles(parallelFiles);
} catch (error) {
  console.error(`Refusing to guess Bun batch eligibility: ${error instanceof Error ? error.message : String(error)}`);
  exitCleanly(1);
}
const batchingEnabled = batchSize > 1 && !hasOwnReporter;
const batchable = batchingEnabled ? classification.batchable : [];
const isolated = batchingEnabled ? classification.isolated : [...parallelFiles];
const durationOf = createDurationWeigher(allRunnable, loadBunShardTimings());
const batchGroups = chunkBunTestFilesByDuration(batchable, batchSize, durationOf);
const groups = [...isolated.map(file => [file]), ...batchGroups];
const executionDescription = (batchingEnabled
  ? `${batchable.length} batchable in ${batchGroups.length} batch(es) of <=${batchSize}, ${isolated.length} isolated`
  : `one process each (${hasOwnReporter ? 'custom reporter preserves its output' : 'batch size 1'})`)
  + (serialAfterGroups.length > 0 ? `, ${serialAfterGroups.length} serial-after` : '');
// Keep concurrency moderate: many of these files spawn real daemons, ptys and
// bwrap sandboxes, and oversubscribing turns their internal timeouts into
// spurious reds (measured on a busy host). But do not starve a small runner
// either — one process per file means startup cost dominates, and a 4-core CI
// box running 2 at a time cannot finish 1000+ files inside a sane job timeout.
// Hence: at least 4, at most 8, scaled off the core count in between.

// 本机整机并发闸（scripts/test-concurrency.mjs）：全量 bun test 与 vitest 大批量运行
// 共用同一组名额；CI 与 self-check 不排队。名额随本进程退出释放。
const gate = resolveTestConcurrency();
if (gate.gated && !selfCheck && runnable.length >= 50) {
  await acquireTestSlot({ slots: gate.slots, slotDir: gate.slotDir, label: `bun test ${runnable.length} files` });
}

console.log(
  selfCheck
    ? `bun test SELF-CHECK: 1 of ${allRunnable.length} runnable files (${SELF_CHECK_FILE}) — `
      + 'exercising the runner itself, NOT a suite result'
    : options.filesFrom
      ? `bun test TARGETED: ${runnable.length} file(s) from ${options.filesFrom} (of ${allRunnable.length} runnable; ${targetSelectionSkipped.length} requested entry/entries deferred or absent), ${executionDescription}, ${concurrency} at a time`
      : `bun test: ${runnable.length} files${options.shard ? ` (shard ${options.shard.index}/${options.shard.count} of ${allRunnable.length})` : ''}, ${executionDescription}, ${concurrency} at a time${EXTRA_LANES.extraLanes > 0 ? ` plus up to ${EXTRA_LANES.extraLanes} while CPUs are idle` : ''} `
        + `(${skipped.length} deferred to vitest — module-registry APIs)`,
);

// Every child currently running, mapped to the scratch dir minted for it, so a
// cancelled run can take both the processes AND their temp trees with it.
const liveChildren = new Map();

/**
 * Read the short fence roots registered by a child. The child is allowed to
 * create more than one fence (some integration fixtures do), so this is a list
 * rather than a single path. Only direct /tmp/bmxt-* children are accepted:
 * the manifest is writable by test code and must never become an arbitrary
 * directory-deletion primitive.
 */
function readScratchFenceRoots(scratch) {
  const manifest = join(scratch, TMUX_FENCE_ROOTS_BASENAME);
  let contents;
  try {
    contents = readFileSync(manifest, 'utf8');
  } catch (err) {
    // Selector probes and children that die before preload have no manifest.
    if (err?.code === 'ENOENT') return { roots: [], invalid: [] };
    throw err;
  }
  const parent = resolve('/tmp');
  const roots = [];
  const invalid = [];
  const lines = contents.split('\n');
  // An unterminated final record may be a truncated path. Never resolve it as
  // a valid root; complete records before it remain actionable for cleanup.
  const trailing = lines[lines.length - 1];
  if (contents && !contents.endsWith('\n') && trailing.trim()) invalid.push(trailing.trim());
  for (const line of lines.slice(0, -1)) {
    const value = line.trim();
    if (!value) continue;
    const root = resolve(value);
    if (dirname(root) !== parent || !basename(root).startsWith('bmxt-')) {
      invalid.push(value);
      continue;
    }
    roots.push(root);
  }
  return { roots: [...new Set(roots)], invalid };
}

/**
 * Reap the scratch registry and every short fence root in its manifest. This
 * is also called BEFORE killing a child's process group: a detached tmux
 * server can publish its socket in that window, and the later removeScratch
 * call repeats the same manifest-driven sweep.
 */
function reapScratchProcesses(scratch) {
  let roots = [scratch];
  let ok = true;
  // Resolve once: the runner's own PATH carries the real tmux on CI; the
  // resolver skips a fence shim if this runner was itself started under one.
  const tmuxBin = resolveTmuxBinary(process.env);
  try {
    const parsed = readScratchFenceRoots(scratch);
    roots.push(...parsed.roots);
    if (parsed.invalid.length > 0) {
      ok = false;
      process.stderr.write(
        `[runner] invalid tmux fence root record(s) in ${join(scratch, TMUX_FENCE_ROOTS_BASENAME)}: `
        + `${parsed.invalid.map(value => JSON.stringify(value)).join(', ')}; preserving cleanup evidence\n`,
      );
    }
  } catch (err) {
    process.stderr.write(`[runner] could not read tmux fence roots for ${scratch}: ${err?.message ?? err}\n`);
    // The manifest may be unreadable, but the scratch's own registry is still
    // actionable. Reap it before preserving the tree for diagnosis.
    ok = false;
  }
  roots = [...new Set(roots)];
  for (const root of roots) {
    const reaped = reapRegisteredTestProcesses(root, { tmux: tmuxBin, env: process.env });
    for (const ref of reaped.tmuxFailed) {
      process.stderr.write(`[runner] tmux server pid ${ref.pid} is still alive for ${ref.socket}\n`);
    }
    if (reaped.sandboxFailed.length > 0) {
      process.stderr.write(`[runner] sandbox process(es) still alive: ${reaped.sandboxFailed.join(', ')}\n`);
    }
    if (reaped.tmuxFailed.length > 0 || reaped.sandboxFailed.length > 0) ok = false;
  }
  return { ok, roots };
}

function removeTree(root) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return true;
    } catch (err) {
      if (attempt === 4) {
        process.stderr.write(`[runner] could not remove ${root}: ${err?.code ?? err}\n`);
      }
    }
  }
  return false;
}

/**
 * Remove a scratch tree without ever taking the run down with it.
 *
 * `rmSync({ recursive: true, force: true })` still THROWS `ENOTEMPTY` when
 * something creates a file mid-delete — `force` only suppresses "already gone".
 * A process we just SIGKILLed has not necessarily reaped yet, so the sweep above
 * races it, and an uncaught throw in a `close` handler killed a 994-file run at
 * file 950 (measured). Retry briefly, then give up: a leftover temp dir is a
 * nuisance, losing the whole run's results is not.
 */
function removeScratch(scratch) {
  // A detached tmux server is outside the child's process group. Reap its
  // registered pid (and any sandbox fake CLI) BEFORE removing the evidence.
  const { ok, roots } = reapScratchProcesses(scratch);
  if (!ok) {
    process.exitCode = 1;
    process.stderr.write(`[runner] keeping ${scratch} because process cleanup could not be confirmed\n`);
    return;
  }
  // Delete external fence roots first and scratch last: the manifest is the
  // recovery evidence if a later removal races a still-writing process.
  for (const root of [...roots].reverse()) {
    if (!removeTree(root)) return;
  }
}

/**
 * Signal a child's process GROUP — deliberately not called a "tree".
 *
 * A grandchild that calls `setsid()` or spawns with `detached: true` leaves this
 * group and survives (measured: a fixture server with PID == PGID == SID outlived
 * its group leader). Killing the group covers the common case — a test's spawned
 * server or pty — and is what makes normal-close and cancellation sweeps work; it
 * is not a guarantee against a descendant that deliberately detaches. Those are
 * the test's own responsibility to clean up.
 *
 * POSIX: `detached: true` gave the child its own process group, and a negative pid
 * signals that whole group. Windows has no process groups in this sense and
 * rejects a negative pid, so shell out to `taskkill /T` (which walks the child
 * tree) and fall back to the direct kill only if that is unavailable — a bare
 * `child.kill()` there would leave the servers and ptys the test spawned running.
 */
function killTree(child, signal) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    // `spawnSync` reports a missing/unstartable binary through the RETURN VALUE
    // (`{ error: ENOENT, status: null }`), not by throwing — verified. Returning
    // unconditionally here would treat "taskkill never ran" as success and skip the
    // fallback entirely, so check both fields before trusting it.
    let killed = false;
    try {
      const res = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      killed = !res.error && res.status === 0;
    } catch { /* fall through to the direct kill below */ }
    if (killed) return;
  } else {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch { /* group already gone, or never created — fall through */ }
  }
  try { child.kill(signal); } catch { /* already gone */ }
}

// Without this, killing the runner (Ctrl-C, an outer timeout, a supervisor) leaves
// its `bun test` children orphaned to PID 1 — they keep holding ports and CPU and
// corrupt whatever runs next. Reap the tree, then exit with the conventional code.
let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const [child, scratch] of liveChildren) {
      // Let an already-issued new-session publish its server before the group
      // is killed; removeScratch repeats this after the group sweep.
      reapScratchProcesses(scratch);
      killTree(child, 'SIGKILL');
      // Cancellation is exactly when these would otherwise accumulate: the close
      // handler that normally removes them never runs.
      removeScratch(scratch);
    }
    // Same for the canary: the check that normally deletes it is past the join.
    if (canaryHome) removeScratch(canaryHome);
    process.exit(sig === 'SIGINT' ? 130 : 143);
  });
}

function runFiles(files) {
  return new Promise(resolveResult => {
    const single = files.length === 1;
    const started = performance.now();
    const { scratch, env: childEnv } = mintFencedEnv();
    const junitPath = join(scratch, 'bun-results.xml');
    const args = [
      'test',
      ...(hasOwnTimeout ? [] : [`--timeout=${TEST_TIMEOUT_MS}`]),
      ...(hasOwnMaxConcurrency ? [] : ['--max-concurrency=2']),
      ...extraArgs,
    ];
    if (!single) args.push('--reporter=junit', `--reporter-outfile=${junitPath}`);
    args.push(...files);
    // Per-child scratch root, used for BOTH tmp and home. See mintFencedEnv:
    // Bun touches its user-level caches before preload, so the fence must exist
    // in the spawn environment rather than being installed only by test code.
    // A batch wall is capped at two legacy file walls; timeout still triggers
    // isolated retries, and can never by itself become a green result.
    const child = spawn('bun', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
      detached: process.platform !== 'win32',
    });
    liveChildren.set(child, scratch);
    let head = '';
    let tail = '';
    let outputLength = 0;
    const postResultIdle = createBunPostResultIdleMonitor();
    const cap = chunk => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      outputLength += text.length;
      let remaining = text;
      const headRoom = 100_000 - head.length;
      if (headRoom > 0) {
        head += remaining.slice(0, headRoom);
        remaining = remaining.slice(headRoom);
      }
      if (remaining) tail = (tail + remaining).slice(-100_000);
      postResultIdle.noteOutput(text);
    };
    child.stdout.on('data', cap);
    child.stderr.on('data', cap);
    const output = () => {
      const omitted = Math.max(0, outputLength - head.length - tail.length);
      return head + (omitted > 0 ? `\n[runner] OUTPUT ELIDED: ${omitted} characters omitted; tail preserved\n` : '') + tail;
    };
    let wallKilled = false;
    let idleKilled = false;
    const wallLimit = bunBatchWallLimit(files.length, FILE_WALL_MS);
    const wall = setTimeout(() => { wallKilled = true; killTree(child, 'SIGKILL'); }, wallLimit);
    const idle = setInterval(() => {
      if (postResultIdle.timedOut(POST_RESULT_IDLE_MS)) {
        idleKilled = true;
        wallKilled = true;
        killTree(child, 'SIGKILL');
      }
    }, 5_000);
    idle.unref?.();
    let settled = false;
    const settle = (result, seconds = Math.max(0.001, (performance.now() - started) / 1000)) => {
      if (settled) return;
      settled = true;
      resolveResult({ ...result, ...(single ? { file: files[0] } : {}), seconds });
    };
    child.on('error', err => {
      clearTimeout(wall);
      clearInterval(idle);
      liveChildren.delete(child);
      removeScratch(scratch);
      settle({ ok: false, out: `failed to launch bun: ${err.message}` });
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      clearTimeout(wall);
      clearInterval(idle);
      liveChildren.delete(child);

      // Read private structured evidence before the scratch sweep removes it.
      // Aggregate stdout alone cannot prove that every batch file ran tests.
      let fileTimes;
      let evidenceError;
      if (code === 0 && !single) {
        try {
          parseBunBatchSummary(output(), files.length);
          fileTimes = parseBunBatchJunit(readFileSync(junitPath, 'utf8'), files);
        } catch (error) {
          evidenceError = error instanceof Error ? error.message : String(error);
        }
      }

      // Sweep leftovers BEFORE deleting their scratch/fence evidence. This is
      // identical for isolated and batched children, including normal close.
      reapScratchProcesses(scratch);
      killTree(child, 'SIGKILL');
      removeScratch(scratch);
      const seconds = Math.max(0.001, (performance.now() - started) / 1000);
      if (code !== 0) {
        const truncated = wallKilled
          ? `\n[runner] OUTPUT TRUNCATED: killed by the ${idleKilled
            ? `${POST_RESULT_IDLE_MS}ms post-result idle`
            : `${wallLimit}ms ${single ? 'per-file' : 'capped per-batch'} wall`}. `
            + 'Any failure count from this output is a LOWER BOUND — the run did not finish. '
            + `Re-run ${single ? 'this file' : 'these files'} alone (optionally with a smaller --timeout than ${TEST_TIMEOUT_MS}ms) `
            + 'to see the complete set.\n'
          : '';
        settle({ ok: false, out: output() + truncated, signal: signal ?? undefined }, seconds);
        return;
      }
      if (!single && evidenceError) {
        settle({
          ok: false,
          out: `${output()}\n[runner] invalid batch execution evidence: ${evidenceError}\n`
            + '[runner] falling back to one file per process; this green-looking exit is not trusted',
        }, seconds);
        return;
      }
      if (single) {
        // `bun test` exits 0 for a file that collected ZERO tests. Parse its own
        // summary and fail closed rather than confusing that with a pass.
        const out = output();
        const ran = [...out.matchAll(/^Ran (\d+) tests?(?: across (\d+) files?)?\./gm)]
          .filter(match => match[2] === undefined || Number(match[2]) === 1).at(-1);
        if (!ran) {
          settle({ ok: false, out: `${out}\n[runner] no "Ran N tests" summary — cannot confirm this file executed` }, seconds);
          return;
        }
        if (Number(ran[1]) === 0) {
          settle({ ok: false, out: `${out}\n[runner] collected 0 tests — a file that runs nothing must not report success` }, seconds);
          return;
        }
        settle({ ok: true, out }, seconds);
        return;
      }
      settle({
        ok: true,
        out: output(),
        fileSeconds: allocateBunBatchDurations(files, seconds, fileTimes),
      }, seconds);
    });
  });
}

/**
 * Emit the worker snapshot before the pool starts.
 *
 * Tests start src/worker.ts under Node hundreds of times, and tsx spends seconds
 * loading it each time. With the emitted worker ready up front, spawnNodeTsScript
 * runs that instead, and no test spends its own time budget on the compile.
 * A failed emit is not a verdict: the tests then run the source, as they do in a
 * small targeted run, and report the real error.
 */
async function precompileWorker() {
  const helper = './test/helpers/worker-module-snapshot.mjs';
  if (!existsSync(helper)) return;
  const { scratch, env } = mintFencedEnv();
  try {
    const probe = [
      `const { sharedWorkerSnapshot } = await import('${helper}');`,
      "const { resolveNodeExecutable } = await import('./test/helpers/ts-runner.ts');",
      'const { root } = sharedWorkerSnapshot(process.env.BOTMUX_TEST_WORKER_SNAPSHOT_DIR, process.cwd(), resolveNodeExecutable());',
      'process.stdout.write(root);',
    ].join('\n');
    const child = spawn('bun', ['-e', probe], { env, stdio: ['ignore', 'pipe', 'inherit'], detached: process.platform !== 'win32' });
    liveChildren.set(child, scratch);
    let root = '';
    child.stdout.on('data', chunk => { root += chunk; });
    const code = await new Promise((done, reject) => { child.on('error', reject); child.on('close', done); });
    liveChildren.delete(child);
    if (code === 0 && root) compiledWorker = join(root, 'dist', 'worker.js');
    else console.error(`[runner] worker precompile exited ${code}; worker tests run from source`);
  } finally {
    removeScratch(scratch);
  }
}

// A handful of targeted files costs less from source than the compile does.
if (runnable.length >= 32) await precompileWorker();

const queue = [...groups];
const failures = [];
const batchOnlyFailures = [];
let done = 0;
let nextProgress = 50;

function printFailure(res) {
  process.stdout.write(
    `\nFAIL ${res.file}${res.signal ? ` (killed: ${res.signal})` : ''}`
    + `${res.failureKind === 'batch-only' ? ' (batch-only; isolated retry passed)' : ''}\n${res.out}\n`,
  );
}

function checkpointResult(res) {
  const entry = {
    file: res.file, seconds: res.seconds, ok: res.ok,
    ...(res.signal ? { signal: res.signal } : {}),
    ...(res.failureKind ? { failureKind: res.failureKind } : {}),
  };
  timingReport.files.push(entry);
  checkpointTimings();
  done += 1;
  if (!res.ok) {
    failures.push(res);
    printFailure(res);
  }
  return entry;
}

/** @param {() => Promise<boolean>} [admit] an extra lane asks before every file it takes */
async function worker(admit) {
  for (;;) {
    if (admit && !(await admit())) return;
    const group = queue.shift();
    if (!group) return;
    const provisional = new Map();
    const outcome = await runBunGroup(group, {
      runBatch: runFiles,
      runOne: file => runFiles([file]),
      onBatchFailure: batch => {
        process.stdout.write(
          `\nBATCH FALLBACK: ${group.length} files failed together or lacked trustworthy execution evidence; `
          + `retrying one file per process.\n${batch.out}\n`,
        );
      },
      onRetryResult: res => {
        provisional.set(res.file, checkpointResult(res));
      },
    });
    if (outcome.batchOnlyFailure) batchOnlyFailures.push(group);
    for (const res of outcome.results) {
      const checkpointed = provisional.get(res.file);
      if (!checkpointed) {
        checkpointResult(res);
        continue;
      }
      const wasOk = checkpointed.ok;
      checkpointed.seconds = res.seconds;
      checkpointed.ok = res.ok;
      if (res.failureKind) checkpointed.failureKind = res.failureKind;
      if (wasOk !== res.ok) {
        // Isolated retries are checkpointed provisionally. A later all-pass
        // batch-only verdict updates those entries in place, never duplicates
        // them and never leaves the earlier green values in a complete report.
        checkpointTimings();
        if (wasOk && !res.ok) {
          failures.push(res);
          printFailure(res);
        }
      }
    }
    if (done >= nextProgress || done === runnable.length) {
      process.stdout.write(`… ${done}/${runnable.length} files, ${failures.length} failing\n`);
      while (nextProgress <= done) nextProgress += 50;
    }
  }
}

// `allSettled`, so one worker blowing up does not discard the verdicts the others
// already collected — but a rejected worker still FAILS the run. There is deliberately
// NO global `uncaughtException` net: it could not distinguish a scratch-cleanup hiccup
// from a bookkeeping bug, and swallowing the latter could let the process exit 0 with
// an incomplete result set — trading a loud crash for a silent false green. Scratch
// removal degrades locally (see removeScratch); everything else fails closed.
async function runLanes(lanes, extra) {
  const queued = () => queue.length > 0;
  const controller = createLaneController(extra);
  const baseSettled = Promise.allSettled(Array.from({ length: lanes }, () => worker()));
  const extraSettled = Promise.allSettled([
    ...Array.from({ length: extra.extraLanes }, (_, lane) => worker(() => controller.admit(lane, queued))),
    controller.watch(queued),
  ]);
  // A base worker returns normally only when the queue is empty. Once all of
  // them have settled, queued work therefore means they crashed; stop the
  // watcher and pending admissions instead of waiting for a queue that no base
  // worker remains to drain. Extra workers finish any file already in flight.
  const [base, extras] = await Promise.all([
    baseSettled.finally(() => controller.stop()),
    extraSettled,
  ]);
  if (extra.extraLanes > 0) process.stdout.write(`\nExtra lanes: at most ${controller.peak} of ${extra.extraLanes} open at once\n`);
  return [...base, ...extras];
}
const settled = await runLanes(concurrency, EXTRA_LANES);
const workerErrors = settled.filter(r => r.status === 'rejected').map(r => r.reason);

// Real Worker+tmux recovery must not overlap other process-spawning files on a
// saturated runner. Re-enter the SAME worker after every parallel group has
// settled: queue/checkpoint/failure/timing/fence semantics remain identical.
if (serialAfterGroups.length > 0) {
  process.stdout.write(`\nSerial-after phase: ${serialAfterGroups.length} file(s), one at a time`
    + `${SERIAL_AFTER_EXTRA_LANES.extraLanes > 0 ? `, up to ${1 + SERIAL_AFTER_EXTRA_LANES.extraLanes} while the machine is mostly idle` : ''}\n`);
  queue.push(...serialAfterGroups);
  const serialSettled = await runLanes(1, SERIAL_AFTER_EXTRA_LANES);
  workerErrors.push(...serialSettled.filter(r => r.status === 'rejected').map(r => r.reason));
}

if (failures.length > 0) {
  console.log('\nFailing files:');
  for (const f of failures) console.log(`  ${f.file}`);
}
if (batchOnlyFailures.length > 0) {
  console.error(`\n${BUN_BATCH_ONLY_FAILURE_MESSAGE}`);
  console.error(`Affected batch(es): ${batchOnlyFailures.map(group => group.join(', ')).join(' | ')}`);
}

// Completeness FIRST, then the summary. Printing "N/N files green" before checking
// these would count files that never ran: a worker crash after 2 of 9 files still
// showed a prominent `9/9 files green` with the INCOMPLETE notice below it — the
// exit code was right but the headline contradicted it, and a human or a log
// excerpt reads the headline.
const incomplete = workerErrors.length > 0 || done !== runnable.length;
timingReport.complete = !incomplete;
checkpointTimings();
if (incomplete) {
  console.error(
    `\nbun test: INCOMPLETE — ${done}/${runnable.length} files ran`
    + `, ${done - failures.length} of those green, ${failures.length} failing`,
  );
  for (const err of workerErrors) console.error(`  worker crashed: ${err?.stack ?? err}`);
  if (workerErrors.length === 0) {
    console.error('  no worker crashed, yet files are missing — results cannot be trusted');
  }
  exitCleanly(1);
}

// The fence invariant, checked BEFORE the green summary for the same reason as
// completeness: a headline nobody can contradict is worse than a loud failure.
//
// The canary home starts EMPTY and only this script's own bun spawns could write to
// it, so any entry at all means a spawn inherited the runner's env instead of
// `mintFencedEnv()`. No recursion needed, no live-home noise, no dependence on
// whether the machine has used Bun before.
if (canaryHome) {
  const leaked = canaryEntries();
  removeScratch(canaryHome);
  if (leaked.length > 0) {
    console.error(
      `\nbun test SELF-CHECK FAILED: a bun spawn escaped the home fence and wrote `
      + `${leaked.join(', ')} into the canary home.`,
    );
    console.error(
      '  Every `bun` this script spawns must take its env from mintFencedEnv() — Bun '
      + 'touches its user-level caches before any preload runs, so only the spawn env '
      + 'can prevent this. On a real run that write lands in the developer\'s home.',
    );
    process.exit(1);
  }
  console.log('bun test SELF-CHECK: every bun spawn stayed inside its fence ✓');
}

console.log(`\nbun test: ${runnable.length - failures.length}/${runnable.length} files green, ${failures.length} failing`);
if (failures.length > 0) process.exit(1);
