import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { detectModelsViaExec } from './model-catalog-json.js';
import { resolveCommandReal } from './registry.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import { writeRunnerInput } from './runner-input.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { locateExecutable } from '../../utils/executable.js';
import type { CliAdapter } from './types.js';

export function freeloopDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.FREELOOP_HOME?.trim();
  if (custom) return resolve(custom);
  return join(homedir(), '.freeloop');
}

/** Find the enclosing `freeloop` package root for read-only sandbox binding. */
function freeloopPackageRoot(bin: string): string | undefined {
  if (!isAbsolute(bin)) return undefined;
  for (let dir = dirname(bin); ; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        return JSON.parse(readFileSync(manifest, 'utf8')).name === 'freeloop' ? dir : undefined;
      } catch {
        return undefined;
      }
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** Parse `freeloop providers --json` into unique model slugs (credentialed providers first). */
export function parseFreeLoopProvidersModels(stdout: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries = parsed
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))
    .slice()
    .sort((a, b) => {
      const credDiff = Number(b.hasCredential === true) - Number(a.hasCredential === true);
      if (credDiff !== 0) return credDiff;
      const prioA = typeof a.priority === 'number' ? a.priority : 0;
      const prioB = typeof b.priority === 'number' ? b.priority : 0;
      return prioB - prioA;
    });

  const seen = new Set<string>();
  const models: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    models.push(trimmed);
  };

  for (const entry of entries) {
    if (Array.isArray(entry.models)) {
      for (const m of entry.models) push(m);
    }
    push(entry.defaultModel);
  }
  return models;
}

/**
 * Built-in FreeLoop adapter driven over FreeLoop's generic ACP v1 stdio server (`freeloop acp`).
 * Keeps FreeLoop completely host-agnostic while giving botmux deterministic turn termination,
 * exact session resume (`session/load`), and 4-bucket token usage reporting.
 */
export function createFreeLoopAdapter(pathOverride?: string): CliAdapter {
  const rawBin = pathOverride ?? 'freeloop';
  let cachedBin: string | undefined;
  let dataDir = freeloopDataDir();
  let nodeBin: string | undefined;
  const nativeBin = (): string => (cachedBin ??= resolveCommandReal(rawBin));

  return {
    id: 'freeloop',
    resolvedBin: process.execPath,
    get authPaths() {
      return [dataDir];
    },
    allowExtraArgs: false,
    sandboxExtraExecPaths() {
      return [nativeBin(), ...(nodeBin ? [nodeBin] : [])];
    },
    sandboxReadonlyPaths() {
      const pkgRoot = freeloopPackageRoot(nativeBin());
      return pkgRoot ? [pkgRoot] : [];
    },
    buildArgs({ resume, resumeSessionId, workingDir, model, turnTimeoutMs, forkSession, env }) {
      if (resume && forkSession) {
        throw new Error('FreeLoop ACP adapter does not support session forks; create a new topic instead.');
      }
      const nativeEnv = { ...process.env, ...env };
      dataDir = freeloopDataDir(nativeEnv);
      const sessionsDir = join(dataDir, 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      nodeBin = undefined;
      if (freeloopPackageRoot(nativeBin())) {
        const node = locateExecutable('node', nativeEnv);
        if (!node) throw new Error('FreeLoop requires node on PATH.');
        nodeBin = realpathSync(node);
      }

      const args = [
        runnerArgv0('freeloop-runner', resolveRunnerPath('freeloop-runner.js', {
          testOverrideEnv: 'BOTMUX_TEST_FREELOOP_RUNNER_PATH',
          fallback: 'dist',
        })),
        '--freeloop-bin', nativeBin(),
        '--sessions-dir', sessionsDir,
      ];
      if (nodeBin) args.push('--node-bin', nodeBin);
      if (workingDir) args.push('--cwd', workingDir);
      if (resume && resumeSessionId) args.push('--native-session-id', resumeSessionId);
      const selectedModel = model?.trim();
      if (selectedModel && selectedModel.toLowerCase() !== 'auto') {
        args.push('--model', selectedModel);
      }
      if (turnTimeoutMs && turnTimeoutMs > 0) {
        args.push('--turn-timeout-ms', String(turnTimeoutMs));
      }
      return args;
    },
    resumeRequiresCliSessionId: true,
    buildResumeCommand({ cliSessionId }) {
      if (!cliSessionId) return null;
      return `freeloop --session '${cliSessionId.replace(/'/g, "'\\''")}'`;
    },
    writeInput(pty, content, context) {
      return writeRunnerInput(
        pty,
        '::botmux-freeloop:',
        content,
        undefined,
        context?.turnId,
        undefined,
        undefined,
        context?.dispatchAttempt,
      );
    },
    runnerFramedInput: true,
    reliableTurnTerminal: true,
    supportsTypeAhead: false,
    readyPattern: /^›\r?$/m,
    staticBusyPattern: /\[FreeLoop\] running…/,
    staticBusyClearPattern: /^›\r?$/m,
    deferFirstPromptTimeoutUntilReady: true,
    systemHints: BOTMUX_SHELL_HINTS,
    altScreen: false,
    modelChoices: CLI_MODEL_CHOICES.freeloop,
    async detectModels(options) {
      return detectModelsViaExec(
        nativeBin(),
        ['providers', '--json'],
        parseFreeLoopProvidersModels,
        options?.env ?? process.env,
      );
    },
  };
}
