import './helpers/require-fenced-data-dir.js';
import { describe, expect, it, vi } from 'vitest';
import {
  createPlatformOriginFailover,
  PlatformOriginFailover,
  probeCompanionOrigin,
} from '../src/platform/origin-failover.js';
import { createHostedAxiosAdapter } from '../src/im/lark/hosted/hosted-axios-adapter.js';

const WEB = 'https://web.example.test';
const TUNNEL = 'https://tunnel.example.test';

function hostedAdapter(
  originFailover: PlatformOriginFailover | undefined,
  httpAdapter: any,
  originFailoverProvider?: () => PlatformOriginFailover | undefined,
) {
  return createHostedAxiosAdapter({
    platformUrl: TUNNEL,
    appId: 'cli_failover',
    hostedBotId: 'hb_failover',
    credentialProvider: async () => ({
      hbt: 'hosted-token-canary', hostedBotId: 'hb_failover', generation: 1, incarnation: 1,
    }),
    originFailover,
    originFailoverProvider,
    httpAdapter,
  });
}

function request(adapter: ReturnType<typeof createHostedAxiosAdapter>) {
  return adapter({
    url: 'https://open.feishu.cn/open-apis/im/v1/chats/oc_failover',
    method: 'GET',
    headers: {},
  } as any);
}

describe('platform origin failover', () => {
  it('switches only after consecutive transport failures and enforces a cooldown', async () => {
    let now = 1_000;
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const events: Record<string, unknown>[] = [];
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 3,
      cooldownMs: 60_000,
      probeIntervalMs: 0,
      now: () => now,
      probe,
      log: event => events.push(event),
    });
    await selector.noteTransportFailure(TUNNEL, 'ETIMEDOUT');
    await selector.noteTransportFailure(TUNNEL, 'ECONNRESET');
    expect(selector.activeOrigin()).toBe(TUNNEL);
    await selector.noteTransportFailure(TUNNEL, 'ECONNABORTED');
    expect(selector.activeOrigin()).toBe(WEB);
    expect(probe).toHaveBeenCalledWith(WEB, [TUNNEL, WEB]);

    for (let index = 0; index < 6; index++) {
      await selector.noteTransportFailure(WEB, 'ECONNRESET');
    }
    expect(selector.activeOrigin()).toBe(WEB);
    expect(probe).toHaveBeenCalledTimes(1);

    now += 60_001;
    for (let index = 0; index < 3; index++) {
      await selector.noteTransportFailure(WEB, 'ETIMEDOUT');
    }
    expect(selector.activeOrigin()).toBe(TUNNEL);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(events.filter(event => event.event === 'origin_failover_switched')).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain('token');
  });

  it('never switches on HTTP 401/403 and resets consecutive transport failures on a response', async () => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 2, probe,
    });
    await selector.noteTransportError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    await selector.noteTransportError({ response: { status: 401 }, code: 'ERR_BAD_REQUEST' });
    await selector.noteTransportError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    await selector.noteTransportError({ response: { status: 403 }, code: 'ERR_BAD_REQUEST' });
    expect(selector.activeOrigin()).toBe(TUNNEL);
    expect(probe).not.toHaveBeenCalled();
  });

  it('drops a late probe result after recovery or a companion-pair update', async () => {
    let finishProbe: ((result: { ok: boolean; reason: string }) => void) | undefined;
    const probe = vi.fn(() => new Promise<{ ok: boolean; reason: string }>(resolve => {
      finishProbe = resolve;
    }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probeIntervalMs: 0,
      probe,
      log: () => {},
    });
    const recoveredAttempt = selector.noteTransportFailure(TUNNEL, 'ETIMEDOUT');
    selector.noteSuccess(TUNNEL);
    finishProbe?.({ ok: true, reason: 'verified' });
    await expect(recoveredAttempt).resolves.toBe(false);
    expect(selector.activeOrigin()).toBe(TUNNEL);

    const updatedPairAttempt = selector.noteTransportFailure(TUNNEL, 'ECONNRESET');
    selector.setCompanionOrigins(['https://third.example.test']);
    finishProbe?.({ ok: true, reason: 'verified' });
    await expect(updatedPairAttempt).resolves.toBe(false);
    expect(selector.activeOrigin()).toBe(TUNNEL);
    expect(selector.expectedOrigins()).toEqual([TUNNEL, 'https://third.example.test']);
  });

  it('classifies permanent and transient DNS failures as transport failures', async () => {
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 2,
      probe: async () => ({ ok: true, reason: 'verified' }),
      log: () => {},
    });
    await selector.noteTransportError(Object.assign(new Error('DNS missing'), { code: 'ENOTFOUND' }));
    await selector.noteTransportError(Object.assign(new Error('DNS failed'), { code: 'EAI_FAIL' }));
    expect(selector.activeOrigin()).toBe(WEB);
  });

  it('rejects a companion when health or exact pair verification fails', async () => {
    const mismatchGet = vi.fn(async (url: string) => ({
      status: 200,
      json: url.endsWith('/healthz')
        ? { ok: true }
        : { publicBaseUrl: WEB, tunnelBaseUrl: 'https://third.example.test' },
    }));
    await expect(probeCompanionOrigin(WEB, [TUNNEL, WEB], mismatchGet)).resolves.toEqual({
      ok: false, reason: 'config_pair_mismatch',
    });
    const authGet = vi.fn(async () => ({ status: 401, json: {} }));
    await expect(probeCompanionOrigin(WEB, [TUNNEL, WEB], authGet)).resolves.toEqual({
      ok: false, reason: 'health_http_401',
    });
    expect(authGet).toHaveBeenCalledTimes(1);
    expect(createPlatformOriginFailover({ platformUrl: TUNNEL })).toBeUndefined();
  });
});

describe('hosted Axios adapter origin failover', () => {
  it('uses the verified companion for the next request without replaying the failed request', async () => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 2,
      probe,
      log: () => {},
    });
    const httpAdapter = vi.fn(async (config: any) => {
      if (new URL(config.url).origin === TUNNEL) {
        throw Object.assign(new Error('transport timeout'), { code: 'ETIMEDOUT' });
      }
      return { data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config };
    });
    const adapter = hostedAdapter(selector, httpAdapter);
    await expect(request(adapter)).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    await expect(request(adapter)).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    await expect(request(adapter)).resolves.toMatchObject({ status: 200 });
    expect(httpAdapter).toHaveBeenCalledTimes(3);
    expect(httpAdapter.mock.calls.map(call => new URL(call[0].url).origin)).toEqual([
      TUNNEL, TUNNEL, WEB,
    ]);
    expect(probe).toHaveBeenCalledOnce();
  });

  it('learns a registered companion after client creation without hot-path refreshes', async () => {
    let learned: PlatformOriginFailover | undefined;
    const originFailoverProvider = vi.fn(() => learned);
    const httpAdapter = vi.fn(async (config: any) => {
      if (new URL(config.url).origin === TUNNEL) {
        throw Object.assign(new Error('transport reset'), { code: 'ECONNRESET' });
      }
      return { data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config };
    });
    const adapter = hostedAdapter(undefined, httpAdapter, originFailoverProvider);
    await expect(request(adapter)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(originFailoverProvider).toHaveBeenCalledTimes(1);
    learned = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe: async () => ({ ok: true, reason: 'verified' }),
      log: () => {},
    });
    await expect(request(adapter)).rejects.toMatchObject({ code: 'ECONNRESET' });
    await expect(request(adapter)).resolves.toMatchObject({ status: 200 });
    expect(originFailoverProvider).toHaveBeenCalledTimes(2);
    expect(httpAdapter.mock.calls.map(call => new URL(call[0].url).origin)).toEqual([
      TUNNEL, TUNNEL, WEB,
    ]);
  });

  it('does not invoke the probe for authentication failures', async () => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe,
      log: () => {},
    });
    const httpAdapter = vi.fn(async (config: any) => {
      throw { response: { status: 401, headers: {} }, config };
    });
    const adapter = hostedAdapter(selector, httpAdapter);
    for (let index = 0; index < 4; index++) {
      await expect(request(adapter)).rejects.toMatchObject({ response: { status: 401 } });
    }
    expect(selector.activeOrigin()).toBe(TUNNEL);
    expect(probe).not.toHaveBeenCalled();
  });

  it('keeps hosted proxy HTTP 503 responses on the current origin', async () => {
    const probe = vi.fn(async () => ({ ok: true, reason: 'verified' }));
    const selector = new PlatformOriginFailover(TUNNEL, [WEB], {
      failureThreshold: 1,
      probe,
      log: () => {},
    });
    const httpAdapter = vi.fn(async (config: any) => {
      throw { response: { status: 503, headers: {} }, config };
    });
    const adapter = hostedAdapter(selector, httpAdapter);
    await expect(request(adapter)).rejects.toMatchObject({ response: { status: 503 } });
    expect(selector.activeOrigin()).toBe(TUNNEL);
    expect(probe).not.toHaveBeenCalled();
  });

  it('retains fixed-origin behavior for a single-origin binding', async () => {
    const httpAdapter = vi.fn(async (config: any) => ({
      data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config,
    }));
    const adapter = hostedAdapter(undefined, httpAdapter);
    await request(adapter);
    await request(adapter);
    expect(httpAdapter.mock.calls.map(call => new URL(call[0].url).origin)).toEqual([TUNNEL, TUNNEL]);
  });
});
