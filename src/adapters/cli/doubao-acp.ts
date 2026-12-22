/** Opt-in Doubao ACP adapter; native terminal sessions keep their existing adapter. */
import { createDoubaoAdapter } from './doubao.js';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { resolveCommandEntry } from './registry.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { RUNNER_INPUT_MAX_LINE_BYTES, writeRunnerInput } from './runner-input.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import { DOUBAO_REASONING_EFFORTS } from '../../services/codex-reasoning-effort.js';
import type { CliAdapter } from './types.js';

const DOUBAO_EFFORTS = new Set<string>(DOUBAO_REASONING_EFFORTS);

/** Create a framed-input adapter with no TUI reads, assignment scanning, or
 * trajectory export fallback. The native session id comes from session/new. */
export function createDoubaoAcpAdapter(pathOverride?: string): CliAdapter {
  const terminal = createDoubaoAdapter(pathOverride);
  let nativeBin: string | undefined;
  const executable = (): string => (nativeBin ??= resolveCommandEntry(pathOverride ?? 'doubao'));
  return {
    id: 'doubao',
    resolvedBin: process.execPath,
    authPaths: ['~/.doubao-cli', '~/.local/share/doubao_cli'],
    sandboxExtraExecPaths: () => [executable()],
    allowExtraArgs: false,
    spawnEnv: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' },
    buildArgs({ resume, resumeSessionId, workingDir, model, reasoningEffort, disableCliBypass, additionalDirs }) {
      if (disableCliBypass) {
        throw new Error('Doubao ACP currently requires auto-approved tools; use terminal transport for interactive permissions.');
      }
      const args = [runnerArgv0('doubao-runner', resolveRunnerPath('doubao-runner.js', {
        testOverrideEnv: 'BOTMUX_TEST_DOUBAO_RUNNER_PATH', fallback: 'dist',
      })), '--doubao-bin', executable(), '--permission-mode', 'bypass_permissions'];
      if (workingDir) args.push('--cwd', workingDir);
      if (resume && resumeSessionId) args.push('--native-session-id', resumeSessionId);
      if (model?.trim()) args.push('--model', model.trim());
      if (reasoningEffort && DOUBAO_EFFORTS.has(reasoningEffort)) args.push('--effort', reasoningEffort);
      for (const dir of additionalDirs ?? []) args.push('--additional-dir', dir);
      return args;
    },
    resumeRequiresCliSessionId: true,
    buildResumeCommand(opts) { return terminal.buildResumeCommand!(opts); },
    writeInput(pty, content, context) {
      if (!context?.turnId) return Promise.resolve({ submitted: false, submissionDisposition: 'untouched' as const });
      return writeRunnerInput(
        pty, '::botmux-doubao:', content, undefined, context.turnId,
        undefined, undefined, context.dispatchAttempt, RUNNER_INPUT_MAX_LINE_BYTES,
      );
    },
    runnerFramedInput: true,
    reliableTurnTerminal: true,
    supportsTypeAhead: false,
    readyPattern: /^›\r?$/m,
    staticBusyPattern: /\[Doubao ACP\] running…/,
    staticBusyClearPattern: /^›\r?$/m,
    deferFirstPromptTimeoutUntilReady: true,
    supportsProgramStatus: true,
    systemHints: BOTMUX_SHELL_HINTS,
    altScreen: false,
    skillsDir: '~/Doubao/skills',
    modelChoices: CLI_MODEL_CHOICES.doubao,
    async detectModels(options) { return terminal.detectModels!(options); },
    async detectModelCapabilities(options) { return terminal.detectModelCapabilities!(options); },
  };
}
