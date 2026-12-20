import { describe, expect, it } from 'vitest';
import {
  NATIVE_GATEWAY_CAPABILITIES,
  NATIVE_GATEWAY_CORE_LAUNCH_ENV,
  NATIVE_GATEWAY_CORE_CREDENTIAL_ENV,
  NATIVE_GATEWAY_PROTOCOL_VERSION,
  nativeGatewayCoreLaunchFromEnv,
  nativeGatewayInterruptPath,
  nativeGatewaySourceIdentityPath,
  nativeGatewayTriggerResultPath,
  parseNativeGatewayCoreLaunch,
  serializeNativeGatewayCoreLaunch,
} from '../packages/native-gateway-sdk/src/protocol.js';

const launch = { schemaVersion: 1 as const, command: '/opt/botmux/bin/botmux', args: ['--core', 'arg with spaces'] };

describe('native gateway SDK protocol', () => {
  it('exports the existing contract and credential names rather than defining a second protocol', () => {
    expect(NATIVE_GATEWAY_PROTOCOL_VERSION).toBe(1);
    expect(NATIVE_GATEWAY_CORE_LAUNCH_ENV).toBe('BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH');
    expect(NATIVE_GATEWAY_CORE_CREDENTIAL_ENV).toBe('BOTMUX_NATIVE_GATEWAY_CORE_CREDENTIAL');
    expect(nativeGatewaySourceIdentityPath('session/one')).toBe('/api/core/source-identity?sessionId=session%2Fone');
    expect(nativeGatewayTriggerResultPath('session/one', 'turn?one')).toContain('/session%2Fone/trigger-result?triggerId=turn%3Fone');
    expect(nativeGatewayInterruptPath('session/one', 'turn?one')).toContain('/session%2Fone/turns/turn%3Fone/interrupt');
    expect(new Set(NATIVE_GATEWAY_CAPABILITIES).size).toBe(NATIVE_GATEWAY_CAPABILITIES.length);
  });

  it('parses a direct-spawn descriptor from JSON and round-trips only its exact fields', () => {
    expect(parseNativeGatewayCoreLaunch(JSON.stringify(launch))).toEqual(launch);
    expect(parseNativeGatewayCoreLaunch(launch)).toEqual(launch);
    expect(serializeNativeGatewayCoreLaunch(launch)).toBe(JSON.stringify(launch));
    expect(nativeGatewayCoreLaunchFromEnv({ [NATIVE_GATEWAY_CORE_LAUNCH_ENV]: JSON.stringify(launch) })).toEqual(launch);
    expect(nativeGatewayCoreLaunchFromEnv({})).toBeUndefined();
    expect(parseNativeGatewayCoreLaunch({ schemaVersion: 1, command: '/bin/true', args: ['--help'] }))
      .toEqual({ schemaVersion: 1, command: '/bin/true', args: ['--help'] });
  });

  it.each([
    ['empty JSON', ''],
    ['malformed JSON', '{'],
    ['null', null],
    ['array', []],
    ['wrong schema', { ...launch, schemaVersion: 2 }],
    ['relative command', { ...launch, command: 'botmux' }],
    ['empty command', { ...launch, command: '' }],
    ['padded command', { ...launch, command: ' /bin/true' }],
    ['NUL command', { ...launch, command: '/bin/tru\0e' }],
    ['missing args', { schemaVersion: 1, command: '/bin/true' }],
    ['non-array args', { ...launch, args: '--core' }],
    ['empty args', { ...launch, args: [] }],
    ['empty arg', { ...launch, args: [''] }],
    ['non-string arg', { ...launch, args: [1] }],
    ['NUL arg', { ...launch, args: ['bad\0arg'] }],
    ['extra property', { ...launch, shell: true }],
  ])('rejects %s without echoing its contents', (_name, input) => {
    expect(() => parseNativeGatewayCoreLaunch(input)).toThrow('invalid_native_gateway_core_launch');
    expect(() => nativeGatewayCoreLaunchFromEnv({ [NATIVE_GATEWAY_CORE_LAUNCH_ENV]: typeof input === 'string' ? input : JSON.stringify(input) }))
      .toThrow('invalid_native_gateway_core_launch');
  });
});
