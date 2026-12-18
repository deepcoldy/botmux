import { CLI_MODEL_CHOICES } from './model-choices.js';
import { detectModelsViaExec } from './model-catalog-json.js';
import { resolveCommandEntry } from './registry.js';
import { RUNNER_INPUT_MAX_LINE_BYTES, writeRunnerInput } from './runner-input.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { runnerIdentityArgs } from './shared-hints.js';
import { isNativeGatewayCoreProcess } from '../../core/runtime-mode.js';
import {
  LINBO_THINKING_LEVELS,
  isLinboThinkingLevel,
  parseLinboModelsJson,
} from '../../linbo-protocol.js';
import type { CliAdapter, CliModelDetectionOptions, PtyHandle } from './types.js';

function pushOpt(args: string[], key: string, value: string | undefined): void {
  if (value === undefined || value.length === 0) return;
  args.push(key, value);
}

/**
 * Native Linbo CLI adapter — drives local `linbo -p - --json` via `linbo-runner`.
 * Supports local models (`local`, `local:<id>`), hybrid (`hybrid:<cloud-id>`),
 * and cloud models, native session resume (`--resume`), thinking level (`--thinking`),
 * and direct local image/file attachments (`-a`).
 */
export function createLinboAdapter(pathOverride?: string): CliAdapter {
  let cachedBin: string | undefined;
  const linboBin = (): string | undefined => {
    const raw = pathOverride?.trim();
    if (!raw) return undefined;
    return (cachedBin ??= resolveCommandEntry(raw));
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
      if (selectedEffort && (LINBO_THINKING_LEVELS as readonly string[]).includes(selectedEffort) && isLinboThinkingLevel(selectedEffort)) {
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

    async detectModels(opts?: CliModelDetectionOptions): Promise<readonly string[] | null> {
      const bin = linboBin() || opts?.env?.LINBO_BIN?.trim() || process.env.LINBO_BIN?.trim() || 'linbo';
      return detectModelsViaExec(bin, ['model', 'list', '--json'], parseLinboModelsJson, opts?.env ?? process.env);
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
