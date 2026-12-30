import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import {
  notePersonalSubstituteOwnerOutbound,
  commitPersonalSubstituteOwnerOutbound,
  rollbackPersonalSubstituteOwnerOutbound,
  isPersonalSubstituteOwnerOutboundEcho,
} from '../src/services/personal-substitute-state-store.js';
import {
  noteOwnerSendProvenancePrePost,
  commitOwnerSendProvenancePrePost,
  rollbackOwnerSendProvenancePrePost,
  isRecordedOwnerSendProvenance,
} from '../src/services/owner-send-provenance-store.js';
import { NativeOwnerSendService } from '../src/core/native-owner-send.js';

const APP = 'cli_v7_probe';
const OWNER = { openId: 'ou_v7_owner', unionId: 'on_v7_owner' };
const SENDER = { sender_type: 'user', sender_id: { open_id: OWNER.openId, union_id: OWNER.unionId } };
const BASE = 1_768_300_000_000;
const body = (text: string) => JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text }]] } });
const tmp = (name: string) => mkdtempSync(join(tmpdir(), name));
const evidenceStepScript = fileURLToPath(new URL('./fixtures/native-owner-send-evidence-step.ts', import.meta.url));
const pairEvidenceStepScript = fileURLToPath(new URL('./fixtures/native-owner-send-evidence-pair-step.ts', import.meta.url));
function runEvidenceStep(mode: string, kind: string, dir: string, handlePath = ''): string {
  const result = spawnSyncTsScript(evidenceStepScript, [mode, kind, dir, handlePath], {
    env: process.env, encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`${kind}/${mode} failed (${result.status}): ${result.stderr}`);
  return result.stdout.trim();
}
function runPairEvidenceStep(mode: string, dir: string): string {
  const result = spawnSyncTsScript(pairEvidenceStepScript, [mode, dir], { env: process.env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`pair/${mode} failed (${result.status}): ${result.stderr}`);
  return result.stdout.trim();
}

function provNote(dir: string, requestKey: string, chatIds: string[], content: string, now: number) {
  const result = noteOwnerSendProvenancePrePost(dir, {
    requestKey, originAppId: APP, kind: 'native_owner_send', chatIds,
    msgType: 'post', content, owner: OWNER, now,
  });
  if (!result.ok) throw new Error(`provenance note failed: ${result.reason}`);
  return result.rollback;
}

function provMatch(dir: string, chatId: string, content: string, eventAt: number, now: number, id: string) {
  return isRecordedOwnerSendProvenance(dir, chatId, {
    message_id: id, message_type: 'post', content, create_time: eventAt,
  }, SENDER, now, APP);
}

function personalMatch(chatId: string, content: string, eventAt: number) {
  return isPersonalSubstituteOwnerOutboundEcho(APP, {
    message_type: 'post', chat_id: chatId, content, create_time: String(eventAt),
  }, SENDER);
}

describe('native owner-send v7 evidence rollback boundaries', () => {
  it('does not inherit timestamps from an uncommitted attempt later proven zero-POST', () => {
    const dir = tmp('botmux-v7-timestamp-');
    config.session.dataDir = dir;
    const chatId = 'oc_v7_timestamp';
    const content = body('same body');
    const a = notePersonalSubstituteOwnerOutbound(APP, 'req_v7_timestamp', 'post', content, [chatId], OWNER, BASE)!;
    const pa = provNote(dir, 'req_v7_timestamp', [chatId], content, BASE);
    const b = notePersonalSubstituteOwnerOutbound(APP, 'req_v7_timestamp', 'post', content, [chatId], OWNER, BASE + 45_000)!;
    const pb = provNote(dir, 'req_v7_timestamp', [chatId], content, BASE + 45_000);

    commitPersonalSubstituteOwnerOutbound(b);
    commitOwnerSendProvenancePrePost(pb);
    rollbackPersonalSubstituteOwnerOutbound(a, BASE + 45_001);
    rollbackOwnerSendProvenancePrePost(dir, pa, BASE + 45_001);

    // A was definitively never posted, so A's event time must not make B match.
    expect(personalMatch(chatId, content, BASE)).toBe(false);
    expect(provMatch(dir, chatId, content, BASE, BASE + 45_100, 'om_v7_human_timestamp')).toBe(false);
    // B remains valid evidence for its own provider attempt.
    expect(personalMatch(chatId, content, BASE + 45_000)).toBe(true);
    expect(provMatch(dir, chatId, content, BASE + 45_000, BASE + 45_100, 'om_v7_b_echo')).toBe(true);
  });

  it('restores the surviving live attempt when rollback precedes commit', () => {
    const dir = tmp('botmux-v7-rollback-before-commit-');
    config.session.dataDir = dir;
    const bChat = 'oc_v7_b_survivor';
    const aChat = 'oc_v7_a_rolled_back';
    const content = body('rollback before commit');
    const b = notePersonalSubstituteOwnerOutbound(APP, 'req_v7_rollback_before_commit', 'post', content, [bChat], OWNER, BASE)!;
    const pb = provNote(dir, 'req_v7_rollback_before_commit', [bChat], content, BASE);
    const a = notePersonalSubstituteOwnerOutbound(APP, 'req_v7_rollback_before_commit', 'post', content, [aChat], OWNER, BASE + 45_000)!;
    const pa = provNote(dir, 'req_v7_rollback_before_commit', [aChat], content, BASE + 45_000);

    rollbackPersonalSubstituteOwnerOutbound(a, BASE + 45_001);
    rollbackOwnerSendProvenancePrePost(dir, pa, BASE + 45_001);
    commitPersonalSubstituteOwnerOutbound(b);
    commitOwnerSendProvenancePrePost(pb);

    // The later A attempt was never posted; its chat evidence must not survive B's commit.
    expect(personalMatch(aChat, content, BASE + 45_000)).toBe(false);
    expect(provMatch(dir, aChat, content, BASE + 45_000, BASE + 45_100, 'om_v7_human_late_a')).toBe(false);
    expect(personalMatch(bChat, content, BASE)).toBe(true);
    expect(provMatch(dir, bChat, content, BASE, BASE + 45_100, 'om_v7_early_b_echo')).toBe(true);
  });

  it('cleans disjoint-chat evidence on both rollback->rollback and rollback->commit orders', () => {
    for (const order of ['rollback', 'commit'] as const) {
      const dir = tmp(`botmux-v7-disjoint-${order}-`);
      const content = body(`disjoint ${order}`);
      const requestKey = `req_v7_disjoint_${order}`;
      const a = provNote(dir, requestKey, ['oc_v7_shared', 'oc_v7_only_a'], content, BASE);
      const b = provNote(dir, requestKey, ['oc_v7_shared'], content, BASE + 10);

      rollbackOwnerSendProvenancePrePost(dir, a, BASE + 20);
      if (order === 'rollback') rollbackOwnerSendProvenancePrePost(dir, b, BASE + 30);
      else commitOwnerSendProvenancePrePost(b);

      expect(provMatch(dir, 'oc_v7_only_a', content, BASE + 40, BASE + 40, `om_v7_only_a_${order}`)).toBe(false);
      expect(provMatch(dir, 'oc_v7_shared', content, BASE + 40, BASE + 40, `om_v7_shared_${order}`)).toBe(order === 'commit');
    }
  });

  it('restores prior uncertain provenance evicted by an aborted overflow write', () => {
    const dir = tmp('botmux-v7-capacity-');
    const firstContent = body('v7-uncertain-0');
    const first = provNote(dir, 'req_v7_uncertain_0', ['oc_v7_capacity'], firstContent, BASE);
    commitOwnerSendProvenancePrePost(first);
    expect(provMatch(dir, 'oc_v7_capacity', firstContent, BASE, BASE + 1, 'om_v7_before_overflow')).toBe(true);
    for (let i = 1; i < 256; i += 1) {
      const handle = provNote(dir, `req_v7_uncertain_${i}`, ['oc_v7_capacity'], body(`v7-uncertain-${i}`), BASE + i);
      commitOwnerSendProvenancePrePost(handle);
    }
    const beforeCount = Object.keys(JSON.parse(readFileSync(join(dir, 'owner-send-provenance.json'), 'utf8')).pending).length;
    const aborted = provNote(dir, 'req_v7_aborted_256', ['oc_v7_capacity'], body('v7-aborted'), BASE + 300);
    rollbackOwnerSendProvenancePrePost(dir, aborted, BASE + 301);

    expect(provMatch(dir, 'oc_v7_capacity', firstContent, BASE, BASE + 302, 'om_v7_after_overflow')).toBe(true);
    expect(provMatch(dir, 'oc_v7_capacity', body('v7-aborted'), BASE + 300, BASE + 302, 'om_v7_aborted_human')).toBe(false);
    const afterCount = Object.keys(JSON.parse(readFileSync(join(dir, 'owner-send-provenance.json'), 'utf8')).pending).length;
    expect(afterCount).toBe(beforeCount);
  });
  it('keeps cross-process rollback and commit attempt-local', () => {
    for (const kind of ['personal', 'provenance']) {
      for (const finalStep of ['rollback-b', 'commit-b'] as const) {
        const dir = tmp(`botmux-v7-cross-process-${kind}-${finalStep}-`);
        const aHandle = join(dir, 'a-handle.json');
        const bHandle = join(dir, 'b-handle.json');
        runEvidenceStep('note-a', kind, dir, aHandle);
        runEvidenceStep('note-b', kind, dir, bHandle);
        runEvidenceStep('rollback-a', kind, dir, aHandle);
        runEvidenceStep(finalStep, kind, dir, bHandle);
        const output = runEvidenceStep('match', kind, dir);
        expect(JSON.parse(output).matched).toBe(finalStep === 'commit-b');
      }
    }
  }, 60_000);

  it('quarantines incomplete evidence commit pairs across process exits', () => {
    const scenarios = [
      ['commit-personal'],
      ['commit-provenance'],
      ['commit-personal', 'commit-provenance'],
      ['commit-personal', 'commit-provenance', 'commit-transaction'],
    ] as const;
    for (const steps of scenarios) {
      const dir = tmp(`botmux-v7-pair-${steps.join('-')}-`);
      runPairEvidenceStep('prepare', dir);
      for (const step of steps) runPairEvidenceStep(step, dir);
      const result = JSON.parse(runPairEvidenceStep('match', dir));
      const expected = steps.includes('commit-transaction');
      expect(result).toEqual({ personal: expected, provenance: expected });
    }
  }, 60_000);

  it('preserves every required provenance key at equal timestamps and across multiple chats', () => {
    const fullDir = tmp('botmux-v7-capacity-same-ms-');
    for (let i = 0; i < 256; i += 1) {
      commitOwnerSendProvenancePrePost(provNote(fullDir, `req_v7_same_ms_${i}`, ['oc_v7_same_ms'], body(`same-ms-${i}`), BASE));
    }
    const overflowContent = body('same-ms-overflow');
    const overflow = provNote(fullDir, 'req_v7_same_ms_overflow', ['oc_v7_same_ms'], overflowContent, BASE);
    expect(provMatch(fullDir, 'oc_v7_same_ms', overflowContent, BASE, BASE + 1, 'om_v7_before_commit')).toBe(false);
    expect(commitOwnerSendProvenancePrePost(overflow)).toBe(true);
    expect(provMatch(fullDir, 'oc_v7_same_ms', overflowContent, BASE, BASE + 1, 'om_v7_after_commit')).toBe(true);

    const partialDir = tmp('botmux-v7-capacity-two-chats-');
    for (let i = 0; i < 255; i += 1) {
      commitOwnerSendProvenancePrePost(provNote(partialDir, `req_v7_two_chat_${i}`, ['oc_v7_old'], body(`two-chat-${i}`), BASE));
    }
    const twoChatContent = body('two-chat-atomic');
    const twoChats = provNote(partialDir, 'req_v7_two_chats', ['oc_v7_chat_1', 'oc_v7_chat_2'], twoChatContent, BASE);
    expect(commitOwnerSendProvenancePrePost(twoChats)).toBe(true);
    expect(provMatch(partialDir, 'oc_v7_chat_1', twoChatContent, BASE, BASE + 1, 'om_v7_chat_1')).toBe(true);
    expect(provMatch(partialDir, 'oc_v7_chat_2', twoChatContent, BASE, BASE + 1, 'om_v7_chat_2')).toBe(true);
  });

  it('protects an older live provenance attempt from later committed writes', () => {
    const dir = tmp('botmux-v7-live-provenance-priority-');
    const content = body('oldest live provenance');
    const oldest = provNote(dir, 'req_v7_oldest_live_prov', ['oc_v7_live_priority'], content, BASE);
    for (let i = 0; i < 256; i += 1) {
      const newer = provNote(dir, `req_v7_newer_prov_${i}`, ['oc_v7_live_priority'], body(`newer-prov-${i}`), BASE + i + 1);
      expect(commitOwnerSendProvenancePrePost(newer)).toBe(true);
    }
    expect(provMatch(dir, 'oc_v7_live_priority', content, BASE, BASE + 300, 'om_v7_live_before_commit')).toBe(false);
    expect(commitOwnerSendProvenancePrePost(oldest)).toBe(true);
    expect(provMatch(dir, 'oc_v7_live_priority', content, BASE, BASE + 300, 'om_v7_live_after_commit')).toBe(true);
  });

  it('retains both committed personal attempts with disjoint chats', () => {
    for (const order of ['AB', 'BA'] as const) {
      const dir = tmp(`botmux-v7-dual-commit-${order}-`);
      config.session.dataDir = dir;
      const content = body(`dual committed ${order}`);
      const a = notePersonalSubstituteOwnerOutbound(APP, `req_v7_dual_${order}`, 'post', content, ['oc_v7_only_A'], OWNER, BASE)!;
      const b = notePersonalSubstituteOwnerOutbound(APP, `req_v7_dual_${order}`, 'post', content, ['oc_v7_only_B'], OWNER, BASE + 1000)!;
      expect(personalMatch('oc_v7_only_A', content, BASE + 2000)).toBe(false);
      expect(personalMatch('oc_v7_only_B', content, BASE + 2000)).toBe(false);
      if (order === 'AB') {
        expect(commitPersonalSubstituteOwnerOutbound(a)).toBe(true);
        expect(commitPersonalSubstituteOwnerOutbound(b)).toBe(true);
      } else {
        expect(commitPersonalSubstituteOwnerOutbound(b)).toBe(true);
        expect(commitPersonalSubstituteOwnerOutbound(a)).toBe(true);
      }
      expect(personalMatch('oc_v7_only_A', content, BASE + 2000)).toBe(true);
      expect(personalMatch('oc_v7_only_B', content, BASE + 2000)).toBe(true);
    }
  });

  it('protects a live personal attempt from eviction until its durable commit', () => {
    const dir = tmp('botmux-v7-evicted-before-commit-');
    config.session.dataDir = dir;
    const content = body('oldest live attempt');
    const oldest = notePersonalSubstituteOwnerOutbound(APP, 'req_v7_oldest_live', 'post', content, ['oc_v7_capacity'], OWNER, BASE)!;
    for (let i = 0; i < 32; i += 1) {
      const newer = notePersonalSubstituteOwnerOutbound(APP, `req_v7_newer_${i}`, 'post', body(`newer-${i}`), ['oc_v7_capacity'], OWNER, BASE + i + 1)!;
      expect(commitPersonalSubstituteOwnerOutbound(newer)).toBe(true);
    }
    expect(personalMatch('oc_v7_capacity', content, BASE + 40)).toBe(false);
    expect(commitPersonalSubstituteOwnerOutbound(oldest)).toBe(true);
    expect(personalMatch('oc_v7_capacity', content, BASE + 40)).toBe(true);
  });
});

const SERVICE_APP = 'cli_v7_service';
const SESSION = 'sess_v7_service';
const SERVICE_OWNER = 'ou_v7_service_owner';
const SERVICE_UNION = 'on_v7_service_owner';
const CHAT = 'oc_v7_service';
const ROOT = 'om_v7_root';
let clock = BASE;

function makeService(opts: {
  dir: string;
  mode: 'reply_origin_topic' | 'dispatch_group_bot';
  roster?: () => Array<{ botId: string; botName: string }>;
  sendPrivateBot: (input: unknown) => Promise<unknown>;
  queryDaemonAck?: (daemon: { botAppId: string }, messageId: string) => Promise<unknown>;
}) {
  const session = {
    sessionId: SESSION, chatId: CHAT, chatType: 'group',
    scope: opts.mode === 'reply_origin_topic' ? 'thread' : 'chat',
    ...(opts.mode === 'reply_origin_topic' ? { rootMessageId: ROOT } : {}),
    larkAppId: SERVICE_APP, status: 'active',
  } as any;
  return new NativeOwnerSendService({
    ledgerDataDir: opts.dir, now: () => clock,
    readBot: () => ({ larkAppId: SERVICE_APP, larkAppSecret: 'sec', name: 'Source', brand: 'feishu', nativeOwnerSendEnabled: true } as any),
    readBotOpenId: () => 'ou_v7_self',
    readOwner: () => ({ state: 'resolved', openId: SERVICE_OWNER, unionId: SERVICE_UNION }),
    findSession: id => id === SESSION ? session : undefined,
    isSessionGroup: () => false,
    resolveChatMode: async () => opts.mode === 'reply_origin_topic' ? 'topic' : 'group',
    fetchChatBotRosterPage: async () => ({ ok: true, page: { items: opts.roster?.() ?? [], hasMore: false } }),
    probeCoordinator: {
      probe: async () => ({
        canSend: true, activeChannel: 'private-bot', overall: 'ready',
        appSupport: { state: 'supported' }, userAuth: { state: 'authorized' },
      }),
      invalidate: () => {},
    } as any,
    readUserTokenEpoch: () => 1,
    sendPrivateBot: opts.sendPrivateBot as any,
    noteOwnerMessageAliases: () => {},
    listLocalDaemons: async () => [{ botAppId: 'cli_v7_nonselected_A', ipcPort: 42001, botName: 'Ops Bot' }],
    readDaemonOwner: () => ({ openId: 'ou_v7_other_app', unionId: SERVICE_UNION }),
    queryDaemonAck: opts.queryDaemonAck as any,
    ackSleep: async () => {}, ackTimeoutMs: 0,
  });
}

const confirmBody = (preview: any) => ({
  confirmationToken: preview.confirmationToken,
  clientRequestId: preview.clientRequestId,
  payloadDigest: preview.payloadDigest,
});

describe('native owner-send v7 durable replay and ACK recovery', () => {
  it('durably binds a new ticket returned by an early successful replay', async () => {
    const dir = tmp('botmux-v7-replay-ticket-');
    let posts = 0;
    const makeSvc = () => makeService({
      dir, mode: 'reply_origin_topic', sendPrivateBot: async () => {
        posts += 1;
        return { ok: true, messageId: 'om_v7_once', providerAttempted: true };
      },
    });
    const svc = makeSvc();
    const p1 = await svc.createPreview(SESSION, { mode: 'reply_origin_topic', text: 'v7 successful replay token binding' });
    await svc.confirmSend(SESSION, confirmBody(p1));
    const p2 = await svc.createPreview(SESSION, { mode: 'reply_origin_topic', text: 'v7 successful replay token binding' });
    expect(p2.confirmationToken).not.toBe(p1.confirmationToken);
    const replay = await svc.confirmSend(SESSION, confirmBody(p2));
    expect(replay).toMatchObject({ replayed: true, messageId: 'om_v7_once' });
    expect(posts).toBe(1);

    const afterRestart = await makeSvc().confirmSend(SESSION, confirmBody(p2));
    expect(afterRestart).toMatchObject({ replayed: true, messageId: 'om_v7_once' });
    expect(posts).toBe(1);
  });

  it('persists cleared same-name ACK binding across retry, restart replay, and ACK refresh', async () => {
    const dir = tmp('botmux-v7-stale-ack-');
    let roster = [
      { botId: 'ou_v7_self', botName: 'Source' },
      { botId: 'ou_v7_target_B', botName: 'Ops Bot' },
    ];
    let attempts = 0;
    const queries: string[] = [];
    const makeSvc = () => makeService({
      dir, mode: 'dispatch_group_bot', roster: () => roster,
      sendPrivateBot: async () => ++attempts === 1
        ? { ok: false, code: 'lark_send_network', providerAttempted: true }
        : { ok: true, messageId: 'om_v7_retry_success', providerAttempted: true },
      queryDaemonAck: async (daemon, messageId) => {
        queries.push(`${daemon.botAppId}:${messageId}`);
        return { found: true, record: { botAppId: daemon.botAppId, messageId, status: 'consumed', updatedAt: clock } };
      },
    });
    const svc = makeSvc();
    const p1 = await svc.createPreview(SESSION, {
      mode: 'dispatch_group_bot', text: 'v7 retry clears stale ACK', targetBotId: 'ou_v7_target_B', targetBotName: 'Ops Bot',
    });
    expect(p1.target.targetBot?.localBotAppId).toBe('cli_v7_nonselected_A');
    await svc.confirmSend(SESSION, confirmBody(p1)).catch(() => {});

    roster = [...roster, { botId: 'ou_v7_target_A_nonselected', botName: 'Ops Bot' }];
    const p2 = await svc.createPreview(SESSION, {
      mode: 'dispatch_group_bot', text: 'v7 retry clears stale ACK', targetBotId: 'ou_v7_target_B', targetBotName: 'Ops Bot',
    });
    expect(p2.target.targetBot?.localBotAppId).toBeUndefined();
    const retried = await svc.confirmSend(SESSION, confirmBody(p2));
    expect(retried.ack).toMatchObject({ status: 'unconfirmed_timeout', checkedDaemons: 0 });
    expect(queries).toEqual([]);

    const replay = await makeSvc().confirmSend(SESSION, { ...confirmBody(p2), bodyText: p2.bodyText });
    expect(replay.ack).toMatchObject({ status: 'unconfirmed_timeout', checkedDaemons: 0 });
    const refreshed = await makeSvc().queryMessageAck(SESSION, retried.messageId);
    expect(refreshed.ack).toMatchObject({ status: 'unconfirmed_timeout', checkedDaemons: 0 });
    expect(queries).toEqual([]);
    expect(attempts).toBe(2);
  });

  it('revalidates ACK-only refreshes against the current same-name roster', async () => {
    const dir = tmp('botmux-v7-ack-roster-after-success-');
    let roster = [
      { botId: 'ou_v7_self', botName: 'Source' },
      { botId: 'ou_v7_target_B', botName: 'Ops Bot' },
    ];
    const queries: string[] = [];
    const makeSvc = () => makeService({
      dir, mode: 'dispatch_group_bot', roster: () => roster,
      sendPrivateBot: async () => ({ ok: true, messageId: 'om_v7_roster_once', providerAttempted: true }),
      queryDaemonAck: async (daemon, messageId) => {
        queries.push(`${daemon.botAppId}:${messageId}`);
        return { found: true, record: { botAppId: daemon.botAppId, messageId, status: 'consumed', updatedAt: clock } };
      },
    });
    const first = makeSvc();
    const preview = await first.createPreview(SESSION, {
      mode: 'dispatch_group_bot', text: 'v7 ACK roster after success', targetBotId: 'ou_v7_target_B', targetBotName: 'Ops Bot',
    });
    const sent = await first.confirmSend(SESSION, confirmBody(preview));
    expect(sent.ack).toMatchObject({ status: 'consumed', botAppId: 'cli_v7_nonselected_A' });

    roster = [...roster, { botId: 'ou_v7_target_C', botName: 'Ops Bot' }];
    queries.length = 0;
    const sameProcessReplay = await first.confirmSend(SESSION, { ...confirmBody(preview), bodyText: preview.bodyText });
    expect(sameProcessReplay.ack).toMatchObject({ status: 'unconfirmed_timeout', checkedDaemons: 0 });
    const restartedReplay = await makeSvc().confirmSend(SESSION, { ...confirmBody(preview), bodyText: preview.bodyText });
    expect(restartedReplay.ack).toMatchObject({ status: 'unconfirmed_timeout', checkedDaemons: 0 });
    const sameProcess = await first.queryMessageAck(SESSION, sent.messageId);
    expect(sameProcess.ack).toMatchObject({ status: 'unconfirmed_timeout', checkedDaemons: 0 });
    const afterRestart = await makeSvc().queryMessageAck(SESSION, sent.messageId);
    expect(afterRestart.ack).toMatchObject({ status: 'unconfirmed_timeout', checkedDaemons: 0 });
    expect(queries).toEqual([]);
  });
});
