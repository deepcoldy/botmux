import { parseSandboxNetworkPolicy } from '../../core/sandbox-network-policy.js';
import { sandboxWithholdsBotSecret } from '../../adapters/cli/sandbox-mode.js';
/**
 * Shared v3 bot resolution — selector → BotConfig → BotSnapshot.
 *
 * The daemon-driven run path (`daemon-run.ts`) and the standalone CLI path
 * (`cli-run.ts`) both turn a `--bot`/node.bot selector into the `BotSnapshot`
 * the runtime freezes per node.  This module is the single source of that
 * matching + working-dir fallback so the two entries can't drift.
 *
 * (cli-run.ts currently keeps equivalent local copies — codex's runtime file,
 * which this feature doesn't touch; dedupe it to this module next time that
 * file is edited.)
 */

import { cliSupportsConfigDir, normalizeCliConfigDir } from '../../core/cli-config-dir.js';
import { normalizeEnvPolicy } from '../../core/env-policy.js';
import { normalizeCredentialsSourceDir } from '../../services/cli-credential-source.js';
import { normalizeClaudeCodeMcpIsolationConfig } from '../../services/claude-mcp-isolation-policy.js';
import { effectiveDefaultWorkingDir, type BotConfig } from '../../bot-registry.js';
import {
  newSessionCodexInstanceState,
  type SessionCliInstanceBindingV1,
} from '../../services/codex-instance-pool.js';
import { isBackendVariantCliId, isCodexReasoningEffort } from '../../services/codex-reasoning-effort.js';
import { isGoalNode, isLoopNode, type V3Dag } from './dag.js';
import {
  V3_SUPPORTED_CLIS,
  isV3SupportedCli,
  type BotSnapshot,
} from './contract.js';

export function resolveBotConfig(selector: string | undefined, bots: BotConfig[]): BotConfig {
  if (!selector) {
    if (bots.length === 0) throw new Error('v3: bots.json has no bots — run `botmux setup` first');
    return bots[0]!;
  }
  // Stable identity always wins over a display-name collision. Saved Workflow
  // templates persist larkAppId; a bot named like another bot's app id must
  // never hijack that selector.
  const match = bots.find((b) => b.larkAppId === selector)
    ?? bots.find((b) => b.name === selector);
  if (!match) {
    const known = bots.map((b) => b.name ?? b.larkAppId).join(', ') || '(none)';
    throw new Error(`v3: no bot matches "${selector}" (known: ${known})`);
  }
  return match;
}

/** The configured working dir for a bot, before `~` expansion (the pool
 *  expands).  An explicit override wins over the bot's configured value. */
export function botWorkingDir(bot: BotConfig, override?: string): string {
  return override
    ?? effectiveDefaultWorkingDir(bot)
    ?? bot.workingDir
    ?? bot.workingDirs?.[0]
    ?? '~';
}

/** Freeze the three-tier sandboxPaths into a snapshot-safe copy, or undefined
 *  when the bot has no non-empty tier (so the field is omitted from the frozen
 *  snapshot and the worker's legacy fallback stays intact). */
function sandboxPathsSnapshot(
  sp: { readWrite?: string[]; readOnly?: string[]; deny?: string[] } | undefined,
): { readWrite?: string[]; readOnly?: string[]; deny?: string[] } | undefined {
  if (!sp) return undefined;
  const out: { readWrite?: string[]; readOnly?: string[]; deny?: string[] } = {};
  if (sp.readWrite?.length) out.readWrite = [...sp.readWrite];
  if (sp.readOnly?.length) out.readOnly = [...sp.readOnly];
  if (sp.deny?.length) out.deny = [...sp.deny];
  return Object.keys(out).length ? out : undefined;
}

export function workflowLarkSecretById(
  bots: readonly Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'larkTransport'>[],
): Map<string, string | undefined> {
  return new Map(bots.map(bot => [
    bot.larkAppId,
    bot.larkTransport?.mode === 'hosted' ? undefined : bot.larkAppSecret,
  ]));
}

/** BotConfig → BotSnapshot (the runtime-frozen, secret-free per-node identity). */
export function botToSnapshot(bot: BotConfig, workingDirOverride?: string): BotSnapshot {
  if (bot.codexProfile) throw new Error('Codex profile is not supported by v3 workflow; choose a Bot without a profile');
  // Workflow workers have no per-owner session, so they would get the bot-wide
  // BOT_HOME / attachment bucket — exactly what assistant mode isolates.
  if (bot.assistantMode === true) {
    throw new Error(`v3 workflow does not support personal-assistant mode; bot "${bot.name ?? bot.larkAppId}" has assistantMode=true`);
  }
  if (bot.disableCliBypass === true) {
    throw new Error(
      `v3 workflow requires CLI bypass permissions, but bot "${bot.name ?? bot.larkAppId}" ` +
      'has disableCliBypass=true. Use a workflow bot with bypass enabled, or remove/set this bot option to false',
    );
  }
  const instance = newSessionCodexInstanceState(bot, 'workflow');
  const credentialsSourceDir = normalizeCredentialsSourceDir(bot.credentialsSourceDir);
  return {
    ...(instance.cliInstanceBinding ? { cliInstanceBinding: instance.cliInstanceBinding, cliRuntime: instance.cliRuntime } : {}),
    larkAppId: bot.larkAppId,
    ...(bot.larkTransport?.mode === 'hosted' ? { larkHosted: true as const } : {}),
    ...(bot.envPolicy ? { envPolicy: normalizeEnvPolicy(bot.envPolicy) } : {}),
    cliId: bot.cliId,
    ...((instance.cliPathOverride ?? bot.cliPathOverride) ? { cliPathOverride: instance.cliPathOverride ?? bot.cliPathOverride } : {}),
    ...(credentialsSourceDir ? { credentialsSourceDir } : {}),
    // Same CLI gates as an ordinary session's first-fork freeze (worker-pool).
    ...(bot.cliConfigDir && cliSupportsConfigDir(bot.cliId) ? { cliConfigDir: bot.cliConfigDir } : {}),
    // Freeze the opt-in MCP isolation on the same claude-code gate as the
    // ordinary worker init, so workflow nodes cannot silently drop it.
    ...(bot.cliId === 'claude-code' && bot.claudeCode?.isolation
      ? { claudeCodeIsolation: bot.claudeCode.isolation }
      : {}),
    ...(bot.wrapperCli ? { wrapperCli: bot.wrapperCli } : {}),
    ...(bot.model ? { model: bot.model } : {}),
    ...(bot.modelBackendVariant && isBackendVariantCliId(bot.cliId)
      ? { modelBackendVariant: bot.modelBackendVariant } : {}),
    ...(bot.sandbox === true || bot.sandbox === 'oncall'
      ? { sandbox: true }
      : bot.sandbox === 'scratch' ? { sandbox: 'scratch' } : {}),
    ...(bot.sandbox === 'scratch' ? {
      ...(bot.scratchStorage ? { scratchStorage: bot.scratchStorage } : {}),
      ...(bot.scratchTmpfsSizeMb ? { scratchTmpfsSizeMb: bot.scratchTmpfsSizeMb } : {}),
      ...(bot.scratchDenyPaths?.length ? { scratchDenyPaths: [...bot.scratchDenyPaths] } : {}),
    } : {}),
    ...(sandboxPathsSnapshot(bot.sandboxPaths) ? { sandboxPaths: sandboxPathsSnapshot(bot.sandboxPaths)! } : {}),
    ...(bot.sandboxHidePaths?.length ? { sandboxHidePaths: [...bot.sandboxHidePaths] } : {}),
    ...(bot.sandboxReadonlyPaths?.length ? { sandboxReadonlyPaths: [...bot.sandboxReadonlyPaths] } : {}),
    ...(bot.sandboxNetwork === false ? { sandboxNetwork: false } : {}),
    ...(sandboxWithholdsBotSecret(bot) ? { sandboxWithholdBotSecret: true as const } : {}),
    ...(bot.sandboxNetworkPolicy ? { sandboxNetworkPolicy: structuredClone(bot.sandboxNetworkPolicy) } : {}),
    workingDir: botWorkingDir(bot, workingDirOverride),
  };
}

/**
 * Resolve every selector used by a DAG exactly once. Keys intentionally mirror
 * the runtime contract (`''` means the DAG's default bot); loop-body nodes use
 * their own selector or inherit the loop selector.
 */
export function freezeDagBotSnapshots(
  dag: V3Dag,
  bots: BotConfig[],
  opts: {
    defaultSelector?: string;
    workingDirOverride?: string;
    transformSnapshot?: (snapshot: BotSnapshot) => BotSnapshot;
  } = {},
): Map<string, BotSnapshot> {
  const snapshots = new Map<string, BotSnapshot>();
  const freeze = (selector: string | undefined): void => {
    const key = selector ?? '';
    if (snapshots.has(key)) return;
    const bot = resolveBotConfig(selector ?? opts.defaultSelector, bots);
    const baseSnapshot = botToSnapshot(bot, opts.workingDirOverride);
    const snapshot = opts.transformSnapshot?.(baseSnapshot) ?? baseSnapshot;
    if (!isV3SupportedCli(snapshot.cliId)) {
      throw new Error(
        `v3 workflow bot "${bot.name ?? bot.larkAppId}" uses unsupported CLI "${snapshot.cliId}" ` +
        `(supported: ${V3_SUPPORTED_CLIS.join(', ')})`,
      );
    }
    snapshots.set(key, snapshot);
  };

  for (const node of dag.nodes) {
    if (isGoalNode(node)) freeze(node.bot);
    if (isLoopNode(node)) {
      for (const bodyNode of node.body.nodes) freeze(bodyNode.bot ?? node.bot);
    }
  }
  return snapshots;
}

/** JSON-safe persisted shape used by `bots.snapshot.json`. */
export function serializeFrozenBotSnapshots(
  snapshots: ReadonlyMap<string, BotSnapshot>,
): Record<string, BotSnapshot> {
  return Object.fromEntries(snapshots);
}

/**
 * Validate the secret-free pinned bot snapshot artifact before a retry/resume
 * can hand it to the runtime. Unknown keys fail closed so credentials or
 * mutable permission flags cannot quietly creep into this run contract.
 */
export function parseFrozenBotSnapshots(raw: unknown, dag?: V3Dag): Map<string, BotSnapshot> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('bots.snapshot.json must be an object keyed by DAG bot selector');
  }
  const allowed = new Set([
    'larkAppId',
    'larkHosted',
    'cliInstanceBinding',
    'cliRuntime',
    'cliId',
    'cliPathOverride',
    'credentialsSourceDir',
    'cliConfigDir',
    'claudeCodeIsolation',
    'wrapperCli',
    'model',
    'reasoningEffort',
    'modelBackendVariant',
    'envPolicy',
    'sandbox',
    'sandboxPaths',
    'sandboxHidePaths',
    'sandboxReadonlyPaths',
    'sandboxNetwork',
    'sandboxNetworkPolicy',
    'sandboxWithholdBotSecret',
    'scratchStorage',
    'scratchTmpfsSizeMb',
    'scratchDenyPaths',
    'workingDir',
  ]);
  const snapshots = new Map<string, BotSnapshot>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}] must be an object`);
    }
    const obj = value as Record<string, unknown>;
    if (obj.envPolicy !== undefined) normalizeEnvPolicy(obj.envPolicy);
    if (obj.larkHosted !== undefined && obj.larkHosted !== true) {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].larkHosted must be true when present`);
    }
    if (obj.sandboxWithholdBotSecret !== undefined && obj.sandboxWithholdBotSecret !== true) {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].sandboxWithholdBotSecret must be true when present`);
    }
    const extra = Object.keys(obj).filter((field) => !allowed.has(field));
    if (extra.length > 0) {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}] has unsupported key(s): ${extra.join(', ')}`);
    }
    if (typeof obj.larkAppId !== 'string' || obj.larkAppId.length === 0) {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].larkAppId must be a non-empty string`);
    }
    if (typeof obj.cliId !== 'string' || !isV3SupportedCli(obj.cliId as BotSnapshot['cliId'])) {
      throw new Error(
        `bots.snapshot.json[${JSON.stringify(key)}].cliId must be one of ${V3_SUPPORTED_CLIS.join(', ')}`,
      );
    }
    if (typeof obj.workingDir !== 'string' || obj.workingDir.length === 0) {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].workingDir must be a non-empty string`);
    }
    for (const field of ['cliPathOverride', 'wrapperCli', 'model'] as const) {
      if (obj[field] !== undefined && typeof obj[field] !== 'string') {
        throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].${field} must be a string`);
      }
    }
    // Snapshot files are operator-editable artifacts: never trust their raw
    // spelling. Normalize again so replay gets the same absolute, ~-expanded
    // source path as the ordinary worker-pool path (and relative paths refuse).
    const credentialsSourceDir = normalizeCredentialsSourceDir(obj.credentialsSourceDir);
    if (obj.reasoningEffort !== undefined && !isCodexReasoningEffort(obj.reasoningEffort)) {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].reasoningEffort is invalid`);
    }
    // botToSnapshot only freezes these for CLIs that honor them; a replayed
    // artifact claiming otherwise was edited by hand and fails closed.
    let cliConfigDir: string | undefined;
    if (obj.cliConfigDir !== undefined) {
      if (!cliSupportsConfigDir(obj.cliId as string)) {
        throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].cliConfigDir is not supported for ${obj.cliId}`);
      }
      try {
        cliConfigDir = normalizeCliConfigDir(obj.cliConfigDir);
      } catch (error) {
        throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // MCP isolation is claude-code-only; re-normalize the frozen artifact so a
    // hand-edited replay cannot carry an unknown key / wrong type, and reject
    // it on another CLI rather than silently dropping a security control.
    let claudeCodeIsolation: BotSnapshot['claudeCodeIsolation'];
    if (obj.claudeCodeIsolation !== undefined) {
      try {
        claudeCodeIsolation = normalizeClaudeCodeMcpIsolationConfig(obj.claudeCodeIsolation);
      } catch (error) {
        throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].claudeCodeIsolation: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (claudeCodeIsolation && obj.cliId !== 'claude-code') {
        throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].claudeCodeIsolation is not supported for ${obj.cliId}`);
      }
    }
    if (obj.modelBackendVariant !== undefined) {
      if (obj.modelBackendVariant !== 'standard' && obj.modelBackendVariant !== 'max') {
        throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].modelBackendVariant must be standard or max`);
      }
      if (!isBackendVariantCliId(obj.cliId as string)) {
        throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].modelBackendVariant is not supported for ${obj.cliId}`);
      }
    }
    if (obj.sandboxNetwork !== undefined && typeof obj.sandboxNetwork !== 'boolean') {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].sandboxNetwork must be a boolean`);
    }
    // botToSnapshot freezes sandbox as true or the 'scratch' mode (the
    // BotSnapshot contract also allows 'off'/'oncall'); the old boolean-only
    // check rejected the legitimate sandbox:'scratch' replay and made the
    // reconstruction branch unreachable (#3833).
    if (
      obj.sandbox !== undefined
      && typeof obj.sandbox !== 'boolean'
      && !['off', 'oncall', 'scratch'].includes(obj.sandbox as string)
    ) {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].sandbox must be a boolean or one of off/oncall/scratch`);
    }
    // Scratch fields are only meaningful (and only ever frozen) together with
    // sandbox:'scratch'; validate their shapes fail-closed for operator-edited
    // artifacts and reject inconsistent combinations.
    const hasScratchFields = obj.scratchStorage !== undefined
      || obj.scratchTmpfsSizeMb !== undefined
      || obj.scratchDenyPaths !== undefined;
    if (hasScratchFields && obj.sandbox !== 'scratch') {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].scratch* fields require sandbox:"scratch"`);
    }
    if (obj.scratchStorage !== undefined && obj.scratchStorage !== 'tmpfs' && obj.scratchStorage !== 'disk') {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].scratchStorage must be tmpfs or disk`);
    }
    if (
      obj.scratchTmpfsSizeMb !== undefined
      && (typeof obj.scratchTmpfsSizeMb !== 'number' || !Number.isInteger(obj.scratchTmpfsSizeMb) || obj.scratchTmpfsSizeMb <= 0)
    ) {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].scratchTmpfsSizeMb must be a positive integer`);
    }
    if (
      obj.scratchDenyPaths !== undefined
      && (!Array.isArray(obj.scratchDenyPaths) || !(obj.scratchDenyPaths as unknown[]).every((item) => typeof item === 'string'))
    ) {
      throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].scratchDenyPaths must be a string array`);
    }
    for (const field of ['sandboxHidePaths', 'sandboxReadonlyPaths'] as const) {
      if (
        obj[field] !== undefined &&
        (!Array.isArray(obj[field]) || !(obj[field] as unknown[]).every((item) => typeof item === 'string'))
      ) {
        throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].${field} must be a string array`);
      }
    }
    if (obj.sandboxPaths !== undefined) {
      const sp = obj.sandboxPaths;
      if (!sp || typeof sp !== 'object' || Array.isArray(sp)) {
        throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].sandboxPaths must be an object`);
      }
      const spObj = sp as Record<string, unknown>;
      const spExtra = Object.keys(spObj).filter((f) => !['readWrite', 'readOnly', 'deny'].includes(f));
      if (spExtra.length > 0) {
        throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].sandboxPaths has unsupported key(s): ${spExtra.join(', ')}`);
      }
      for (const tier of ['readWrite', 'readOnly', 'deny'] as const) {
        if (
          spObj[tier] !== undefined &&
          (!Array.isArray(spObj[tier]) || !(spObj[tier] as unknown[]).every((item) => typeof item === 'string'))
        ) {
          throw new Error(`bots.snapshot.json[${JSON.stringify(key)}].sandboxPaths.${tier} must be a string array`);
        }
      }
    }
    const parsedSandboxPaths = sandboxPathsSnapshot(obj.sandboxPaths as BotSnapshot['sandboxPaths']);
    if (obj.cliInstanceBinding !== undefined) {
      const b = obj.cliInstanceBinding as SessionCliInstanceBindingV1;
      const defaultBinding = b?.source === 'default' && b.authMode === 'isolated' && typeof b.instanceId === 'string';
      const goalBinding = b?.source === 'goal' && b.authMode === 'shared' && b.instanceId === null;
      if (!b || b.version !== 1 || (!defaultBinding && !goalBinding) || b.cliId !== 'codex' || obj.cliId !== 'codex'
          || typeof b.codexHome !== 'string' || !b.codexHome.startsWith('/')) {
        throw new Error('invalid frozen workflow Codex instance binding');
      }
      if (goalBinding && (typeof obj.model !== 'string' || !obj.model
          || !isCodexReasoningEffort(obj.reasoningEffort) || obj.wrapperCli !== undefined)) {
        throw new Error('goal-scoped Codex binding requires an unwrapped frozen model and reasoning effort');
      }
    }
    snapshots.set(key, {
      ...(obj.cliInstanceBinding ? { cliInstanceBinding: obj.cliInstanceBinding as SessionCliInstanceBindingV1,
        cliRuntime: obj.cliRuntime as BotSnapshot['cliRuntime'] } : {}),
      larkAppId: obj.larkAppId,
      ...(obj.larkHosted === true ? { larkHosted: true as const } : {}),
      ...(obj.envPolicy ? { envPolicy: normalizeEnvPolicy(obj.envPolicy) } : {}),
      cliId: obj.cliId as BotSnapshot['cliId'],
      ...(obj.cliPathOverride !== undefined ? { cliPathOverride: obj.cliPathOverride as string } : {}),
      ...(credentialsSourceDir ? { credentialsSourceDir } : {}),
      ...(cliConfigDir ? { cliConfigDir } : {}),
      ...(claudeCodeIsolation ? { claudeCodeIsolation } : {}),
      ...(obj.wrapperCli !== undefined ? { wrapperCli: obj.wrapperCli as string } : {}),
      ...(obj.model !== undefined ? { model: obj.model as string } : {}),
      ...(obj.reasoningEffort !== undefined
        ? { reasoningEffort: obj.reasoningEffort as BotSnapshot['reasoningEffort'] }
        : {}),
      ...(obj.modelBackendVariant !== undefined
        ? { modelBackendVariant: obj.modelBackendVariant as BotSnapshot['modelBackendVariant'] }
        : {}),
      ...(obj.sandbox === 'scratch' ? { sandbox: 'scratch' as const }
        : obj.sandbox === true || obj.sandbox === 'oncall' ? { sandbox: true as const } : {}),
      ...(obj.scratchStorage !== undefined ? { scratchStorage: obj.scratchStorage as 'tmpfs' | 'disk' } : {}),
      ...(obj.scratchTmpfsSizeMb !== undefined ? { scratchTmpfsSizeMb: obj.scratchTmpfsSizeMb as number } : {}),
      ...(Array.isArray(obj.scratchDenyPaths) ? { scratchDenyPaths: [...obj.scratchDenyPaths as string[]] } : {}),
      ...(parsedSandboxPaths ? { sandboxPaths: parsedSandboxPaths } : {}),
      ...(obj.sandboxHidePaths !== undefined ? { sandboxHidePaths: [...obj.sandboxHidePaths as string[]] } : {}),
      ...(obj.sandboxReadonlyPaths !== undefined ? { sandboxReadonlyPaths: [...obj.sandboxReadonlyPaths as string[]] } : {}),
      ...(obj.sandboxNetwork !== undefined ? { sandboxNetwork: obj.sandboxNetwork as boolean } : {}),
      ...(obj.sandboxNetworkPolicy !== undefined ? { sandboxNetworkPolicy: parseSandboxNetworkPolicy(obj.sandboxNetworkPolicy) } : {}),
      ...(obj.sandboxWithholdBotSecret === true ? { sandboxWithholdBotSecret: true as const } : {}),
      workingDir: obj.workingDir,
    });
  }

  if (dag) {
    const required = new Set<string>();
    for (const node of dag.nodes) {
      if (isGoalNode(node)) required.add(node.bot ?? '');
      if (isLoopNode(node)) {
        for (const bodyNode of node.body.nodes) required.add(bodyNode.bot ?? node.bot ?? '');
      }
    }
    for (const key of required) {
      if (!snapshots.has(key)) {
        throw new Error(`bots.snapshot.json is missing selector ${JSON.stringify(key || '<default>')}`);
      }
    }
  }
  return snapshots;
}
