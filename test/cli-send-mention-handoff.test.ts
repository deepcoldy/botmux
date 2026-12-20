/**
 * `botmux send --mention <bot on this machine>` (D2): the real CLI asks the
 * daemon to register the handoff before the message leaves and binds it to the
 * exact message id afterwards. A send without such a mention, or a daemon that
 * declines, leaves the send exactly as before.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

let dir: string;
let server: Server;
let port: number;
let calls: Array<{ path: string; body: any }>;
let prepareReply: Record<string, unknown>;
const DELIVERY = '11111111-2222-4333-8444-555555555555';

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-mention-handoff-'));
  calls = [];
  prepareReply = { ok: true, delegated: true, deliveryId: DELIVERY, targetAppIds: ['cli_peer'] };
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let body: any = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* recorded as empty */ }
      calls.push({ path: req.url ?? '', body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/dispatch-user/mention-prepare') return res.end(JSON.stringify(prepareReply));
      if (req.url === '/api/dispatch-user/mention-bind') return res.end(JSON.stringify({ ok: true, bound: true }));
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not_in_test' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

async function send(
  args: string[],
  options: {
    memberMode?: 'success' | 'fail' | 'success-failure' | 'failure-success';
    userMemberMode?: 'success' | 'empty' | 'fail';
    coordinator?: boolean;
    stewardEnabled?: boolean;
    ownerEmail?: boolean;
    dispatchBinding?: boolean;
    dispatchReplySenderOpenId?: string;
  } = {},
): Promise<{ code: number | null; out: string; err: string }> {
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const botsPath = join(dir, 'bots.json');
  writeFileSync(botsPath, JSON.stringify([
    { larkAppId: 'cli_test', larkAppSecret: 'test', cliId: 'claude-code', allowedUsers: options.stewardEnabled === undefined ? [] : [options.ownerEmail ? 'owner@example.test' : 'ou_323704099e07e1f3291c92166ee5a9a8'], workingDir: dir,
      ...(options.stewardEnabled === undefined ? {} : { steward: { enabled: options.stewardEnabled } }) },
  ]));
  // This machine's bots, and the open_id this app sees the peer bot as.
  writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([
    { larkAppId: 'cli_test', botName: 'Self', botOpenId: 'ou_self_own' },
    { larkAppId: 'cli_peer', botName: 'Peer', botOpenId: 'ou_peer_own' },
  ]));
  writeFileSync(join(dataDir, 'bot-openids-cli_test.json'), JSON.stringify({ Peer: 'ou_69e9ce5ba90525d3f70e5b318403bd18' }));
  seedPersistedSessionRows(dataDir, 'cli_test', {
    'test-handoff': {
      sessionId: 'test-handoff', larkAppId: 'cli_test', chatId: 'oc_test',
      scope: options.coordinator || options.dispatchBinding ? 'thread' : 'chat', status: 'active', cliId: 'claude-code', workingDir: dir,
      rootMessageId: options.coordinator || options.dispatchBinding ? 'om_topic' : undefined,
      // The legacy no-turn send path reads this exact sender for both explicit
      // --mention and --mention-back; leave bot-ness unknown on purpose.
      quoteTargetSenderOpenId: options.dispatchBinding
        ? (options.dispatchReplySenderOpenId ?? 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90')
        : undefined,
      turnReplyContexts: options.dispatchBinding ? {
        om_dispatch_turn: {
          target: { mode: 'thread', rootMessageId: 'om_topic' },
          replyTargetSenderOpenId: options.dispatchReplySenderOpenId ?? 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90',
        },
      } : undefined,
      replyTargets: options.dispatchBinding ? {
        om_dispatch_turn: {
          updatedAt: new Date().toISOString(),
          senderOpenId: options.dispatchReplySenderOpenId ?? 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90',
          participants: [{ openId: options.dispatchReplySenderOpenId ?? 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90' }],
        },
      } : undefined,
      ownerOpenId: options.dispatchBinding ? undefined : 'ou_owner', createdAt: new Date(0).toISOString(),
    },
  });
  if (options.coordinator) {
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({
      om_topic: { orchAppId: 'cli_test', orchChatId: 'oc_test', targetChatId: 'oc_test' },
    }));
  }
  if (options.dispatchBinding) {
    const { createDispatchReportBinding, loadOrCreateDispatchReportBindingSecret } = await import('../src/core/dispatch-report-binding.js');
    const reportBinding = createDispatchReportBinding(loadOrCreateDispatchReportBindingSecret(dataDir), {
      dispatchRoot: 'om_topic', targetLarkAppId: 'cli_orchestrator', targetSessionId: 'session-orchestrator',
      targetChatId: 'oc_orchestrator', targetScope: 'chat', sourceName: 'review', issuedAt: new Date().toISOString(),
    });
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_topic: { reportBinding } }));
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
      sessionId: 'test-handoff', turnId: 'om_dispatch_turn',
    }));
  }
  const child = spawnTsScript(fileURLToPath(new URL('./fixtures/send-mention-handoff-capture.ts', import.meta.url)), args, {
    env: {
      PATH: process.env.PATH, HOME: dir, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: botsPath,
      BOTMUX_TEST_BOT_MEMBER_MODE: options.memberMode ?? 'success',
      BOTMUX_TEST_USER_MEMBER_MODE: options.userMemberMode ?? 'success',
      BOTMUX_LARK_APP_ID: 'cli_test', BOTMUX_SESSION_ID: 'test-handoff', BOTMUX_CHAT_ID: 'oc_test',
      BOTMUX_SESSION_SCOPE: options.coordinator || options.dispatchBinding ? 'thread' : 'chat', BOTMUX_DAEMON_IPC_PORT: String(port),
      ...(options.dispatchBinding ? { BOTMUX_TURN_ID: 'om_dispatch_turn' } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout!.on('data', chunk => { out += chunk; });
  child.stderr!.on('data', chunk => { err += chunk; });
  const code = await new Promise<number | null>(resolve => child.on('close', resolve));
  return { code, out, err };
}
const handoffCalls = () => calls.filter(call => call.path.startsWith('/api/dispatch-user/'));

describe('botmux send --mention handoff', () => {
  it('registers the handoff before the message leaves and binds it to the sent message id', async () => {
    const result = await send(['send', '--mention', 'ou_69e9ce5ba90525d3f70e5b318403bd18:Peer', '请接手这一步']);
    expect(result.code, result.err + result.out).toBe(0);
    const [prepare, bind] = handoffCalls();
    expect(prepare).toMatchObject({
      path: '/api/dispatch-user/mention-prepare',
      body: { sessionId: 'test-handoff', chatId: 'oc_test', targetAppIds: ['cli_peer'] },
    });
    expect(bind).toMatchObject({
      path: '/api/dispatch-user/mention-bind',
      body: { sessionId: 'test-handoff', deliveryId: DELIVERY, messageId: 'om_handoff_sent' },
    });
    // The process names target bots only; who the human is stays the daemon's call.
    expect(Object.keys(prepare.body).filter(key => /open|union|caller|user/i.test(key))).toEqual([]);
    expect(result.out).toContain('CAPTURE_MESSAGE=');
  });

  it('puts an explicit bot dispatch in the body instead of the signed reply footer', async () => {
    const peer = 'ou_69e9ce5ba90525d3f70e5b318403bd18';
    const result = await send(['send', '--mention', `${peer}:Peer`, '请接手这一步']);
    expect(result.code, result.err + result.out).toBe(0);
    const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
    expect(raw).toBeDefined();
    const card = JSON.parse(JSON.parse(raw!).content);
    const elements = card.body.elements as Array<any>;
    expect(elements[0]?.content).toContain(`<at id=${peer}></at>`);
    const footer = elements.find(element => element.element_id === 'botmux_reply_footer');
    expect(footer?.content ?? '').not.toContain(peer);
  });

  it('moves a known bot --mention into a custom schema-2 card body and leaves the footer without it', async () => {
    const peer = 'ou_69e9ce5ba90525d3f70e5b318403bd18';
    const customCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '自定义卡片正文' }] },
    });
    const result = await send(['send', '--mention', `${peer}:Peer`, '--card-json', customCard]);
    expect(result.code, result.err + result.out).toBe(0);
    const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
    expect(raw).toBeDefined();
    const envelope = JSON.parse(raw!);
    const card = JSON.parse(envelope.content);
    const elements = card.body.elements as Array<any>;
    // The executable bot mention is prepended as its own body element; the
    // caller's original card elements are preserved after it.
    expect(elements[0]).toMatchObject({ tag: 'markdown', content: `<at id=${peer}></at>` });
    expect(elements.some(element => element.content === '自定义卡片正文')).toBe(true);
    const footer = elements.find(element => element.element_id === 'botmux_reply_footer');
    expect(footer?.content ?? '').not.toContain(peer);
  });

  it('renders a repeated identical --mention only once in the body (review R1 nit)', async () => {
    const peer = 'ou_69e9ce5ba90525d3f70e5b318403bd18';
    const atCount = (out: string): number => {
      const raw = out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
      expect(raw).toBeDefined();
      const card = JSON.parse(JSON.parse(raw!).content);
      return String(JSON.stringify(card)).match(new RegExp(`<at id=${peer}></at>`, 'g'))?.length ?? 0;
    };
    // Default layout card path.
    const defaultResult = await send(['send', '--mention', `${peer}:Peer`, '--mention', `${peer}:Peer`, '请接手']);
    expect(defaultResult.code, defaultResult.err + defaultResult.out).toBe(0);
    expect(atCount(defaultResult.out)).toBe(1);
    // Custom schema-2 card path.
    const customCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '自定义卡片正文' }] },
    });
    const customResult = await send(['send', '--mention', `${peer}:Peer`, '--mention', `${peer}:Peer`, '--card-json', customCard]);
    expect(customResult.code, customResult.err + customResult.out).toBe(0);
    expect(atCount(customResult.out)).toBe(1);
  });

  it('moves an explicit --mention of a cross-ref-unknown bot to the body using live chat bot members (review R2 #1)', async () => {
    // This id is NOT in the seeded bot-openids cross-ref; the capture fixture's
    // /members/bots response lists it as a bot in the target chat.
    const peer = 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const elementsOf = (out: string): Array<any> => {
      const raw = out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
      expect(raw).toBeDefined();
      const card = JSON.parse(JSON.parse(raw!).content);
      return card.body.elements as Array<any>;
    };
    const footerHas = (elements: Array<any>, id: string): boolean =>
      Boolean(elements.find(element => element.element_id === 'botmux_reply_footer')?.content?.includes(id));

    const defaultResult = await send(['send', '--mention', `${peer}:R2Peer`, '请接手这一步']);
    expect(defaultResult.code, defaultResult.err + defaultResult.out).toBe(0);
    const defaultElements = elementsOf(defaultResult.out);
    expect(defaultElements[0]?.content).toContain(`<at id=${peer}></at>`);
    expect(footerHas(defaultElements, peer)).toBe(false);

    const customCard = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '自定义卡片正文' }] },
    });
    const customResult = await send(['send', '--mention', `${peer}:R2Peer`, '--card-json', customCard]);
    expect(customResult.code, customResult.err + customResult.out).toBe(0);
    const customElements = elementsOf(customResult.out);
    expect(customElements[0]).toMatchObject({ tag: 'markdown', content: `<at id=${peer}></at>` });
    expect(customElements.some(element => element.content === '自定义卡片正文')).toBe(true);
    expect(footerHas(customElements, peer)).toBe(false);
  });

  it('keeps an explicit target in the body when live membership is unavailable (review R3 #1)', async () => {
    const peer = 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const result = await send(['send', '--response-kind', 'final', '--mention', `${peer}:Peer`, '请接手这一步'], {
      memberMode: 'fail',
    });
    expect(result.code, result.err + result.out).toBe(0);
    expect(result.out.match(/^BOT_MEMBER_CALL=/gm)).toHaveLength(1);
    const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
    expect(raw).toBeDefined();
    const card = JSON.parse(JSON.parse(raw!).content);
    expect(card.body.elements[0]?.content).toContain(`<at id=${peer}></at>`);
    const footer = card.body.elements.find((element: any) => element.element_id === 'botmux_reply_footer');
    expect(footer?.content ?? '').not.toContain(peer);
  });

  it.each(['success-failure', 'failure-success'] as const)(
    'uses one membership snapshot for body and coordinator routing (%s, review R3 #2)', async memberMode => {
      const peer = 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90';
      const result = await send(['send', '--response-kind', 'final', '--mention', `${peer}:Peer`, '请接手这一步'], {
        memberMode, coordinator: true,
      });
      // The second scripted answer must never be observed: one authoritative
      // lookup decides both body placement and coordinator filtering.
      expect(result.out.match(/^BOT_MEMBER_CALL=/gm)).toHaveLength(1);
      if (memberMode === 'success-failure') {
        expect(result.code, result.err + result.out).toBe(0);
        const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
        expect(raw).toBeDefined();
        const card = JSON.parse(JSON.parse(raw!).content);
        expect(card.body.elements[0]?.content).toContain(`<at id=${peer}></at>`);
        const footer = card.body.elements.find((element: any) => element.element_id === 'botmux_reply_footer');
        expect(footer?.content ?? '').not.toContain(peer);
      } else {
        // The chosen fail-closed policy: an explicit target with no cross-ref
        // proof and no live snapshot is an error, never a footer-only success.
        expect(result.code).not.toBe(0);
        expect(result.out).not.toContain('CAPTURE_MESSAGE=');
      }
    },
  );

  it.each([
    { flag: '--mention', memberMode: 'fail' },
    { flag: '--mention-back', memberMode: 'fail' },
    { flag: '--mention', memberMode: 'success' },
    { flag: '--mention-back', memberMode: 'success' },
  ] as const)(
    'fails closed for an unproven explicit target in a verified dispatch topic ($flag/$memberMode, review R3 boundary)', async ({ flag, memberMode }) => {
      const dispatcher = 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90';
      const args = flag === '--mention'
        ? ['send', '--response-kind', 'final', flag, `${dispatcher}:Dispatcher`, '请接手这一步']
        : ['send', '--response-kind', 'final', flag, '请接手这一步'];
      const result = await send(args, { memberMode, dispatchBinding: true });
      expect(result.code).not.toBe(0);
      expect(result.out.match(/^BOT_MEMBER_CALL=/gm)).toHaveLength(1);
      // No provider message is allowed, whether the live member list is absent
      // or merely proves that the target is some bot in the chat.
      expect(result.out).not.toContain('CAPTURE_MESSAGE=');
      if (memberMode === 'success') {
        expect(result.out).not.toContain('USER_MEMBER_CALL=');
      }
    },
  );

  it.each(['success', 'fail'] as const)(
    'allows explicit --mention of a live-verified human chat member in a verified dispatch topic (bot roster: %s)', async memberMode => {
      const human = 'ou_323704099e07e1f3291c92166ee5a9a8';
      const result = await send(['send', '--response-kind', 'final', '--mention', `${human}:Someone`, '已完成，请确认'], {
        memberMode, dispatchBinding: true,
      });
      expect(result.code, result.err + result.out).toBe(0);
      expect(result.out.match(/^BOT_MEMBER_CALL=/gm)).toHaveLength(1);
      expect(result.out.match(/^USER_MEMBER_CALL=/gm)).toHaveLength(1);
      const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
      expect(raw).toBeDefined();
      const card = JSON.parse(JSON.parse(raw!).content);
      const elements = card.body.elements as Array<any>;
      expect(elements[0]?.content ?? '').not.toContain(`<at id=${human}></at>`);
      const footer = elements.find(element => element.element_id === 'botmux_reply_footer');
      expect(footer?.content ?? '').toContain(`<at id=${human}></at>`);
    },
  );

  it('keeps a live-verified human --mention-back when replyTargetSenderIsBot is unknown in a verified dispatch topic', async () => {
    const human = 'ou_323704099e07e1f3291c92166ee5a9a8';
    const result = await send(['send', '--response-kind', 'final', '--mention-back', '已完成，请确认'], {
      dispatchBinding: true,
      dispatchReplySenderOpenId: human,
    });
    expect(result.code, result.err + result.out).toBe(0);
    const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
    expect(raw).toBeDefined();
    const card = JSON.parse(JSON.parse(raw!).content);
    const footer = (card.body.elements as Array<any>).find(element => element.element_id === 'botmux_reply_footer');
    expect(footer?.content ?? '').toContain(`<at id=${human}></at>`);
  });

  it('resolves the steward owner from an email allowlist in the one-shot CLI', async () => {
    const owner = 'ou_323704099e07e1f3291c92166ee5a9a8';
    const result = await send(['send', '--mention', `${owner}:Owner`, 'Please look'], { coordinator: true, stewardEnabled: true, ownerEmail: true });
    expect(result.code, result.err + result.out).toBe(0);
    const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
    expect(raw).toBeDefined();
    expect(JSON.stringify(JSON.parse(JSON.parse(raw!).content))).toContain(`<at id=${owner}>`);
  });

  it.each(['empty', 'fail'] as const)(
    'still fails closed in a verified dispatch topic when the target is not confirmed as a human chat member (user roster: %s)', async userMemberMode => {
      const unknown = 'ou_323704099e07e1f3291c92166ee5a9a8';
      const result = await send(['send', '--response-kind', 'final', '--mention', `${unknown}:Unknown`, '请确认'], {
        dispatchBinding: true, userMemberMode,
      });
      expect(result.code).not.toBe(0);
      expect(result.out).not.toContain('CAPTURE_MESSAGE=');
    },
  );

  it('still fails closed when a verified dispatch topic mixes a live-verified human with an unregistered bot', async () => {
    const human = 'ou_323704099e07e1f3291c92166ee5a9a8';
    const bot = 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const result = await send(
      ['send', '--response-kind', 'final', '--mention', `${human}:Someone`, '--mention', `${bot}:Dispatcher`, '请确认'],
      { dispatchBinding: true },
    );
    expect(result.code).not.toBe(0);
    expect(result.out).not.toContain('CAPTURE_MESSAGE=');
    expect(result.err).toContain(bot);
    expect(result.err).not.toContain(human);
  });

  it('keeps coordinator human scrubbing after the failed-roster human confirmation opens the gate', async () => {
    // /members confirmation only proves the target is a human (so the hard
    // fail-closed gate may open). The coordinator policy still removes human
    // @s except the bound secretary owner; confirming identity must not bypass
    // that separate policy.
    const human = 'ou_323704099e07e1f3291c92166ee5a9a8';
    const result = await send(['send', '--response-kind', 'final', '--mention', `${human}:Someone`, '协调话题请确认'], {
      coordinator: true, memberMode: 'fail', userMemberMode: 'success',
    });
    expect(result.code, result.err + result.out).toBe(0);
    const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
    expect(raw).toBeDefined();
    const card = JSON.parse(JSON.parse(raw!).content);
    expect(JSON.stringify(card)).not.toContain(`<at id=${human}>`);
    expect(result.err).toContain('已去掉这些 @');
  });

  it.each([
    [true, 'ou_323704099e07e1f3291c92166ee5a9a8', true],
    [false, 'ou_323704099e07e1f3291c92166ee5a9a8', false],
    [true, 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', false],
  ])('only keeps the configured steward owner (enabled=%s, target=%s)', async (stewardEnabled, target, kept) => {
    const result = await send(['send', '--mention', `${target}:Person`, 'Please look'], { coordinator: true, stewardEnabled });
    expect(result.code, result.err + result.out).toBe(0);
    const raw = result.out.match(/^CAPTURE_MESSAGE=(.+)$/m)?.[1];
    expect(raw).toBeDefined();
    expect(JSON.stringify(JSON.parse(JSON.parse(raw!).content)).includes(`<at id=${target}>`)).toBe(kept);
  });

  it('a bot woken by an @ written in the text is a handoff target too', async () => {
    const result = await send(['send', '--mention', 'ou_323704099e07e1f3291c92166ee5a9a8:Someone', '请 @Peer 接手这一步']);
    expect(result.code, result.err + result.out).toBe(0);
    expect(result.out).toContain('ou_69e9ce5ba90525d3f70e5b318403bd18');
    expect(handoffCalls()[0]).toMatchObject({
      path: '/api/dispatch-user/mention-prepare', body: { targetAppIds: ['cli_peer'] },
    });
  });

  it('asks nothing for a mention of a person', async () => {
    const result = await send(['send', '--mention', 'ou_323704099e07e1f3291c92166ee5a9a8:Someone', '看一下']);
    expect(result.code, result.err + result.out).toBe(0);
    expect(handoffCalls()).toEqual([]);
    expect(result.out).not.toContain('USER_MEMBER_CALL=');
  });

  it('does not fetch the live bot roster for an ordinary send with --no-mention', async () => {
    // Regression for the unconditional listCurrentChatBotMembers call introduced
    // by the footer-routing change: an ordinary group send with explicit
    // --no-mention (no unresolved target, no coordinator topic) must not issue
    // GET /chats/{id}/members/bots at all.
    const result = await send(['send', '--no-mention', '普通群里的一条普通消息']);
    expect(result.code, result.err + result.out).toBe(0);
    expect(result.out).toContain('CAPTURE_MESSAGE=');
    expect(result.out).not.toContain('BOT_MEMBER_CALL=');
  });

  it('does not fetch the live bot roster when every explicit mention is cross-ref-known', async () => {
    const peer = 'ou_69e9ce5ba90525d3f70e5b318403bd18';
    const result = await send(['send', '--mention', `${peer}:Peer`, '请接手这一步']);
    expect(result.code, result.err + result.out).toBe(0);
    expect(result.out).toContain('CAPTURE_MESSAGE=');
    expect(result.out).not.toContain('BOT_MEMBER_CALL=');
  });

  it('sends unchanged and binds nothing when the daemon declines', async () => {
    prepareReply = { ok: true, delegated: false, reason: 'delegate_on_mention_off' };
    const result = await send(['send', '--mention', 'ou_69e9ce5ba90525d3f70e5b318403bd18:Peer', '请接手这一步']);
    expect(result.code, result.err + result.out).toBe(0);
    expect(handoffCalls().map(call => call.path)).toEqual(['/api/dispatch-user/mention-prepare']);
    expect(result.out).toContain('CAPTURE_MESSAGE=');
  });
});
