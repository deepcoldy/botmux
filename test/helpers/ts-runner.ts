/**
 * Runtime-aware child-process spawn for TESTS.
 *
 * WHY: 42 test files hardcoded `spawn(process.execPath, ['--import', 'tsx',
 * <script>, …])`. That is a NODE-ONLY invocation: under Bun `process.execPath`
 * is the bun binary and `bun --import tsx` is not a valid form, so every one of
 * those children fails to start. Since dev/CI now run under Bun as well, the
 * spawn shape has to be resolved from the runtime instead of assumed.
 *
 * The contract (both verified by running them, not assumed):
 *   • Node: `node --import tsx script.ts args…`  (tsx transpiles TypeScript)
 *   • Bun:  `bun script.ts args…`                (native TS, no loader flag)
 * Both put the script and its args in the same argv positions and produce the
 * same stdout, so a caller only has to swap the command+prefix — which is all
 * this module does.
 *
 * Inline evaluation differs the same way:
 *   • Node: `node --input-type=module -e <src>`
 *   • Bun:  `bun -e <src>`
 *
 * This mirrors `src/core/self-spawn.ts`, which solved the identical problem for
 * production spawns. Kept as a separate test helper because the production one
 * resolves *botmux entry modules* by name (and re-execs a compiled binary via
 * hidden `__subcommand` tokens), whereas tests spawn arbitrary script paths and
 * inline snippets.
 *
 * `stdio` and every other SpawnOptions field are passed through untouched — some
 * tests rely on an `'ipc'` slot, and Node-IPC parity under Bun's
 * `spawn(execPath, …, {stdio:[…,'ipc']})` is exactly what self-spawn.ts verified.
 */

import { spawn, spawnSync, type ChildProcess, type SpawnOptions, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

/** PATH can contain a DIRECTORY named `node` (mise/n layout). Directories are
 *  X_OK on Unix ("searchable"), so accessSync alone would return them and
 *  posix_spawn then dies with EACCES. */
function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** True when the current test process is running under Bun rather than Node. */
export function isBunRuntime(): boolean {
  // @ts-ignore — the Bun global is absent under Node/tsc.
  return typeof Bun !== 'undefined';
}

/**
 * Command + leading args that run a TypeScript/JavaScript FILE as a child of the
 * current runtime. Callers append the script path and its arguments.
 *
 * Node yields `['--import','tsx']`; Bun yields `[]`.
 */
export function tsRunnerPrefix(): { command: string; prefixArgs: string[] } {
  return isBunRuntime()
    ? { command: process.execPath, prefixArgs: [] }
    : { command: process.execPath, prefixArgs: ['--import', 'tsx'] };
}

/**
 * Command + args that evaluate an inline ES-module source string.
 *
 * Node needs `--input-type=module` for `-e` to be treated as ESM; Bun does not.
 *
 * ⚠️ IMPORTANT — this alone is only enough for a SELF-CONTAINED snippet (one that
 * imports nothing from this repo, or only Node built-ins). If the snippet imports
 * a repo module through a `.js` specifier that is really a `.ts` file on disk
 * (the convention across `src/`), Node still needs the tsx loader: verified that
 * `node --input-type=module -e "import … from './src/core/data-dir.js'"` dies with
 * `ERR_MODULE_NOT_FOUND`, and adding `--import tsx` fixes it. Bun resolves it
 * natively either way.
 *
 * For that case combine both helpers — take the loader prefix AND the eval args:
 *
 *   const { command, prefixArgs } = tsRunnerPrefix();
 *   const { args } = tsEvalArgs(src);
 *   spawn(command, [...prefixArgs, ...args], opts);
 */
export function tsEvalArgs(source: string): { command: string; args: string[] } {
  return isBunRuntime()
    ? { command: process.execPath, args: ['-e', source] }
    : { command: process.execPath, args: ['--input-type=module', '-e', source] };
}

/** Where compiled output is kept; scripts/run-bun-tests.mjs points them at one directory per run. */
const COMPILE_CACHE_VARIABLES = ['BUN_RUNTIME_TRANSPILER_CACHE_PATH', 'NODE_COMPILE_CACHE'] as const;

/**
 * Hand the run's compile cache to a child whose test composed its environment by hand.
 *
 * Such an environment usually carries a fresh HOME and nothing else of the parent's.
 * Bun then starts an empty transpiler cache inside that HOME, so every CLI a test
 * launches transpiles all of src again — more CPU than the CLI itself takes. The
 * caches are keyed by source content and hold no test state. A value the test set
 * itself wins, and outside a run that provides a cache nothing is added.
 */
export function withRunCompileCache<T extends { env?: NodeJS.ProcessEnv }>(options: T): T {
  const { env } = options;
  if (!env) return options; // inherits the parent's environment, caches included
  const missing = COMPILE_CACHE_VARIABLES.filter(name => process.env[name] && !(name in env));
  if (missing.length === 0) return options;
  return { ...options, env: { ...env, ...Object.fromEntries(missing.map(name => [name, process.env[name]])) } };
}

const targetAckAttached = new WeakSet<ChildProcess>();

type TestSpawnOptions = SpawnOptions & { autoAcknowledgePersistentTarget?: boolean };

/** Attach the test-parent ACK exactly once for a real worker child. Ordinary
 * worker fixtures have no daemon/SQLite parent; durability failure paths have
 * dedicated suites that control the child directly or opt out below. */
export function attachTargetPersistenceAck(child: ChildProcess): void {
  if (targetAckAttached.has(child)) return;
  targetAckAttached.add(child);
  child.on('message', raw => {
    const message = raw as { type?: string; persistId?: unknown };
    if (message.type !== 'persistent_backend_target' || typeof message.persistId !== 'string') return;
    try {
      if (child.connected) child.send({ type: 'persistent_backend_target_ack', persistId: message.persistId }, () => {});
    } catch { /* the child may disconnect between the event and ACK */ }
  });
}

function attachTargetAckByDefault(child: ChildProcess, enabled: boolean): void {
  // A fixture may import worker.ts through a generated bootstrap whose filename
  // is not worker.ts. The listener is inert for every non-worker child, so keying
  // this off a filename only created a second, unnecessary way to miss the ACK.
  if (enabled) attachTargetPersistenceAck(child);
}

/**
 * Spawn a TS/JS script file under the current runtime.
 *
 * Replaces `spawn(process.execPath, ['--import','tsx', script, ...args], opts)`.
 */
export function spawnTsScript(
  script: string,
  args: readonly string[] = [],
  options: TestSpawnOptions = {},
): ChildProcess {
  const { autoAcknowledgePersistentTarget = true, ...spawnOptions } = options;
  const { command, prefixArgs } = tsRunnerPrefix();
  const child = spawn(command, [...prefixArgs, script, ...args], withRunCompileCache(spawnOptions));
  attachTargetAckByDefault(child, autoAcknowledgePersistentTarget);
  return child;
}

/** Synchronous variant of {@link spawnTsScript}. */
export function spawnSyncTsScript(
  script: string,
  args: readonly string[] = [],
  options: SpawnSyncOptions = {},
): SpawnSyncReturns<string | Buffer> {
  const { command, prefixArgs } = tsRunnerPrefix();
  return spawnSync(command, [...prefixArgs, script, ...args], withRunCompileCache(options));
}

/** Spawn an inline ES-module snippet under the current runtime.
 *
 *  Only for SELF-CONTAINED snippets (no repo imports) — see the warning on
 *  {@link tsEvalArgs}. Use {@link spawnTsEvalWithRepoImports} when the snippet
 *  imports repo modules via `.js` specifiers. */
export function spawnTsEval(source: string, options: SpawnOptions = {}): ChildProcess {
  const { command, args } = tsEvalArgs(source);
  return spawn(command, args, options);
}

/** Synchronous variant of {@link spawnTsEval} (self-contained snippets only). */
export function spawnSyncTsEval(
  source: string,
  options: SpawnSyncOptions = {},
): SpawnSyncReturns<string | Buffer> {
  const { command, args } = tsEvalArgs(source);
  return spawnSync(command, args, options);
}

/**
 * Spawn an inline snippet that DOES import repo modules (via `.js` specifiers
 * that resolve to `.ts` on disk). Adds the loader prefix Node needs on top of
 * the eval args; a no-op extra on Bun, which resolves TypeScript natively.
 */
export function spawnTsEvalWithRepoImports(source: string, options: SpawnOptions = {}): ChildProcess {
  const { command, prefixArgs } = tsRunnerPrefix();
  const { args } = tsEvalArgs(source);
  return spawn(command, [...prefixArgs, ...args], withRunCompileCache(options));
}

/** Synchronous variant of {@link spawnTsEvalWithRepoImports}. */
export function spawnSyncTsEvalWithRepoImports(
  source: string,
  options: SpawnSyncOptions = {},
): SpawnSyncReturns<string | Buffer> {
  const { command, prefixArgs } = tsRunnerPrefix();
  const { args } = tsEvalArgs(source);
  return spawnSync(command, [...prefixArgs, ...args], withRunCompileCache(options));
}

/**
 * Node binary for tests that must spawn Node, not the current runtime.
 *
 * PM2, shebang `#!/usr/bin/env node` scripts, and fixtures that assert
 * `comm === "node"` are Node programs. Under `bun test`, `process.execPath` is
 * the bun binary — handing it to those children is a dual-runtime bug, not a
 * platform difference. CI's bun-test job still runs `actions/setup-node`, so
 * `node` is on PATH there as well as on a developer Mac.
 *
 * When the test process already IS Node, execPath is the right answer (it is
 * the same binary vitest used, including version managers).
 */
export function resolveNodeExecutable(pathValue: string = process.env.PATH ?? ''): string | undefined {
  if (!isBunRuntime()) return process.execPath;
  const names = process.platform === 'win32' ? ['node.exe', 'node.cmd', 'node'] : ['node'];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Give host-layout tests a genuinely trusted Node installation. GitHub's
 * toolcache can be managed with different directory ownership/permissions from
 * a production host; the code-freezing tests must not silently depend on that
 * runner layout. The copy has a private parent and an independent inode. */
export function copyTrustedNodeExecutable(root: string): string {
  const source = resolveNodeExecutable();
  if (!source) throw new Error('node not found on PATH; cannot create a trusted Node fixture');
  const runtimeRoot = join(root, 'trusted-runtime');
  mkdirSync(runtimeRoot, { mode: 0o700 });
  const target = join(runtimeRoot, 'node');
  copyFileSync(source, target);
  chmodSync(target, 0o700);
  return realpathSync(target);
}

/**
 * Always Node + tsx, even when the test process is bun.
 *
 * Node-specific fixtures and `#!/usr/bin/env node` shebang tests must resolve a
 * real Node executable rather than the current runtime. Do NOT use this helper
 * for local PTY coverage: utils/pty.ts is Bun.Terminal-only; run those cases on
 * the Bun leg (or spawn Bun explicitly) instead.
 *
 * CI's bun-test job still installs Node.
 */
export function nodeTsRunnerPrefix(pathValue: string = process.env.PATH ?? ''): { command: string; prefixArgs: string[] } {
  const nodeBin = resolveNodeExecutable(pathValue);
  if (!nodeBin) {
    throw new Error('node not found on PATH; this test needs a real Node executable');
  }
  return { command: nodeBin, prefixArgs: ['--import', 'tsx'] };
}

/**
 * Run a plain JavaScript file with the real Node binary and NO tsx loader.
 * Use this when the production caller is plain `node file.mjs`: the TS helper
 * deliberately resolves extensionless/TypeScript imports and can otherwise hide
 * a production-only ESM resolution failure, especially under a Bun parent test.
 */
export function spawnSyncNodeJsScript(
  script: string,
  args: readonly string[] = [],
  options: SpawnSyncOptions = {},
): SpawnSyncReturns<string | Buffer> {
  const nodeBin = resolveNodeExecutable();
  if (!nodeBin) {
    throw new Error('node not found on PATH; this test needs a real Node executable');
  }
  return spawnSync(nodeBin, [script, ...args], options);
}

const WORKER_SOURCE = resolve(import.meta.dirname, '../../src/worker.ts');
/** Loads the production IPC preload and the full worker, then sends `worker_ipc_ready`. */
export const SOURCE_WORKER_BOOTSTRAP = resolve(import.meta.dirname, 'source-worker-bootstrap.ts');
const COMPILED_WORKER_BOOTSTRAP = resolve(import.meta.dirname, 'compiled-worker-bootstrap.mjs');

/**
 * Spawn a TS/JS script under Node+tsx regardless of the parent runtime.
 *
 * A full Bun-leg run emits src once up front (scripts/run-bun-tests.mjs) and names
 * the result here; src/worker.ts and its bootstrap then run from it, the form the
 * npm package ships, instead of paying seconds of tsx loading on every start.
 */
export function spawnNodeTsScript(
  script: string,
  args: readonly string[] = [],
  options: TestSpawnOptions = {},
): ChildProcess {
  const { autoAcknowledgePersistentTarget = true, ...spawnOptions } = options;
  const { command, prefixArgs } = nodeTsRunnerPrefix();
  const compiledWorker = process.env.BOTMUX_TEST_COMPILED_WORKER;
  const source = resolve(String(spawnOptions.cwd ?? '.'), script);
  let entry = [...prefixArgs, script];
  if (compiledWorker && source === WORKER_SOURCE) entry = [compiledWorker];
  if (compiledWorker && source === SOURCE_WORKER_BOOTSTRAP) {
    entry = [COMPILED_WORKER_BOOTSTRAP];
    spawnOptions.env = { ...(spawnOptions.env ?? process.env), BOTMUX_TEST_COMPILED_WORKER: compiledWorker };
  }
  const child = spawn(command, [...entry, ...args], withRunCompileCache(spawnOptions));
  attachTargetAckByDefault(child, autoAcknowledgePersistentTarget);
  return child;
}

/** Resolve an executable Bun from the inherited PATH without invoking a shell. */
export function resolveBunExecutable(pathValue: string = process.env.PATH ?? ''): string | undefined {
  const names = process.platform === 'win32' ? ['bun.exe', 'bun.cmd', 'bun'] : ['bun'];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Spawn a script under Bun even when the parent test process runs under Node.
 * Required by real local-terminal fixtures: utils/pty.ts is Bun.Terminal-only. */
export function spawnBunScript(
  script: string,
  args: readonly string[] = [],
  options: TestSpawnOptions = {},
): ChildProcess {
  const command = resolveBunExecutable();
  if (!command) throw new Error('bun not found on PATH; this fixture requires Bun.Terminal');
  const { autoAcknowledgePersistentTarget = true, ...spawnOptions } = options;
  const child = spawn(command, [script, ...args], withRunCompileCache(spawnOptions));
  attachTargetAckByDefault(child, autoAcknowledgePersistentTarget);
  return child;
}

/**
 * Spawn an inline repo-importing snippet under Bun even when the parent test
 * process runs under Node. Use only for behavior that is specifically Bun-only.
 */
export function spawnSyncBunTsEvalWithRepoImports(
  source: string,
  options: SpawnSyncOptions = {},
): SpawnSyncReturns<string | Buffer> {
  const command = resolveBunExecutable();
  if (!command) {
    throw new Error('bun not found on PATH; cannot run the required Bun-specific regression');
  }
  return spawnSync(command, ['-e', source], withRunCompileCache(options));
}
