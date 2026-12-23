import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { createDispatchReportBinding, loadOrCreateDispatchReportBindingSecret } from '../src/core/dispatch-report-binding.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { updateTurnReplyCard } from '../src/core/turn-reply-card.js';
import { config } from '../src/config.js';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';
import { OncallGroupStore } from '../src/services/oncall-group-store.js';

/**
 * A dispatched sub-topic (opened by `botmux dispatch`) whose binding verifies
 * already returns results through `botmux report --dispatch-root`. Addressing
 * the dispatcher's bot here instead starts a second, context-free session in
 * that same sub-topic (#1887 / #2001 follow-up).
 *
 * These cases drive the real `botmux send` CLI, which is what appends the
 * footer `发送给：` line on the fallback reply card.
 */

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

const APP = 'cli_test';
const SESSION = 'sid_dispatched';
const ROOT = 'om_dispatch_root';
const DISPATCHER = 'ou_2bf4681b4515b53e63cbf7b3f805d7b4';
// Well-formed synthetic human open_id (send-policy validates ou_ + 32 chars).
const HUMAN = 'ou_0123456789abcdef0123456789abcdef';

interface FooterRun { card: any; raw: string; stderr: string }

function runSend(input: {
  args: string[];
  responseKind?: 'final' | 'auxiliary';
  replyFooterSession?: boolean;
  replyFooterRecipients?: boolean;
  requireMentionDecision?: boolean;
  body?: { text: string; source: 'stdin' | 'file' };
  binding?: 'verified' | 'forged' | 'absent';
  humanSender?: string;
  ownerOpenId?: string;
  /** 'botOpenId' (bots-info) is the default; 'crossRef' models the real app-scoped
   *  routing file, where bots-info carries no open_id for the peer. */
  resolveVia?: 'botOpenId' | 'crossRef';
  /** The dispatcher app's own session row, when it has one besides the
   *  out-of-topic session the binding names. */
  dispatcherSession?: { rootMessageId: string; status: 'active' | 'closed' };
  /** Attach an image and flip the dispatcher's in-topic session to this status
   *  while the upload is in flight. */
  dispatcherSessionDuringUpload?: 'active' | 'closed';
  /** Manual session title, rendered as the footer session name. */
  sessionTitle?: string;
}): FooterRun {
  const root = mkdtempSync(join(tmpdir(), 'botmux-dispatch-footer-'));
  const dataDir = join(root, 'data');
  try {
    mkdirSync(dataDir, { recursive: true });
    // The fixture's parent process is this test process, so a marker keyed by
    // it is what the CLI's ancestor walk finds as the live turn context.
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
      sessionId: SESSION, turnId: 'om_turn_1',
    }));
    writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'dsh', replyCardMode: 'legacy',
      replyFooterSession: input.replyFooterSession, replyFooterRecipients: input.replyFooterRecipients,
      ...(input.ownerOpenId ? { allowedUsers: [input.ownerOpenId] } : {}),
    }]));
    // This bot app sees the dispatcher as a known bot. `crossRef` models the
    // real app-scoped routing file (`bot-openids-<app>.json`), where bots-info
    // carries no open_id for the peer at all.
    writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([
      { larkAppId: APP, botName: 'Self', botOpenId: 'ou_self' },
      { larkAppId: 'cli_dispatcher', botName: 'Dispatcher',
        ...(input.resolveVia === 'crossRef' ? {} : { botOpenId: DISPATCHER }) },
    ]));
    if (input.resolveVia === 'crossRef') {
      writeFileSync(join(dataDir, `bot-openids-${APP}.json`),
        JSON.stringify({ Dispatcher: DISPATCHER }));
    }
    if (input.binding !== 'absent') {
      // Same secret the CLI child resolves for this dataDir (dirname(dataDir)
      // unless BOTMUX_CORE_ONLY), so the binding it loads verifies.
      const binding = createDispatchReportBinding(loadOrCreateDispatchReportBindingSecret(dataDir), {
        dispatchRoot: ROOT, targetLarkAppId: 'cli_dispatcher', targetSessionId: 'sid_orchestrator',
        targetChatId: 'oc_test', targetScope: 'thread', sourceName: 'review',
        issuedAt: '2026-10-18T00:00:00.000Z',
      });
      if (input.binding === 'forged') binding.signature = 'forged';
      writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ [ROOT]: { reportBinding: binding } }));
    }
    seedPersistedSessionRows(dataDir, APP, {
      [SESSION]: {
        sessionId: SESSION, larkAppId: APP, chatId: 'oc_test',
        scope: 'thread', rootMessageId: ROOT, status: 'active', cliId: 'dsh',
        chatType: 'group', workingDir: root, ownerOpenId: input.ownerOpenId,
        ...(input.sessionTitle ? { title: input.sessionTitle, titleSource: 'user' } : {}),
        turnReplyContexts: {
          om_turn_1: {
            target: { mode: 'thread', rootMessageId: ROOT },
            sourceMessageId: 'om_turn_1',
            quoteTargetId: 'om_turn_1',
            replyTargetSenderOpenId: input.humanSender ?? DISPATCHER,
            replyTargetSenderIsBot: !input.humanSender,
          },
        },
        // The `--mention-back` gate reads this per-turn participant window.
        replyTargets: {
          om_turn_1: {
            updatedAt: '2026-10-18T00:00:00.000Z',
            senderOpenId: input.humanSender ?? DISPATCHER,
            participants: [{
              openId: input.humanSender ?? DISPATCHER,
              name: input.humanSender ? 'Reviewer' : 'Dispatcher',
              isBot: !input.humanSender,
            }],
            participantsIncomplete: false,
          },
        },
      },
    });
    if (input.dispatcherSession) {
      seedPersistedSessionRows(dataDir, 'cli_dispatcher', {
        sid_dispatcher_in_topic: {
          sessionId: 'sid_dispatcher_in_topic', larkAppId: 'cli_dispatcher', chatId: 'oc_test',
          scope: 'thread', chatType: 'group', workingDir: root, ...input.dispatcherSession,
        },
      });
    }
    const uploadArgs: string[] = [];
    if (input.dispatcherSessionDuringUpload) {
      const image = join(root, 'shot.png');
      writeFileSync(image, 'png-bytes');
      uploadArgs.push('--images', image);
    }
    const bodyArgs: string[] = [];
    if (input.body?.source === 'file') {
      const contentPath = join(root, 'message.md');
      writeFileSync(contentPath, input.body.text);
      bodyArgs.push('--content-file', contentPath);
    }
    const result = spawnSyncTsScript(fixture, ['send', '--response-kind', input.responseKind ?? 'final', ...uploadArgs, ...bodyArgs, ...input.args], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: join(root, 'bots.json'),
        BOTMUX_SESSION_ID: SESSION, BOTMUX_LARK_APP_ID: APP, BOTMUX_TURN_ID: 'om_turn_1',
        BOTMUX_TEST_CAPTURE_HTTP: '1',
        ...(input.dispatcherSessionDuringUpload ? {
          BOTMUX_TEST_ALLOW_IMAGE_UPLOAD: '1',
          BOTMUX_TEST_IMAGE_UPLOAD_SESSION_STATUS:
            `cli_dispatcher:sid_dispatcher_in_topic:${input.dispatcherSessionDuringUpload}`,
        } : {}),
      },
      ...(input.body?.source === 'stdin' ? { input: input.body.text } : {}),
      encoding: 'utf8', timeout: 60_000,
    });
    if (input.requireMentionDecision) {
      expect(result.status, String(result.stderr)).toBe(2);
      expect(String(result.stderr)).toContain('--mention-back');
      expect(String(result.stdout)).not.toContain('CAPTURE_REPLY=');
      return { card: undefined, raw: '', stderr: String(result.stderr) };
    }
    expect(result.status, String(result.stderr)).toBe(0);
    const captured = String(result.stdout).split('\n').find(line => line.startsWith('CAPTURE_REPLY='));
    expect(captured, String(result.stdout) + String(result.stderr)).toBeDefined();
    const body = JSON.parse(captured!.slice('CAPTURE_REPLY='.length)).body;
    const raw = typeof body.content === 'string' ? body.content : JSON.stringify(body.content);
    return { card: JSON.parse(raw), raw, stderr: String(result.stderr) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function footerText(card: any): string {
  const elements: any[] = card?.body?.elements ?? [];
  const footer = elements.find(element => element?.element_id === 'botmux_reply_footer');
  return typeof footer?.content === 'string' ? footer.content : '';
}

describe('a dispatched sub-topic must not @-address the dispatcher bot', () => {
  it('keeps the dispatcher out of the footer for an explicit --mention-back', () => {
    const { card, raw } = runSend({ args: ['--mention-back', '结果已交回原会话。'], binding: 'verified' });
    expect(footerText(card)).not.toContain(`<at id=${DISPATCHER}>`);
    expect(raw).not.toContain(`<at id=${DISPATCHER}>`);
  });

  it('keeps the dispatcher out of the footer for an explicit --mention and instructs foreground botmux report', () => {
    const { raw, stderr } = runSend({ args: ['--mention', `${DISPATCHER}:Dispatcher`, '结果已交回原会话。'], binding: 'verified' });
    expect(raw).not.toContain(`<at id=${DISPATCHER}>`);
    expect(stderr).not.toContain('结果已由 botmux report 交回原会话');
    expect(stderr).toContain('botmux send 不会自动向主控交回结果');
    expect(stderr).toContain('botmux report --status in_progress|completed "<正文>"');
  });

  it('still addresses a human sender in a dispatched topic', () => {
    const { raw } = runSend({
      args: ['--mention-back', '结果已交回原会话。'],
      binding: 'verified', humanSender: HUMAN,
    });
    expect(raw).toContain(`<at id=${HUMAN}>`);
  });

  it('keeps a dispatcher that is also the session owner out of the footer', () => {
    // `/repo`-primed dispatch records the dispatching bot as the owner, so the
    // footer's default `发送给：owner` would name the dispatcher even without any
    // --mention. `buildFooterAddressing` already suppresses a bot owner, so this
    // pins that the @ stays gone when the two rules meet.
    const { raw } = runSend({
      args: ['--mention-back', '结果已交回原会话。'],
      binding: 'verified', ownerOpenId: DISPATCHER,
    });
    expect(raw).not.toContain(`<at id=${DISPATCHER}>`);
  });

  it('keeps the dispatcher @ when the message goes to another topic', () => {
    // `--into <other topic>` / `--top-level` are different destinations: the
    // dispatched-topic rule must not silently strip legitimate addressing
    // there (mentioning the lead from the main conversation is supported).
    const { raw } = runSend({
      args: ['--into', 'om_other_topic', '--mention', `${DISPATCHER}:Dispatcher`, '看下这个'],
      binding: 'verified',
    });
    expect(raw).toContain(`<at id=${DISPATCHER}>`);
  });

  it('resolves the dispatcher through the app-scoped cross-ref, not bots-info', () => {
    // The real routing file is `bot-openids-<app>.json`; bots-info need not carry
    // the peer's open_id. Same outcome must hold on that path.
    const { raw } = runSend({
      args: ['--mention-back', '结果已交回原会话。'],
      binding: 'verified', resolveVia: 'crossRef',
    });
    expect(raw).not.toContain(`<at id=${DISPATCHER}>`);
  });

  it('keeps the dispatcher @ when an explicit --chat-id overrides the destination', () => {
    const { raw } = runSend({
      args: ['--chat-id', 'oc_elsewhere', '--mention', `${DISPATCHER}:Dispatcher`, '看下这个'],
      binding: 'verified',
    });
    expect(raw).toContain(`<at id=${DISPATCHER}>`);
  });

  it('keeps the dispatcher @ for a top-level publish', () => {
    const { raw } = runSend({
      args: ['--top-level', '--mention', `${DISPATCHER}:Dispatcher`, '看下这个'],
      binding: 'verified',
    });
    expect(raw).toContain(`<at id=${DISPATCHER}>`);
  });

  it('addresses a dispatcher that already runs a session inside the dispatched topic', () => {
    // The binding still names the out-of-topic session, but the dispatcher bot
    // took the lead inside this topic: the @ wakes that existing session rather
    // than starting a context-free one, so nothing is stripped or redirected.
    const { raw, stderr } = runSend({
      args: ['--mention', `${DISPATCHER}:Dispatcher`, '结果在这。'],
      binding: 'verified', dispatcherSession: { rootMessageId: ROOT, status: 'active' },
    });
    expect(raw).toContain(`<at id=${DISPATCHER}>`);
    expect(stderr).not.toContain('本话题是派单话题');
  });

  it('keeps the dispatcher out when its session in the topic is closed', () => {
    const { raw } = runSend({
      args: ['--mention', `${DISPATCHER}:Dispatcher`, '结果已交回原会话。'],
      binding: 'verified', dispatcherSession: { rootMessageId: ROOT, status: 'closed' },
    });
    expect(raw).not.toContain(`<at id=${DISPATCHER}>`);
  });

  it('keeps the dispatcher out when its only live session is in another topic', () => {
    const { raw } = runSend({
      args: ['--mention', `${DISPATCHER}:Dispatcher`, '结果已交回原会话。'],
      binding: 'verified', dispatcherSession: { rootMessageId: 'om_orchestrator_root', status: 'active' },
    });
    expect(raw).not.toContain(`<at id=${DISPATCHER}>`);
  });

  it('decides on the session state after the image upload, not the one read before it', () => {
    // The dispatcher's in-topic session closes while the image uploads: by the
    // time the card is addressed an @ would start a context-free session again.
    const closed = runSend({
      args: ['--mention', `${DISPATCHER}:Dispatcher`, '结果已交回原会话。'],
      binding: 'verified', dispatcherSession: { rootMessageId: ROOT, status: 'active' },
      dispatcherSessionDuringUpload: 'closed',
    });
    expect(closed.raw).not.toContain(`<at id=${DISPATCHER}>`);
    // And the reverse: a session that comes alive during the upload is addressed.
    const opened = runSend({
      args: ['--mention', `${DISPATCHER}:Dispatcher`, '结果在这。'],
      binding: 'verified', dispatcherSession: { rootMessageId: ROOT, status: 'closed' },
      dispatcherSessionDuringUpload: 'active',
    });
    expect(opened.raw).toContain(`<at id=${DISPATCHER}>`);
  });

  it('still addresses the dispatcher when the topic binding does not verify', () => {
    const { raw } = runSend({ args: ['--mention-back', '结果已交回原会话。'], binding: 'forged' });
    expect(raw).toContain(`<at id=${DISPATCHER}>`);
  });

  it('still addresses the dispatcher when the topic has no binding', () => {
    const { raw } = runSend({ args: ['--mention-back', '结果已交回原会话。'], binding: 'absent' });
    expect(raw).toContain(`<at id=${DISPATCHER}>`);
  });
});

describe('explicit-only addressing keeps prose literal', () => {
  it('still requires an explicit addressing decision', () => {
    runSend({
      args: ['--no-auto-mention', '请 @Dispatcher 核对。'],
      binding: 'absent', requireMentionDecision: true,
    });
  });

  it('notifies the explicit recipient without auto-mentioning a second bot', () => {
    const { card, raw } = runSend({
      args: ['--mention', `${HUMAN}:Reviewer`, '--no-auto-mention', '同步 @Dispatcher 的变更，请 @Reviewer 核对。'],
      binding: 'absent', resolveVia: 'crossRef',
    });
    expect(raw).toContain('@Dispatcher 的变更');
    expect(raw).toContain('@Reviewer 核对');
    expect(raw).not.toContain(`<at id=${DISPATCHER}>`);
    expect(footerText(card)).toContain(`<at id=${HUMAN}>`);
    expect(raw.match(new RegExp(`<at id=${HUMAN}>`, 'g'))).toHaveLength(1);
  });

  it('keeps the mention-back bot as one body @ while prose mentions stay literal', () => {
    const { card, raw } = runSend({
      args: ['--mention-back', '--no-auto-mention', '同步 @Dispatcher 的变更。示例：`@Dispatcher`'],
      binding: 'absent', resolveVia: 'crossRef',
    });
    expect(raw).toContain('@Dispatcher 的变更');
    expect(raw).toContain('`@Dispatcher`');
    // Current master renders an explicit bot target as a body @ prefix (the
    // executable-dispatch placement from the footer-mention hardening), so the
    // mention-back recipient is notified exactly once and is not duplicated in
    // the footer line.
    expect(raw.match(new RegExp(`<at id=${DISPATCHER}>`, 'g'))).toHaveLength(1);
    expect(footerText(card)).not.toContain(`<at id=${DISPATCHER}>`);
  });

  it.each(['stdin', 'file'] as const)('keeps literal Markdown mentions read from %s', source => {
    const { card, raw } = runSend({
      args: ['--mention', `${HUMAN}:Reviewer`, '--no-auto-mention'],
      body: { source, text: '同步 @Dispatcher 的结果。\n\n`@Reviewer`' },
      binding: 'absent', resolveVia: 'crossRef',
    });
    expect(raw).toContain('@Dispatcher 的结果');
    expect(raw).toContain('`@Reviewer`');
    expect(raw).not.toContain(`<at id=${DISPATCHER}>`);
    expect(footerText(card)).toContain(`<at id=${HUMAN}>`);
  });

  it('preserves the explicit dispatcher guard when targeting the same delegated topic', () => {
    const { raw } = runSend({
      args: ['--mention', `${DISPATCHER}:Dispatcher`, '--no-auto-mention', '记录 @Dispatcher 的进展。'],
      binding: 'verified', resolveVia: 'crossRef',
    });
    expect(raw).toContain('@Dispatcher');
    expect(raw).not.toContain(`<at id=${DISPATCHER}>`);
  });

  it('leaves auxiliary v1 cards unchanged with or without a mention when recipients are hidden', () => {
    const card = { schema: '1.0', elements: [{ tag: 'markdown', content: 'Progress' }] };
    for (const args of [['--mention', HUMAN + ':Reviewer', '--no-auto-mention'], ['--no-mention']]) {
      const sent = runSend({ args: [...args, '--card-json', JSON.stringify(card)], binding: 'absent',
        responseKind: 'auxiliary', replyFooterSession: true, replyFooterRecipients: false });
      expect(sent.card).toEqual(card);
    }
  }, 60_000);

  it('keeps custom-card Markdown literal and mentions the explicit recipient only in the footer', () => {
    const custom = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', content: '关于 @Dispatcher 的交付，请 @Reviewer 看这里。' },
    ] } });
    const { card, raw } = runSend({
      args: ['--mention', `${HUMAN}:Reviewer`, '--no-auto-mention', '--card-json', custom],
      binding: 'absent', resolveVia: 'crossRef',
    });
    expect(card.body.elements[0].content).toContain('@Reviewer 看这里');
    expect(footerText(card)).toContain(`<at id=${HUMAN}>`);
    expect(raw).not.toContain(`<at id=${DISPATCHER}>`);
  });
});

describe('footer session name stays inside the session thread', () => {
  const sid = SESSION.slice(0, 8);
  const cases: Array<[string, string[], boolean]> = [
    ['reply in the session thread', [], true],
    ['--chat-id to the session chat', ['--chat-id', 'oc_test'], true],
    ['--chat-id to another chat', ['--chat-id', 'oc_public'], false],
    ['--top-level', ['--top-level'], false],
    ['--top-level to another chat', ['--top-level', '--chat-id', 'oc_public'], false],
    ['--into another topic', ['--into', 'om_other_root'], false],
  ];
  for (const [label, extra, keepsName] of cases) {
    it(`${label}: ${keepsName ? 'name only' : 'short ID only'}`, () => {
      const { card } = runSend({ args: [...extra, '--no-mention', '公告正文'], binding: 'absent',
        replyFooterSession: true, sessionTitle: '接口改造' });
      const footer = footerText(card).replaceAll('\u2063', '');
      if (keepsName) {
        expect(footer).toContain('接口改造');
        expect(footer).not.toContain('sid:');
      } else {
        expect(footer).toContain(`sid: ${sid}`);
        expect(footer).not.toContain('接口改造');
      }
    }, 60_000);
  }
});

// Sends whose destination is decided outside the flags above: a scheduled
// result target, or a chat-scope --quote that lands in the quoted message's chat.
function runSessionSend(session: Record<string, unknown>, turn: string, args: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-footer-name-'));
  const dataDir = join(root, 'data');
  try {
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: session.sessionId, turnId: turn }));
    const bots = join(root, 'bots.json');
    writeFileSync(bots, JSON.stringify([{ larkAppId: session.larkAppId, larkAppSecret: 'x', cliId: session.cliId,
      replyCardMode: 'legacy', replyFooterSession: true }]));
    seedPersistedSessionRows(dataDir, String(session.larkAppId), { [String(session.sessionId)]: { ...session, workingDir: root } });
    const result = spawnSyncTsScript(fixture, ['send', '--response-kind', 'final', ...args], {
      cwd: repoRoot, encoding: 'utf8', timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: bots,
        BOTMUX_SESSION_ID: String(session.sessionId), BOTMUX_TURN_ID: turn, BOTMUX_LARK_APP_ID: String(session.larkAppId),
        BOTMUX_TEST_CAPTURE_HTTP: '1' },
    });
    expect(result.status, String(result.stderr)).toBe(0);
    return String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
      .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)) as { path: string; body: Record<string, unknown> });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('footer session name stays out of scheduled result targets and quoted chats', () => {
  const NAME = '接口改造';
  const createdAt = '2026-10-18T00:00:00.000Z';

  it('a scheduled result sent to another chat carries only the short ID', () => {
    const turn = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
    const requests = runSessionSend({ sessionId: 'sched_results', larkAppId: 'cli_review', cliId: 'claude-code', pid: process.pid,
      chatId: 'oc_execution', chatType: 'group', scope: 'thread', rootMessageId: 'om_execution',
      title: NAME, titleSource: 'user', status: 'active', createdAt,
      scheduledRun: { taskId: 'abcdef12', runId: 'run_results', turnId: turn,
        resultDelivery: { users: [], chats: ['oc_public_other'] } } }, turn, ['--no-mention', '定时结果']);
    const toTarget = requests.filter(request => request.body.receive_id === 'oc_public_other');
    expect(toTarget.length).toBeGreaterThan(0);
    expect(JSON.stringify(toTarget)).toContain('sid: sched_re');
    expect(JSON.stringify(requests)).not.toContain(NAME);
  }, 90_000);

  it('a chat-scope --quote of another message carries only the short ID', () => {
    const turn = 'om_turn_1';
    const session = { sessionId: 'sid_chat', larkAppId: 'cli_test', cliId: 'dsh',
      chatId: 'oc_test', chatType: 'group', scope: 'chat', rootMessageId: 'om_root',
      title: NAME, titleSource: 'user', status: 'active', createdAt,
      turnReplyContexts: { [turn]: { target: { mode: 'plain' }, sourceMessageId: turn, quoteTargetId: turn } } };
    const quoted = runSessionSend(session, turn, ['--quote', 'om_foreign_chat_msg', '--no-mention', 'hello'])
      .filter(request => request.path.includes('om_foreign_chat_msg'));
    expect(quoted.length).toBeGreaterThan(0);
    expect(JSON.stringify(quoted)).toContain('sid: sid_chat');
    expect(JSON.stringify(quoted)).not.toContain(NAME);
    // 同一会话不带 --quote 时照常显示名字，确认上面的断言不是因为名字本来就没有。
    const plain = runSessionSend(session, turn, ['--no-mention', 'hello']);
    expect(JSON.stringify(plain)).toContain(`\u2063\u2063${NAME}\u2063\u2063`);
    expect(JSON.stringify(plain)).not.toContain('sid_chat');
  }, 90_000);
});

describe('footer session name stays out of an explicit --reply-to destination', () => {
  const NAME = '接口改造';
  const createdAt = '2026-10-18T00:00:00.000Z';
  it('an explicit --reply-to that lands in another topic carries only the short ID', () => {
    // 本轮引用的是别的话题里的消息（quoteTargetId 会被出口登记为已知消息），
    // 但显式 --reply-to 把回复落到那条消息所在的话题；名字不能跟着跨话题。
    const turn = 'om_turn_1';
    const session = { sessionId: 'sid_rt01', larkAppId: 'cli_test', cliId: 'dsh',
      chatId: 'oc_test', chatType: 'group', scope: 'thread', rootMessageId: 'om_root',
      title: NAME, titleSource: 'user', status: 'active', createdAt,
      turnReplyContexts: {
        [turn]: { target: { mode: 'thread', rootMessageId: 'om_root' }, sourceMessageId: turn,
          quoteTargetId: 'om_other_topic_msg' },
        om_other_topic_msg: { target: { mode: 'quote', rootMessageId: 'om_other_topic_msg' } },
      } };
    const requests = runSessionSend(session, turn, ['--reply-to', 'om_other_topic_msg', '--no-mention', 'hello']);
    const target = requests.filter(request => request.path.includes('om_other_topic_msg'));
    expect(target.length).toBeGreaterThan(0);
    expect(JSON.stringify(target)).toContain('sid: sid_rt01');
    expect(JSON.stringify(target)).not.toContain(NAME);
  }, 90_000);
});

describe("unified reply card keeps the session name across progress and final", () => {
  function unifiedEnv() {
    const root = mkdtempSync(join(tmpdir(), "botmux-footer-unified-"));
    const dataDir = join(root, "data");
    const turn = "om_turn";
    mkdirSync(join(dataDir, ".botmux-cli-pids"), { recursive: true });
    writeFileSync(join(dataDir, ".botmux-cli-pids", String(process.pid)), JSON.stringify({ sessionId: "sid_u", turnId: turn }));
    const bots = join(root, "bots.json");
    writeFileSync(bots, JSON.stringify([{ larkAppId: "cli_test", larkAppSecret: "x", cliId: "codex",
      replyFooterSession: true, replyCardMode: "unified", cotEnabled: false }]));
    seedPersistedSessionRows(dataDir, "cli_test", { sid_u: {
      sessionId: "sid_u", larkAppId: "cli_test", cliId: "codex", chatType: "group", status: "active",
      createdAt: "2026-10-18T00:00:00.000Z", pid: process.pid, workingDir: root,
      chatId: "oc_home", scope: "thread", rootMessageId: "om_root", title: "接口改造", titleSource: "user",
      turnReplyContexts: { [turn]: { target: { mode: "thread", rootMessageId: "om_root" }, sourceMessageId: turn } },
    } } as never);
    const run = (args: string[]) => {
      const result = spawnSyncTsScript(fixture, ["send", "--no-mention", ...args], {
        cwd: repoRoot, encoding: "utf8", timeout: 60_000,
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: bots,
          BOTMUX_SESSION_ID: "sid_u", BOTMUX_TURN_ID: turn, BOTMUX_LARK_APP_ID: "cli_test", BOTMUX_TEST_CAPTURE_HTTP: "1",
          BOTMUX_DAEMON_IPC_PORT: "49501", BOTMUX_TEST_NATIVE_COT_BARRIER: "ready" },
      });
      expect(result.status, String(result.stderr)).toBe(0);
      return String(result.stdout).split("\n").filter(line => line.startsWith("CAPTURE_REPLY="))
        .map(line => JSON.parse(line.slice("CAPTURE_REPLY=".length)) as { method?: string; path: string; body: unknown });
    };
    return { root, dataDir, turn, run };
  }
  const named = (request: { body: unknown }) => JSON.stringify(request.body).includes("\u2063\u2063接口改造\u2063\u2063");

  it("a final PATCH of the turn card created by an earlier progress send keeps the name", async () => {
    const env = unifiedEnv();
    try {
      await new TurnReplyCardStore(env.dataDir).prepare({ larkAppId: "cli_test", sessionId: "sid_u", turnId: env.turn },
        { mode: "unified", chatId: "oc_home", rootId: "om_root" });
      const progress = env.run(["--response-kind", "progress", "step one"]);
      expect(progress.map(request => request.path)).toEqual(["/open-apis/im/v1/messages/om_root/reply"]);
      const final = env.run(["--response-kind", "final", "final answer"]);
      const patch = final.filter(request => request.method === "PATCH");
      expect(patch).toHaveLength(1);
      expect(named(patch[0])).toBe(true);
      // 同一轮改发到别的话题：新建消息，不带名字。
      const elsewhere = env.run(["--response-kind", "auxiliary", "--into", "om_other_root", "follow-up"]);
      expect(elsewhere.length).toBeGreaterThan(0);
      for (const request of elsewhere) {
        expect(request.path).toContain("om_other_root");
        expect(JSON.stringify(request.body)).not.toContain("接口改造");
      }
    } finally {
      rmSync(env.root, { recursive: true, force: true });
    }
  }, 120_000);

  it("a final PATCH of a daemon-created home card keeps the name and persists its delivered target", async () => {
    const env = unifiedEnv();
    const previousDataDir = config.session.dataDir;
    try {
      config.session.dataDir = env.dataDir;
      registerBot({ larkAppId: "cli_test", larkAppSecret: "x", cliId: "codex",
        replyFooterSession: true, replyCardMode: "unified", cotEnabled: false,
        oncallGroup: { enabled: true, chatIds: ["oc_home"] } } as never);
      const ds = {
        larkAppId: "cli_test", chatId: "oc_home", chatType: "group", scope: "thread",
        currentTurnId: env.turn,
        session: {
          sessionId: "sid_u", larkAppId: "cli_test", cliId: "codex", chatId: "oc_home", chatType: "group",
          scope: "thread", rootMessageId: "om_root", title: "接口改造", titleSource: "user",
          status: "active", createdAt: "2026-10-18T00:00:00.000Z", workingDir: env.root,
        },
      } as DaemonSession;
      // The daemon creates the card before the independent CLI final process.
      await updateTurnReplyCard(ds, env.turn, { kind: "start" }, async () => "om_daemon_home_card");
      const created = new TurnReplyCardStore(env.dataDir).read({ larkAppId: "cli_test", sessionId: "sid_u", turnId: env.turn });
      expect(created?.messageId).toBe("om_daemon_home_card");
      expect(created?.deliveredTarget).toEqual({ mode: "thread", rootMessageId: "om_root" });
      expect(new OncallGroupStore(env.dataDir).findSource("cli_test", "om_daemon_home_card")?.deliveredTarget)
        .toEqual({ mode: "thread", rootMessageId: "om_root" });
      config.session.dataDir = previousDataDir;
      __testOnly_resetBotRegistry();

      const final = env.run(["--response-kind", "final", "final answer"]);
      const patch = final.filter(request => request.method === "PATCH");
      expect(patch).toHaveLength(1);
      expect(patch[0].path).toContain("om_daemon_home_card");
      expect(named(patch[0])).toBe(true);
    } finally {
      config.session.dataDir = previousDataDir;
      __testOnly_resetBotRegistry();
      rmSync(env.root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("cross-topic unified card PATCH keeps the name out", () => {
  const NAME = "跨话题会话名";
  const createdAt = "2026-10-18T00:00:00.000Z";

  function crossTopicEnv() {
    const root = mkdtempSync(join(tmpdir(), "botmux-footer-unified-cross-"));
    const dataDir = join(root, "data");
    const turn = "om_turn";
    mkdirSync(join(dataDir, ".botmux-cli-pids"), { recursive: true });
    writeFileSync(join(dataDir, ".botmux-cli-pids", String(process.pid)),
      JSON.stringify({ sessionId: "sid_cross", turnId: turn }));
    const bots = join(root, "bots.json");
    writeFileSync(bots, JSON.stringify([{ larkAppId: "cli_test", larkAppSecret: "x", cliId: "codex",
      replyFooterSession: true, replyCardMode: "unified", cotEnabled: false }]));
    seedPersistedSessionRows(dataDir, "cli_test", { sid_cross: {
      sessionId: "sid_cross", larkAppId: "cli_test", cliId: "codex", chatType: "group", status: "active",
      createdAt, pid: process.pid, workingDir: root,
      chatId: "oc_home", scope: "thread", rootMessageId: "om_root",
      title: NAME, titleSource: "user",
      turnReplyContexts: {
        [turn]: { target: { mode: "thread", rootMessageId: "om_root" }, sourceMessageId: turn,
          quoteTargetId: "om_other_topic_msg" },
        om_other_topic_msg: { target: { mode: "quote", rootMessageId: "om_other_topic_msg" } },
      },
    } } as never);
    const run = (args: string[]) => {
      const result = spawnSyncTsScript(fixture, ["send", "--no-mention", ...args], {
        cwd: repoRoot, encoding: "utf8", timeout: 90_000,
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: bots,
          BOTMUX_SESSION_ID: "sid_cross", BOTMUX_TURN_ID: turn, BOTMUX_LARK_APP_ID: "cli_test",
          BOTMUX_TEST_CAPTURE_HTTP: "1", BOTMUX_DAEMON_IPC_PORT: "49501", BOTMUX_TEST_NATIVE_COT_BARRIER: "ready" },
      });
      expect(result.status, String(result.stderr)).toBe(0);
      return String(result.stdout).split("\n").filter(line => line.startsWith("CAPTURE_REPLY="))
        .map(line => JSON.parse(line.slice("CAPTURE_REPLY=".length)) as { method?: string; path: string; body: unknown });
    };
    return { root, dataDir, turn, run };
  }

  it("a progress detoured to another topic then a plain final PATCH never re-adds the name", async () => {
    const e = crossTopicEnv();
    try {
      await new TurnReplyCardStore(e.dataDir).prepare(
        { larkAppId: "cli_test", sessionId: "sid_cross", turnId: e.turn },
        { mode: "unified", chatId: "oc_home", rootId: "om_root" });
      // Process 1: explicit --reply-to creates the unified card in the other topic.
      const progress = e.run(["--response-kind", "progress", "--reply-to", "om_other_topic_msg", "step"]);
      expect(progress.some(r => r.path.includes("om_other_topic_msg"))).toBe(true);
      expect(JSON.stringify(progress)).not.toContain(NAME);
      // Process 2: plain final (no routing flags) PATCHes the persisted card.
      const final = e.run(["--response-kind", "final", "answer"]);
      const patch = final.filter(r => r.method === "PATCH");
      expect(patch).toHaveLength(1);
      expect(JSON.stringify(patch)).toContain("sid: sid_cros");
      expect(JSON.stringify(patch)).not.toContain(NAME);
    } finally {
      rmSync(e.root, { recursive: true, force: true });
    }
  }, 120_000);

  it("a legacy record without deliveredTarget must not trust prepared rootId for a detoured card", async () => {
    // --reply-to shipped (2026-11-11) before deliveredTarget persistence
    // (2026-11-27). An upgraded install can hold a record with the home
    // prepared rootId + a cross-topic messageId and no deliveredTarget.
    const e = crossTopicEnv();
    try {
      await new TurnReplyCardStore(e.dataDir).prepare(
        { larkAppId: "cli_test", sessionId: "sid_cross", turnId: e.turn },
        { mode: "unified", chatId: "oc_home", rootId: "om_root" });
      const progress = e.run(["--response-kind", "progress", "--reply-to", "om_other_topic_msg", "step"]);
      expect(progress.some(r => r.path.includes("om_other_topic_msg"))).toBe(true);

      // Rewrite the persisted record to the pre-deliveredTarget shape.
      const dir = join(e.dataDir, "turn-reply-cards");
      const file = readdirSync(dir).find(name => name.endsWith(".json"));
      expect(file).toBeDefined();
      const recordPath = join(dir, file!);
      const record = JSON.parse(readFileSync(recordPath, "utf8"));
      delete record.deliveredTarget;
      writeFileSync(recordPath, JSON.stringify(record));

      const final = e.run(["--response-kind", "final", "answer"]);
      const patch = final.filter(r => r.method === "PATCH");
      expect(patch).toHaveLength(1);
      expect(JSON.stringify(patch)).toContain("sid: sid_cros");
      expect(JSON.stringify(patch)).not.toContain(NAME);
    } finally {
      rmSync(e.root, { recursive: true, force: true });
    }
  }, 120_000);
});
