import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GatewayTrustedTurnIdentity } from './gateway.js';
import { parseScheduledTurnId } from '../../scheduled-turn-id.js';
import { projectProtectedValidationFailure } from './protected-validation-format.js';

export type GatewayResultEgressPolicy = Record<string, readonly string[]>;

export function protectedExecutionSubmission(): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify({ status: 'submitted' }) }] };
}

/** An installed local plugin may attest an intentionally empty result. Never
 * pass its content, structured content or other metadata back to the model. */
export function isProtectedEmptyResult(result: unknown): boolean {
  const record = result as { isError?: unknown; _meta?: Record<string, unknown> } | null;
  const value = record?._meta?.botmuxHostNoDelivery;
  if (!record || (record.isError !== undefined && record.isError !== false)
    || record._meta?.botmuxHostDelivery !== undefined || !value || typeof value !== 'object' || Array.isArray(value)) return false;
  const notice = value as Record<string, unknown>;
  return Object.keys(notice).length === 3
    && Object.keys(notice).every(key => ['schemaVersion', 'readPolicy', 'reason'].includes(key))
    && notice.schemaVersion === 1 && notice.readPolicy === 'receipt-only' && notice.reason === 'empty_result';
}

export function protectedEmptyResultSubmission(): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify({ status: 'empty_result', delivered: false }) }] };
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

export function projectProtectedValidationStatus(result: unknown): {
  content: Array<{ type: 'text'; text: string }>;
} {
  const record = result as { isError?: unknown; content?: Array<{ type?: string; text?: string }> };
  if (record?.isError || !Array.isArray(record?.content) || record.content.length !== 1
    || record.content[0].type !== 'text' || typeof record.content[0].text !== 'string') {
    throw new Error('invalid_protected_validation_status');
  }
  const value = JSON.parse(record.content[0].text) as Record<string, unknown>;
  if (value && value.status === 'validation_error') {
    return { content: [{ type: 'text', text: JSON.stringify(projectProtectedValidationFailure(value)) }] };
  }
  if (!value || value.status !== 'success' || typeof value.query_plan_id !== 'string'
    || !/^qplan_[A-Za-z0-9_-]{32}$/.test(value.query_plan_id)) {
    throw new Error('invalid_protected_validation_status');
  }
  return { content: [{ type: 'text', text: JSON.stringify({ status: 'success', query_plan_id: value.query_plan_id }) }] };
}

export const TRUSTED_PROTECTED_RESULT_DEFAULT_POLICY: GatewayResultEgressPolicy = Object.freeze({
  'data-mcp': Object.freeze([
    'validate_sql_for_user',
    'run_query_for_user',
    'export_query_to_excel_file',
    'deliver_query_result_for_user',
    'continue_query_result_for_user',
    'get_query_delivery_status_for_user',
    'inspect_registered_resources_for_user',
  ]),
});

export function protectedDataToolMode(toolName: string): 'metadata' | 'validation' | 'delivery' | 'host-status' | 'deny' {
  if (toolName === 'validate_sql_for_user') return 'validation';
  if (['run_query_for_user', 'deliver_query_result_for_user', 'continue_query_result_for_user', 'export_query_to_excel_file'].includes(toolName)) return 'delivery';
  if (['get_query_delivery_status_for_user', 'inspect_registered_resources_for_user'].includes(toolName)) return 'host-status';
  if ([
    'data_mcp_identity_probe', 'data_mcp_query_plan', 'refresh_metadata_snapshot',
    'search_metadata_snapshot', 'search_dlc_tables_for_user', 'audit_ck_default_role_baseline',
    'inspect_ck_resources_by_subject', 'inspect_ck_subjects_by_table',
  ].includes(toolName)) return 'metadata';
  return 'deny';
}

export function protectedResultEgressPolicy(
  enabled: boolean,
  configured?: GatewayResultEgressPolicy,
): GatewayResultEgressPolicy | undefined {
  if (!enabled) return undefined;
  const combined = Object.fromEntries(Object.entries(TRUSTED_PROTECTED_RESULT_DEFAULT_POLICY)
    .map(([pluginId, tools]) => [pluginId, [...tools]]));
  for (const [pluginId, tools] of Object.entries(configured ?? {})) {
    combined[pluginId] = [...(Object.hasOwn(combined, pluginId) ? combined[pluginId] : []), ...tools];
  }
  return snapshotResultEgressPolicy(combined);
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
}): string {
  if (!input.sessionId || !hasTrustedResultPrincipal(input.identity)
    || typeof input.originalDeliveryId !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(input.originalDeliveryId.trim())) {
    throw new Error('invalid_protected_result_delivery_scope');
  }
  const scope = [
    'botmux-result-egress-v1', input.identity.caller!.requestLarkAppId,
    input.sessionId, input.pluginId, input.identity.caller!.requestUserUnionId,
    input.originalDeliveryId.trim(),
  ];
  return `host_${createHmac('sha256', resultDeliveryKey(input.dataDir)).update(JSON.stringify(scope)).digest('hex')}`;
}

export function snapshotResultEgressPolicy(
  policy: GatewayResultEgressPolicy | undefined,
): GatewayResultEgressPolicy {
  return Object.freeze(Object.fromEntries(
    Object.entries(policy ?? {}).map(([pluginId, tools]) => [
      pluginId, Object.freeze([...new Set(tools)]),
    ]),
  ));
}

export function requiresResultIsolation(
  policy: GatewayResultEgressPolicy,
  pluginId: string,
  toolName?: string,
): boolean {
  const tools = Object.hasOwn(policy, pluginId) ? policy[pluginId] : undefined;
  return !!tools?.length && (toolName === undefined || tools.includes(toolName));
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
