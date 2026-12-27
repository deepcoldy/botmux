import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import {
  capabilitySlugs,
  sanitizeCatalogDisplayName,
  type DebugModelCapabilities,
} from './model-catalog-json.js';
import { resolveCommandEntry } from './registry.js';
import { RUNNER_INPUT_MAX_LINE_BYTES, writeRunnerInput } from './runner-input.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { runnerIdentityArgs } from './shared-hints.js';
import { isNativeGatewayCoreProcess } from '../../core/runtime-mode.js';
import {
  LINBO_REASONING_EFFORTS,
  isCodexReasoningEffort,
} from '../../services/codex-reasoning-effort.js';
import {
  LINBO_THINKING_LEVELS,
  isLinboLocalModel,
  isLinboThinkingLevel,
  parseLinboChatModelsCatalog,
  parseLinboLegacyModelListEntries,
  type LinboParsedModelEntry,
} from '../../linbo-protocol.js';
import type { CliAdapter, CliModelDetectionOptions, PtyHandle } from './types.js';

const LINBO_MODEL_DETECT_TIMEOUT_MS = 10_000;
const LINBO_MODEL_DETECT_MAX_BUFFER = 16 * 1024 * 1024;

function pushOpt(args: string[], key: string, value: string | undefined): void {
  if (value === undefined || value.length === 0) return;
  args.push(key, value);
}

function formatLinboDisplayName(entry: LinboParsedModelEntry): string | undefined {
  const cleanName = sanitizeCatalogDisplayName(entry.name);
  const cleanPeer = sanitizeCatalogDisplayName(entry.peerName);
  let label = cleanName;
  if (label && cleanPeer && !label.toLowerCase().includes(cleanPeer.toLowerCase())) {
    label = `${label} @ ${cleanPeer}`;
  }
  return label && label !== entry.id ? label : undefined;
}

/** Convert parsed Linbo model entries into BotMux's shared DebugModelCapabilities shape. */
export function toLinboModelCapabilities(entries: readonly LinboParsedModelEntry[]): DebugModelCapabilities[] {
  const allowedEfforts = new Set<string>(LINBO_REASONING_EFFORTS);
  return entries.map(entry => {
    const displayName = formatLinboDisplayName(entry);
    const reasoningEfforts = entry.supportedEffortLevels !== undefined
      ? entry.supportedEffortLevels.filter(level => isCodexReasoningEffort(level) && allowedEfforts.has(level))
      : undefined;
    const defaultReasoningEffort = entry.defaultEffortLevel
      && reasoningEfforts?.includes(entry.defaultEffortLevel)
      ? entry.defaultEffortLevel
      : undefined;
    return {
      slug: entry.id,
      ...(displayName ? { displayName } : {}),
      serviceTiers: [],
      ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    };
  });
}

async function execLinboProbe(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv | undefined,
  timeoutMs: number,
): Promise<{ stdout: string; err: (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) | null }> {
  try {
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync(bin, [...args], {
      ...(env ? { env } : {}),
      timeout: timeoutMs,
      maxBuffer: LINBO_MODEL_DETECT_MAX_BUFFER,
      windowsHide: true,
    });
    return { stdout: String(stdout), err: null };
  } catch (err) {
    return {
      stdout: '',
      err: err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null },
    };
  }
}

/**
 * Native Linbo CLI adapter — drives local `linbo -p - --json` via `linbo-runner`.
 * Supports cloud models (`ap/<id>`), local models (`local`, `local:<id>`), paired peers
 * (`<id>@<peer>`), hybrid (`hybrid:<cloud-id>`), native session resume (`--resume`),
 * thinking level (`--thinking`), and direct local image/file attachments (`-a`).
 */
export function createLinboAdapter(pathOverride?: string): CliAdapter {
  let cachedBin: string | undefined;
  const linboBin = (): string | undefined => {
    const raw = pathOverride?.trim();
    if (!raw) return undefined;
    return (cachedBin ??= resolveCommandEntry(raw));
  };

  const detectModelCapabilities = async (
    options?: { env?: NodeJS.ProcessEnv },
  ): Promise<readonly DebugModelCapabilities[] | null> => {
    const env = options?.env ?? process.env;
    const bin = linboBin() || env.LINBO_BIN?.trim() || 'linbo';
    const deadline = Date.now() + LINBO_MODEL_DETECT_TIMEOUT_MS;
    const remainingMs = (): number | null => {
      const left = Math.floor(deadline - Date.now());
      return left >= 1 ? left : null;
    };

    const primaryTimeout = remainingMs();
    if (primaryTimeout === null) return null;
    const chatRes = await execLinboProbe(bin, ['chat', 'models', '--json'], env, primaryTimeout);
    if (!chatRes.err) {
      const chatCatalog = parseLinboChatModelsCatalog(chatRes.stdout);
      if (chatCatalog) {
        const capabilities = toLinboModelCapabilities(chatCatalog.models);
        return capabilities.length > 0 ? capabilities : null;
      }
    } else if (chatRes.err.code === 'ENOENT' || chatRes.err.killed) {
      return null;
    }

    // Legacy fallback for Linbo < 0.2.10 where `linbo chat models --json` does not exist.
    const fallbackTimeout = remainingMs();
    if (fallbackTimeout === null) return null;
    const legacyRes = await execLinboProbe(bin, ['model', 'list', '--json'], env, fallbackTimeout);
    if (legacyRes.err) return null;
    const legacyCaps = toLinboModelCapabilities(parseLinboLegacyModelListEntries(legacyRes.stdout));
    return legacyCaps.length > 0 ? legacyCaps : null;
  };

  return {
    id: 'linbo',
    resolvedBin: process.execPath,
    allowExtraArgs: false,
    runnerFramedInput: true,
    reliableTurnTerminal: true,
    supportsProgramStatus: true,
    resumeRequiresCliSessionId: true,
    modelChoices: CLI_MODEL_CHOICES.linbo,

    sandboxExtraExecPaths() {
      const bin = linboBin();
      return bin ? [bin] : [];
    },

    buildArgs({
      sessionId,
      resume,
      resumeSessionId,
      workingDir,
      model,
      reasoningEffort,
      turnTimeoutMs,
      botName,
      botOpenId,
      larkAppId,
      locale,
      noTransport,
    }) {
      const args = [
        runnerArgv0('linbo-runner', resolveRunnerPath('linbo-runner.js', {
          testOverrideEnv: 'BOTMUX_TEST_LINBO_RUNNER_PATH',
          fallback: 'dist',
        })),
        '--session-id', sessionId,
      ];
      const bin = linboBin();
      if (bin) args.push('--linbo-bin', bin);
      if (workingDir) args.push('--cwd', workingDir);
      if (resume && resumeSessionId) args.push('--resume-session-id', resumeSessionId);
      const selectedModel = model?.trim();
      if (selectedModel && selectedModel.toLowerCase() !== 'auto') {
        args.push('--model', selectedModel);
      }
      const selectedEffort = reasoningEffort?.trim().toLowerCase();
      if (selectedEffort
        && !isLinboLocalModel(selectedModel)
        && (LINBO_THINKING_LEVELS as readonly string[]).includes(selectedEffort)
        && isLinboThinkingLevel(selectedEffort)) {
        args.push('--reasoning-effort', selectedEffort);
      }
      if (turnTimeoutMs && turnTimeoutMs > 0) {
        args.push('--turn-timeout-ms', String(turnTimeoutMs));
      }
      args.push(...runnerIdentityArgs(botName, botOpenId, larkAppId));
      if (noTransport || isNativeGatewayCoreProcess()) args.push('--no-transport');
      pushOpt(args, '--locale', locale);
      return args;
    },

    buildResumeCommand({ cliSessionId }) {
      if (!cliSessionId) return null;
      return `linbo --resume '${cliSessionId.replace(/'/g, "'\\''")}'`;
    },

    async writeInput(pty: PtyHandle, content: string, context) {
      return writeRunnerInput(
        pty,
        '::botmux-linbo:',
        content,
        undefined,
        context?.turnId,
        undefined,
        undefined,
        context?.dispatchAttempt,
        RUNNER_INPUT_MAX_LINE_BYTES,
        context?.localImages,
      );
    },

    detectModelCapabilities,

    async detectModels(opts?: CliModelDetectionOptions): Promise<readonly string[] | null> {
      return capabilitySlugs(await detectModelCapabilities({ env: opts?.env }));
    },

    completionPattern: undefined,
    readyPattern: /›/,
    systemHints: [],
    // Linbo is a stdin print-mode CLI driven by linbo-runner; it does not render
    // the shared system-prompt/context builder itself. Leave injectsSessionContext
    // unset so session-manager injects the routing/identity/credential/sessionId
    // envelope inline into the framed prompt that the runner pipes to stdin.
    altScreen: false,
  };
}
