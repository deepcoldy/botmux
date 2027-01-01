import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GatewayTrustedTurnIdentity } from './gateway.js';
import { parseScheduledTurnId } from '../../scheduled-turn-id.js';
import { legacyProtectedResultPolicies } from './compat/data-mcp-legacy.js';
import {
  mergeResultEgressPolicies,
  snapshotResultEgressPolicy,
  type GatewayResultEgressPolicy,
  type GatewayResultEgressPolicyInput,
} from './protected-result-policy.js';

export {
  mergeResultEgressPolicies,
  protectedResultPluginPolicy,
  protectedResultReadPolicy,
  protectedResultToolPolicy,
  requiresResultIsolation,
  snapshotResultEgressPolicy,
} from './protected-result-policy.js';
export type {
  GatewayProtectedResultPluginPolicy,
  GatewayProtectedResultToolPolicy,
  GatewayResultEgressPolicy,
  GatewayResultEgressPolicyInput,
  ProtectedResultPluginDeclaration,
  ProtectedResultToolDeclaration,
  ProtectedResultToolMode,
  ProtectedResultToolsConfig,
} from './protected-result-policy.js';

export function protectedExecutionSubmission(): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify({ status: 'submitted' }) }] };
}

export function resultAuthorityScope(identity: GatewayTrustedTurnIdentity | undefined): string {
  return JSON.stringify([
    identity?.turnId, identity?.identityTurnId, identity?.dispatchAttempt,
    identity?.caller?.requestUserOpenId, identity?.caller?.requestUserUnionId,
    identity?.caller?.requestLarkAppId, identity?.caller?.senderType, identity?.caller?.source,
    identity?.caller?.taskId,
    identity?.sessionOrigin?.bindingId, identity?.sessionOrigin?.runtime?.runtimeId,
    identity?.sessionOrigin?.runtime?.epoch, identity?.sessionOrigin?.execution,
    identity?.sessionOrigin?.operationId,
    [...(identity?.protectedMcpContainmentActiveCapabilityIds ?? [])].sort(),
  ]);
}

/** Compose only host-owned declarations. Legacy arrays retain their mandatory
 * isolation semantics; compatibility defaults cannot be downgraded by duplicates. */
export function protectedResultEgressPolicy(
  enabled: boolean,
  configured?: GatewayResultEgressPolicyInput,
): GatewayResultEgressPolicy | undefined {
  if (!enabled) return undefined;
  const defaults = snapshotResultEgressPolicy(legacyProtectedResultPolicies());
  // User configuration crosses the JSON/bots.json boundary and must not carry
  // host-only normalization keys (denyUnlisted/readProtectionDeclared/project);
  // reject those at the runtime composition point rather than trusting the caller.
  const userConfig = snapshotResultEgressPolicy(configured, false);
  return mergeResultEgressPolicies(defaults, userConfig);
}

function resultDeliveryKey(dataDir: string): Buffer {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyPath = join(dataDir, '.protected-result-egress-key');
  let descriptor: number;
  try {
    descriptor = openSync(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const temporary = `${keyPath}.${randomBytes(16).toString('hex')}`;
    const writer = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      writeFileSync(writer, randomBytes(32));
      fsyncSync(writer);
      try { linkSync(temporary, keyPath); } catch (conflict) {
        if ((conflict as NodeJS.ErrnoException).code !== 'EEXIST') throw conflict;
      }
      if (process.platform !== 'win32') {
        const directory = openSync(dataDir, constants.O_RDONLY);
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
    } finally {
      closeSync(writer);
      unlinkSync(temporary);
    }
    descriptor = openSync(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size !== 32
      || (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
      throw new Error('invalid_protected_result_key');
    }
    const key = readFileSync(descriptor);
    if (key.length !== 32) throw new Error('invalid_protected_result_key');
    return key;
  } finally {
    closeSync(descriptor);
  }
}

export function hostResultDeliveryId(input: {
  dataDir: string;
  sessionId: string;
  pluginId: string;
  identity: GatewayTrustedTurnIdentity;
  originalDeliveryId: string;
  blindProgram?: boolean;
}): string {
  if (!input.sessionId || !hasTrustedResultPrincipal(input.identity)
    || typeof input.originalDeliveryId !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(input.originalDeliveryId.trim())) {
    throw new Error('invalid_protected_result_delivery_scope');
  }
  const scope = [
    input.blindProgram ? 'botmux-blind-program-egress-v1' : 'botmux-result-egress-v1', input.identity.caller!.requestLarkAppId,
    input.sessionId, input.pluginId, input.identity.caller!.requestUserUnionId,
    input.originalDeliveryId.trim(),
  ];
  return `host_${input.blindProgram ? 'program_' : ''}${createHmac('sha256', resultDeliveryKey(input.dataDir)).update(JSON.stringify(scope)).digest('hex')}`;
}

/** The provider is host-owned: this validates its admitted execution identity,
 * never tool arguments or a model-supplied schedule marker. A scheduled run may
 * submit protected work, but this is not an original-message read grant. */
export function hasTrustedResultPrincipal(identity: GatewayTrustedTurnIdentity | undefined): boolean {
  return typeof identity?.turnId === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(identity.turnId)
    && (!identity.identityTurnId || identity.identityTurnId === identity.turnId)
    && identity.caller?.senderType === 'user'
    && (identity.caller.source === 'schedule_creator'
      ? typeof identity.caller.taskId === 'string'
        && parseScheduledTurnId(identity.turnId) === identity.caller.taskId
        && typeof identity.caller.requestUserOpenId === 'string'
      : identity.caller.source === undefined && identity.caller.taskId === undefined
        && !identity.turnId.startsWith('schedule:'))
    && typeof identity.caller.requestUserUnionId === 'string'
    && /^on_[A-Za-z0-9_-]{1,200}$/.test(identity.caller.requestUserUnionId)
    && typeof identity.caller.requestLarkAppId === 'string'
    && /^cli_[A-Za-z0-9_-]{1,200}$/.test(identity.caller.requestLarkAppId)
    && (identity.caller.requestUserOpenId === undefined
      || /^ou_[A-Za-z0-9_-]{1,200}$/.test(identity.caller.requestUserOpenId));
}
