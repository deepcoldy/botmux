import { join } from 'node:path';
import { codexHome } from '../../services/codex-paths.js';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { resolveCommandEntry } from './registry.js';
import { capabilitySlugs, type DebugModelCapabilities } from './model-catalog-json.js';
import { loadCodexServiceTierCatalog } from '../../services/codex-service-tier-catalog.js';
import type { CliAdapter, PtyHandle } from './types.js';
import { writeRunnerInput } from './runner-input.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { runnerIdentityArgs } from './shared-hints.js';
import { isNativeGatewayCoreProcess } from '../../core/runtime-mode.js';
import { readGlobalConfig } from '../../global-config.js';

function pushOpt(args: string[], key: string, value: string | undefined): void {
  if (value === undefined || value.length === 0) return;
  args.push(key, value);
}

export function createCodexAppAdapter(pathOverride?: string): CliAdapter {
  // Resolve the wrapped `codex` binary lazily, on first buildArgs (spawn time),
  // so constructing the adapter during `botmux setup` doesn't shell out via
  // resolveCommand. resolvedBin is the node runner, not codex itself.
  const rawCodexBin = pathOverride ?? 'codex';
  let cachedCodexBin: string | undefined;
  const detectModelCapabilities = async (
    options?: { env?: NodeJS.ProcessEnv },
  ): Promise<readonly DebugModelCapabilities[] | null> => {
    try {
      // Shares `cachedCodexBin` with the launch call sites, so discovery and
      // the app-server always use the same resolved binary.
      const codexBin = (cachedCodexBin ??= resolveCommandEntry(rawCodexBin));
      return await loadCodexServiceTierCatalog({ cliBin: codexBin, env: options?.env });
    } catch {
      return null;
    }
  };
  return {
    id: 'codex-app',
    // Use the same lazy config path as the standard Codex adapter.
    // Worker and gateway own transport and turn identity.
    mcpGateway: {
      get configPath(): string { return join(codexHome(), 'config.toml'); },
      format: 'codex-toml',
    },
    emitsStructuredRateLimit: true,
    // Whole ~/.codex kept REAL (see codex.ts): under the deny-by-default file
    // sandbox a path not in authPaths doesn't exist, so codex can't open its
    // SQLite state/log DBs and hangs ~57s then exits 1. Binding the dir real
    // gives working fcntl locks.
    authPaths: ['~/.codex'],
    resolvedBin: process.execPath,

    // resolvedBin is node-running-the-runner; the REAL codex is spawned later for
    // the app-server (codex-app-runner.ts). Declare it so the file sandbox can
    // re-expose its bin dir when it lives under /run (fnm/nvm) — else --tmpfs /run
    // masks it and the in-sandbox app-server spawn ENOENTs into a crash-loop. Same
    // lazy resolve+cache as buildArgs; only an executable path, never the cwd.
    //
    // Keep the same named entry for discovery and spawning. The sandbox
    // exposes the link topology separately from canonical read permissions.
    sandboxExtraExecPaths() {
      return [(cachedCodexBin ??= resolveCommandEntry(rawCodexBin))];
    },

    buildArgs({ sessionId, substituteReadOnly, guestGuard, resume, resumeSessionId, forkSession, quietResume, workingDir, botName, groupJoinPrompt, groupJoinTitleBootstrap, botOpenId, larkAppId, locale, model, codexAppResumePin, codexAppResumePinGateDrop, reasoningEffort, allowCodexReasoningCatalog, serviceTier, codexBrowser, disableCliBypass }) {
      const args = [
        runnerArgv0('codex-app-runner', resolveRunnerPath('codex-app-runner.js', { testOverrideEnv: 'BOTMUX_TEST_CODEX_APP_RUNNER_PATH' })),
        '--session-id', sessionId,
        // The runner hands this entry straight to spawn().
        '--codex-bin', (cachedCodexBin ??= resolveCommandEntry(rawCodexBin)),
      ];
      if (substituteReadOnly) {
        if (forkSession) throw new Error('Cannot fork an isolated Codex App substitute');
        // Ephemeral threads cannot be resumed, including after a daemon restart.
        args.push('--isolated-substitute');
        pushOpt(args, '--cwd', workingDir);
        pushOpt(args, '--model', model);
        pushOpt(args, '--reasoning-effort', reasoningEffort);
        pushOpt(args, '--service-tier', serviceTier);
        return args;
      }
      if (resume && resumeSessionId) args.push('--thread-id', resumeSessionId);
      if (forkSession) {
        if (!resume || !resumeSessionId) throw new Error('Missing Codex App fork source');
        args.push('--fork-thread');
      }
      if (quietResume) args.push('--strict-resume');
      if (disableCliBypass) args.push('--disable-cli-bypass');
      if (guestGuard) args.push('--guest-guard');
      pushOpt(args, '--cwd', workingDir);
      // The runner renders these into the app's <identity> (runnerIdentityArgs).
      args.push(...runnerIdentityArgs(botName, botOpenId, larkAppId));
      // The runner is a CLI child and never sees the native gateway marker: tell
      // it, so its instructions describe the channel gateway instead of Lark.
      if (isNativeGatewayCoreProcess()) args.push('--native-gateway');
      pushOpt(args, '--locale', locale);
      pushOpt(args, '--group-join-prompt', groupJoinPrompt);
      pushOpt(args, '--group-join-title-digest', groupJoinTitleBootstrap?.digest);
      pushOpt(args, '--group-join-title-length', groupJoinTitleBootstrap ? String(groupJoinTitleBootstrap.length) : undefined);
      pushOpt(args, '--title-prefix', readGlobalConfig().codexAppTitlePrefix);
      // Per-turn overrides (async trigger API). The runner injects them into the
      // app-server thread/start (model + config.model_reasoning_effort).
      pushOpt(args, '--model', model && model.trim() ? model.trim() : undefined);
      pushOpt(args, '--reasoning-effort', reasoningEffort);
      if (resume && resumeSessionId && !forkSession && model && codexAppResumePin) {
        args.push('--resume-pin', codexAppResumePin);
        // Worker gate verdict for a rejected effort; runner honors it for
        // notices/fallback instead of re-running a weaker second gate.
        if (codexAppResumePinGateDrop) {
          args.push('--resume-pin-gate-drop', JSON.stringify(codexAppResumePinGateDrop));
        }
      }
      // Only a missing-thread resume fallback probes in the runner. Fresh
      // starts were already judged by the worker; successful resumes use the
      // thread's persisted effort and must not probe at all.
      if (allowCodexReasoningCatalog === false) args.push('--codex-reasoning-catalog', 'off');
      pushOpt(args, '--service-tier', serviceTier);
      // The browser runs in this runner, where the tool hook never sees it.
      if (guestGuard) return args;
      pushOpt(args, '--browser-family', codexBrowser?.family);
      pushOpt(args, '--browser-plugin-root', codexBrowser?.pluginRoot);
      if (codexBrowser?.extensions?.length) pushOpt(args, '--browser-extensions', JSON.stringify(codexBrowser.extensions));
      if (codexBrowser?.autoApproveOrigins === true) args.push('--browser-auto-approve-origins');
      return args;
    },

    // 与 codex CLI 同一模型目录（app-server 后端就是 codex binary）：静态列表是
    // `codex debug models` visibility=list 的快照；live 成功时只使用 live 目录。
    modelChoices: CLI_MODEL_CHOICES['codex-app'],
    // resolvedBin 是 runner；能力探测使用其实际启动的 Codex binary。
    detectModelCapabilities,

    async detectModels(): Promise<readonly string[] | null> {
      return capabilitySlugs(await detectModelCapabilities());
    },

    buildResumeCommand() {
      // Codex App threads are resumed through the app-server protocol by
      // botmux. There is not yet a stable user-facing CLI deeplink for a
      // precise desktop thread.
      return null;
    },

    async writeInput(pty: PtyHandle, content: string, context) {
      // Chunked + throttled stdin injection — a single send-keys of the whole
      // (potentially ~20KB) control line overruns the pane pty input buffer and
      // gets dropped. See runner-input.ts.
      return writeRunnerInput(
        pty,
        '::botmux-codex-app:',
        content,
        undefined,
        context?.turnId,
        context?.upgradeSteerToken
          ? {
              upgradeSteerToken: context.upgradeSteerToken,
              ...(context?.codexAppSubstituteKey ? { substituteKey: context.codexAppSubstituteKey } : {}),
            }
          : context?.codexAppSubstituteKey ? { substituteKey: context.codexAppSubstituteKey }
          : context?.codexAppReceiveSteer ? { receiveOnly: true } : context?.codexAppSteerable,
        context?.trustedCaller,
      );
    },

    async writeStructuredInput(pty, content, codexAppInput, context) {
      // The legacy prompt remains in the control payload as a compatibility
      // fallback. The runner uses the sidecar only on supported app-server
      // versions and never reverse-parses the XML-ish legacy envelope.
      return writeRunnerInput(
        pty,
        '::botmux-codex-app:',
        content,
        codexAppInput,
        context?.turnId,
        context?.upgradeSteerToken
          ? {
              upgradeSteerToken: context.upgradeSteerToken,
              ...(context?.codexAppSubstituteKey ? { substituteKey: context.codexAppSubstituteKey } : {}),
            }
          : context?.codexAppSubstituteKey ? { substituteKey: context.codexAppSubstituteKey }
          : context?.codexAppReceiveSteer ? { receiveOnly: true } : context?.codexAppSteerable,
        context?.trustedCaller,
      );
    },

    supportsTypeAhead: true,
    completionPattern: undefined,
    readyPattern: /[›»]/,
    systemHints: [],
    injectsSessionContext: true,
    altScreen: false,
  };
}
