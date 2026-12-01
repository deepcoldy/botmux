import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll } from 'vitest';
import { createConcurrencyLimiter } from './test-concurrency-limiter.js';
import { isBunRuntime, spawnTsScript } from './ts-runner.js';
import { useWorkerTestModulesCleanup, workerTestModules } from './worker-test-modules.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_FIXTURE_PATH = fileURLToPath(new URL('../fixtures/send-reply-card-capture.ts', import.meta.url));

export interface CliCaptureRunOptions {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  input?: string;
  timeout?: number;
}

export interface CliCaptureRunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * Reusable async runner for `test/fixtures/send-reply-card-capture.ts`.
 *
 * - On Node (Vitest), compiles `src/` once per test file via `workerTestModules`
 *   and transpiles the thin capture fixture once into a temporary `.mjs` file,
 *   avoiding repeated `node --import tsx` cold-transpile cost across dozens of
 *   CLI invocations while still executing real Node child processes.
 * - On Bun (`bun test`), executes the TypeScript fixture directly under Bun so
 *   Bun-runtime CLI behavior stays covered.
 * - Bounds concurrent subprocesses via `createConcurrencyLimiter` so
 *   `it.concurrent` suites overlap I/O and startup without oversubscribing CI
 *   runners.
 */
export function createCliCaptureRunner(options: {
  fixturePath?: string;
  concurrency?: number;
} = {}) {
  const fixturePath = options.fixturePath ?? DEFAULT_FIXTURE_PATH;
  const runLimited = createConcurrencyLimiter(options.concurrency ?? 4);
  const useCompiledNode = !isBunRuntime();
  let preparedDir: string | undefined;
  let compiledFixturePath: string | undefined;
  let modules: ReturnType<typeof workerTestModules> | undefined;

  if (useCompiledNode) {
    useWorkerTestModulesCleanup();
  }

  afterAll(() => {
    if (preparedDir && existsSync(preparedDir)) {
      rmSync(preparedDir, { recursive: true, force: true });
    }
    preparedDir = undefined;
    compiledFixturePath = undefined;
    modules = undefined;
  });

  function ensurePrepared(): void {
    if (!useCompiledNode || modules) return;
    const resolvedModules = workerTestModules({ root: REPO_ROOT });
    if (!resolvedModules.compiled) {
      modules = resolvedModules;
      return;
    }
    let tmpDir: string | undefined;
    try {
      const rawSource = readFileSync(fixturePath, 'utf8');
      const rewritten = rawSource.replace(
        /(["'])(\.\.\/\.\.\/src\/[^"']+)\1/g,
        (_match, quote: string, spec: string) => {
          const relativeFromSrc = spec.slice('../../src/'.length);
          const target = resolvedModules.path(relativeFromSrc);
          return `${quote}${pathToFileURL(target).href}${quote}`;
        },
      );
      const transpiled = ts.transpileModule(rewritten, {
        fileName: fixturePath,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          verbatimModuleSyntax: false,
        },
      });
      tmpDir = mkdtempSync(join(tmpdir(), 'botmux-cli-capture-'));
      symlinkSync(join(REPO_ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'junction');
      const outputPath = join(tmpDir, 'send-reply-card-capture.mjs');
      writeFileSync(outputPath, transpiled.outputText);
      preparedDir = tmpDir;
      compiledFixturePath = outputPath;
      modules = resolvedModules;
    } catch (error) {
      if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
      throw error;
    }
  }

  return function runCaptureCli(
    args: readonly string[],
    runOptions: CliCaptureRunOptions,
  ): Promise<CliCaptureRunResult> {
    return runLimited(() => new Promise<CliCaptureRunResult>((resolveResult, rejectResult) => {
      // Dynamic TS helper imports under test/helpers/ are not part of the
      // src-only snapshot; fall back to tsx source execution when requested.
      const needsSourceHelpers = Boolean(runOptions.env.BOTMUX_TEST_IMAGE_UPLOAD_SESSION_STATUS);
      if (!needsSourceHelpers) ensurePrepared();
      const spawnOptions: SpawnOptions = {
        cwd: runOptions.cwd ?? REPO_ROOT,
        env: runOptions.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      };
      const child: ChildProcess = (!needsSourceHelpers && useCompiledNode && modules?.compiled && compiledFixturePath)
        ? modules.spawn(compiledFixturePath, args, spawnOptions)
        : spawnTsScript(fixturePath, args, spawnOptions);

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timeoutMs = runOptions.timeout ?? 30_000;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      timer.unref?.();

      child.stdin?.on('error', () => { /* Ignore EPIPE if child exits before consuming stdin. */ });
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', chunk => { stdout += chunk; });
      child.stderr?.on('data', chunk => { stderr += chunk; });
      child.on('error', err => {
        clearTimeout(timer);
        rejectResult(err);
      });
      child.on('close', (status, signal) => {
        clearTimeout(timer);
        if (timedOut) {
          rejectResult(new Error(`CLI capture timed out after ${timeoutMs}ms: args=${JSON.stringify(args)}\n${stderr}`));
          return;
        }
        resolveResult({ status, signal, stdout, stderr });
      });

      child.stdin?.end(runOptions.input ?? '');
    }));
  };
}
