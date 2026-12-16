import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WecomBridge, type WecomBridgePolicy, type WecomCore } from '../src/im/wecom/gateway/bridge.js';
import { messageKey } from '../src/im/wecom/gateway/bridge/inbound.js';
import { wecomConfigId } from '../src/im/wecom/config/discovery.js';
import { blockWecomStateWrites } from './helpers/wecom-state-writes.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'wecom-stop-toctou-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gate() {
  let resolveWait!: () => void;
  let resolveWaiting!: () => void;
  const openPromise = new Promise<void>(resolve => { resolveWait = resolve; });
  const waiting = new Promise<void>(resolve => { resolveWaiting = resolve; });
  return {
    waiting,
    wait: () => {
      resolveWaiting();
      return openPromise;
    },
    open: () => resolveWait(),
  };
}

/** WeCom AES-256-CBC PKCS#7 (32-byte block) encryption helper for media download fixtures. */
function encryptMedia(plain: Buffer, aesKey: string): Buffer {
  const key = Buffer.from(aesKey, 'base64');
  const pad = 32 - (plain.length % 32);
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

const AES_KEY = randomBytes(32).toString('base64');
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)]);

function groupMsg(
  messageId: string,
  text: string,
  userId = 'alice',
  conversationId = 'room',
  extra?: Partial<WecomInboundMessage>,
): WecomInboundMessage {
  return {
    messageId,
    userId,
    conversationId,
    chatType: 'group',
    text,
    attachments: [],
    replyContext: { requestId: `req-${messageId}` },
    ...extra,
  };
}

function readPersistedState(stateFile: string): Record<string, any> {
  return JSON.parse(readFileSync(stateFile, 'utf8'));
}

function createBridgeHarness(initialPolicy: WecomBridgePolicy, opts?: {
  stateFile?: string;
  mediaDir?: string;
  download?: typeof fetch;
  peerRoot?: string;
  botId?: string;
  connectionId?: string;
  resultFn?: (sessionId: string, triggerId: string) => Promise<TriggerResponse>;
  triggerFn?: (request: TriggerRequest) => Promise<TriggerResponse>;
  sendsFn?: (sessionId: string, triggerId: string) => Promise<Array<{ id: string; kind: string; text: string }>>;
  settleSendFn?: (sessionId: string, settlement: { triggerId: string; id: string; outcome: unknown }) => Promise<boolean>;
}) {
  const dir = makeTempDir();
  const stateFile = opts?.stateFile ?? join(dir, 'state.json');
  let policy: WecomBridgePolicy = { ...initialPolicy };
  const replies: Array<{ messageId: string; userId: string; text: string }> = [];
  const sends: Array<{ conversationId: string; text: string }> = [];
  let seq = 0;

  const transport = {
    reply: vi.fn(async (msg: WecomInboundMessage, text: string) => {
      replies.push({ messageId: msg.messageId, userId: msg.userId, text });
    }),
    send: vi.fn(async (conversationId: string, text: string) => {
      sends.push({ conversationId, text });
    }),
  };

  const trigger = vi.fn(opts?.triggerFn ?? (async (_request: TriggerRequest): Promise<TriggerResponse> => {
    seq += 1;
    return {
      ok: true,
      triggerId: `turn-${seq}`,
      target: { kind: 'turn', sessionId: `sess-${seq}` },
    };
  }));
  const result = vi.fn(opts?.resultFn ?? (async (): Promise<TriggerResponse> => ({
    ok: true,
    state: 'running',
  })));
  const interrupt = vi.fn(async () => {});
  const settleSend = vi.fn(opts?.settleSendFn ?? (async () => true));
  const core: WecomCore = {
    trigger,
    result,
    interrupt,
    ...(opts?.sendsFn ? { sends: opts.sendsFn } : {}),
    ...(opts?.settleSendFn ? { settleSend } : {}),
  };

  const bridge = new WecomBridge({
    botId: opts?.botId ?? 'bot-main',
    ...(opts?.connectionId ? { connectionId: opts.connectionId } : {}),
    stateFile,
    allowedUsers: policy.allowedUsers,
    policy: () => policy,
    transport,
    core,
    ...(opts?.peerRoot ? { peerRoot: opts.peerRoot } : {}),
    ...(opts?.mediaDir && opts?.download ? { media: { dir: opts.mediaDir, download: opts.download } } : {}),
  });
  if (!opts?.peerRoot) {
    bridge.localPeerIds = () => [];
  }

  return {
    dir,
    stateFile,
    bridge,
    transport,
    core,
    trigger,
    result,
    interrupt,
    settleSend,
    replies,
    sends,
    setPolicy: (next: WecomBridgePolicy) => { policy = { ...next }; },
    patchPolicy: (patch: Partial<WecomBridgePolicy>) => { policy = { ...policy, ...patch }; },
    repliesFor: (messageId: string) => replies.filter(r => r.messageId === messageId).map(r => r.text),
  };
}

describe('WeCom /stop queue-window permission TOCTOU & edge cleanups (#5090)', () => {
  it('P2: rolls back fast-path task.stopRequested and skips core.interrupt when canTalkDaemonCommands drops /stop before lane dequeue', async () => {
    let resultState: 'running' | 'completed' = 'running';
    const h = createBridgeHarness(
      {
        allowedUsers: ['owner'],
        canTalkDaemonCommands: ['/status', '/stop'],
        disableStreamingCard: true,
      },
      {
        resultFn: async () => (resultState === 'running'
          ? { ok: true, state: 'running' }
          : { ok: true, state: 'completed', output: { content: 'DONE' } }),
      },
    );

    // Owner grants alice talk permission in room; alice admits & dispatches an active task.
    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    await h.bridge.receive(groupMsg('alice-task', '帮我看下日志', 'alice', 'room'));
    await h.bridge.tick();
    const taskKey = messageKey(h.bridge, groupMsg('alice-task', '帮我看下日志', 'alice', 'room'));
    expect(h.bridge.state.tasks[taskKey]).toMatchObject({
      sessionId: 'sess-1',
      triggerId: 'turn-1',
    });
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBeFalsy();

    // Hold the lane with a gated job, queue /stop while /stop is still allowed.
    const laneGate = gate();
    const blocker = h.bridge.enqueue(() => laneGate.wait());
    await laneGate.waiting;

    const stopP = h.bridge.receive(groupMsg('alice-stop', '@bot /stop', 'alice', 'room'));
    // Fast path ran immediately under admission-time policy.
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(true);
    expect(h.bridge.pendingStopMarks.size).toBe(1);
    expect(h.bridge.pendingTaskStops.size).toBe(1);

    // Policy changes while /stop waits in the lane: talk users can no longer run /stop.
    h.patchPolicy({ canTalkDaemonCommands: ['/status'] });

    laneGate.open();
    await Promise.all([blocker, stopP]);

    // Lane denied /stop and rolled back task.stopRequested both in memory and on disk.
    expect(h.repliesFor('alice-stop')).toEqual(['此操作需要管理权限。']);
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(false);
    expect(readPersistedState(h.stateFile).tasks[taskKey].stopRequested).toBe(false);
    expect(h.bridge.pendingStopMarks.size).toBe(0);
    expect(h.bridge.pendingTaskStops.size).toBe(0);

    // Subsequent ticks must NOT interrupt the task; it finishes normally.
    await h.bridge.tick();
    expect(h.interrupt).toHaveBeenCalledTimes(0);
    resultState = 'completed';
    await h.bridge.tick();
    expect(h.interrupt).toHaveBeenCalledTimes(0);
    expect(h.bridge.state.tasks[taskKey].delivered).toBe(true);
    expect(h.bridge.state.tasks[taskKey].result).toBe('DONE');
  });

  it('P2: in-flight tick polling core.result does not call core.interrupt if pending fast-path /stop loses permission before poll resolves', async () => {
    const pollGate = gate();
    let holdNextPoll = false;
    const h = createBridgeHarness(
      {
        allowedUsers: ['owner'],
        canTalkDaemonCommands: ['/status', '/stop'],
        disableStreamingCard: true,
      },
      {
        resultFn: async () => {
          if (holdNextPoll) {
            holdNextPoll = false;
            await pollGate.wait();
          }
          return { ok: true, state: 'running' };
        },
      },
    );

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    await h.bridge.receive(groupMsg('alice-task', '跑一个任务', 'alice', 'room'));
    await h.bridge.tick();
    const taskKey = messageKey(h.bridge, groupMsg('alice-task', '跑一个任务', 'alice', 'room'));

    // Start a tick that parks inside core.result on the lane.
    holdNextPoll = true;
    const tickP = h.bridge.tick();
    await pollGate.waiting;

    // /stop arrives off-lane during pollResult; then policy drops /stop before poll resolves.
    const stopP = h.bridge.receive(groupMsg('alice-stop-inflight', '@bot /stop', 'alice', 'room'));
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(true);
    h.patchPolicy({ canTalkDaemonCommands: ['/status'] });

    pollGate.open();
    await Promise.all([tickP, stopP]);

    // Neither the in-flight tick's post-poll check nor the denied lane /stop called interrupt.
    expect(h.interrupt).toHaveBeenCalledTimes(0);
    expect(h.repliesFor('alice-stop-inflight')).toEqual(['此操作需要管理权限。']);
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(false);
    expect(h.bridge.pendingStopMarks.size).toBe(0);
    expect(h.bridge.pendingTaskStops.size).toBe(0);
  });

  it('P2: rolls back fast-path local settlement on an undispatched task when queued /stop is denied', async () => {
    const h = createBridgeHarness({
      allowedUsers: ['owner'],
      canTalkDaemonCommands: ['/status', '/stop'],
      disableStreamingCard: true,
    });

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    await h.bridge.receive(groupMsg('alice-undispatched', '还没派发的任务', 'alice', 'room'));
    const taskKey = messageKey(h.bridge, groupMsg('alice-undispatched', '还没派发的任务', 'alice', 'room'));
    expect(h.bridge.state.tasks[taskKey].sessionId).toBeUndefined();

    const laneGate = gate();
    const blocker = h.bridge.enqueue(() => laneGate.wait());
    await laneGate.waiting;

    const stopP = h.bridge.receive(groupMsg('stop-undispatched', '@bot /stop', 'alice', 'room'));
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(true);
    expect(h.bridge.state.tasks[taskKey].result).toBe('任务已停止。');

    h.patchPolicy({ canTalkDaemonCommands: ['/status'] });
    laneGate.open();
    await Promise.all([blocker, stopP]);

    expect(h.repliesFor('stop-undispatched')).toEqual(['此操作需要管理权限。']);
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(false);
    expect(h.bridge.state.tasks[taskKey].result).toBeUndefined();
    expect(h.bridge.state.tasks[taskKey].turnTerminalState).toBeUndefined();

    // Next tick dispatches the task normally instead of delivering '任务已停止。'.
    await h.bridge.tick();
    expect(h.trigger).toHaveBeenCalledTimes(1);
    expect(h.interrupt).toHaveBeenCalledTimes(0);
  });

  it('P2: does not roll back stopRequested when host controlSession already took authoritative ownership', async () => {
    const h = createBridgeHarness({
      allowedUsers: ['owner'],
      canTalkDaemonCommands: ['/status', '/stop'],
      disableStreamingCard: true,
    });

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    await h.bridge.receive(groupMsg('alice-task', '长任务', 'alice', 'room'));
    await h.bridge.tick();
    const taskKey = messageKey(h.bridge, groupMsg('alice-task', '长任务', 'alice', 'room'));

    const laneGate = gate();
    const blocker = h.bridge.enqueue(() => laneGate.wait());
    await laneGate.waiting;

    const stopP = h.bridge.receive(groupMsg('alice-stop', '@bot /stop', 'alice', 'room'));
    // Host control issues an authoritative interrupt before /stop dequeues.
    const ctrlP = h.bridge.controlSession(
      { sessionId: 'sess-1', operation: 'interrupt', requestId: 'ctrl-1' },
      async () => ({ ok: true }),
    );
    h.patchPolicy({ canTalkDaemonCommands: ['/status'] });

    laneGate.open();
    await Promise.all([blocker, stopP, ctrlP]);

    expect(h.repliesFor('alice-stop')).toEqual(['此操作需要管理权限。']);
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(true);
    expect(h.interrupt).toHaveBeenCalledTimes(1);
  });

  it('P2 (grant expiry): rolls back peerReceipts cancelled status on disk when talk grant expires in lane queue window', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const h = createBridgeHarness({
      allowedUsers: ['owner'],
      canTalkDaemonCommands: ['/status', '/stop'],
      grantDefaultDurationMs: 10_000,
      disableStreamingCard: true,
    });

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    // Park an off-lane peer mention admission for alice in the same group.
    h.bridge.mentionAdmissions.set('peer-req-expiry', {
      userId: 'alice',
      chatType: 'group',
      conversationId: 'room',
      receipt: { hash: 'h-expiry', sourceId: 'peer-bot', sourceUser: 'alice' },
    });

    const laneGate = gate();
    const blocker = h.bridge.enqueue(() => laneGate.wait());
    await laneGate.waiting;

    // Grant is valid at admission time: fast path marks mention & persists cancelled receipt.
    now += 5_000;
    const stopP = h.bridge.receive(groupMsg('stop-grant-expire', '@bot /stop', 'alice', 'room'));
    expect(readPersistedState(h.stateFile).native.peerReceipts?.['peer-req-expiry']).toMatchObject({
      status: 'cancelled',
      operation: 'mention',
    });
    expect(h.bridge.mentionAdmissions.get('peer-req-expiry')?.stopKey).toBeTruthy();

    // Talk grant expires before the lane dequeues /stop.
    now += 10_000;
    laneGate.open();
    await Promise.all([blocker, stopP]);

    // Cancelled receipt is rolled back both in memory and on disk, and admission stopKey cleared.
    expect(h.bridge.state.native?.peerReceipts?.['peer-req-expiry']).toBeUndefined();
    expect(readPersistedState(h.stateFile).native.peerReceipts?.['peer-req-expiry']).toBeUndefined();
    expect(h.bridge.mentionAdmissions.get('peer-req-expiry')?.stopKey).toBeUndefined();
    expect(h.bridge.stopCancelledMentions.size).toBe(0);
    expect(h.bridge.pendingStopMarks.size).toBe(0);
  });

  it('P3: cleans up stopCancelledAdmissions on denied, talk-refusal, halted, and poisoned /stop paths (zero leaks)', async () => {
    const runMediaStopCase = async (mode: 'talk-refusal' | 'denied' | 'halted' | 'poisoned') => {
      const dlGate = gate();
      const mediaDir = makeTempDir('wecom-media-clean-');
      const download = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        void dlGate.wait().then(() => resolve(new Response(encryptMedia(PNG_BYTES, AES_KEY))));
      })) as unknown as typeof fetch;

      const h = createBridgeHarness(
        {
          allowedUsers: ['owner'],
          canTalkDaemonCommands: ['/status', '/stop'],
          disableStreamingCard: true,
        },
        { mediaDir, download },
      );

      await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
      const mediaP = h.bridge.receive(groupMsg('alice-img', '', 'alice', 'room', {
        attachments: [{ type: 'image', url: 'https://example.test/img', aesKey: AES_KEY }],
      }));
      await dlGate.waiting;

      // Put a lane gate between the aborting media job and the /stop lane job so we
      // can change policy / halt / poison AFTER media adds stopKey to stopCancelledAdmissions.
      const betweenGate = gate();
      const between = h.bridge.enqueue(() => betweenGate.wait());

      const stopP = h.bridge.receive(groupMsg('alice-stop', '@bot /stop', 'alice', 'room'));
      await mediaP;
      await betweenGate.waiting;

      const expectedStopKey = messageKey(h.bridge, groupMsg('alice-stop', '/stop', 'alice', 'room'));
      // Media job definitely added this stopKey to stopCancelledAdmissions.
      expect(h.bridge.stopCancelledAdmissions.has(expectedStopKey)).toBe(true);

      let unblockDisk: (() => void) | undefined;
      if (mode === 'talk-refusal') {
        h.patchPolicy({ canTalkDaemonCommands: ['/status'] });
      } else if (mode === 'denied') {
        h.patchPolicy({ blockedUsers: ['alice'] });
      } else if (mode === 'halted') {
        h.bridge.halt();
      } else if (mode === 'poisoned') {
        unblockDisk = blockWecomStateWrites(h.stateFile);
        try {
          h.bridge.state.seen['trigger-poison'] = Date.now();
          h.bridge.save();
        } catch { /* expected: bridge is now poisoned */ }
        expect(h.bridge.poisoned).toBe(true);
      }

      betweenGate.open();
      await between;
      if (mode === 'poisoned') {
        await expect(stopP).rejects.toThrow(/状态写入失败/);
        unblockDisk?.();
      } else {
        await stopP;
      }

      expect(h.bridge.stopCancelledAdmissions.size).toBe(0);
      expect(h.bridge.stopCancelledMentions.size).toBe(0);
      expect(h.bridge.pendingStopMarks.size).toBe(0);
      expect(h.bridge.pendingTaskStops.size).toBe(0);
      if (mode === 'talk-refusal') {
        expect(h.repliesFor('alice-stop')).toEqual(['此操作需要管理权限。']);
      }
    };

    await runMediaStopCase('talk-refusal');
    await runMediaStopCase('denied');
    await runMediaStopCase('halted');
    await runMediaStopCase('poisoned');
  });

  it('P3: media download + same-user active off-lane relay task stops BOTH on /stop, while not stopping another user\'s active task', async () => {
    const peerRoot = makeTempDir('wecom-peer-root-');
    const sourceFile = join(peerRoot, 'source.json');
    const targetFile = join(peerRoot, 'target.json');
    writeFileSync(join(peerRoot, 'config-registry.json'), JSON.stringify({ version: 1, paths: [sourceFile, targetFile] }));
    const sourceId = wecomConfigId(sourceFile);
    const targetId = wecomConfigId(targetFile);
    const writeConn = (file: string, botId: string, displayName: string, allowedUsers: string[], port: number) => {
      writeFileSync(file, JSON.stringify({
        botId,
        secretEnv: 'FAKE_WECOM_SECRET',
        coreUrl: `http://127.0.0.1:${port}`,
        displayName,
        allowedUsers,
        native: {
          trustSameOwnerBots: true,
          botToBotMention: true,
        },
      }));
    };
    writeConn(sourceFile, 'bot-source', 'source bot', ['owner', 'alice', 'bob'], 41001);
    writeConn(targetFile, 'bot-target', 'target bot', ['owner', 'alice', 'bob'], 41002);

    // Case A: alice has a media download in flight AND an off-lane peer relay task on the same route.
    {
      const dlGate = gate();
      const mediaDir = makeTempDir('wecom-media-same-');
      const download = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        void dlGate.wait().then(() => resolve(new Response(encryptMedia(PNG_BYTES, AES_KEY))));
      })) as unknown as typeof fetch;

      const h = createBridgeHarness(
        {
          allowedUsers: ['owner', 'alice', 'bob'],
          trustSameOwnerBots: true,
          botToBotMention: true,
          disableStreamingCard: true,
        },
        { botId: 'bot-target', connectionId: targetId, peerRoot, mediaDir, download },
      );

      // Register room as a seen group so acceptMention accepts the off-lane hand-over.
      await h.bridge.receive(groupMsg('greet', '/status', 'alice', 'room'));

      // Start alice's media download on the lane.
      const mediaP = h.bridge.receive(groupMsg('alice-img', '', 'alice', 'room', {
        attachments: [{ type: 'image', url: 'https://example.test/alice-img', aesKey: AES_KEY }],
      }));
      await dlGate.waiting;

      // Off-lane peer relay creates alice's active task on the same route while media downloads!
      const relayRes = await h.bridge.receivePeer({
        operation: 'mention',
        sourceId,
        sourceBotId: 'bot-source',
        sourceUser: 'alice',
        sourceChat: 'room',
        chatType: 'group',
        requestId: 'relay-alice-1',
        trace: [sourceId, targetId],
        mention: { text: '帮 alice 查一下问题', chainId: 'c1', budget: 2 },
      });
      expect(relayRes).toEqual({ ok: true, accepted: true });
      const aliceRelayTask = Object.values(h.bridge.state.tasks).find(t => t.relay?.requestId === 'relay-alice-1');
      expect(aliceRelayTask).toBeDefined();

      // alice sends /stop -> must cancel BOTH the media download AND her own active relay task!
      const stopP = h.bridge.receive(groupMsg('alice-stop-both', '@bot /stop', 'alice', 'room'));
      await Promise.all([mediaP, stopP]);

      expect(aliceRelayTask!.stopRequested).toBe(true);
      expect(aliceRelayTask!.result).toBe('任务已停止。');
      expect(h.repliesFor('alice-stop-both')).toEqual(['已停止该消息的处理，并已请求停止当前任务。']);
      expect(h.bridge.stopCancelledAdmissions.size).toBe(0);
    }

    // Case B: shared group route where bob owns the active relay task and alice (non-admin) has media downloading.
    {
      writeConn(sourceFile, 'bot-source', 'source bot', ['owner', 'bob'], 41001);
      writeConn(targetFile, 'bot-target', 'target bot', ['owner', 'bob'], 41002);
      const dlGate = gate();
      const mediaDir = makeTempDir('wecom-media-other-');
      const download = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        void dlGate.wait().then(() => resolve(new Response(encryptMedia(PNG_BYTES, AES_KEY))));
      })) as unknown as typeof fetch;

      const h = createBridgeHarness(
        {
          allowedUsers: ['owner', 'bob'],
          canTalkDaemonCommands: ['/status', '/stop'],
          trustSameOwnerBots: true,
          botToBotMention: true,
          disableStreamingCard: true,
          sessionMode: { regularGroupReplyMode: 'chat' },
        },
        { botId: 'bot-target', connectionId: targetId, peerRoot, mediaDir, download },
      );

      await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
      const relayRes = await h.bridge.receivePeer({
        operation: 'mention',
        sourceId,
        sourceBotId: 'bot-source',
        sourceUser: 'bob',
        sourceChat: 'room',
        chatType: 'group',
        requestId: 'relay-bob-1',
        trace: [sourceId, targetId],
        mention: { text: '帮 bob 查一下问题', chainId: 'c2', budget: 2 },
      });
      expect(relayRes).toEqual({ ok: true, accepted: true });
      await h.bridge.tick();
      const bobRelayTask = Object.values(h.bridge.state.tasks).find(t => t.relay?.requestId === 'relay-bob-1');
      expect(bobRelayTask).toMatchObject({ sessionId: 'sess-1', triggerId: 'turn-1' });

      // alice starts a media download on the same shared route, then sends /stop.
      const mediaP = h.bridge.receive(groupMsg('alice-img-2', '', 'alice', 'room', {
        attachments: [{ type: 'image', url: 'https://example.test/alice-img-2', aesKey: AES_KEY }],
      }));
      await dlGate.waiting;

      const stopP = h.bridge.receive(groupMsg('alice-stop-only-media', '@bot /stop', 'alice', 'room'));
      await Promise.all([mediaP, stopP]);

      expect(h.repliesFor('alice-stop-only-media')).toEqual(['已停止该消息的处理。']);
      expect(bobRelayTask!.stopRequested).toBeFalsy();
      expect(h.interrupt).toHaveBeenCalledTimes(0);
      expect(h.bridge.stopCancelledAdmissions.size).toBe(0);
    }
  });

  it('P3/nit: persists cancelledByStopKey on cancelled peerReceipt so restart redelivery of /stop keeps combined copy (and stays backwards-compatible)', async () => {
    const dir = makeTempDir('wecom-stop-restart-');
    const stateFile = join(dir, 'state.json');

    // Scenario 1: same-user active task + parked mention -> fast path persists -> restart before lane runs -> redeliver /stop.
    {
      const policy: WecomBridgePolicy = {
        allowedUsers: ['alice'],
        disableStreamingCard: true,
      };
      const h1 = createBridgeHarness(policy, { stateFile });
      await h1.bridge.receive(groupMsg('alice-task-r', '处理中的任务', 'alice', 'room'));
      await h1.bridge.tick();

      // Park a mention admission for alice and block the lane before /stop runs on the lane.
      h1.bridge.mentionAdmissions.set('peer-req-restart', {
        userId: 'alice',
        chatType: 'group',
        conversationId: 'room',
        receipt: { hash: 'h-restart', sourceId: 'peer-bot', sourceUser: 'alice' },
      });
      const laneGate = gate();
      const blocker = h1.bridge.enqueue(() => laneGate.wait());
      await laneGate.waiting;

      const stopMsg = groupMsg('stop-redeliver-1', '@bot /stop', 'alice', 'room');
      const expectedStopKey = messageKey(h1.bridge, { ...stopMsg, text: '/stop' });
      const stopP1 = h1.bridge.receive(stopMsg);

      // Fast path persisted cancelledByStopKey BEFORE lane markSeen ran.
      const onDisk = readPersistedState(stateFile);
      expect(onDisk.native.peerReceipts['peer-req-restart']).toMatchObject({
        status: 'cancelled',
        operation: 'mention',
        cancelledByStopKey: expectedStopKey,
      });
      expect(onDisk.seen[expectedStopKey]).toBeUndefined();

      // Simulate crash/restart before the lane handled /stop.
      h1.bridge.halt();
      laneGate.open();
      await Promise.all([blocker, stopP1]);

      const h2 = createBridgeHarness(policy, { stateFile });
      expect(h2.bridge.stopCancelledMentions.size).toBe(0);
      await h2.bridge.receive(stopMsg);

      expect(h2.repliesFor('stop-redeliver-1')).toEqual([
        '已请求停止当前任务，也停止了其他机器人转交过来的请求。',
      ]);
      // An unrelated later /stop must NOT reuse the old receipt's cancelledByStopKey.
      await h2.bridge.receive(groupMsg('stop-later-other', '@bot /stop', 'alice', 'room'));
      expect(h2.repliesFor('stop-later-other')).toEqual(['已请求停止当前任务。']);
    }

    // Scenario 2: backwards compatibility — legacy cancelled receipt without cancelledByStopKey loads cleanly and does not falsely trigger combined copy.
    {
      const legacyFile = join(dir, 'legacy-state.json');
      const policy: WecomBridgePolicy = {
        allowedUsers: ['alice', 'bob'],
        disableStreamingCard: true,
        sessionMode: { regularGroupReplyMode: 'chat' },
      };
      const h1 = createBridgeHarness(policy, { stateFile: legacyFile });
      await h1.bridge.receive(groupMsg('bob-task', 'bob 的任务', 'bob', 'room'));
      h1.bridge.state.native!.peerReceipts = {
        'legacy-req': {
          hash: 'h-legacy',
          sourceId: 'peer-bot',
          sourceUser: 'alice',
          status: 'cancelled',
          operation: 'mention',
          at: Date.now(),
        },
      };
      h1.bridge.save();

      const h2 = createBridgeHarness(policy, { stateFile: legacyFile });
      await h2.bridge.receive(groupMsg('alice-stop-legacy', '@bot /stop', 'alice', 'room'));
      expect(h2.repliesFor('alice-stop-legacy')).toEqual([
        '当前任务由其他成员发起，请由发起人停止任务。',
      ]);
    }

    // Scenario 3: shared group other-member active task + parked mention -> restart -> redeliver /stop keeps combined guard copy.
    {
      const sharedFile = join(dir, 'shared-state.json');
      const policy: WecomBridgePolicy = {
        allowedUsers: ['alice', 'bob'],
        disableStreamingCard: true,
        sessionMode: { regularGroupReplyMode: 'chat' },
      };
      const h1 = createBridgeHarness(policy, { stateFile: sharedFile });
      await h1.bridge.receive(groupMsg('bob-shared', 'bob 共享任务', 'bob', 'room'));
      h1.bridge.mentionAdmissions.set('peer-req-shared', {
        userId: 'alice',
        chatType: 'group',
        conversationId: 'room',
        receipt: { hash: 'h-shared', sourceId: 'peer-bot', sourceUser: 'alice' },
      });
      const laneGate = gate();
      const blocker = h1.bridge.enqueue(() => laneGate.wait());
      await laneGate.waiting;

      const stopMsg = groupMsg('stop-shared-redeliver', '@bot /stop', 'alice', 'room');
      const stopP1 = h1.bridge.receive(stopMsg);
      h1.bridge.halt();
      laneGate.open();
      await Promise.all([blocker, stopP1]);

      const h2 = createBridgeHarness(policy, { stateFile: sharedFile });
      await h2.bridge.receive(stopMsg);
      expect(h2.repliesFor('stop-shared-redeliver')).toEqual([
        '当前任务由其他成员发起，请由发起人停止任务。已停止其他机器人转交过来的请求。',
      ]);
    }
  });

  it('P2: a tick sweep parked on an earlier task must not deliver a revoked fast-path stop to a later undispatched task', async () => {
    const pollGate = gate();
    let parkNextPoll = false;
    const h = createBridgeHarness(
      {
        allowedUsers: ['owner'],
        canTalkDaemonCommands: ['/status', '/stop'],
        disableStreamingCard: true,
      },
      {
        resultFn: async () => {
          if (parkNextPoll) {
            parkNextPoll = false;
            await pollGate.wait();
          }
          return { ok: true, state: 'running' };
        },
      },
    );

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    // A is dispatched first and iterated first; B stays undispatched behind it.
    await h.bridge.receive(groupMsg('task-a', '任务 A', 'alice', 'room'));
    await h.bridge.tick();
    const keyA = messageKey(h.bridge, groupMsg('task-a', '任务 A', 'alice', 'room'));
    expect(h.bridge.state.tasks[keyA]).toMatchObject({ sessionId: 'sess-1' });
    await h.bridge.receive(groupMsg('task-b', '任务 B', 'alice', 'room'));
    const keyB = messageKey(h.bridge, groupMsg('task-b', '任务 B', 'alice', 'room'));
    expect(h.bridge.state.tasks[keyB].sessionId).toBeUndefined();

    // One tick sweep parks inside A's result poll while it holds the lane.
    parkNextPoll = true;
    const tickP = h.bridge.tick();
    await pollGate.waiting;

    // /stop for B lands off-lane mid-sweep and locally settles B; then the
    // talk permission for /stop is revoked before the queued lane job runs.
    const stopP = h.bridge.receive(groupMsg('stop-b', '@bot /stop', 'alice', 'room'));
    expect(h.bridge.state.tasks[keyB].result).toBe('任务已停止。');
    h.patchPolicy({ canTalkDaemonCommands: ['/status'] });

    pollGate.open();
    await Promise.all([tickP, stopP]);

    // The sweep must defer B's stop copy until the lane decides; the denied
    // /stop then rolls the local settlement back, so B never got a stop reply.
    expect(h.repliesFor('task-b')).toEqual([]);
    expect(h.bridge.state.tasks[keyB].result).toBeUndefined();
    expect(h.bridge.state.tasks[keyB].delivered).toBeFalsy();
    expect(h.repliesFor('stop-b')).toEqual(['此操作需要管理权限。']);

    // The next tick dispatches B normally instead of replaying the stop text.
    await h.bridge.tick();
    expect(h.trigger).toHaveBeenCalledTimes(2);
    expect(h.interrupt).toHaveBeenCalledTimes(0);
  });

  it('P2: a model send is delivered (not permanently rejected) when a pending /stop loses permission mid-dispatch', async () => {
    const sendsGate = gate();
    let armSends = false;
    const h = createBridgeHarness(
      {
        allowedUsers: ['owner'],
        canTalkDaemonCommands: ['/status', '/stop'],
        disableStreamingCard: true,
      },
      {
        sendsFn: async () => {
          if (armSends) {
            armSends = false;
            await sendsGate.wait();
          }
          return [{ id: 'send-1', kind: 'final', text: '模型最终答复' }];
        },
        settleSendFn: async () => true,
      },
    );

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    await h.bridge.receive(groupMsg('alice-task-send', '跑一个任务', 'alice', 'room'));

    // The single tick dispatches the turn and parks inside core.sends.
    armSends = true;
    const tickP = h.bridge.tick();
    await sendsGate.waiting;

    const stopP = h.bridge.receive(groupMsg('alice-stop-send', '@bot /stop', 'alice', 'room'));
    const taskKey = messageKey(h.bridge, groupMsg('alice-task-send', '跑一个任务', 'alice', 'room'));
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(true);
    // Revoke /stop before the gated send loop re-checks the stop.
    h.patchPolicy({ canTalkDaemonCommands: ['/status'] });
    sendsGate.open();
    await Promise.all([tickP, stopP]);

    // The pending stop must defer the permanent settlement rather than reject
    // the send while the lane has not decided.
    expect(h.bridge.state.tasks[taskKey].modelSends?.settled?.['send-1']?.state).toBeUndefined();
    expect(h.settleSend).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ outcome: expect.objectContaining({ status: 'rejected' }) }),
    );

    // After the lane denies and rolls the stop back, the next tick delivers it.
    await h.bridge.tick();
    const settled = h.bridge.state.tasks[taskKey].modelSends?.settled?.['send-1'];
    expect(settled?.state).toBe('delivered');
  });

  it('P2: a normally completed+d delivered task loses the stale stopRequested when its queued /stop is denied', async () => {
    const pollGate = gate();
    let polls = 0;
    const h = createBridgeHarness(
      {
        allowedUsers: ['owner'],
        canTalkDaemonCommands: ['/status', '/stop'],
        disableStreamingCard: true,
      },
      {
        resultFn: async () => {
          polls += 1;
          if (polls === 2) {
            await pollGate.wait();
          }
          return polls === 2
            ? { ok: true, state: 'completed', output: { content: 'DONE' } }
            : { ok: true, state: 'running' };
        },
      },
    );

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    const taskMsg = groupMsg('alice-task-done', '跑一个任务', 'alice', 'room');
    await h.bridge.receive(taskMsg);
    await h.bridge.tick(); // dispatch + first poll: running
    const taskKey = messageKey(h.bridge, taskMsg);
    expect(h.bridge.state.tasks[taskKey].delivered).toBeFalsy();

    const tickP = h.bridge.tick(); // second poll parks
    await pollGate.waiting;

    const stopP = h.bridge.receive(groupMsg('alice-stop-done', '@bot /stop', 'alice', 'room'));
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(true);
    h.patchPolicy({ canTalkDaemonCommands: ['/status'] });
    pollGate.open();
    await Promise.all([tickP, stopP]);

    const task = h.bridge.state.tasks[taskKey];
    expect(task.turnTerminalState).toBe('completed');
    expect(task.result).toBe('DONE');
    // The denied /stop must not leave the completed task flagged as stopped.
    expect(task.stopRequested).toBeFalsy();
    // Delivery was deferred while the stop was pending; rollback removed the
    // pending entry, so the next tick publishes the real DONE answer.
    expect(task.delivered).toBeFalsy();
    expect(h.repliesFor('alice-task-done')).not.toContain('DONE');
    await h.bridge.tick();
    expect(h.bridge.state.tasks[taskKey].delivered).toBe(true);
    expect(h.repliesFor('alice-task-done')).toContain('DONE');
  });

  it('P2: a media download aborted by a soon-to-be-denied /stop is re-admitted after rollback', async () => {
    const mediaDir = makeTempDir('wecom-media-recover-');
    const downloadStarted = gate();
    let downloadCalls = 0;
    const download = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      downloadCalls += 1;
      if (downloadCalls === 1) {
        downloadStarted.wait();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return new Response(encryptMedia(PNG_BYTES, AES_KEY));
    }) as unknown as typeof fetch;

    const h = createBridgeHarness(
      {
        allowedUsers: ['owner'],
        canTalkDaemonCommands: ['/status', '/stop'],
        disableStreamingCard: true,
      },
      { mediaDir, download },
    );

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    const mediaP = h.bridge.receive(groupMsg('alice-img-recover', '', 'alice', 'room', {
      attachments: [{ type: 'image', url: 'https://example.test/recover.png', aesKey: AES_KEY }],
    }));
    await downloadStarted.waiting;

    const stopP = h.bridge.receive(groupMsg('alice-stop-recover', '@bot /stop', 'alice', 'room'));
    // Revoke /stop before the queued lane job decides.
    h.patchPolicy({ canTalkDaemonCommands: ['/status'] });
    await mediaP;
    await stopP;

    // Rollback re-runs the media intake: the second download succeeds and a task exists.
    await vi.waitFor(() => expect(downloadCalls).toBeGreaterThanOrEqual(2), { timeout: 5000 });
    await vi.waitFor(
      () => expect(Object.values(h.bridge.state.tasks).some(t => !t.delivered || t.result !== undefined)).toBe(true),
      { timeout: 5000 },
    );
    expect(h.repliesFor('alice-stop-recover')).toEqual(['此操作需要管理权限。']);
  });

  it('R2: a pending stop never calls core.interrupt, even when permission is valid at the check and revoked only afterwards', async () => {
    const pollGate = gate();
    const laneGate = gate();
    let polls = 0;
    const h = createBridgeHarness(
      {
        allowedUsers: ['owner'],
        canTalkDaemonCommands: ['/status', '/stop'],
        disableStreamingCard: true,
      },
      {
        resultFn: async () => {
          polls += 1;
          if (polls === 2) {
            await pollGate.wait();
          }
          return { ok: true, state: 'running' };
        },
      },
    );

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    await h.bridge.receive(groupMsg('alice-task-r2int', '长任务', 'alice', 'room'));
    await h.bridge.tick(); // dispatch + first poll (running)
    const taskKey = messageKey(h.bridge, groupMsg('alice-task-r2int', '长任务', 'alice', 'room'));
    expect(h.bridge.state.tasks[taskKey]).toMatchObject({ sessionId: 'sess-1' });

    // Second tick parks inside the result poll while holding the lane.
    const tickP = h.bridge.tick();
    await pollGate.waiting;
    // A blocker sits between the tick and the queued /stop job so we can revoke
    // permission after the tick's side-effect check but before lane adjudication.
    const blockerP = h.bridge.enqueue(() => laneGate.wait());
    const stopP = h.bridge.receive(groupMsg('alice-stop-r2int', '@bot /stop', 'alice', 'room'));
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(true);

    pollGate.open(); // tick runs its post-poll stop check while permission still holds
    await laneGate.waiting; // blocker now holds the lane
    h.patchPolicy({ canTalkDaemonCommands: ['/status'] }); // revoke only now
    laneGate.open();
    await Promise.all([tickP, blockerP, stopP]);

    expect(h.repliesFor('alice-stop-r2int')).toEqual(['此操作需要管理权限。']);
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBeFalsy();
    // The speculative interrupt must not have fired; the denied lane never commits.
    expect(h.interrupt).toHaveBeenCalledTimes(0);
  });

  it('R2: a pending stop never permanently rejects a model send; late revocation defers delivery until rollback', async () => {
    const sendsGate = gate();
    const laneGate = gate();
    let firstSends = true;
    const h = createBridgeHarness(
      {
        allowedUsers: ['owner'],
        canTalkDaemonCommands: ['/status', '/stop'],
        disableStreamingCard: true,
      },
      {
        sendsFn: async () => {
          if (firstSends) {
            firstSends = false;
            await sendsGate.wait();
          }
          return [{ id: 'send-late-revoke', kind: 'final', text: '模型最终答复' }];
        },
        settleSendFn: async () => true,
      },
    );

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    await h.bridge.receive(groupMsg('alice-task-r2send', '跑任务', 'alice', 'room'));

    const tickP = h.bridge.tick(); // dispatches and parks inside core.sends
    await sendsGate.waiting;
    const blockerP = h.bridge.enqueue(() => laneGate.wait());
    const stopP = h.bridge.receive(groupMsg('alice-stop-r2send', '@bot /stop', 'alice', 'room'));
    const taskKey = messageKey(h.bridge, groupMsg('alice-task-r2send', '跑任务', 'alice', 'room'));
    expect(h.bridge.state.tasks[taskKey].stopRequested).toBe(true);

    sendsGate.open(); // send loop reaches the stop gate while permission still holds
    await laneGate.waiting;
    h.patchPolicy({ canTalkDaemonCommands: ['/status'] }); // revoke after the check
    laneGate.open();
    await Promise.all([tickP, blockerP, stopP]);

    expect(h.repliesFor('alice-stop-r2send')).toEqual(['此操作需要管理权限。']);
    // The send must not have been permanently settled as rejected.
    expect(h.bridge.state.tasks[taskKey].modelSends?.settled?.['send-late-revoke']?.state).toBeUndefined();

    // After rollback the next tick delivers the send normally.
    await h.bridge.tick();
    expect(h.bridge.state.tasks[taskKey].modelSends?.settled?.['send-late-revoke']?.state).toBe('delivered');
  });

  it('R3: a pending stop must not synthesize a peer interrupted terminal before lane adjudication', async () => {
    const peerGate = gate();
    const laneGate = gate();
    let firstPeerResult = true;
    const h = createBridgeHarness(
      {
        allowedUsers: ['owner'],
        canTalkDaemonCommands: ['/status', '/stop'],
        disableStreamingCard: true,
      },
    );

    await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
    const taskMsg = groupMsg('alice-task-peer', '转交任务', 'alice', 'room');
    await h.bridge.receive(taskMsg);
    await h.bridge.tick(); // dispatch the local turn first
    const taskKey = messageKey(h.bridge, taskMsg);
    const task = h.bridge.state.tasks[taskKey];
    task.peer = { id: 'peer-target', requestId: 'req-peer-1', sessionId: 'psess', triggerId: 'pturn' };

    vi.spyOn(h.bridge, 'peerAccepted').mockReturnValue(true);
    const sendPeer = vi.spyOn(h.bridge, 'sendPeer').mockImplementation(async () => {
      if (firstPeerResult) {
        firstPeerResult = false;
        await peerGate.wait();
      }
      return { ok: true, state: 'running' } as never;
    });

    // The tick parks inside the peer result RPC; the /stop fast path lands while
    // the peer still reports running and permission is valid.
    const tickP = h.bridge.tick();
    await peerGate.waiting;
    const blockerP = h.bridge.enqueue(() => laneGate.wait());
    const stopP = h.bridge.receive(groupMsg('alice-stop-peer', '@bot /stop', 'alice', 'room'));
    expect(h.bridge.pendingTaskStops.has(taskKey)).toBe(true);

    peerGate.open(); // peerCall returns the real running response while still pending
    await laneGate.waiting; // tick finished; blocker holds the lane
    h.patchPolicy({ canTalkDaemonCommands: ['/status'] }); // revoke only after the check
    laneGate.open();
    await Promise.all([tickP, blockerP, stopP]);

    expect(h.repliesFor('alice-stop-peer')).toEqual(['此操作需要管理权限。']);
    // No fabricated interrupted terminal was persisted, and no stop copy delivered.
    expect(task.result).toBeUndefined();
    expect(task.turnTerminalState).toBeUndefined();
    expect(h.repliesFor('alice-task-peer')).toEqual([]);

    // A later tick keeps polling the real peer response.
    await h.bridge.tick();
    expect(task.result).toBeUndefined();
    expect(sendPeer).toHaveBeenCalled();

    // Once the lane commits (stopRequested stays true and the pending entry is
    // removed), the peer result is rewritten to interrupted authoritatively.
    task.stopRequested = true;
    h.bridge.pendingTaskStops.delete(taskKey);
    const committed = await h.bridge.peerCall(task, 'result');
    expect(committed.state).toBe('interrupted');
  });
});
