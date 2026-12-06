import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { resolveCommandEntry } from './registry.js';
import { buildBotmuxSystemPromptText } from './shared-hints.js';
import { writeRunnerInput } from './runner-input.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { builtinSkillBlockForInjectsSessionContext } from '../../skills/injection-mode.js';
import { whiteboardEnabled } from '../../services/whiteboard-store.js';
import { qoderResumeTargetExists } from '../../services/qoder-sessions.js';
import type { CliAdapter } from './types.js';

function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

/** Resolve Qoder CLI's user-level config root (`QODER_CONFIG_DIR` or `~/.qoder`),
 *  treating blank env values as unset so they never resolve to cwd. */
export function qoderConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.QODER_CONFIG_DIR?.trim();
  if (configured) {
    if (configured === '~') return resolveHome(env);
    if (configured.startsWith('~/')) return resolve(resolveHome(env), configured.slice(2));
    return resolve(configured);
  }
  return join(resolveHome(env), '.qoder');
}

function canonicalizePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Build the effective env for resolving Qoder paths, matching child-process
 *  semantics: `envUnset` drops inherited keys before explicit `env` overlays. */
function effectiveQoderEnv(
  env?: NodeJS.ProcessEnv,
  envUnset?: readonly string[],
): NodeJS.ProcessEnv {
  const inherited = { ...process.env };
  for (const key of envUnset ?? []) delete inherited[key];
  return { ...inherited, ...env };
}

/** Long-lived framed runner reusing a session-scoped native `qodercli --acp`
 *  process across turns. Native ACP session IDs are persisted through the
 *  runner control channel and restored via `session/resume` after idle release
 *  or crash/restart. */
export function createQodercliAdapter(pathOverride?: string): CliAdapter {
  const rawBin = pathOverride?.trim() || 'qodercli';
  let cachedBin: string | undefined;
  let dataDir = canonicalizePath(qoderConfigDir());
  // Spawn/probe target must keep the lexical entry (symlink chain and argv[0]):
  // name-sensitive launchers (Volta shims, multi-hop bin/qodercli -> hop ->
  // dispatcher) key off the entry basename. resolveCommandReal would collapse
  // it to the canonical dispatcher and make those launchers exit 126.
  const nativeBin = () => (cachedBin ??= resolveCommandEntry(rawBin));

  return {
    id: 'qodercli',
    resolvedBin: process.execPath,
    supportsReadIsolation: true,
    get authPaths() {
      return [dataDir];
    },
    get skillsDir() {
      return join(dataDir, 'skills');
    },
    allowExtraArgs: false,
    sandboxExtraExecPaths() {
      // Return the absolute lexical entry so the worker can grant canonical
      // identity and rebuild the executable-link topology (executableLinks)
      // inside the sandbox; granting only the realpath target would drop the
      // named entry that name-sensitive dispatchers require. A bare command
      // name that could not be resolved to an absolute path is omitted — the
      // old behavior here would feed dirname(canonical('qodercli')) and risk
      // exposing process.cwd() as a sandbox exec path.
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
      botName,
      botOpenId,
      larkAppId,
      noTransport,
      triggerUserAuth,
      larkToolAppId,
      replyDelivery,
      promptInjection,
      solo,
      locale,
      model,
      reasoningEffort,
      disableCliBypass,
      turnTimeoutMs,
      forkSession,
      skillPluginDir,
      readIsolation,
      env,
      envUnset,
    }) {
      if (resume && forkSession) {
        throw new Error('Qoder CLI ACP does not support session forks via buildArgs yet; create a new topic instead.');
      }
      // Under read isolation, QODER_CONFIG_DIR is pinned to <BOT_HOME>/qoder by the
      // worker and must not be stripped by a per-bot envUnset entry.
      const effectiveUnset = readIsolation
        ? envUnset?.filter(key => key !== 'QODER_CONFIG_DIR')
        : envUnset;
      const nativeEnv = effectiveQoderEnv(env, effectiveUnset);
      const resolvedDir = qoderConfigDir(nativeEnv);
      mkdirSync(resolvedDir, { recursive: true });
      // Inside bwrap, authPaths are bound at their canonical realpath. Passing the
      // canonical path ensures QODER_CONFIG_DIR resolves on symlinked homes.
      dataDir = canonicalizePath(resolvedDir);

      const args = [
        runnerArgv0('qoder-runner', resolveRunnerPath('qoder-runner.js', {
          testOverrideEnv: 'BOTMUX_TEST_QODER_RUNNER_PATH',
          fallback: 'dist',
        })),
        '--qoder-bin', nativeBin(),
        '--config-dir', dataDir,
      ];
      if (workingDir) args.push('--cwd', workingDir);
      if (resume && resumeSessionId) args.push('--native-session-id', resumeSessionId);
      if (model?.trim()) args.push('--model', model.trim());
      if (reasoningEffort) args.push('--effort', reasoningEffort);
      args.push('--permission-mode', disableCliBypass ? 'default' : 'yolo');
      if (turnTimeoutMs && turnTimeoutMs > 0) args.push('--turn-timeout-ms', String(turnTimeoutMs));
      if (promptInjection !== 'none') {
        const systemPrompt = buildBotmuxSystemPromptText({
          locale,
          botName,
          botOpenId,
          larkAppId,
          noTransport,
          triggerUserAuth,
          larkToolAppId,
          replyDelivery,
          solo,
          builtinSkillBlock: builtinSkillBlockForInjectsSessionContext(larkAppId, locale, {
            asksViaHook: false,
            whiteboardEnabled: whiteboardEnabled(),
          }),
          cliId: 'qodercli',
        });
        if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
        if (skillPluginDir) args.push('--plugin-dir', skillPluginDir);
      }
      return args;
    },
    resumeRequiresCliSessionId: true,
    // Tier-1 resume preflight against the SAME root the spawn uses: the worker
    // passes the pinned isolated <BOT_HOME>/qoder as dataDir. A stale native id
    // from a pre-isolation session (whose projects/ was not migrated) probes
    // false, so the worker drops --native-session-id and starts a fresh session
    // with the existing user-visible fallback instead of failing ACP resume
    // on every turn.
    checkResumeTargetExists({ sessionId, cliSessionId, workingDir, dataDir, env }) {
      return qoderResumeTargetExists({ sessionId, cliSessionId, workingDir, dataDir, env });
    },
    buildResumeCommand({ cliSessionId }) {
      if (!cliSessionId) return null;
      // Use `--resume=<id>` because qodercli declares `-r, --resume [id]` as an
      // optional argument; space-separated `-`-prefixed values would be parsed as flags.
      return `qodercli --resume='${cliSessionId.replace(/'/g, "'\\''")}'`;
    },
    buildResumeCommandEnv({ env, envUnset }) {
      const nativeEnv = effectiveQoderEnv(env, envUnset);
      if (!nativeEnv.QODER_CONFIG_DIR?.trim()) return undefined;
      return { QODER_CONFIG_DIR: qoderConfigDir(nativeEnv) };
    },
    buildResumeCommandEnvUnset({ env, envUnset }) {
      if (env?.QODER_CONFIG_DIR?.trim()) return undefined;
      return envUnset?.includes('QODER_CONFIG_DIR') || (env && 'QODER_CONFIG_DIR' in env)
        ? ['QODER_CONFIG_DIR']
        : undefined;
    },
    writeInput(pty, content, context) {
      return writeRunnerInput(
        pty,
        '::botmux-qodercli:',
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
    supportsProgramStatus: true,
    supportsTypeAhead: false,
    injectsSessionContext: true,
    readyPattern: /^›\r?$/m,
    staticBusyPattern: /\[Qoder CLI\] running…/,
    staticBusyClearPattern: /^›\r?$/m,
    deferFirstPromptTimeoutUntilReady: true,
    systemHints: [],
    altScreen: false,
    modelChoices: CLI_MODEL_CHOICES.qodercli,
  };
}
