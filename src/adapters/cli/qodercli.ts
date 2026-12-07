import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { capabilitySlugs, detectModelsViaExec, type DebugModelCapabilities } from './model-catalog-json.js';
import { resolveCommandEntry } from './registry.js';
import { buildBotmuxSystemPromptText } from './shared-hints.js';
import { writeRunnerInput } from './runner-input.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { builtinSkillBlockForInjectsSessionContext } from '../../skills/injection-mode.js';
import { assertNoGlobalBotmuxSkills } from '../../skills/zero-injection.js';
import { whiteboardEnabled } from '../../services/whiteboard-store.js';
import { GOAL_ENV } from '../../workflows/v3/contract.js';
import {
  buildQoderModelCapabilities,
  findQoderBuiltinModel,
  parseQoderListModelsOutput,
  qoderConfigDir,
  type QoderAcpModelInfo,
} from '../../services/qoder-models.js';
import {
  discoverQoderSessions,
  isValidQoderSessionId,
  qoderResumeTargetExists,
} from '../../services/qoder-sessions.js';
import { QoderAcpSession, type QoderAcpObservedState } from '../../services/qoder-acp.js';
import type { CliAdapter, CliModelDetectionOptions } from './types.js';

const DEFAULT_QODER_FORK_TIMEOUT_MS = 15_000;

// qoderConfigDir 的唯一实现保留在 services/qoder-models.ts（#4358 的纯目录拆分
// 同时让 Dashboard 浏览器 bundle 不接触 node 内置模块）；这里 re-export 以保持
// test/qodercli-adapter.test.ts 等既有 `from './qodercli.js'` 导入路径。
export { qoderConfigDir };

function canonicalizePath(path: string): string {
  const abs = resolve(path);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = realpathSync(cursor);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

/** Canonicalize only the parent of `<QODER_CONFIG_DIR>`, preserving the leaf
 *  component so symlinked `$HOME` hosts resolve cleanly without dereferencing
 *  a symlinked config directory itself. */
function canonicalizeConfigDir(path: string): string {
  const abs = resolve(path);
  const parent = dirname(abs);
  if (parent === abs) return abs;
  return join(canonicalizePath(parent), basename(abs));
}

function assertNotSymlinkConfigDir(dirPath: string): void {
  try {
    const st = lstatSync(resolve(dirPath));
    if (st.isSymbolicLink()) throw new Error('qoder_mcp_config_symlink_refused');
    if (!st.isDirectory()) throw new Error('invalid_qoder_config_dir');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

/** Build the effective env for resolving Qoder paths, matching child-process
 *  semantics: `baseEnv` carries envPolicy filtering, `envUnset` drops inherited
 *  keys, and explicit `env` overlays win. */
function effectiveQoderEnv(
  env?: NodeJS.ProcessEnv,
  envUnset?: readonly string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const inherited = { ...baseEnv };
  for (const key of envUnset ?? []) delete inherited[key];
  return { ...inherited, ...env };
}

/** Build the spawn env slice forwarded into the Qoder runner (`QODER_CONFIG_DIR`). */
export function buildQoderSpawnEnv(
  env?: NodeJS.ProcessEnv,
  envUnset?: readonly string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const nativeEnv = effectiveQoderEnv(env, envUnset, baseEnv);
  return {
    QODER_CONFIG_DIR: canonicalizeConfigDir(qoderConfigDir(nativeEnv)),
  };
}

/** Resolve Qoder CLI's global skills directory (`<QODER_CONFIG_DIR>/skills`). */
export function resolveQoderSkillsDir(
  env?: NodeJS.ProcessEnv,
  envUnset?: readonly string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): string {
  const nativeEnv = effectiveQoderEnv(env, envUnset, baseEnv);
  return join(canonicalizePath(qoderConfigDir(nativeEnv)), 'skills');
}

export interface ForkQoderSessionOptions {
  sourceSessionId: string;
  workingDir: string;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  envUnset?: readonly string[];
  bin?: string;
  timeoutMs?: number;
}

export interface ForkQoderSessionResult {
  sessionId: string;
  state: QoderAcpObservedState;
}

/** Fork a persisted Qoder session via native ACP `session/fork` using a short-lived
 *  subprocess with bounded timeout, isolated `QODER_CONFIG_DIR`, and graceful close. */
export async function forkQoderSession(
  opts: ForkQoderSessionOptions,
): Promise<ForkQoderSessionResult> {
  const sourceSessionId = typeof opts.sourceSessionId === 'string' ? opts.sourceSessionId.trim() : '';
  if (!isValidQoderSessionId(sourceSessionId)) {
    throw new Error('Invalid Qoder source session ID');
  }
  const workingDir = opts.workingDir?.trim();
  if (!workingDir) {
    throw new Error('Invalid Qoder working directory');
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_QODER_FORK_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error('Invalid Qoder fork timeout');
  }
  const nativeEnv = effectiveQoderEnv(opts.env, opts.envUnset);
  const explicitConfigDir = opts.configDir?.trim();
  const resolvedConfigDir = canonicalizePath(
    explicitConfigDir
      ? qoderConfigDir({ ...nativeEnv, QODER_CONFIG_DIR: explicitConfigDir })
      : qoderConfigDir(nativeEnv),
  );
  const executable = resolveCommandEntry(opts.bin?.trim() || 'qodercli');

  const session = new QoderAcpSession({
    executable,
    cwd: resolve(workingDir),
    env: { ...nativeEnv, QODER_CONFIG_DIR: resolvedConfigDir },
    extraCliArgs: ['--config-dir', resolvedConfigDir],
    nativeSessionId: sourceSessionId,
    forkSession: true,
    idleTimeoutMs: 0,
    requestTimeoutMs: timeoutMs,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('qoder_fork_timeout')), timeoutMs);
  timer.unref?.();
  try {
    const state = await session.open(controller.signal);
    const forkedId = session.sessionId;
    if (!forkedId || forkedId === sourceSessionId || !isValidQoderSessionId(forkedId)) {
      throw new Error('qoder_acp_fork_invalid');
    }
    return { sessionId: forkedId, state };
  } finally {
    clearTimeout(timer);
    await session.close(true).catch(() => {});
  }
}

/** Long-lived framed runner reusing a session-scoped native `qodercli --acp`
 *  process across turns. Native ACP session IDs are persisted through the
 *  runner control channel and restored via `session/resume` after idle release
 *  or crash/restart. */
export function createQodercliAdapter(pathOverride?: string): CliAdapter {
  const rawBin = pathOverride?.trim() || 'qodercli';
  let cachedBin: string | undefined;
  let configuredDataDir: string | undefined;
  const activeDataDir = (): string => configuredDataDir ?? canonicalizeConfigDir(qoderConfigDir());
  // Spawn/probe target must keep the lexical entry (symlink chain and argv[0]):
  // name-sensitive launchers (Volta shims, multi-hop bin/qodercli -> hop ->
  // dispatcher) key off the entry basename. resolveCommandReal would collapse
  // it to the canonical dispatcher and make those launchers exit 126.
  const nativeBin = () => (cachedBin ??= resolveCommandEntry(rawBin));
  const detectModelCapabilities = async (
    options?: { env?: NodeJS.ProcessEnv },
  ): Promise<readonly DebugModelCapabilities[] | null> => {
    try {
      const configEnv = options?.env ?? process.env;
      const configDir = qoderConfigDir(configEnv);
      const bin = nativeBin();
      let dynamicModels: QoderAcpModelInfo[] | undefined;
      if (isAbsolute(bin)) {
        const execEnv: NodeJS.ProcessEnv = options?.env
          ? { ...(options.env.PATH ? {} : { PATH: process.env.PATH }), ...options.env, QODER_CONFIG_DIR: configDir }
          : { ...process.env, QODER_CONFIG_DIR: configDir };
        const listed = await detectModelsViaExec(
          bin,
          ['--list-models', '--config-dir', configDir],
          parseQoderListModelsOutput,
          execEnv,
        );
        if (listed && listed.length > 0) {
          dynamicModels = listed.map(slug => {
            const builtin = findQoderBuiltinModel(slug);
            return builtin
              ? { modelId: builtin.modelId, name: builtin.name, description: builtin.description }
              : { modelId: slug, name: slug };
          });
        }
      }
      const capabilities = buildQoderModelCapabilities({
        configDir,
        ...(dynamicModels ? { dynamicModels } : {}),
      });
      return capabilities.length > 0 ? capabilities : null;
    } catch {
      return null;
    }
  };

  return {
    id: 'qodercli',
    resolvedBin: process.execPath,
    supportsReadIsolation: true,
    get authPaths() {
      return [activeDataDir()];
    },
    get skillsDir() {
      return join(activeDataDir(), 'skills');
    },
    mcpGateway: {
      get configPath(): string {
        return join(activeDataDir(), 'settings.json');
      },
      format: 'qoder-json',
    },
    resolveSkillsDir({ baseEnv, env, envUnset }) {
      return resolveQoderSkillsDir(env, envUnset, baseEnv);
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
      qoderReasoningEffort,
      reasoningEffortOptional,
      disableCliBypass,
      turnTimeoutMs,
      forkSession,
      skillPluginDir,
      readIsolation,
      baseEnv,
      env,
      envUnset,
    }) {
      const trimmedResumeSessionId = resumeSessionId?.trim() || undefined;
      if (resume && forkSession && !trimmedResumeSessionId) {
        throw new Error('Qoder CLI ACP requires a source session ID to fork.');
      }
      // Under read isolation, QODER_CONFIG_DIR is pinned to <BOT_HOME>/qoder by the
      // worker and must not be stripped by a per-bot envUnset entry.
      const effectiveUnset = readIsolation
        ? envUnset?.filter(key => key !== 'QODER_CONFIG_DIR')
        : envUnset;
      const nativeEnv = effectiveQoderEnv(env, effectiveUnset, baseEnv);
      const resolvedDir = qoderConfigDir(nativeEnv);
      // #4360: refuse a symlinked QODER_CONFIG_DIR leaf before creating it.
      assertNotSymlinkConfigDir(resolvedDir);
      // Zero-injection preflight: fail closed if the resolved global skills
      // directory already contains botmux-* skills (review R2 fix boundary).
      if (promptInjection === 'none') {
        assertNoGlobalBotmuxSkills(join(canonicalizePath(resolvedDir), 'skills'));
      }
      mkdirSync(resolvedDir, { recursive: true });
      assertNotSymlinkConfigDir(resolvedDir);
      // Inside bwrap, authPaths are bound at their canonical realpath. Passing the
      // canonical parent + leaf ensures QODER_CONFIG_DIR resolves on symlinked homes
      // without following a symlinked config directory leaf.
      configuredDataDir = canonicalizeConfigDir(resolvedDir);

      const args = [
        runnerArgv0('qoder-runner', resolveRunnerPath('qoder-runner.js', {
          testOverrideEnv: 'BOTMUX_TEST_QODER_RUNNER_PATH',
          fallback: 'dist',
        })),
        '--qoder-bin', nativeBin(),
        '--config-dir', configuredDataDir,
      ];
      if (workingDir) args.push('--cwd', workingDir);
      if (resume && trimmedResumeSessionId) {
        args.push('--native-session-id', trimmedResumeSessionId);
        if (forkSession) args.push('--fork-session');
      }
      if (model?.trim()) args.push('--model', model.trim());
      const launchEffort = qoderReasoningEffort ?? reasoningEffort;
      if (launchEffort) {
        args.push('--effort', launchEffort);
        if (reasoningEffortOptional === true) args.push('--effort-optional');
      }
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
          // v3 workflow nodes settle via `botmux send`, so keep send wording even
          // when the underlying bot defaults/configures `replyDelivery: 'transcript'`.
          replyDelivery: process.env[GOAL_ENV.V3_MARKER] === '1' ? 'send' : replyDelivery,
          solo,
          builtinSkillBlock: builtinSkillBlockForInjectsSessionContext(larkAppId, locale, {
            asksViaHook: false,
            whiteboardEnabled: whiteboardEnabled(),
            launch: {
              cliId: 'qodercli',
              backendType: 'pty',
              redirected: readIsolation === true,
            },
          }),
          cliId: 'qodercli',
        });
        if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
        if (skillPluginDir) args.push('--plugin-dir', skillPluginDir);
      }
      return args;
    },
    resumeRequiresCliSessionId: true,
    checkResumeTargetExists({ cliSessionId, workingDir, dataDir: explicitDataDir, env, scratchMode }) {
      // Qoder ACP mints its own native session ID (never Botmux's sessionId).
      // Without a persisted cliSessionId, buildArgs cannot pass --native-session-id.
      if (!cliSessionId || !cliSessionId.trim()) return false;
      if (scratchMode) return undefined;
      return qoderResumeTargetExists({
        cliSessionId,
        workingDir,
        configDir: explicitDataDir,
        env,
        scratchMode,
      });
    },
    listResumableSessions({ limit, exclude, env, targetId, workingDir, configDir }) {
      return discoverQoderSessions({
        configDir,
        workingDir,
        targetId,
        limit,
        exclude,
        env,
      });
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
    detectModelCapabilities,
    async detectModels(options?: CliModelDetectionOptions): Promise<readonly string[] | null> {
      return capabilitySlugs(await detectModelCapabilities({ env: options?.env }));
    },
  };
}
