/**
 * The native-gateway wire contract, re-exported from Botmux's single source of
 * truth. The published bundles contain this implementation; consumers never
 * resolve back into a Botmux checkout.
 */
export {
  EXPECTED_CORE_BOOT_HEADER,
  NATIVE_GATEWAY_CORE_PROOF_HEADER,
  signNativeGatewayCoreProof,
  NATIVE_GATEWAY_PROTOCOL_VERSION,
  NATIVE_GATEWAY_CAPABILITIES,
  NATIVE_GATEWAY_CORE_LAUNCH_ENV,
  NATIVE_GATEWAY_RESERVED_ENV_PREFIXES,
  isNativeGatewayReservedEnvKey,
  NATIVE_GATEWAY_ROUTE_PATTERNS,
  NATIVE_GATEWAY_CLI_SEND_PATTERN,
  NATIVE_GATEWAY_EXCLUSIVE_ROUTE_PATTERNS,
  NATIVE_GATEWAY_CORE_PROFILE_ENV_KEYS,
  NATIVE_GATEWAY_TRIGGER_PATH,
  nativeGatewayTriggerResultPath,
  nativeGatewayInterruptPath,
  nativeGatewaySlashPath,
  nativeGatewaySessionActionPath,
  nativeGatewayAsksPath,
  nativeGatewayAskCallbackPath,
  nativeGatewayProgressPath,
  nativeGatewayReminderStatePath,
  nativeGatewaySendsPath,
  nativeGatewaySendSettlePath,
  nativeGatewayCliSendPath,
  nativeGatewayCoreProfilePath,
  nativeGatewaySourceIdentityPath,
} from '../../../src/core/native-gateway-contract.js';
export type {
  NativeGatewayCapability,
  NativeGatewayCoreLaunch,
  NativeGatewayCoreProfileEnvKey,
  NativeGatewayCoreProfile,
  NativeGatewayCoreProfileRequest,
  NativeGatewayCoreProfileResponse,
  NativeGatewaySessionAction,
  NativeGatewayAskOrigin,
  NativeGatewayAnswerAction,
  NativeGatewayAskCallback,
  NativeGatewayAskCallbackResponse,
  NativeGatewaySourceIdentity,
  NativeGatewaySendKind,
  NativeGatewaySendSnapshot,
  NativeGatewaySendsResponse,
  NativeGatewaySendOutcome,
  NativeGatewaySendSettlement,
  NativeGatewaySendSettleResponse,
  NativeGatewayCliSendRequest,
  NativeGatewayCliSendResponse,
} from '../../../src/core/native-gateway-contract.js';
export { NATIVE_GATEWAY_CORE_CREDENTIAL_ENV } from '../../../src/core/native-gateway-credential.js';
export type { TriggerRequest, TriggerResponse } from '../../../src/services/trigger-types.js';

import { isAbsolute } from 'node:path';
import {
  NATIVE_GATEWAY_CORE_LAUNCH_ENV,
  type NativeGatewayCoreLaunch,
} from '../../../src/core/native-gateway-contract.js';

const LAUNCH_KEYS = ['args', 'command', 'schemaVersion'] as const;

function invalidLaunch(): never {
  // Do not echo the descriptor: argv commonly contains private paths or prompts.
  throw new TypeError('invalid_native_gateway_core_launch');
}

/**
 * Parse and validate a direct-spawn launch descriptor. Every argument must be
 * a non-empty string without NUL, and at least one core-entry argument is
 * required. No shell parsing, relative executable lookup, extra properties or
 * schema coercion is accepted.
 */
export function parseNativeGatewayCoreLaunch(input: unknown): NativeGatewayCoreLaunch {
  let value: unknown = input;
  if (typeof input === 'string') {
    if (!input) invalidLaunch();
    try { value = JSON.parse(input); } catch { invalidLaunch(); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidLaunch();
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== LAUNCH_KEYS.length || !LAUNCH_KEYS.every((key, index) => keys[index] === key)) {
    invalidLaunch();
  }
  const { schemaVersion, command, args } = record;
  if (schemaVersion !== 1 || typeof command !== 'string' || !command
    || command.trim() !== command || command.includes('\0') || !isAbsolute(command)
    || !Array.isArray(args) || args.length === 0) {
    invalidLaunch();
  }
  const checkedArgs = args.map(arg => {
    if (typeof arg !== 'string' || !arg || arg.includes('\0')) invalidLaunch();
    return arg;
  });
  return { schemaVersion: 1, command, args: checkedArgs };
}

/** Serialize only after applying the same validation as the receiving side. */
export function serializeNativeGatewayCoreLaunch(launch: NativeGatewayCoreLaunch): string {
  return JSON.stringify(parseNativeGatewayCoreLaunch(launch));
}

/** Read an optional descriptor from an environment map without mutating it. */
export function nativeGatewayCoreLaunchFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): NativeGatewayCoreLaunch | undefined {
  const value = env[NATIVE_GATEWAY_CORE_LAUNCH_ENV];
  return value === undefined ? undefined : parseNativeGatewayCoreLaunch(value);
}
