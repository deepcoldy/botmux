import { describe, expect, it } from 'vitest';
import { platformBotTransportInfo, platformBotTriggerUserAuthInfo } from '../src/platform/tunnel-client.js';

describe('platform heartbeat hosted bot projection', () => {
  it('reports direct by default and only non-secret hosted identity fields', () => {
    expect(platformBotTransportInfo(undefined)).toEqual({ transportMode: 'direct' });
    const projected = platformBotTransportInfo({
      mode: 'hosted',
      platformUrl: 'https://platform.example.com',
      hostedBotId: 'hb_heartbeat',
      credentialRef: '/private/hosted-creds/cli.json',
      hbt: 'hbt-must-not-leak',
    } as any);
    expect(projected).toEqual({
      transportMode: 'hosted',
      hostedBotId: 'hb_heartbeat',
      hostedPlatformUrl: 'https://platform.example.com',
    });
    expect(JSON.stringify(projected)).not.toContain('credentialRef');
    expect(JSON.stringify(projected)).not.toContain('hbt-must-not-leak');
  });

  it('normalizes a valid hosted platform origin and omits invalid or non-hosted URLs', () => {
    expect(platformBotTransportInfo({
      mode: 'hosted',
      platformUrl: 'https://PLATFORM.example.com:443/',
    })).toEqual({
      transportMode: 'hosted',
      hostedPlatformUrl: 'https://platform.example.com',
    });

    const invalid = platformBotTransportInfo({
      mode: 'hosted',
      platformUrl: 'https://platform.example.com/path?token=must-not-leak',
      hostedBotId: 'hb_invalid_url',
    } as any);
    expect(invalid).toEqual({ transportMode: 'hosted', hostedBotId: 'hb_invalid_url' });
    expect(JSON.stringify(invalid)).not.toContain('must-not-leak');
    expect(platformBotTransportInfo({ mode: 'direct' })).toEqual({ transportMode: 'direct' });
  });
});

describe('platform heartbeat trigger-user auth projection', () => {
  it('reports disabled and enabled modes with stable platform-backed tool names only', () => {
    expect(platformBotTriggerUserAuthInfo(undefined)).toEqual({ triggerUserAuthEnabled: false });
    expect(platformBotTriggerUserAuthInfo({ enabled: true, tools: ['lark-cli'] })).toEqual({
      triggerUserAuthEnabled: true,
      triggerUserAuthMode: 'trigger-user',
      triggerUserAuthTools: ['lark-cli'],
    });
    expect(platformBotTriggerUserAuthInfo({
      enabled: true,
      tools: ['lark-cli', 'bytedcli'],
      capabilities: ['lark-user', 'bytecloud', 'meego'],
      credentialSource: { 'lark-user': 'platform', bytecloud: 'auto' },
      bytecloudExecution: 'read-machine-write-actor',
    })).toEqual({
      triggerUserAuthEnabled: true,
      triggerUserAuthMode: 'read-machine-write-actor',
      triggerUserAuthTools: ['lark-cli', 'bytedcli'],
    });
    expect(platformBotTriggerUserAuthInfo({
      enabled: true,
      tools: ['lark-cli', 'bytedcli'],
      credentialSource: { 'lark-user': 'local', bytecloud: 'platform' },
    })).toEqual({
      triggerUserAuthEnabled: true,
      triggerUserAuthMode: 'trigger-user',
      triggerUserAuthTools: ['bytedcli'],
    });
  });

  it('projects only capability metadata and never other policy values', () => {
    const projected = platformBotTriggerUserAuthInfo({
      enabled: true,
      tools: ['lark-cli'],
      credentialSource: 'platform',
      gitHost: 'private.example.test',
      gitTokenExchangeUrl: 'https://private.example.test/token?secret=must-not-leak',
    });
    expect(projected).toEqual({
      triggerUserAuthEnabled: true,
      triggerUserAuthMode: 'trigger-user',
      triggerUserAuthTools: ['lark-cli'],
    });
    expect(JSON.stringify(projected)).not.toContain('private.example.test');
    expect(JSON.stringify(projected)).not.toContain('must-not-leak');
  });
});
