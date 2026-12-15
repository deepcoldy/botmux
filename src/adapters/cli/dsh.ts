import { detectModelsViaExec } from './model-catalog-json.js';
import { parseDshModels } from '../../dsh-runner-config.js';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { resolveCommandEntry } from './registry.js';
import type { CliAdapter, PtyHandle } from './types.js';
import { writeRunnerInput } from './runner-input.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { runnerIdentityArgs } from './shared-hints.js';
import { isNativeGatewayCoreProcess } from '../../core/runtime-mode.js';
import { ensureDshQuestionBridgePatch, type DshQuestionBridgePatch } from '../dsh-question-bridge.js';

function pushOpt(args: string[], key: string, value: string | undefined): void {
  if (value === undefined || value.length === 0) return;
  args.push(key, value);
}

function configuredDshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
}

function dshAuthPaths(): string[] {
  const configured = process.env.DSH_HOME?.trim();
  return configured ? ['~/.dsh', configured] : ['~/.dsh'];
}

export function createDshAdapter(pathOverride?: string): CliAdapter {
  // Resolve the wrapped `dsh` binary lazily, on first buildArgs
  // (spawn time), so constructing the adapter during `botmux setup` doesn't
  // shell out via resolveCommand. resolvedBin is the node runner, not dsh
  // itself.
  const rawDshBin = pathOverride ?? 'dsh';
  let cachedDshBin: string | undefined;
  let cachedBridge: DshQuestionBridgePatch | null | undefined;
  const bridgePatch = () => (cachedBridge ??= ensureDshQuestionBridgePatch({ cliId: 'dsh' }));
  return {
    id: 'dsh',
    // The runner reads the composed profile + .credentials.yaml and writes
    // its generated composition + sessions under ~/.dsh/profiles/ and
    // ~/.dsh/sessions/botmux/. Keep the whole native dsh home REAL under the
    // file sandbox so both survive (see adapters CLAUDE.md sandbox notes).
    // Pre-created in buildArgs so the sandbox's keepExisting filter doesn't
    // drop it.
    get authPaths(): string[] { return dshAuthPaths(); },
    resolvedBin: process.execPath,

    // Declare the named second-stage entry. Sandbox grants use its canonical
    // target; alias topology preserves the path handed to --dsh-bin.
    sandboxExtraExecPaths() {
      return [(cachedDshBin ??= resolveCommandEntry(rawDshBin))];
    },

    sandboxReadonlyPaths() {
      const bridge = bridgePatch();
      return bridge ? [bridge.readonlyRoot] : [];
    },

    buildArgs({ sessionId, resume, resumeSessionId, workingDir, botName, botOpenId, larkAppId, locale, model, turnTimeoutMs, dshProfile }) {
      // Pre-create the native dsh home + sessions subdir in the real HOME
      // before the worker enters the sandbox: the sandbox's keepExisting
      // filter drops authPaths that don't exist yet, and the runner can't
      // create them from inside.
      const dshHome = join(homedir(), '.dsh');
      const activeDshHome = configuredDshHome();
      mkdirSync(dshHome, { recursive: true });
      mkdirSync(activeDshHome, { recursive: true });
      mkdirSync(join(activeDshHome, 'profiles'), { recursive: true });
      mkdirSync(join(activeDshHome, 'sessions', 'botmux'), { recursive: true });
      const args = [
        runnerArgv0('dsh-runner', resolveRunnerPath('dsh-runner.js', { testOverrideEnv: 'BOTMUX_TEST_DSH_RUNNER_PATH' })),
        '--session-id', sessionId,
        '--dsh-bin', (cachedDshBin ??= resolveCommandEntry(rawDshBin)),
      ];
      if (resume) {
        args.push('--resume');
        pushOpt(args, '--resume-session-id', resumeSessionId);
      }
      pushOpt(args, '--cwd', workingDir);
      // Native gateway core: display name only, never an open_id (runnerIdentityArgs).
      args.push(...runnerIdentityArgs(botName, botOpenId, larkAppId));
      // The runner is a CLI child and never sees the native gateway marker: tell
      // it, so its first-turn preamble describes the channel gateway, not Feishu.
      if (isNativeGatewayCoreProcess()) args.push('--native-gateway');
      pushOpt(args, '--locale', locale);
      pushOpt(args, '--model', model && model.trim() ? model.trim() : undefined);
      const profile = dshProfile && dshProfile.trim() ? dshProfile.trim() : 'botmux';
      pushOpt(args, '--dsh-profile', profile);
      // Legacy DSH has a single provider seat. Only auto-inject into the
      // botmux-owned default profile where we know no user question provider is
      // present; custom profiles may intentionally carry their own provider.
      const bridge = profile === 'botmux' ? bridgePatch() : null;
      pushOpt(args, '--bridge-patch', bridge?.patchPath);
      // No default turn timeout; admins may opt into an idle timeout per bot.
      pushOpt(args, '--turn-timeout-ms', typeof turnTimeoutMs === 'number' && turnTimeoutMs > 0
        ? String(turnTimeoutMs)
        : undefined);
      return args;
    },

    buildResumeCommand() {
      // dsh sessions live inside the runner's JSON-RPC connection; there is no
      // stable user-facing CLI deeplink to resume one.
      return null;
    },

    async writeInput(pty: PtyHandle, content: string, context) {
      // Chunked + throttled stdin injection — a single send-keys of the whole
      // (potentially large) control line overruns the pane pty input buffer.
      // See runner-input.ts.
      return writeRunnerInput(pty, '::botmux-dsh:', content, undefined, context?.turnId);
    },

    supportsTypeAhead: false,
    completionPattern: undefined,
    readyPattern: /›/,
    // The runner attaches stdin after the SDK handshake and exact restore.
    // The worker's 15s soft timeout must preserve input queued until then.
    deferFirstPromptTimeoutUntilReady: true,
    systemHints: [],
    injectsSessionContext: true,
    altScreen: false,
    modelChoices: CLI_MODEL_CHOICES['dsh'],
    detectModels(options) {
      const env = options?.env ?? process.env;
      const home = env.DSH_HOME?.trim() || (env.HOME && join(env.HOME, '.dsh'));
      if (!home) return Promise.resolve(null);
      const profile = options?.dshProfile?.trim() || 'botmux';
      // Resolve through the same rc-aware entry as buildArgs/launch: a bare
      // `dsh` installed only via .bashrc/.zshrc must be found here too, or the
      // probe ENOENTs and silently falls back to the two built-in models.
      const bin = cachedDshBin ??= resolveCommandEntry(rawDshBin);
      // Only expose IDs. The composed profile may also contain credentials.
      return detectModelsViaExec(bin, ['--profile', profile, '--dump-config'],
        stdout => parseDshModels(stdout, home), env);
    },
  };
}
