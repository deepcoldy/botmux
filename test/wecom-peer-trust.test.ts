/**
 * Trust between the WeCom connections of one host (config/peer-trust.ts): the
 * rule itself, and the two places it is used — starting a new session in a
 * peer's directory and the quota-limit hand-over — with real bridges, real
 * configuration files and an in-process transport between them. The emphasis
 * is on what must be refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wecomPeerAccepts, type WecomPeerSide } from '../src/im/wecom/config/peer-trust.js';
import { wecomConfigId } from '../src/im/wecom/config/discovery.js';
import { wecomBotRoot } from '../src/im/wecom/config/runtime.js';
import { parseWecomConfig } from '../src/im/wecom/config/config.js';
import { WecomBridge, type WecomBridgePolicy } from '../src/im/wecom/gateway/bridge.js';
import { cleanupFallbacks } from '../src/im/wecom/gateway/bridge/peer.js';
import { CoreRejectedError } from '../src/im/wecom/gateway/core-client.js';
import type { NativePeerRequest } from '../src/im/wecom/gateway/native-peers.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import type { TriggerRequest } from '../src/services/trigger-types.js';
import { blockWecomStateWrites } from './helpers/wecom-state-writes.js';

const side = (allowedUsers: string[], extra: Partial<WecomPeerSide> = {}): WecomPeerSide => ({ allowedUsers, ...extra });
const accepts = (target: WecomPeerSide | undefined, source: WecomPeerSide | undefined, operation: 'directory' | 'fallback' | 'result' | 'interrupt' = 'fallback', sameConnection = false) =>
  wecomPeerAccepts({ target, source, sameConnection, operation });

describe('the same-host trust rule', () => {
  it('accepts a source whose allowed users all belong to the target, with both switches unset (default on)', () => {
    expect(accepts(side(['alice', 'bob']), side(['alice']))).toBe(true);
    expect(accepts(side(['alice', 'bob']), side(['alice']), 'directory')).toBe(true);
  });

  // Mutation: replacing `every` with `some` turns this red.
  it('refuses a source with one allowed user the target does not know', () => {
    expect(accepts(side(['alice', 'bob']), side(['alice', 'mallory']))).toBe(false);
  });

  it('refuses when either side has no allowed users', () => {
    expect(accepts(side(['alice']), side([]))).toBe(false);
    expect(accepts(side([]), side(['alice']))).toBe(false);
  });

  // Mutation: comparing the lists the other way round turns one direction red.
  it('is one-way: A⊆B lets B accept A, not A accept B', () => {
    const a = side(['alice']), b = side(['alice', 'bob']);
    expect(accepts(b, a)).toBe(true);
    expect(accepts(a, b)).toBe(false);
  });

  it('refuses a source or target that is not a connection of this host, and a connection asking itself', () => {
    expect(accepts(side(['alice']), undefined)).toBe(false);
    expect(accepts(undefined, side(['alice']))).toBe(false);
    expect(accepts(side(['alice']), side(['alice']), 'fallback', true)).toBe(false);
  });

  // Mutation: dropping the target's trustSameOwnerBots check turns this red.
  it('refuses when the target switched trustSameOwnerBots off', () => {
    expect(accepts(side(['alice'], { trustSameOwnerBots: false }), side(['alice']))).toBe(false);
  });

  // Mutation: dropping the botToBotSameDir check (or applying it to every operation) turns this red.
  it('refuses only directory when the target switched botToBotSameDir off', () => {
    const target = side(['alice'], { botToBotSameDir: false });
    expect(accepts(target, side(['alice']), 'directory')).toBe(false);
    expect(accepts(target, side(['alice']), 'fallback')).toBe(true);
  });

  it('does not count a user the target blocks as known', () => {
    expect(accepts(side(['alice', 'bob'], { blockedUsers: ['bob'] }), side(['alice', 'bob']))).toBe(false);
  });
});

// ── Two real bridges on one host ──────────────────────────────────────────

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Connection {
  id: string;
  file: string;
  write(native: Record<string, unknown>, allowedUsers?: string[]): void;
  policy(): WecomBridgePolicy;
  /** Record its gateway as running (the runtime record a running gateway keeps); returns the record's path. */
  online(): string;
}

function host() {
  const root = mkdtempSync(join(tmpdir(), 'wecom-peer-trust-'));
  dirs.push(root);
  const files: string[] = [];
  const connection = (name: string, port: number, allowedUsers: string[], workingDirectory = root): Connection => {
    const file = join(root, `${name}.json`);
    files.push(file);
    writeFileSync(join(root, 'config-registry.json'), JSON.stringify({ version: 1, paths: files }));
    let users = allowedUsers;
    const write = (native: Record<string, unknown>, next = users) => {
      users = next;
      writeFileSync(file, JSON.stringify({ botId: `${name}-bot`, displayName: `${name} bot`, secretEnv: 'FAKE_WECOM_SECRET', coreUrl: `http://127.0.0.1:${port}`, allowedUsers: users, native }));
    };
    write({});
    const id = wecomConfigId(file);
    return {
      id,
      file,
      write,
      online: () => {
        const dir = wecomBotRoot(`${name}-bot`, root);
        mkdirSync(dir, { recursive: true });
        const record = join(dir, 'runtime.json');
        writeFileSync(record, JSON.stringify({
          version: 1, configId: id, pid: process.pid, processStart: 'fixture', instanceId: 'fixture',
          control: { port: port + 100, instanceId: 'fixture' }, connection: 'connected', phase: 'running', updatedAt: Date.now(),
        }));
        return record;
      },
      policy: () => {
        const config = parseWecomConfig(JSON.parse(readFileSync(file, 'utf8')));
        return { ...config.native, allowedUsers: config.allowedUsers, blockedUsers: config.blockedUsers, workingDirectory, disableStreamingCard: true };
      },
    };
  };
  return { root, connection };
}

const groupMessage = (id: string, userId = 'alice', text = 'question'): WecomInboundMessage =>
  ({ messageId: id, userId, conversationId: 'room', chatType: 'group', text, attachments: [], replyContext: { requestId: id } });

describe('the quota-limit hand-over between two connections', () => {
  let h: ReturnType<typeof host>;
  let a: Connection, b: Connection;
  let limit: boolean;
  let peerResult: () => Promise<unknown>;
  let source: WecomBridge, target: WecomBridge;
  let sent: Array<{ to: string; text: string }>, replies: string[];
  let peerCalls: NativePeerRequest[];
  let sourceCore: { trigger: any; result: any; interrupt: any; progress: any };
  let targetCore: { trigger: any; result: any; interrupt: any };
  let targetRuntime: string;
  beforeEach(() => {
    h = host();
    a = h.connection('source', 19601, ['alice']);
    b = h.connection('target', 19602, ['alice', 'bob']);
    a.write({ quotaFallbackBot: { enabled: true, peerId: b.id, kinds: ['usage'] } });
    targetRuntime = b.online();
    limit = false;
    sent = [];
    replies = [];
    peerCalls = [];
    targetCore = {
      trigger: vi.fn(async () => ({ ok: true, triggerId: 'peer-turn', target: { kind: 'turn', sessionId: 'peer-sid' } })),
      result: vi.fn(async () => peerResult()),
      interrupt: vi.fn(async () => {}),
    };
    peerResult = async () => ({ ok: true, state: 'completed', output: { content: 'answer from the backup bot' } });
    target = new WecomBridge({
      botId: 'target-bot', connectionId: b.id, allowedUsers: ['alice', 'bob'], policy: b.policy, peerRoot: h.root,
      stateFile: join(h.root, 'target-state.json'),
      transport: { send: async () => {}, reply: async () => {} },
      core: targetCore,
    });
    sourceCore = {
      trigger: vi.fn(async () => ({ ok: true, triggerId: 'turn', target: { kind: 'turn', sessionId: 'sid' } })),
      result: vi.fn(async () => ({ ok: true, state: limit ? 'completed' : 'running', output: { content: 'limit reached on the source' } })),
      interrupt: vi.fn(async () => {}),
      progress: vi.fn(async () => ({ turnId: 'turn', workerGeneration: 1, entries: [], ...(limit ? { limit: { kind: 'usage', retryAtMs: Date.now() + 60000, key: 'k' } } : {}) })),
    };
    source = new WecomBridge({
      botId: 'source-bot', connectionId: a.id, allowedUsers: ['alice'], policy: a.policy, peerRoot: h.root,
      stateFile: join(h.root, 'source-state.json'),
      transport: { send: async (to, text) => { sent.push({ to, text }); }, reply: async (_m, text) => { replies.push(text); } },
      core: sourceCore,
      peerRequest: async (_id, body) => { peerCalls.push(body); return target.receivePeer(body); },
    });
  });
  const sourceTask = () => Object.values(JSON.parse(readFileSync(join(h.root, 'source-state.json'), 'utf8')).tasks)[0] as any;
  // A new session also asks trusted peers for a directory (botToBotSameDir is on by default); only the hand-over counts here.
  const handovers = () => peerCalls.filter(call => call.operation !== 'directory');

  // Keep the backup core's response in flight while permissions change on the target.
  async function pendingFallback(personal = false) {
    vi.useFakeTimers();
    b.write({ grantDefaultDurationMs: 5000 });
    await target.receive(groupMessage('grant', 'alice', personal ? '/grant guest' : '/grant'));
    const body: NativePeerRequest = {
      operation: 'fallback', sourceId: a.id, sourceBotId: 'source-bot', sourceUser: 'guest',
      sourceChat: 'room', chatType: 'group', requestId: 'guest-turn', trace: [a.id, b.id],
      request: { envelope: { rawText: 'question' } },
    };
    const turn = { sessionId: 'peer-sid', triggerId: 'peer-turn' };
    let release!: () => void;
    const started = new Promise<void>(resolve => {
      targetCore.trigger.mockImplementationOnce(() => new Promise(finish => {
        release = () => finish({ ok: true, target: { kind: 'turn', sessionId: turn.sessionId }, triggerId: turn.triggerId });
        resolve();
      }));
    });
    const pending = target.receivePeer(body);
    await started;
    return { body, pending, release, turn };
  }

  it.each(['group revoked and reopened', 'source no longer trusted', 'personal grant expired'] as const)(
    'interrupts the late fallback on the target and refuses replay after restart: %s',
    async change => {
      const { body, pending, release, turn } = await pendingFallback(change === 'personal grant expired');
      if (change === 'group revoked and reopened') {
        await target.receive(groupMessage('close', 'alice', '/revoke'));
        await target.receive(groupMessage('reopen', 'alice', '/grant'));
      } else if (change === 'source no longer trusted') {
        a.write({}, ['alice', 'mallory']);
      } else {
        vi.setSystemTime(Date.now() + 5000);
      }
      release();
      await expect(pending).rejects.toThrow();
      expect(targetCore.interrupt).toHaveBeenCalledWith(turn.sessionId, turn.triggerId);
      // Restore access for *new* work. The old request must stay closed even when
      // the source is trusted again, including after the backup gateway restarts.
      if (change === 'source no longer trusted') a.write({}, ['alice']);
      if (change === 'personal grant expired') await target.receive(groupMessage('renew', 'alice', '/grant guest'));
      for (const bridge of [target, new WecomBridge(target.options)]) {
        expect(bridge.capability(groupMessage('new', 'guest'))).toBe('talk');
        await expect(bridge.receivePeer(body)).rejects.toThrow();
        await expect(bridge.receivePeer({ ...body, operation: 'result', ...turn })).rejects.toThrow();
      }
      expect(targetCore.trigger).toHaveBeenCalledTimes(1);
      expect(targetCore.result).not.toHaveBeenCalled();
      expect(targetCore.interrupt).toHaveBeenCalledTimes(1);
    },
  );

  it('retries a failed interrupt after restart without re-dispatching or overlapping the first attempt', async () => {
    const { body, pending, release, turn } = await pendingFallback();
    await target.receive(groupMessage('close', 'alice', '/revoke'));
    await target.receive(groupMessage('reopen', 'alice', '/grant'));
    let fail!: () => void;
    const started = new Promise<void>(resolve => {
      targetCore.interrupt.mockImplementationOnce(() => new Promise((_done, reject) => {
        fail = () => reject(new Error('timeout'));
        resolve();
      }));
    });
    release();
    await started;
    // Simulate a crash here, before any other operation can flush the intent.
    const recovered = new WecomBridge(target.options);
    vi.setSystemTime(Date.now() + 60000);
    await target.tick();
    expect(targetCore.interrupt).toHaveBeenCalledTimes(1);
    fail();
    await expect(pending).rejects.toThrow();
    await target.tick();
    expect(targetCore.interrupt).toHaveBeenCalledTimes(1);
    await recovered.tick();
    expect(targetCore.interrupt).toHaveBeenNthCalledWith(2, turn.sessionId, turn.triggerId);
    vi.setSystemTime(Date.now() + 60000);
    await new WecomBridge(target.options).tick();
    await expect(recovered.receivePeer(body)).rejects.toThrow();
    expect(targetCore.interrupt).toHaveBeenCalledTimes(2);
    expect(targetCore.trigger).toHaveBeenCalledTimes(1);
  });

  it('retries a transferring session on a later tick and stops once the turn is terminal', async () => {
    const { pending, release, turn } = await pendingFallback();
    await target.receive(groupMessage('close', 'alice', '/revoke'));
    targetCore.interrupt
      .mockRejectedValueOnce(new CoreRejectedError('transfer', 409, 'trigger_failed', 'session transfer in progress'))
      .mockRejectedValueOnce(new CoreRejectedError('done', 409, 'trigger_failed', 'async trigger is already terminal'));
    release();
    await expect(pending).rejects.toThrow();
    vi.setSystemTime(Date.now() + 60000);
    await target.tick();
    expect(targetCore.interrupt).toHaveBeenNthCalledWith(2, turn.sessionId, turn.triggerId);
    await new WecomBridge(target.options).tick();
    expect(targetCore.interrupt).toHaveBeenCalledTimes(2);
  });

  it('interrupts the exact turn even if persisting the cancellation intent fails', async () => {
    const { pending, release, turn } = await pendingFallback();
    await target.receive(groupMessage('close', 'alice', '/revoke'));
    const save = vi.spyOn(target, 'save').mockImplementationOnce(() => { throw new Error('disk full'); });
    release();
    await expect(pending).rejects.toThrow('disk full');
    expect(targetCore.interrupt).toHaveBeenCalledWith(turn.sessionId, turn.triggerId);
    save.mockRestore();
  });

  it('persists the exact retry if storage recovers during a failed interrupt', async () => {
    const { pending, release, turn } = await pendingFallback();
    await target.receive(groupMessage('close', 'alice', '/revoke'));
    const file = target.options.stateFile;
    target.options.stateFile = join(file, 'unwritable.json');
    targetCore.interrupt.mockImplementationOnce(async () => {
      target.options.stateFile = file;
      throw new Error('timeout');
    });
    release();
    await expect(pending).rejects.toThrow();
    expect(targetCore.interrupt).toHaveBeenCalledTimes(1);
    await new WecomBridge(target.options).tick();
    expect(targetCore.interrupt).toHaveBeenNthCalledWith(2, turn.sessionId, turn.triggerId);
  });

  it('does not duplicate an in-flight source interrupt when the target revokes the group', async () => {
    const { body, pending, release, turn } = await pendingFallback();
    release();
    await pending;
    let finish!: () => void;
    targetCore.interrupt.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const stopping = target.receivePeer({ ...body, operation: 'interrupt', ...turn });
    await target.receive(groupMessage('close', 'alice', '/revoke'));
    vi.setSystemTime(Date.now() + 60000);
    await target.tick();
    expect(targetCore.interrupt).toHaveBeenCalledTimes(1);
    finish();
    await stopping;
    await new WecomBridge(target.options).tick();
    expect(targetCore.interrupt).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('keeps a valid fallback when the group stays open (repeat /grant: %s)', async repeat => {
    const { body, pending, release, turn } = await pendingFallback();
    if (repeat) await target.receive(groupMessage('repeat', 'alice', '/grant'));
    release();
    await expect(pending).resolves.toMatchObject({ ok: true, triggerId: turn.triggerId });
    const restarted = new WecomBridge(target.options);
    await expect(restarted.receivePeer(body)).resolves.toMatchObject({ ok: true, triggerId: turn.triggerId });
    await expect(restarted.receivePeer({ ...body, operation: 'result', ...turn })).resolves.toMatchObject({ ok: true });
    expect(targetCore.result).toHaveBeenCalledWith(turn.sessionId, turn.triggerId);
    expect(targetCore.trigger).toHaveBeenCalledTimes(1);
    expect(targetCore.interrupt).not.toHaveBeenCalled();
  });

  // Mutation: skipping the self-check before the hand-over (peerAccepted) turns the refusal cases red.
  it('hands over when the target accepts, and the source bot delivers the result', async () => {
    await source.receive(groupMessage('m1'));
    await source.tick();
    limit = true;
    // While the turn is still running under the limit (result 'running' until the hand-over interrupts it).
    sourceCore.result.mockResolvedValueOnce({ ok: true, state: 'running' });
    await source.tick();
    expect(sourceCore.interrupt).toHaveBeenCalledTimes(1);
    expect(handovers().map(c => c.operation)).toEqual(['fallback']);
    expect(handovers()[0]).toMatchObject({ sourceId: a.id, sourceUser: 'alice', sourceChat: 'room', trace: [a.id, b.id] });
    expect(sent.at(-1)?.to).toBe('room');
    await source.tick();
    expect(replies).toContain('answer from the backup bot');
    expect(sourceTask()).toMatchObject({ delivered: true, peer: { id: b.id } });
  });

  async function handOverGuestTurn(personal = false) {
    vi.useFakeTimers();
    if (personal) b.write({ grantDefaultDurationMs: 5000 });
    await source.receive(groupMessage('open-source', 'alice', '/grant'));
    await target.receive(groupMessage('open-target', 'alice', personal ? '/grant guest' : '/grant'));
    await source.receive(groupMessage('m1', 'guest'));
    await source.tick();
    limit = true;
    sourceCore.result.mockResolvedValueOnce({ ok: true, state: 'running' });
    await source.tick();
    expect(sourceTask()).toMatchObject({ peer: { id: b.id, sessionId: 'peer-sid', triggerId: 'peer-turn' } });
  }

  it.each([
    ['group reopened between ticks', false, async () => {
      await target.receive(groupMessage('close', 'alice', '/revoke'));
      await target.receive(groupMessage('reopen', 'alice', '/grant'));
      expect(target.capability(groupMessage('next', 'guest'))).toBe('talk');
    }],
    ['personal grant revoked', true, () => target.receive(groupMessage('close', 'alice', '/revoke guest'))],
    ['personal grant expired', true, async () => {
      vi.setSystemTime(Date.now() + 5000);
      await source.tick(); // The source polls before the target gets a chance to clean up.
      expect(handovers().at(-1)?.operation).toBe('result');
    }],
    ['guest blocked while group open', false, () => {
      writeFileSync(b.file, JSON.stringify({ ...JSON.parse(readFileSync(b.file, 'utf8')), blockedUsers: ['guest'] }));
    }],
    ['target trust disabled', false, () => b.write({ trustSameOwnerBots: false })],
  ] as const)('stops an accepted fallback on the target and ends source polling: %s', async (_, personal, change) => {
    await handOverGuestTurn(personal);
    await change();
    targetCore.interrupt.mockRejectedValueOnce(new Error('core unavailable'));
    await target.tick();
    expect(targetCore.interrupt.mock.calls).toEqual([['peer-sid', 'peer-turn']]);
    target = new WecomBridge(target.options);
    await target.tick();
    expect(targetCore.interrupt).toHaveBeenNthCalledWith(2, 'peer-sid', 'peer-turn');
    await source.tick();
    expect(sourceTask()).toMatchObject({ revoked: true, delivered: true });
    const requests = handovers().length;
    vi.setSystemTime(Date.now() + 1000);
    await target.tick();
    await source.tick();
    expect(handovers()).toHaveLength(requests);
    expect(targetCore.interrupt).toHaveBeenCalledTimes(2);
    expect(targetCore.result).not.toHaveBeenCalled();
    expect([...replies, ...sent.map(message => message.text)].join('\n')).not.toContain('answer from the backup bot');
  });

  it('leaves a completed fallback alone when the target group closes after the source fetched its result', async () => {
    await handOverGuestTurn();
    await source.tick();
    expect(replies).toContain('answer from the backup bot');
    expect(sourceTask()).toMatchObject({ delivered: true });
    await target.receive(groupMessage('close', 'alice', '/revoke'));
    await target.tick();
    await source.tick();
    expect(targetCore.interrupt).not.toHaveBeenCalled();
    expect(targetCore.result).toHaveBeenCalledTimes(1);
  });

  it('retries the exact fallback interrupt after the source alone revoked its group and stopped polling', async () => {
    await handOverGuestTurn();
    targetCore.interrupt.mockRejectedValueOnce(new Error('timeout'));
    await source.receive(groupMessage('close-source', 'alice', '/revoke'));
    await source.tick();
    expect(sourceTask()).toMatchObject({ revoked: true, delivered: true });
    expect(targetCore.interrupt).toHaveBeenCalledTimes(1);
    await new WecomBridge(target.options).tick();
    expect(targetCore.interrupt).toHaveBeenNthCalledWith(2, 'peer-sid', 'peer-turn');
    await new WecomBridge(target.options).tick();
    expect(targetCore.interrupt).toHaveBeenCalledTimes(2);
    expect(targetCore.result).not.toHaveBeenCalled();
  });

  it('interrupts once on source-only revoke even when the target cannot save the intent', async () => {
    await handOverGuestTurn();
    const unblock = blockWecomStateWrites(target.options.stateFile);
    try {
      await source.receive(groupMessage('close-source', 'alice', '/revoke'));
      await source.tick();
      expect(sourceTask()).toMatchObject({ revoked: true, delivered: true });
      expect(targetCore.interrupt.mock.calls).toEqual([['peer-sid', 'peer-turn']]);
    } finally {
      unblock();
    }
    target = new WecomBridge(target.options);
    await target.tick();
    await source.tick();
    expect(handovers().map(call => call.operation)).toEqual(['fallback', 'interrupt']);
    expect(targetCore.interrupt).toHaveBeenCalledTimes(1);
    expect(targetCore.result).not.toHaveBeenCalled();
  });

  it('recovers a source-only revoke when the target disk recovers during an interrupt timeout', async () => {
    await handOverGuestTurn();
    const unblock = blockWecomStateWrites(target.options.stateFile);
    targetCore.interrupt.mockImplementationOnce(async () => {
      unblock();
      throw new Error('timeout');
    });
    await source.receive(groupMessage('close-source', 'alice', '/revoke'));
    await source.tick();
    expect(sourceTask()).toMatchObject({ revoked: true, delivered: true });
    expect(targetCore.interrupt.mock.calls).toEqual([['peer-sid', 'peer-turn']]);
    // Restart immediately after cleanup, before the first tick's prune can
    // mask a missing completion write by saving the state a second time.
    await cleanupFallbacks(new WecomBridge(target.options));
    expect(targetCore.interrupt).toHaveBeenNthCalledWith(2, 'peer-sid', 'peer-turn');
    await new WecomBridge(target.options).tick();
    expect(targetCore.interrupt).toHaveBeenCalledTimes(2);
    expect(targetCore.trigger).toHaveBeenCalledTimes(1);
  });

  // Mutation: dropping nativeGatewayShowsAsks from wecomTurnRequest, or adding it to the peer request, turns this red.
  it('declares it shows asks for its own task, never for a turn it runs for another bot', async () => {
    await source.receive(groupMessage('m1'));
    await source.tick();
    limit = true;
    sourceCore.result.mockResolvedValueOnce({ ok: true, state: 'running' });
    await source.tick();
    expect(handovers().map(c => c.operation)).toEqual(['fallback']);
    const firstRequest = (core: { trigger: unknown }) => (vi.mocked(core.trigger as (r: TriggerRequest) => unknown).mock.calls[0] as [TriggerRequest])[0];
    // The source shows its own task's ask cards; the target never polls the
    // asks of a turn it runs for the source (bridge/running-turn.ts skips peers).
    expect(firstRequest(sourceCore).options?.nativeGatewayShowsAsks).toBe(true);
    expect(targetCore.trigger).toHaveBeenCalledTimes(1);
    expect(firstRequest(targetCore).options?.nativeGatewayShowsAsks).toBeUndefined();
  });

  it.each([
    ['the source has an allowed user the target does not know', () => { a.write({ quotaFallbackBot: { enabled: true, peerId: b.id, kinds: ['usage'] } }, ['alice', 'mallory']); }],
    ['the target switched trustSameOwnerBots off', () => { b.write({ trustSameOwnerBots: false }); }],
    ['the source switched trustSameOwnerBots off', () => { a.write({ trustSameOwnerBots: false, quotaFallbackBot: { enabled: true, peerId: b.id, kinds: ['usage'] } }); }],
    ['the target configuration is gone', () => { rmSync(b.file); }],
    // Mutation: dropping the running-gateway check before the hand-over (peerOnline) turns this case red.
    ['the target gateway is not running', () => { rmSync(targetRuntime); }],
  ] as const)('does not hand over, and does not interrupt the turn, when %s; the limit result reaches the user', async (_label, change) => {
    change();
    await source.receive(groupMessage('m1'));
    await source.tick();
    limit = true;
    sourceCore.result.mockResolvedValueOnce({ ok: true, state: 'running' });
    await source.tick();
    expect(handovers()).toEqual([]);
    expect(sourceCore.interrupt).not.toHaveBeenCalled();
    await source.tick();
    expect(replies).toContain('limit reached on the source');
    expect(sourceTask().peer).toBeUndefined();
  });

  // Mutation: dropping the re-judgement on the result step (in receivePeer or peerCall) turns this red.
  it('refuses the result once the allowed users changed after the hand-over was accepted; the task is closed, not posted', async () => {
    await source.receive(groupMessage('m1'));
    await source.tick();
    limit = true;
    sourceCore.result.mockResolvedValueOnce({ ok: true, state: 'running' });
    await source.tick();
    expect(sourceTask().peer).toBeDefined();
    a.write({ quotaFallbackBot: { enabled: true, peerId: b.id, kinds: ['usage'] } }, ['alice', 'mallory']);
    await source.tick();
    expect(replies).not.toContain('answer from the backup bot');
    expect(sourceTask()).toMatchObject({ revoked: true, delivered: true });
    // The target refuses it as well, whoever asks.
    await expect(target.receivePeer({ ...handovers()[0], operation: 'result', sessionId: 'peer-sid', triggerId: 'peer-turn' })).rejects.toThrow('wecom_peer_untrusted');
  });

  it.each([
    ['the target switched trust off', () => b.write({ trustSameOwnerBots: false })],
    ['the target blocked the requesting user', () => writeFileSync(b.file, JSON.stringify({ ...JSON.parse(readFileSync(b.file, 'utf8')), blockedUsers: ['alice'] }))],
  ] as const)('refuses a result when, while the target is still fetching it, %s', async (_label, change) => {
    await source.receive(groupMessage('m1'));
    await source.tick();
    limit = true;
    sourceCore.result.mockResolvedValueOnce({ ok: true, state: 'running' });
    await source.tick();
    let release!: (value: unknown) => void;
    peerResult = () => new Promise(resolve => { release = resolve; });
    const pending = target.receivePeer({ ...handovers()[0], operation: 'result', sessionId: 'peer-sid', triggerId: 'peer-turn' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    change();
    release({ ok: true, state: 'completed', output: { content: 'SENSITIVE' } });
    await expect(pending).rejects.toThrow('wecom_peer_authority_changed');
    peerResult = async () => ({ ok: true, state: 'completed', output: { content: 'SENSITIVE' } });
    b.write({});
    target = new WecomBridge(target.options);
    await source.tick();
    expect(sourceTask()).toMatchObject({ revoked: true, delivered: true });
    expect(targetCore.result).toHaveBeenCalledTimes(1);
    expect([...replies, ...sent.map(message => message.text)].join('\n')).not.toContain('SENSITIVE');
  });

  // Mutation: dropping the source's own re-check after the peer answered (peerCall) turns this red.
  it('does not post a result when the source\'s trust ends while the peer call is in flight', async () => {
    await source.receive(groupMessage('m1'));
    await source.tick();
    limit = true;
    sourceCore.result.mockResolvedValueOnce({ ok: true, state: 'running' });
    await source.tick();
    let release!: (value: unknown) => void;
    peerResult = () => new Promise(resolve => { release = resolve; });
    // The target answers whatever it fetched; the source alone decides it is no longer trusted.
    const ticking = source.tick();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    a.write({ trustSameOwnerBots: false, quotaFallbackBot: { enabled: true, peerId: b.id, kinds: ['usage'] } });
    // The target still accepts (its own rule does not look at the source's switch).
    release({ ok: true, state: 'completed', output: { content: 'SENSITIVE_PEER_RESULT' } });
    await ticking;
    await source.tick();
    expect(JSON.stringify([...sent, ...replies])).not.toContain('SENSITIVE_PEER_RESULT');
    expect(sourceTask()).toMatchObject({ revoked: true });
  });

  it('closes a hand-over an earlier version recorded with trust epochs, without asking the peer', async () => {
    await source.receive(groupMessage('m1'));
    await source.tick();
    const state = JSON.parse(readFileSync(join(h.root, 'source-state.json'), 'utf8'));
    const task = Object.values(state.tasks)[0] as any;
    task.peer = { id: b.id, requestId: 'old', epoch: 1, targetEpoch: 1, sessionId: 'peer-sid', triggerId: 'peer-turn' };
    writeFileSync(join(h.root, 'source-state.json'), JSON.stringify(state));
    const restarted = new WecomBridge({
      botId: 'source-bot', connectionId: a.id, allowedUsers: ['alice'], policy: a.policy, peerRoot: h.root,
      stateFile: join(h.root, 'source-state.json'),
      transport: { send: async (to, text) => { sent.push({ to, text }); }, reply: async (_m, text) => { replies.push(text); } },
      core: sourceCore,
      peerRequest: async (_id, body) => { peerCalls.push(body); return target.receivePeer(body); },
    });
    await restarted.tick();
    await restarted.tick();
    expect(handovers()).toEqual([]);
    expect(sourceTask()).toMatchObject({ revoked: true, delivered: true });
  });

  it('refuses a request from a connection that is not configured on this host, or that names itself', async () => {
    const body: NativePeerRequest = { operation: 'fallback', sourceId: 'c'.repeat(64), sourceBotId: 'ghost', sourceUser: 'alice', sourceChat: 'room', chatType: 'group', requestId: 'r', trace: ['c'.repeat(64), b.id], request: { envelope: { rawText: 'q' } } };
    await expect(target.receivePeer(body)).rejects.toThrow('wecom_peer_untrusted');
    await expect(target.receivePeer({ ...body, sourceId: b.id, sourceBotId: 'target-bot', trace: [b.id, b.id] })).rejects.toThrow('wecom_peer_scope_invalid');
    expect(targetCore.trigger).not.toHaveBeenCalled();
  });

  // Mutation: dropping the bot id comparison turns this red.
  it('refuses a request that names a trusted connection but not the bot that connection is configured for', async () => {
    const body: NativePeerRequest = { operation: 'fallback', sourceId: a.id, sourceBotId: 'another-bot', sourceUser: 'alice', sourceChat: 'room', chatType: 'group', requestId: 'r', trace: [a.id, b.id], request: { envelope: { rawText: 'q' } } };
    await expect(target.receivePeer(body)).rejects.toThrow('wecom_peer_untrusted');
    expect(targetCore.trigger).not.toHaveBeenCalled();
    expect(await target.receivePeer({ ...body, sourceBotId: 'source-bot' })).toMatchObject({ ok: true, triggerId: 'peer-turn' });
  });

  it('keeps the target\'s own checks on the requesting user: a user the target blocks is refused', async () => {
    b.write({ }, ['alice', 'bob']);
    const body: NativePeerRequest = { operation: 'fallback', sourceId: a.id, sourceBotId: 'source-bot', sourceUser: 'alice', sourceChat: 'room', chatType: 'group', requestId: 'r', trace: [a.id, b.id], request: { envelope: { rawText: 'q' } } };
    writeFileSync(b.file, JSON.stringify({ ...JSON.parse(readFileSync(b.file, 'utf8')), allowedUsers: ['alice', 'bob', 'carol'], blockedUsers: ['carol'] }));
    await expect(target.receivePeer({ ...body, sourceUser: 'carol' })).rejects.toThrow('wecom_peer_target_acl');
    expect(await target.receivePeer(body)).toMatchObject({ ok: true, triggerId: 'peer-turn' });
  });
});

/** A real git repository (one empty commit) at `dir`; returns its real path. */
function gitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir, env, stdio: 'ignore' });
  return realpathSync(dir);
}

describe('starting a new session in a trusted peer\'s directory', () => {
  async function scenario(change?: (a: Connection, b: Connection) => void) {
    const h = host();
    const work = realpathSync(h.root);
    const directory = gitRepo(join(h.root, 'repo'));
    const a = h.connection('source', 19611, ['alice'], work);
    const b = h.connection('target', 19612, ['alice', 'bob'], work);
    change?.(a, b);
    const transport = { send: async () => {}, reply: async () => {} };
    const core = { trigger: vi.fn(async (_request: TriggerRequest) => ({ ok: true, target: { kind: 'turn' as const, sessionId: 's' }, triggerId: 't' })), result: async () => ({ ok: true, state: 'running' as const }), interrupt: async () => {} };
    const target = new WecomBridge({ botId: 'target-bot', connectionId: b.id, allowedUsers: ['alice', 'bob'], policy: b.policy, peerRoot: h.root, stateFile: join(h.root, 'target.state'), transport, core });
    await target.receive(groupMessage('select', 'alice', '/repo repo'));
    const peerRequest = vi.fn(async (_id: string, body: NativePeerRequest) => target.receivePeer(body));
    const trigger = vi.fn(core.trigger);
    const source = new WecomBridge({ botId: 'source-bot', connectionId: a.id, allowedUsers: ['alice'], policy: a.policy, peerRoot: h.root, stateFile: join(h.root, 'source.state'), transport, core: { ...core, trigger }, peerRequest });
    await source.receive(groupMessage('work'));
    await source.tick();
    return { directory, trigger, peerRequest };
  }

  it('takes the directory the trusted peer selected for the same conversation, with the switches unset', async () => {
    const { directory, trigger } = await scenario();
    expect(trigger).toHaveBeenCalledWith(expect.objectContaining({ options: expect.objectContaining({ connectorWorkingDirectory: directory }) }));
  });

  it('does not take it when the peer switched botToBotSameDir off', async () => {
    const { trigger } = await scenario((_a, b) => b.write({ botToBotSameDir: false }));
    expect(trigger.mock.calls[0]![0].options?.connectorWorkingDirectory).toBeUndefined();
  });

  it('does not ask at all when this connection switched trustSameOwnerBots off, or the peer does not know one of its users', async () => {
    for (const change of [
      (a: Connection) => a.write({ trustSameOwnerBots: false }),
      (a: Connection) => a.write({}, ['alice', 'mallory']),
    ]) {
      const { trigger, peerRequest } = await scenario(change);
      expect(peerRequest).not.toHaveBeenCalled();
      expect(trigger.mock.calls[0]![0].options?.connectorWorkingDirectory).toBeUndefined();
    }
  });
});
