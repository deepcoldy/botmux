import { describe, expect, it } from 'vitest';
import {
  parseRemoteRunnerEvent,
  REMOTE_RUNNER_CAPABILITIES,
  REMOTE_RUNNER_PROTOCOL,
  REMOTE_RUNNER_PROTOCOL_VERSION,
} from '../src/adapters/backend/remote-runner-protocol.js';

describe('Remote Runner external actor authorization protocol', () => {
  it('negotiates an additive optional capability', () => {
    expect(REMOTE_RUNNER_CAPABILITIES).toContain('external_actor_authorization');
  });

  it('retains only the exact turn id even if a newer provider adds presentation fields', () => {
    const parsed = parseRemoteRunnerEvent({
      protocol: REMOTE_RUNNER_PROTOCOL,
      version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'external_actor_authorization_requested',
      turnId: 'om_turn',
      verificationUrl: 'https://example.com/must-not-cross',
      openId: 'ou_must-not-cross',
      scopes: ['secret-scope'],
    });
    expect(parsed).toEqual({
      protocol: REMOTE_RUNNER_PROTOCOL,
      version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'external_actor_authorization_requested',
      turnId: 'om_turn',
    });
    expect(JSON.stringify(parsed)).not.toContain('must-not-cross');
  });

  it('rejects a malformed turn id', () => {
    expect(parseRemoteRunnerEvent({
      protocol: REMOTE_RUNNER_PROTOCOL,
      version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'external_actor_authorization_requested',
      turnId: '',
    })).toBeUndefined();
  });
});
