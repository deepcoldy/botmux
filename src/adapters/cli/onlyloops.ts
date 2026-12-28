import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { ONLYLOOPS_REASONING_EFFORTS, type CodexReasoningEffort } from '../../services/codex-reasoning-effort.js';
import { detectModelsViaExec } from './model-catalog-json.js';
import { resolveCommandEntry } from './registry.js';
import { isExecutablePathReference, resolveExecutableForInspection } from './executable-inspection.js';
import { buildBotmuxSystemPromptText } from './shared-hints.js';
import { RUNNER_INPUT_MAX_LINE_BYTES, writeRunnerInput } from './runner-input.js';
import { runnerArgv0 } from '../../core/self-spawn.js';
import { resolveRunnerPath } from './runner-path.js';
import { locateExecutable } from '../../utils/executable.js';
import { builtinSkillBlockForInjectsSessionContext } from '../../skills/injection-mode.js';
import { whiteboardEnabled } from '../../services/whiteboard-store.js';
import { GOAL_ENV } from '../../workflows/v3/contract.js';
import type { CliAdapter } from './types.js';

import { onlyloopsDataDir, onlyloopsDefaultDataDir } from '../../services/onlyloops-usage.js';
export { onlyloopsDataDir };

/** Find the enclosing `onlyloops` package root for read-only sandbox binding. */
function onlyloopsPackageRoot(bin: string): string | undefined {
  if (!isAbsolute(bin)) return undefined;
  for (let dir = dirname(bin); ; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        return JSON.parse(readFileSync(manifest, 'utf8')).name === 'onlyloops' ? dir : undefined;
      } catch {
        return undefined;
      }
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** Parse `onlyloops providers --json` into unique model slugs (credentialed providers first). */
export function parseOnlyLoopsProvidersModels(stdout: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries = parsed
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))
    .slice()
    .sort((a, b) => {
      const credDiff = Number(b.hasCredential === true) - Number(a.hasCredential === true);
      if (credDiff !== 0) return credDiff;
      const prioA = typeof a.priority === 'number' ? a.priority : 0;
      const prioB = typeof b.priority === 'number' ? b.priority : 0;
      return prioB - prioA;
    });

  const seen = new Set<string>();
  const models: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    models.push(trimmed);
  };

  for (const entry of entries) {
    if (Array.isArray(entry.models)) {
      for (const m of entry.models) push(m);
    }
    push(entry.defaultModel);
  }
  return models;
}

/**
 * Built-in OnlyLoops adapter driven over a persistent OnlyLoops ACP v1 stdio server (`onlyloops acp`).
 * Keeps OnlyLoops completely host-agnostic while giving botmux deterministic turn termination,
 * exact session resume (`session/load`), persistent MCP connections, and 4-bucket token usage reporting.
 */
export function createOnlyLoopsAdapter(pathOverride?: string): CliAdapter {
  const rawBin = pathOverride ?? 'onlyloops';
  let cachedBin: string | undefined;
  let dataDir = onlyloopsDataDir();
  const configOverride = (env: NodeJS.ProcessEnv) => {
    const path = env.ONLYLOOPS_MCP_CONFIG?.trim();
    return path ? resolve(path) : undefined;
  };
  let explicitMcpConfig = configOverride(process.env);
  let nodeBin: string | undefined;
  let inspectionCwd: string | undefined;
  let inspectionEnv: NodeJS.ProcessEnv | undefined;
  const nativeBin = (): string => (cachedBin ??= resolveCommandEntry(rawBin));
  const realBin = (): string => {
    const entry = nativeBin();
    return resolveExecutableForInspection(entry, { cwd: inspectionCwd, env: inspectionEnv }) ?? entry;
  };
  const sandboxBin = (): string => isExecutablePathReference(nativeBin()) ? nativeBin() : realBin();

  return {
    id: 'onlyloops',
    mcpGateway: {
      get configPath(): string {
        return explicitMcpConfig ?? join(dataDir, 'mcp.json');
      },
      format: 'onlyloops-json',
    },
    resolvedBin: process.execPath,
    get authPaths() {
      return [dataDir];
    },
    allowExtraArgs: false,
    sandboxExtraExecPaths() {
      return [sandboxBin(), ...(nodeBin ? [nodeBin] : [])];
    },
    sandboxReadonlyPaths() {
      const pkgRoot = onlyloopsPackageRoot(realBin());
      return pkgRoot ? [pkgRoot] : [];
    },
    buildArgs({
      resume,
      resumeSessionId,
      workingDir,
      model,
      reasoningEffort,
      turnTimeoutMs,
      forkSession,
      baseEnv,
      envUnset,
      mcpGatewayActive,
      env,
      locale,
      botName,
      botOpenId,
      larkAppId,
      noTransport,
      attentionSendSupported,
      triggerUserAuth,
      larkToolAppId,
      replyDelivery,
      solo,
      leadOnly,
      promptInjection,
      readIsolation,
    }) {
      if (forkSession && (!resume || !resumeSessionId)) {
        throw new Error('OnlyLoops ACP session fork requires an existing native session ID.');
      }
      const inherited = { ...(baseEnv ?? process.env) };
      for (const key of envUnset ?? []) delete inherited[key];
      const nativeEnv = { ...inherited, ...env };
      dataDir = onlyloopsDataDir(nativeEnv);
      inspectionCwd = workingDir ?? process.cwd();
      inspectionEnv = nativeEnv;
      const sessionsDir = join(dataDir, 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      nodeBin = undefined;
      if (onlyloopsPackageRoot(realBin())) {
        const node = locateExecutable('node', nativeEnv);
        if (!node) throw new Error('OnlyLoops requires node on PATH.');
        nodeBin = realpathSync(node);
      }

      const args = [
        runnerArgv0('onlyloops-runner', resolveRunnerPath('onlyloops-runner.js', {
          testOverrideEnv: 'BOTMUX_TEST_ONLYLOOPS_RUNNER_PATH',
          fallback: 'dist',
        })),
        '--onlyloops-bin', nativeBin(),
        '--sessions-dir', sessionsDir,
      ];
      if (nodeBin) args.push('--node-bin', nodeBin);
      if (workingDir) args.push('--cwd', workingDir);
      if (resume && resumeSessionId) {
        args.push(forkSession ? '--fork-from' : '--native-session-id', resumeSessionId);
      }
      const selectedModel = model?.trim();
      if (selectedModel && selectedModel.toLowerCase() !== 'auto') {
        args.push('--model', selectedModel);
      }
      const selectedEffort = reasoningEffort?.trim().toLowerCase();
      if (selectedEffort && ONLYLOOPS_REASONING_EFFORTS.includes(selectedEffort as CodexReasoningEffort)) {
        args.push('--reasoning-effort', selectedEffort);
      }
      if (turnTimeoutMs && turnTimeoutMs > 0) {
        args.push('--turn-timeout-ms', String(turnTimeoutMs));
      }
      explicitMcpConfig = configOverride(nativeEnv);
      const defaultMcpConfig = join(dataDir, 'mcp.json');
      if (explicitMcpConfig) {
        args.push('--mcp-config', explicitMcpConfig);
      } else if (dataDir !== onlyloopsDefaultDataDir(nativeEnv) && (mcpGatewayActive || existsSync(defaultMcpConfig))) {
        // Only pin --mcp-config when ONLYLOOPS_HOME diverges from ~/.onlyloops,
        // preserving OnlyLoops's default user + project (.onlyloops/mcp.json) merge otherwise.
        args.push('--mcp-config', defaultMcpConfig);
      }
      const explicitMcpOAuth = nativeEnv.ONLYLOOPS_MCP_OAUTH_TOKENS?.trim();
      if (explicitMcpOAuth) {
        args.push('--mcp-oauth-tokens', resolve(explicitMcpOAuth));
      }
      if (promptInjection !== 'none') {
        const systemPrompt = buildBotmuxSystemPromptText({
          locale,
          botName,
          botOpenId,
          larkAppId,
          noTransport,
          attentionSendSupported,
          triggerUserAuth,
          larkToolAppId,
          // v3 workflow nodes settle via `botmux send`, so keep send wording even
          // when the underlying bot defaults/configures `replyDelivery: 'transcript'`.
          replyDelivery: process.env[GOAL_ENV.V3_MARKER] === '1' ? 'send' : replyDelivery,
          solo,
          leadOnly,
          builtinSkillBlock: builtinSkillBlockForInjectsSessionContext(larkAppId, locale, {
            asksViaHook: false,
            whiteboardEnabled: whiteboardEnabled(),
            launch: {
              cliId: 'onlyloops',
              backendType: 'tmux',
              redirected: readIsolation === true,
            },
          }),
          cliId: 'onlyloops',
        });
        if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
      }
      return args;
    },
    buildSessionRenameFrame(title, sessionId, requestId) {
      const payload = JSON.stringify({ type: 'rename', requestId, sessionId, title });
      return `::botmux-onlyloops:${Buffer.from(payload).toString('base64')}\n`;
    },
    resumeRequiresCliSessionId: true,
    buildResumeCommand({ cliSessionId }) {
      if (!cliSessionId) return null;
      return `onlyloops --session '${cliSessionId.replace(/'/g, "'\\''")}'`;
    },
    writeInput(pty, content, context) {
      return writeRunnerInput(
        pty,
        '::botmux-onlyloops:',
        content,
        undefined,
        context?.turnId,
        undefined,
        undefined,
        context?.dispatchAttempt,
        RUNNER_INPUT_MAX_LINE_BYTES,
        context?.localImages,
        context?.displayText,
      );
    },
    runnerFramedInput: true,
    reliableTurnTerminal: true,
    supportsProgramStatus: true,
    // OnlyLoops ACP supports mid-turn `session/steer` (with sequential queue fallback).
    supportsTypeAhead: true,
    injectsSessionContext: true,
    readyPattern: /^›\r?$/m,
    staticBusyPattern: /\[OnlyLoops\] running…/,
    staticBusyClearPattern: /^›\r?$/m,
    deferFirstPromptTimeoutUntilReady: true,
    systemHints: [],
    altScreen: false,
    modelChoices: CLI_MODEL_CHOICES.onlyloops,
    async detectModels(options) {
      return detectModelsViaExec(
        nativeBin(),
        ['providers', '--json'],
        parseOnlyLoopsProvidersModels,
        options?.env ?? process.env,
      );
    },
  };
}
