import { describe, expect, it } from 'vitest';
import type { PluginObservationBatchEnvelope, PluginObservationEvent } from '../src/core/cognition/types.js';
import type { LoopbackFetchInit } from '../src/core/loopback-fetch.js';
import {
  __testOnly_setPluginObservationDispatcher,
  emitPluginObservation,
  getDefaultPluginObservationDispatcher,
  PluginObservationDispatcher,
  stopPluginObservationDispatcher,
} from '../src/core/plugins/observations/dispatcher.js';
import type { InstalledPluginRecord, PluginObservationsContribution, PluginRegistryFile } from '../src/core/plugins/types.js';
import type { PluginLoopbackTargetResult } from '../src/core/plugins/webhooks/service-target.js';

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

class FakeClock {
  nowMs = 1_000_000;
  private nextId = 1;
  private timers: FakeTimer[] = [];

  now = () => this.nowMs;

  setTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const timer: FakeTimer = { id: this.nextId++, at: this.nowMs + ms, fn, cleared: false };
    this.timers.push(timer);
    return timer.id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimer = (handle: ReturnType<typeof setTimeout>): void => {
    const id = handle as unknown as number;
    const found = this.timers.find(t => t.id === id);
    if (found) found.cleared = true;
  };

  advance(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      const next = this.timers
        .filter(t => !t.cleared && t.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.cleared = true;
      this.nowMs = next.at;
      next.fn();
    }
    this.nowMs = target;
  }

  pendingCount(): number {
    return this.timers.filter(t => !t.cleared).length;
  }
}

function makePluginRecord(id: string, observations: PluginObservationsContribution): InstalledPluginRecord {
  return {
    id,
    packageName: `botmux-plugin-${id}`,
    version: '1.0.0',
    source: { type: 'local', spec: `/tmp/${id}` },
    manifest: { schemaVersion: 1, id, service: { mode: 'manual' } },
    contributions: {
      service: { entry: 'service/index.js', mode: 'manual' },
      observations,
    },
    installedAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
  };
}

function makeEvent(
  id: string,
  source: PluginObservationEvent['source'] = 'im.message',
  textPreview?: string,
): PluginObservationEvent {
  return {
    eventId: `${source}:${id}`,
    ts: '2026-12-16T00:00:00.000Z',
    source,
    channelRef: { chatId: 'oc_1' },
    kind: source === 'im.message' ? 'message' : source === 'vc.meeting' ? 'vc_activity' : source === 'schedule.run' ? 'schedule_settled' : 'trigger_settled',
    state: 'info',
    ...(textPreview !== undefined ? { textPreview } : {}),
  };
}

function makeLiveTarget(port: number, pid = 1001, processStart = 'boot-1'): PluginLoopbackTargetResult {
  return { ok: true, host: '127.0.0.1', port, token: 'T'.repeat(43), pid, processStart };
}

describe('PluginObservationDispatcher', () => {
  it('takes the zero-overhead fast path when no plugin declares observations', async () => {
    let botsLoaded = 0;
    let requests = 0;
    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => ({ schemaVersion: 1, plugins: {} }),
      loadBots: () => { botsLoaded += 1; return []; },
      readGlobalConfig: () => ({}),
      request: async () => { requests += 1; return new Response(null, { status: 204 }); },
    });

    let builtLazy = 0;
    dispatcher.emit('cli_a', makeEvent('1'));
    dispatcher.emitLazy('cli_a', 'im.message', () => {
      builtLazy += 1;
      return makeEvent('2');
    });
    await dispatcher.waitForIdle();
    expect(botsLoaded).toBe(0);
    expect(builtLazy).toBe(0);
    expect(requests).toBe(0);
  });

  it('enforces strict per-bot isolation, source allow-list, includeTextPreview stripping, and revocation while queued', async () => {
    let bots: Array<{ larkAppId: string; plugins?: string[] }> = [
      { larkAppId: 'cli_a', plugins: ['obs-meta', 'obs-preview'] },
      { larkAppId: 'cli_b', plugins: ['obs-meta'] },
    ];
    let registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'obs-meta': makePluginRecord('obs-meta', {
          schemaVersion: 1,
          endpoint: '/obs/meta',
          sources: ['im.message'],
        }),
        'obs-preview': makePluginRecord('obs-preview', {
          schemaVersion: 1,
          endpoint: '/obs/preview',
          sources: ['im.message', 'vc.meeting'],
          includeTextPreview: true,
        }),
      },
    };
    const received: Array<{ url: string; body: PluginObservationBatchEnvelope }> = [];
    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      loadBots: () => bots,
      readGlobalConfig: () => ({}),
      resolveTarget: id => makeLiveTarget(id === 'obs-meta' ? 41001 : 41002),
      request: async (url, init) => {
        received.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(null, { status: 204 });
      },
    });

    dispatcher.emit('cli_a', makeEvent('m1', 'im.message', 'hello alice'));
    dispatcher.emit('cli_b', makeEvent('m2', 'im.message', 'hello bob'));
    dispatcher.emit('cli_unknown', makeEvent('m3', 'im.message', 'ghost'));
    dispatcher.emit('cli_b', makeEvent('v1', 'vc.meeting', 'meeting snippet'));
    await dispatcher.waitForIdle();

    const metaEnvelopes = received.filter(r => r.url.includes('41001')).map(r => r.body);
    const previewEnvelopes = received.filter(r => r.url.includes('41002')).map(r => r.body);

    // obs-meta sees cli_a and cli_b im.message only, NEVER textPreview and NEVER cli_unknown.
    expect(metaEnvelopes.map(e => ({ app: e.larkAppId, ids: e.events.map(ev => ev.eventId), previews: e.events.map(ev => ev.textPreview) }))).toEqual([
      { app: 'cli_a', ids: ['im.message:m1'], previews: [undefined] },
      { app: 'cli_b', ids: ['im.message:m2'], previews: [undefined] },
    ]);
    // obs-preview is ONLY enabled on cli_a, never receives cli_b events, and receives sanitized textPreview.
    expect(previewEnvelopes).toHaveLength(1);
    expect(previewEnvelopes[0]!.larkAppId).toBe('cli_a');
    expect(previewEnvelopes[0]!.events[0]!.textPreview).toBe('hello alice');

    // Revocation while queued: disable obs-preview on cli_a and flip includeTextPreview to false BEFORE microtask drains.
    received.length = 0;
    dispatcher.emit('cli_a', makeEvent('m4', 'im.message', 'revoked before send'));
    bots = [
      { larkAppId: 'cli_a', plugins: ['obs-meta'] },
      { larkAppId: 'cli_b', plugins: ['obs-meta'] },
    ];
    await dispatcher.waitForIdle();
    expect(received.filter(r => r.url.includes('41002'))).toHaveLength(0);
    expect(received.filter(r => r.url.includes('41001'))).toHaveLength(1);

    // Flipping includeTextPreview true -> false before drain strips textPreview from already-queued event.
    received.length = 0;
    bots = [{ larkAppId: 'cli_a', plugins: ['obs-preview'] }];
    dispatcher.emit('cli_a', makeEvent('m5', 'im.message', 'strip me'));
    registry = {
      schemaVersion: 1,
      plugins: {
        'obs-preview': makePluginRecord('obs-preview', {
          schemaVersion: 1,
          endpoint: '/obs/preview',
          sources: ['im.message'],
          includeTextPreview: false,
        }),
      },
    };
    await dispatcher.waitForIdle();
    expect(received).toHaveLength(1);
    expect(received[0]!.body.events[0]!.textPreview).toBeUndefined();
  });

  it('bounds per-plugin queue, drops oldest, and conserves droppedSinceLastDelivery across failed batches per bot', async () => {
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'obs-q': makePluginRecord('obs-q', {
          schemaVersion: 1,
          endpoint: '/obs',
          sources: ['im.message'],
          maxBatchSize: 2,
        }),
      },
    };
    let nextStatus = 503;
    const delivered: PluginObservationBatchEnvelope[] = [];
    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      loadBots: () => [{ larkAppId: 'cli_a', plugins: ['obs-q'] }, { larkAppId: 'cli_b', plugins: ['obs-q'] }],
      readGlobalConfig: () => ({}),
      resolveTarget: () => makeLiveTarget(41003),
      maxQueue: 4,
      maxConcurrentPerPlugin: 1,
      circuitFailureThreshold: 10,
      request: async (_url, init) => {
        const parsed = JSON.parse(String(init.body)) as PluginObservationBatchEnvelope;
        if (nextStatus >= 200 && nextStatus < 300) {
          delivered.push(parsed);
          return new Response(null, { status: nextStatus });
        }
        return new Response('unavailable', { status: nextStatus });
      },
    });

    // Overflow queue (maxQueue=4): emit 6 events for cli_a -> oldest 2 evicted (dropped=2).
    // First batch of 2 fails (503) -> no retry; dropped becomes 2 + 2 = 4.
    // Remaining 2 also fail (503) -> dropped becomes 4 + 2 = 6.
    for (let i = 1; i <= 6; i++) {
      dispatcher.emit('cli_a', makeEvent(`a${i}`));
    }
    await dispatcher.waitForIdle();
    expect(delivered).toHaveLength(0);

    // Now service becomes healthy: emit 1 event for cli_b (must see dropped=0!) and 1 for cli_a (must see dropped=6!).
    nextStatus = 200;
    dispatcher.emit('cli_b', makeEvent('b1'));
    dispatcher.emit('cli_a', makeEvent('a7'));
    await dispatcher.waitForIdle();

    expect(delivered).toHaveLength(2);
    expect(delivered[0]!.larkAppId).toBe('cli_b');
    expect(delivered[0]!.droppedSinceLastDelivery).toBe(0);
    expect(delivered[1]!.larkAppId).toBe('cli_a');
    expect(delivered[1]!.droppedSinceLastDelivery).toBe(6);
    expect(delivered[1]!.events.map(e => e.eventId)).toEqual(['im.message:a7']);

    // Next healthy delivery for cli_a resets droppedSinceLastDelivery back to 0.
    dispatcher.emit('cli_a', makeEvent('a8'));
    await dispatcher.waitForIdle();
    expect(delivered[2]!.droppedSinceLastDelivery).toBe(0);
  });

  it('enforces maxConcurrent = 2 per plugin and isolates slow plugins from healthy plugins', async () => {
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'obs-slow': makePluginRecord('obs-slow', { schemaVersion: 1, endpoint: '/obs', sources: ['im.message'], maxBatchSize: 1 }),
        'obs-fast': makePluginRecord('obs-fast', { schemaVersion: 1, endpoint: '/obs', sources: ['im.message'], maxBatchSize: 1 }),
      },
    };
    const pendingSlow: Array<() => void> = [];
    let slowActive = 0;
    let slowPeak = 0;
    let fastDelivered = 0;

    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      loadBots: () => [{ larkAppId: 'cli_a', plugins: ['obs-slow', 'obs-fast'] }],
      readGlobalConfig: () => ({}),
      resolveTarget: id => makeLiveTarget(id === 'obs-slow' ? 41010 : 41011),
      maxConcurrentPerPlugin: 2,
      request: async (url) => {
        if (url.includes('41010')) {
          slowActive += 1;
          slowPeak = Math.max(slowPeak, slowActive);
          await new Promise<void>(resolve => pendingSlow.push(resolve));
          slowActive -= 1;
          return new Response(null, { status: 204 });
        }
        fastDelivered += 1;
        return new Response(null, { status: 204 });
      },
    });

    for (let i = 1; i <= 5; i++) dispatcher.emit('cli_a', makeEvent(`e${i}`));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    await new Promise<void>(resolve => setTimeout(resolve, 10));

    expect(slowPeak).toBe(2);
    expect(slowActive).toBe(2);
    expect(fastDelivered).toBe(5);

    while (pendingSlow.length > 0) {
      pendingSlow.shift()!();
      await new Promise<void>(resolve => setTimeout(resolve, 5));
    }
    await dispatcher.waitForIdle();
    expect(slowPeak).toBe(2);
  });

  it('rejects 3xx redirects, enforces 2s timeout, and trips exponential backoff circuit breaker (5s -> 60s) with restart auto-recovery', async () => {
    const clock = new FakeClock();
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'obs-cb': makePluginRecord('obs-cb', { schemaVersion: 1, endpoint: '/obs', sources: ['im.message'], maxBatchSize: 1 }),
      },
    };
    let mode: 'redirect' | 'stall' | 'ok' = 'redirect';
    let target: PluginLoopbackTargetResult = makeLiveTarget(41020, 2001, 'start-A');
    const calls: PluginObservationBatchEnvelope[] = [];
    let attemptCount = 0;

    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      loadBots: () => [{ larkAppId: 'cli_a', plugins: ['obs-cb'] }],
      readGlobalConfig: () => ({}),
      resolveTarget: () => target,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      maxConcurrentPerPlugin: 1,
      timeoutMs: 2_000,
      circuitFailureThreshold: 3,
      circuitBaseBackoffMs: 5_000,
      circuitMaxBackoffMs: 60_000,
      request: async (_url, init: LoopbackFetchInit) => {
        attemptCount += 1;
        const body = JSON.parse(String(init.body)) as PluginObservationBatchEnvelope;
        if (mode === 'redirect') {
          return new Response(null, { status: 307, headers: { location: '/other' } });
        }
        if (mode === 'stall') {
          return await new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
          });
        }
        calls.push(body);
        return new Response(null, { status: 200 });
      },
    });

    // Failure 1 (307 redirect) & Failure 2 (307 redirect)
    dispatcher.emit('cli_a', makeEvent('f1'));
    await dispatcher.waitForIdle();
    dispatcher.emit('cli_a', makeEvent('f2'));
    await dispatcher.waitForIdle();
    expect(attemptCount).toBe(2);
    expect(dispatcher.snapshotStats()[0]!.circuitOpenUntilMs).toBe(0);

    // Failure 3 (2s timeout on stalled request) -> opens circuit for 5_000ms.
    mode = 'stall';
    dispatcher.emit('cli_a', makeEvent('f3'));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    clock.advance(2_000);
    await dispatcher.waitForIdle();
    expect(attemptCount).toBe(3);
    expect(dispatcher.snapshotStats()[0]!.circuitOpenUntilMs).toBe(clock.nowMs + 5_000);

    // Emit while circuit is open -> buffered, ZERO HTTP calls!
    mode = 'redirect';
    dispatcher.emit('cli_a', makeEvent('buffered-1'));
    await dispatcher.waitForIdle();
    expect(attemptCount).toBe(3);

    // Advance 4999ms -> still open.
    clock.advance(4_999);
    await dispatcher.waitForIdle();
    expect(attemptCount).toBe(3);

    // Advance +1ms (total 5_000ms) -> 1 half-open probe fires, fails -> backoff doubles to 10_000ms!
    clock.advance(1);
    await dispatcher.waitForIdle();
    expect(attemptCount).toBe(4);
    expect(dispatcher.snapshotStats()[0]!.circuitOpenUntilMs).toBe(clock.nowMs + 10_000);

    // Repeated probe failures double backoff 10s -> 20s -> 40s -> 60s (capped).
    for (const expectedNextBackoff of [20_000, 40_000, 60_000, 60_000]) {
      const waitMs = dispatcher.snapshotStats()[0]!.circuitOpenUntilMs - clock.nowMs;
      dispatcher.emit('cli_a', makeEvent(`probe-${expectedNextBackoff}`));
      clock.advance(waitMs);
      await dispatcher.waitForIdle();
      expect(dispatcher.snapshotStats()[0]!.circuitOpenUntilMs).toBe(clock.nowMs + expectedNextBackoff);
    }

    // Service restarts with a NEW processStart identity BEFORE the 60s backoff expires -> automatic recovery!
    mode = 'ok';
    target = makeLiveTarget(41020, 2002, 'start-B');
    clock.advance(1_000);
    dispatcher.emit('cli_a', makeEvent('recovered-1'));
    await dispatcher.waitForIdle();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.events.map(e => e.eventId)).toEqual(['im.message:recovered-1']);
    expect(calls[0]!.droppedSinceLastDelivery).toBe(8); // f1, f2, f3, buffered-1, + 4 failed probes
    expect(dispatcher.snapshotStats()[0]!.consecutiveFailures).toBe(0);
    expect(dispatcher.snapshotStats()[0]!.circuitOpenUntilMs).toBe(0);

    dispatcher.stop();
    expect(clock.pendingCount()).toBe(0);
  });

  it('does not double-bump backoff when two concurrent pre-trip failures settle in the same wave', async () => {
    const clock = new FakeClock();
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'obs-wave': makePluginRecord('obs-wave', { schemaVersion: 1, endpoint: '/obs', sources: ['im.message'], maxBatchSize: 1 }),
      },
    };
    const rejectors: Array<() => void> = [];
    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      loadBots: () => [{ larkAppId: 'cli_a', plugins: ['obs-wave'] }],
      readGlobalConfig: () => ({}),
      resolveTarget: () => makeLiveTarget(41030),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      maxConcurrentPerPlugin: 2,
      circuitFailureThreshold: 3,
      circuitBaseBackoffMs: 5_000,
      circuitMaxBackoffMs: 60_000,
      request: async () => new Promise<Response>((resolve) => {
        rejectors.push(() => resolve(new Response(null, { status: 500 })));
      }),
    });

    // 2 initial failures -> consecutiveFailures = 2.
    dispatcher.emit('cli_a', makeEvent('w1'));
    dispatcher.emit('cli_a', makeEvent('w2'));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    rejectors.shift()!();
    rejectors.shift()!();
    await dispatcher.waitForIdle();
    expect(dispatcher.snapshotStats()[0]!.consecutiveFailures).toBe(2);

    // Launch 2 concurrent requests in the same pre-trip wave; BOTH fail -> backoff must be 5_000ms (not 10_000ms!).
    dispatcher.emit('cli_a', makeEvent('w3'));
    dispatcher.emit('cli_a', makeEvent('w4'));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(rejectors).toHaveLength(2);
    rejectors.shift()!();
    rejectors.shift()!();
    await dispatcher.waitForIdle();
    expect(dispatcher.snapshotStats()[0]!.circuitOpenUntilMs).toBe(clock.nowMs + 5_000);
  });

  it('splits live batches exceeding 64 KiB across multiple HTTP requests without losing events', async () => {
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'obs-cap': makePluginRecord('obs-cap', {
          schemaVersion: 1,
          endpoint: '/obs',
          sources: ['im.message'],
          includeTextPreview: true,
          maxBatchSize: 16,
        }),
      },
    };
    const batches: PluginObservationBatchEnvelope[] = [];
    const byteLengths: number[] = [];
    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      loadBots: () => [{ larkAppId: 'cli_a', plugins: ['obs-cap'] }],
      readGlobalConfig: () => ({}),
      resolveTarget: () => makeLiveTarget(41040),
      maxBodyBytes: 1_200,
      maxConcurrentPerPlugin: 1,
      request: async (_url, init) => {
        const raw = String(init.body);
        byteLengths.push(Buffer.byteLength(raw, 'utf8'));
        batches.push(JSON.parse(raw));
        return new Response(null, { status: 204 });
      },
    });

    for (let i = 1; i <= 5; i++) {
      dispatcher.emit('cli_a', makeEvent(`big-${i}`, 'im.message', 'x'.repeat(400)));
    }
    await dispatcher.waitForIdle();

    expect(batches.length).toBeGreaterThan(1);
    expect(byteLengths.every(n => n <= 1_200)).toBe(true);
    expect(batches.flatMap(b => b.events.map(e => e.eventId))).toEqual([
      'im.message:big-1',
      'im.message:big-2',
      'im.message:big-3',
      'im.message:big-4',
      'im.message:big-5',
    ]);
  });

  it('cancels oversized (> 1 KiB) response streams cleanly and stops cleanly on stop()', async () => {
    const clock = new FakeClock();
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'obs-stream': makePluginRecord('obs-stream', { schemaVersion: 1, endpoint: '/obs', sources: ['im.message'] }),
      },
    };
    let cancelled = false;
    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      loadBots: () => [{ larkAppId: 'cli_a', plugins: ['obs-stream'] }],
      readGlobalConfig: () => ({}),
      resolveTarget: () => makeLiveTarget(41050),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      maxResponseBytes: 1_024,
      request: async () => {
        let emitted = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            emitted += 1;
            if (emitted > 50) { controller.close(); return; }
            controller.enqueue(new Uint8Array(512).fill(65));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, { status: 200 });
      },
    });

    dispatcher.emit('cli_a', makeEvent('s1'));
    await dispatcher.waitForIdle();
    expect(cancelled).toBe(true);
    expect(dispatcher.snapshotStats()[0]!.consecutiveFailures).toBe(0);

    dispatcher.stop();
    dispatcher.emit('cli_a', makeEvent('after-stop'));
    await dispatcher.waitForIdle();
    expect(dispatcher.snapshotStats()).toEqual([]);
  });

  it('arms retryTimer when events arrive mid-unwinding of a pre-trip wave (no stranded queue) and prevents trailing epoch-0 double-bump', async () => {
    const clock = new FakeClock();
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'obs-strand': makePluginRecord('obs-strand', { schemaVersion: 1, endpoint: '/obs', sources: ['im.message'], maxBatchSize: 1 }),
      },
    };
    const pending: Array<(ok: boolean) => void> = [];
    const delivered: string[] = [];
    let healthy = false;
    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      loadBots: () => [{ larkAppId: 'cli_a', plugins: ['obs-strand'] }],
      readGlobalConfig: () => ({}),
      resolveTarget: () => makeLiveTarget(41060),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      maxConcurrentPerPlugin: 2,
      timeoutMs: 2_000,
      circuitFailureThreshold: 3,
      circuitBaseBackoffMs: 1_000,
      circuitMaxBackoffMs: 60_000,
      request: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as PluginObservationBatchEnvelope;
        if (healthy) {
          delivered.push(...body.events.map(e => e.eventId));
          return new Response(null, { status: 204 });
        }
        return await new Promise<Response>((resolve) => {
          pending.push((ok) => {
            if (ok) {
              delivered.push(...body.events.map(e => e.eventId));
              resolve(new Response(null, { status: 204 }));
            } else {
              resolve(new Response(null, { status: 500 }));
            }
          });
        });
      },
    });

    // Drive consecutiveFailures to 2.
    dispatcher.emit('cli_a', makeEvent('e1'));
    dispatcher.emit('cli_a', makeEvent('e2'));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    pending.shift()!(false);
    pending.shift()!(false);
    await dispatcher.waitForIdle();

    // Pre-trip wave of 2 concurrent requests (e3, e4); queue becomes empty.
    dispatcher.emit('cli_a', makeEvent('e3'));
    dispatcher.emit('cli_a', makeEvent('e4'));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(pending).toHaveLength(2);

    // e3 fails fast at t+100 -> opens circuit until t+1100 (backoff = 1000ms).
    clock.advance(100);
    pending.shift()!(false);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(dispatcher.snapshotStats()[0]!.circuitOpenUntilMs).toBe(clock.nowMs + 1_000);

    // e5 arrives while e4 is still in flight -> queued, must NOT be stranded.
    clock.advance(100);
    dispatcher.emit('cli_a', makeEvent('e5'));
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    // e4 settles late past circuitOpenUntilMs (timeoutMs=2000 > baseBackoff=1000).
    // Must NOT double-bump backoff and MUST drain/deliver e5 once healthy!
    healthy = true;
    clock.advance(1_100);
    pending.shift()!(false);
    await dispatcher.waitForIdle();
    expect(delivered).toEqual(['im.message:e5']);

    // Now re-verify stranded queue specifically when e4 settles BEFORE circuitOpenUntilMs.
    healthy = false;
    delivered.length = 0;
    dispatcher.emit('cli_a', makeEvent('s1'));
    dispatcher.emit('cli_a', makeEvent('s2'));
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    pending.shift()!(false);
    pending.shift()!(false);
    await dispatcher.waitForIdle();

    dispatcher.emit('cli_a', makeEvent('s3'));
    dispatcher.emit('cli_a', makeEvent('s4'));
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    clock.advance(100);
    pending.shift()!(false); // opens circuit for 1_000ms
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    clock.advance(100);
    dispatcher.emit('cli_a', makeEvent('s5'));
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    clock.advance(100);
    pending.shift()!(false); // settles BEFORE circuitOpenUntilMs -> retryTimer MUST be armed!
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(clock.pendingCount()).toBeGreaterThan(0);

    healthy = true;
    clock.advance(1_000);
    await dispatcher.waitForIdle();
    expect(delivered).toEqual(['im.message:s5']);
  });

  it('caps half-open probes at concurrency 1, trips circuit on offline targets, throttles open-circuit probes, and filters shrunken sources on dequeue', async () => {
    const clock = new FakeClock();
    let registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'obs-guards': makePluginRecord('obs-guards', {
          schemaVersion: 1,
          endpoint: '/obs',
          sources: ['im.message', 'vc.meeting'],
          maxBatchSize: 1,
        }),
      },
    };
    let targetOnline = false;
    let resolveTargetCalls = 0;
    const heldProbes: Array<() => void> = [];
    let peakHalfOpen = 0;
    let activeHalfOpen = 0;
    const delivered: string[] = [];

    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      loadBots: () => [{ larkAppId: 'cli_a', plugins: ['obs-guards'] }],
      readGlobalConfig: () => ({}),
      resolveTarget: () => {
        resolveTargetCalls += 1;
        return targetOnline
          ? makeLiveTarget(41070, 3001, 'online-1')
          : { ok: false, status: 503, error: 'plugin_service_unavailable' };
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      maxConcurrentPerPlugin: 2,
      circuitFailureThreshold: 3,
      circuitBaseBackoffMs: 5_000,
      circuitRestartProbeIntervalMs: 1_000,
      request: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as PluginObservationBatchEnvelope;
        activeHalfOpen += 1;
        peakHalfOpen = Math.max(peakHalfOpen, activeHalfOpen);
        await new Promise<void>(resolve => heldProbes.push(resolve));
        activeHalfOpen -= 1;
        delivered.push(...body.events.map(e => e.eventId));
        return new Response(null, { status: 204 });
      },
    });

    // M10: 3 offline failures trip circuit breaker.
    for (let i = 1; i <= 3; i++) {
      dispatcher.emit('cli_a', makeEvent(`off-${i}`));
      await dispatcher.waitForIdle();
    }
    expect(resolveTargetCalls).toBe(3);
    expect(dispatcher.snapshotStats()[0]!.circuitOpenUntilMs).toBe(clock.nowMs + 5_000);

    // P2-5: Burst of 20 events within 500ms while open must NOT trigger 20 resolveTarget() probes.
    const callsBeforeBurst = resolveTargetCalls;
    for (let i = 1; i <= 20; i++) {
      clock.advance(20);
      dispatcher.emit('cli_a', makeEvent(`burst-${i}`, i % 2 === 0 ? 'vc.meeting' : 'im.message'));
      await new Promise<void>(resolve => queueMicrotask(resolve));
    }
    expect(resolveTargetCalls - callsBeforeBurst).toBe(0);

    // M11: Shrink sources allow-list to ['im.message'] while vc.meeting events are queued.
    registry = {
      schemaVersion: 1,
      plugins: {
        'obs-guards': makePluginRecord('obs-guards', {
          schemaVersion: 1,
          endpoint: '/obs',
          sources: ['im.message'],
          maxBatchSize: 1,
        }),
      },
    };

    // Advance past backoff expiration -> half-open probe must cap concurrency strictly at 1 (M6),
    // even though maxConcurrentPerPlugin = 2 and >1 events are queued.
    targetOnline = true;
    clock.advance(5_000);
    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(peakHalfOpen).toBe(1);
    expect(activeHalfOpen).toBe(1);

    // Release half-open probe and drain remaining queue.
    while (heldProbes.length > 0) {
      heldProbes.shift()!();
      await new Promise<void>(resolve => setTimeout(resolve, 1));
    }
    await dispatcher.waitForIdle();
    expect(delivered.length).toBe(10);
    expect(delivered.every(id => id.startsWith('im.message:'))).toBe(true);
  });

  it('unblocks stalled streams ignoring fetch AbortSignal, purges drops on in-flight revocation, prunes uninstalled lanes, and never resurrects stopped singleton', async () => {
    const clock = new FakeClock();
    let bots: Array<{ larkAppId: string; plugins?: string[] }> = [{ larkAppId: 'cli_a', plugins: ['obs-life'] }];
    let registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'obs-life': makePluginRecord('obs-life', { schemaVersion: 1, endpoint: '/obs', sources: ['im.message'], maxBatchSize: 1 }),
      },
    };
    const delivered: PluginObservationBatchEnvelope[] = [];
    let mode: 'hang-stream' | 'fail-delayed' | 'ok' = 'hang-stream';
    let finishDelayed!: () => void;
    let pullEntered!: () => void;
    const pullEnteredPromise = new Promise<void>(resolve => { pullEntered = resolve; });

    const dispatcher = new PluginObservationDispatcher({
      readRegistry: () => registry,
      loadBots: () => bots,
      readGlobalConfig: () => ({}),
      resolveTarget: () => makeLiveTarget(41080),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      timeoutMs: 2_000,
      circuitFailureThreshold: 10,
      request: async (_url, init) => {
        if (mode === 'hang-stream') {
          // Stream ignores fetch signal and parks immediately inside pull() on the
          // very first reader.read(); dispatcher's abort listener must cancel it.
          const stream = new ReadableStream<Uint8Array>({
            pull() {
              pullEntered();
              return new Promise<void>(() => {});
            },
          });
          return new Response(stream, { status: 200 });
        }
        if (mode === 'fail-delayed') {
          await new Promise<void>(resolve => { finishDelayed = resolve; });
          return new Response(null, { status: 503 });
        }
        delivered.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      },
    });

    // P2-2: stream parked inside pull() that ignores fetch signal must unblock
    // immediately at 2_000ms (M19 fails deterministically within 150ms if listener is removed).
    dispatcher.emit('cli_a', makeEvent('hang-1'));
    await pullEnteredPromise;
    expect(dispatcher.snapshotStats()[0]!.inFlight).toBe(1);
    clock.advance(2_000);
    const settledBeforeDeadline = await Promise.race([
      dispatcher.waitForIdle().then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 150)),
    ]);
    expect(settledBeforeDeadline).toBe(true);
    expect(dispatcher.snapshotStats()[0]!.inFlight).toBe(0);
    expect(dispatcher.snapshotStats()[0]!.consecutiveFailures).toBe(1);

    // P2-1: revoking plugin while batch is in flight must purge droppedByApp instead of resurrecting stale drops on re-enable.
    mode = 'fail-delayed';
    dispatcher.emit('cli_a', makeEvent('rev-1'));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    bots = [{ larkAppId: 'cli_a', plugins: [] }];
    finishDelayed();
    await dispatcher.waitForIdle();
    expect(dispatcher.snapshotStats()[0]!.droppedByApp).toEqual({});

    mode = 'ok';
    bots = [{ larkAppId: 'cli_a', plugins: ['obs-life'] }];
    dispatcher.emit('cli_a', makeEvent('reenabled-1'));
    await dispatcher.waitForIdle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.droppedSinceLastDelivery).toBe(0);

    // P2-1 / R2-P2-2: uninstalling an already-idle or drop-holding plugin prunes its lane on next emit.
    mode = 'fail-delayed';
    dispatcher.emit('cli_a', makeEvent('drop-before-uninstall'));
    await new Promise<void>(resolve => queueMicrotask(resolve));
    finishDelayed();
    await dispatcher.waitForIdle();
    expect(dispatcher.snapshotStats().find(s => s.pluginId === 'obs-life')?.droppedByApp).toEqual({ cli_a: 1 });

    registry = { schemaVersion: 1, plugins: {} };
    dispatcher.emit('cli_a', makeEvent('trigger-reap'));
    await dispatcher.waitForIdle();
    expect(dispatcher.snapshotStats()).toEqual([]);

    // P1-6: stopPluginObservationDispatcher() retains stopped singleton and never resurrects a live instance on late emit.
    const prevSingleton = __testOnly_setPluginObservationDispatcher(undefined);
    try {
      stopPluginObservationDispatcher();
      const stoppedSingleton = getDefaultPluginObservationDispatcher();
      expect(stoppedSingleton.isStopped()).toBe(true);
      emitPluginObservation('cli_a', makeEvent('late-shutdown'));
      expect(getDefaultPluginObservationDispatcher()).toBe(stoppedSingleton);
      expect(getDefaultPluginObservationDispatcher().isStopped()).toBe(true);
    } finally {
      __testOnly_setPluginObservationDispatcher(prevSingleton);
    }
  });
});
