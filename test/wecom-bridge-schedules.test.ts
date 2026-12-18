import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WecomBridge, type WecomBridgePolicy } from '../src/im/wecom/gateway/bridge.js';
import { WecomHttpCore } from '../src/im/wecom/gateway/core-client.js';
import { WECOM_TASK_RETENTION_MS } from '../src/im/wecom/gateway/bridge/prune.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import { validateTriggerRequest, type TriggerRequest, type TriggerResponse } from '../src/services/trigger-types.js';
import { flushFakeTimers } from './helpers/flush-fake-timers.js';
import { scheduleTransport } from './helpers/wecom-schedule-socket.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wecom-bridge-schedules-'));
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function message(id: string, text = '/help', userId = 'operator', conversationId = 'room'): WecomInboundMessage {
  return { messageId: id, userId, text, conversationId, chatType: 'group', attachments: [], replyContext: { requestId: id } };
}

const complete: TriggerResponse = { ok: true, state: 'completed', output: { content: 'task result' } };
function fixture(botId = 'bot') {
  const policy: WecomBridgePolicy = { allowedUsers: ['operator', 'second'], blockedUsers: [] };
  const send = vi.fn(async (_to: string, _text: string) => {});
  const trigger = vi.fn(async (_request: TriggerRequest): Promise<TriggerResponse> => ({
    ok: true, target: { kind: 'turn', sessionId: 'isolated' }, triggerId: 'this-turn',
  }));
  const result = vi.fn(async (_sessionId: string, _triggerId: string): Promise<TriggerResponse> => complete);
  const interrupt = vi.fn(async () => {});
  const close = vi.fn(async () => ({ ok: true }));
  const reload = () => new WecomBridge({
    botId, connectionId: `connection-${botId}`, coreIdentity: `core-${botId}`, stateFile: join(root, `${botId}.json`),
    allowedUsers: policy.allowedUsers, policy: () => policy, peerRoot: root,
    transport: { send, reply: vi.fn(async () => {}) }, core: { trigger, result, interrupt, close },
  });
  const bridge = reload();
  const admit = async () => {
    await bridge.receive(message('first'));
    const { chatId, revision } = bridge.scheduleGroups()[0];
    return { chatId, revision, prompt: 'Summarize the latest changes', runId: 'r1', stillCurrent: () => true };
  };
  return { bridge, reload, admit, send, trigger, result, interrupt, close, policy };
}

describe('WeCom schedule group discovery', () => {
  it('requires a recent allowed user or an explicit open group on this managed connection', async () => {
    const f = fixture();
    await f.bridge.receive(message('unknown', '/help', 'guest', 'unknown'));
    await f.bridge.receive({ ...message('dm'), chatType: 'single', conversationId: 'dm' });
    await f.bridge.receive({ ...message('channel'), chatType: 'topic', conversationId: 'channel' });
    expect(f.bridge.scheduleGroups()).toEqual([]);
    const input = await f.admit();
    await f.bridge.receive(message('later', '/help', 'second'));
    await f.bridge.receive(message('open', '/grant', 'operator', 'shared'));
    f.policy.blockedUsers!.push('operator');
    const restored = f.reload();
    expect(restored.scheduleGroups().map(g => g.chatId)).toEqual(['room', 'shared']);
    expect(restored.scheduleGroups()[0].revision).toBe(input.revision);
    f.policy.allowedUsers.pop();
    expect(restored.scheduleGroups().map(g => g.chatId)).toEqual(['shared']);
    await expect(restored.executeSchedule(input)).rejects.toThrow('wecom_schedule_group_unavailable');
    expect(f.trigger).not.toHaveBeenCalled();
    const other = fixture('another');
    await other.admit();
    await expect(other.bridge.executeSchedule(input)).rejects.toThrow('wecom_schedule_group_unavailable');
    expect(other.trigger).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + WECOM_TASK_RETENTION_MS);
    expect(restored.scheduleGroups()).toEqual([]);
    await restored.tick();
    expect(f.reload().scheduleGroups()).toEqual([]);
  });

  it('does not let a replay, an untrusted user or a fresh grant revive a revoked task', async () => {
    const f = fixture();
    const input = await f.admit();
    await f.bridge.receive(message('revoke', '/revoke'));
    const restored = f.reload();
    await restored.receive(message('first'));
    await restored.receive(message('untrusted', '/help', 'guest'));
    expect(restored.scheduleGroups()).toEqual([]);
    await restored.receive(message('grant', '/grant'));
    expect(restored.scheduleGroups().map(g => g.chatId)).toEqual(['room']);
    await expect(restored.executeSchedule(input)).rejects.toThrow('wecom_schedule_group_unavailable');
    expect(f.trigger).not.toHaveBeenCalled();
  });

  it('expires the last authorized input even if access requests refresh group activity', async () => {
    const f = fixture();
    const input = await f.admit();
    vi.setSystemTime(Date.now() + WECOM_TASK_RETENTION_MS);
    await f.bridge.receive(message('unknown', '/help', 'guest'));
    expect(f.bridge.scheduleGroups()).toEqual([]);
    await f.bridge.receive(message('fresh'));
    expect(f.bridge.scheduleGroups()).toHaveLength(1);
    await expect(f.bridge.executeSchedule(input)).rejects.toThrow('wecom_schedule_group_unavailable');
    expect(f.trigger).not.toHaveBeenCalled();
  });
});

describe('WeCom scheduled managed-core turns', () => {
  it.each([
    { ack: 0, outcome: 'success' },
    { ack: 42, outcome: 'wecom_schedule_send_failed' },
    { ack: undefined, outcome: 'wecom_schedule_delivery_uncertain' },
  ])('polls an isolated turn and accepts exactly one send attempt for $outcome', async ({ ack, outcome }) => {
    const f = fixture();
    const { transport, socket } = await scheduleTransport('bot');
    socket.response = ack === undefined ? undefined : { errcode: ack };
    try {
      f.bridge.options.transport = transport;
      const input = await f.admit();
      f.result.mockResolvedValueOnce({ ok: true, state: 'running' });
      f.close.mockRejectedValueOnce(new Error('offline'));
      const job = f.bridge.executeSchedule(input).then(() => 'success', e => e.message);
      await flushFakeTimers(5_000);
      expect(await job).toBe(outcome);
      const request = f.trigger.mock.calls[0][0];
      expect(validateTriggerRequest(request).ok).toBe(true);
      expect(request.instruction).toContain(input.prompt);
      expect(request.target).toEqual({ kind: 'turn' });
      expect(request.options).toMatchObject({ asyncReturnSessionId: true, idempotencyKey: expect.any(String) });
      expect(f.result).toHaveBeenCalledWith('isolated', 'this-turn');
      expect(f.close).toHaveBeenCalledWith('isolated');
      // A later chat tick or restart must not treat this as a pending chat reply.
      await f.bridge.tick();
      const restored = f.reload();
      restored.options.transport = transport;
      await restored.tick();
      expect(f.trigger).toHaveBeenCalledTimes(1);
      expect(socket.messages).toEqual([{ chatid: 'room', msgtype: 'markdown', markdown: { content: 'task result' } }]);
      expect(f.send).not.toHaveBeenCalled();
    } finally {
      await transport.stop();
    }
  });

  it.each(['pause', 'revoke', 'shutdown', 'timeout'])('interrupts on %s while polling without sending', async change => {
    const f = fixture();
    const input = await f.admit();
    const controller = new AbortController();
    let current = true;
    f.result.mockResolvedValueOnce({ ok: true, state: 'running' });
    const job = f.bridge.executeSchedule({ ...input, signal: controller.signal, stillCurrent: () => current })
      .then(() => 'success', e => e.message);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.result).toHaveBeenCalledTimes(1);
    if (change === 'pause') current = false;
    if (change === 'revoke') {
      await f.bridge.receive(message('revoke', '/revoke'));
      await f.bridge.receive(message('reopen', '/grant'));
    }
    if (change === 'shutdown') controller.abort();
    if (change === 'timeout') vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    if (change !== 'shutdown') await vi.advanceTimersByTimeAsync(5_000);
    expect(await job).toBe(change === 'revoke' ? 'wecom_schedule_group_unavailable'
      : change === 'timeout' ? 'wecom_schedule_execution_failed' : 'wecom_schedule_cancelled');
    expect(f.interrupt).toHaveBeenCalledWith('isolated', 'this-turn');
    expect(f.close).toHaveBeenCalledWith('isolated');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('rechecks revocation after an awaited final, and never forwards a stale answer', async () => {
    const f = fixture();
    const input = await f.admit();
    f.result.mockImplementationOnce(async () => {
      f.policy.blockedUsers!.push('operator');
      return complete;
    });
    await expect(f.bridge.executeSchedule(input)).rejects.toThrow('wecom_schedule_group_unavailable');
    expect(f.send).not.toHaveBeenCalled();
  });

  it('does not re-deliver a reused core turn or close the original job’s session', async () => {
    const f = fixture();
    f.trigger.mockResolvedValueOnce({
      ok: true, idempotent: true, target: { kind: 'turn', sessionId: 'existing' }, triggerId: 'previous',
    });
    await expect(f.bridge.executeSchedule(await f.admit())).rejects.toThrow('wecom_schedule_execution_failed');
    expect(f.result).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.close).not.toHaveBeenCalled();
  });

  it('redacts the output under the policy in force at completion', async () => {
    const f = fixture();
    f.result.mockImplementationOnce(async () => {
      f.policy.hideLocalAddresses = true;
      return { ...complete, output: { content: 'Summary /workspace/confidential' } };
    });
    await f.bridge.executeSchedule(await f.admit());
    expect(f.send).toHaveBeenCalledWith('room', expect.stringContaining('Summary'));
    expect(f.send.mock.calls[0][1]).not.toContain('confidential');
  });

  it.each(['revoke', 'negative-ack', 'privacy'])('stops a multi-part reply on %s after the first acknowledgement', async change => {
    const f = fixture();
    const input = await f.admit();
    f.result.mockResolvedValueOnce({ ...complete, output: { content: '数'.repeat(4000) } });
    f.send.mockImplementationOnce(async () => {
      if (change === 'revoke') await f.bridge.receive(message('close', '/revoke'));
      if (change === 'privacy') f.policy.hideLocalAddresses = true;
    });
    f.send.mockRejectedValueOnce(new Error('private transport error'));
    await expect(f.bridge.executeSchedule(input)).rejects.toThrow('wecom_schedule_delivery_uncertain');
    expect(f.send).toHaveBeenCalledTimes(change === 'negative-ack' ? 2 : 1);
  });

  it.each([
    { ...complete, triggerId: 'another-turn' },
    { ...complete, absorbedIntoTurnId: 'host' },
    { ...complete, state: 'failed' as const },
    { ...complete, output: { content: 'BOTMUX_NOTHING_TO_SEND' } },
  ])('rejects unusable results without sending %#', async response => {
    const f = fixture();
    f.result.mockResolvedValueOnce(response);
    await expect(f.bridge.executeSchedule(await f.admit())).rejects.toThrow('wecom_schedule_execution_failed');
    expect(f.send).not.toHaveBeenCalled();
  });
});

function latch() {
  let release!: () => void;
  const ready = new Promise<void>(done => { release = done; });
  return { ready, release };
}

/** A different group's reply is still awaiting its ACK on the inbound lane. */
async function blockInbound(bridge: WecomBridge) {
  const started = latch();
  const ack = latch();
  const reply = bridge.options.transport.reply;
  bridge.options.transport.reply = async (...args) => {
    if (args[0].messageId !== 'busy') return reply(...args);
    started.release();
    await ack.ready;
  };
  const blocked = bridge.receive(message('busy', '/grant', 'operator', 'other'));
  await started.ready;
  return () => { ack.release(); return blocked; };
}

describe('WeCom schedule dispatch authorization', () => {
  it.each([false, true])('only cancels a posted turn for an authorized revoke of its group (revoked=%s)', async revoked => {
    const f = fixture();
    const input = await f.admit();
    const posted = latch();
    const response = Promise.withResolvers<Response>();
    const paths: string[] = [];
    const key = 'wecom-schedule:' + input.runId;
    f.bridge.options.core = new WecomHttpCore('http://127.0.0.1:1234', (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      paths.push(path);
      init.signal?.throwIfAborted();
      if (path === '/api/trigger') {
        // The core has admitted the turn but the gateway hasn't received its response yet.
        init.signal?.addEventListener('abort', () => response.reject(init.signal?.reason), { once: true });
        posted.release();
        return response.promise;
      }
      if (path.startsWith('/api/native-gateway/schedule-registration/')) {
        return Response.json({ ok: true, pending: true, idempotencyKey: key, sessionId: 'session', triggerId: 'trg_turn' });
      }
      return Response.json(complete);
    }) as typeof fetch);
    const job = f.bridge.executeSchedule(input).then(() => 'ok', error => error.message);
    await posted.ready;
    await f.bridge.receive(message('other', '/revoke', 'operator', 'elsewhere'));
    await f.bridge.receive(message('denied', '/revoke', 'guest'));
    await f.bridge.receive(message('personal', '/revoke guest'));
    if (revoked) await f.bridge.receive(message('revoke', '/revoke'));
    response.resolve(Response.json({ ok: true, target: { kind: 'turn', sessionId: 'session' }, triggerId: 'trg_turn' }));
    expect(await job).toBe(revoked ? 'wecom_schedule_group_unavailable' : 'ok');
    expect(f.send).toHaveBeenCalledTimes(revoked ? 0 : 1);
    expect(paths).toEqual(['/api/trigger', ...(revoked ? [
      '/api/native-gateway/schedule-registration/' + encodeURIComponent(key),
      '/api/sessions/session/turns/trg_turn/interrupt',
    ] : ['/api/sessions/session/trigger-result']), '/api/sessions/session/close']);
  });

  it.each([false, true])('a queued group revoke wins before a send (one part already sent = %s)', async partial => {
    const f = fixture();
    const input = await f.admit();
    const arrived = latch();
    const resume = latch();
    const wait = async () => { arrived.release(); await resume.ready; };
    if (partial) {
      f.result.mockResolvedValueOnce({ ...complete, output: { content: '字'.repeat(2000) } });
      f.send.mockImplementationOnce(wait);
    } else {
      f.result.mockImplementationOnce(async () => { await wait(); return complete; });
    }
    const job = f.bridge.executeSchedule(input).then(() => 'ok', error => error.message);
    await arrived.ready;
    const unblock = await blockInbound(f.bridge);
    const revoke = f.bridge.receive(message('revoke', partial ? '@bot /revoke ALL' : '/revoke'));
    resume.release();
    await flushFakeTimers(250);
    const before = f.send.mock.calls.length;
    await unblock();
    await revoke;
    await flushFakeTimers();
    expect(before).toBe(partial ? 1 : 0);
    expect(await job).toBe(partial ? 'wecom_schedule_delivery_uncertain' : 'wecom_schedule_group_unavailable');
    expect(f.send).toHaveBeenCalledTimes(partial ? 1 : 0);
  });

  it('does not stall on another group, a personal revoke or an unrelated pending reply', async () => {
    const f = fixture();
    const input = await f.admit();
    const unblock = await blockInbound(f.bridge);
    const other = f.bridge.receive(message('other', '/revoke', 'operator', 'other'));
    const personal = f.bridge.receive(message('personal', '/revoke guest'));
    const job = f.bridge.executeSchedule(input);
    await flushFakeTimers(250);
    const before = f.send.mock.calls.length;
    await unblock();
    await Promise.all([other, personal]);
    await flushFakeTimers();
    await job;
    expect(before).toBe(1);
  });

  it('waits for a queued revoke and can still dispatch if the command is denied', async () => {
    const f = fixture();
    const input = await f.admit();
    const unblock = await blockInbound(f.bridge);
    const revoke = f.bridge.receive(message('pending', '/revoke', 'second'));
    const job = f.bridge.executeSchedule(input);
    await flushFakeTimers(250);
    const before = f.trigger.mock.calls.length;
    f.policy.blockedUsers!.push('second');
    await unblock();
    await revoke;
    await flushFakeTimers();
    await job;
    expect(before).toBe(0);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(['shutdown', 'timeout'])('bounds the wait for a queued revoke on %s', async change => {
    const f = fixture();
    const input = await f.admit();
    const unblock = await blockInbound(f.bridge);
    const revoke = f.bridge.receive(message('pending', '/revoke'));
    const controller = new AbortController();
    const job = f.bridge.executeSchedule({ ...input, signal: controller.signal })
      .then(() => 'ok', error => error.message);
    if (change === 'shutdown') controller.abort();
    else vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    await flushFakeTimers();
    try {
      expect(await job).toBe(change === 'shutdown' ? 'wecom_schedule_cancelled' : 'wecom_schedule_execution_failed');
      expect(f.trigger).not.toHaveBeenCalled();
    } finally {
      await unblock();
      await revoke;
    }
  });

  it.each(['pause', 'abort', 'revoke', 'blocked', 'queued revoke', 'timeout', 'unchanged'])(
    'checks authorization after profile sync before dispatch (%s)', async change => {
      const f = fixture();
      const input = await f.admit();
      const sync = latch();
      const started = latch();
      const requests: string[] = [];
      f.bridge.options.core = new WecomHttpCore('http://127.0.0.1:1234', (async (url: string) => {
        const path = new URL(url).pathname;
        requests.push(path);
        return Response.json(path === '/api/trigger'
          ? { ok: true, target: { kind: 'turn', sessionId: 'session' }, triggerId: 'turn' }
          : complete);
      }) as typeof fetch, { beforeTrigger: () => { started.release(); return sync.ready; } });
      const controller = new AbortController();
      let active = true;
      const job = f.bridge.executeSchedule({ ...input, signal: controller.signal, stillCurrent: () => active })
        .then(() => 'ok', error => error.message);
      await started.ready;
      if (change === 'pause') active = false;
      if (change === 'abort') controller.abort();
      if (change === 'blocked') f.policy.blockedUsers!.push('operator');
      if (change === 'revoke') await f.bridge.receive(message('revoke', '/revoke'));
      if (change === 'timeout') vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
      const unblock = change === 'queued revoke' ? await blockInbound(f.bridge) : undefined;
      const revoke = unblock && f.bridge.receive(message('queued', '/revoke'));
      sync.release();
      await flushFakeTimers(250);
      await unblock?.();
      await revoke;
      await flushFakeTimers();
      const outcome = await job;
      if (change === 'unchanged') {
        expect(outcome).toBe('ok');
        expect(requests.filter(path => path === '/api/trigger')).toHaveLength(1);
        expect(f.send).toHaveBeenCalledTimes(1);
      } else {
        expect(requests).toEqual([]);
        expect(outcome).toBe(change === 'timeout' ? 'wecom_schedule_execution_failed'
          : change === 'abort' || change === 'pause' ? 'wecom_schedule_cancelled' : 'wecom_schedule_group_unavailable');
        expect(f.send).not.toHaveBeenCalled();
      }
    });
});
