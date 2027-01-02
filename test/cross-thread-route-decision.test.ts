import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { parseSendInvocation } from '../src/cli/send-invocation.js';
import { validateRelayRequest } from '../src/adapters/backend/sandbox.js';
import { buildBotWorkerEnv } from '../src/core/env-policy.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const replyCaptureFixture = join(__dirname, 'fixtures', 'send-reply-card-capture.ts');

function runCapturedSend(
  args: string[],
  session: Record<string, unknown>,
  turnId = 'om_turn_cross',
  botConfig: Record<string, unknown> = {},
  extraEnv: NodeJS.ProcessEnv = {},
  prefix: string[] = ['send'],
) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-cross-route-gate-'));
  const dataDir = join(root, 'data');
  try {
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(
      join(dataDir, '.botmux-cli-pids', String(process.pid)),
      JSON.stringify({ sessionId: 'sid_capture', turnId }),
    );
    writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: 'cli_test',
      larkAppSecret: 'test-secret',
      cliId: 'codex',
      replyCardMode: 'legacy',
      ...botConfig,
    }]));
    seedPersistedSessionRows(dataDir, 'cli_test', {
      sid_capture: {
        sessionId: 'sid_capture',
        status: 'active',
        cliId: 'codex',
        larkAppId: 'cli_test',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        scope: 'thread',
        chatType: 'group',
        workingDir: root,
        ...session,
      },
    });
    const result = spawnSyncTsScript(replyCaptureFixture, [...prefix, ...args], {
      cwd: join(__dirname, '..'),
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: join(root, 'bots.json'),
        BOTMUX_SESSION_ID: 'sid_capture',
        BOTMUX_TURN_ID: turnId,
        BOTMUX_LARK_APP_ID: 'cli_test',
        ...extraEnv,
      },
    });
    const stdoutLines = String(result.stdout).split('\n').filter(Boolean);
    const requests = stdoutLines
      .filter(line => line.startsWith('CAPTURE_REPLY='))
      .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
    const receiptLine = stdoutLines.find(line => line.startsWith('{'));
    const receipt = receiptLine ? JSON.parse(receiptLine) as Record<string, unknown> : undefined;
    let ledgerMarker: { deliveryKind?: string; targetChatId?: string; targetRootMessageId?: string } | undefined;
    try {
      const record = new TurnSendLedger(dataDir).read({
        larkAppId: 'cli_test',
        sessionId: 'sid_capture',
        turnId,
      });
      const marker = record?.final?.marker as
        | { deliveryKind?: string; targetChatId?: string; targetRootMessageId?: string }
        | undefined;
      if (marker) ledgerMarker = marker;
    } catch {
      ledgerMarker = undefined;
    }
    return {
      status: result.status,
      stderr: String(result.stderr),
      requests,
      receipt,
      ledgerMarker,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('cross-thread / cross-chat route decision hard-gate', () => {
  const sameChatOrigin = {
    sourceChatId: 'oc_test',
    followedChatId: 'oc_test',
    followedRootMessageId: 'om_followed_report',
  };
  const crossChatOrigin = {
    sourceChatId: 'oc_test',
    followedChatId: 'oc_external_group',
    followedRootMessageId: 'om_external_topic',
  };

  const sessionWithOrigin = (origin: typeof sameChatOrigin) => ({
    ownerOpenId: 'ou_owner',
    turnReplyContexts: {
      om_turn_cross: {
        target: { mode: 'thread', rootMessageId: 'om_root' },
        crossChatOrigin: origin,
        requesterOpenId: 'ou_requester',
        requesterIsBot: false,
      },
    },
    replyTargets: {
      om_turn_cross: {
        updatedAt: new Date().toISOString(),
        crossChatOrigin: origin,
        senderOpenId: 'ou_requester',
        participants: [{ openId: 'ou_requester', isBot: false }],
      },
    },
  });

  it('refuses bare send on same-chat followed-thread turn so replies never silently leak back to the origin topic', () => {
    const res = runCapturedSend(
      ['--response-kind', 'final', '--no-mention', '上线时间梳理完毕'],
      sessionWithOrigin(sameChatOrigin),
    );
    expect(res.status).toBe(2);
    expect(res.requests).toEqual([]);
    expect(res.stderr).toContain('--reply-origin');
    expect(res.stderr).toContain('--into om_followed_report');
    expect(res.stderr).toContain('--to-session');
  }, 40_000);

  it('routes --reply-origin into the same-chat followed topic with default requester mention and destination receipt', () => {
    const res = runCapturedSend(
      ['--reply-origin', '--response-kind', 'final', '上线时间梳理完毕'],
      sessionWithOrigin(sameChatOrigin),
      'om_turn_cross',
      { replyFooterEnabled: false },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0].path).toContain('/messages/om_followed_report/reply');
    expect(res.requests[0].body.content).toContain('<at id=ou_requester></at>');
    expect(res.stderr).toContain('发往来源话题 om_followed_report');
    expect(res.receipt).toMatchObject({
      success: true,
      targetChatId: 'oc_test',
      targetRootMessageId: 'om_followed_report',
    });
  }, 40_000);

  it('routes --to-session back to the origin session topic when explicitly requested', () => {
    const res = runCapturedSend(
      ['--to-session', '--response-kind', 'final', '--no-mention', '同步到原定时任务话题'],
      sessionWithOrigin(sameChatOrigin),
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0].path).toContain('/messages/om_root/reply');
    expect(res.stderr).toContain('发往原会话话题 om_root');
    expect(res.receipt).toMatchObject({
      success: true,
      targetChatId: 'oc_test',
      targetRootMessageId: 'om_root',
    });
  }, 40_000);

  it('blocks bare send on cross-chat follow-up and delivers --reply-origin to the followed chat topic', () => {
    const blocked = runCapturedSend(
      ['--response-kind', 'final', '--no-mention', '跨群结果'],
      sessionWithOrigin(crossChatOrigin),
    );
    expect(blocked.status).toBe(2);
    expect(blocked.requests).toEqual([]);
    expect(blocked.stderr).toContain('--chat-id oc_external_group --into om_external_topic');

    const sent = runCapturedSend(
      ['--reply-origin', '--response-kind', 'final', '跨群结果'],
      sessionWithOrigin(crossChatOrigin),
      'om_turn_cross',
      { replyFooterEnabled: false },
    );
    expect(sent.status, sent.stderr).toBe(0);
    expect(sent.requests).toHaveLength(1);
    expect(sent.requests[0].path).toContain('/messages/om_external_topic/reply');
    expect(sent.requests[0].body.content).toContain('<at id=ou_requester></at>');
    expect(sent.receipt).toMatchObject({
      success: true,
      targetChatId: 'oc_external_group',
      targetRootMessageId: 'om_external_topic',
    });
  }, 40_000);

  it('classifies --reply-origin marker as detoured_send so the followed-thread dedup recognizes the answer', () => {
    // Regression (Kimi P2 on a2a5237): routeOverridden was frozen before
    // --reply-origin expanded into --chat-id/--into, so the ledger marker was
    // written current_session_send and worker-pool's followed-thread final
    // guard did not recognize the explicit reply -> a duplicate fallback send.
    const sameChat = runCapturedSend(
      ['--reply-origin', '--response-kind', 'final', '回来源话题'],
      sessionWithOrigin(sameChatOrigin),
      'om_turn_cross',
      { replyFooterEnabled: false },
    );
    expect(sameChat.status, sameChat.stderr).toBe(0);
    expect(sameChat.ledgerMarker?.deliveryKind).toBe('detoured_send');
    expect(sameChat.ledgerMarker?.targetChatId).toBe('oc_test');
    expect(sameChat.ledgerMarker?.targetRootMessageId).toBe('om_followed_report');

    const crossChat = runCapturedSend(
      ['--reply-origin', '--response-kind', 'final', '跨群回来源'],
      sessionWithOrigin(crossChatOrigin),
      'om_turn_cross',
      { replyFooterEnabled: false },
    );
    expect(crossChat.status, crossChat.stderr).toBe(0);
    expect(crossChat.ledgerMarker?.deliveryKind).toBe('detoured_send');
    expect(crossChat.ledgerMarker?.targetChatId).toBe('oc_external_group');
    expect(crossChat.ledgerMarker?.targetRootMessageId).toBe('om_external_topic');

    // --to-session deliberately lands in the owning session conversation, so
    // it stays current_session_send and must not be claimed as a followed reply.
    const toSession = runCapturedSend(
      ['--to-session', '--response-kind', 'final', '--no-mention', '发回原会话'],
      sessionWithOrigin(sameChatOrigin),
    );
    expect(toSession.status, toSession.stderr).toBe(0);
    expect(toSession.ledgerMarker?.deliveryKind).toBe('current_session_send');
    expect(toSession.ledgerMarker?.targetRootMessageId).toBe('om_root');
  }, 60_000);

  it('blocks thread-scope --quote as a route decision because quote is dropped and the send stays on the session topic', () => {
    // P2 (Kimi review 6494179312): in thread scope resolveQuoteTarget returns
    // null and the send targets om_root, so --quote must not satisfy the gate.
    const res = runCapturedSend(
      ['--quote', 'om_some_message', '--response-kind', 'final', '--no-mention', 'quote route'],
      sessionWithOrigin(sameChatOrigin),
    );
    expect(res.status, res.stderr).toBe(2);
    expect(res.requests).toEqual([]);
    expect(res.stderr).toContain('--reply-origin');
  }, 40_000);

  it('late guard rejects a chat-scope --quote that frozen target resolution drops back to om_root (rootMessageId=chatId shape)', () => {
    // Real chat-scope row can have rootMessageId === chatId (oc_test) while the
    // turn's frozen target is om_root. Comparing frozen root to s.rootMessageId
    // would wrongly read that as "moved". The exact signal is quote effectiveness.
    const res = runCapturedSend(
      ['--quote', 'om_foreign_message', '--response-kind', 'final', '--no-mention', 'quote route'],
      { ...sessionWithOrigin(crossChatOrigin), scope: 'chat', chatId: 'oc_test', rootMessageId: 'oc_test' },
    );
    expect(res.status, res.stderr).toBe(2);
    expect(res.requests).toEqual([]);
    expect(res.stderr).toContain('--reply-origin');
  }, 40_000);

  it('rejects --voice --quote on a cross-thread turn before synthesis because the voice path ignores quote', () => {
    // P2 (review 6494675847): the voice branch early-returns before the common
    // quote/guard path and never applies --quote. The early gate must reject the
    // quote-only decision before any audio synthesis or provider request.
    const res = runCapturedSend(
      ['--voice', '--quote', 'om_foreign_message', '--response-kind', 'final', '--no-mention', 'voice quote route'],
      { ...sessionWithOrigin(crossChatOrigin), scope: 'chat', chatId: 'oc_test', rootMessageId: 'oc_test' },
    );
    expect(res.status, res.stderr).toBe(2);
    expect(res.requests).toEqual([]);
    expect(res.stderr).toContain('--reply-origin');
  }, 40_000);

  it('routes chat-scope foreign --quote to the quote message without an extra lookup and omits the unknown chat', () => {
    // A foreign quote is a real route (the reply hits the quote endpoint), but
    // its chat is not known locally. Do NOT add a provider GET on the hot path
    // (the ordinary quote path pins exactly one request); omit targetChatId
    // rather than record the nominal session chat.
    const origin = crossChatOrigin;
    const chatSession = {
      ownerOpenId: 'ou_owner',
      scope: 'chat',
      turnReplyContexts: {
        om_turn_cross: { target: { mode: 'plain' }, sourceMessageId: 'om_turn_cross', quoteTargetId: 'om_turn_cross', crossChatOrigin: origin, requesterOpenId: 'ou_requester', requesterIsBot: false },
      },
    };
    const chatRes = runCapturedSend(
      ['--quote', 'om_foreign_message', '--response-kind', 'final', '--no-mention', 'quote route'],
      chatSession,
      'om_turn_cross',
      { replyFooterEnabled: false },
    );
    expect(chatRes.status, chatRes.stderr).toBe(0);
    expect(chatRes.requests).toHaveLength(1);
    expect(chatRes.requests[0].path).toContain('/messages/om_foreign_message/reply');
    expect(chatRes.receipt?.targetRootMessageId).toBe('om_foreign_message');
    expect(chatRes.receipt?.targetChatId).toBeUndefined();
    // Marker credits the detour by kind + root; chat stays unknown (no nominal fallback).
    expect(chatRes.ledgerMarker?.deliveryKind).toBe('detoured_send');
    expect(chatRes.ledgerMarker?.targetRootMessageId).toBe('om_foreign_message');
    expect(chatRes.ledgerMarker?.targetChatId).toBeUndefined();
  }, 60_000);

  it('binds the known followed chat when --quote targets the frozen source root', () => {
    const origin = crossChatOrigin;
    const chatSession = {
      ownerOpenId: 'ou_owner',
      scope: 'chat',
      turnReplyContexts: {
        om_turn_cross: { target: { mode: 'plain' }, sourceMessageId: 'om_turn_cross', quoteTargetId: 'om_turn_cross', crossChatOrigin: origin },
      },
    };
    const res = runCapturedSend(
      ['--quote', origin.followedRootMessageId, '--response-kind', 'final', '--no-mention', 'quote origin'],
      chatSession,
      'om_turn_cross',
      { replyFooterEnabled: false },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.requests[0].path).toContain(`/messages/${origin.followedRootMessageId}/reply`);
    expect(res.receipt?.targetChatId).toBe(origin.followedChatId);
    expect(res.ledgerMarker?.targetChatId).toBe(origin.followedChatId);
  }, 60_000);

  it('omits targetChatId on a NORMAL turn quoting a foreign message (no cross-thread origin)', () => {
    const normalChatSession = {
      ownerOpenId: 'ou_owner',
      scope: 'chat',
      turnReplyContexts: {
        om_normal_turn: { target: { mode: 'plain' }, sourceMessageId: 'om_normal_turn', quoteTargetId: 'om_normal_turn' },
      },
    };
    const res = runCapturedSend(
      ['--quote', 'om_foreign_message', '--response-kind', 'final', '--no-mention', 'normal quote'],
      normalChatSession,
      'om_normal_turn',
      { replyFooterEnabled: false },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0].path).toContain('/messages/om_foreign_message/reply');
    expect(res.receipt?.targetRootMessageId).toBe('om_foreign_message');
    expect(res.receipt?.targetChatId).toBeUndefined();
  }, 60_000);

  it('omits targetChatId in receipt and marker when the quote chat cannot be resolved (no nominal fallback)', () => {
    // P2: unknown quote chat must stay unknown; neither the receipt nor the
    // ledger marker may record the nominal session chat as the landing.
    const origin = crossChatOrigin;
    const chatSession = {
      ownerOpenId: 'ou_owner',
      scope: 'chat',
      turnReplyContexts: {
        om_turn_cross: { target: { mode: 'plain' }, sourceMessageId: 'om_turn_cross', quoteTargetId: 'om_turn_cross', crossChatOrigin: origin },
      },
    };
    const res = runCapturedSend(
      ['--quote', 'om_foreign_message', '--response-kind', 'final', '--no-mention', 'unknown chat quote'],
      chatSession,
      'om_turn_cross',
      { replyFooterEnabled: false },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0].path).toContain('/messages/om_foreign_message/reply');
    expect(res.receipt?.targetChatId).toBeUndefined();
    expect(res.ledgerMarker?.targetChatId).toBeUndefined();
    // Root is still the quote anchor; classification stays a detour.
    expect(res.ledgerMarker?.deliveryKind).toBe('detoured_send');
    expect(res.ledgerMarker?.targetRootMessageId).toBe('om_foreign_message');
  }, 60_000);

  it('does not block card upsert preview fixed to the current session on a cross-thread turn', () => {
    const res = runCapturedSend(
      ['upsert', '--key', 'preview_key_1', '--title', '预览', '--body', '卡片正文'],
      sessionWithOrigin(sameChatOrigin),
      'om_turn_cross',
      {},
      {},
      ['card'],
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.requests.length).toBeGreaterThan(0);
    // The upsert card stays on the owning session topic, never the followed topic.
    expect(res.requests.some(r => r.path.includes('/messages/om_root/reply'))).toBe(true);
  }, 60_000);

  it('allows --reply-origin --response-kind final even when final feedback policy is enabled on the bot', () => {
    const res = runCapturedSend(
      ['--reply-origin', '--response-kind', 'final', '带反馈策略也能发回来源话题'],
      sessionWithOrigin(sameChatOrigin),
      'om_turn_cross',
      { feedback: { enabled: true, audience: 'requester' }, replyFooterEnabled: false },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0].path).toContain('/messages/om_followed_report/reply');

    // Ordinary non-followed `--into` + `--response-kind final` is sent there, without feedback buttons.
    const ordinaryDetour = runCapturedSend(
      ['--into', 'om_unrelated_topic', '--response-kind', 'final', '--no-mention', '绕道话题'],
      {},
      'om_ordinary_turn',
      { feedback: { enabled: true, audience: 'everyone' } },
    );
    expect(ordinaryDetour.status, ordinaryDetour.stderr).toBe(0);
    expect(ordinaryDetour.requests).toHaveLength(1);
    expect(ordinaryDetour.requests[0].path).toContain('/messages/om_unrelated_topic/reply');
    expect(JSON.stringify(ordinaryDetour.requests)).not.toContain('botmux_feedback');
  }, 40_000);

  it('rejects --reply-origin on normal turns and honors BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION=false kill-switch', () => {
    const misused = runCapturedSend(
      ['--reply-origin', '--no-mention', '普通回合误用'],
      {},
      'om_ordinary_turn',
    );
    expect(misused.status).toBe(2);
    expect(misused.requests).toEqual([]);

    const bypassed = runCapturedSend(
      ['--no-mention', '兼容旧默认行为'],
      sessionWithOrigin(sameChatOrigin),
      'om_turn_cross',
      {},
      { BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION: 'false' },
    );
    expect(bypassed.status, bypassed.stderr).toBe(0);
    expect(bypassed.requests).toHaveLength(1);
    expect(bypassed.requests[0].path).toContain('/messages/om_root/reply');
  }, 40_000);

  it('wires --reply-origin and --to-session through send-invocation, sandbox relay allowlist, and strict env policy', () => {
    const parsed = parseSendInvocation(['--reply-origin', '--no-mention', 'hi']);
    expect(parsed.arityErrors).toEqual([]);
    expect(parsed.flags['--reply-origin']).toEqual([]);

    const badInline = parseSendInvocation(['--reply-origin=1', '--no-mention', 'hi']);
    expect(badInline.arityErrors).toHaveLength(1);

    // --to-session is safe even without routing enabled; --reply-origin requires allowRouting.
    expect(validateRelayRequest(
      { contentFile: 'a.content', flags: ['--to-session', '--no-mention'] },
      { allowRouting: false },
    ).ok).toBe(true);
    expect(validateRelayRequest(
      { contentFile: 'a.content', flags: ['--reply-origin', '--no-mention'] },
      { allowRouting: false },
    ).ok).toBe(false);
    expect(validateRelayRequest(
      { contentFile: 'a.content', flags: ['--reply-origin', '--no-mention'] },
      { allowRouting: true },
    ).ok).toBe(true);
    expect(validateRelayRequest(
      { contentFile: 'a.content', flags: ['--reply-origin', '--reply-origin'] },
      { allowRouting: true },
    ).ok).toBe(false);

    const env = buildBotWorkerEnv(
      { BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION: 'false', UNRELATED: '1' },
      { mode: 'strict' },
    );
    expect(env.BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION).toBe('false');
    expect(env.UNRELATED).toBeUndefined();
  });
});
