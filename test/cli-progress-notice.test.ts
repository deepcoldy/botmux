import { EventEmitter } from 'node:events';
import * as control from '../src/utils/codex-app-control.js';
import { CodexAppTurnDispatchQueue } from '../src/utils/codex-app-turn-dispatch.js';
import { CodexAppReadyAuthority, CodexAppTurnLiveness, applyTrustedCodexAppStateMarker } from '../src/utils/codex-app-turn-liveness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { describe, expect, it, vi } from 'vitest';
import { CliProgressNotifier, cliProgressNoticeCard, type CliProgressNotice, type CliProgressNoticeDeps } from '../src/services/cli-progress-notice.js';
import { normalizeNoProgressNotifyPolicy } from '../src/services/no-progress-notify-policy.js';

function harness(records: CliProgressNotice[] = []) {
  let now = 0, allowed = true, waiting = false;
  const deps: CliProgressNoticeDeps = {
    records: () => records, now: () => now, persist: vi.fn(), allowed: () => allowed, waiting: () => waiting,
    timeout: () => 300_000,
    send: vi.fn(async (_r, level, guard) => { guard(); return `notice-${level}`; }),
    update: vi.fn(async (_r, _id, guard) => { guard(); }), error: vi.fn(), warn: vi.fn(),
  };
  const n = new CliProgressNotifier(deps);
  return { n, deps, records, time: (v: number) => { now = v; },
    allow: (v: boolean) => { allowed = v; }, wait: (v: boolean) => { waiting = v; },
    begin: () => n.begin('om_turn', undefined, 'ou_original', 1) };
}

describe('daemon-owned CLI silence notices', () => {
  it('requests only in-place changes at 90s and clears the quiet state on progress', async () => {
    const h = harness();
    const quiet = h.deps.quiet = vi.fn();
    h.begin(); h.time(89_999); await h.n.poll();
    expect(quiet).not.toHaveBeenCalled();
    h.time(90_000); await h.n.poll(); await h.n.poll();
    expect(quiet).toHaveBeenCalledExactlyOnceWith(h.records[0], true);
    expect(h.deps.send).not.toHaveBeenCalled();
    h.n.progress('om_turn', undefined, 1, 'tool_started');
    expect(quiet).toHaveBeenLastCalledWith(h.records[0], false);
    h.time(179_999); await h.n.poll();
    expect(quiet).toHaveBeenCalledTimes(2);
  });

  it('clears the quiet phase on unmute after progress during a mute', async () => {
    const h = harness(); h.begin();
    const quiet = h.deps.quiet = vi.fn();
    h.time(90_000); await h.n.poll();
    h.allow(false); h.n.progress('om_turn', undefined, 1);
    h.allow(true); h.time(105_000); await h.n.poll();
    expect(quiet.mock.calls.map(call => call[1])).toEqual([true, false]);
  });

  it('drops a summary hidden before transport and retries with only the stage', async () => {
    const h = harness(); h.begin();
    let visible = true;
    h.deps.summary = () => visible ? 'milestone' : undefined;
    const delivered: (string | undefined)[] = [];
    h.deps.send = async (_r, _level, guard, summary) => {
      visible = false; guard(); delivered.push(summary); return 'id';
    };
    h.time(300_000); await h.n.poll();
    expect(delivered).toEqual([]);
    h.time(315_000); await h.n.poll();
    expect(delivered).toEqual([undefined]);
  });

  it('keeps reminders active if an in-place card refresh fails', async () => {
    const h = harness(); h.begin();
    h.deps.quiet = () => { throw new Error('card unavailable'); };
    h.time(300_000); await h.n.poll();
    expect(h.deps.send).toHaveBeenCalledTimes(1);
    expect(h.deps.error).toHaveBeenCalledTimes(1);
  });

  it('reports a confirmed loss independently of silence, then preserves the two quiet levels', async () => {
    const h = harness(); h.begin();
    h.n.fault('om_turn', undefined, 1, 'exited');
    await h.n.poll(); await h.n.poll();
    expect(h.deps.send).toHaveBeenCalledTimes(1);
    expect(h.records[0].claimed).toBe(0);
    h.n.progress('om_turn', undefined, 1, 'model_output'); await h.n.poll();
    h.time(300_000); await h.n.poll(); h.time(900_000); await h.n.poll();
    expect(h.deps.send).toHaveBeenCalledTimes(3);
  });

  it('does not deliver a muted disconnect after notifications resume', async () => {
    const h = harness(); h.begin();
    h.allow(false);
    h.n.fault('om_turn', undefined, 1, 'disconnected');
    h.allow(true);
    await h.n.poll();
    expect(h.deps.send).not.toHaveBeenCalled();
    h.n.fault('om_turn', undefined, 1, 'disconnected');
    await h.n.poll();
    expect(h.deps.send).toHaveBeenCalledOnce();
  });

  it('keeps the red alert when a second disconnect races the first acknowledgement', async () => {
    const h = harness(); h.begin();
    const lose = () => h.n.fault('om_turn', undefined, 1, 'disconnected');
    h.deps.send = vi.fn(async (_r, _level, guard) => {
      guard();
      h.time(150); h.n.reconnected('om_turn', undefined, 1);
      h.time(300); lose();
      return 'om_red';
    });
    lose(); await h.n.poll();
    h.time(15_000); await h.n.poll();
    expect(h.records[0]).toMatchObject({ faultMessageId: 'om_red', stalled: true });
    expect(JSON.parse(cliProgressNoticeCard(h.records[0], 15_000)).header.template).toBe('red');
    expect(h.deps.send).toHaveBeenCalledTimes(1);
  });

  it('cancels a quiet reminder if a confirmed disconnect wins before transport', async () => {
    const h = harness(); h.begin(); h.time(300_000);
    const sent: number[] = [];
    h.deps.send = async (_r, level, guard) => {
      h.n.fault('om_turn', undefined, 1, 'disconnected');
      guard(); sent.push(level); return 'om_red';
    };
    await h.n.poll(); await h.n.poll();
    expect(sent).toEqual([3]);
    expect(h.records[0].claimed).toBe(0);
  });

  it('does not deliver a fault that recovered before transport', async () => {
    const h = harness(); h.begin();
    const transport = vi.fn();
    h.deps.send = async (_r, _level, guard) => {
      h.n.reconnected('om_turn', undefined, 1);
      guard(); transport(); return 'om_lost';
    };
    h.n.fault('om_turn', undefined, 1, 'disconnected'); await h.n.poll();
    expect(transport).not.toHaveBeenCalled();
    expect(h.records[0].deliveryPending).toBe(false);
    expect(h.records[0].faultMessageId).toBeFalsy();
  });

  it('fires without any model callback at 5min, escalates once at 15min, never repeats', async () => {
    const h = harness(); h.begin();
    h.time(299_999); await h.n.poll(); expect(h.deps.send).not.toHaveBeenCalled();
    h.time(300_000); await h.n.poll(); expect(h.deps.send).toHaveBeenCalledTimes(1);
    h.time(899_999); await h.n.poll(); expect(h.deps.send).toHaveBeenCalledTimes(1);
    h.time(900_000); await h.n.poll(); h.time(9_000_000); await h.n.poll();
    expect(h.deps.send).toHaveBeenCalledTimes(2);
  });
  it('does not monitor a queued turn before an execution start', async () => {
    const h = harness(); h.time(9_000_000); await h.n.poll(); expect(h.deps.send).not.toHaveBeenCalled();
  });
  it('progress resets quiet time; recovery and terminal patch the same cards without new mentions', async () => {
    const h = harness(); h.begin(); h.time(240_000);
    h.n.progress('om_turn', undefined, 1, 'tool_started');
    h.time(300_000); await h.n.poll(); expect(h.deps.send).not.toHaveBeenCalled();
    h.time(540_000); await h.n.poll(); expect(h.deps.send).toHaveBeenCalledTimes(1);
    h.n.progress('om_turn', undefined, 1, 'tool_returned'); await h.n.poll();
    expect(h.deps.update).toHaveBeenCalledTimes(1);
    expect(cliProgressNoticeCard(h.records[0], 540_000)).not.toContain('<at');
    h.n.finish('om_turn'); await h.n.poll(); expect(h.deps.update).toHaveBeenCalledTimes(2);
    h.time(9_000_000); await h.n.poll(); expect(h.deps.send).toHaveBeenCalledTimes(1);
  });
  it('waits for user/approval without warning; starts a fresh window after the wait', async () => {
    const h = harness(); h.begin(); h.wait(true); h.time(900_000); await h.n.poll();
    expect(h.deps.send).not.toHaveBeenCalled(); h.wait(false); await h.n.poll();
    h.time(1_199_999); await h.n.poll(); expect(h.deps.send).not.toHaveBeenCalled();
    h.time(1_200_000); await h.n.poll(); expect(h.deps.send).toHaveBeenCalledTimes(1);
  });
  it('persisted receipts survive reconnect and do not change original initiator', async () => {
    const h = harness(); h.begin(); h.time(300_000); await h.n.poll(); h.n.dispose();
    const restored = harness(JSON.parse(JSON.stringify(h.records)));
    restored.n.begin('om_turn', undefined, 'ou_followup', 2); restored.time(300_001); await restored.n.poll();
    expect(restored.deps.send).not.toHaveBeenCalled(); expect(restored.records[0].caller).toBe('ou_original');
    restored.time(900_000); await restored.n.poll(); expect(restored.deps.send).toHaveBeenCalledTimes(1);
  });
  it('does not revive final turns on duplicate starts', async () => {
    const h = harness(); h.begin(); h.n.reply('om_turn', true); h.begin();
    h.time(900_000); await h.n.poll(); expect(h.deps.send).not.toHaveBeenCalled();
  });
  it('fences stale generations and attempts; disposal prevents future writes', async () => {
    const h = harness(); h.begin(); h.time(200_000);
    h.n.progress('om_turn', undefined, 0, 'tool_returned');
    h.n.progress('om_turn', 2, 1, 'tool_returned'); h.n.finish('om_turn', 2);
    expect(h.records[0].progressAt).toBe(0); h.time(300_000); h.allow(false); await h.n.poll();
    expect(h.deps.send).not.toHaveBeenCalled(); h.allow(true); h.n.dispose(); await h.n.poll();
    expect(h.deps.send).not.toHaveBeenCalled();
  });
  it('claims durably before transport and never blindly resends an ambiguous send, including escalation', async () => {
    const h = harness(); h.begin();
    h.deps.send = vi.fn(async () => { expect(h.records[0].claimed).toBe(1); throw new Error('ACK lost'); });
    h.time(300_000); await h.n.poll(); h.time(900_000); await h.n.poll();
    expect(h.deps.send).toHaveBeenCalledTimes(1);
    const restored = harness(JSON.parse(JSON.stringify(h.records))); restored.time(900_001); restored.begin();
    await restored.n.poll(); expect(restored.deps.send).not.toHaveBeenCalled();
  });
  it('does not escalate a claimed send left without an ACK by a daemon crash', async () => {
    const h = harness(); h.begin(); h.records[0].claimed = 1; h.records[0].deliveryPending = true;
    const restored = harness(JSON.parse(JSON.stringify(h.records))); restored.time(900_000); restored.begin();
    await restored.n.poll(); expect(restored.deps.send).not.toHaveBeenCalled();
  });
  it('fails closed when the durable claim cannot be saved', async () => {
    const h = harness(); h.begin(); h.deps.persist = () => { throw new Error('disk'); };
    h.time(300_000); await expect(h.n.poll()).rejects.toThrow('disk'); expect(h.deps.send).not.toHaveBeenCalled();
  });
  it('rechecks ownership and terminal state immediately before the external write', async () => {
    const h = harness(); h.begin(); const writes = vi.fn();
    h.deps.send = async (_r, _level, guard) => { h.n.finish('om_turn'); guard(); writes(); return 'id'; };
    h.time(300_000); await h.n.poll(); expect(writes).not.toHaveBeenCalled();
  });
  it('serializes polls and patches a progress event that raced the send ACK', async () => {
    const h = harness(); h.begin(); let resolve!: (id: string) => void;
    h.deps.send = vi.fn(async (_r, _level, guard) => { guard(); return new Promise<string>(r => { resolve = r; }); });
    h.time(300_000); const poll = h.n.poll(); const concurrentPoll = h.n.poll();
    h.n.progress('om_turn', undefined, 1, 'model_output'); resolve('id'); await poll; await concurrentPoll; await h.n.poll();
    expect(h.deps.send).toHaveBeenCalledTimes(1); expect(h.deps.update).toHaveBeenCalledTimes(1);
  });
  it('periodically persists continuous same-stage progress (not only stage transitions)', () => {
    const h = harness(); h.begin(); const initial = vi.mocked(h.deps.persist).mock.calls.length;
    for (let i = 1; i <= 60; i++) { h.time(i * 1000); h.n.progress('om_turn', undefined, 1, 'model_output'); }
    expect(vi.mocked(h.deps.persist).mock.calls.length - initial).toBeGreaterThanOrEqual(6);
    expect(vi.mocked(h.deps.persist).mock.calls.length - initial).toBeLessThan(10);
  });
  it('renders a passive schema 2 card mentioning only the recorded caller, without tool payloads', () => {
    const h = harness(); h.begin(); h.records[0].stalled = true; h.records[0].stage = 'tool_started';
    const card = JSON.parse(cliProgressNoticeCard(h.records[0], 300_000));
    const text = card.body.elements[0].content;
    expect(text).toContain('<at id="ou_original">');
    expect(card.schema).toBe('2.0');
    expect(card.config.update_multi).toBe(true);
    expect(card.body.elements.map((e: { tag: string }) => e.tag)).toEqual(['markdown']);
  });
  it('retries a failed terminal PATCH to the same message without another POST', async () => {
    const h = harness(); h.begin(); h.time(300_000); await h.n.poll(); h.n.finish('om_turn');
    vi.mocked(h.deps.update).mockRejectedValueOnce(new Error('temporary outage'));
    await h.n.poll(); expect(h.records[0].dirty).toBe(true);
    h.time(315_000); await h.n.poll(); await h.n.poll();
    expect(h.deps.update).toHaveBeenCalledTimes(2);
    expect(vi.mocked(h.deps.update).mock.calls.map(call => call[1])).toEqual(['notice-1', 'notice-1']);
    expect(h.records[0].dirty).toBe(false); expect(h.deps.send).toHaveBeenCalledTimes(1);
  });
  it('does not turn a pending recovery retry back into an @ warning after a new stall', async () => {
    const h = harness(); h.begin(); h.time(300_000); await h.n.poll();
    h.n.progress('om_turn', undefined, 1, 'tool_returned');
    vi.mocked(h.deps.update).mockRejectedValue(new Error('temporary outage')); await h.n.poll();
    h.time(1_200_000); await h.n.poll(); expect(h.deps.send).toHaveBeenCalledTimes(2);
    expect(h.records[0].stalled).toBe(true);
    await h.n.poll(); expect(h.deps.update).toHaveBeenCalledTimes(2);
    h.n.finish('om_turn'); vi.mocked(h.deps.update).mockResolvedValue(undefined);
    await h.n.poll(); expect(h.deps.update).toHaveBeenCalledTimes(4);
    expect(h.records[0].dirty).toBe(false);
  });
  it('bounds PATCH failures across restore, but a new terminal state gets a fresh budget', async () => {
    const h = harness(); h.begin(); h.time(300_000); await h.n.poll();
    h.n.progress('om_turn', undefined, 1, 'tool_returned');
    vi.mocked(h.deps.update).mockRejectedValue(new Error('persistent outage'));
    await h.n.poll(); await h.n.poll(); h.n.dispose();
    const restored = harness(JSON.parse(JSON.stringify(h.records)));
    vi.mocked(restored.deps.update).mockRejectedValue(new Error('persistent outage'));
    for (let i = 0; i < 10; i++) await restored.n.poll();
    expect(h.deps.update).toHaveBeenCalledTimes(2); expect(restored.deps.update).toHaveBeenCalledTimes(1);
    expect(restored.records[0].dirty).toBe(false); expect(restored.deps.send).not.toHaveBeenCalled();
    vi.mocked(restored.deps.update).mockResolvedValue(undefined); restored.n.finish('om_turn');
    await restored.n.poll(); expect(restored.deps.update).toHaveBeenCalledTimes(2);
    expect(restored.records[0].dirty).toBe(false);
  });
  it('keeps a pending PATCH durable and retries it after interruption', async () => {
    const h = harness(); h.begin(); h.time(300_000); await h.n.poll(); h.n.finish('om_turn');
    let resolve!: () => void;
    h.deps.update = vi.fn(async () => new Promise<void>(r => { resolve = r; }));
    const pending = h.n.poll();
    const restored = harness(JSON.parse(JSON.stringify(h.records))); h.n.dispose();
    await restored.n.poll(); expect(restored.deps.update).toHaveBeenCalledTimes(1);
    expect(restored.records[0].dirty).toBe(false); expect(restored.deps.send).not.toHaveBeenCalled();
    resolve(); await pending;
  });
  it('an in-flight recovery PATCH cannot overwrite a newer terminal state or consume its budget', async () => {
    const h = harness(); h.begin(); h.time(300_000); await h.n.poll();
    h.n.progress('om_turn', undefined, 1, 'tool_returned');
    let resolve!: () => void; let guard!: () => void;
    h.deps.update = vi.fn(async (_r, _id, beforeWrite) => {
      guard = beforeWrite; return new Promise<void>(r => { resolve = r; });
    });
    const pending = h.n.poll(); h.n.finish('om_turn');
    expect(() => guard()).toThrow(); resolve(); await pending;
    expect(h.records[0].dirty).toBe(true); expect(h.records[0].patchAttempts).toBe(0);
    vi.mocked(h.deps.update).mockResolvedValue(undefined); await h.n.poll();
    expect(h.deps.update).toHaveBeenCalledTimes(2); expect(h.records[0].dirty).toBe(false);
  });
  it('retires after receipt persistence failure and retains the durable pending claim across restore', async () => {
    const h = harness(); h.begin(); let failed = false;
    h.deps.persist = vi.fn(() => {
      if (!failed && h.records[0].messages.length) { failed = true; throw new Error('receipt save failed'); }
    });
    h.time(300_000); await expect(h.n.poll()).rejects.toThrow('receipt save failed'); expect(h.records[0].deliveryPending).toBe(false);
    const durable = JSON.parse(JSON.stringify(h.records)); durable[0].deliveryPending = true; durable[0].messages = [];
    const restored = harness(durable); restored.time(900_000); restored.begin();
    await restored.n.poll(); expect(restored.deps.send).not.toHaveBeenCalled();
    h.time(900_000); await h.n.poll(); expect(h.deps.send).toHaveBeenCalledTimes(1);
  });
  it.each(['progress', 'waiting'])('rolls back a pre-transport %s race without losing future notices', async race => {
    const h = harness(); h.begin(); const transport = vi.fn();
    h.deps.send = vi.fn(async (_r, level, guard) => {
      if (vi.mocked(h.deps.send).mock.calls.length === 1) {
        if (race === 'progress') h.n.progress('om_turn', undefined, 1, 'tool_returned');
        else h.wait(true);
      }
      guard(); transport(); return `notice-${level}`;
    });
    h.time(300_000); await h.n.poll();
    expect(transport).not.toHaveBeenCalled();
    expect(h.records[0]).toMatchObject({ claimed: 0, deliveryPending: false, stalled: false });
    if (race === 'waiting') {
      h.time(1_500_000); await h.n.poll(); expect(transport).not.toHaveBeenCalled();
      h.wait(false); await h.n.poll();
    }
    const resumed = h.records[0].progressAt;
    h.time(resumed + 299_999); await h.n.poll(); expect(transport).not.toHaveBeenCalled();
    h.time(resumed + 300_000); await h.n.poll(); expect(transport).toHaveBeenCalledTimes(1);
    h.time(resumed + 900_000); await h.n.poll(); expect(transport).toHaveBeenCalledTimes(2);
  });
  it('does not roll back a retry guard rejection after an earlier transport attempt', async () => {
    const h = harness(); h.begin();
    h.deps.send = vi.fn(async (_r, _level, guard) => {
      guard(); // First API attempt may have been accepted but lost its ACK.
      h.n.progress('om_turn', undefined, 1, 'tool_returned');
      guard(); // The retry is definitely cancelled, but not the first attempt.
      return 'unreachable';
    });
    h.time(300_000); await h.n.poll();
    expect(h.records[0]).toMatchObject({ claimed: 2, deliveryPending: true });
    h.time(1_500_000); await h.n.poll(); expect(h.deps.send).toHaveBeenCalledOnce();
    const restored = harness(JSON.parse(JSON.stringify(h.records)));
    restored.time(1_500_000); await restored.n.poll(); expect(restored.deps.send).not.toHaveBeenCalled();
  });
  it('a cancelled escalation preserves the first receipt and can later escalate once', async () => {
    const h = harness(); h.begin(); h.time(300_000); await h.n.poll();
    vi.mocked(h.deps.send).mockImplementationOnce(async (_r, _level, guard) => {
      h.n.progress('om_turn', undefined, 1, 'model_output'); guard(); return 'unreachable';
    });
    h.time(900_000); await h.n.poll();
    expect(h.records[0]).toMatchObject({ claimed: 1, messages: ['notice-1'], deliveryPending: false });
    h.time(1_800_000); await h.n.poll();
    expect(h.records[0].messages).toEqual(['notice-1', 'notice-2']);
    h.time(9_000_000); await h.n.poll(); expect(h.deps.send).toHaveBeenCalledTimes(3);
  });
  it('reclaims stale generations before settled slots, but never current in-flight receipts', () => {
    const h = harness();
    for (let i = 0; i < 64; i++) h.n.begin(`om_${i}`, undefined, 'ou_original', 1);
    h.n.finish('om_1');
    h.n.begin('om_new', undefined, 'ou_original', 2);
    expect(h.records).toHaveLength(64);
    expect(h.records.some(r => r.turnId === 'om_0')).toBe(false);
    expect(h.records.some(r => r.turnId === 'om_1')).toBe(true);
    expect(h.deps.warn).toHaveBeenCalled();
    const current = harness();
    for (let i = 0; i < 65; i++) current.n.begin(`om_${i}`, undefined, 'ou_original', 1);
    expect(current.records).toHaveLength(64);
    expect(current.records.some(r => r.turnId === 'om_64')).toBe(false);
    expect(current.deps.warn).toHaveBeenCalledOnce();
  });
  it('repeated input starts a fresh window without resetting receipts or attribution', async () => {
    const h = harness(); h.begin(); h.time(299_999);
    h.n.begin('om_turn', undefined, 'ou_other', 1);
    h.time(300_000); await h.n.poll(); expect(h.deps.send).not.toHaveBeenCalled();
    h.time(599_999); await h.n.poll(); expect(h.deps.send).toHaveBeenCalledOnce();
    expect(h.records[0].caller).toBe('ou_original');
    h.time(600_000); h.begin();
    expect(h.records[0].claimed).toBe(1); expect(h.records[0].messages).toEqual(['notice-1']);
  });
  it('retires on persistence rollback instead of writing to detached records on later events', async () => {
    const h = harness(); h.begin();
    let durable = JSON.parse(JSON.stringify(h.records));
    h.deps.records = () => durable;
    const detached = durable;
    h.deps.persist = vi.fn(() => {
      durable = JSON.parse(JSON.stringify(h.records)); throw new Error('row rollback');
    });
    h.time(300_000); await expect(h.n.poll()).rejects.toThrow('row rollback');
    const snapshot = JSON.stringify(detached);
    h.n.progress('om_turn', undefined, 1, 'model_output'); h.n.finish('om_turn');
    h.n.begin('om_new', undefined, 'ou_original', 1); await h.n.poll();
    expect(JSON.stringify(detached)).toBe(snapshot);
    expect(durable).toEqual(h.records); expect(h.deps.persist).toHaveBeenCalledOnce();
    expect(h.deps.send).not.toHaveBeenCalled();
  });
  it('close waits for an in-flight ACK, then patches once and never posts again', async () => {
    const h = harness(); h.begin(); let ack!: (id: string) => void;
    h.deps.send = vi.fn(async (_r, _level, guard) => { guard(); return new Promise(r => { ack = r; }); });
    h.time(300_000); const pending = h.n.poll(); const closing = h.n.close();
    ack('notice-1'); await pending; await closing;
    expect(h.deps.update).toHaveBeenCalledOnce(); expect(h.records[0].settled).toBe(true);
    h.n.begin('om_other', undefined, 'ou_original', 1); h.time(9_000_000); await h.n.poll();
    expect(h.deps.send).toHaveBeenCalledOnce(); expect(h.records).toHaveLength(1);
  });
  it('close is bounded and rejects a transport write delayed past its deadline', async () => {
    vi.useFakeTimers();
    try {
      const h = harness(); h.begin(); h.time(300_000); await h.n.poll();
      let guard!: () => void; let ack!: () => void;
      h.deps.update = vi.fn(async (_r, _id, beforeWrite) => {
        guard = beforeWrite; return new Promise<void>(resolve => { ack = resolve; });
      });
      const closing = h.n.close(2_000); await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000); await closing;
      expect(() => guard()).toThrow(); ack(); await Promise.resolve();
      expect(h.records[0].dirty).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it('CLI is opt-in and does not change the existing App policy defaults', () => {
    expect(normalizeNoProgressNotifyPolicy({})).toEqual({ enabled: true });
    expect(normalizeNoProgressNotifyPolicy({ cliEnabled: true })).toEqual({ enabled: true, cliEnabled: true });
    expect(normalizeNoProgressNotifyPolicy({ enabled: false, cliEnabled: true })).toEqual({ enabled: false, cliEnabled: true });
    expect(() => normalizeNoProgressNotifyPolicy({ cliEnabled: 'yes' })).toThrow();
  });
});


describe('worker progress observation independent of display cap', () => {
  it.each(['same attempt', 'retry', 'different turn', 'channel restart', 'untracked busy'])(
    'only pairs a reported disconnect with its first ready state (%s)', async scenario => {
      const queue = new CodexAppTurnDispatchQueue();
      queue.reserve('om_turn', 1);
      const socket = Object.assign(new EventEmitter(), { setNoDelay: vi.fn(), write: vi.fn() });
      const send = vi.fn();
      const deadline = new control.CodexAppControlProofDeadline();
      const scope = {
        ...control, send, log: vi.fn(), lastInitConfig: { cliId: 'codex-app', sessionId: 'test' },
        codexAppControlChannelId: 1, codexAppControlActiveSocket: socket, codexAppControlConnections: new Map(),
        codexAppControlProven: true, codexAppSignedStateObserved: false, codexAppInterruptRequests: new Map(),
        codexAppProofDeadline: deadline, codexAppTurnDispatchQueue: queue,
        codexAppReadyAuthority: new CodexAppReadyAuthority(), codexAppTurnLiveness: new CodexAppTurnLiveness(),
        applyTrustedCodexAppStateMarker, captureAttachedCodexAppProcessIdentity: vi.fn(),
        restoreCodexAppAttestedTurn: vi.fn(), clearCodexAppEngineIdentity: vi.fn(), cleanupCodexAppControlBootstrap: vi.fn(),
        CODEX_APP_CONTROL_ENDPOINT_RETRY_MS: 1000, queueMicrotask: vi.fn(),
        settleCodexAppCompactBeforeGenerationChange: vi.fn(), clearCodexAppInterruptTarget: vi.fn(),
        failPendingAtomcodeControlRequests: vi.fn(), failPendingOnlyLoopsControlRequests: vi.fn(),
        codexAppPendingDaemonAcks: new Map(), managedOriginAppliedAcks: new Map(),
      };
      const accept = loadWorkerFunction('acceptCodexAppControlSocket', scope);
      const marker = loadWorkerFunction('handleTrustedCodexAppMarker', scope);
      const busy = (acceptingInput: boolean, activeReplyTurnId = 'om_turn', tracksTurn = true) =>
        marker('state', { activeReplyTurnId, busy: true, acceptingInput, tracksTurn });
      try {
        accept(socket, 'endpoint', 'epoch', 1);
        await busy(true);
        expect(send).not.toHaveBeenCalled();
        socket.emit('close');
        expect(send).toHaveBeenCalledExactlyOnceWith({
          type: 'codex_app_activity', event: 'disconnected', turnId: 'om_turn', dispatchAttempt: 1,
        });
        send.mockClear();
        const turnId = scenario === 'different turn' ? 'om_next' : 'om_turn';
        if (scenario === 'retry' || scenario === 'different turn') {
          queue.clear();
          queue.reserve(turnId, scenario === 'retry' ? 2 : 1);
        }
        if (scenario === 'channel restart') {
          loadWorkerFunction('stopCodexAppControlChannel', scope)({ preserveDispatchRecovery: true });
        }
        scope.codexAppControlProven = true;
        await busy(false, turnId);
        expect(send).not.toHaveBeenCalled();
        await busy(true, turnId, scenario !== 'untracked busy');
        expect(send.mock.calls).toEqual(scenario === 'same attempt' ? [[{
          type: 'codex_app_activity', event: 'reconnected', turnId: 'om_turn', dispatchAttempt: 1,
        }]] : []);
        send.mockClear();
        await busy(true, turnId);
        expect(send).not.toHaveBeenCalled();
      } finally {
        if (scope.codexAppControlConnections.has(socket)) socket.emit('close');
        deadline.clear();
      }
  });

  it.each([
    ['codex', true, 'tool_call', 'tool_started'],
    ['codex', true, 'tool_result', 'tool_returned'],
    ['codex', true, 'thinking', 'model_output'],
    ['codex', false, 'tool_call', 'tool_started'],
    ['onlyloops', false, 'tool_call', null],
    ['traex', false, 'tool_call', 'tool_started'],
    ['traex', false, 'tool_result', 'tool_returned'],
    ['traex', false, 'thinking', 'model_output'],
    // Both Codex variants need accurate card activity even when separate
    // notifications are disabled.
    ['codex-app', true, 'tool_call', 'tool_started'],
    ['codex-app', false, 'tool_call', 'tool_started'],
    ['codex-app', false, 'tool_result', 'tool_returned'],
    ['codex-app', false, 'thinking', 'model_output'],
    ['antigravity', false, 'tool_call', 'tool_started'],
    ['antigravity', false, 'tool_result', 'tool_returned'],
    ['antigravity', false, 'thinking', 'model_output'],
  ])('%s opt-in %s: %s', (cliId, cliEnabled, kind, stage) => {
    const send = vi.fn();
    const scope = {
      lastInitConfig: { cliId, noProgressNotify: { cliEnabled } }, send,
      thinkingTurnKey: 'om_turn|', thinkingTotalChars: 60_000,
      THINKING_ACCUMULATED_CAP: 60_000, thinkingCapNoted: true,
    };
    const observe = loadWorkerFunction('observeCotEntries', scope);
    observe([{ kind, id: 'call_progress', name: 'private-tool', text: 'private-content', args: 'private-arguments', result: 'private-result' }], { turnId: 'om_turn' });
    if (!stage) {
      expect(send).not.toHaveBeenCalled();
      return;
    }
    // Only the tool id/state may cross for an unclassified tool; never its
    // name, args or result.
    const summarySupported = cliId === 'codex' || cliId === 'codex-app' || cliId === 'traex';
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: 'turn_progress', turnId: 'om_turn', stage,
      ...(summarySupported && kind === 'tool_result'
        ? { tools: [{ id: 'call_progress', state: 'returned' }] } : {}),
    });
  });
});
