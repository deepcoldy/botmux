/** Opt-in Antigravity ACP adapter; native terminal sessions keep their existing adapter. */
import { capabilitySlugs } from './model-catalog-json.js';
import { detectAntigravityModelCapabilities } from './antigravity-models.js';
import { resolveCommandEntry } from './registry.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { writeRunnerInput } from './runner-input.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { AntigravitySessionLog } from '../../services/antigravity-session-fork.js';
import { antigravityModelDisallowsEffortFlag } from '../../services/codex-reasoning-effort.js';
import type { CliAdapter } from './types.js';

/** Create a framed-input adapter with no history polling or native TUI injection. */
export function createAntigravityAcpAdapter(pathOverride?: string): CliAdapter {
  let nativeBin: string | undefined;
  const executable = (): string => (nativeBin ??= resolveCommandEntry(pathOverride ?? 'agy'));
  const detectModelCapabilities: NonNullable<CliAdapter['detectModelCapabilities']> = options =>
    detectAntigravityModelCapabilities(executable(), options?.env);
  return {
    id: 'antigravity',
    mcpGateway: {
      configPath: '~/.gemini/config/mcp_config.json',
      format: 'antigravity-json',
    },
    resolvedBin: process.execPath,
    authPaths: ['~/.gemini'],
    sandboxExtraExecPaths: () => [executable()],
    allowExtraArgs: false,
    buildArgs({ sessionId, resume, resumeSessionId, workingDir, model, reasoningEffort, disableCliBypass, forkSession }) {
      if (disableCliBypass) throw new Error('Antigravity ACP currently requires auto-approved tools; use terminal transport for interactive permissions.');
      if (forkSession) throw new Error('Antigravity ACP does not support forks; use terminal transport or a new session.');
      // A warm reattach can predate the first native session id (empty-start
      // topic, or a first turn that failed before session/new returned). The
      // worker demotes cold resumes to fresh via missingExactResumeId; here we
      // only omit the flag so the surviving runner starts session/new on its
      // next turn instead of killing the reattach — same shape as minimax.
      const args = [runnerArgv0('antigravity-runner', resolveRunnerPath('antigravity-runner.js', {
        testOverrideEnv: 'BOTMUX_TEST_ANTIGRAVITY_RUNNER_PATH', fallback: 'dist',
      })), '--agy-bin', executable(), '--log-file', new AntigravitySessionLog(sessionId).path];
      if (workingDir) args.push('--cwd', workingDir);
      if (resume && resumeSessionId) args.push('--native-session-id', resumeSessionId);
      if (model?.trim()) args.push('--model', model.trim());
      // Wire-level guard mirrors the terminal adapter: -thinking ids,
      // parenthesized/hyphenated tier labels and orchestrator ids reject
      // standalone --effort even if a stale snapshot still carries a level; and
      // only the verified low/medium/high set is forwarded so a legacy
      // xhigh/max/ultra cannot reach the runner's thought_level validation.
      if (reasoningEffort
          && (reasoningEffort === 'low' || reasoningEffort === 'medium' || reasoningEffort === 'high')
          && !antigravityModelDisallowsEffortFlag(model)) {
        args.push('--effort', reasoningEffort);
      }
      return args;
    },
    resumeRequiresCliSessionId: true,
    buildResumeCommand({ cliSessionId }) { return cliSessionId ? `agy --conversation '${cliSessionId.replace(/'/g, "'\\''")}'` : null; },
    writeInput(pty, content, context) {
      if (!context?.turnId) return Promise.resolve({ submitted: false, submissionDisposition: 'untouched' as const });
      return writeRunnerInput(
        pty,
        '::botmux-antigravity:',
        content,
        undefined,
        context.turnId,
        undefined,
        undefined,
        context.dispatchAttempt,
        undefined,
        undefined,
        context.displayText,
      );
    },
    runnerFramedInput: true,
    reliableTurnTerminal: true,
    supportsTypeAhead: true,
    readyPattern: /^›\r?$/m,
    staticBusyPattern: /\[Antigravity ACP\] running…/,
    staticBusyClearPattern: /^›\r?$/m,
    deferFirstPromptTimeoutUntilReady: true,
    systemHints: BOTMUX_SHELL_HINTS,
    // agy runs hooks.json PreToolUse handlers under `agy acp` too: with the
    // ask hook, ask_question becomes a Lark question card instead of agy
    // posting the questions as plain text and ending the turn. The file is
    // global and shared with the terminal transport, so both declare it —
    // otherwise whether an ACP session gets cards would depend on which
    // transport happened to start first.
    hookInstall: { configPath: '~/.gemini/config/hooks.json', format: 'antigravity-hooks' },
    altScreen: false,
    modelChoices: CLI_MODEL_CHOICES.antigravity,
    detectModelCapabilities,
    async detectModels(options) {
      return capabilitySlugs(await detectModelCapabilities(options));
    },
  };
}
