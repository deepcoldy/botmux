import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll } from 'vitest';
import { isBunRuntime, spawnTsScript } from './ts-runner.js';
import { useWorkerTestModulesCleanup, workerTestModules, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './worker-test-modules.js';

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
 * - On Node (Vitest), compiles `src/` once in `beforeAll` via `workerTestModules`
 *   and transpiles the thin capture fixture once into a temporary `.mjs` file,
 *   avoiding repeated `node --import tsx` cold-transpile cost across dozens of
 *   CLI invocations while still executing real Node child processes.
 * - On Bun (`bun test`), executes the TypeScript fixture directly under Bun so
 *   Bun-runtime CLI behavior stays covered.
 * - Leaves test-level concurrency to the runner (Vitest `maxConcurrency` / Bun
 *   `--max-concurrency=2`) so no test ever burns its timeout budget waiting in
 *   an internal semaphore queue.
 */
export function createCliCaptureRunner(options: {
  fixturePath?: string;
} = {}) {
  const fixturePath = options.fixturePath ?? DEFAULT_FIXTURE_PATH;
  const useCompiledNode = !isBunRuntime();
  let preparedDir: string | undefined;
  let compiledFixturePath: string | undefined;
  let modules: ReturnType<typeof workerTestModules> | undefined;
  const activeChildren = new Set<ChildProcess>();

  if (useCompiledNode) {
    useWorkerTestModulesCleanup();
  }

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

  if (useCompiledNode) {
    beforeAll(() => {
      ensurePrepared();
    }, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS);
  }

  afterAll(async () => {
    for (const child of activeChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    activeChildren.clear();
    if (preparedDir && existsSync(preparedDir)) {
      rmSync(preparedDir, { recursive: true, force: true });
    }
    preparedDir = undefined;
    compiledFixturePath = undefined;
    modules = undefined;
  });

  return function runCaptureCli(
    args: readonly string[],
    runOptions: CliCaptureRunOptions,
  ): Promise<CliCaptureRunResult> {
    return new Promise<CliCaptureRunResult>((resolveResult, rejectResult) => {
      ensurePrepared();
      const spawnOptions: SpawnOptions = {
        cwd: runOptions.cwd ?? REPO_ROOT,
        env: runOptions.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      };
      const child: ChildProcess = (useCompiledNode && modules?.compiled && compiledFixturePath)
        ? modules.spawn(compiledFixturePath, args, spawnOptions)
        : spawnTsScript(fixturePath, args, spawnOptions);
      activeChildren.add(child);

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
        activeChildren.delete(child);
        rejectResult(err);
      });
      child.on('close', (status, signal) => {
        clearTimeout(timer);
        activeChildren.delete(child);
        if (timedOut) {
          rejectResult(new Error(`CLI capture timed out after ${timeoutMs}ms: args=${JSON.stringify(args)}\n${stderr}`));
          return;
        }
        resolveResult({ status, signal, stdout, stderr });
      });

      child.stdin?.end(runOptions.input ?? '');
    });
  };
}
