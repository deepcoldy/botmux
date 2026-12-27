import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WecomBridge, type WecomBridgePolicy, type WecomCore } from '../src/im/wecom/gateway/bridge.js';
import { messageKey } from '../src/im/wecom/gateway/bridge/inbound.js';
import { blockWecomStateWrites } from './helpers/wecom-state-writes.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';
import type { NativeGatewayAskSnapshot } from '../src/core/native-gateway-contract.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'wecom-inbound-harden-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeGitRepo(parent: string, name: string): string {
  const repoDir = join(parent, name);
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return repoDir;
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

/** WeCom AES-256-CBC PKCS#7 (32-byte block) encryption helper for media fixtures. */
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

function messageDirs(bucket: string, messageId: string): string[] {
  if (!existsSync(bucket)) return [];
  return readdirSync(bucket).filter(name => name.startsWith(`wecom-${messageId}-`));
}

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

function dmMsg(
  messageId: string,
  text: string,
  userId = 'alice',
  extra?: Partial<WecomInboundMessage>,
): WecomInboundMessage {
  return {
    messageId,
    userId,
    conversationId: userId,
    chatType: 'single',
    text,
    attachments: [],
    replyContext: { requestId: `req-${messageId}` },
    ...extra,
  };
}

function topicMsg(
  messageId: string,
  text: string,
  userId = 'alice',
  topicId = 'topic-entry',
  postId = 'post-1',
  extra?: Partial<WecomInboundMessage>,
): WecomInboundMessage {
  return {
    messageId,
    userId,
    conversationId: topicId,
    chatType: 'topic',
    topicPostId: postId,
    text,
    attachments: [],
    replyContext: { requestId: `req-${messageId}`, topic: { topicId, postId } },
    ...extra,
  };
}

function readPersistedState(stateFile: string): Record<string, any> {
  return JSON.parse(readFileSync(stateFile, 'utf8'));
}

function createHarness(initialPolicy: WecomBridgePolicy, opts?: {
  stateFile?: string;
  mediaDir?: string;
  download?: typeof fetch;
  onGroupInput?: () => void;
  slashFn?: (sessionId: string, command: string) => Promise<void>;
  replyFn?: (msg: WecomInboundMessage, text: string, options?: { streamId?: string; finish?: boolean }) => Promise<void>;
  asksFn?: (sessionId: string, triggerId: string) => Promise<NativeGatewayAskSnapshot[]>;
  answerAskFn?: (sessionId: string, body: any) => Promise<{ outcome: string; answers?: string[][] }>;
  resultFn?: (sessionId: string, triggerId: string) => Promise<TriggerResponse>;
}) {
  const dir = makeTempDir();
  const stateFile = opts?.stateFile ?? join(dir, 'state.json');
  let policy: WecomBridgePolicy = { ...initialPolicy };
  const replies: Array<{ messageId: string; userId: string; text: string }> = [];
  const sends: Array<{ conversationId: string; text: string }> = [];
  const logs: string[] = [];
  let seq = 0;

  const transport = {
    reply: vi.fn(async (msg: WecomInboundMessage, text: string, options?: { streamId?: string; finish?: boolean }) => {
      replies.push({ messageId: msg.messageId, userId: msg.userId, text });
      if (opts?.replyFn) {
        await opts.replyFn(msg, text, options);
      }
    }),
    send: vi.fn(async (conversationId: string, text: string) => {
      sends.push({ conversationId, text });
    }),
  };

  const trigger = vi.fn(async (_request: TriggerRequest): Promise<TriggerResponse> => {
    seq += 1;
    return {
      ok: true,
      triggerId: `turn-${seq}`,
      target: { kind: 'turn', sessionId: `sess-${seq}` },
    };
  });
  const result = vi.fn(opts?.resultFn ?? (async (): Promise<TriggerResponse> => ({
    ok: true,
    state: 'running',
  })));
  const interrupt = vi.fn(async () => {});
  const slash = opts?.slashFn ? vi.fn(opts.slashFn) : undefined;
  const asks = opts?.asksFn ? vi.fn(opts.asksFn) : undefined;
  const answerAsk = opts?.answerAskFn ? vi.fn(opts.answerAskFn) : undefined;

  const core: WecomCore = {
    trigger,
    result,
    interrupt,
    ...(slash ? { slash } : {}),
    ...(asks ? { asks } : {}),
    ...(answerAsk ? { answerAsk } : {}),
  };

  const bridge = new WecomBridge({
    botId: 'bot-harden',
    stateFile,
    allowedUsers: policy.allowedUsers,
    policy: () => policy,
    transport,
    core,
    log: line => logs.push(line),
    ...(opts?.onGroupInput ? { onGroupInput: opts.onGroupInput } : {}),
    ...(opts?.mediaDir && opts?.download ? { media: { dir: opts.mediaDir, download: opts.download } } : {}),
  });
  bridge.localPeerIds = () => [];

  return {
    dir,
    stateFile,
    bridge,
    transport,
    core,
    trigger,
    result,
    interrupt,
    slash,
    asks,
    answerAsk,
    replies,
    sends,
    logs,
    setPolicy: (next: WecomBridgePolicy) => { policy = { ...next }; },
    patchPolicy: (patch: Partial<WecomBridgePolicy>) => { policy = { ...policy, ...patch }; },
    repliesFor: (messageId: string) => replies.filter(r => r.messageId === messageId).map(r => r.text),
  };
}

describe('WeCom inbound bridge hardening', () => {
  describe('1. Fast-path /stop rollback atomicity & no silent elevation', () => {
    it('rolls back mention stopKey and peerReceipts when stopBesideTheLane first save() fails', async () => {
      const h = createHarness({ allowedUsers: ['alice'], disableStreamingCard: true });
      h.bridge.mentionAdmissions.set('peer-req-1', {
        userId: 'alice',
        chatType: 'group',
        conversationId: 'room',
        receipt: { hash: 'h-1', sourceId: 'peer-bot', sourceUser: 'alice' },
      });

      const unblock = blockWecomStateWrites(h.stateFile);
      try {
        expect(() => h.bridge.receive(groupMsg('stop-save-fail-1', '@bot /stop', 'alice', 'room'))).toThrow();
      } finally {
        unblock();
      }

      expect(h.bridge.poisoned).toBe(true);
      expect(h.bridge.mentionAdmissions.get('peer-req-1')?.stopKey).toBeUndefined();
      expect(h.bridge.state.native?.peerReceipts?.['peer-req-1']).toBeUndefined();
      expect(h.bridge.stopCancelledMentions.size).toBe(0);
      expect(h.bridge.pendingStopMarks.size).toBe(0);
    });

    it('rolls back task.stopRequested, local terminal settlement, and admission.stopKey when stopBesideTheLane task save() fails (no silent elevation)', async () => {
      const mediaDir = makeTempDir('wecom-media-savefail-');
      const dlGate = gate();
      const download = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        void dlGate.wait().then(() => resolve(new Response(encryptMedia(PNG_BYTES, AES_KEY))));
      })) as unknown as typeof fetch;

      const h = createHarness(
        { allowedUsers: ['alice'], disableStreamingCard: true },
        { mediaDir, download },
      );

      // Admit an undispatched task for alice.
      const taskMsg = groupMsg('alice-undispatched', '待派发任务', 'alice', 'room');
      await h.bridge.receive(taskMsg);
      const taskKey = messageKey(h.bridge, taskMsg);
      const task = h.bridge.state.tasks[taskKey];
      expect(task).toBeDefined();
      expect(task.sessionId).toBeUndefined();

      // Also park an in-flight media admission for alice.
      const mediaP = h.bridge.receive(groupMsg('alice-img', '', 'alice', 'room', {
        attachments: [{ type: 'image', url: 'https://example.test/img.png', aesKey: AES_KEY }],
      }));
      await dlGate.waiting;
      const inflightAdmission = [...h.bridge.mediaAdmissions][0];
      expect(inflightAdmission).toBeDefined();

      // Force the task save() inside stopBesideTheLane to fail.
      const unblock = blockWecomStateWrites(h.stateFile);
      try {
        expect(() => h.bridge.receive(groupMsg('stop-save-fail-2', '@bot /stop', 'alice', 'room'))).toThrow();
      } finally {
        unblock();
      }

      // Neither silent elevation nor dirty local terminal settlement may remain.
      expect(task.stopRequested).toBe(false);
      expect(h.bridge.isTaskStopAuthoritative(task)).toBe(false);
      expect(task.result).toBeUndefined();
      expect(task.turnTerminalState).toBeUndefined();
      expect(task.completedAt).toBeUndefined();
      expect(task.terminalSeq).toBeUndefined();
      expect(inflightAdmission.stopKey).toBeUndefined();
      expect(h.bridge.pendingTaskStops.size).toBe(0);
      expect(h.bridge.pendingStopMarks.size).toBe(0);

      await mediaP.catch(() => {});
    });

    it('rolls back speculative /stop in memory without silent elevation when bridge halts before lane runs', async () => {
      const h = createHarness({
        allowedUsers: ['owner'],
        canTalkDaemonCommands: ['/status', '/stop'],
        disableStreamingCard: true,
      });

      await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
      const taskMsg = groupMsg('alice-task-halt', '未派发任务', 'alice', 'room');
      await h.bridge.receive(taskMsg);
      const taskKey = messageKey(h.bridge, taskMsg);
      const task = h.bridge.state.tasks[taskKey];

      h.bridge.mentionAdmissions.set('peer-halt', {
        userId: 'alice',
        chatType: 'group',
        conversationId: 'room',
        receipt: { hash: 'h-halt', sourceId: 'peer', sourceUser: 'alice' },
      });

      const laneGate = gate();
      const blocker = h.bridge.enqueue(() => laneGate.wait());
      await laneGate.waiting;

      const stopP = h.bridge.receive(groupMsg('stop-halt', '@bot /stop', 'alice', 'room'));
      expect(task.stopRequested).toBe(true);
      expect(h.bridge.isTaskStopPending(task)).toBe(true);
      expect(h.bridge.isTaskStopAuthoritative(task)).toBe(false);

      // Halt before the lane dequeues /stop; disk snapshot keeps pre-halt state,
      // while in-memory state must NOT silently promote speculative stop to authoritative.
      h.bridge.halt();
      laneGate.open();
      await Promise.all([blocker, stopP]);

      expect(task.stopRequested).toBe(false);
      expect(h.bridge.isTaskStopAuthoritative(task)).toBe(false);
      expect(task.result).toBeUndefined();
      expect(task.turnTerminalState).toBeUndefined();
      expect(h.bridge.mentionAdmissions.get('peer-halt')?.stopKey).toBeUndefined();
      expect(h.bridge.state.native?.peerReceipts?.['peer-halt']).toBeUndefined();
      expect(h.bridge.pendingStopMarks.size).toBe(0);
      expect(h.bridge.pendingTaskStops.size).toBe(0);
      // Crash-restart snapshot on disk is preserved (halted rollback does not overwrite disk).
      expect(readPersistedState(h.stateFile).native.peerReceipts['peer-halt']).toMatchObject({
        status: 'cancelled',
        operation: 'mention',
      });
    });

    it('rolls back speculative /stop both in memory and on disk when lane throws before authorization', async () => {
      let failGroupInput = false;
      const h = createHarness(
        {
          allowedUsers: ['owner'],
          canTalkDaemonCommands: ['/status', '/stop'],
          disableStreamingCard: true,
        },
        {
          onGroupInput: () => {
            if (failGroupInput) {
              throw new Error('simulated onGroupInput failure');
            }
          },
        },
      );

      await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
      const taskMsg = groupMsg('alice-task-throw', '排队任务', 'alice', 'room');
      await h.bridge.receive(taskMsg);
      const taskKey = messageKey(h.bridge, taskMsg);
      const task = h.bridge.state.tasks[taskKey];

      const laneGate = gate();
      const blocker = h.bridge.enqueue(() => laneGate.wait());
      await laneGate.waiting;

      const stopP = h.bridge.receive(groupMsg('stop-throw', '@bot /stop', 'alice', 'room'));
      expect(task.stopRequested).toBe(true);
      expect(task.result).toBe('任务已停止。');

      failGroupInput = true;
      laneGate.open();
      await blocker;
      await expect(stopP).rejects.toThrow('simulated onGroupInput failure');

      // Speculative /stop was never authorized: rolled back in memory AND on disk.
      expect(task.stopRequested).toBe(false);
      expect(h.bridge.isTaskStopAuthoritative(task)).toBe(false);
      expect(task.result).toBeUndefined();
      expect(task.turnTerminalState).toBeUndefined();
      expect(readPersistedState(h.stateFile).tasks[taskKey].stopRequested).toBe(false);
      expect(readPersistedState(h.stateFile).tasks[taskKey].result).toBeUndefined();
      expect(h.bridge.pendingStopMarks.size).toBe(0);
      expect(h.bridge.pendingTaskStops.size).toBe(0);

      // Next tick dispatches the task normally.
      await h.bridge.tick();
      expect(h.trigger).toHaveBeenCalledTimes(1);
    });

    it('wecomAskText ignores un-adjudicated speculative /stop and persists seen on disk when handled', async () => {
      const answerCalls: unknown[] = [];
      const h = createHarness(
        {
          allowedUsers: ['owner'],
          canTalkDaemonCommands: ['/status', '/stop'],
          disableStreamingCard: true,
        },
        {
          asksFn: async () => [],
          answerAskFn: async (_sid, body) => {
            answerCalls.push(body);
            return { outcome: 'accepted', answers: [['yes']] };
          },
        },
      );

      await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
      const taskMsg = groupMsg('alice-ask-task', '提问任务', 'alice', 'room');
      await h.bridge.receive(taskMsg);
      await h.bridge.tick();
      const taskKey = messageKey(h.bridge, taskMsg);
      const task = h.bridge.state.tasks[taskKey];

      // Register a sent ask receipt matching the running task.
      h.bridge.state.nativeAsks = {
        ask_receipt_1: {
          snapshot: {
            origin: { sessionId: task.sessionId!, turnId: task.triggerId! },
            ask: {
              askId: 'ask-1',
              nonce: 'nonce-1',
              questions: [{ prompt: 'Continue?', options: [{ key: 'yes', label: 'Yes' }] }],
            },
          },
          conversationId: 'room',
          recipient: 'room',
          requester: 'alice',
          chatType: 'group',
          status: 'sent',
          eventIds: {},
        },
      };
      h.bridge.save();

      // Hold the lane so /ask is queued ahead of a speculative /stop that will be denied.
      const laneGate = gate();
      const blocker = h.bridge.enqueue(() => laneGate.wait());
      await laneGate.waiting;

      const askMsg = groupMsg('alice-ask-reply', '/ask ask-1 yes', 'alice', 'room');
      const askP = h.bridge.receive(askMsg);
      const stopP = h.bridge.receive(groupMsg('alice-spec-stop', '@bot /stop', 'alice', 'room'));
      expect(task.stopRequested).toBe(true);
      expect(h.bridge.isTaskStopPending(task)).toBe(true);

      // Revoke /stop before lane runs.
      h.patchPolicy({ canTalkDaemonCommands: ['/status'] });
      laneGate.open();
      await Promise.all([blocker, askP, stopP]);

      // /ask must NOT be falsely rejected as stale by the speculative /stop.
      expect(answerCalls).toHaveLength(1);
      expect(h.repliesFor('alice-ask-reply')).toEqual([]);
      expect(h.repliesFor('alice-spec-stop')).toEqual(['此操作需要管理权限。']);
      // And /ask's seen marker was persisted to disk.
      const askKey = messageKey(h.bridge, askMsg);
      expect(readPersistedState(h.stateFile).seen[askKey]).toBeTypeOf('number');
    });
  });

  describe('2. Policy snapshot consistency across serial queue and async turnRepository', () => {
    it('refuses cross-user carry-over when sessionMode switches from shared chat to per-user while queued', async () => {
      const h = createHarness({
        allowedUsers: ['alice', 'bob'],
        sessionMode: { regularGroupReplyMode: 'chat' },
        disableStreamingCard: true,
      });

      // alice starts an active task on the shared group route.
      await h.bridge.receive(groupMsg('alice-shared', 'alice 正在跑的任务', 'alice', 'room'));
      await h.bridge.tick();
      expect(h.trigger).toHaveBeenCalledTimes(1);

      // Block the lane and enqueue bob's message while policy is still 'chat'.
      const laneGate = gate();
      const blocker = h.bridge.enqueue(() => laneGate.wait());
      await laneGate.waiting;

      const bobP = h.bridge.receive(groupMsg('bob-queued', 'bob 的消息', 'bob', 'room'));

      // Admin switches regularGroupReplyMode from 'chat' to 'user' before bob dequeues.
      h.patchPolicy({ sessionMode: { regularGroupReplyMode: 'user' } });

      laneGate.open();
      await Promise.all([blocker, bobP]);
      await h.bridge.tick();

      // Must fail closed with busy rather than steering bob into alice's active route.
      expect(h.repliesFor('bob-queued')).toEqual(['当前任务仍在处理，请等待结果，或使用 /stop。']);
      expect(h.trigger).toHaveBeenCalledTimes(1);
    });

    it('refuses carry-over into an old epoch route when sessionModeEpoch bumps while queued', async () => {
      const h = createHarness({
        allowedUsers: ['alice', 'bob'],
        sessionMode: { regularGroupReplyMode: 'chat' },
        sessionModeEpoch: 1,
        disableStreamingCard: true,
      });

      await h.bridge.receive(groupMsg('alice-e1', 'epoch 1 任务', 'alice', 'room'));
      await h.bridge.tick();
      expect(h.trigger).toHaveBeenCalledTimes(1);

      const laneGate = gate();
      const blocker = h.bridge.enqueue(() => laneGate.wait());
      await laneGate.waiting;

      const bobP = h.bridge.receive(groupMsg('bob-e1-queued', '排队消息', 'bob', 'room'));
      h.patchPolicy({ sessionModeEpoch: 2 });

      laneGate.open();
      await Promise.all([blocker, bobP]);
      await h.bridge.tick();

      expect(h.repliesFor('bob-e1-queued')).toEqual(['当前任务仍在处理，请等待结果，或使用 /stop。']);
      expect(h.trigger).toHaveBeenCalledTimes(1);
    });

    it('blocks queued syntheticWorker and disables topic routing when topicAgent is turned off before dequeue', async () => {
      const h = createHarness({
        allowedUsers: ['alice'],
        topicAgent: { enabled: true, entryTopicIds: ['topic-entry'] },
        disableStreamingCard: true,
      });

      const laneGate = gate();
      const blocker = h.bridge.enqueue(() => laneGate.wait());
      await laneGate.waiting;

      const synthMsg = topicMsg('topic-worker:topic-entry:post-synth', '执行子任务', 'alice', 'topic-entry', 'post-synth', {
        syntheticWorker: true,
      });
      const normalTopicMsg = topicMsg('topic-normal-1', '新工单需求', 'alice', 'topic-entry', 'post-normal');

      const synthP = h.bridge.receive(synthMsg);
      const normalP = h.bridge.receive(normalTopicMsg);

      // Disable topicAgent while both messages wait in the lane.
      h.patchPolicy({ topicAgent: { enabled: false, entryTopicIds: ['topic-entry'] } });

      laneGate.open();
      await Promise.all([blocker, synthP, normalP]);

      // Synthetic worker must not be admitted.
      const synthKey = messageKey(h.bridge, synthMsg);
      expect(h.bridge.state.tasks[synthKey]).toBeUndefined();
      expect(h.logs.some(line => line.includes('跳过 synthetic worker'))).toBe(true);

      // Normal topic message admitted without topicAgent ticket mutation or topicContext.
      const normalKey = messageKey(h.bridge, normalTopicMsg);
      expect(h.bridge.state.tasks[normalKey]).toBeDefined();
      expect(h.bridge.state.tasks[normalKey].topicContext).toBeUndefined();
      expect(h.bridge.state.topicTickets?.['topic-entry']).toBeUndefined();
    });

    it('re-validates repository selection and discards attachments when workingDirectory changes during async turnRepository', async () => {
      const workspaceA = makeTempDir('wecom-ws-a-');
      const workspaceB = makeTempDir('wecom-ws-b-');
      const repoA = makeFakeGitRepo(workspaceA, 'repo-a');
      const mediaDir = makeTempDir('wecom-media-repo-');
      const download = vi.fn(async () => new Response(encryptMedia(PNG_BYTES, AES_KEY))) as unknown as typeof fetch;

      const h = createHarness(
        {
          allowedUsers: ['alice'],
          workingDirectory: workspaceA,
          botToBotSameDir: true,
          disableStreamingCard: true,
        },
        { mediaDir, download },
      );

      const peerGate = gate();
      h.bridge.localPeerIds = () => ['peer-dir'];
      h.bridge.peerAccepted = () => true;
      h.bridge.sendPeer = vi.fn(async () => {
        await peerGate.wait();
        return { ok: true, directory: repoA };
      });

      const imgMsg = groupMsg('alice-peer-repo', '看看这个仓库', 'alice', 'room', {
        attachments: [{ type: 'image', url: 'https://example.test/repo.png', aesKey: AES_KEY }],
      });
      const receiveP = h.bridge.receive(imgMsg);
      await peerGate.waiting;

      // Attachment has already been downloaded before turnRepository completes.
      expect(messageDirs(mediaDir, 'alice-peer-repo')).toHaveLength(1);

      // Admin changes workingDirectory to workspaceB (repoA is now outside allowed root).
      h.patchPolicy({ workingDirectory: workspaceB });
      peerGate.open();
      await receiveP;

      const taskKey = messageKey(h.bridge, imgMsg);
      expect(h.bridge.state.tasks[taskKey]).toBeUndefined();
      expect(h.bridge.state.native?.selectedRepos[h.bridge.routeForMessage(imgMsg)]).toBeUndefined();
      expect(h.repliesFor('alice-peer-repo')).toEqual(['选仓配置已变化，请重新使用 /repo 选择仓库。']);
      // Downloaded attachment must be cleaned up on refusal.
      expect(messageDirs(mediaDir, 'alice-peer-repo')).toEqual([]);
    });

    it('applies currentPolicy (senderTag, model, replyCardMode, workingDirectory) and syntheticWorker scope after async turnRepository', async () => {
      const workspaceA = makeTempDir('wecom-ws-cur-a-');
      const workspaceB = makeTempDir('wecom-ws-cur-b-');

      // Subcase A: normal message picks up updated currentPolicy fields after turnRepository awaits.
      {
        const h = createHarness({
          allowedUsers: ['alice'],
          workingDirectory: workspaceA,
          model: 'model-old',
          senderTag: true,
          replyCardMode: 'stream',
          disableStreamingCard: false,
          botToBotSameDir: true,
        });

        const peerGate = gate();
        h.bridge.localPeerIds = () => ['peer-slow'];
        h.bridge.peerAccepted = () => true;
        h.bridge.sendPeer = vi.fn(async () => {
          await peerGate.wait();
          return { ok: true };
        });

        const msg = dmMsg('alice-cur-policy', '执行最新策略', 'alice');
        const receiveP = h.bridge.receive(msg);
        await peerGate.waiting;

        h.patchPolicy({
          workingDirectory: workspaceB,
          model: 'model-new',
          senderTag: false,
          replyCardMode: 'final-only',
        });
        peerGate.open();
        await receiveP;

        const key = messageKey(h.bridge, msg);
        const task = h.bridge.state.tasks[key];
        expect(task).toBeDefined();
        expect(task.model).toBe('model-new');
        expect(task.workingDirectory).toBe(workspaceB);
        expect(task.admissionNotice).toBe('none');
        expect(task.request.envelope.rawText).toBe('执行最新策略');
      }

      // Subcase B: syntheticWorker is rejected if topicAgent turns off during async turnRepository.
      {
        const h = createHarness({
          allowedUsers: ['alice'],
          workingDirectory: workspaceA,
          botToBotSameDir: true,
          topicAgent: { enabled: true, entryTopicIds: ['topic-entry'] },
          disableStreamingCard: true,
        });
        const peerGate = gate();
        h.bridge.localPeerIds = () => ['peer-slow'];
        h.bridge.peerAccepted = () => true;
        h.bridge.sendPeer = vi.fn(async () => {
          await peerGate.wait();
          return { ok: true };
        });

        const synthMsg = topicMsg('topic-worker:topic-entry:post-w2', '子任务 brief', 'alice', 'topic-entry', 'post-w2', {
          syntheticWorker: true,
        });
        const receiveP = h.bridge.receive(synthMsg);
        await peerGate.waiting;

        h.patchPolicy({ topicAgent: { enabled: false, entryTopicIds: ['topic-entry'] } });
        peerGate.open();
        await receiveP;

        const key = messageKey(h.bridge, synthMsg);
        expect(h.bridge.state.tasks[key]).toBeUndefined();
        expect(h.bridge.topicRouteRollback).toBeUndefined();
        expect(h.logs.some(line => line.includes('跳过 synthetic worker'))).toBe(true);
      }
    });
  });

  describe('3. mediaAdmissions lifecycle tightening & At-Most-Once anti-replay', () => {
    it('does not replay passthroughCommand (/compact) with quoted media when a mid-execution /stop is later denied', async () => {
      const mediaDir = makeTempDir('wecom-media-slash-1-');
      const download = vi.fn(async () => new Response(encryptMedia(PNG_BYTES, AES_KEY))) as unknown as typeof fetch;
      const slashGate = gate();
      const h = createHarness(
        {
          allowedUsers: ['owner'],
          canTalkDaemonCommands: ['/status'],
          customPassthroughCommands: ['/compact'],
          disableStreamingCard: true,
        },
        {
          mediaDir,
          download,
          slashFn: async () => {
            await slashGate.wait();
          },
        },
      );

      // Open group for talk and grant alice personal operate so she can run /compact and fast-path /stop.
      await h.bridge.receive(groupMsg('open-room', '/grant', 'owner', 'room'));
      await h.bridge.receive(groupMsg('grant-alice-op', '/grant alice operate', 'owner', 'room'));
      const route = h.bridge.routeForMessage(groupMsg('seed', 'hi', 'alice', 'room'));
      h.bridge.state.routes[route] = 'sess-idle-1';
      h.bridge.save();

      const compactMsg = groupMsg('alice-compact', '@bot /compact', 'alice', 'room', {
        quote: {
          type: 'image',
          text: '',
          attachments: [{ type: 'image', url: 'https://example.test/quoted.png', aesKey: AES_KEY }],
        },
      });
      const compactP = h.bridge.receive(compactMsg);
      await slashGate.waiting;

      // Once passthroughCommand starts, mediaAdmissions must no longer expose this command.
      expect(h.bridge.mediaAdmissions.size).toBe(0);

      // /stop arrives while core.slash is in flight, then alice's operate grant is downgraded
      // to group talk (which lacks /stop in canTalkDaemonCommands) before the /stop lane job runs.
      const stopP = h.bridge.receive(groupMsg('alice-stop-compact', '@bot /stop', 'alice', 'room'));
      for (const grant of Object.values(h.bridge.state.native!.grants)) {
        if (grant.userId === 'alice') {
          grant.revoked = true;
          grant.revision += 1;
        }
      }

      slashGate.open();
      await Promise.all([compactP, stopP]);
      // Drain the lane so any erroneous re-enqueue would have executed.
      await h.bridge.enqueue(async () => {});

      expect(h.slash).toHaveBeenCalledTimes(1);
      expect(h.repliesFor('alice-compact')).toEqual(['已提交 CLI 命令。']);
      expect(h.repliesFor('alice-stop-compact')).toEqual(['此操作需要管理权限。']);
      const compactKey = messageKey(h.bridge, { ...compactMsg, text: '/compact' });
      expect(h.bridge.state.seen[compactKey]).toBeTypeOf('number');
    });

    it('does not replay queued passthroughCommand (/compact) with quoted media even when /stop stamped admission.stopKey before dequeue', async () => {
      const mediaDir = makeTempDir('wecom-media-slash-2-');
      const download = vi.fn(async () => new Response(encryptMedia(PNG_BYTES, AES_KEY))) as unknown as typeof fetch;
      const slashGate = gate();
      const h = createHarness(
        {
          allowedUsers: ['owner'],
          canTalkDaemonCommands: ['/status'],
          customPassthroughCommands: ['/compact'],
          disableStreamingCard: true,
        },
        {
          mediaDir,
          download,
          slashFn: async () => {
            await slashGate.wait();
          },
        },
      );

      await h.bridge.receive(groupMsg('open-room', '/grant', 'owner', 'room'));
      await h.bridge.receive(groupMsg('grant-alice-op', '/grant alice operate', 'owner', 'room'));
      const route = h.bridge.routeForMessage(groupMsg('seed', 'hi', 'alice', 'room'));
      h.bridge.state.routes[route] = 'sess-idle-2';
      h.bridge.save();

      // Hold the lane so BOTH /compact (with quoted media) and /stop are queued before dequeue.
      const laneGate = gate();
      const blocker = h.bridge.enqueue(() => laneGate.wait());
      await laneGate.waiting;

      const compactMsg = groupMsg('alice-queued-compact', '@bot /compact', 'alice', 'room', {
        quote: {
          type: 'image',
          text: '',
          attachments: [{ type: 'image', url: 'https://example.test/quoted2.png', aesKey: AES_KEY }],
        },
      });
      const compactP = h.bridge.receive(compactMsg);
      // Fast-path /stop stamps the queued admission BEFORE /compact even dequeues.
      const stopP = h.bridge.receive(groupMsg('alice-queued-stop', '@bot /stop', 'alice', 'room'));

      laneGate.open();
      await blocker;
      // /compact dequeues and enters core.slash while alice still has operate.
      await slashGate.waiting;

      // Revoke alice's operate grant so /stop is denied on the lane (downgraded to group talk).
      for (const grant of Object.values(h.bridge.state.native!.grants)) {
        if (grant.userId === 'alice') {
          grant.revoked = true;
          grant.revision += 1;
        }
      }
      slashGate.open();
      await Promise.all([compactP, stopP]);
      await h.bridge.enqueue(async () => {});

      // /compact ran once and must NOT have its seen marker deleted or be replayed by rollbackFastPathStop.
      expect(h.slash).toHaveBeenCalledTimes(1);
      expect(h.repliesFor('alice-queued-compact')).toEqual(['已提交 CLI 命令。']);
      expect(h.repliesFor('alice-queued-stop')).toEqual(['此操作需要管理权限。']);
      const compactKey = messageKey(h.bridge, { ...compactMsg, text: '/compact' });
      expect(h.bridge.state.seen[compactKey]).toBeTypeOf('number');
    });

    it('does not replay INBOUND_COMMANDS (/status) with quoted media when /stop arrives during reply and is later denied', async () => {
      const mediaDir = makeTempDir('wecom-media-status-');
      const download = vi.fn(async () => new Response(encryptMedia(PNG_BYTES, AES_KEY))) as unknown as typeof fetch;
      const replyGate = gate();
      const h = createHarness(
        {
          allowedUsers: ['owner'],
          canTalkDaemonCommands: ['/status', '/stop'],
          disableStreamingCard: true,
        },
        {
          mediaDir,
          download,
          replyFn: async msg => {
            if (msg.messageId === 'alice-status-quoted') {
              await replyGate.wait();
            }
          },
        },
      );

      await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));

      const statusMsg = groupMsg('alice-status-quoted', '@bot /status', 'alice', 'room', {
        quote: {
          type: 'image',
          text: '',
          attachments: [{ type: 'image', url: 'https://example.test/quoted3.png', aesKey: AES_KEY }],
        },
      });
      const statusP = h.bridge.receive(statusMsg);
      await replyGate.waiting;

      expect(h.bridge.mediaAdmissions.size).toBe(0);
      const stopP = h.bridge.receive(groupMsg('alice-stop-status', '@bot /stop', 'alice', 'room'));
      h.patchPolicy({ canTalkDaemonCommands: ['/status'] });

      replyGate.open();
      await Promise.all([statusP, stopP]);
      await h.bridge.enqueue(async () => {});

      expect(h.repliesFor('alice-status-quoted')).toEqual(['当前没有运行中的任务。']);
      expect(h.repliesFor('alice-stop-status')).toEqual(['此操作需要管理权限。']);
    });

    it('preserves rollback re-admission for a genuine media download aborted by a denied /stop', async () => {
      const mediaDir = makeTempDir('wecom-media-compat-');
      const dlGate = gate();
      let calls = 0;
      const download = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        calls += 1;
        if (calls === 1) {
          void dlGate.wait();
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
          });
        }
        return new Response(encryptMedia(PNG_BYTES, AES_KEY));
      }) as unknown as typeof fetch;

      const h = createHarness(
        {
          allowedUsers: ['owner'],
          canTalkDaemonCommands: ['/status', '/stop'],
          disableStreamingCard: true,
        },
        { mediaDir, download },
      );

      await h.bridge.receive(groupMsg('grant-alice', '/grant alice talk', 'owner', 'room'));
      const imgMsg = groupMsg('alice-real-media', '', 'alice', 'room', {
        attachments: [{ type: 'image', url: 'https://example.test/real.png', aesKey: AES_KEY }],
      });
      const imgP = h.bridge.receive(imgMsg);
      await dlGate.waiting;

      const stopP = h.bridge.receive(groupMsg('alice-stop-real', '@bot /stop', 'alice', 'room'));
      h.patchPolicy({ canTalkDaemonCommands: ['/status'] });
      await Promise.all([imgP, stopP]);

      await vi.waitFor(() => expect(calls).toBe(2), { timeout: 5000 });
      const imgKey = messageKey(h.bridge, imgMsg);
      await vi.waitFor(() => expect(h.bridge.state.tasks[imgKey]).toBeDefined(), { timeout: 5000 });
      expect(h.repliesFor('alice-stop-real')).toEqual(['此操作需要管理权限。']);
    });
  });

  describe('4. topicRouteRollback transaction boundary & orphan attachment cleanup', () => {
    it('rolls back topic ticket and deletes attachments when a topic media message is cancelled by /stop during turnRepository, without wiping later tickets on subsequent DM /status', async () => {
      const mediaDir = makeTempDir('wecom-topic-stop-');
      const download = vi.fn(async () => new Response(encryptMedia(PNG_BYTES, AES_KEY))) as unknown as typeof fetch;
      const h = createHarness(
        {
          allowedUsers: ['alice'],
          topicAgent: { enabled: true, entryTopicIds: ['topic-entry'] },
          botToBotSameDir: true,
          disableStreamingCard: true,
        },
        { mediaDir, download },
      );

      const peerGate = gate();
      let parkPeer = true;
      h.bridge.localPeerIds = () => ['peer-1'];
      h.bridge.peerAccepted = () => true;
      h.bridge.sendPeer = vi.fn(async () => {
        if (parkPeer) {
          parkPeer = false;
          await peerGate.wait();
        }
        return { ok: true };
      });

      // Topic post with attachment enters admitTask and parks in turnRepository.
      const topicMedia = topicMsg('topic-img-cancel', '排查线上告警', 'alice', 'topic-entry', 'post-cancelled', {
        attachments: [{ type: 'image', url: 'https://example.test/alert.png', aesKey: AES_KEY }],
      });
      const topicP = h.bridge.receive(topicMedia);
      await peerGate.waiting;

      // Ticket was tentatively created in memory and attachment downloaded on disk.
      expect(h.bridge.state.topicTickets?.['topic-entry']).toHaveLength(1);
      expect(messageDirs(mediaDir, 'topic-img-cancel')).toHaveLength(1);

      // User sends /stop in the same topic while turnRepository is waiting.
      const stopP = h.bridge.receive(topicMsg('topic-stop-1', '/stop', 'alice', 'topic-entry', 'post-cancelled'));
      peerGate.open();
      await Promise.all([topicP, stopP]);

      // Ghost ticket rolled back immediately, rollback snapshot cleared, attachment deleted.
      expect(h.bridge.state.topicTickets?.['topic-entry'] ?? []).toEqual([]);
      expect(h.bridge.topicRouteRollback).toBeUndefined();
      expect(messageDirs(mediaDir, 'topic-img-cancel')).toEqual([]);
      expect(h.repliesFor('topic-stop-1')).toEqual(['已停止该消息的处理。']);

      // A subsequent normal topic post creates a legitimate ticket.
      await h.bridge.receive(topicMsg('topic-good-1', '正常新工单', 'alice', 'topic-entry', 'post-good'));
      expect(h.bridge.state.topicTickets?.['topic-entry']).toHaveLength(1);
      expect(h.bridge.state.topicTickets?.['topic-entry']?.[0].postId).toBe('post-good');

      // An unrelated DM /status triggers saveThenReply -> rollbackTopicRoute; it must NOT wipe out post-good!
      await h.bridge.receive(dmMsg('dm-status-1', '/status', 'alice'));
      expect(h.bridge.state.topicTickets?.['topic-entry']).toHaveLength(1);
      expect(h.bridge.state.topicTickets?.['topic-entry']?.[0].postId).toBe('post-good');
      expect(readPersistedState(h.stateFile).topicTickets['topic-entry']).toHaveLength(1);
    });

    it('rolls back topicRouteRollback and deletes orphan attachments when admitTask throws (e.g., save failure)', async () => {
      const mediaDir = makeTempDir('wecom-topic-throw-');
      const download = vi.fn(async () => new Response(encryptMedia(PNG_BYTES, AES_KEY))) as unknown as typeof fetch;
      const h = createHarness(
        {
          allowedUsers: ['alice'],
          topicAgent: { enabled: true, entryTopicIds: ['topic-entry'] },
          botToBotSameDir: true,
          disableStreamingCard: true,
        },
        { mediaDir, download },
      );

      // Seed one healthy pre-existing ticket so we verify rollback restores it rather than losing it.
      await h.bridge.receive(topicMsg('topic-existing', '既有工单', 'alice', 'topic-entry', 'post-existing'));
      expect(h.bridge.state.topicTickets?.['topic-entry']).toHaveLength(1);

      const peerGate = gate();
      h.bridge.localPeerIds = () => ['peer-1'];
      h.bridge.peerAccepted = () => true;
      h.bridge.sendPeer = vi.fn(async () => {
        await peerGate.wait();
        return { ok: true };
      });

      const failingMsg = topicMsg('topic-img-throw', '触发保存失败的新帖', 'alice', 'topic-entry', 'post-fail', {
        attachments: [{ type: 'image', url: 'https://example.test/fail.png', aesKey: AES_KEY }],
      });
      const failP = h.bridge.receive(failingMsg);
      await peerGate.waiting;
      expect(messageDirs(mediaDir, 'topic-img-throw')).toHaveLength(1);

      // Block disk writes right before admitTask calls this.save().
      const unblock = blockWecomStateWrites(h.stateFile);
      try {
        peerGate.open();
        await expect(failP).rejects.toThrow();
      } finally {
        unblock();
      }

      // Orphan attachment cleaned up on disk, ghost ticket rolled back, snapshot cleared.
      expect(messageDirs(mediaDir, 'topic-img-throw')).toEqual([]);
      expect(h.bridge.topicRouteRollback).toBeUndefined();
      expect(h.bridge.state.topicTickets?.['topic-entry']).toHaveLength(1);
      expect(h.bridge.state.topicTickets?.['topic-entry']?.[0].postId).toBe('post-existing');
    });
  });
});
