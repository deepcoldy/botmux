/**
 * Real two-process co-hosted integration test for unattended bot-to-bot round
 * governance, shared SQLite state, confirmation card settlement, and
 * authenticated loopback IPC peer wakeup (`POST /api/bot-round-replay`).
 *
 * Uses ONLY isolated temp directories, fake identities, loopback IPC, and a
 * local mock Feishu egress HTTP server — zero real Feishu traffic, zero access
 * to ~/.botmux. Spawns child processes through `test/helpers/ts-runner.ts` so
 * the suite passes identically on both Vitest (Node) and Bun 1.5.0.
 */
import type { ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { loadOrCreateDashboardSecret } from '../src/dashboard/auth.js';
import {
  BOT_ROUND_CONTINUE_ACTION,
  BOT_ROUND_EXEMPT_ACTION,
  BOT_ROUND_STOP_ACTION,
} from '../src/im/lark/bot-round-confirm-card.js';
import { adminListFingerprint, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
import { recordBotUnionId } from '../src/services/bot-union-ids-store.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_SCRIPT = join(REPO_ROOT, 'test/helpers/bot-round-daemon-node.ts');

interface MockFeishuReply {
  messageId: string;
  appId: string;
  pid: number;
  targetMessageId: string;
  msgType: string;
  content: string;
  replyInThread: boolean;
}

class DaemonNodeClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly stderrChunks: string[] = [];
  public readonly pid: number;
  public readonly ipcPort: number;

  private constructor(
    public readonly appId: string,
    private readonly child: ChildProcess,
    pid: number,
    ipcPort: number,
  ) {
    this.pid = pid;
    this.ipcPort = ipcPort;
    child.on('message', (msg: any) => {
      if (msg && typeof msg === 'object' && typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.ok === false) entry.reject(new Error(String(msg.error ?? 'rpc_failed')));
          else entry.resolve(msg);
        }
      }
    });
    child.on('exit', (code, signal) => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error(`child ${appId} exited prematurely (code=${code}, signal=${signal}): ${this.stderrChunks.join('')}`));
      }
      this.pending.clear();
    });
  }

  static async spawn(opts: {
    appId: string;
    homeDir: string;
    dataDir: string;
    botsConfigPath: string;
    mockFeishuUrl: string;
  }): Promise<DaemonNodeClient> {
    const child = spawnTsScript(WORKER_SCRIPT, [], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        HOME: opts.homeDir,
        SESSION_DATA_DIR: opts.dataDir,
        BOTS_CONFIG: opts.botsConfigPath,
        BOT_APP_ID: opts.appId,
        MOCK_FEISHU_URL: opts.mockFeishuUrl,
        BOTMUX_FENCED_RUN: '1',
      },
    });
    const stderrChunks: string[] = [];
    child.stderr?.on('data', chunk => stderrChunks.push(String(chunk)));

    const ready = await new Promise<{ pid: number; ipcPort: number }>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(new Error(`Timed out waiting for child ${opts.appId}; stderr: ${stderrChunks.join('')}`));
      }, 20_000);
      const onMsg = (msg: any) => {
        if (msg && msg.type === 'ready') {
          clearTimeout(timer);
          child.off('message', onMsg);
          child.off('exit', onExit);
          resolveReady({ pid: msg.pid, ipcPort: msg.ipcPort });
        }
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(timer);
        child.off('message', onMsg);
        rejectReady(new Error(`Child ${opts.appId} exited before ready (code=${code}, signal=${signal}): ${stderrChunks.join('')}`));
      };
      child.on('message', onMsg);
      child.on('exit', onExit);
    });

    const client = new DaemonNodeClient(opts.appId, child, ready.pid, ready.ipcPort);
    client.stderrChunks.push(...stderrChunks);
    child.stderr?.on('data', chunk => client.stderrChunks.push(String(chunk)));
    return client;
  }

  rpc<T = any>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRpc(new Error(`RPC ${cmd} timed out on ${this.appId}; stderr: ${this.stderrChunks.join('')}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: value => {
          clearTimeout(timer);
          resolveRpc(value as T);
        },
        reject: err => {
          clearTimeout(timer);
          rejectRpc(err);
        },
      });
      this.child.send({ id, cmd, ...args });
    });
  }

  async shutdown(): Promise<void> {
    if (this.child.exitCode !== null || this.child.killed) return;
    try {
      await Promise.race([
        this.rpc('shutdown'),
        new Promise(r => setTimeout(r, 2_000)),
      ]);
    } catch { /* ignore */ }
    if (this.child.exitCode === null) {
      try { this.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 35));
    last = await fn();
  }
  return last;
}

function findCardActionValue(cardContent: string, actionName: string): Record<string, unknown> {
  const card = JSON.parse(cardContent);
  const actions: any[] = card.elements?.flatMap((el: any) => Array.isArray(el.actions) ? el.actions : []) ?? [];
  const btn = actions.find(a => a?.value?.action === actionName);
  if (!btn?.value) throw new Error(`Action ${actionName} not found in card: ${cardContent}`);
  return btn.value;
}

describe('Multi-process co-hosted bot-round-guard & authenticated loopback IPC', () => {
  let tmpRoot: string;
  let homeDir: string;
  let dataDir: string;
  let botsConfigPath: string;
  let mockServer: Server;
  let mockFeishuUrl: string;
  let feishuReplies: MockFeishuReply[];
  let nodes: DaemonNodeClient[];

  async function startMockFeishuServer(): Promise<string> {
    feishuReplies = [];
    let seq = 0;
    mockServer = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      if (req.method !== 'POST' || path !== '/reply') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      let raw = '';
      req.on('data', chunk => { raw += String(chunk); });
      req.on('end', () => {
        if (!raw.trim()) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'empty_body' }));
          return;
        }
        let parsed: Record<string, unknown>;
        try {
          const obj = JSON.parse(raw);
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
            throw new Error('json_not_object');
          }
          parsed = obj as Record<string, unknown>;
        } catch (err) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: String(err) }));
          return;
        }
        if (typeof parsed.appId !== 'string' || typeof parsed.targetMessageId !== 'string') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'missing_required_fields' }));
          return;
        }
        const messageId = `om_mock_reply_${++seq}`;
        feishuReplies.push({
          messageId,
          appId: parsed.appId,
          pid: Number(parsed.pid),
          targetMessageId: parsed.targetMessageId,
          msgType: String(parsed.msgType ?? ''),
          content: String(parsed.content ?? ''),
          replyInThread: Boolean(parsed.replyInThread),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message_id: messageId }));
      });
    });
    await new Promise<void>(resolveListen => mockServer.listen(0, '127.0.0.1', resolveListen));
    const addr = mockServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Mock server failed to bind port');
    return `http://127.0.0.1:${addr.port}/reply`;
  }

  function writeBotsConfig(configs: BotConfig[]): void {
    writeFileSync(botsConfigPath, JSON.stringify(configs, null, 2) + '\n', 'utf-8');
  }

  async function spawnNode(appId: string): Promise<DaemonNodeClient> {
    const node = await DaemonNodeClient.spawn({
      appId,
      homeDir,
      dataDir,
      botsConfigPath,
      mockFeishuUrl,
    });
    nodes.push(node);
    return node;
  }

  beforeEach(async () => {
    nodes = [];
    tmpRoot = mkdtempSync(join(tmpdir(), 'botmux-mp-round-'));
    homeDir = join(tmpRoot, 'home');
    dataDir = join(tmpRoot, 'data');
    botsConfigPath = join(tmpRoot, 'bots.json');
    mkdirSync(join(homeDir, '.botmux'), { recursive: true, mode: 0o700 });
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    // Shared host IPC secret isolated strictly inside temp HOME.
    loadOrCreateDashboardSecret(join(homeDir, '.botmux', '.dashboard-secret'));
    mockFeishuUrl = await startMockFeishuServer();
  });

  afterEach(async () => {
    for (const node of nodes) {
      await node.shutdown();
    }
    if (mockServer) {
      await new Promise<void>(r => mockServer.close(() => r()));
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('completes 10 rounds across 2 separate OS processes, emits 1 card before round 11, wakes peer via loopback IPC strictly once, and ignores duplicate clicks', async () => {
    const botA: BotConfig = {
      name: 'AlphaMP',
      larkAppId: 'cli_mp_a',
      larkAppSecret: 'sec_a',
      cliId: 'claude-code',
      allowedUsers: ['ou_admin_a'],
      groupChatPolicy: {
        humans: 'restricted',
        bots: 'open',
        botRounds: { mode: 'confirm', maxRounds: 10 },
      },
    };
    const botB: BotConfig = {
      name: 'BetaMP',
      larkAppId: 'cli_mp_b',
      larkAppSecret: 'sec_b',
      cliId: 'codex',
      allowedUsers: ['ou_admin_b'],
      groupChatPolicy: {
        humans: 'restricted',
        bots: 'open',
        botRounds: { mode: 'confirm', maxRounds: 10 },
      },
    };
    writeBotsConfig([botA, botB]);

    // Tenant-stable bot union IDs + published admin union snapshots (shared admin `on_admin`).
    recordBotUnionId(dataDir, 'cli_mp_a', 'on_bot_alpha');
    recordBotUnionId(dataDir, 'cli_mp_b', 'on_bot_beta');
    writeBotAdminUnions(dataDir, 'cli_mp_a', {
      fingerprint: adminListFingerprint(['ou_admin_a']),
      admins: ['on_admin'],
      exact: true,
      owner: 'on_admin',
      updatedAt: Date.now(),
    });
    writeBotAdminUnions(dataDir, 'cli_mp_b', {
      fingerprint: adminListFingerprint(['ou_admin_b']),
      admins: ['on_admin'],
      exact: true,
      owner: 'on_admin',
      updatedAt: Date.now(),
    });

    const procA = await spawnNode('cli_mp_a');
    const procB = await spawnNode('cli_mp_b');
    expect(procA.pid).not.toBe(procB.pid);
    expect(procA.ipcPort).not.toBe(procB.ipcPort);

    const chatId = 'oc_mp_pingpong';
    const rootId = 'om_mp_topic_1';

    // Rounds 1..10 complete cleanly across both processes with ZERO Feishu cards.
    for (let r = 1; r <= 10; r++) {
      const mAB = `om_ab_${r}`;
      const resB = await procB.rpc('inbound_bot_trigger', {
        chatId, rootId,
        senderOpenId: 'ou_alpha_in_b',
        senderUnionId: 'on_bot_alpha',
        peerName: 'AlphaMP',
        messageId: mAB,
        payload: { message: { message_id: mAB } },
      });
      expect(resB).toMatchObject({ ok: true, admitted: true, peerAppId: 'cli_mp_a' });
      await procB.rpc('record_reply', { triggerMessageId: mAB, replyMessageId: `om_ba_${r}` });

      const mBA = `om_ba_${r}`;
      const resA = await procA.rpc('inbound_bot_trigger', {
        chatId, rootId,
        senderOpenId: 'ou_beta_in_a',
        senderUnionId: 'on_bot_beta',
        peerName: 'BetaMP',
        messageId: mBA,
        payload: { message: { message_id: mBA } },
      });
      expect(resA).toMatchObject({ ok: true, admitted: true, peerAppId: 'cli_mp_b' });
      await procA.rpc('record_reply', { triggerMessageId: mBA, replyMessageId: `om_ab_reply_${r}` });
    }
    expect(feishuReplies).toHaveLength(0);

    // Round 11 simultaneous duplex burst across the 2 processes:
    // Process B receives round 11 -> holds message and posts ONE interactive confirm card.
    const heldForB = {
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_alpha_in_b', union_id: 'on_bot_alpha' } },
      message: { message_id: 'om_ab_11', chat_id: chatId, root_id: rootId, content: '{"text":"round 11 -> B"}' },
    };
    const hitB = await procB.rpc('inbound_bot_trigger', {
      chatId, rootId,
      senderOpenId: 'ou_alpha_in_b',
      senderUnionId: 'on_bot_alpha',
      peerName: 'AlphaMP',
      messageId: 'om_ab_11',
      payload: heldForB,
    });
    expect(hitB).toMatchObject({ admitted: false, peerAppId: 'cli_mp_a' });
    expect(feishuReplies).toHaveLength(1);
    expect(feishuReplies[0].appId).toBe('cli_mp_b');
    expect(feishuReplies[0].msgType).toBe('interactive');
    expect(feishuReplies[0].content).not.toContain('<at');

    // Process A receives round 11 right after -> coalesces with Process B's confirmed card
    // in shared SQLite (NO second confirm card emitted; message held for IPC wakeup!).
    const heldForA = {
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_beta_in_a', union_id: 'on_bot_beta' } },
      message: { message_id: 'om_ba_11', chat_id: chatId, root_id: rootId, content: '{"text":"round 11 -> A"}' },
    };
    const hitA = await procA.rpc('inbound_bot_trigger', {
      chatId, rootId,
      senderOpenId: 'ou_beta_in_a',
      senderUnionId: 'on_bot_beta',
      peerName: 'BetaMP',
      messageId: 'om_ba_11',
      payload: heldForA,
    });
    expect(hitA).toMatchObject({ admitted: false, peerAppId: 'cli_mp_b' });
    expect(feishuReplies).toHaveLength(1); // Still strictly ONE confirm card!

    const cardMsgId = feishuReplies[0].messageId;
    const continueVal = findCardActionValue(feishuReplies[0].content, BOT_ROUND_CONTINUE_ACTION);

    // Admin clicks Continue +10 on Process B's card -> settles both sides in shared SQLite,
    // replays Process B locally ONCE, and wakes Process A over real authenticated loopback IPC ONCE!
    const clickRes = await procB.rpc('card_click', {
      operatorOpenId: 'ou_admin_b',
      operatorUnionId: 'on_admin',
      chatId,
      cardMessageId: cardMsgId,
      actionValue: continueVal,
    });
    expect(clickRes.response?.header?.template).toBe('green');

    // Wait for Process A's loopback IPC `/api/bot-round-replay` wakeup to land.
    const stateA = await waitFor(
      () => procA.rpc('get_state', { chatId, rootId, peerKey: 'ou_beta_in_a' }),
      s => s.ipcReplays.length >= 1,
    );
    const stateB = await procB.rpc('get_state', { chatId, rootId, peerKey: 'ou_alpha_in_b' });

    expect(stateB.localReplays).toHaveLength(1);
    expect(stateB.localReplays[0].payload).toEqual(heldForB);
    expect(stateA.ipcReplays).toHaveLength(1);
    expect(stateA.ipcReplays[0].pid).toBe(procA.pid);
    expect(stateA.ipcReplays[0].payload).toEqual(heldForA);
    expect(stateB.bucket?.budgetRounds).toBe(20);
    expect(stateA.bucket?.budgetRounds).toBe(20);

    // Duplicate click on the exact same card -> rejected, ZERO extra replay on either process!
    const dupRes = await procB.rpc('card_click', {
      operatorOpenId: 'ou_admin_b',
      operatorUnionId: 'on_admin',
      chatId,
      cardMessageId: cardMsgId,
      actionValue: continueVal,
    });
    expect(dupRes.response).toMatchObject({ toast: { type: 'error' } });
    await new Promise(r => setTimeout(r, 120));
    const stateAAfterDup = await procA.rpc('get_state', { chatId, rootId, peerKey: 'ou_beta_in_a' });
    const stateBAfterDup = await procB.rpc('get_state', { chatId, rootId, peerKey: 'ou_alpha_in_b' });
    expect(stateAAfterDup.ipcReplays).toHaveLength(1);
    expect(stateBAfterDup.localReplays).toHaveLength(1);

    // Replayed round 11..20 run cleanly on BOTH processes with zero redundant popup; round 21 prompts once.
    for (let r = 11; r <= 20; r++) {
      const mAB = `om_ab_${r}`;
      expect((await procB.rpc('inbound_bot_trigger', {
        chatId, rootId, senderOpenId: 'ou_alpha_in_b', senderUnionId: 'on_bot_alpha', peerName: 'AlphaMP',
        messageId: mAB, payload: { message: { message_id: mAB } },
      })).admitted).toBe(true);
      await procB.rpc('record_reply', { triggerMessageId: mAB, replyMessageId: `om_ba_${r}` });

      const mBA = `om_ba_${r}`;
      expect((await procA.rpc('inbound_bot_trigger', {
        chatId, rootId, senderOpenId: 'ou_beta_in_a', senderUnionId: 'on_bot_beta', peerName: 'BetaMP',
        messageId: mBA, payload: { message: { message_id: mBA } },
      })).admitted).toBe(true);
      await procA.rpc('record_reply', { triggerMessageId: mBA, replyMessageId: `om_ab_reply_${r}` });
    }
    expect(feishuReplies).toHaveLength(1);

    const hit21 = await procB.rpc('inbound_bot_trigger', {
      chatId, rootId, senderOpenId: 'ou_alpha_in_b', senderUnionId: 'on_bot_alpha', peerName: 'AlphaMP',
      messageId: 'om_ab_21', payload: { message: { message_id: 'om_ab_21' } },
    });
    expect(hit21.admitted).toBe(false);
    expect(feishuReplies).toHaveLength(2);
  }, 30_000);

  it('respects per-chat overrides & asymmetric policies across 2 processes without bypassing peer pause or restricted human policy', async () => {
    const botA: BotConfig = {
      name: 'AlphaAsym',
      larkAppId: 'cli_asym_a',
      larkAppSecret: 'sec_a',
      cliId: 'claude-code',
      allowedUsers: ['ou_admin_a'],
      // Bot default is humans=open + confirm(1), with two distinct per-chat reverse overrides!
      groupChatPolicy: {
        humans: 'open',
        bots: 'open',
        botRounds: { mode: 'confirm', maxRounds: 1 },
      },
      chatGroupChatPolicies: {
        oc_peer_pause: {
          botRounds: { mode: 'pause', maxRounds: 1 },
        },
        oc_peer_restricted: {
          humans: 'restricted',
        },
      },
    };
    const botB: BotConfig = {
      name: 'BetaAsym',
      larkAppId: 'cli_asym_b',
      larkAppSecret: 'sec_b',
      cliId: 'codex',
      allowedUsers: ['ou_admin_b'],
      groupChatPolicy: {
        humans: 'open',
        bots: 'open',
        botRounds: { mode: 'confirm', maxRounds: 1 },
      },
    };
    writeBotsConfig([botA, botB]);
    recordBotUnionId(dataDir, 'cli_asym_a', 'on_asym_a');
    recordBotUnionId(dataDir, 'cli_asym_b', 'on_asym_b');
    writeBotAdminUnions(dataDir, 'cli_asym_a', {
      fingerprint: adminListFingerprint(['ou_admin_a']),
      admins: ['on_admin'],
      exact: true,
      owner: 'on_admin',
      updatedAt: Date.now(),
    });
    writeBotAdminUnions(dataDir, 'cli_asym_b', {
      fingerprint: adminListFingerprint(['ou_admin_b']),
      admins: ['on_admin'],
      exact: true,
      owner: 'on_admin',
      updatedAt: Date.now(),
    });

    const procA = await spawnNode('cli_asym_a');
    const procB = await spawnNode('cli_asym_b');

    // ── Sub-case A: Peer bot has per-chat `pause` override while Bot B has `confirm` ──
    {
      const chat = 'oc_peer_pause';
      const topic = 'om_pause_topic';
      expect((await procB.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_a_in_b', senderUnionId: 'on_asym_a',
        messageId: 'om_p_ab1', payload: { m: 1 },
      })).admitted).toBe(true);
      await procB.rpc('record_reply', { triggerMessageId: 'om_p_ab1', replyMessageId: 'om_p_ba1' });

      expect((await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_asym_b',
        messageId: 'om_p_ba1', payload: { m: 1 },
      })).admitted).toBe(true);
      await procA.rpc('record_reply', { triggerMessageId: 'om_p_ba1', replyMessageId: 'om_p_ab2' });

      // Round 2: Bot B emits confirm card; Bot A hits its per-chat pause override (plain text notice + stoppedUntilHuman).
      expect((await procB.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_a_in_b', senderUnionId: 'on_asym_a',
        messageId: 'om_p_ab2', payload: { side: 'B2' },
      })).admitted).toBe(false);
      expect((await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_asym_b',
        messageId: 'om_p_ba2', payload: { side: 'A2' },
      })).admitted).toBe(false);

      const cardB = feishuReplies.find(r => r.appId === 'cli_asym_b' && r.msgType === 'interactive')!;
      const pauseNoticeA = feishuReplies.find(r => r.appId === 'cli_asym_a' && r.msgType === 'text')!;
      expect(cardB).toBeDefined();
      expect(pauseNoticeA).toBeDefined();

      // Even a shared admin clicking Continue on Bot B MUST NOT lift Bot A's `pause` override!
      const clickRes = await procB.rpc('card_click', {
        operatorOpenId: 'ou_admin_b',
        operatorUnionId: 'on_admin',
        chatId: chat,
        cardMessageId: cardB.messageId,
        actionValue: findCardActionValue(cardB.content, BOT_ROUND_CONTINUE_ACTION),
      });
      expect(clickRes.response?.header?.template).toBe('green');
      await new Promise(r => setTimeout(r, 150));

      const stateA = await procA.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_b_in_a' });
      expect(stateA.bucket?.stoppedUntilHuman).toBe(true);
      expect(stateA.ipcReplays).toHaveLength(0);
      // Subsequent trigger to Bot A stays dropped until a human speaks.
      expect((await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_asym_b',
        messageId: 'om_p_ba3', payload: { side: 'A3' },
      })).admitted).toBe(false);
    }

    // ── Sub-case B: Peer bot has per-chat reverse override `humans: 'restricted'` while Bot B has `humans: 'open'` ──
    {
      const chat = 'oc_peer_restricted';
      const topic = 'om_restr_topic';
      await procA.rpc('clear_replays');
      await procB.rpc('clear_replays');

      expect((await procB.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_a_in_b', senderUnionId: 'on_asym_a',
        messageId: 'om_r_ab1', payload: { m: 1 },
      })).admitted).toBe(true);
      await procB.rpc('record_reply', { triggerMessageId: 'om_r_ab1', replyMessageId: 'om_r_ba1' });

      expect((await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_asym_b',
        messageId: 'om_r_ba1', payload: { m: 1 },
      })).admitted).toBe(true);
      await procA.rpc('record_reply', { triggerMessageId: 'om_r_ba1', replyMessageId: 'om_r_ab2' });

      const countBefore = feishuReplies.length;
      expect((await procB.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_a_in_b', senderUnionId: 'on_asym_a',
        messageId: 'om_r_ab2',
        payload: {
          sender: { sender_type: 'app', sender_id: { open_id: 'ou_a_in_b', union_id: 'on_asym_a' } },
          message: { message_id: 'om_r_ab2', chat_id: chat, root_id: topic, content: '{"text":"B_restr"}' },
        },
      })).admitted).toBe(false);
      // Process A coalesces against Process B's card
      expect((await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_asym_b',
        messageId: 'om_r_ba2',
        payload: {
          sender: { sender_type: 'app', sender_id: { open_id: 'ou_b_in_a', union_id: 'on_asym_b' } },
          message: { message_id: 'om_r_ba2', chat_id: chat, root_id: topic, content: '{"text":"A_restr"}' },
        },
      })).admitted).toBe(false);
      expect(feishuReplies.length - countBefore).toBe(1);

      const cardB = feishuReplies[feishuReplies.length - 1];
      // Ordinary human allowed on Bot B (humans=open) but NOT allowed on Bot A (per-chat humans=restricted)
      const clickRes = await procB.rpc('card_click', {
        operatorOpenId: 'ou_ordinary_human_b',
        operatorUnionId: 'on_ordinary_human',
        chatId: chat,
        cardMessageId: cardB.messageId,
        actionValue: findCardActionValue(cardB.content, BOT_ROUND_CONTINUE_ACTION),
      });
      expect(clickRes.response?.header?.template).toBe('green');
      await new Promise(r => setTimeout(r, 150));

      // Bot B continues locally, while Bot A is 100% UNTOUCHED (no budget jump, no IPC replay)!
      const stateB = await procB.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_a_in_b' });
      const stateA = await procA.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_b_in_a' });
      expect(stateB.localReplays).toHaveLength(1);
      expect(stateB.bucket?.budgetRounds).toBe(2);
      expect(stateA.ipcReplays).toHaveLength(0);
      expect(stateA.bucket?.budgetRounds).toBeNull();
      expect(stateA.bucket?.pendingCoalesced).toBe(true);

      // Next trigger to Bot A promotes Bot A's coalesced state into Bot A's OWN card (no deadlock),
      // and the same ordinary human is REJECTED when trying to click Bot A's card!
      const countBeforePromote = feishuReplies.length;
      expect((await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_asym_b',
        messageId: 'om_r_ba3', payload: { side: 'A_restr_3' },
      })).admitted).toBe(false);
      expect(feishuReplies.length - countBeforePromote).toBe(1);
      const cardA = feishuReplies[feishuReplies.length - 1];
      expect(cardA.appId).toBe('cli_asym_a');

      const deniedOnA = await procA.rpc('card_click', {
        operatorOpenId: 'ou_ordinary_human_a',
        operatorUnionId: 'on_ordinary_human',
        chatId: chat,
        cardMessageId: cardA.messageId,
        actionValue: findCardActionValue(cardA.content, BOT_ROUND_CONTINUE_ACTION),
      });
      expect(deniedOnA.response).toMatchObject({ toast: { type: 'error' } });
    }
  }, 30_000);

  it('blocks cross-bot confirmation for a human blocked on the peer even when humans=open, and isolates unrelated bots and topics', async () => {
    const botA: BotConfig = {
      name: 'AlphaGuard',
      larkAppId: 'cli_sec_a',
      larkAppSecret: 'sec_a',
      cliId: 'claude-code',
      allowedUsers: ['ou_admin_a'],
      // Explicitly blocks a human on Bot A even though humans='open' in groups!
      blockedUsers: ['ou_blocked_on_a'],
      groupChatPolicy: {
        humans: 'open',
        bots: 'open',
        botRounds: { mode: 'confirm', maxRounds: 1 },
      },
    };
    const botB: BotConfig = {
      name: 'BetaGuard',
      larkAppId: 'cli_sec_b',
      larkAppSecret: 'sec_b',
      cliId: 'codex',
      allowedUsers: ['ou_admin_b'],
      // Bot B does NOT block that user and also has humans='open'.
      groupChatPolicy: {
        humans: 'open',
        bots: 'open',
        botRounds: { mode: 'confirm', maxRounds: 1 },
      },
    };
    const botC: BotConfig = {
      name: 'GammaGuard',
      larkAppId: 'cli_sec_c',
      larkAppSecret: 'sec_c',
      cliId: 'claude-code',
      allowedUsers: ['ou_admin_c'],
      groupChatPolicy: {
        humans: 'open',
        bots: 'open',
        botRounds: { mode: 'confirm', maxRounds: 1 },
      },
    };
    writeBotsConfig([botA, botB, botC]);
    recordBotUnionId(dataDir, 'cli_sec_a', 'on_sec_a');
    recordBotUnionId(dataDir, 'cli_sec_b', 'on_sec_b');
    recordBotUnionId(dataDir, 'cli_sec_c', 'on_sec_c');
    writeBotAdminUnions(dataDir, 'cli_sec_a', {
      fingerprint: adminListFingerprint(['ou_admin_a']),
      admins: ['on_admin'],
      exact: true,
      owner: 'on_admin',
      updatedAt: Date.now(),
    });
    writeBotAdminUnions(dataDir, 'cli_sec_b', {
      fingerprint: adminListFingerprint(['ou_admin_b']),
      admins: ['on_admin'],
      exact: true,
      owner: 'on_admin',
      updatedAt: Date.now(),
    });

    const procA = await spawnNode('cli_sec_a');
    const procB = await spawnNode('cli_sec_b');

    // ── Sub-case 1: Human blocked on Bot A clicks Continue/Exempt/Stop on Bot B (humans=open on both) ──
    for (const [idx, actionName] of [BOT_ROUND_CONTINUE_ACTION, BOT_ROUND_EXEMPT_ACTION, BOT_ROUND_STOP_ACTION].entries()) {
      const chat = 'oc_sec_chat';
      const topic = `om_blk_topic_${idx}`;
      await procA.rpc('clear_replays');
      await procB.rpc('clear_replays');

      expect((await procB.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_a_in_b', senderUnionId: 'on_sec_a',
        messageId: `om_blk_ab1_${idx}`, payload: { m: 1 },
      })).admitted).toBe(true);
      await procB.rpc('record_reply', { triggerMessageId: `om_blk_ab1_${idx}`, replyMessageId: `om_blk_ba1_${idx}` });

      expect((await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_sec_b',
        messageId: `om_blk_ba1_${idx}`, payload: { m: 1 },
      })).admitted).toBe(true);
      await procA.rpc('record_reply', { triggerMessageId: `om_blk_ba1_${idx}`, replyMessageId: `om_blk_ab2_${idx}` });

      expect((await procB.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_a_in_b', senderUnionId: 'on_sec_a',
        messageId: `om_blk_ab2_${idx}`, payload: { side: `B_${idx}` },
      })).admitted).toBe(false);
      expect((await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_sec_b',
        messageId: `om_blk_ba2_${idx}`, payload: { side: `A_${idx}` },
      })).admitted).toBe(false);

      const cardB = feishuReplies[feishuReplies.length - 1];
      expect(cardB.appId).toBe('cli_sec_b');

      // User blocked on Bot A (different app-scoped ou_ on Bot B!) clicks on Bot B's card:
      const clickRes = await procB.rpc('card_click', {
        operatorOpenId: 'ou_blocked_user_as_seen_by_b',
        operatorUnionId: 'on_blocked_human',
        chatId: chat,
        cardMessageId: cardB.messageId,
        actionValue: findCardActionValue(cardB.content, actionName),
      });
      expect(clickRes.response?.header).toBeDefined();
      await new Promise(r => setTimeout(r, 120));

      // Bot A MUST remain 100% untouched for ALL 3 actions (continue, exempt, stop)!
      const stateA = await procA.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_b_in_a' });
      expect(stateA.ipcReplays).toHaveLength(0);
      expect(stateA.bucket?.budgetRounds).toBeNull();
      expect(stateA.bucket?.exemptUntilHuman).toBe(false);
      expect(stateA.bucket?.stoppedUntilHuman).toBe(false);
      expect(stateA.bucket?.pendingCoalesced).toBe(true);

      // When the next trigger arrives at Bot A, Bot A promotes its coalesced bucket
      // into its OWN confirm card (no deadlock) and STILL rejects that blocked human
      // directly on Bot A even though humans='open'!
      if (idx === 0) {
        const beforePromote = feishuReplies.length;
        expect((await procA.rpc('inbound_bot_trigger', {
          chatId: chat, rootId: topic, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_sec_b',
          messageId: `om_blk_ba3_${idx}`, payload: { side: `A_promote_${idx}` },
        })).admitted).toBe(false);
        expect(feishuReplies.length - beforePromote).toBe(1);
        const cardA = feishuReplies[feishuReplies.length - 1];
        expect(cardA.appId).toBe('cli_sec_a');
        const deniedDirect = await procA.rpc('card_click', {
          operatorOpenId: 'ou_blocked_on_a',
          operatorUnionId: 'on_blocked_human',
          chatId: chat,
          cardMessageId: cardA.messageId,
          actionValue: findCardActionValue(cardA.content, BOT_ROUND_CONTINUE_ACTION),
        });
        expect(deniedDirect.response).toMatchObject({ toast: { type: 'error' } });
      }
    }

    // ── Sub-case 2: Verified admin on Bot A CAN cross-confirm in topic 1, while strictly isolating
    //    (a) a 3rd bot (`cli_sec_c`) and external bot (`ou_ext_bot`) in the EXACT SAME topic 1, AND
    //    (b) another topic (`om_iso_topic_2`) of the same Bot A <-> Bot B pair! ──
    {
      const chat = 'oc_iso_chat';
      const topic1 = 'om_iso_topic_1';
      const topic2 = 'om_iso_topic_2';
      await procA.rpc('clear_replays');
      await procB.rpc('clear_replays');

      // 1) Topic 1: Bot A <-> Bot B
      await procB.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic1, senderOpenId: 'ou_a_in_b', senderUnionId: 'on_sec_a', messageId: 'om_i_ab1', payload: {},
      });
      await procB.rpc('record_reply', { triggerMessageId: 'om_i_ab1', replyMessageId: 'om_i_ba1' });
      await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic1, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_sec_b', messageId: 'om_i_ba1', payload: {},
      });
      await procA.rpc('record_reply', { triggerMessageId: 'om_i_ba1', replyMessageId: 'om_i_ab2' });

      // 2) Same Topic 1: Bot A <-> Bot C (3rd local bot) AND Bot A <-> External Bot
      await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic1, senderOpenId: 'ou_c_in_a', senderUnionId: 'on_sec_c', messageId: 'om_i_ca1', payload: {},
      });
      await procA.rpc('record_reply', { triggerMessageId: 'om_i_ca1', replyMessageId: 'om_i_ac1' });
      await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic1, senderOpenId: 'ou_ext_bot', senderUnionId: 'on_unknown_ext', messageId: 'om_i_ea1', payload: {},
      });
      await procA.rpc('record_reply', { triggerMessageId: 'om_i_ea1', replyMessageId: 'om_i_ae1' });

      // 3) Different Topic 2: Bot A <-> Bot B
      await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic2, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_sec_b', messageId: 'om_t2_ba1', payload: {},
      });
      await procA.rpc('record_reply', { triggerMessageId: 'om_t2_ba1', replyMessageId: 'om_t2_ab1' });

      // Trigger limits across all 4 buckets:
      const beforeCards = feishuReplies.length;
      await procB.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic1, senderOpenId: 'ou_a_in_b', senderUnionId: 'on_sec_a', messageId: 'om_i_ab2', payload: { pair: 't1_B' },
      });
      // Bot A <-> Bot B in topic1 coalesces with Bot B's card
      const heldT1FromB = {
        pair: 't1_A_from_B',
        sender: { sender_type: 'app', sender_id: { open_id: 'ou_b_in_a', union_id: 'on_sec_b' } },
        message: { message_id: 'om_i_ba2', chat_id: chat, root_id: topic1 },
      };
      await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic1, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_sec_b', messageId: 'om_i_ba2', payload: heldT1FromB,
      });
      // Bot A <-> Bot C in topic1 MUST NOT coalesce (emits its own card!)
      await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic1, senderOpenId: 'ou_c_in_a', senderUnionId: 'on_sec_c', messageId: 'om_i_ca2', payload: { pair: 't1_A_from_C' },
      });
      // Bot A <-> External Bot in topic1 MUST NOT coalesce (emits its own card!)
      await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic1, senderOpenId: 'ou_ext_bot', senderUnionId: 'on_unknown_ext', messageId: 'om_i_ea2', payload: { pair: 't1_A_from_Ext' },
      });
      // Bot A <-> Bot B in topic2 MUST NOT coalesce with topic1 (emits its own card!)
      await procA.rpc('inbound_bot_trigger', {
        chatId: chat, rootId: topic2, senderOpenId: 'ou_b_in_a', senderUnionId: 'on_sec_b', messageId: 'om_t2_ba2', payload: { pair: 't2_A_from_B' },
      });

      const newCards = feishuReplies.slice(beforeCards);
      // Exactly 4 cards: B(t1,A), A(t1,C), A(t1,Ext), A(t2,B). Only A(t1,B) coalesced!
      expect(newCards).toHaveLength(4);
      const cardBTopic1 = newCards.find(c => c.appId === 'cli_sec_b')!;
      expect(cardBTopic1).toBeDefined();

      // Admin clicks Continue on Bot B's topic1 card -> wakes ONLY Process A's (topic1, peer=Bot B) bucket!
      const okClick = await procB.rpc('card_click', {
        operatorOpenId: 'ou_admin_b',
        operatorUnionId: 'on_admin',
        chatId: chat,
        cardMessageId: cardBTopic1.messageId,
        actionValue: findCardActionValue(cardBTopic1.content, BOT_ROUND_CONTINUE_ACTION),
      });
      expect(okClick.response?.header?.template).toBe('green');

      const stateAT1B = await waitFor(
        () => procA.rpc('get_state', { chatId: chat, rootId: topic1, peerKey: 'ou_b_in_a' }),
        s => s.ipcReplays.length >= 1,
      );
      expect(stateAT1B.ipcReplays).toHaveLength(1);
      expect(stateAT1B.ipcReplays[0].payload).toEqual(heldT1FromB);
      expect(stateAT1B.bucket?.budgetRounds).toBe(2);

      // Verify all 3 non-participating buckets on Process A remain 100% UNTOUCHED!
      const stateAT1C = await procA.rpc('get_state', { chatId: chat, rootId: topic1, peerKey: 'ou_c_in_a' });
      const stateAT1Ext = await procA.rpc('get_state', { chatId: chat, rootId: topic1, peerKey: 'ou_ext_bot' });
      const stateAT2B = await procA.rpc('get_state', { chatId: chat, rootId: topic2, peerKey: 'ou_b_in_a' });
      expect(stateAT1C.bucket?.budgetRounds).toBeNull();
      expect(stateAT1C.bucket?.pendingNonce).not.toBeNull();
      expect(stateAT1Ext.bucket?.budgetRounds).toBeNull();
      expect(stateAT1Ext.bucket?.pendingNonce).not.toBeNull();
      expect(stateAT2B.bucket?.budgetRounds).toBeNull();
      expect(stateAT2B.bucket?.pendingNonce).not.toBeNull();
    }
  }, 30_000);
});
