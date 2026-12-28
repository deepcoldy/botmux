import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SessionRow } from '../src/core/dashboard-rows.js';
import { composeDetail } from '../src/dashboard/session-card-model.js';
import { globalConfigPath } from '../src/global-config.js';
import type { CardActionData } from '../src/im/lark/card-handler.js';
import {
  buildSessionsCard,
  buildSessionsDetailCard,
  buildSessionTerminalUrl,
  handleSessionsCardAction,
  SESSIONS_ACTION_CLOSE,
  SESSIONS_ACTION_DETAIL,
  SESSIONS_ACTION_LOCATE,
  SESSIONS_ACTION_PAGE,
  SESSIONS_ACTION_REFRESH,
  SESSIONS_ACTION_RESUME,
} from '../src/im/lark/sessions-card.js';

const INVOKER = 'ou_owner';
const LARK_APP_ID = 'cli_hardening_test';
const NOW = 2_000_000;

let testHome: string;
beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'botmux-sessions-card-hardening-'));
  vi.stubEnv('HOME', testHome);
  mkdirSync(dirname(globalConfigPath()), { recursive: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(testHome, { recursive: true, force: true });
});

function makeRow(over: Partial<SessionRow> = {}): SessionRow {
  return {
    sessionId: 'sess_default',
    rootMessageId: 'om_root',
    chatId: 'oc_chat',
    chatType: 'group',
    title: 'default session',
    cliId: 'claude-code',
    workingDir: '~/work',
    status: 'idle',
    lastMessageAt: 1_000_000,
    cliVersion: 'unknown',
    webPort: 7891,
    scope: 'thread',
    spawnedAt: 0,
    larkAppId: LARK_APP_ID,
    isOncall: false,
    hasHistory: true,
    ...over,
  } as SessionRow;
}

function makeAction(
  value: Record<string, unknown>,
  operator = INVOKER,
  actionExtra: Record<string, unknown> = {},
): CardActionData {
  return {
    operator: { open_id: operator },
    action: { value, ...actionExtra },
    context: { open_message_id: 'om_card' },
  } as unknown as CardActionData;
}

function makeDeps(
  requestImpl: (req: { method: string; path: string }) => Promise<unknown>,
) {
  const requestSpy = vi.fn(requestImpl);
  const createClient = vi.fn(() => ({ request: requestSpy }) as any);
  return {
    createClient,
    getOwnerOpenId: () => INVOKER,
    locale: 'zh' as const,
    nowMs: () => NOW,
    requestSpy,
  };
}

function findActionButtons(cardData: Record<string, unknown>): Record<string, any>[] {
  const elements = (cardData.elements as any[]) ?? [];
  return elements
    .filter((e: any) => e.tag === 'action')
    .flatMap((e: any) => (e.actions as any[]) ?? []);
}

describe('sessions-card hardening: close notice markdown sanitization and bounds', () => {
  it('escapes HTML/markdown link payloads, collapses control chars, and truncates oversized residual taskId and archiveError', async () => {
    const longPadding = 'x'.repeat(2000);
    const maliciousTaskId = `<at id=all></at></font> [login](https://evil.test)\r\n*bold* ${longPadding}`;
    const maliciousArchiveErr = `<at id=all></at> [phish](https://evil.test)\n${longPadding}`;

    const deps = makeDeps(async (req) => {
      if (req.method === 'GET') {
        return { status: 200, body: { sessions: [makeRow({ sessionId: 'sess_close', status: 'idle' })] }, raw: '' };
      }
      return {
        status: 200,
        body: {
          ok: true,
          outcome: 'closed_with_residual',
          residual: { reason: 'mojo_lineage_quarantined', taskId: maliciousTaskId },
          archiveError: maliciousArchiveErr,
        },
        raw: '',
      };
    });

    const res = await handleSessionsCardAction(
      makeAction({ action: SESSIONS_ACTION_CLOSE, invoker_open_id: INVOKER, session_id: 'sess_close' }),
      LARK_APP_ID,
      deps,
    );

    expect(res.toast).toBeUndefined();
    expect(res.card?.data).toBeDefined();
    const elements = ((res.card?.data as any).elements as any[]).filter(e => e.tag === 'markdown');
    expect(elements).toHaveLength(2);

    const archiveBanner = String(elements[0].content);
    const residualBanner = String(elements[1].content);

    for (const banner of [archiveBanner, residualBanner]) {
      expect(banner).not.toMatch(/<at\b/);
      expect(banner).not.toContain('</font>');
      expect(banner).not.toMatch(/[\r\n]/);
      expect(banner).toContain('&lt;at id=all&gt;');
      expect(banner).toContain('…');
      // 2000-char payload must be truncated well below original size.
      expect(banner.length).toBeLessThan(600);
    }

    expect(residualBanner).toContain('\\[login\\](https://evil.test)');
    expect(archiveBanner).toContain('\\[phish\\](https://evil.test)');
  });

  it('truncates banner text by code points without splitting an emoji', async () => {
    const payload = `${'a'.repeat(238)}😀${'b'.repeat(100)}`;
    const deps = makeDeps(async (req) => {
      if (req.method === 'GET') {
        return { status: 200, body: { sessions: [makeRow({ sessionId: 'sess_emoji', status: 'idle' })] }, raw: '' };
      }
      return { status: 200, body: { ok: true, archiveError: payload }, raw: '' };
    });

    const res = await handleSessionsCardAction(
      makeAction({ action: SESSIONS_ACTION_CLOSE, invoker_open_id: INVOKER, session_id: 'sess_emoji' }),
      LARK_APP_ID,
      deps,
    );
    const banner = String(((res.card?.data as any).elements as any[])
      .find(e => e.tag === 'markdown')?.content ?? '');

    expect(banner).toContain('😀');
    expect(banner).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(banner).toContain('…');
  });

  it('safely formats non-string archiveError objects without emitting [object Object]', async () => {
    const depsEmptyObj = makeDeps(async (req) => {
      if (req.method === 'GET') {
        return { status: 200, body: { sessions: [makeRow({ sessionId: 'sess_obj', status: 'idle' })] }, raw: '' };
      }
      return { status: 200, body: { ok: true, outcome: 'closed', archiveError: {} }, raw: '' };
    });

    const resEmpty = await handleSessionsCardAction(
      makeAction({ action: SESSIONS_ACTION_CLOSE, invoker_open_id: INVOKER, session_id: 'sess_obj' }),
      LARK_APP_ID,
      depsEmptyObj,
    );
    const emptyJson = JSON.stringify(resEmpty.card?.data);
    expect(emptyJson).not.toContain('[object Object]');
    expect(emptyJson).toContain('unknown');

    const depsMsgObj = makeDeps(async (req) => {
      if (req.method === 'GET') {
        return { status: 200, body: { sessions: [makeRow({ sessionId: 'sess_msg', status: 'idle' })] }, raw: '' };
      }
      return {
        status: 200,
        body: { ok: true, outcome: 'closed', archiveError: { message: '<at id=all></at>\ndisk full' } },
        raw: '',
      };
    });

    const resMsg = await handleSessionsCardAction(
      makeAction({ action: SESSIONS_ACTION_CLOSE, invoker_open_id: INVOKER, session_id: 'sess_msg' }),
      LARK_APP_ID,
      depsMsgObj,
    );
    const msgBanner = String(((resMsg.card?.data as any).elements as any[]).find(e => e.tag === 'markdown')?.content);
    expect(msgBanner).not.toMatch(/<at\b/);
    expect(msgBanner).toContain('&lt;at id=all&gt;');
    expect(msgBanner).toContain('disk full');
  });
});

describe('sessions-card hardening: detail card URL scheme and format validation', () => {
  const baseOpts = { invokerOpenId: INVOKER, locale: 'zh' as const, nowMs: NOW };

  it.each([
    'javascript:alert(1)',
    'file:///etc/passwd',
    'file://example.com/etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    '   ',
    'https://applink.feishu.cn/client/chat/open\n?x=1',
    `https://applink.feishu.cn/client/chat/open?pad=${'a'.repeat(2100)}`,
    'https://applink.feishu.cn@evil.example/',
    'https://applink.feishu.cn\\@evil.com/',
    'http://user:pass@host:7891/',
    `https://example.com/${'中'.repeat(300)}`,
    'not-a-valid-url',
  ])('disables chat-scope locate without a valid direct link (%s)', (badLink) => {
    const detail = composeDetail(makeRow({ sessionId: 'sess_chat', status: 'idle', scope: 'chat' }), NOW);
    const parsed = JSON.parse(buildSessionsDetailCard(detail, { ...baseOpts, feishuChatLink: badLink }));
    const locateBtn = findActionButtons(parsed)[0];

    expect(locateBtn.disabled).toBe(true);
    expect(locateBtn.multi_url).toBeUndefined();
    expect(locateBtn.value).toBeUndefined();
    expect(JSON.stringify(parsed)).toContain('群聊链接无效');
  });

  it('keeps thread-scope locate callback when chat link is invalid or absent', () => {
    const detail = composeDetail(makeRow({ sessionId: 'sess_thread', status: 'idle', scope: 'thread' }), NOW);
    for (const feishuChatLink of ['not-a-valid-url', undefined]) {
      const parsed = JSON.parse(buildSessionsDetailCard(detail, { ...baseOpts, feishuChatLink }));
      const locateBtn = findActionButtons(parsed)[0];
      expect(locateBtn.disabled).toBeUndefined();
      expect(locateBtn.multi_url).toBeUndefined();
      expect(locateBtn.value?.action).toBe(SESSIONS_ACTION_LOCATE);
      expect(locateBtn.value?.session_id).toBe('sess_thread');
    }
  });

  it.each([
    'javascript:evil()',
    'file:///etc/passwd',
    'file://example.com/etc/passwd',
    'data:text/plain,hello',
    '   ',
    'http://host:7891/\r\ninjected',
    `http://host:7891/${'a'.repeat(2100)}`,
    'http://',
    'https://applink.feishu.cn@evil.example/',
    'https://applink.feishu.cn\\@evil.com/',
    'http://user:pass@host:7891/',
    `https://example.com/${'中'.repeat(300)}`,
  ])('disables terminal button and omits multi_url when terminalUrl is invalid (%s)', (badUrl) => {
    const detail = composeDetail(makeRow({ sessionId: 'sess_term', status: 'idle', webPort: 7891 }), NOW);
    const parsed = JSON.parse(buildSessionsDetailCard(detail, { ...baseOpts, terminalUrl: badUrl }));
    const terminalBtn = findActionButtons(parsed)[1];

    expect(terminalBtn.disabled).toBe(true);
    expect(terminalBtn.multi_url).toBeUndefined();
  });

  it('disables chat-scope locate when the direct link is absent', () => {
    const detail = composeDetail(makeRow({ sessionId: 'sess_chat_missing', status: 'idle', scope: 'chat' }), NOW);
    const parsed = JSON.parse(buildSessionsDetailCard(detail, { ...baseOpts }));
    const locateBtn = findActionButtons(parsed)[0];

    expect(locateBtn.disabled).toBe(true);
    expect(locateBtn.multi_url).toBeUndefined();
    expect(locateBtn.value).toBeUndefined();
  });

  it('keeps valid https/http URLs on locate and terminal buttons', () => {
    const detail = composeDetail(makeRow({ sessionId: 'sess_ok', status: 'idle', scope: 'chat', webPort: 7891 }), NOW);
    const parsed = JSON.parse(buildSessionsDetailCard(detail, {
      ...baseOpts,
      feishuChatLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_chat',
      terminalUrl: 'http://host:7891/s/sess_ok',
    }));
    const [locateBtn, terminalBtn] = findActionButtons(parsed);

    expect(locateBtn.multi_url?.url).toBe('https://applink.feishu.cn/client/chat/open?openChatId=oc_chat');
    expect(terminalBtn.disabled).not.toBe(true);
    expect(terminalBtn.multi_url?.url).toBe('http://host:7891/s/sess_ok');
  });
});

describe('sessions-card hardening: markdown links in session-controlled fields', () => {
  const linkTitle = '[官方登录](https://evil.example/phish)';
  const linkDir = '~/work [目录](https://evil.example/dir)';
  const linkCli = '[claude](https://evil.example/cli)';
  const linkStatus = '[idle](https://evil.example/status)';
  const linkChat = 'oc_[chat](https://evil.example/chat)';

  function markdownContents(cardJson: string): string[] {
    return (JSON.parse(cardJson).elements as any[])
      .filter((e: any) => e.tag === 'div' && typeof e.text?.content === 'string')
      .map((e: any) => e.text.content as string);
  }

  it('escapes link syntax in list title and working directory', () => {
    const rows = [makeRow({ sessionId: 'sess_link_list', title: linkTitle, workingDir: linkDir })];
    const contents = markdownContents(buildSessionsCard(
      rows,
      { invokerOpenId: INVOKER, locale: 'zh', page: 1 },
      NOW,
    ));
    const joined = contents.join('\n');

    expect(joined).toContain('\\[官方登录\\]');
    expect(joined).toContain('\\[目录\\]');
    for (const content of contents) expect(content).not.toMatch(/(?<!\\)\]\(/);
  });

  it('escapes link syntax in detail title and metadata fields', () => {
    const row = makeRow({
      sessionId: 'sess_link_detail',
      title: linkTitle,
      workingDir: linkDir,
      cliId: linkCli as SessionRow['cliId'],
      status: linkStatus as SessionRow['status'],
      chatId: linkChat,
    });
    const detail = composeDetail(row, NOW);
    const json = buildSessionsDetailCard(detail, {
      invokerOpenId: INVOKER,
      locale: 'zh',
      nowMs: NOW,
    });
    const contents = markdownContents(json);
    const joined = contents.join('\n');

    expect(joined).toContain('\\[官方登录\\]');
    expect(joined).toContain('\\[目录\\]');
    expect(joined).toContain('\\[claude\\]');
    expect(joined).toContain('\\[idle\\]');
    expect(joined).toContain('\\[chat\\]');
    for (const content of contents) expect(content).not.toMatch(/(?<!\\)\]\(/);
  });
});

describe('sessions-card hardening: stale port isolation on resume fallback', () => {
  it.each([
    ['row vanished on 2nd GET', async () => ({ status: 200, body: { sessions: [] }, raw: '' })],
    ['2nd GET returns 500', async () => ({ status: 500, body: { error: 'boom' }, raw: '' })],
    ['2nd GET throws', async () => { throw new Error('network_blip'); }],
  ])('clears stale webPort and proxyPort when %s', async (_label, secondGet) => {
    const staleClosedRow = makeRow({
      sessionId: 'sess_stale_resume',
      status: 'closed',
      webPort: 7891,
      proxyPort: 8801,
    });
    let getCount = 0;
    const deps = makeDeps(async (req) => {
      if (req.method === 'GET') {
        getCount += 1;
        if (getCount === 1) return { status: 200, body: { sessions: [staleClosedRow] }, raw: '' };
        return secondGet();
      }
      return { status: 200, body: { ok: true }, raw: '' };
    });

    const res = await handleSessionsCardAction(
      makeAction({ action: SESSIONS_ACTION_RESUME, invoker_open_id: INVOKER, session_id: 'sess_stale_resume' }),
      LARK_APP_ID,
      deps,
    );

    expect(res.toast).toBeUndefined();
    expect(res.card?.data).toBeDefined();
    const terminalBtn = findActionButtons(res.card!.data)[1];
    expect(terminalBtn.disabled).toBe(true);
    expect(terminalBtn.multi_url).toBeUndefined();

    const json = JSON.stringify(res.card!.data);
    expect(json).not.toContain('multi_url');
    expect(json).not.toContain('7891');
    expect(json).not.toContain('8801');
  });
});

describe('sessions-card hardening: pagination, port, and integer parsing boundaries', () => {
  it('treats fractional pageSize < 1 (0.5) as default page size instead of emitting page_size="0"', () => {
    const rows = Array.from({ length: 12 }, (_, i) =>
      makeRow({ sessionId: `sess_p_${i}`, title: `t-${i}`, status: 'idle' }),
    );
    const json = buildSessionsCard(rows, { invokerOpenId: INVOKER, locale: 'zh', page: 1, pageSize: 0.5 }, NOW);
    const parsed = JSON.parse(json);
    const buttons = findActionButtons(parsed);
    const detailBtns = buttons.filter(b => b.value?.action === SESSIONS_ACTION_DETAIL);

    // Unified default page size is 5 (12 rows -> 3 pages), never 20 rows or page_size="0".
    expect(detailBtns).toHaveLength(5);
    expect(json).toContain('第 1/3 页');
    for (const b of buttons) {
      expect(b.value?.page_size).not.toBe('0');
    }
  });

  it('rejects out-of-range, non-integer, and non-finite ports in buildSessionTerminalUrl', () => {
    for (const badPort of [0, -1, 65536, 70000, 8080.5, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(buildSessionTerminalUrl(makeRow({ webPort: badPort, proxyPort: undefined }), LARK_APP_ID)).toBeNull();
      expect(buildSessionTerminalUrl(makeRow({ webPort: null, proxyPort: badPort }), LARK_APP_ID)).toBeNull();
    }
    expect(buildSessionTerminalUrl(makeRow({ sessionId: '..', proxyPort: 8801, webPort: null }), LARK_APP_ID)).toBeNull();
    expect(buildSessionTerminalUrl(makeRow({ sessionId: '', proxyPort: 8801, webPort: null }), LARK_APP_ID)).toBeNull();

    expect(buildSessionTerminalUrl(makeRow({ webPort: 1, proxyPort: undefined }), LARK_APP_ID)).toContain(':1');
    expect(buildSessionTerminalUrl(makeRow({ webPort: 65535, proxyPort: undefined }), LARK_APP_ID)).toContain(':65535');
    expect(buildSessionTerminalUrl(makeRow({ sessionId: 'sess_ok', proxyPort: 8801, webPort: null }), LARK_APP_ID))
      .toContain(':8801/s/sess_ok');
  });

  it('uses strict positive integer parsing for page/page_size and lets empty value.page fall back to action.option', async () => {
    const rows = Array.from({ length: 60 }, (_, i) =>
      makeRow({ sessionId: `sess_pg_${i}`, title: `t-${i}`, status: 'idle' }),
    );
    const deps = makeDeps(async () => ({ status: 200, body: { sessions: rows }, raw: '' }));

    // Mixed non-digit suffix "10abc" must NOT parse as 10.
    const mixedRes = await handleSessionsCardAction(
      makeAction({ action: SESSIONS_ACTION_PAGE, invoker_open_id: INVOKER, page: '10abc' }),
      LARK_APP_ID,
      deps,
    );
    expect(JSON.stringify(mixedRes.card?.data)).toContain('第 1/12 页');

    // Oversized integer string must NOT serialize into scientific notation ("1e+21") on detail back button.
    const hugeDetailRes = await handleSessionsCardAction(
      makeAction({
        action: SESSIONS_ACTION_DETAIL,
        invoker_open_id: INVOKER,
        session_id: 'sess_pg_0',
        page: '999999999999999999999',
        page_size: '3abc',
      }),
      LARK_APP_ID,
      deps,
    );
    const detailJson = JSON.stringify(hugeDetailRes.card?.data);
    expect(detailJson).not.toContain('1e+21');
    expect(detailJson).not.toContain('"page_size":"3"');

    // Empty string value.page must NOT swallow select_static's action.option="3".
    const optionFallbackRes = await handleSessionsCardAction(
      makeAction(
        { action: SESSIONS_ACTION_PAGE, invoker_open_id: INVOKER, page: '' },
        INVOKER,
        { option: '3' },
      ),
      LARK_APP_ID,
      deps,
    );
    expect(JSON.stringify(optionFallbackRes.card?.data)).toContain('第 3/12 页');
  });
});

describe('sessions-card hardening: malformed payloads, dirty rows, and non-Error throws', () => {
  it.each([
    ['sessions is an object', { status: 200, body: { sessions: { broken: true } }, raw: '' }],
    ['sessions is a string', { status: 200, body: { sessions: 'oops' }, raw: '' }],
    ['sessions is a number', { status: 200, body: { sessions: 42 }, raw: '' }],
    ['sessions is null', { status: 200, body: { sessions: null }, raw: '' }],
    ['body is null', { status: 200, body: null, raw: '' }],
    ['body is primitive', { status: 200, body: 'not-json', raw: '' }],
  ])('fails closed with invalid_response toast when %s', async (_label, resp) => {
    const deps = makeDeps(async () => resp);
    const res = await handleSessionsCardAction(
      makeAction({ action: SESSIONS_ACTION_REFRESH, invoker_open_id: INVOKER }),
      LARK_APP_ID,
      deps,
    );
    expect(res.card).toBeUndefined();
    expect(res.toast?.type).toBe('error');
    expect(res.toast?.content).toContain('invalid_response');
  });

  it('filters dirty/null rows and normalizes wrong field types without throwing TypeError', () => {
    const dirtyRows = [
      null,
      undefined,
      'corrupt',
      { sessionId: '..', title: 'traversal-row' },
      {
        sessionId: 'sess_dirty_1',
        title: 12345,
        workingDir: { nested: true },
        chatId: 999,
        status: null,
        cliId: 42,
        lastMessageAt: Number.NaN,
        webPort: 70000,
      },
    ] as unknown as SessionRow[];

    const json = buildSessionsCard(dirtyRows, { invokerOpenId: INVOKER, locale: 'zh', page: 1 }, NOW);
    const parsed = JSON.parse(json);
    const detailBtns = findActionButtons(parsed).filter(b => b.value?.action === SESSIONS_ACTION_DETAIL);

    expect(detailBtns).toHaveLength(1);
    expect(detailBtns[0].value.session_id).toBe('sess_dirty_1');
    expect(json).toContain('sess_dirty_1');
    expect(json).not.toContain('traversal-row');
  });

  it.each([
    ['null', null, 'unknown_error'],
    ['undefined', undefined, 'unknown_error'],
    ['string', 'timeout', 'timeout'],
    ['object with multiline message', { message: 'line1\r\nline2' }, 'line1 line2'],
  ])('handles non-Error throw (%s) without secondary crash', async (_label, thrown, expectedReason) => {
    const deps = makeDeps(async () => { throw thrown; });
    const res = await handleSessionsCardAction(
      makeAction({ action: SESSIONS_ACTION_REFRESH, invoker_open_id: INVOKER }),
      LARK_APP_ID,
      deps,
    );
    expect(res.card).toBeUndefined();
    expect(res.toast?.type).toBe('error');
    expect(res.toast?.content).toContain(expectedReason);
  });

  it('rejects non-object action.value and prototype-inherited auth fields cleanly', async () => {
    const deps = makeDeps(async () => ({ status: 200, body: { sessions: [] }, raw: '' }));

    const strVal = await handleSessionsCardAction(
      { operator: { open_id: INVOKER }, action: { value: 'not-an-object' } } as unknown as CardActionData,
      LARK_APP_ID,
      deps,
    );
    expect(strVal.card).toBeUndefined();
    expect(strVal.toast?.type).toBe('info');

    const nullEnvelope = await handleSessionsCardAction(null as unknown as CardActionData, LARK_APP_ID, deps);
    expect(nullEnvelope.card).toBeUndefined();
    expect(nullEnvelope.toast?.type).toBe('info');

    const protoValue = Object.create({
      action: SESSIONS_ACTION_REFRESH,
      invoker_open_id: INVOKER,
    });
    const protoRes = await handleSessionsCardAction(
      { operator: { open_id: INVOKER }, action: { value: protoValue } } as unknown as CardActionData,
      LARK_APP_ID,
      deps,
    );
    expect(protoRes.card).toBeUndefined();
    expect(protoRes.toast?.type).toBe('info');
    expect(deps.createClient).not.toHaveBeenCalled();
  });

  it('ignores non-string object body.error and falls back to http_<status>', async () => {
    const deps = makeDeps(async () => ({ status: 502, body: { error: { nested: true } }, raw: '' }));
    const res = await handleSessionsCardAction(
      makeAction({ action: SESSIONS_ACTION_REFRESH, invoker_open_id: INVOKER }),
      LARK_APP_ID,
      deps,
    );
    expect(res.toast?.type).toBe('error');
    expect(res.toast?.content).toContain('http_502');
    expect(res.toast?.content).not.toContain('[object Object]');
  });
});

describe('sessions-card hardening: strict session_id routing key validation', () => {
  const badIds = [
    '.',
    '..',
    '../close',
    'sess/sub',
    'sess\\sub',
    'sess?scope=global',
    'sess#frag',
    'sess\r\nbad',
    'sess\0null',
    '   ',
    ' sess_lead',
    'sess_trail ',
    'a'.repeat(257),
  ];

  const scopedActions = [
    SESSIONS_ACTION_DETAIL,
    SESSIONS_ACTION_CLOSE,
    SESSIONS_ACTION_LOCATE,
    SESSIONS_ACTION_RESUME,
  ] as const;

  it.each(scopedActions)('blocks unsafe session_id on %s before any daemon GET/POST', async (action) => {
    // Even if a compromised daemon list were to contain a matching rogue row
    // like sessionId="..", the pre-client gate must reject it with 0 daemon calls.
    const deps = makeDeps(async () => ({
      status: 200,
      body: { sessions: [makeRow({ sessionId: '..', status: 'idle' })] },
      raw: '',
    }));

    for (const badId of badIds) {
      const res = await handleSessionsCardAction(
        makeAction({ action, invoker_open_id: INVOKER, session_id: badId }),
        LARK_APP_ID,
        deps,
      );
      expect(res.card).toBeUndefined();
      expect(res.toast?.type).toBe('error');
      expect(res.toast?.content).toContain('会话不存在');
    }

    expect(deps.createClient).not.toHaveBeenCalled();
    expect(deps.requestSpy).not.toHaveBeenCalled();
  });
});
