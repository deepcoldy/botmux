import { readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { describe, expect, it } from 'vitest';
import { DingtalkBridge, type DingtalkBridgeOptions } from '../src/im/dingtalk/gateway/bridge.js';
import { DingtalkStateStore } from '../src/im/dingtalk/gateway/state-store.js';
import { DingtalkCoreRejectedError } from '../src/im/dingtalk/gateway/core-client.js';
import { DingtalkDeliveryUncertainError, DingtalkRequestRejectedError, DingtalkRetryableError } from '../src/im/dingtalk/protocol/types.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';
import { testDingtalkConfig, dingtalkMessage, dingtalkTemp, deferred, flushDingtalk } from './helpers/dingtalk.js';

function fixture(extra: Partial<DingtalkBridgeOptions> = {}) {
  const temp = dingtalkTemp();
  const config = testDingtalkConfig();
  const calls: TriggerRequest[] = [], replies: string[] = [], interrupts: string[] = [];
  const options: DingtalkBridgeOptions = {
    config: () => config, coreBinding: 'core-test-persistent-id', stateFile: temp.file,
    core: {
      trigger: async request => { calls.push(structuredClone(request)); return { ok: true, async: { status: 'pending', sessionId: 'session-test' }, triggerId: 'turn-test' }; },
      result: async () => ({ ok: true, state: 'completed', output: { content: 'answer' } }),
      interrupt: async (session, turn) => { interrupts.push(`${session}/${turn}`); },
    },
    reply: async (_target, text) => { replies.push(text); },
    ...extra,
  };
  return { ...temp, config, calls, replies, interrupts, options,
    read: () => JSON.parse(readFileSync(temp.file, 'utf8')),
    bridge: new DingtalkBridge(options) };
}

describe('DingTalk durable bridge', () => {
  it.each(['throw','reject'])('persists only the closed failure reason and isolates observer %s without replay', async mode => {
    const events: unknown[] = [];
    const f = fixture({ reply: async () => { throw new DingtalkRequestRejectedError(403, 'proactive', 'code-not-for-state'); },
      onDeliveryFailure: event => {
        events.push([event, Object.values(f.read().tasks)]);
        if (mode === 'reject') return Promise.reject(new Error('observer')); throw new Error('observer');
      } });
    try {
      f.bridge.receive(dingtalkMessage()); await f.bridge.tick();
      await new DingtalkBridge(f.options).tick();
      expect(events).toEqual([[{status:403, channel:'proactive', reasonCode:'proactive_permission_denied', chatType:'single'},
        [expect.objectContaining({phase:'failed', failureReason:'proactive_permission_denied'})]]]);
      expect(JSON.stringify(f.read())).not.toContain('code-not-for-state');
    } finally { f.cleanup(); }
  });
  it('applies the live address policy to each new reply, with a safe default', async () => {
    const f = fixture();
    try {
      const text = `http://localhost:7733/debug http://${hostname()}:8800/report`;
      f.options.core.result = async () => ({ok:true,state:'completed',output:{content:text}});
      for (const mode of [undefined, false, true]) {
        f.config.hideLocalAddresses = mode;
        f.bridge.receive(dingtalkMessage({msgId:`policy-${mode}`})); await f.bridge.tick();
        if (mode === false) expect(f.replies.at(-1)).toBe(text);
        else for (const host of ['localhost',hostname()]) expect(f.replies.at(-1)).not.toContain(host);
      }
    } finally { f.cleanup(); }
  });
  it('rechecks unsent parts after a policy change and a restart without replaying the acknowledged part', async () => {
    const f = fixture();
    try {
      f.config.hideLocalAddresses = false;
      const local = 'http://127.0.0.1:7012/report';
      f.options.core.result = async () => ({ok:true,state:'completed',output:{content:'A'.repeat(3000)+local}});
      f.bridge.receive(dingtalkMessage()); await f.bridge.tick();
      expect(f.replies).toEqual(['A'.repeat(3000)]);
      f.config.hideLocalAddresses = true;
      const restored = new DingtalkBridge(f.options); await restored.tick(); await restored.tick();
      expect(f.replies).toHaveLength(2); expect(f.replies[1]).not.toContain('127.0.0.1');
      expect(Object.values(f.read().tasks)).toEqual([expect.objectContaining({phase:'done',nextPart:2})]);
    } finally { f.cleanup(); }
  });
  it('persists before admission returns; duplicates run once, continuation uses turn idempotency', async () => {
    const f = fixture();
    try {
      expect(f.bridge.receive(dingtalkMessage())).toBe('accepted');
      const persisted = Object.values(f.read().tasks) as any[];
      expect(persisted[0].request.options.idempotencyKey).toMatch(/^dingtalk:/);
      expect(f.calls).toHaveLength(0);
      expect(f.bridge.receive(dingtalkMessage())).toBe('duplicate');
      await f.bridge.tick();
      expect(f.calls).toHaveLength(1); expect(f.replies).toEqual(['answer']);
      f.bridge.receive(dingtalkMessage({ msgId: 'm2' }));
      await f.bridge.tick();
      expect(f.calls[1].target.sessionId).toBe('session-test');
      expect(f.calls[1].options?.turnIdempotencyKey).toMatch(/^dingtalk:/);
      expect(f.calls[1].options?.idempotencyKey).toBeUndefined();
    } finally { f.cleanup(); }
  });
  it('recovers a lost dispatch reply using the identical frozen request after process restart', async () => {
    const f = fixture();
    try {
      f.options.core.trigger = async request => { f.calls.push(structuredClone(request)); throw new Error('reply lost'); };
      f.bridge.receive(dingtalkMessage());
      await f.bridge.tick();
      f.options.core.trigger = async request => { f.calls.push(structuredClone(request)); return { ok: true, triggerId: 't', async: { status: 'pending', sessionId: 's' } }; };
      const restored = new DingtalkBridge(f.options);
      await restored.tick();
      expect(f.calls).toHaveLength(2);
      expect(f.calls[0]).toEqual(f.calls[1]);
      expect(f.replies).toEqual(['answer']);
    } finally { f.cleanup(); }
  });
  it('does not replay an uncertain outgoing part, even after restart', async () => {
    const f = fixture({ reply: async () => { throw new DingtalkDeliveryUncertainError(); } });
    try {
      f.bridge.receive(dingtalkMessage()); await f.bridge.tick();
      expect((Object.values(f.read().tasks) as any[])[0].phase).toBe('uncertain');
      let sent = 0;
      const restored = new DingtalkBridge({ ...f.options, reply: async () => { sent++; } });
      await restored.tick(); await restored.tick();
      expect(sent).toBe(0);
      expect(f.calls).toHaveLength(1);
    } finally { f.cleanup(); }
  });
  it('crash with durable sending intent becomes uncertain; parts already acknowledged stay acknowledged', async () => {
    const f = fixture();
    try {
      f.bridge.receive(dingtalkMessage());
      const state = f.read(), task = Object.values(state.tasks)[0] as any;
      task.phase = 'sending'; task.parts = ['a', 'b']; task.nextPart = 1;
      writeFileSync(f.file, JSON.stringify(state));
      const restored = new DingtalkBridge(f.options);
      await restored.tick();
      expect(f.replies).toEqual([]);
      expect((Object.values(f.read().tasks) as any[])[0].nextPart).toBe(1);
      expect((Object.values(f.read().tasks) as any[])[0].phase).toBe('uncertain');
    } finally { f.cleanup(); }
  });
  it('fails closed on a corrupt or differently bound state without overwriting evidence', () => {
    const f = fixture();
    try {
      const original = readFileSync(f.file, 'utf8');
      expect(() => new DingtalkStateStore({ file: f.file, binding: 'different-core' })).toThrow();
      expect(readFileSync(f.file, 'utf8')).toBe(original);
      writeFileSync(f.file, '{"half":');
      expect(() => new DingtalkBridge(f.options)).toThrow();
      expect(readFileSync(f.file, 'utf8')).toBe('{"half":');
    } finally { f.cleanup(); }
  });
  it('disk failure poisons admission and never dispatches the unsaved message', async () => {
    let writes = 0;
    const f = fixture({ write: (file, json) => { if (writes++ > 0) throw new Error('ENOSPC'); writeFileSync(file, json); } });
    try {
      expect(() => f.bridge.receive(dingtalkMessage())).toThrow();
      await expect(f.bridge.tick()).rejects.toThrow();
      expect(f.calls).toEqual([]);
      expect(() => f.bridge.receive(dingtalkMessage({ msgId: 'm2' }))).toThrow();
    } finally { f.cleanup(); }
  });
  it('allows /stop during an ambiguous dispatch and interrupts only its recovered turn', async () => {
    const f = fixture();
    const pending = deferred<TriggerResponse>();
    try {
      f.options.core.trigger = async request => { f.calls.push(request); return pending.promise; };
      f.bridge.receive(dingtalkMessage());
      const ticking = f.bridge.tick();
      await flushDingtalk();
      f.bridge.receive(dingtalkMessage({ msgId: 'stop', text: { content: '/stop' } }));
      pending.resolve({ ok: true, triggerId: 'exact-turn', async: { status: 'pending', sessionId: 'exact-session' } });
      await ticking; await f.bridge.tick();
      expect(f.interrupts).toEqual(['exact-session/exact-turn']);
      expect(f.replies).not.toContain('answer');
    } finally { f.cleanup(); }
  });
  it('a revoke during result polling suppresses delivery, survives regrant and attempts interruption', async () => {
    const f = fixture(), pending = deferred<TriggerResponse>();
    try {
      f.options.core.result = () => pending.promise;
      f.bridge.receive(dingtalkMessage());
      const ticking = f.bridge.tick();
      await flushDingtalk();
      f.config.allowedUsers = ['bob']; f.config.admins = [];
      pending.resolve({ ok: true, state: 'completed', output: { content: 'private result' } });
      await ticking;
      f.config.allowedUsers = ['alice', 'bob'];
      await new DingtalkBridge(f.options).tick();
      expect(f.replies).toEqual([]);
      expect((Object.values(f.read().tasks) as any[])[0].phase).toBe('revoked');
    } finally { f.cleanup(); }
  });
  it('does not let another ordinary member stop a shared task', async () => {
    const f = fixture();
    try {
      f.config.groupSessionMode = 'shared'; f.config.admins = [];
      f.options.core.result = async () => ({ ok: true, state: 'pending' });
      f.bridge.receive(dingtalkMessage({ conversationType: '2' }));
      await f.bridge.tick();
      f.bridge.receive(dingtalkMessage({ msgId: 'stop', conversationType: '2', senderStaffId: 'bob', text: { content: '@Bot /stop' } }));
      await f.bridge.tick();
      expect(f.interrupts).toEqual([]);
      expect(f.replies).toHaveLength(1);
    } finally { f.cleanup(); }
  });
  it('isolates people and chats and ignores unauthorized senders without calling core', async () => {
    const f = fixture();
    try {
      expect(f.bridge.receive(dingtalkMessage({ senderStaffId: 'stranger' }))).toBe('ignored');
      f.bridge.receive(dingtalkMessage({ conversationType: '2' }));
      await f.bridge.tick();
      f.bridge.receive(dingtalkMessage({ conversationType: '2', msgId: 'bob', senderStaffId: 'bob' }));
      await f.bridge.tick();
      f.bridge.receive(dingtalkMessage({ conversationType: '2', msgId: 'room2', conversationId: 'room2' }));
      await f.bridge.tick();
      expect(f.calls).toHaveLength(3);
      expect(f.calls.every(request => request.target.sessionId === undefined)).toBe(true);
    } finally { f.cleanup(); }
  });
  it('persists revoked cleanup, retries interruption after restart, and unbinds shared context', async () => {
    const f = fixture(); let interrupts = 0;
    try {
      f.config.groupSessionMode = 'shared';
      f.options.core.result = async () => ({ ok: true, state: 'pending' });
      f.options.core.interrupt = async () => { if (++interrupts === 1) throw new Error('503'); };
      f.bridge.receive(dingtalkMessage({ conversationType: '2' })); await f.bridge.tick();
      f.config.allowedUsers = ['bob']; f.config.admins = [];
      await f.bridge.tick();
      expect((Object.values(f.read().tasks) as any[])[0].phase).toBe('cancelling');
      expect(Object.values(f.read().routes)).toEqual([]);
      const restored = new DingtalkBridge(f.options);
      restored.receive(dingtalkMessage({ msgId: 'bob', conversationType: '2', senderStaffId: 'bob' }));
      await restored.tick();
      expect(interrupts).toBe(2);
      expect(f.calls[1].target.sessionId).toBeUndefined();
      expect((Object.values(f.read().tasks) as any[])[0].phase).toBe('revoked');
    } finally { f.cleanup(); }
  });
  it('does not bind a late trigger response after its author was revoked', async () => {
    const snapshots: any[] = [];
    const f = fixture({ write: (file, json) => { snapshots.push(JSON.parse(json)); writeFileSync(file, json); } });
    const pending = deferred<TriggerResponse>();
    try {
      f.config.groupSessionMode = 'shared';
      f.options.core.trigger = () => pending.promise;
      f.options.core.interrupt = async () => { throw new Error('unavailable'); };
      f.bridge.receive(dingtalkMessage({ conversationType: '2' }));
      const ticking = f.bridge.tick(); await flushDingtalk();
      f.config.allowedUsers = ['bob']; f.config.admins = [];
      pending.resolve({ ok: true, triggerId: 'turn', async: { status: 'pending', sessionId: 'revoked-session' } });
      await ticking;
      expect(Object.values(f.read().routes)).toEqual([]);
      expect(snapshots.every(snapshot => !Object.values(snapshot.routes).includes('revoked-session'))).toBe(true);
      expect((Object.values(f.read().tasks) as any[])[0].phase).toBe('cancelling');
    } finally { f.cleanup(); }
  });
  it('crash after recording revocation but before interrupt preserves cleanup on restart', async () => {
    let crash = false, interrupts = 0;
    const f = fixture({ write: (file, json) => {
      writeFileSync(file, json);
      if (crash && (Object.values(JSON.parse(json).tasks) as any[]).some(task => task.revoked)) {
        throw new Error('crash after rename before next effect');
      }
    } });
    try {
      f.options.core.result = async () => ({ ok: true, state: 'pending' });
      f.options.core.interrupt = async () => { interrupts++; };
      f.bridge.receive(dingtalkMessage()); await f.bridge.tick();
      f.config.allowedUsers = ['bob']; f.config.admins = []; crash = true;
      await expect(f.bridge.tick()).rejects.toThrow();
      expect(interrupts).toBe(0);
      crash = false;
      const restored = new DingtalkBridge(f.options);
      await restored.tick();
      expect(interrupts).toBe(1);
      expect((Object.values(f.read().tasks) as any[])[0].phase).toBe('revoked');
    } finally { f.cleanup(); }
  });
  it('converges a definitive ok:false dispatch response rather than replaying forever', async () => {
    const f = fixture(); let calls = 0;
    try {
      f.options.core.trigger = async () => { calls++; return { ok: false, errorCode: 'session_not_found' }; };
      f.bridge.receive(dingtalkMessage());
      for (let i = 0; i < 4; i++) await f.bridge.tick();
      expect(calls).toBe(1);
      expect(f.replies).toHaveLength(1);
    } finally { f.cleanup(); }
  });
  it('never dispatches a cancelled unknown request after restart; explicit restart isolates it', async () => {
    const f = fixture(); let attempted = 0;
    try {
      f.options.core.trigger = async () => { attempted++; throw new Error('unknown dispatch'); };
      f.bridge.receive(dingtalkMessage()); await f.bridge.tick();
      f.bridge.receive(dingtalkMessage({ msgId: 'stop', text: { content: '/stop' } }));
      const restored = new DingtalkBridge(f.options);
      await restored.tick();
      expect(attempted).toBe(1);
      restored.receive(dingtalkMessage({ msgId: 'restart', text: { content: '/restart' } }));
      await restored.tick();
      const old = (Object.values(f.read().tasks) as any[]).find(task => task.kind === 'turn');
      expect(old.phase).toBe('isolated');
      f.options.core.trigger = async request => {
        f.calls.push(request); return { ok: true, triggerId: 'new-turn', async: { status: 'pending', sessionId: 'new-session' } };
      };
      restored.receive(dingtalkMessage({ msgId: 'new-input' })); await restored.tick();
      expect(f.calls[0].target.sessionId).toBeUndefined();
      expect(f.calls[0].envelope.rawText).toBe('hello');
    } finally { f.cleanup(); }
  });
  it('a late dispatch result after explicit isolation is cancelled without poisoning the new route', async () => {
    const f = fixture(), pending = deferred<TriggerResponse>();
    try {
      let attempts = 0;
      f.options.core.trigger = async request => {
        f.calls.push(request);
        return ++attempts === 1 ? pending.promise
          : { ok: true, triggerId: 'new-turn', async: { status: 'pending', sessionId: 'new-session' } };
      };
      f.bridge.receive(dingtalkMessage()); const ticking = f.bridge.tick(); await flushDingtalk();
      f.bridge.receive(dingtalkMessage({ msgId: 'stop', text: { content: '/stop' } }));
      f.bridge.receive(dingtalkMessage({ msgId: 'restart', text: { content: '/restart' } }));
      f.bridge.receive(dingtalkMessage({ msgId: 'new' }));
      pending.resolve({ ok: true, triggerId: 'old-turn', async: { status: 'pending', sessionId: 'old-session' } });
      await ticking;
      expect(f.interrupts).toContain('old-session/old-turn');
      expect(f.calls).toHaveLength(2);
      expect(f.calls[1].target.sessionId).toBeUndefined();
      expect(Object.values(f.read().routes)).toEqual(['new-session']);
    } finally { f.cleanup(); }
  });
  it('keeps a pre-send transient failure ready and safely retries the same part', async () => {
    let sends = 0;
    const f = fixture({ reply: async () => { if (++sends === 1) throw new DingtalkRetryableError(); } });
    try {
      f.bridge.receive(dingtalkMessage()); await f.bridge.tick();
      expect((Object.values(f.read().tasks) as any[])[0].phase).toBe('ready');
      await f.bridge.tick();
      expect(sends).toBe(2);
      expect((Object.values(f.read().tasks) as any[])[0].phase).toBe('done');
    } finally { f.cleanup(); }
  });
  it('close waits for the in-flight effect and does not start another output part', async () => {
    const pending = deferred<void>(); let sends = 0, closed = false;
    const f = fixture({ reply: async () => { sends++; await pending.promise; } });
    try {
      f.options.core.result = async () => ({ ok: true, state: 'completed', output: { content: 'a'.repeat(5000) } });
      f.bridge.receive(dingtalkMessage()); const tick = f.bridge.tick(); await flushDingtalk();
      const stop = f.bridge.close().then(() => { closed = true; });
      await flushDingtalk(); expect(closed).toBe(false);
      pending.resolve(); await tick; await stop;
      expect(sends).toBe(1);
    } finally { pending.resolve(); await f.bridge.close(); f.cleanup(); }
  });
  it('converges a 404 interrupt refusal as a confirmed stop and delivers the notice', async () => {
    const f = fixture();
    try {
      f.options.core.result = async () => ({ ok: true, state: 'pending' });
      let interrupts = 0;
      f.options.core.interrupt = async () => { interrupts++; throw new DingtalkCoreRejectedError(404); };
      f.bridge.receive(dingtalkMessage());
      await f.bridge.tick();
      f.bridge.receive(dingtalkMessage({ msgId: 'stop', text: { content: '/stop' } }));
      await f.bridge.tick();
      expect(interrupts).toBe(1);
      const turn = (Object.values(f.read().tasks) as any[]).find(task => task.kind === 'turn');
      expect(turn.phase).toBe('done');
      expect(f.replies).toContain('任务已停止。');
    } finally { f.cleanup(); }
  });
  it('verifies a 409 interrupt against the exact turn result and converges when terminal', async () => {
    const f = fixture();
    try {
      let resultCalls = 0;
      f.options.core.result = async () => {
        resultCalls++;
        return resultCalls === 1 ? { ok: true, state: 'pending' } : { ok: true, state: 'interrupted' };
      };
      let interrupts = 0;
      f.options.core.interrupt = async () => { interrupts++; throw new DingtalkCoreRejectedError(409); };
      f.bridge.receive(dingtalkMessage());
      await f.bridge.tick();
      f.bridge.receive(dingtalkMessage({ msgId: 'stop', text: { content: '/stop' } }));
      await f.bridge.tick();
      expect(interrupts).toBe(1);
      expect(resultCalls).toBe(2); // one liveness poll plus the 409 exact-turn verification
      const turn = (Object.values(f.read().tasks) as any[]).find(task => task.kind === 'turn');
      expect(turn.phase).toBe('done');
      expect(f.replies).toContain('任务已停止。');
    } finally { f.cleanup(); }
  });
  it('keeps cancelling and retries when a 409 verification shows the turn still live', async () => {
    const f = fixture();
    try {
      f.options.core.result = async () => ({ ok: true, state: 'pending' });
      let interrupts = 0;
      f.options.core.interrupt = async () => { interrupts++; throw new DingtalkCoreRejectedError(409); };
      f.bridge.receive(dingtalkMessage());
      await f.bridge.tick();
      f.bridge.receive(dingtalkMessage({ msgId: 'stop', text: { content: '/stop' } }));
      await f.bridge.tick();
      let turn = (Object.values(f.read().tasks) as any[]).find(task => task.kind === 'turn');
      expect(turn.phase).toBe('cancelling');
      expect(interrupts).toBe(1);
      expect(f.replies).not.toContain('任务已停止。');
      await f.bridge.tick();
      turn = (Object.values(f.read().tasks) as any[]).find(task => task.kind === 'turn');
      expect(turn.phase).toBe('cancelling');
      expect(interrupts).toBe(2);
    } finally { f.cleanup(); }
  });
  it('converges a definitive 404 trigger refusal with a notice and never replays it', async () => {
    const f = fixture();
    try {
      let calls = 0;
      f.options.core.trigger = async () => { calls++; throw new DingtalkCoreRejectedError(404); };
      f.bridge.receive(dingtalkMessage());
      await f.bridge.tick();
      await f.bridge.tick();
      expect(calls).toBe(1);
      expect(Object.values(f.read().routes)).toEqual([]);
      const turn = (Object.values(f.read().tasks) as any[]).find(task => task.kind === 'turn');
      expect(turn.phase).toBe('done');
      expect(f.replies).toContain('执行器拒绝了请求。请 /restart 后重试。');
    } finally { f.cleanup(); }
  });
});
