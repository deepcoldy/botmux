import { describe, expect, it, vi } from 'vitest';
import {
  claimPromptContextEnvelopeWithLiveOrigin,
  claimPromptContextEnvelopeWithRetry,
} from '../src/services/prompt-context-claim-client.js';

function response(status: number, envelope?: string): Response {
  return new Response(JSON.stringify(envelope === undefined ? {} : { ok: true, envelope }), {
    status, headers: { 'content-type': 'application/json' },
  });
}

describe('prompt context claim client retry', () => {
  it('retries an explicit 404 until the queued registration becomes visible', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const request = vi.fn()
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(response(200, 'ENV'));
    const envelope = await claimPromptContextEnvelopeWithRetry(request, {
      retryForMs: 100,
      retryIntervalMs: 10,
      now: () => now,
      sleep: async ms => { sleeps.push(ms); now += ms; },
    });
    expect(envelope).toBe('ENV');
    expect(request).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([10, 10]);
  });

  it('stops at the bounded deadline when every response is 404', async () => {
    let now = 0;
    const request = vi.fn(async () => response(404));
    const envelope = await claimPromptContextEnvelopeWithRetry(request, {
      retryForMs: 25,
      retryIntervalMs: 10,
      now: () => now,
      sleep: async ms => { now += ms; },
    });
    expect(envelope).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(4);
    expect(now).toBe(25);
  });

  it('does not retry non-404 failures or a transport error that may hide a successful pop', async () => {
    const forbidden = vi.fn(async () => response(403));
    await expect(claimPromptContextEnvelopeWithRetry(forbidden)).resolves.toBeUndefined();
    expect(forbidden).toHaveBeenCalledTimes(1);

    const failed = vi.fn(async () => { throw new Error('response lost'); });
    await expect(claimPromptContextEnvelopeWithRetry(failed)).rejects.toThrow('response lost');
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('retries transport failures only for an explicitly idempotent request', async () => {
    let now = 0;
    let attempts = 0;
    await claimPromptContextEnvelopeWithRetry(async () => {
      attempts++;
      if (attempts === 1) throw new Error('request reached the server, but its response was lost');
      return response(200);
    }, {
      retryTransportErrors: true,
      retryForMs: 100,
      retryIntervalMs: 10,
      now: () => now,
      sleep: async ms => { now += ms; },
    });
    expect(attempts).toBe(2);
  });

  it('retries 403 origin_unproven in live-origin mode (re-reading capability and ipcPort) but never retries managed_action_required', async () => {
    let now = 0;
    let attempt = 0;
    const seenPorts: Array<number | undefined> = [];
    const seenCaps: unknown[] = [];
    const envelope = await claimPromptContextEnvelopeWithLiveOrigin({
      fingerprint: 'a'.repeat(64),
      prefix: 'hello',
      readOrigin: () => attempt === 0
        ? { capability: 'oldcap'.padEnd(64, '0'), turnId: 't1', ipcPort: 19001 }
        : { capability: 'newcap'.padEnd(64, '0'), turnId: 't2', ipcPort: 19002 },
      request: async (body, claim) => {
        seenPorts.push(claim?.ipcPort);
        seenCaps.push(body.originCapability);
        attempt++;
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: 'origin_unproven' }), { status: 403 });
        }
        return response(200, 'ROTATED_ENV');
      },
    }, {
      retryForMs: 100,
      retryIntervalMs: 10,
      now: () => now,
      sleep: async ms => { now += ms; },
    });
    expect(envelope).toBe('ROTATED_ENV');
    expect(seenPorts).toEqual([19001, 19002]);
    expect(seenCaps).toEqual(['oldcap'.padEnd(64, '0'), 'newcap'.padEnd(64, '0')]);

    // 403 managed_action_required must abort on attempt 1.
    const managedReq = vi.fn(async () => new Response(JSON.stringify({ error: 'managed_action_required' }), { status: 403 }));
    const blocked = await claimPromptContextEnvelopeWithLiveOrigin({
      fingerprint: 'a'.repeat(64),
      readOrigin: () => ({ capability: 'cap'.padEnd(64, '0') }),
      request: managedReq,
    }, { retryForMs: 100, retryIntervalMs: 10 });
    expect(blocked).toBeUndefined();
    expect(managedReq).toHaveBeenCalledTimes(1);
  });

  it('retries only the listed "not settled yet" 503 codes and gives up on every other one', async () => {
    let now = 0;
    let attempts = 0;
    // A live worker that acknowledges late: the daemon answers unconfirmed
    // until the same wake attempt settles, which this retry joins.
    const envelope = await claimPromptContextEnvelopeWithRetry(async () => {
      attempts++;
      return attempts < 3
        ? new Response(JSON.stringify({ ok: false, error: 'native_wake_worker_unconfirmed' }), { status: 503 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 });
    }, {
      retryForMs: 500,
      retryIntervalMs: 10,
      retryErrorCodes: ['native_wake_worker_unconfirmed'],
      now: () => now,
      sleep: async ms => { now += ms; },
    });
    expect(envelope).toBeUndefined();
    expect(attempts).toBe(3);

    // A refused wake is never retried: the worker is gone, so asking again
    // could only repeat a refusal.
    const unavailable = vi.fn(async () => new Response(
      JSON.stringify({ ok: false, error: 'native_wake_worker_unavailable' }), { status: 503 }));
    await expect(claimPromptContextEnvelopeWithRetry(unavailable, {
      retryForMs: 500,
      retryErrorCodes: ['native_wake_worker_unconfirmed'],
      now: () => now,
      sleep: async ms => { now += ms; },
    })).resolves.toBeUndefined();
    expect(unavailable).toHaveBeenCalledTimes(1);
  });

  it('says that the submission was reported from the moment a 404 says so, and not before', async () => {
    const answers = [
      { status: 404, body: { error: 'not_found' } },
      { status: 404, body: { error: 'not_found', submissionReported: true } },
      { status: 403, body: { error: 'origin_unproven' } },
      { status: 404, body: { error: 'not_found' } },
      { status: 200, body: { ok: true, envelope: 'ENV' } },
    ];
    const said: unknown[] = [];
    const envelope = await claimPromptContextEnvelopeWithLiveOrigin({
      fingerprint: 'a'.repeat(64),
      readOrigin: () => ({ capability: 'c'.repeat(64) }),
      request: async body => {
        const { status, body: answer } = answers[said.push(body.submissionReported) - 1]!;
        return new Response(JSON.stringify(answer), { status });
      },
    }, { now: () => 0, sleep: async () => {} });
    expect(envelope).toBe('ENV');
    expect(said).toEqual([undefined, undefined, true, true, true]);
  });
});
