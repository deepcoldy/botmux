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
    expect(projected).toEqual({ transportMode: 'hosted', hostedBotId: 'hb_heartbeat' });
    expect(JSON.stringify(projected)).not.toContain('credentialRef');
    expect(JSON.stringify(projected)).not.toContain('hbt-must-not-leak');
  });
});
