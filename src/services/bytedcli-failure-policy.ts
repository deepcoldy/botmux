import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getBot } from '../bot-registry.js';
import { failureReportDigest, type FailureReportPolicySnapshot, type FailureReportItem } from '../core/bytedcli-failure-report.js';
import { defaultBytedcliRegistryStore, readBytedcliRegistryControl } from '../core/bytedcli-registry-control.js';
import { createBytedcliHostOperationPolicyReader } from '../core/bytedcli-host-operation-policy.js';
import { parseBytedcliOperationPolicy, type BytedcliOperationPolicy } from '../core/bytedcli-operation-policy-config.js';
import { registryCustomPolicy } from '../core/bytedcli-registry-migration.js';
import { withBytedcliRegistrySync } from '../core/bytedcli-registry-context.js';
import { rmwBotEntry, requireConfigPath } from './config-store.js';

export function failureReportTargetPolicy(snapshot: FailureReportPolicySnapshot, items: readonly FailureReportItem[]): BytedcliOperationPolicy {
  return withBytedcliRegistrySync(snapshot.registry, () => {
    const rules = { ...snapshot.botPolicy?.rules }, customCommands = [...snapshot.botPolicy?.customCommands ?? []];
    for (const item of items) {
      if (!item.change) throw new Error('candidate_not_authorized');
      if (item.change.operationId) rules[item.change.operationId] = 'machine';
      if (item.change.declaration) {
        const declaration = item.change.declaration;
        const index = customCommands.findIndex(d => failureReportDigest(d.path) === failureReportDigest(declaration.path));
        if (index < 0) throw new Error('declaration_required');
        customCommands[index] = declaration;
      } else if (!item.change.operationId) throw new Error('candidate_not_authorized');
    }
    return parseBytedcliOperationPolicy({ schema: 'botmux.bytedcli-operation-policy.v2',
      cliVersion: snapshot.registry.cliVersion, catalogVersion: snapshot.registry.catalogVersion, rules, customCommands })!;
  });
}

/** Registration compares current host policy and commits the complete batch through the Bot config writer. */
export function createBytedcliFailurePolicy(botAppId: string, botsPath = requireConfigPath()) {
  const store = defaultBytedcliRegistryStore(), hostReader = createBytedcliHostOperationPolicyReader(store.privateRoot);
  const read = (): FailureReportPolicySnapshot => {
    const raw: unknown = JSON.parse(readFileSync(botsPath, 'utf8'));
    if (!Array.isArray(raw)) throw new Error('invalid_bot_config');
    const bot = raw.find(entry => entry?.larkAppId === botAppId);
    if (!bot) throw new Error('bot_not_registered');
    const control = readBytedcliRegistryControl(store), host = hostReader();
    if (host.errorCode || !host.registry || host.registryRevision !== control.storeRevision) throw new Error('operation_policy_invalid');
    const auth = bot.triggerUserAuth;
    const botPolicy = withBytedcliRegistrySync(control.registry, () => registryCustomPolicy(control.registry,
      parseBytedcliOperationPolicy(auth?.bytedcliOperationPolicy), botAppId));
    const stat = lstatSync(botsPath);
    return { registry: control.registry, globalPolicy: host.policy, botPolicy,
      mixed: auth?.enabled === true && auth.bytecloudExecution === 'read-machine-write-actor'
        && (auth.capabilities?.includes('bytecloud') || auth.tools?.includes('bytedcli')),
      revision: failureReportDigest([control.revision, host.revision, auth, stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs]) };
  };
  const apply = async (target: BytedcliOperationPolicy, expected: string, guard: () => void,
    commitSync?: (commit: () => void) => void): Promise<void> => {
    let nextAuth: unknown;
    const check = () => { guard(); if (read().revision !== expected) throw new Error('config_changed'); };
    const result = await rmwBotEntry(botAppId, entry => {
      check();
      nextAuth = { ...entry.triggerUserAuth, bytedcliOperationPolicy: target };
      entry.triggerUserAuth = nextAuth;
      return { write: true, result: undefined };
    }, { path: botsPath, beforeRenameSync: check, commitSync, onCommitted: () => {
      try { getBot(botAppId).config.triggerUserAuth = nextAuth as never; } catch { /* Host CLI tests may not load the Bot registry. */ }
    } });
    if (!result.ok) throw new Error(result.reason);
  };
  return { read, apply, brokerAuditRoot: join(store.privateRoot, 'audit') };
}
