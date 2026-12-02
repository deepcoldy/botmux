import { describe, expect, it } from 'vitest';
import { DingtalkCoreRejectedError, DingtalkHttpCore } from '../src/im/dingtalk/gateway/core-client.js';
import { EXPECTED_CORE_BOOT_HEADER } from '../src/core/native-gateway-contract.js';
import { validateCoreOnlyBotProfile } from '../src/core/core-only-bot-profile.js';
import { DingtalkDeliveryUncertainError } from '../src/im/dingtalk/protocol/types.js';

function coreWithStatus(status: number, body = '{}'): DingtalkHttpCore {
  return new DingtalkHttpCore({
    url: 'http://127.0.0.1:19222', bootId: 'proved-boot', credential: 'x'.repeat(43),
    request: async () => new Response(body, { status }),
  });
}

describe('DingTalk dedicated-core boundary', () => {
  it('uses loopback IPC with the exact gateway credential, boot and turn', async () => {
    const calls: Array<{ port: number; path: string; headers: Headers; secret?: string }> = [];
    const core = new DingtalkHttpCore({
      url: 'http://127.0.0.1:19222', bootId: 'proved-boot', credential: 'x'.repeat(43),
      request: async (port, path, init, secret) => {
        calls.push({ port, path, headers: new Headers(init?.headers), secret });
        return new Response(JSON.stringify({ ok: true, state: 'pending' }));
      },
    });
    await core.result('session with spaces', 'exact/turn');
    await core.interrupt('session with spaces', 'exact/turn');
    expect(calls[0].path).toContain('triggerId=exact%2Fturn');
    expect(calls[1].path).toContain('/turns/exact%2Fturn/interrupt');
    for (const call of calls) {
      expect(call.port).toBe(19222);
      expect(call.headers.get(EXPECTED_CORE_BOOT_HEADER)).toBe('proved-boot');
      expect(call.secret).toBe('x'.repeat(43));
    }
  });
  it('refuses foreign core endpoints and missing launch proof', () => {
    for (const url of ['http://localhost:19222', 'http://192.0.2.1:19222', 'https://127.0.0.1:19222', 'http://127.0.0.1:19222/path']) {
      expect(() => new DingtalkHttpCore({ url, bootId: 'boot', credential: 'x'.repeat(43) })).toThrow();
    }
    expect(() => new DingtalkHttpCore({ url: 'http://127.0.0.1:19222', bootId: '', credential: 'x'.repeat(43) })).toThrow();
  });
  it('denies credential injection and unsetting through a core profile', () => {
    expect(() => validateCoreOnlyBotProfile({ env: { DINGTALK_CLIENT_SECRET: 'fake' } })).toThrow();
    expect(() => validateCoreOnlyBotProfile({ env: { WECOM_SECRET: 'fake' } })).toThrow();
  });
  it('maps definitive 4xx refusals to DingtalkCoreRejectedError with the status', async () => {
    for (const status of [400, 404, 409]) {
      const core = coreWithStatus(status);
      await expect(core.result('session', 'turn')).rejects.toBeInstanceOf(DingtalkCoreRejectedError);
      try {
        await core.result('session', 'turn');
        throw new Error('expected rejection');
      } catch (error) {
        expect(error).toBeInstanceOf(DingtalkCoreRejectedError);
        expect((error as DingtalkCoreRejectedError).status).toBe(status);
      }
    }
  });
  it('maps 5xx and rate/timeout 408/429 to a retryable unavailable error', async () => {
    for (const status of [500, 502, 503, 408, 429]) {
      const core = coreWithStatus(status);
      await expect(core.result('session', 'turn')).rejects.toThrow('dingtalk_core_unavailable');
    }
  });
  it('treats a malformed 200 core body as unconfirmed rather than a parsed response', async () => {
    const core = coreWithStatus(200, 'not-json');
    await expect(core.result('session', 'turn')).rejects.toBeInstanceOf(DingtalkDeliveryUncertainError);
  });
});
