/**
 * Platform auth-link relay client: request shape and the classification of
 * platform answers, with the platform faked at the http seam.
 */
import { describe, it, expect, vi } from 'vitest';
import { relayAuthLinkViaPlatform, AUTH_LINK_RELAY_PATH, type AuthLinkRelayOptions } from '../src/platform/auth-link-relay-client.js';

const BINDING = { platformUrl: 'https://platform.example.test/', machineToken: 'mt-secret', machineId: 'm-1' };
const REQ = { unionId: 'on_alice', appId: 'cli_bot', text: 'Meego 授权：https://meego.example/device' };

function fakeHttp(response: { status: number; json: unknown } | Error) {
  const calls: Array<{ url: string; body: unknown; opts: any }> = [];
  const http: NonNullable<AuthLinkRelayOptions['http']> = {
    post: async (url, body, opts) => {
      calls.push({ url, body, opts });
      if (response instanceof Error) throw response;
      return response;
    },
  };
  return { calls, http };
}

describe('relayAuthLinkViaPlatform', () => {
  it('is unavailable without a binding and never calls out', async () => {
    const { calls, http } = fakeHttp({ status: 200, json: { ok: true, status: 'sent' } });
    expect(await relayAuthLinkViaPlatform(REQ, { binding: null, http })).toBe('unavailable');
    expect(calls).toHaveLength(0);
  });

  it('posts the person, bot, text and machine with the machine token', async () => {
    const { calls, http } = fakeHttp({ status: 200, json: { ok: true, status: 'sent' } });
    expect(await relayAuthLinkViaPlatform(REQ, { binding: BINDING, http })).toBe('sent');
    expect(calls[0]!.url).toBe(`https://platform.example.test${AUTH_LINK_RELAY_PATH}`);
    expect(calls[0]!.opts.headers.authorization).toBe('Bearer mt-secret');
    expect(calls[0]!.body).toEqual({ ...REQ, machineId: 'm-1' });
  });

  it('cancels before the HTTP write when the request expires in the timeout wrapper queue', async () => {
    const { calls, http } = fakeHttp({ status: 200, json: { ok: true, status: 'sent' } });
    let current = true;
    queueMicrotask(() => { current = false; });
    expect(await relayAuthLinkViaPlatform(REQ, { binding: BINDING, http, isCurrent: () => current })).toBe('unavailable');
    expect(calls).toHaveLength(0);
  });

  it('aborts a timed-out HTTP request after one attempt', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const post = vi.fn(async (_url, _body, opts) => {
        signal = opts?.signal;
        return new Promise<never>(() => {});
      });
      const pending = relayAuthLinkViaPlatform(REQ, { binding: BINDING, http: { post }, timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toBe('unavailable');
      expect(signal?.aborted).toBe(true);
      expect(post).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    [{ status: 200, json: { ok: true, status: 'undeliverable', detail: 'feishu code=230013' } }, 'undeliverable'],
    [{ status: 404, json: {} }, 'unavailable'],
    [{ status: 429, json: { error: 'rate_limited' } }, 'unavailable'],
    [{ status: 200, json: { ok: true, status: 'weird' } }, 'unavailable'],
    [new Error('socket hang up'), 'unavailable'],
  ])('classifies %j as %s', async (response, expected) => {
    const { http } = fakeHttp(response as { status: number; json: unknown } | Error);
    expect(await relayAuthLinkViaPlatform(REQ, { binding: BINDING, http })).toBe(expected);
  });
});
