import { lstatSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { resolveCommandEntry } from './registry.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import { writeRunnerInput, RUNNER_INPUT_MAX_LINE_BYTES } from './runner-input.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { atomcodeDataDir, atomcodeMcpConfigPath, detectAtomcodeModelCapabilities, detectAtomcodeModels } from '../../services/atomcode-models.js';
import { atomcodeResumeTargetExists, discoverAtomcodeSessions } from '../../services/atomcode-sessions.js';
import {
  canonicalizeDeepestExistingPath,
  canonicalizeParentPreservingLeaf,
} from '../../services/qoder-paths.js';
import { assertNoGlobalBotmuxSkills } from '../../skills/zero-injection.js';
import type { CliAdapter } from './types.js';

export { atomcodeDataDir } from '../../services/atomcode-models.js';

function assertNotSymlinkDataDir(dirPath: string): void {
  try {
    const st = lstatSync(resolve(dirPath));
    if (st.isSymbolicLink()) throw new Error('atomcode_data_dir_symlink_refused');
    if (!st.isDirectory()) throw new Error('invalid_atomcode_data_dir');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

/** Resolve the effective AtomCode data dir matching the child env boundary:
 *  baseEnv applies envPolicy filtering; removals affect inherited values only;
 *  explicit per-session/bot `env` wins. */
function resolveAtomcodeDataDir(
  env?: NodeJS.ProcessEnv,
  envUnset?: readonly string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): string {
  const inheritedEnv = { ...baseEnv };
  for (const key of envUnset ?? []) delete inheritedEnv[key];
  return atomcodeDataDir({ ...inheritedEnv, ...env });
}

/** Long-lived framed runner reusing a session-scoped native `atomcode acp`
 *  process across turns with automatic idle lease release. Native ACP session
 *  IDs are persisted through the runner control channel and restored via
 *  `session/resume` after idle release or crash/restart. */
export function createAtomcodeAdapter(pathOverride?: string): CliAdapter {
  const rawBin = pathOverride?.trim() || 'atomcode';
  let cachedBin: string | undefined;
  let pinnedDataDir: string | undefined;
  const currentDataDir = () => pinnedDataDir ?? atomcodeDataDir();
  const nativeBin = () => (cachedBin ??= resolveCommandEntry(rawBin));

  return {
    id: 'atomcode',
    mcpGateway: {
      get configPath(): string {
        return pinnedDataDir ? join(pinnedDataDir, 'mcp.json') : atomcodeMcpConfigPath();
      },
      format: 'atomcode-json',
    },
    resolvedBin: process.execPath,
    supportsReadIsolation: true,
    get authPaths() {
      return [currentDataDir()];
    },
    get skillsDir() {
      return join(currentDataDir(), 'skills');
    },
    resolveSkillsDir({ baseEnv, env, envUnset }) {
      return join(resolveAtomcodeDataDir(env, envUnset, baseEnv), 'skills');
    },
    allowExtraArgs: false,
    sandboxExtraExecPaths() {
      const bin = nativeBin();
      return isAbsolute(bin) ? [bin] : [];
    },
    versionCommand() {
      return { bin: nativeBin(), args: ['--version'] };
    },
    buildArgs({
      resume,
      resumeSessionId,
      workingDir,
      model,
      reasoningEffort,
      disableCliBypass,
      turnTimeoutMs,
      forkSession,
      promptInjection,
      baseEnv,
      env,
      envUnset,
    }) {
      pinnedDataDir = undefined;
      if (resume && forkSession) {
        throw new Error('AtomCode ACP does not support session forks; create a new topic instead.');
      }
      // Resolve through the same env boundary as the worker child (baseEnv
      // carries envPolicy filtering; envUnset removes inherited values; an
      // explicit per-session/bot `env` entry wins). The zero-injection guard
      // runs before spawn on the effective skills dir; the resolved dir is then
      // pinned for authPaths / mcpGateway / skillsDir via pinnedDataDir.
      const nextDataDir = resolveAtomcodeDataDir(env, envUnset, baseEnv);
      assertNotSymlinkDataDir(nextDataDir);
      if (promptInjection === 'none') {
        assertNoGlobalBotmuxSkills(join(canonicalizeDeepestExistingPath(nextDataDir), 'skills'));
      }
      mkdirSync(nextDataDir, { recursive: true });
      assertNotSymlinkDataDir(nextDataDir);
      // Inside bwrap, authPaths are bound at their canonical realpath. Passing the
      // canonical parent + leaf ensures ATOMCODE_HOME resolves on symlinked homes
      // without following a symlinked config directory leaf.
      const dataDir = canonicalizeParentPreservingLeaf(nextDataDir);
      pinnedDataDir = dataDir;
      const args = [
        runnerArgv0('atomcode-runner', resolveRunnerPath('atomcode-runner.js', {
          testOverrideEnv: 'BOTMUX_TEST_ATOMCODE_RUNNER_PATH',
          fallback: 'dist',
        })),
        '--atomcode-bin', nativeBin(),
        '--data-dir', dataDir,
      ];
      if (workingDir) args.push('--cwd', workingDir);
      if (resume && resumeSessionId) args.push('--native-session-id', resumeSessionId);
      if (model?.trim()) args.push('--model', model.trim());
      if (reasoningEffort) args.push('--effort', reasoningEffort);
      args.push('--permission', disableCliBypass ? 'smart' : 'full');
      if (turnTimeoutMs && turnTimeoutMs > 0) args.push('--turn-timeout-ms', String(turnTimeoutMs));
      return args;
    },
    resumeRequiresCliSessionId: true,
    checkResumeTargetExists({ cliSessionId, workingDir, dataDir: explicitDataDir, env }) {
      return atomcodeResumeTargetExists({ cliSessionId, workingDir, dataDir: explicitDataDir, env });
    },
    listResumableSessions({ limit, exclude, env, targetId }) {
      return discoverAtomcodeSessions({ limit, exclude, env, targetId });
    },
    buildResumeCommand({ cliSessionId }) {
      if (!cliSessionId) return null;
      // ACP wire IDs carry an `acp-` prefix; interactive `atomcode resume` expects the bare native ID.
      const nativeId = cliSessionId.replace(/^acp-/, '');
      return `atomcode resume '${nativeId.replace(/'/g, "'\\''")}'`;
    },
    buildResumeCommandEnv({ env, envUnset }) {
      const inheritedEnv = { ...process.env };
      for (const key of envUnset ?? []) delete inheritedEnv[key];
      const nativeEnv = { ...inheritedEnv, ...env };
      // Pin only an explicitly configured home. The default remains portable, and
      // unrelated per-bot values (which may contain credentials) never enter the command.
      if (!nativeEnv.ATOMCODE_HOME?.trim()) return undefined;
      return { ATOMCODE_HOME: atomcodeDataDir(nativeEnv) };
    },
    buildResumeCommandEnvUnset({ env, envUnset }) {
      if (env?.ATOMCODE_HOME?.trim()) return undefined;
      return envUnset?.includes('ATOMCODE_HOME') || (env && 'ATOMCODE_HOME' in env)
        ? ['ATOMCODE_HOME']
        : undefined;
    },
    writeInput(pty, content, context) {
      return writeRunnerInput(
        pty,
        '::botmux-atomcode:',
        content,
        undefined,
        context?.turnId,
        undefined,
        undefined,
        context?.dispatchAttempt,
        // Match atomcode-runner's MAX_INPUT_FRAME_BYTES so an oversized turn is
        // rejected at the write boundary with its turn identity intact.
        RUNNER_INPUT_MAX_LINE_BYTES,
      );
    },
    runnerFramedInput: true,
    reliableTurnTerminal: true,
    supportsTypeAhead: false,
    supportsProgramStatus: true,
    readyPattern: /^›\r?$/m,
    staticBusyPattern: /\[AtomCode\] running…/,
    staticBusyClearPattern: /^›\r?$/m,
    deferFirstPromptTimeoutUntilReady: true,
    systemHints: BOTMUX_SHELL_HINTS,
    altScreen: false,
    modelChoices: CLI_MODEL_CHOICES.atomcode,
    detectModelCapabilities(options) {
      return detectAtomcodeModelCapabilities(options);
    },
    detectModels(options) {
      return detectAtomcodeModels(options);
    },
  };
}
