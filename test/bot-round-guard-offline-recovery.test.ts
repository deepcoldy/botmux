/**
 * Two-process regression suite for offline co-hosted peer automatic recovery &
 * live receiver-side re-verification (Issue #6340 / PR #6341):
 *  - Verifies graceful-shutdown & hard-crash (stale descriptor / ECONNREFUSED)
 *    automatic recovery on receiver restart without new inbound messages or
 *    manual claims, plus online control and honest result-card copy.
 *  - Verifies concurrent IPC `/api/bot-round-replay` vs startup recovery race,
 *    early `503` not-ready non-destructive behavior, duplicate card clicks,
 *    and repeated restarts (strictly at-most-once delivery).
 *  - Verifies live re-verification on recovery: rejects expired (>24h TTL),
 *    revoked admin, newly blocked human/bot, policy changed to `pause`,
 *    stopped (`stop`), human-reset, and cross-bot/cross-chat mismatched rows
 *    (reverting stale offline grants when revoked/paused).
 *
 * Uses ONLY isolated temp directories, synthetic identities, loopback IPC, and
 * a local mock Feishu egress server — zero real Feishu calls, zero ~/.botmux access.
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
  BOT_ROUND_STOP_ACTION,
} from '../src/im/lark/bot-round-confirm-card.js';
import { adminListFingerprint, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
import {
  BOT_ROUND_GUARD_DB_FILENAME,
  BOT_ROUND_PENDING_TTL_MS,
} from '../src/services/bot-round-guard.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { recordBotUnionId } from '../src/services/bot-union-ids-store.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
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
  uuid?: string;
}

class RecoveryDaemonClient {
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
        entry.reject(new Error(`child ${appId} exited (code=${code}, signal=${signal}): ${this.stderrChunks.join('')}`));
      }
      this.pending.clear();
    });
  }

  static async spawn(opts: {
    appId: string;
    botOpenId: string;
    botUnionId: string;
    homeDir: string;
    dataDir: string;
    botsConfigPath: string;
    mockFeishuUrl: string;
    delayDispatcherReadyMs?: number;
    primaryMode?: boolean;
    skipDescriptor?: boolean;
  }): Promise<RecoveryDaemonClient> {
    const child = spawnTsScript(WORKER_SCRIPT, [], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        HOME: opts.homeDir,
        SESSION_DATA_DIR: opts.dataDir,
        BOTS_CONFIG: opts.botsConfigPath,
        BOT_APP_ID: opts.appId,
        BOT_OPEN_ID: opts.botOpenId,
        BOT_UNION_ID: opts.botUnionId,
        MOCK_FEISHU_URL: opts.mockFeishuUrl,
        BOT_ROUND_FULL_DISPATCHER: '1',
        ...(opts.primaryMode ? { BOT_ROUND_PRIMARY_MODE: '1' } : {}),
        ...(opts.skipDescriptor ? { BOT_ROUND_SKIP_DESCRIPTOR: '1' } : {}),
        ...(opts.delayDispatcherReadyMs
          ? { BOT_ROUND_DELAY_DISPATCHER_MS: String(opts.delayDispatcherReadyMs) }
          : {}),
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

    const client = new RecoveryDaemonClient(opts.appId, child, ready.pid, ready.ipcPort);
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
        resolve: v => { clearTimeout(timer); resolveRpc(v as T); },
        reject: e => { clearTimeout(timer); rejectRpc(e); },
      });
      this.child.send({ id, cmd, ...args });
    });
  }

  async gracefulShutdown(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null || !this.child.connected) return;
    const exited = new Promise<void>(r => this.child.once('exit', () => r()));
    try {
      await Promise.race([this.rpc('shutdown'), new Promise(r => setTimeout(r, 2_000))]);
    } catch { /* ignore */ }
    await Promise.race([exited, new Promise(r => setTimeout(r, 1_000))]);
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try { this.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }

  async hardCrash(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise<void>(r => this.child.once('exit', () => r()));
    this.child.kill('SIGKILL');
    await exited;
  }
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 4_000): Promise<T> {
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

function cardBodyMarkdown(cardResponse: any): string {
  return String(cardResponse?.elements?.[0]?.text?.content ?? '');
}

function queryHeldRows(dataDir: string, appId?: string): Array<{ app_id: string; message_id: string; approved: number; chat_id: string }> {
  const db = openDatabaseSyncOrThrow(join(dataDir, BOT_ROUND_GUARD_DB_FILENAME));
  try {
    return (appId
      ? db.prepare('SELECT app_id, message_id, approved, chat_id FROM bot_round_held_messages WHERE app_id = ? ORDER BY seq ASC').all(appId)
      : db.prepare('SELECT app_id, message_id, approved, chat_id FROM bot_round_held_messages ORDER BY app_id, seq ASC').all()
    ) as Array<{ app_id: string; message_id: string; approved: number; chat_id: string }>;
  } finally {
    db.close();
  }
}

describe('Offline co-hosted peer automatic recovery & live re-verification (two-process)', () => {
  let tmpRoot: string;
  let homeDir: string;
  let dataDir: string;
  let botsConfigPath: string;
  let mockServer: Server;
  let mockFeishuUrl: string;
  let feishuReplies: MockFeishuReply[];
  let failNextMockReplies = 0;
  let nodes: RecoveryDaemonClient[];

  async function startMockFeishuServer(): Promise<string> {
    feishuReplies = [];
    failNextMockReplies = 0;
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
        if (typeof parsed.appId !== 'string' || !parsed.appId || typeof parsed.targetMessageId !== 'string' || !parsed.targetMessageId) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'missing_required_fields' }));
          return;
        }
        if (failNextMockReplies > 0) {
          failNextMockReplies -= 1;
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'simulated_feishu_unavailable' }));
          return;
        }
        const messageId = `om_rec_card_${++seq}`;
        feishuReplies.push({
          messageId,
          appId: parsed.appId,
          pid: Number(parsed.pid),
          targetMessageId: parsed.targetMessageId,
          msgType: String(parsed.msgType ?? ''),
          content: String(parsed.content ?? ''),
          replyInThread: Boolean(parsed.replyInThread),
          ...(typeof parsed.uuid === 'string' ? { uuid: parsed.uuid } : {}),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message_id: messageId }));
      });
    });
    await new Promise<void>(r => mockServer.listen(0, '127.0.0.1', r));
    const addr = mockServer.address() as { port: number };
    return `http://127.0.0.1:${addr.port}/reply`;
  }

  function writeBots(configs: BotConfig[]): void {
    writeFileSync(botsConfigPath, JSON.stringify(configs, null, 2) + '\n', 'utf-8');
  }

  function baseConfigs(overridesA: Partial<BotConfig> = {}, overridesB: Partial<BotConfig> = {}): BotConfig[] {
    return [
      {
        name: 'AlphaRec',
        larkAppId: 'cli_rec_a',
        larkAppSecret: 'sec_a',
        cliId: 'claude-code',
        allowedUsers: ['ou_admin_a'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } },
        ...overridesA,
      },
      {
        name: 'BetaRec',
        larkAppId: 'cli_rec_b',
        larkAppSecret: 'sec_b',
        cliId: 'codex',
        allowedUsers: ['ou_admin_b'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } },
        ...overridesB,
      },
    ];
  }

  async function spawnA(opts?: number | { delayDispatcherReadyMs?: number; primaryMode?: boolean; skipDescriptor?: boolean }): Promise<RecoveryDaemonClient> {
    const resolved = typeof opts === 'number' ? { delayDispatcherReadyMs: opts } : (opts ?? {});
    const n = await RecoveryDaemonClient.spawn({
      appId: 'cli_rec_a', botOpenId: 'ou_self_a', botUnionId: 'on_rec_bot_a',
      homeDir, dataDir, botsConfigPath, mockFeishuUrl,
      delayDispatcherReadyMs: resolved.delayDispatcherReadyMs,
      primaryMode: resolved.primaryMode,
      skipDescriptor: resolved.skipDescriptor,
    });
    nodes.push(n);
    return n;
  }

  async function spawnB(opts?: number | { delayDispatcherReadyMs?: number; primaryMode?: boolean; skipDescriptor?: boolean }): Promise<RecoveryDaemonClient> {
    const resolved = typeof opts === 'number' ? { delayDispatcherReadyMs: opts } : (opts ?? {});
    const n = await RecoveryDaemonClient.spawn({
      appId: 'cli_rec_b', botOpenId: 'ou_self_b', botUnionId: 'on_rec_bot_b',
      homeDir, dataDir, botsConfigPath, mockFeishuUrl,
      delayDispatcherReadyMs: resolved.delayDispatcherReadyMs,
      primaryMode: resolved.primaryMode,
      skipDescriptor: resolved.skipDescriptor,
    });
    nodes.push(n);
    return n;
  }

  async function runRounds(procA: RecoveryDaemonClient, procB: RecoveryDaemonClient, chatId: string, rootId: string, prefix: string, count: number): Promise<void> {
    for (let r = 1; r <= count; r++) {
      await procA.rpc('deliver_event', {
        senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
        chatId, rootId, messageId: `${prefix}_toA_${r}`, settleMs: 25,
      });
      await procB.rpc('deliver_event', {
        senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
        chatId, rootId, messageId: `${prefix}_toB_${r}`, settleMs: 25,
      });
    }
  }

  beforeEach(async () => {
    nodes = [];
    tmpRoot = mkdtempSync(join(tmpdir(), 'botmux-rec-mp-'));
    homeDir = join(tmpRoot, 'home');
    dataDir = join(tmpRoot, 'data');
    botsConfigPath = join(tmpRoot, 'bots.json');
    mkdirSync(join(homeDir, '.botmux'), { recursive: true, mode: 0o700 });
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    loadOrCreateDashboardSecret(join(homeDir, '.botmux', '.dashboard-secret'));
    mockFeishuUrl = await startMockFeishuServer();

    recordBotUnionId(dataDir, 'cli_rec_a', 'on_rec_bot_a');
    recordBotUnionId(dataDir, 'cli_rec_b', 'on_rec_bot_b');
    writeBotAdminUnions(dataDir, 'cli_rec_a', {
      fingerprint: adminListFingerprint(['ou_admin_a']),
      admins: ['on_admin'], exact: true, owner: 'on_admin', updatedAt: Date.now(),
    });
    writeBotAdminUnions(dataDir, 'cli_rec_b', {
      fingerprint: adminListFingerprint(['ou_admin_b']),
      admins: ['on_admin'], exact: true, owner: 'on_admin', updatedAt: Date.now(),
    });
  });

  afterEach(async () => {
    for (const n of nodes) await n.gracefulShutdown();
    await new Promise<void>(r => mockServer.close(() => r()));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('auto-recovers round-11 approved message on B restart (graceful shutdown AND hard crash) without new messages, aligns card feedback with reality, and prevents duplicates on follow-up or repeated restarts', async () => {
    writeBots(baseConfigs());
    const procA = await spawnA();
    const procB1 = await spawnB();

    // ── Online control baseline first (to compare online vs offline card response!) ──
    const chatOn = 'oc_rec_online';
    const topicOn = 'om_rec_topic_on';
    await runRounds(procA, procB1, chatOn, topicOn, 'om_on', 10);
    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatOn, rootId: topicOn, messageId: 'om_on_toA_11', settleMs: 60,
    });
    await procB1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chatOn, rootId: topicOn, messageId: 'om_on_toB_11', settleMs: 60,
    });
    const cardOn = feishuReplies[feishuReplies.length - 1];
    const clickOn = await procA.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chatOn, cardMessageId: cardOn.messageId,
      actionValue: findCardActionValue(cardOn.content, BOT_ROUND_CONTINUE_ACTION),
    });
    expect(clickOn.response?.header?.template).toBe('green');
    const onlineCardBody = cardBodyMarkdown(clickOn.response);
    const stateB1On = await waitFor(
      () => procB1.rpc('get_state', { chatId: chatOn, rootId: topicOn, peerKey: 'ou_a_in_b' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_on_toB_11'),
    );
    expect(stateB1On.processedDeliveries.filter((d: any) => d.messageId === 'om_on_toB_11')).toHaveLength(1);
    expect(queryHeldRows(dataDir, 'cli_rec_b')).toHaveLength(0);

    // Duplicate click on online card -> toast error & 0 extra processing
    const dupOnline = await procA.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chatOn, cardMessageId: cardOn.messageId,
      actionValue: findCardActionValue(cardOn.content, BOT_ROUND_CONTINUE_ACTION),
    });
    expect(dupOnline.response).toMatchObject({ toast: { type: 'error' } });

    // ── Sub-case 1: Graceful shutdown offline ──
    const chatG = 'oc_rec_graceful';
    const topicG = 'om_rec_topic_g';
    await runRounds(procA, procB1, chatG, topicG, 'om_rg', 10);
    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatG, rootId: topicG, messageId: 'om_rg_toA_11', settleMs: 60,
    });
    await procB1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chatG, rootId: topicG, messageId: 'om_rg_toB_11', settleMs: 60,
    });
    const cardG = feishuReplies[feishuReplies.length - 1];
    expect(cardG.appId).toBe('cli_rec_a');

    await procB1.gracefulShutdown();

    const clickG = await procA.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chatG, cardMessageId: cardG.messageId,
      actionValue: findCardActionValue(cardG.content, BOT_ROUND_CONTINUE_ACTION),
    });
    expect(clickG.response?.header?.template).toBe('green');
    // Offline feedback explicitly distinguishes deferred peer recovery from immediate online replay!
    expect(cardBodyMarkdown(clickG.response)).not.toBe(onlineCardBody);
    expect(queryHeldRows(dataDir, 'cli_rec_b')).toEqual([
      expect.objectContaining({ message_id: 'om_rg_toB_11', approved: 1 }),
    ]);

    // Restart B (Boot #2) with original dataDir and NO new inbound message -> auto-recovers strictly ONCE!
    const procB2 = await spawnB();
    const stateB2 = await waitFor(
      () => procB2.rpc('get_state', { chatId: chatG, rootId: topicG, peerKey: 'ou_a_in_b' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_rg_toB_11'),
    );
    expect(stateB2.processedDeliveries.filter((d: any) => d.messageId === 'om_rg_toB_11')).toHaveLength(1);
    expect(stateB2.bucket?.completedRounds).toBe(11);
    expect(stateB2.bucket?.budgetRounds).toBe(20);
    expect(queryHeldRows(dataDir, 'cli_rec_b')).toHaveLength(0);

    // Subsequent natural trigger om_rg_toB_12 runs ONCE; om_rg_toB_11 is NOT re-run
    await procB2.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chatG, rootId: topicG, messageId: 'om_rg_toB_12', settleMs: 80,
    });
    const stateB2After12 = await procB2.rpc('get_state', { chatId: chatG, rootId: topicG, peerKey: 'ou_a_in_b' });
    expect(stateB2After12.processedDeliveries.map((d: any) => d.messageId)).toEqual(['om_rg_toB_11', 'om_rg_toB_12']);
    expect(stateB2After12.bucket?.completedRounds).toBe(12);

    // Second restart (Boot #3) -> ZERO duplicate replays!
    await procB2.gracefulShutdown();
    const procB3 = await spawnB();
    await new Promise(r => setTimeout(r, 250));
    const stateB3 = await procB3.rpc('get_state', { chatId: chatG, rootId: topicG, peerKey: 'ou_a_in_b' });
    expect(stateB3.processedDeliveries).toHaveLength(0);

    // ── Sub-case 2: Hard crash offline (stale descriptor on disk -> ECONNREFUSED) ──
    const chatC = 'oc_rec_crash';
    const topicC = 'om_rec_topic_c';
    await runRounds(procA, procB3, chatC, topicC, 'om_rc', 10);
    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatC, rootId: topicC, messageId: 'om_rc_toA_11', settleMs: 60,
    });
    await procB3.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chatC, rootId: topicC, messageId: 'om_rc_toB_11', settleMs: 60,
    });
    const cardC = feishuReplies[feishuReplies.length - 1];
    await procB3.hardCrash();

    const clickC = await procA.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chatC, cardMessageId: cardC.messageId,
      actionValue: findCardActionValue(cardC.content, BOT_ROUND_CONTINUE_ACTION),
    });
    expect(clickC.response?.header?.template).toBe('green');
    expect(cardBodyMarkdown(clickC.response)).not.toBe(onlineCardBody);

    // Restart B (Boot #4) -> auto-recovers om_rc_toB_11 strictly ONCE!
    const procB4 = await spawnB();
    const stateB4 = await waitFor(
      () => procB4.rpc('get_state', { chatId: chatC, rootId: topicC, peerKey: 'ou_a_in_b' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_rc_toB_11'),
    );
    expect(stateB4.processedDeliveries.filter((d: any) => d.messageId === 'om_rc_toB_11')).toHaveLength(1);
    expect(queryHeldRows(dataDir, 'cli_rec_b')).toHaveLength(0);
  }, 45_000);

  it('handles early 503 not-ready IPC without losing approved rows AND prevents duplicates when IPC races startup recovery', async () => {
    writeBots(baseConfigs(
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
    ));
    const procA = await spawnA();
    const procB1 = await spawnB();

    // ── Sub-case 1: Early IPC hits B while IPC server is up but dispatcher is NOT ready yet -> 503 preserves row, startup recovers once ──
    const chat503 = 'oc_rec_503';
    const topic503 = 'om_rec_topic_503';
    await runRounds(procA, procB1, chat503, topic503, 'om_503', 1);
    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chat503, rootId: topic503, messageId: 'om_503_toA_2', settleMs: 60,
    });
    await procB1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chat503, rootId: topic503, messageId: 'om_503_toB_2', settleMs: 60,
    });
    const card503 = feishuReplies[feishuReplies.length - 1];
    await procB1.gracefulShutdown();

    // Restart B with delayed dispatcher readiness (IPC binds first, dispatcher wires 350ms later)
    const procB2 = await spawnB(350);
    // Click Continue on A IMMEDIATELY while B's IPC returns 503 not-ready!
    const click503 = await procA.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chat503, cardMessageId: card503.messageId,
      actionValue: findCardActionValue(card503.content, BOT_ROUND_CONTINUE_ACTION),
    });
    expect(click503.response?.header?.template).toBe('green');
    // Row MUST NOT have been dropped on 503; once dispatcher finishes init at 350ms, startup recovers it ONCE!
    const stateB2 = await waitFor(
      () => procB2.rpc('get_state', { chatId: chat503, rootId: topic503, peerKey: 'ou_a_in_b' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_503_toB_2'),
    );
    expect(stateB2.processedDeliveries.filter((d: any) => d.messageId === 'om_503_toB_2')).toHaveLength(1);
    expect(queryHeldRows(dataDir, 'cli_rec_b')).toHaveLength(0);

    // ── Sub-case 2: Simultaneous IPC `/api/bot-round-replay` racing startup recovery -> strictly 1 delivery ──
    const chatRace = 'oc_rec_race';
    const topicRace = 'om_rec_topic_race';
    await runRounds(procA, procB2, chatRace, topicRace, 'om_race', 1);
    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatRace, rootId: topicRace, messageId: 'om_race_toA_2', settleMs: 60,
    });
    await procB2.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chatRace, rootId: topicRace, messageId: 'om_race_toB_2', settleMs: 60,
    });
    const cardRace = feishuReplies[feishuReplies.length - 1];
    // Fire Continue on A (triggers IPC to B2) AND trigger_startup_recovery on B2 concurrently!
    await Promise.all([
      procA.rpc('card_click', {
        operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
        chatId: chatRace, cardMessageId: cardRace.messageId,
        actionValue: findCardActionValue(cardRace.content, BOT_ROUND_CONTINUE_ACTION),
      }),
      procB2.rpc('trigger_startup_recovery'),
    ]);
    await new Promise(r => setTimeout(r, 250));
    const stateRace = await procB2.rpc('get_state', { chatId: chatRace, rootId: topicRace, peerKey: 'ou_a_in_b' });
    expect(stateRace.processedDeliveries.filter((d: any) => d.messageId === 'om_race_toB_2')).toHaveLength(1);
    expect(queryHeldRows(dataDir, 'cli_rec_b')).toHaveLength(0);
  }, 45_000);

  it('re-validates live auth, policy, and state on restart: never replays revoked, newly blocked, paused, stopped, human-reset, expired, or cross-bot/cross-chat rows', async () => {
    // ── Scenario A: Revoked admin while B is offline -> drop & revert offline budget grant ──
    {
      writeBots(baseConfigs(
        { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
        { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
      ));
      const procA = await spawnA();
      const procB1 = await spawnB();
      const chat = 'oc_neg_revoked_admin';
      const topic = 'om_neg_revoked_topic';
      await runRounds(procA, procB1, chat, topic, 'om_ra', 1);
      await procA.rpc('deliver_event', {
        senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
        chatId: chat, rootId: topic, messageId: 'om_ra_toA_2', settleMs: 60,
      });
      await procB1.rpc('deliver_event', {
        senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
        chatId: chat, rootId: topic, messageId: 'om_ra_toB_2', settleMs: 60,
      });
      const card = feishuReplies[feishuReplies.length - 1];
      await procB1.gracefulShutdown();

      // Admin approves while B is offline -> row becomes approved=1, budget=2
      await procA.rpc('card_click', {
        operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
        chatId: chat, cardMessageId: card.messageId,
        actionValue: findCardActionValue(card.content, BOT_ROUND_CONTINUE_ACTION),
      });
      expect(queryHeldRows(dataDir, 'cli_rec_b')).toHaveLength(1);

      // Operator REVOKES ou_admin_b from B's allowedUsers BEFORE B restarts!
      writeBots(baseConfigs(
        { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
        {
          allowedUsers: ['ou_new_owner_b'],
          groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
        },
      ));
      const procB2 = await spawnB();
      await new Promise(r => setTimeout(r, 250));
      const st = await procB2.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_a_in_b' });
      expect(st.processedDeliveries).toHaveLength(0);
      expect(st.bucket?.budgetRounds).toBeNull(); // Offline budget grant reverted!
      expect(queryHeldRows(dataDir, 'cli_rec_b')).toHaveLength(0);
      await procB2.gracefulShutdown();
      await procA.gracefulShutdown();
    }

    // ── Scenario B: Newly blocked user (with humans=open), Policy switched to `pause`, Sender bot revoked, Stopped, Human-reset, Expired (>24h), & Cross-bot/Cross-chat isolation ──
    {
      writeBots([
        ...baseConfigs(
          { groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
          { groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
        ),
        {
          name: 'GammaRec',
          larkAppId: 'cli_rec_c',
          larkAppSecret: 'sec_c',
          cliId: 'claude-code',
          allowedUsers: ['ou_admin_c'],
          groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
        },
      ]);
      const procA = await spawnA();
      const procB1 = await spawnB();

      const setupPendingPair = async (chat: string, topic: string, prefix: string) => {
        await runRounds(procA, procB1, chat, topic, prefix, 1);
        await procA.rpc('deliver_event', {
          senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
          chatId: chat, rootId: topic, messageId: `${prefix}_toA_2`, settleMs: 60,
        });
        await procB1.rpc('deliver_event', {
          senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
          chatId: chat, rootId: topic, messageId: `${prefix}_toB_2`, settleMs: 60,
        });
        return feishuReplies[feishuReplies.length - 1];
      };

      const cardBlk = await setupPendingPair('oc_neg_blk', 'om_t_blk', 'om_nb');
      const cardPause = await setupPendingPair('oc_neg_pause', 'om_t_pause', 'om_np');
      const cardBotRev = await setupPendingPair('oc_neg_botrev', 'om_t_botrev', 'om_nr');
      const cardStop = await setupPendingPair('oc_neg_stop', 'om_t_stop', 'om_ns');
      const cardReset = await setupPendingPair('oc_neg_reset', 'om_t_reset', 'om_nh');
      const cardExp = await setupPendingPair('oc_neg_exp', 'om_t_exp', 'om_ne');
      const cardTamper = await setupPendingPair('oc_neg_tamper', 'om_t_tamper', 'om_nt');

      await procB1.gracefulShutdown();

      // Approve offline on A:
      // - cardBlk approved by non-admin ordinary human (valid while blockedUsers empty)
      await procA.rpc('card_click', {
        operatorOpenId: 'ou_member_a', operatorUnionId: 'on_member',
        chatId: 'oc_neg_blk', cardMessageId: cardBlk.messageId,
        actionValue: findCardActionValue(cardBlk.content, BOT_ROUND_CONTINUE_ACTION),
      });
      // - cardPause, cardBotRev, cardReset, cardExp, cardTamper approved by admin
      for (const [chat, card] of [
        ['oc_neg_pause', cardPause],
        ['oc_neg_botrev', cardBotRev],
        ['oc_neg_reset', cardReset],
        ['oc_neg_exp', cardExp],
        ['oc_neg_tamper', cardTamper],
      ] as const) {
        await procA.rpc('card_click', {
          operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
          chatId: chat, cardMessageId: card.messageId,
          actionValue: findCardActionValue(card.content, BOT_ROUND_CONTINUE_ACTION),
        });
      }
      // - cardStop stopped while B offline
      await procA.rpc('card_click', {
        operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
        chatId: 'oc_neg_stop', cardMessageId: cardStop.messageId,
        actionValue: findCardActionValue(cardStop.content, BOT_ROUND_STOP_ACTION),
      });

      // Mutate SQLite & bots.json BEFORE B restarts:
      const db = openDatabaseSyncOrThrow(join(dataDir, BOT_ROUND_GUARD_DB_FILENAME));
      try {
        // 1) Human reset occurred after hold time on oc_neg_reset
        db.prepare('UPDATE bot_round_buckets SET human_reset_at = ? WHERE app_id = ? AND chat_id = ?')
          .run(Date.now() + 10_000, 'cli_rec_b', 'oc_neg_reset');
        // 2) Expire oc_neg_exp > 24h
        const expiredTs = Date.now() - BOT_ROUND_PENDING_TTL_MS - 60_000;
        db.prepare('UPDATE bot_round_held_messages SET held_at = ? WHERE app_id = ? AND chat_id = ?')
          .run(expiredTs, 'cli_rec_b', 'oc_neg_exp');
        // 3) Tamper payload chat_id mismatch on oc_neg_tamper
        db.prepare('UPDATE bot_round_held_messages SET payload_json = ? WHERE app_id = ? AND chat_id = ?')
          .run(JSON.stringify({
            sender: { sender_type: 'app', sender_id: { open_id: 'ou_a_in_b', union_id: 'on_rec_bot_a' } },
            message: { message_id: 'om_nt_toB_2', chat_id: 'oc_wrong_chat' },
          }), 'cli_rec_b', 'oc_neg_tamper');
        // 4) Insert an unrelated 3rd bot (cli_rec_c) approved row in shared SQLite to prove bot isolation
        db.prepare(`
          INSERT INTO bot_round_buckets (app_id, chat_id, topic_key, peer_key, peer_app_id, completed_rounds, budget_rounds, human_reset_at, updated_at)
          VALUES ('cli_rec_c', 'oc_bot_c', 'om_tc', 'ou_a_in_c', 'cli_rec_a', 1, 2, 0, ?)
        `).run(Date.now());
        db.prepare(`
          INSERT INTO bot_round_held_messages (app_id, nonce, message_id, seq, chat_id, topic_key, peer_key, payload_json, held_at, approved, approved_at)
          VALUES ('cli_rec_c', 'nonce_c', 'om_c_keep', 1, 'oc_bot_c', 'om_tc', 'ou_a_in_c', '{}', ?, 1, ?)
        `).run(Date.now(), Date.now());
      } finally {
        db.close();
      }

      // Update B's config before restart:
      // - add blockedUsers containing both a human (`ou_blocked_human_b`, invalidating
      //   the non-admin ordinary human approval on oc_neg_blk) AND set
      //   `trustSameOwnerBots: false` + `oc_neg_botrev: { bots: 'restricted' }`
      //   (genuinely revoking sender bot A's talk authorization on oc_neg_botrev!)
      // - switch oc_neg_pause to pause mode!
      writeBots([
        ...baseConfigs(
          { groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
          {
            trustSameOwnerBots: false,
            blockedUsers: ['ou_blocked_human_b'],
            groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
            chatGroupChatPolicies: {
              oc_neg_pause: { botRounds: { mode: 'pause', maxRounds: 1 } },
              oc_neg_botrev: { bots: 'restricted' },
            },
          },
        ),
        {
          name: 'GammaRec',
          larkAppId: 'cli_rec_c',
          larkAppSecret: 'sec_c',
          cliId: 'claude-code',
          allowedUsers: ['ou_admin_c'],
          groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
        },
      ]);

      // Restart B -> ALL 7 negative-control rows MUST have 0 replays, AND cli_rec_c's row MUST remain untouched!
      const procB2 = await spawnB();
      await new Promise(r => setTimeout(r, 300));
      const stateBlk = await procB2.rpc('get_state', { chatId: 'oc_neg_blk', rootId: 'om_t_blk', peerKey: 'ou_a_in_b' });
      const statePause = await procB2.rpc('get_state', { chatId: 'oc_neg_pause', rootId: 'om_t_pause', peerKey: 'ou_a_in_b' });
      const stateStop = await procB2.rpc('get_state', { chatId: 'oc_neg_stop', rootId: 'om_t_stop', peerKey: 'ou_a_in_b' });

      expect(stateBlk.processedDeliveries).toHaveLength(0);
      expect(stateBlk.bucket?.budgetRounds).toBeNull();   // Revoked by new blockedUsers -> reverted!
      expect(statePause.bucket?.budgetRounds).toBeNull(); // Switched to pause -> reverted!
      expect(stateStop.bucket?.stoppedUntilHuman).toBe(true);
      expect(queryHeldRows(dataDir, 'cli_rec_b')).toHaveLength(0);
      // 3rd bot (cli_rec_c) isolated row in shared SQLite is 100% untouched!
      expect(queryHeldRows(dataDir, 'cli_rec_c')).toEqual([
        expect.objectContaining({ app_id: 'cli_rec_c', message_id: 'om_c_keep', approved: 1 }),
      ]);

      // Follow-up trigger on stopped topic stays dropped!
      await procB2.rpc('deliver_event', {
        senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
        chatId: 'oc_neg_stop', rootId: 'om_t_stop', messageId: 'om_ns_toB_3', settleMs: 80,
      });
      const stateAfterFollow = await procB2.rpc('get_state', { chatId: 'oc_neg_stop', rootId: 'om_t_stop', peerKey: 'ou_a_in_b' });
      expect(stateAfterFollow.processedDeliveries).toHaveLength(0);
    }
  }, 60_000);

  it('preserves approved local and peer messages across replay throws and mid-delivery crashes until durable ACK, with accurate card feedback', async () => {
    writeBots(baseConfigs(
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
    ));
    let procA = await spawnA();
    let procB = await spawnB();

    // ── Sub-case 1: Local replay throws + Peer replay throws -> both rows stay durable, card reports orange deferred, restarts deliver strictly once ──
    const chatErr = 'oc_err_both';
    const topicErr = 'om_t_err';
    await runRounds(procA, procB, chatErr, topicErr, 'om_eb', 1);
    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatErr, rootId: topicErr, messageId: 'om_eb_toA_2', settleMs: 60,
    });
    await procB.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chatErr, rootId: topicErr, messageId: 'om_eb_toB_2', settleMs: 60,
    });
    const cardErr = feishuReplies[feishuReplies.length - 1];
    await procA.rpc('set_faults', { failReplayCount: 1 });
    await procB.rpc('set_faults', { failReplayCount: 1 });

    const clickErr = await procA.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chatErr, cardMessageId: cardErr.messageId,
      actionValue: findCardActionValue(cardErr.content, BOT_ROUND_CONTINUE_ACTION),
    });
    expect(clickErr.response?.header?.template).toBe('orange');
    // Both approved rows MUST remain durable in SQLite (NOT deleted on failed replay!)
    expect(queryHeldRows(dataDir, 'cli_rec_a')).toEqual([
      expect.objectContaining({ message_id: 'om_eb_toA_2', approved: 1 }),
    ]);
    expect(queryHeldRows(dataDir, 'cli_rec_b')).toEqual([
      expect.objectContaining({ message_id: 'om_eb_toB_2', approved: 1 }),
    ]);

    // Restart both A and B -> each auto-recovers its own row strictly ONCE and ACKs!
    await procA.gracefulShutdown();
    await procB.gracefulShutdown();
    procA = await spawnA();
    procB = await spawnB();
    const stateARec = await waitFor(
      () => procA.rpc('get_state', { chatId: chatErr, rootId: topicErr, peerKey: 'ou_b_in_a' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_eb_toA_2'),
    );
    const stateBRec = await waitFor(
      () => procB.rpc('get_state', { chatId: chatErr, rootId: topicErr, peerKey: 'ou_a_in_b' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_eb_toB_2'),
    );
    expect(stateARec.processedDeliveries.filter((d: any) => d.messageId === 'om_eb_toA_2')).toHaveLength(1);
    expect(stateBRec.processedDeliveries.filter((d: any) => d.messageId === 'om_eb_toB_2')).toHaveLength(1);
    expect(queryHeldRows(dataDir)).toHaveLength(0);

    // ── Sub-case 2: Crash AFTER acquiring delivery lease and BEFORE ACK (both peer crash AND local crash) ──
    const chatCrash = 'oc_crash_ack';
    const topicCrash = 'om_t_cack';
    await runRounds(procA, procB, chatCrash, topicCrash, 'om_ca', 1);
    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatCrash, rootId: topicCrash, messageId: 'om_ca_toA_2', settleMs: 60,
    });
    await procB.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chatCrash, rootId: topicCrash, messageId: 'om_ca_toB_2', settleMs: 60,
    });
    const cardCrash = feishuReplies[feishuReplies.length - 1];
    // Crash B right after leasing its approved row before ACK, AND crash A right after committing approval & leasing local row!
    await procB.rpc('set_faults', { crashBeforeAck: true });
    await procA.rpc('set_faults', { crashBeforeAck: true });
    await expect(procA.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chatCrash, cardMessageId: cardCrash.messageId,
      actionValue: findCardActionValue(cardCrash.content, BOT_ROUND_CONTINUE_ACTION),
    })).rejects.toThrow();

    // Both rows survived crash in SQLite (approved = 1)
    expect(queryHeldRows(dataDir, 'cli_rec_a')).toEqual([
      expect.objectContaining({ message_id: 'om_ca_toA_2', approved: 1 }),
    ]);
    expect(queryHeldRows(dataDir, 'cli_rec_b')).toEqual([
      expect.objectContaining({ message_id: 'om_ca_toB_2', approved: 1 }),
    ]);

    // Restart both A and B -> dead owner leases are reclaimed automatically and each message delivers ONCE!
    await procB.gracefulShutdown();
    const procA2 = await spawnA();
    const procB2 = await spawnB();
    const stA2 = await waitFor(
      () => procA2.rpc('get_state', { chatId: chatCrash, rootId: topicCrash, peerKey: 'ou_b_in_a' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_ca_toA_2'),
    );
    const stB2 = await waitFor(
      () => procB2.rpc('get_state', { chatId: chatCrash, rootId: topicCrash, peerKey: 'ou_a_in_b' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_ca_toB_2'),
    );
    expect(stA2.processedDeliveries.filter((d: any) => d.messageId === 'om_ca_toA_2')).toHaveLength(1);
    expect(stB2.processedDeliveries.filter((d: any) => d.messageId === 'om_ca_toB_2')).toHaveLength(1);
    expect(queryHeldRows(dataDir)).toHaveLength(0);
  }, 60_000);

  it('recovers crash-interrupted confirm card and durable-primary resume across two real OS processes', async () => {
    writeBots(baseConfigs(
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
    ));
    const procA1 = await spawnA({ primaryMode: true });
    const procB1 = await spawnB({ primaryMode: true });

    const chatPri = 'oc_pri_mp';
    const topicPri = 'om_t_pri';
    await runRounds(procA1, procB1, chatPri, topicPri, 'om_pm', 1);

    // Inject transient Feishu 503 right before A emits its round-2 confirm card in durable-primary mode
    failNextMockReplies = 1;
    await procA1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatPri, rootId: topicPri, messageId: 'om_pm_toA_2', settleMs: 60,
    });
    expect(feishuReplies).toHaveLength(0);
    // Hard-crash A BEFORE any retry runs!
    await procA1.hardCrash();

    // Restart A in durable-primary mode -> startup recovery emits confirm card ONCE without needing new messages!
    const procA2 = await spawnA({ primaryMode: true });
    await waitFor(async () => feishuReplies.length, len => len >= 1);
    expect(feishuReplies).toHaveLength(1);
    expect(feishuReplies[0].appId).toBe('cli_rec_a');
    expect(feishuReplies[0].uuid).toMatch(/^u_[0-9a-f]{32}$/);

    // Now B receives round-2 trigger -> coalesces cleanly under A's confirmed-sent card (still only 1 card!)
    await procB1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chatPri, rootId: topicPri, messageId: 'om_pm_toB_2', settleMs: 60,
    });
    expect(feishuReplies).toHaveLength(1);

    // Take B offline, click Continue on A -> A resumes om_pm_toA_2 via durable primary inbox; restarting B resumes om_pm_toB_2 ONCE!
    await procB1.gracefulShutdown();
    const cardPri = feishuReplies[0];
    const clickPri = await procA2.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chatPri, cardMessageId: cardPri.messageId,
      actionValue: findCardActionValue(cardPri.content, BOT_ROUND_CONTINUE_ACTION),
    });
    expect(clickPri.response?.header?.template).toBe('green');
    const stA = await waitFor(
      () => procA2.rpc('get_state', { chatId: chatPri, rootId: topicPri, peerKey: 'ou_b_in_a' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_pm_toA_2'),
    );
    expect(stA.processedDeliveries.filter((d: any) => d.messageId === 'om_pm_toA_2')).toHaveLength(1);

    const procB2 = await spawnB({ primaryMode: true });
    const stB = await waitFor(
      () => procB2.rpc('get_state', { chatId: chatPri, rootId: topicPri, peerKey: 'ou_a_in_b' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_pm_toB_2'),
    );
    expect(stB.processedDeliveries.filter((d: any) => d.messageId === 'om_pm_toB_2')).toHaveLength(1);
    expect(queryHeldRows(dataDir)).toHaveLength(0);
  }, 60_000);

  it('rejects stray HTTP probes, wrong paths, empty bodies, and malformed JSON cleanly on mock Feishu server while keeping strict valid-request assertions', async () => {
    const baseUrl = mockFeishuUrl.replace(/\/reply$/, '');
    const getRoot = await loopbackFetch(`${baseUrl}/`, { method: 'GET' });
    expect(getRoot.status).toBe(404);
    const getReply = await loopbackFetch(mockFeishuUrl, { method: 'GET' });
    expect(getReply.status).toBe(404);
    const postWrongPath = await loopbackFetch(`${baseUrl}/other`, { method: 'POST', body: '{}' });
    expect(postWrongPath.status).toBe(404);
    const postEmpty = await loopbackFetch(mockFeishuUrl, { method: 'POST', body: '' });
    expect(postEmpty.status).toBe(400);
    const postBadJson = await loopbackFetch(mockFeishuUrl, { method: 'POST', body: '{not-valid-json' });
    expect(postBadJson.status).toBe(400);
    const postMissingFields = await loopbackFetch(mockFeishuUrl, { method: 'POST', body: JSON.stringify({ foo: 'bar' }) });
    expect(postMissingFields.status).toBe(400);
    expect(feishuReplies).toHaveLength(0);

    // Valid POST still succeeds and records strictly structured fields
    const valid = await loopbackFetch(mockFeishuUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        appId: 'cli_valid',
        pid: 1234,
        targetMessageId: 'om_target_1',
        msgType: 'interactive',
        content: '{"ok":true}',
        replyInThread: true,
      }),
    });
    expect(valid.status).toBe(200);
    const validBody = await valid.json() as { message_id: string };
    expect(validBody.message_id).toMatch(/^om_rec_card_/);
    expect(feishuReplies).toHaveLength(1);
    expect(feishuReplies[0]).toMatchObject({
      appId: 'cli_valid',
      targetMessageId: 'om_target_1',
      msgType: 'interactive',
      replyInThread: true,
    });
  });

  it('Items 1 & 2 (two-process live OS fencing): two live processes for the same appId never double-dispatch an approved row AND never release each other in-flight turn past N=1, while hard crash reclaims cleanly', async () => {
    writeBots(baseConfigs(
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
    ));
    const procA1 = await spawnA();
    const procB = await spawnB();

    // ── Item 1: Two live OS processes sharing SQLite concurrently recover the SAME approved row -> strictly 1 actual dispatch! ──
    const chatL1 = 'oc_mp_item1';
    const topicL1 = 'om_t_mp1';
    await runRounds(procA1, procB, chatL1, topicL1, 'om_mp1', 1);
    await procA1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatL1, rootId: topicL1, messageId: 'om_mp1_toA_2', settleMs: 60,
    });
    await procB.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chatL1, rootId: topicL1, messageId: 'om_mp1_toB_2', settleMs: 60,
    });
    const cardL1 = feishuReplies[feishuReplies.length - 1];
    // Take B offline, approve while B offline so om_mp1_toB_2 is approved=1 in SQLite
    await procB.gracefulShutdown();
    await procA1.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chatL1, cardMessageId: cardL1.messageId,
      actionValue: findCardActionValue(cardL1.content, BOT_ROUND_CONTINUE_ACTION),
    });
    expect(queryHeldRows(dataDir, 'cli_rec_b')).toEqual([
      expect.objectContaining({ message_id: 'om_mp1_toB_2', approved: 1 }),
    ]);

    // Boot TWO live OS processes for cli_rec_b concurrently (with slow delivery so overlap is guaranteed!)
    const [procB1, procB2] = await Promise.all([
      spawnB(),
      spawnB({ skipDescriptor: true }),
    ]);
    await procB1.rpc('set_faults', { slowReplayMs: 300 });
    await procB2.rpc('set_faults', { slowReplayMs: 300 });
    await Promise.all([
      procB1.rpc('trigger_startup_recovery'),
      procB2.rpc('trigger_startup_recovery'),
    ]);
    await new Promise(r => setTimeout(r, 450));
    const stB1 = await procB1.rpc('get_state', { chatId: chatL1, rootId: topicL1, peerKey: 'ou_a_in_b' });
    const stB2 = await procB2.rpc('get_state', { chatId: chatL1, rootId: topicL1, peerKey: 'ou_a_in_b' });
    const totalDispatchesB = [
      ...stB1.processedDeliveries.filter((d: any) => d.messageId === 'om_mp1_toB_2'),
      ...stB2.processedDeliveries.filter((d: any) => d.messageId === 'om_mp1_toB_2'),
    ];
    expect(totalDispatchesB).toHaveLength(1);
    expect(queryHeldRows(dataDir, 'cli_rec_b')).toHaveLength(0);
    await procB2.gracefulShutdown();
    await procB1.gracefulShutdown();

    // ── Item 2A: Live A1 holds M1 in-flight (N=1), M2 deferred -> second live OS process A2 boots -> M1 NOT released, M2 NOT dispatched! ──
    const chatL2 = 'oc_mp_item2_live';
    const topicL2 = 'om_t_mp2_live';
    await procA1.rpc('set_faults', { holdInFlightIds: ['om_if_m1'] });
    await procA1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatL2, rootId: topicL2, messageId: 'om_if_m1', settleMs: 60,
    });
    await procA1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatL2, rootId: topicL2, messageId: 'om_if_m2', settleMs: 60,
    });
    const cardsBeforeA2 = feishuReplies.length;
    // Boot live second process A2 (runs full recoverPendingBotRoundStateOnStartup!)
    const procA2 = await spawnA({ skipDescriptor: true });
    await new Promise(r => setTimeout(r, 250));
    const stA1Mid = await procA1.rpc('get_state', { chatId: chatL2, rootId: topicL2, peerKey: 'ou_b_in_a' });
    const stA2Mid = await procA2.rpc('get_state', { chatId: chatL2, rootId: topicL2, peerKey: 'ou_b_in_a' });
    // M2 MUST NOT have been dispatched on either live process!
    expect(stA1Mid.processedDeliveries.filter((d: any) => d.messageId === 'om_if_m2')).toHaveLength(0);
    expect(stA2Mid.processedDeliveries.filter((d: any) => d.messageId === 'om_if_m2')).toHaveLength(0);

    // Complete held M1 on A1 -> completedRounds === 1 and Confirm Card #1 (1/1) emits holding M2 (budget NOT overshot!)
    await procA1.rpc('complete_held_turn', { messageId: 'om_if_m1' });
    await waitFor(async () => feishuReplies.length, len => len > cardsBeforeA2);
    const stA1After = await procA1.rpc('get_state', { chatId: chatL2, rootId: topicL2, peerKey: 'ou_b_in_a' });
    expect(stA1After.bucket?.completedRounds).toBe(1);
    expect(stA1After.processedDeliveries.filter((d: any) => d.messageId === 'om_if_m2')).toHaveLength(0);
    await procA2.gracefulShutdown();

    // ── Item 2B: Hard-crash A1 while holding M1 in-flight -> restarted A3 detects dead PID, releases M1, promotes & delivers M2 strictly ONCE! ──
    const chatL2Crash = 'oc_mp_item2_crash';
    const topicL2Crash = 'om_t_mp2_crash';
    await procA1.rpc('set_faults', { holdInFlightIds: ['om_ifc_m1'] });
    await procA1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatL2Crash, rootId: topicL2Crash, messageId: 'om_ifc_m1', settleMs: 60,
    });
    await procA1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chatL2Crash, rootId: topicL2Crash, messageId: 'om_ifc_m2', settleMs: 60,
    });
    await procA1.hardCrash();

    const procA3 = await spawnA();
    const stA3 = await waitFor(
      () => procA3.rpc('get_state', { chatId: chatL2Crash, rootId: topicL2Crash, peerKey: 'ou_b_in_a' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_ifc_m2'),
    );
    expect(stA3.processedDeliveries.filter((d: any) => d.messageId === 'om_ifc_m2')).toHaveLength(1);
    expect(stA3.bucket?.completedRounds).toBe(1);
  }, 60_000);

  it('Item 3 (two-process overflow): Continue +1 approves only 1 message per side, preserves excess unapproved messages across restarts, and delivers them strictly once after Card #2', async () => {
    writeBots(baseConfigs(
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
    ));
    let procA = await spawnA();
    let procB = await spawnB();
    const chat = 'oc_mp_item3';
    const topic = 'om_t_mp3';

    await runRounds(procA, procB, chat, topic, 'om_ov', 1);
    // Queue TWO excess messages on BOTH A and B under Card #1!
    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chat, rootId: topic, messageId: 'om_ov_toA_2', settleMs: 60,
    });
    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chat, rootId: topic, messageId: 'om_ov_toA_3', settleMs: 60,
    });
    await procB.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chat, rootId: topic, messageId: 'om_ov_toB_2', settleMs: 60,
    });
    await procB.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chat, rootId: topic, messageId: 'om_ov_toB_3', settleMs: 60,
    });
    expect(feishuReplies).toHaveLength(1);
    const card1 = feishuReplies[0];

    // Click Continue (+1) on Card #1 -> delivers ONLY om_ov_toA_2 & om_ov_toB_2, then emits Card #2 for om_ov_toA_3 & om_ov_toB_3!
    const click1 = await procA.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chat, cardMessageId: card1.messageId,
      actionValue: findCardActionValue(card1.content, BOT_ROUND_CONTINUE_ACTION),
    });
    expect(click1.response?.header?.template).toBe('green');
    await waitFor(
      () => procB.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_a_in_b' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_ov_toB_2'),
    );
    await waitFor(async () => feishuReplies.length, len => len >= 2);
    const stA1 = await procA.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_b_in_a' });
    const stB1 = await procB.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_a_in_b' });
    expect(stA1.processedDeliveries.filter((d: any) => d.messageId === 'om_ov_toA_2')).toHaveLength(1);
    expect(stA1.processedDeliveries.filter((d: any) => d.messageId === 'om_ov_toA_3')).toHaveLength(0);
    expect(stB1.processedDeliveries.filter((d: any) => d.messageId === 'om_ov_toB_2')).toHaveLength(1);
    expect(stB1.processedDeliveries.filter((d: any) => d.messageId === 'om_ov_toB_3')).toHaveLength(0);

    // Restart BOTH A and B BEFORE clicking Card #2 -> om_ov_toA_3 & om_ov_toB_3 stay preserved and NOT auto-dispatched!
    await procA.gracefulShutdown();
    await procB.gracefulShutdown();
    procA = await spawnA();
    procB = await spawnB();
    await new Promise(r => setTimeout(r, 250));
    const stARestart = await procA.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_b_in_a' });
    const stBRestart = await procB.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_a_in_b' });
    expect(stARestart.processedDeliveries).toHaveLength(0);
    expect(stBRestart.processedDeliveries).toHaveLength(0);

    // Click Continue (+1) on Card #2 -> delivers om_ov_toA_3 & om_ov_toB_3 strictly ONCE each!
    const card2 = feishuReplies[feishuReplies.length - 1];
    const clickTargetProc = card2.appId === 'cli_rec_a' ? procA : procB;
    const clickOperatorOpenId = card2.appId === 'cli_rec_a' ? 'ou_admin_a' : 'ou_admin_b';
    const click2 = await clickTargetProc.rpc('card_click', {
      operatorOpenId: clickOperatorOpenId, operatorUnionId: 'on_admin',
      chatId: chat, cardMessageId: card2.messageId,
      actionValue: findCardActionValue(card2.content, BOT_ROUND_CONTINUE_ACTION),
    });
    expect(click2.response?.header?.template).toBe('green');
    const stA2 = await waitFor(
      () => procA.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_b_in_a' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_ov_toA_3'),
    );
    const stB2 = await waitFor(
      () => procB.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'ou_a_in_b' }),
      s => s.processedDeliveries.some((d: any) => d.messageId === 'om_ov_toB_3'),
    );
    expect(stA2.processedDeliveries.filter((d: any) => d.messageId === 'om_ov_toA_3')).toHaveLength(1);
    expect(stB2.processedDeliveries.filter((d: any) => d.messageId === 'om_ov_toB_3')).toHaveLength(1);
    expect(stA2.bucket?.completedRounds).toBe(3);
    expect(stB2.bucket?.completedRounds).toBe(3);
    expect(queryHeldRows(dataDir)).toHaveLength(0);
  }, 60_000);

  it('Item 5 (two-process scoped human reset): authorized human on online A suppresses stale pre-interjection replay on offline B ONLY for the exact pair/chat/topic, rejects unauthorized human on B, and leaves all other pairs/topics/chats/main-timeline intact', async () => {
    recordBotUnionId(dataDir, 'cli_rec_c', 'on_rec_bot_c');
    writeBotAdminUnions(dataDir, 'cli_rec_c', {
      fingerprint: adminListFingerprint(['ou_admin_c']),
      admins: ['on_admin'], exact: true, owner: 'on_admin', updatedAt: Date.now(),
    });
    writeBots([
      ...baseConfigs(
        // A allows any human (`open`), whereas B restricts humans (`restricted`, admin only)!
        { groupChatPolicy: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
        { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
      ),
      {
        name: 'GammaRec',
        larkAppId: 'cli_rec_c',
        larkAppSecret: 'sec_c',
        cliId: 'claude-code',
        allowedUsers: ['ou_admin_c'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
      },
    ]);

    const procA = await spawnA();
    const procB1 = await spawnB();
    const procC = await RecoveryDaemonClient.spawn({
      appId: 'cli_rec_c', botOpenId: 'ou_self_c', botUnionId: 'on_rec_bot_c',
      homeDir, dataDir, botsConfigPath, mockFeishuUrl,
    });
    nodes.push(procC);

    const setupPendingAB = async (chatId: string, rootId: string | undefined, prefix: string) => {
      await procA.rpc('deliver_event', {
        senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
        chatId, rootId, messageId: `${prefix}_toA_1`, settleMs: 40,
      });
      await procB1.rpc('deliver_event', {
        senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
        chatId, rootId, messageId: `${prefix}_toB_1`, settleMs: 40,
      });
      await procA.rpc('deliver_event', {
        senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
        chatId, rootId, messageId: `${prefix}_toA_2`, settleMs: 60,
      });
      await procB1.rpc('deliver_event', {
        senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
        chatId, rootId, messageId: `${prefix}_toB_2`, settleMs: 60,
      });
      return feishuReplies[feishuReplies.length - 1];
    };

    // 1) Target (oc_hr1, om_t1) pair A <-> B
    const cardTarget = await setupPendingAB('oc_hr1', 'om_t1', 'om_hr_tgt');
    // 2) Sibling topic (oc_hr1, om_t2) pair A <-> B
    const cardTopic2 = await setupPendingAB('oc_hr1', 'om_t2', 'om_hr_t2');
    // 3) Different chat (oc_hr2, om_t1) pair A <-> B
    const cardChat2 = await setupPendingAB('oc_hr2', 'om_t1', 'om_hr_c2');
    // 4) Main timeline (oc_hr1, undefined) pair A <-> B
    const cardMain = await setupPendingAB('oc_hr1', undefined, 'om_hr_main');
    // 5) Different pair C <-> B in the EXACT SAME (oc_hr1, om_t1)!
    await procC.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_c', senderUnionId: 'on_rec_bot_b',
      chatId: 'oc_hr1', rootId: 'om_t1', messageId: 'om_hr_cb_toC_1', settleMs: 40,
    });
    await procB1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_c_in_b', senderUnionId: 'on_rec_bot_c',
      chatId: 'oc_hr1', rootId: 'om_t1', messageId: 'om_hr_cb_toB_1', settleMs: 40,
    });
    await procC.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_c', senderUnionId: 'on_rec_bot_b',
      chatId: 'oc_hr1', rootId: 'om_t1', messageId: 'om_hr_cb_toC_2', settleMs: 60,
    });
    await procB1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_c_in_b', senderUnionId: 'on_rec_bot_c',
      chatId: 'oc_hr1', rootId: 'om_t1', messageId: 'om_hr_cb_toB_2', settleMs: 60,
    });
    const cardCB = feishuReplies[feishuReplies.length - 1];

    // Sub-case A: Unauthorized-on-B human (allowed on A via humans=open, NOT allowed on B!) speaks in A's (oc_hr1, om_t1) while B offline!
    const cardUnauth = await setupPendingAB('oc_hr_unauth', 'om_t_unauth', 'om_hr_unauth');
    await procB1.gracefulShutdown();

    // Approve ALL 6 pairs while B is offline
    for (const [proc, opId, chatId, card] of [
      [procA, 'ou_admin_a', 'oc_hr1', cardTarget],
      [procA, 'ou_admin_a', 'oc_hr1', cardTopic2],
      [procA, 'ou_admin_a', 'oc_hr2', cardChat2],
      [procA, 'ou_admin_a', 'oc_hr1', cardMain],
      [procC, 'ou_admin_c', 'oc_hr1', cardCB],
      [procA, 'ou_admin_a', 'oc_hr_unauth', cardUnauth],
    ] as const) {
      await proc.rpc('card_click', {
        operatorOpenId: opId, operatorUnionId: 'on_admin',
        chatId, cardMessageId: card.messageId,
        actionValue: findCardActionValue(card.content, BOT_ROUND_CONTINUE_ACTION),
      });
    }

    // While B is offline:
    //  - Unauthorized-on-B guest speaks in A's (oc_hr_unauth, om_t_unauth)
    await procA.rpc('deliver_event', {
      senderType: 'user', senderOpenId: 'ou_guest_a', senderUnionId: 'on_guest_only',
      chatId: 'oc_hr_unauth', rootId: 'om_t_unauth', messageId: 'om_h_guest_1',
      text: 'guest comment on A', mentionBot: false, settleMs: 80,
    });
    //  - Authorized admin speaks ONLY in A's target (oc_hr1, om_t1)
    await procA.rpc('deliver_event', {
      senderType: 'user', senderOpenId: 'ou_admin_a', senderUnionId: 'on_admin',
      chatId: 'oc_hr1', rootId: 'om_t1', messageId: 'om_h_admin_1',
      text: 'admin interjection on A', mentionBot: false, settleMs: 80,
    });

    // Restart B -> wait for all 5 expected intact controls to replay.
    // Wait for the EXACT expected IDs (not a bare count>=5), because startup
    // replay is sequential and the five controls span chats/topics; under
    // hosted-runner load a count threshold can resolve before the last row
    // (e.g. the oc_hr2 control) is replayed.
    const expectedReplayIds = [
      'om_hr_t2_toB_2',
      'om_hr_c2_toB_2',
      'om_hr_main_toB_2',
      'om_hr_cb_toB_2',
      'om_hr_unauth_toB_2',
    ];
    const procB2 = await spawnB();
    const stB2 = await waitFor(
      () => procB2.rpc('get_state', { chatId: 'oc_hr1', rootId: 'om_t1', peerKey: 'ou_a_in_b' }),
      s => expectedReplayIds.every(id =>
        (s.processedDeliveries ?? []).some((d: any) => d.messageId === id)),
      30_000,
    );
    const replayedIds = stB2.processedDeliveries.map((d: any) => d.messageId);
    // Target (oc_hr1, om_t1, A <-> B) MUST have 0 replays and reset bucket!
    expect(replayedIds).not.toContain('om_hr_tgt_toB_2');
    expect(stB2.bucket?.completedRounds).toBe(0);
    // ALL 4 scope-isolation controls + unauthorized-human control MUST have replayed strictly ONCE each!
    expect(replayedIds.filter((id: string) => id === 'om_hr_t2_toB_2')).toHaveLength(1);
    expect(replayedIds.filter((id: string) => id === 'om_hr_c2_toB_2')).toHaveLength(1);
    expect(replayedIds.filter((id: string) => id === 'om_hr_main_toB_2')).toHaveLength(1);
    expect(replayedIds.filter((id: string) => id === 'om_hr_cb_toB_2')).toHaveLength(1);
    expect(replayedIds.filter((id: string) => id === 'om_hr_unauth_toB_2')).toHaveLength(1);

    // Post-reset new message from A to B in (oc_hr1, om_t1) runs cleanly as Round 1!
    await procB2.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: 'oc_hr1', rootId: 'om_t1', messageId: 'om_hr_tgt_after_reset', settleMs: 80,
    });
    const stB2After = await procB2.rpc('get_state', { chatId: 'oc_hr1', rootId: 'om_t1', peerKey: 'ou_a_in_b' });
    expect(stB2After.processedDeliveries.filter((d: any) => d.messageId === 'om_hr_tgt_after_reset')).toHaveLength(1);
    expect(stB2After.bucket?.completedRounds).toBe(1);
  }, 60_000);

  it('Primary (two-process slow preprocessing & early non-admitted return): live owner A1 keeps M1 slot reserved before turnId registration across second live process A2, emits confirm card once M1 completes, and releases cleanly on early non-admitted return', async () => {
    writeBots(baseConfigs(
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
    ));
    const procA1 = await spawnA();
    const procA2 = await spawnA({ skipDescriptor: true });

    const chat = 'oc_prim_2p';
    const topicSlow = 'om_t_slow_2p';
    const topicEarly = 'om_t_early_2p';

    // 1) A1 holds M1 in slow preprocessing BEFORE turnId registration (isBotRoundTurnActive returns 'unknown')
    await procA1.rpc('set_faults', { slowPreprocessHoldIds: ['om_slow_m1'] });
    await procA1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chat, rootId: topicSlow, messageId: 'om_slow_m1', settleMs: 60,
    });
    const stA1Mid = await procA1.rpc('get_state', { chatId: chat, rootId: topicSlow, peerKey: 'cli_rec_b' });
    expect(stA1Mid.processedDeliveries.map((d: any) => d.messageId)).toEqual(['om_slow_m1']);
    expect(stA1Mid.bucket?.completedRounds).toBe(0);

    // Backdate admitted_at by >30s (past BOT_ROUND_DISPATCH_GRACE_MS) while A1 is STILL alive!
    const db = openDatabaseSyncOrThrow(join(dataDir, BOT_ROUND_GUARD_DB_FILENAME));
    try {
      db.prepare('UPDATE bot_round_admitted_turns SET admitted_at = ? WHERE app_id = ? AND trigger_message_id = ?')
        .run(Date.now() - 45_000, 'cli_rec_a', 'om_slow_m1');
    } finally {
      db.close();
    }

    // Second live OS process A2 receives M2 -> MUST NOT preempt live A1 or dispatch M2!
    await procA2.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chat, rootId: topicSlow, messageId: 'om_slow_m2', settleMs: 80,
    });
    const stA2Mid = await procA2.rpc('get_state', { chatId: chat, rootId: topicSlow, peerKey: 'cli_rec_b' });
    expect(stA2Mid.processedDeliveries).toHaveLength(0);

    // Once M1 finishes on A1 -> completedRounds=1 and Confirm Card emits holding M2 (never auto-dispatched!)
    await procA1.rpc('complete_held_turn', { messageId: 'om_slow_m1' });
    await waitFor(() => Promise.resolve(feishuReplies.length), n => n >= 1);
    const stA1After = await procA1.rpc('get_state', { chatId: chat, rootId: topicSlow, peerKey: 'cli_rec_b' });
    expect(stA1After.bucket?.completedRounds).toBe(1);
    expect(stA1After.processedDeliveries.map((d: any) => d.messageId)).toEqual(['om_slow_m1']);
    expect(stA2Mid.processedDeliveries).toHaveLength(0);
    expect(queryHeldRows(dataDir, 'cli_rec_a')).toEqual([
      expect.objectContaining({ message_id: 'om_slow_m2', approved: 0 }),
    ]);

    // 2) Separate topic: early non-admitted return (`admitted = false`) releases slot cleanly with completedRounds=0 so M2 runs once!
    await procA1.rpc('set_faults', { earlyReturnNoAdmitIds: ['om_early_m1'] });
    await procA1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chat, rootId: topicEarly, messageId: 'om_early_m1', settleMs: 60,
    });
    await procA1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chat, rootId: topicEarly, messageId: 'om_early_m2', settleMs: 80,
    });
    const stEarly = await procA1.rpc('get_state', { chatId: chat, rootId: topicEarly, peerKey: 'cli_rec_b' });
    expect(stEarly.processedDeliveries.filter((d: any) => d.messageId === 'om_early_m2')).toHaveLength(1);
    expect(stEarly.bucket?.completedRounds).toBe(1);
  }, 60_000);

  it('Review 6521950345 Item 1 (two-process live gap & restart): human reset during already-leased approved replay drops old message on BOTH sides without consuming new-cycle budget, across live callback delay AND restart', async () => {
    writeBots(baseConfigs(
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
      { groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } } },
    ));
    const procA = await spawnA();
    const procB1 = await spawnB();

    const chat = 'oc_gap_2p';
    const topic = 'om_t_gap_2p';
    await runRounds(procA, procB1, chat, topic, 'om_g2p', 1);
    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chat, rootId: topic, messageId: 'om_g2p_toA_2', settleMs: 60,
    });
    await procB1.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chat, rootId: topic, messageId: 'om_g2p_toB_2', settleMs: 60,
    });
    const card = feishuReplies[feishuReplies.length - 1];

    // Delay BOTH A and B right AFTER leaseApprovedHeldMessages and BEFORE resumeBotRoundMessage runs!
    await procA.rpc('set_faults', { slowReplayMs: 350 });
    await procB1.rpc('set_faults', { slowReplayMs: 350 });

    // Start Continue click (leases BOTH A's and B's approved rows immediately, then pauses 350ms before final admission)
    const clickPromise = procA.rpc('card_click', {
      operatorOpenId: 'ou_admin_a', operatorUnionId: 'on_admin',
      chatId: chat, cardMessageId: card.messageId,
      actionValue: findCardActionValue(card.content, BOT_ROUND_CONTINUE_ACTION),
    });

    // While BOTH leased rows are mid-gap (after lease, before final admission), authorized human speaks on A!
    await new Promise(r => setTimeout(r, 120));
    await procA.rpc('deliver_event', {
      senderType: 'user', senderOpenId: 'ou_admin_a', senderUnionId: 'on_admin',
      chatId: chat, rootId: topic, messageId: 'om_g2p_human_interject',
      text: 'human takes over mid-replay', mentionBot: false, settleMs: 80,
    });
    await clickPromise;
    await new Promise(r => setTimeout(r, 250));

    // NEITHER A nor B may have dispatched the stale pre-reset approved message!
    const stA = await procA.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'cli_rec_b' });
    const stB = await procB1.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'cli_rec_a' });
    expect(stA.processedDeliveries.filter((d: any) => d.messageId === 'om_g2p_toA_2')).toHaveLength(0);
    expect(stB.processedDeliveries.filter((d: any) => d.messageId === 'om_g2p_toB_2')).toHaveLength(0);
    expect(stA.bucket?.completedRounds).toBe(0);
    expect(stB.bucket?.completedRounds).toBe(0);

    // Restart B (new OS process) -> stale message STILL never replays, and fresh post-reset message runs cleanly as Round 1!
    await procB1.gracefulShutdown();
    const procB2 = await spawnB();
    await new Promise(r => setTimeout(r, 200));
    const stB2Pre = await procB2.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'cli_rec_a' });
    expect(stB2Pre.processedDeliveries.filter((d: any) => d.messageId === 'om_g2p_toB_2')).toHaveLength(0);

    await procA.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_b_in_a', senderUnionId: 'on_rec_bot_b',
      chatId: chat, rootId: topic, messageId: 'om_g2p_new_toA_1', settleMs: 80,
    });
    await procB2.rpc('deliver_event', {
      senderType: 'app', senderOpenId: 'ou_a_in_b', senderUnionId: 'on_rec_bot_a',
      chatId: chat, rootId: topic, messageId: 'om_g2p_new_toB_1', settleMs: 80,
    });
    const stAFinal = await procA.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'cli_rec_b' });
    const stBFinal = await procB2.rpc('get_state', { chatId: chat, rootId: topic, peerKey: 'cli_rec_a' });
    expect(stAFinal.processedDeliveries.filter((d: any) => d.messageId === 'om_g2p_new_toA_1')).toHaveLength(1);
    expect(stBFinal.processedDeliveries.filter((d: any) => d.messageId === 'om_g2p_new_toB_1')).toHaveLength(1);
    expect(stAFinal.bucket?.completedRounds).toBe(1);
    expect(stBFinal.bucket?.completedRounds).toBe(1);
  }, 60_000);
});
