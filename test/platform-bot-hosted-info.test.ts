import { describe, expect, it } from 'vitest';
import { platformBotTransportInfo } from '../src/platform/tunnel-client.js';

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
