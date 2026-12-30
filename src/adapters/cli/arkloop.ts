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
  ARKLOOP_REASONING_EFFORTS,
  isArkLoopReasoningEffort,
  parseArkLoopModelsCatalog,
  type ArkLoopParsedModelEntry,
} from '../../arkloop-protocol.js';
import { isCodexReasoningEffort } from '../../services/codex-reasoning-effort.js';
import type { CliAdapter, CliModelDetectionOptions, PtyHandle } from './types.js';

const ARKLOOP_MODEL_DETECT_TIMEOUT_MS = 10_000;
const ARKLOOP_MODEL_DETECT_MAX_BUFFER = 8 * 1024 * 1024;

function pushOpt(args: string[], key: string, value: string | undefined): void {
  if (value === undefined || value.length === 0) return;
  args.push(key, value);
}

/** Convert parsed `arkloop models --json` entries into BotMux's DebugModelCapabilities shape. */
export function toArkLoopModelCapabilities(
  entries: readonly ArkLoopParsedModelEntry[],
): DebugModelCapabilities[] {
  const allowedEfforts = new Set<string>(ARKLOOP_REASONING_EFFORTS);
  return entries.map(entry => {
    const cleanLabel = sanitizeCatalogDisplayName(entry.label);
    const displayName = cleanLabel && cleanLabel !== entry.id ? cleanLabel : undefined;
    const reasoningEfforts = entry.reasoningEfforts !== undefined
      ? entry.reasoningEfforts.filter(level => isCodexReasoningEffort(level) && allowedEfforts.has(level))
      : undefined;
    const defaultReasoningEffort = entry.defaultReasoningEffort
      && reasoningEfforts?.includes(entry.defaultReasoningEffort)
      ? entry.defaultReasoningEffort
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

async function execArkLoopProbe(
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
      maxBuffer: ARKLOOP_MODEL_DETECT_MAX_BUFFER,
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
 * Native ArkLoop CLI adapter (`@byted/arkloop`) — drives a persistent
 * `arkloop acp` JSON-RPC v1 stdio server via `arkloop-runner`.
 * Supports native Agent Plan SSO delegation, multi-family model alignment
 * (Seed / Codex GPT-6 / DeepSeek / Kimi / GLM), per-model reasoning effort,
 * native session resume, and direct image attachments.
 */
export function createArkLoopAdapter(pathOverride?: string): CliAdapter {
  let cachedBin: string | undefined;
  const arkloopBin = (): string | undefined => {
    const raw = pathOverride?.trim();
    if (!raw) return undefined;
    return (cachedBin ??= resolveCommandEntry(raw));
  };

  const detectModelCapabilities = async (
    options?: { env?: NodeJS.ProcessEnv },
  ): Promise<readonly DebugModelCapabilities[] | null> => {
    const env = options?.env ?? process.env;
    const bin = arkloopBin() || env.ARKLOOP_BIN?.trim() || 'arkloop';
    const res = await execArkLoopProbe(bin, ['models', '--json'], env, ARKLOOP_MODEL_DETECT_TIMEOUT_MS);
    if (res.err) return null;
    const entries = parseArkLoopModelsCatalog(res.stdout);
    return entries.length > 0 ? toArkLoopModelCapabilities(entries) : null;
  };

  return {
    id: 'arkloop',
    resolvedBin: process.execPath,
    allowExtraArgs: false,
    runnerFramedInput: true,
    reliableTurnTerminal: true,
    supportsProgramStatus: true,
    resumeRequiresCliSessionId: true,
    modelChoices: CLI_MODEL_CHOICES.arkloop,
    // Keep ArkLoop's SQLite state/config dir and ByteCloud SSO credential dir
    // bound real under BotMux file sandbox so login state & sessions persist.
    authPaths: ['~/.ark-agent-loop', '~/.arkcli-bytecloud'],

    sandboxExtraExecPaths() {
      const bin = arkloopBin() || process.env.ARKLOOP_BIN?.trim();
      return bin ? [bin] : [];
    },

    buildArgs({
      sessionId,
      resume,
      resumeSessionId,
      workingDir,
      model,
      reasoningEffort,
      disableCliBypass,
      turnTimeoutMs,
      botName,
      botOpenId,
      larkAppId,
      locale,
      noTransport,
    }) {
      const args = [
        runnerArgv0('arkloop-runner', resolveRunnerPath('arkloop-runner.js', {
          testOverrideEnv: 'BOTMUX_TEST_ARKLOOP_RUNNER_PATH',
          fallback: 'dist',
        })),
        '--session-id', sessionId,
      ];
      const bin = arkloopBin();
      if (bin) args.push('--arkloop-bin', bin);
      if (workingDir) args.push('--cwd', workingDir);
      if (resume && resumeSessionId) args.push('--resume-session-id', resumeSessionId);
      const selectedModel = model?.trim();
      if (selectedModel && selectedModel.toLowerCase() !== 'auto') {
        args.push('--model', selectedModel);
      }
      const selectedEffort = reasoningEffort?.trim().toLowerCase();
      if (selectedEffort && isArkLoopReasoningEffort(selectedEffort)) {
        args.push('--reasoning-effort', selectedEffort);
      }
      if (disableCliBypass) args.push('--disable-cli-bypass');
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
      return `arkloop resume '${cliSessionId.replace(/'/g, "'\\''")}'`;
    },

    async writeInput(pty: PtyHandle, content: string, context) {
      return writeRunnerInput(
        pty,
        '::botmux-arkloop:',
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
    altScreen: false,
  };
}
