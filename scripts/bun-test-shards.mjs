import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { loadShardTimings, planShards } from './duration-shards.mjs';

// The TypeScript compiler API is needed only by the AST batch classifier. It is
// loaded lazily (via CJS require from this module's URL) so that dependency-free
// consumers of this module keep working without node_modules: the CI timing-merge
// gate runs `node scripts/merge-bun-test-timings.mjs` on a checkout with
// setup-node but NO package install, and that script only uses bunSuiteHash /
// writeBunTimingReport. A top-level `import ts from 'typescript'` made that
// aggregator fail with ERR_MODULE_NOT_FOUND (run 46863088367, job 143459883988).
// Classification itself runs in the bun shard jobs and under vitest, where the
// frozen install provides typescript.
const requireFromHere = createRequire(import.meta.url);
let typescriptModule;
function loadTypeScript() {
  return (typescriptModule ??= requireFromHere('typescript'));
}

export const BUN_SHARD_TIMINGS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'bun-shard-timings.json');

const EXCLUDED_TEST_DIRS = new Set(['e2e-browser', 'node_modules', 'helpers', 'fixtures', '__snapshots__']);

/**
 * Mirror vitest's unit include/exclude exactly: recursive test/spec TypeScript
 * files, minus browser-e2e and explicit e2e files. The runner and the Vitest-only
 * allowlist guard both use this collector so a new nested directory cannot be
 * visible to one and invisible to the other.
 */
export function collectBunTestFiles(dir = 'test') {
  const found = [];
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDED_TEST_DIRS.has(entry.name)) continue;
        walk(full);
      } else if (/\.(test|spec)\.ts$/.test(entry.name) && !entry.name.endsWith('.e2e.ts')) {
        found.push(full);
      }
    }
  };
  walk(dir);
  return found.map(file => file.split(sep).join('/')).sort();
}

/** Per-case results do not prove the file's remaining tests have finished. */
export function createBunPostResultIdleMonitor(now = Date.now) {
  let lastOutputAt = now();
  let summarySeen = false;
  let tail = '\n';
  return {
    noteOutput(text) {
      lastOutputAt = now();
      if (summarySeen) return;
      const buffered = tail + text;
      summarySeen = /\nRan \d+ tests? across \d+ files?\./.test(buffered);
      tail = buffered.slice(-128);
    },
    timedOut(idleMs) {
      return summarySeen && now() - lastOutputAt >= idleMs;
    },
  };
}

/** Runner flags must never reach `bun test`, whose sharding semantics differ. */
export function parseBunRunnerArgs(argv) {
  const options = { selfCheck: false, shard: undefined, timingsOutput: undefined, filesFrom: undefined, extraArgs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--self-check') {
      options.selfCheck = true;
      continue;
    }
    const flag = ['--shard', '--timings-output', '--files-from'].find(name => arg === name || arg.startsWith(`${name}=`));
    if (!flag) {
      options.extraArgs.push(arg);
      continue;
    }
    const value = arg === flag ? argv[++i] : arg.slice(flag.length + 1);
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    if (flag === '--timings-output') {
      if (options.timingsOutput) throw new Error('duplicate --timings-output');
      options.timingsOutput = value;
    } else if (flag === '--files-from') {
      if (options.filesFrom) throw new Error('duplicate --files-from');
      options.filesFrom = value;
    } else {
      if (options.shard) throw new Error('duplicate --shard');
      const match = /^(\d+)\/(\d+)$/.exec(value);
      const index = Number(match?.[1]);
      const count = Number(match?.[2]);
      if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || count < 1 || index > count) {
        throw new Error(`invalid shard ${value}; expected index/count with 1 <= index <= count`);
      }
      options.shard = { index, count };
    }
  }
  if (options.selfCheck && (options.shard || options.timingsOutput || options.filesFrom)) {
    throw new Error('--self-check cannot produce suite timings, select a shard, or use --files-from');
  }
  if (options.filesFrom && (options.shard || options.timingsOutput)) {
    throw new Error('--files-from cannot be combined with --shard or --timings-output');
  }
  return options;
}

/**
 * Filter a requested list of repo-relative test paths against the current
 * runnable set (preserving deterministic sorted order and reporting skipped entries).
 */
export function selectBunTargetFiles(allRunnable, requestedFiles) {
  const runnableSet = new Set(allRunnable);
  const selected = [];
  const skipped = [];
  const seen = new Set();
  for (const raw of requestedFiles) {
    const normalized = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized || normalized.startsWith('#') || seen.has(normalized)) continue;
    seen.add(normalized);
    if (runnableSet.has(normalized)) {
      selected.push(normalized);
    } else {
      skipped.push(normalized);
    }
  }
  selected.sort();
  skipped.sort();
  return { selected, skipped };
}

/**
 * Additional files that must retain a process boundary even when their source
 * does not expose a recognisable global mutation. Keep this list small and add a
 * reason beside every entry; the batch runner fails closed when it discovers a
 * batch-only failure, rather than silently treating isolated retries as green.
 */
export const BUN_ISOLATED_FILES = new Set([
  // Leaves module/store state behind that breaks schedule-precondition-config's
  // runtime rootMessageId binding cases when they follow it in one Bun process
  // (5 failures; each file is green alone). Reproduced locally with only these
  // two files: `bun test test/workflow-gate-actor-authority.test.ts
  // test/schedule-precondition-config.test.ts`; CI run 48132226423 shard 3
  // batch-only failure, isolated retries passed.
  'test/workflow-gate-actor-authority.test.ts',
  // IPC capability/HMAC aperture assertions depend on process-global auth
  // state; a sibling in the shared batch mutates it (CI run 46794515062
  // shard 1 + local repro: 200→403 and 4→0 in-batch, green in isolation).
  'test/vc-meeting-summary-share-ipc.test.ts',
  // Assistant-mode sandbox proof/session isolation spawns real CLI/daemon
  // processes and needs clean per-process proof state (batch-only in CI
  // shard 1; the cross-session borrow assertion fails only in the batch).
  'test/assistant-cli-session-lookup.test.ts',
  // Launches the full dist/cli.js bundle three times for supervisor spawn
  // settlement; shared-batch CPU/startup contention made the first child exceed
  // its spawnSync timeout in CI run 52184642930 shard 1, while isolated retry
  // passed. Keep the real-CLI suite outside a 50-file Bun batch.
  'test/fleet-cli-spawn-settlement.test.ts',
  // v2 plugin + v1 CLI turn-idle version skew spawns real plugin/CLI
  // processes with lifecycle/afterEach ordering disturbed by batch siblings.
  'test/turn-idle-version-skew.test.ts',
  // Redirect whitelist recovery budget/timing test shares process-global
  // timer/state with batch siblings (R6 run 46811323529 shard 1 batch-only).
  'test/setup-redirect-recovery.test.ts',
  // Media relay/outbox serialization spawns relay/media processes and stages
  // bytes via shared outbox state; the --images/--files assertion fails only
  // in the shared batch (R6 shard 1).
  'test/sandbox-relay-media.test.ts',
  // Riff host boundary tests drive the real card-patch CLI / host send path
  // and a host-tools IPC endpoint (ECONNREFUSED / session-count drift under
  // batch co-process interference; R6 shard 2).
  'test/riff-host-tools.test.ts',
  // Nested receiver lifecycle + archive/afterAll proof must run in its own
  // process. CI run 47057778506 shard 2 failed in a shared batch, then passed
  // alone; increasing nested spawn timeouts would not remove that interference.
  'test/execution-capacity-birth-fixture-hygiene.test.ts',
  // Real native lease drivers keep module/store state and owned process groups;
  // durable-wait setup timed out only in the same shared batch, isolated retries pass.
  'test/guard-adequacy-224a.test.ts',
  // Managed-spawn process-tree cleanup spawns a detached installer whose PID
  // is read from a marker file; under shared-batch co-process interference a
  // sibling's leaked child_process/fs mock makes the marker read back 0
  // (expected > 1 at test/dashboard-managed-spawn-process-tree.test.ts:35;
  // CI run 47078598379 shard 1 batch-only, isolated retry passed).
  'test/dashboard-managed-spawn-process-tree.test.ts',
  // config.session.dataDir writes map onto process-global SESSION_DATA_DIR.
  // In a shared Bun batch the next fs-mocking file then sees this test's removed
  // temp root and its data-dir fence rejects before running (PR #5800 CI shard
  // 12; all 22 affected files passed alone). Keep the writer in its own process.
  'test/fork-init-attempt-watermark.test.ts',
  // Dispatch binding continuation drives the real `botmux dispatch` CLI in
  // spawned Bun/Node children against per-case loopback stand-in servers on
  // fixed ports and resolves the caller session through the pid-marker
  // ancestor walk. In a shared `bun test` batch the recorded request log
  // picked up phantom root-path requests and the apply assertion failed
  // batch-only; every one-file-per-process retry passed. Keep its process
  // boundary like the other real-CLI subprocess suites above.
  'test/dispatch-continue-binding-cli.test.ts',
  // Root-help/send argv suites spawn many real CLI processes with held-open
  // socket stdin. In the 2026-12-05 scoped-token five-file batch, the bad --as
  // case hit the 180s timeout only alongside token-store siblings; every file
  // passed its isolated retry. Keep the process-spawn suite out of shared batches.
  'test/cli-root-help.test.ts',
  // Spawns 14+ real qoder-runner processes with nested ACP subprocesses,
  // loopback Ask HTTP servers, and 8 MiB stdin framing under tight turn-budget
  // and OSC 7501/777 timing checks; 50-file Bun batch contention caused
  // waitFor timeouts and stdout framing flakes in shard 1/3 while isolated runs
  // passed (#4654). Keep its process boundary like the other real-CLI suites.
  'test/qoder-runner.test.ts',
  // Spawns multiple real atomcode-runner processes with nested ACP subprocesses,
  // SIGHUP/EPIPE teardown, 6.5s lease-close timeout recovery, and OSC 7501/777
  // framing assertions; keep its process boundary like test/qoder-runner.test.ts (#4714).
  'test/atomcode-runner.test.ts',
  // Drives a 3-process chain (worker -> atomcode-runner -> fake-atomcode-acp)
  // asserting OSC 7501 fast idle latency and bounded recovery timing; explicitly
  // pin it out of shared batches alongside the other real-CLI process suites.
  'test/worker-atomcode-program-status.integration.test.ts',
  // The partition guard parses and scans every unit-test source. In CI job
  // 146982765016 a 50-file batch doubled its CPU contention and pushed the real
  // selector scan past the 30s per-test budget; all 50 isolated retries passed.
  // Keep this whole-repo computation out of shared batches (the scan itself is
  // now shared between its two cases rather than repeated).
  'test/vitest-only-allowlist.test.ts',
  // Drives the schedule store/scheduler/authority singletons through
  // process-global `config.session.dataDir` + `setScheduleScope(APP_ID)` +
  // `setScheduleAuthorityStore(...)`, and reopens/closes the SQLite authority
  // mid-file against fresh temp data dirs. In CI run 48115696583 shard 1
  // (job 147661572035) its five `runtime rootMessageId binding …` cases
  // returned `{ ok: false, error: "not_found" }` only inside the exact
  // 50-file batch (co-batched with workflow-gate-actor-authority and
  // message-listener-silent, which mutate the same dataDir/scope/authority
  // globals); the whole batch's isolated one-file-per-process retries were
  // all green and a faithful local replay of the same ordered 50-file batch
  // (bun 1.4.4, 590 tests) stayed green — the interaction is
  // process-state/timing dependent and the batch runner cannot attribute it
  // to a single sibling. Keep the file's process boundary like the other
  // global-singleton suites; the Vitest leg already forks a worker per file.
  'test/schedule-precondition-config.test.ts',
  // The "exposes a configured local service on loopback ..." case starts the
  // real local-service bridge with attestProcessPeer:true, so the request path
  // runs the production whole-host /proc socket-owner scan with the default
  // PEER_SCAN_BUDGET_MS=5000 (the bridge has no procRoot/tuning seam). In the
  // 50-file shared Bun process (many open FDs + event-loop contention) the
  // scan crossed the budget and fail-closed with 403
  // botmux_protected_loopback_forbidden after 5819 ms; isolated one-file
  // retries passed. CI run 49009546649 shard 2/3 (job 150757314667,
  // master 815e24d0bd) failed the single case and the runner marked all 50
  // batch files BATCH-ONLY FAILURE. Keep its real-host process attestation in
  // its own process like the other whole-host/process-bound suites; do NOT
  // raise PEER_SCAN_BUDGET_MS to hide the contention (that weakens the
  // event-loop protection). The linux namespace companion
  // protected-provider-loopback-linux.test.ts is describe.skipIf-gated behind
  // BOTMUX_PROTECTED_LOOPBACK_INTEGRATION=1 and collects no real scan in the
  // regular bun shard, so it intentionally stays out of this list.
  'test/protected-provider-loopback.test.ts',
  // Mutates the process-global `config.session.dataDir`, whose setter maps the
  // write onto `process.env.SESSION_DATA_DIR` (src/config.ts). In a shared
  // Bun batch the mkdtemp `duty-turn-lifecycle-*` value is visible to sibling
  // fs-mocking files' import-time data-dir fence check, so a later file throws
  // "refusing to run: data-dir fence not active". CI run 49920053283 shard
  // 9/12 failed this way on both attempt 1 (job 153855943015) and the #339
  // rerun (job 153866683498), naming the leaked duty-turn dir in
  // SESSION_DATA_DIR; the file passes one-file-per-process. Keep its process
  // boundary like the other global-config singleton suites.
  'test/duty-turn-lifecycle.test.ts',
  // Writes the process-global platform binding at `~/.botmux/platform.json`
  // (src/platform/binding.ts PLATFORM_BINDING_PATH, HOME-shared within a Bun
  // batch fence) via setPrimaryPlatformBinding/upsertPlatformBinding. In the
  // shared 50-file batch its bind/clear window races sibling
  // platform-team-store tests, whose listPlatformTeams defaults the owner to
  // currentPrimaryOwner() and filters the ownerless snapshot out (rev still
  // reads with an explicit undefined owner, so the failure is teams length 0).
  // CI run 49920053283 shard 2/12 failed batch-only on both attempt 1 (job
  // 153855943012) and the #339 rerun (job 153866683432); the file passes
  // one-file-per-process. It is the only binding writer in that batch.
  'test/platform-team-owner.test.ts',
  // clearPlatformBinding leaves a revision tombstone in the shared HOME.
  // Repro on master: bun test --randomize --seed 3 test/platform-multi-binding.test.ts
  // test/team-bot-directory.test.ts (3 missing-roster failures, seed 1 passes).
  // Isolate the writer, as above. CI 49999402406 shard 6 and 50003044393 shard 3.
  'test/platform-multi-binding.test.ts',
  // Real `dist/cli.js` spawnSync per case (start/restart with a missing secret
  // path); the only file in this wave that loads the whole compiled CLI graph
  // in a child process. It exposes no recognised mock/global mutation, so the
  // AST classifier otherwise batches it with ~50 siblings; the blocking spawn
  // starves co-batched tests and the 15s spawn timeout is hit on a saturated
  // slot (empty stdout/stderr, ETIMEDOUT). Evidence: #6119 run 51551952223
  // bun-test 7/12 job 159325908889 (22-27s, identical signature on baseline
  // master run 51549655480); #6134 run 51565285767 attempt 1 job 159402754025
  // (7/12, batch-only: start/restart 19.5/20.0s; 7 sibling files isolated-green);
  // run 51640467708 job 159634253041 (7/12, isolated retry still 20.5/19.2s).
  // The spawn timeout itself is now load-aware with one timeout-only retry;
  // the process boundary prevents the shared batch from being poisoned.
  'test/companion-cli-dist.test.ts',
  // Spawns the multi-process capacity-settlement chain (stage -> real
  // workflow/pool -> worker, real SQLite, 18 cases, ~39s recorded). No mock
  // syntax, so it was batchable; a child's exitCode was read before its close
  // event on a loaded slot (null vs expected 0) and the same process tree
  // contends with batch siblings. Evidence: #6146 run 51625569713 bun-test 1/12
  // job 159571852706 (mismatched-persisted-owner, exitCode null; #5809 family).
  // The stage harness now awaits child exit before recording facts.
  'test/execution-capacity-settlement.test.ts',
  // Real loopback HTTP broker + policy-switch/body-arrival race assertions
  // (~50s recorded) with no AST-visible mutation, so it ran in a shared batch.
  // Evidence: #6134 run 51565285767 attempt 1 job 159402753998 (1/12,
  // "rejects a configuration replacement while an HTTP body is still
  // arriving"); same HTTP-race family as #6042.
  'test/bytedcli-broker-acceptance.test.ts',
  // Two real eval child processes competing on one TakeoverQueueStore SQLite
  // file (82 enqueues, capacity/dedupe counts). No mock/global mutation, so it
  // was batchable; under saturation the children hit SQLITE_BUSY at the
  // busy_timeout/journal_mode pragma and exited 1 (Expected 0 / Received 1).
  // Evidence: #6134 run 51570919813 bun-test 2/12 job 159421145416 (9.3s,
  // SQLITE_BUSY at takeover-queue-store.ts:146).
  'test/takeover-queue-store.test.ts',
]);

const GLOBAL_ROOTS = new Set([
  'globalThis', 'global', 'process', 'Bun', 'Date', 'Math', 'console',
  'window', 'document', 'navigator', 'location', 'fetch', 'crypto',
  'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval',
  'clearImmediate', 'queueMicrotask',
]);
const MUTATING_CALL_NAMES = new Set([
  // Module mocks and spies can outlive the file that installed them. Restricting
  // this to vi.spyOn would miss aliases and other test runners; any object's
  // same-named call is therefore conservatively treated as stateful.
  'mock', 'doMock', 'unmock', 'doUnmock', 'resetModules', 'spyOn',
  'useFakeTimers', 'setSystemTime', 'stubGlobal', 'stubEnv',
  'unstubAllGlobals', 'unstubAllEnvs', 'eval',
]);
const PROCESS_MUTATING_CALLS = new Set([
  'chdir', 'umask', 'setuid', 'setgid', 'seteuid', 'setegid',
  'setUncaughtExceptionCaptureCallback', 'on', 'once', 'addListener',
  'prependListener', 'prependOnceListener',
]);
// Production entry points that mutate the PROCESS-GLOBAL platform binding
// store anchored at ~/.botmux/platform.json + the monotonic
// platform-binding-revision tombstone (paths are computed from homedir() at
// module load, so every co-batched file in the shared fenced HOME observes the
// result). A writer's cleanup deliberately keeps the revision tombstone, which
// makes platform-team-store treat ownerless legacy snapshots in unrelated
// sibling tests as explicitly unbound (issue #5471: platform-multi-binding
// + team-bot-directory failed only inside one 38-file Bun batch). These calls
// are real filesystem mutations with no mock/spy syntax, so the generic
// MUTATING_CALL_NAMES rule cannot see them; name them explicitly. As with the
// other conservative rules, a same-named local method only costs a process
// boundary — it can never launder a failure into a false green.
const GLOBAL_BINDING_MUTATOR_NAMES = new Set([
  'clearPlatformBinding',
  'removePlatformBinding',
  'unbindPlatformAtomic',
  'writePlatformBinding',
  'upsertPlatformBinding',
  'setPrimaryPlatformBinding',
  'setPlatformTeams',
]);
const GLOBAL_OBJECT_MUTATORS = new Set(['assign', 'defineProperty', 'defineProperties', 'set']);

function unwrapExpression(node) {
  const ts = loadTypeScript();
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)
    || ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current)
    || ts.isSatisfiesExpression(current)) current = current.expression;
  return current;
}

/** Return a stable property path without matching comments or string contents. */
function accessPath(node) {
  const ts = loadTypeScript();
  const expression = unwrapExpression(node);
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) {
    const parent = accessPath(expression.expression);
    return parent ? `${parent}.${expression.name.text}` : undefined;
  }
  if (ts.isElementAccessExpression(expression)) {
    const parent = accessPath(expression.expression);
    if (!parent) return undefined;
    // Computed keys still mutate the same root (notably process.env[KEY]).
    // Preserve literal keys for call matching; use a wildcard otherwise so root
    // extraction remains available to assignment/delete classification.
    return ts.isStringLiteralLike(expression.argumentExpression)
      ? `${parent}.${expression.argumentExpression.text}`
      : `${parent}.*`;
  }
  return undefined;
}

function rootOf(path) {
  return path?.split('.', 1)[0];
}

/**
 * Conservative batch eligibility. This is deliberately an AST walk, not a
 * regular expression: classifier tests carry examples as strings, and comments
 * describing vi.mock or process.chdir must not change which files execute.
 * Unknown syntax is left to Bun itself; recognised process/global mutations
 * always choose the pre-existing one-file-per-process path.
 */
export function classifyBunTestFile(file, source, isolatedFiles = BUN_ISOLATED_FILES) {
  const reasons = [];
  if (/\.integration\.(?:test|spec)\.ts$/.test(file)) reasons.push('integration filename');
  if (isolatedFiles.has(file)) reasons.push('BUN_ISOLATED_FILES');

  const ts = loadTypeScript();
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const calls = new Set();
  let globalWrite = false;
  let sessionDataDirWrite = false;
  let importsWorkerHarness = false;
  const visit = node => {
    // The worker-function harness spawns real workers/daemons and holds
    // module-level seam state; co-batching its consumers shares that module
    // graph and produced random "diagnoseBackendSubmitFailure is undefined"
    // corruption that polluted sibling tests (CI run 46824500105). Every
    // consumer therefore keeps its own process boundary.
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text.includes('worker-function-harness')) {
      importsWorkerHarness = true;
    }
    if (ts.isCallExpression(node)) {
      const path = accessPath(node.expression);
      const parts = path?.split('.') ?? [];
      const name = parts.at(-1);
      if (path && (MUTATING_CALL_NAMES.has(name)
        || GLOBAL_BINDING_MUTATOR_NAMES.has(name)
        || path.endsWith('mock.module') || path === 'expect.extend'
        || (rootOf(path) === 'process' && PROCESS_MUTATING_CALLS.has(name)))) {
        calls.add(`${path}()`);
      }
      if ((path === 'Object.assign' || path === 'Object.defineProperty'
        || path === 'Object.defineProperties' || path === 'Reflect.set')
        && GLOBAL_OBJECT_MUTATORS.has(name) && node.arguments.length > 0
        && GLOBAL_ROOTS.has(rootOf(accessPath(node.arguments[0])))) {
        globalWrite = true;
      }
    }
    if (ts.isBinaryExpression(node)
      && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const assignedPath = accessPath(node.left);
      if (GLOBAL_ROOTS.has(rootOf(assignedPath))) {
        globalWrite = true;
      }
      // `config.session.dataDir = dir` maps through its setter onto the
      // process-global SESSION_DATA_DIR (src/config.ts), and the write is
      // invisible to the GLOBAL_ROOTS rule because the root identifier is
      // `config`. Under `bun test` every file shares one process and the
      // data-dir helper's per-file capture is process-global, so a writer's
      // mkdtemp sibling stays visible to a later file's import-time
      // require-fenced-data-dir check ("refusing to run: data-dir fence not
      // active", CI run 52083044599 shard 3/12). Any `<root>.session.dataDir`
      // assignment is treated conservatively — including `(config.session as
      // any).dataDir`, bracket access and import aliases — because the cost of
      // a false positive is only one extra process boundary, never a false
      // green. Plain fixture fields such as `state.dataDir` do not match.
      if (assignedPath && /(^|\.)session\.dataDir$/.test(assignedPath)) {
        sessionDataDirWrite = true;
      }
    }
    if (ts.isDeleteExpression(node) && GLOBAL_ROOTS.has(rootOf(accessPath(node.expression)))) {
      globalWrite = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  reasons.push(...[...calls].sort().map(call => `stateful call ${call}`));
  if (globalWrite) reasons.push('global/process write');
  if (sessionDataDirWrite) reasons.push('config.session.dataDir write maps to process-global SESSION_DATA_DIR');
  if (importsWorkerHarness) reasons.push('imports worker-function-harness (process-spawning harness needs its own process)');
  return { file, batchable: reasons.length === 0, reasons };
}

export function partitionBunTestFiles(files, readSource = file => readFileSync(file, 'utf8')) {
  const examined = files.map(file => classifyBunTestFile(file, readSource(file)));
  return {
    examined,
    batchable: examined.filter(result => result.batchable).map(result => result.file),
    isolated: examined.filter(result => !result.batchable).map(result => result.file),
  };
}

/**
 * Compare the REAL content-deferred set (files the Bun leg cannot execute,
 * produced by the bun-leg-selectors source scan) with the checked-in
 * Vitest-only allowlist. The two must be exactly equal: the allowlist is the
 * contract for the allowlist-only Vitest leg, so every deferred file must be
 * listed and every listed file must still be deferred.
 *
 * This lives in the runner's selection path so the invariant is enforced by
 * the Bun runner itself — it cannot be bypassed when the guard suite file
 * `test/vitest-only-allowlist.test.ts` is deleted OR itself becomes deferred
 * (e.g. a future edit adds a `vi.doMock` call to the guard).
 *
 * @param {readonly string[]} deferredPaths paths the selector flagged deferred
 * @param {readonly string[]} allowlistPaths contents of test/vitest-only-allowlist.json
 * @returns {{ extraDeferred: string[], missingDeferred: string[], duplicateAllowlist: string[] }}
 */
export function diffDeferredAllowlist(deferredPaths, allowlistPaths) {
  const deferred = new Set(deferredPaths);
  const allowlist = Array.isArray(allowlistPaths) ? [...allowlistPaths] : [];
  const seen = new Set();
  const duplicateAllowlist = [];
  for (const path of allowlist) {
    if (seen.has(path)) duplicateAllowlist.push(path);
    seen.add(path);
  }
  const allowSet = new Set(allowlist);
  const extraDeferred = [...deferred].filter((file) => !allowSet.has(file)).sort();
  const missingDeferred = allowlist.filter((file) => !deferred.has(file)).sort();
  return { extraDeferred, missingDeferred, duplicateAllowlist };
}

/** Bootstrap with Node estimates until a complete Bun run supplies its own table. */
export function loadBunShardTimings() {
  return existsSync(BUN_SHARD_TIMINGS_PATH) ? loadShardTimings(BUN_SHARD_TIMINGS_PATH) : loadShardTimings();
}

/** @param {{ serialAfterFiles?: ReadonlySet<string>; parallelism?: number }} [options] */
export function selectBunShard(files, shard, timings = loadBunShardTimings(), options = {}) {
  if (!shard) return [...files];
  const { index, count } = shard;
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || count < 1 || index > count) {
    throw new Error(`invalid shard ${index}/${count}`);
  }
  // planShards keeps the heaviest files first within each slice, too.
  return planShards(files, timings, count, options)[index - 1].files;
}

export function bunSuiteHash(files) {
  return createHash('sha256').update(JSON.stringify([...files].sort())).digest('hex');
}

/** A killed job leaves a readable, explicitly incomplete checkpoint for upload. */
export function writeBunTimingReport(path, report) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`);
  renameSync(temporary, path);
}
