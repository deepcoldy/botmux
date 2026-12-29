/**
 * Security hardening behavioral tests for `src/im/lark/groups-card.ts`.
 *
 * Covers:
 *  - Markdown / URL link injection & single-line newline/control-char spoofing
 *  - Callback path traversal (`chatId`, `larkAppId`) & unsafe `workingDir`
 *  - Fail-closed write/read daemon response checks & non-Error throw handling
 *  - Pagination division-by-zero prevention for fractional `pageSize` in (0, 1)
 *  - Defensive callback payload parsing, strict integer page parsing, and
 *    `project_worker_app_ids` deduplication / validation / capping
 */

import { describe, expect, it, vi } from 'vitest';

import type {
  GroupsBotInput,
  GroupsChatInput,
  GroupsMemberBotInput,
} from '../src/dashboard/groups-card-model.js';
import type { CardActionData } from '../src/im/lark/card-handler.js';
import { DASH_PAGE_SIZE } from '../src/im/lark/dash-card-common.js';
import {
  buildGroupsCard,
  buildGroupsDetailCard,
  buildGroupsRoleCard,
  buildProjectGroupRolesCard,
  handleGroupsCardAction,
  GROUPS_ACTION_ADD_BOT,
  GROUPS_ACTION_DETAIL,
  GROUPS_ACTION_LEAVE_BOT,
  GROUPS_ACTION_ONCALL_BIND,
  GROUPS_ACTION_ONCALL_UNBIND,
  GROUPS_ACTION_PAGE,
  GROUPS_ACTION_PROJECT_ROLES,
  GROUPS_ACTION_REFRESH,
  GROUPS_ACTION_ROLE_DELETE,
  GROUPS_ACTION_ROLE_OPEN,
  GROUPS_ACTION_ROLE_SAVE,
} from '../src/im/lark/groups-card.js';

const INVOKER = 'ou_owner';
const LARK_APP_ID = 'cli_test';
const SELF_BOT: GroupsBotInput = { larkAppId: LARK_APP_ID, botName: 'self-bot' };

const oncallSuffix = (appId: string) =>
  `id_${Array.from(new TextEncoder().encode(appId), b => b.toString(16).padStart(2, '0')).join('')}`;

function member(over: Partial<GroupsMemberBotInput> = {}): GroupsMemberBotInput {
  return {
    larkAppId: LARK_APP_ID,
    botName: 'self-bot',
    inChat: true,
    oncallChat: null,
    ...over,
  };
}

function chat(over: Partial<GroupsChatInput> = {}): GroupsChatInput {
  return {
    chatId: 'oc_default1234',
    name: 'default-room',
    memberBots: [member()],
    ...over,
  };
}

function makeDeps(requestImpl: (req: any) => Promise<any>) {
  const requestSpy = vi.fn(requestImpl);
  return {
    createClient: vi.fn(() => ({ request: requestSpy } as any)),
    getOwnerOpenId: () => INVOKER,
    locale: 'zh' as const,
    requestSpy,
  };
}

function makeAction(
  value: unknown,
  opts: { operator?: unknown; option?: unknown; formValue?: unknown; inputValue?: unknown } = {},
): CardActionData {
  return {
    operator: 'operator' in opts ? opts.operator : { open_id: INVOKER },
    action: {
      value,
      ...('option' in opts ? { option: opts.option } : {}),
      ...('formValue' in opts ? { form_value: opts.formValue } : {}),
      ...('inputValue' in opts ? { input_value: opts.inputValue } : {}),
    },
    context: { open_message_id: 'om_card' },
  } as any;
}

function collectActionValues(cardObj: any): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const el of (cardObj.elements ?? []) as any[]) {
    if (el?.tag === 'action' && Array.isArray(el.actions)) {
      for (const a of el.actions) {
        if (a?.value && typeof a.value === 'object') out.push(a.value);
      }
    }
    if (el?.tag === 'form' && Array.isArray(el.elements)) {
      for (const fe of el.elements) {
        if (fe?.value && typeof fe.value === 'object') out.push(fe.value);
      }
    }
  }
  return out;
}

function makePaginatedChats(): GroupsChatInput[] {
  // 两个整页加一个群，确保跳页选择器出现，且首页和第二页的群数相同。
  return Array.from({ length: 2 * DASH_PAGE_SIZE + 1 }, (_, i) =>
    chat({ chatId: `oc_p${i}`, name: `room-${i}` }),
  );
}

function expectDefaultSizePage(cardObj: any, chats: GroupsChatInput[], page: number) {
  const actions = (cardObj?.elements ?? [])
    .filter((el: any) => el?.tag === 'action')
    .flatMap((el: any) => el.actions ?? []);
  const select = actions.find((a: any) => a?.tag === 'select_static');
  expect(select?.initial_option).toBe(String(page));
  const pageCount = Math.ceil(chats.length / DASH_PAGE_SIZE);
  expect(select.options.map((option: any) => option.value)).toEqual(
    Array.from({ length: pageCount }, (_, i) => String(i + 1)),
  );

  // 分页控件正确时，群行仍可能为空或错页。按管理按钮绑定的群 ID 核对实际切片。
  const managedIds = collectActionValues(cardObj)
    .filter(v => v.action === GROUPS_ACTION_DETAIL)
    .map(v => v.chat_id);
  const start = (page - 1) * DASH_PAGE_SIZE;
  expect(managedIds).toEqual(chats.slice(start, start + DASH_PAGE_SIZE).map(c => c.chatId));
}

describe('groups-card Markdown/URL 注入与换行控制字符防护', () => {
  it('buildGroupsCard 转义群名中的 Markdown 链接/图片并折叠单行换行与控制字符', () => {
    const evilName = 'room [phish](https://evil.example) ![img](https://evil.example/x.png)\n# spoof\r\n\u0000tail';
    const json = buildGroupsCard(
      {
        chats: [chat({ chatId: 'oc_md_01', name: evilName })],
        bots: [SELF_BOT],
      },
      { invokerOpenId: INVOKER, locale: 'zh', page: 1 },
    );
    const parsed = JSON.parse(json);
    const rowDiv = (parsed.elements as any[]).find(
      e => e?.tag === 'div' && typeof e.text?.content === 'string' && e.text.content.includes('phish'),
    );
    expect(rowDiv).toBeDefined();
    const content = rowDiv.text.content as string;
    const firstLine = content.split('\n')[0]!;
    // 标题在第一行 **...** 内不得出现裸换行或未转义 Markdown 链接
    expect(firstLine).toContain('\\[phish\\]\\(https://evil.example\\)');
    expect(firstLine).toContain('!\\[img\\]\\(https://evil.example/x.png\\)');
    expect(firstLine).not.toContain('[phish](');
    expect(firstLine).not.toContain('![img](');
    expect(firstLine).toContain('# spoof tail');
    expect(content).not.toContain('\u0000');
    expect(content).not.toContain('\r');
    // 只有标题行与次级灰字行两行，未因群名换行伪造第三行
    expect(content.split('\n')).toHaveLength(2);
  });

  it('buildGroupsDetailCard 转义群名、Bot 名与 oncallWorkingDir 中的链接与换行', () => {
    const group = chat({
      chatId: 'oc_detail_md',
      name: 'grp [click](lark://evil)\n# injected',
      memberBots: [
        member({
          botName: 'bot [bad](javascript:alert(1))\r\nline2',
          oncallChat: {
            chatId: 'oc_detail_md',
            workingDir: '/repo/[dir](https://evil.example)\n# fake',
          },
        }),
      ],
    });
    const bots: GroupsBotInput[] = [
      { larkAppId: LARK_APP_ID, botName: 'bot [bad](javascript:alert(1))\r\nline2' },
    ];
    const json = buildGroupsDetailCard(
      { chats: [group], bots },
      group,
      { invokerOpenId: INVOKER, locale: 'zh', page: 1 },
    );
    const parsed = JSON.parse(json);
    const mdDivs = (parsed.elements as any[])
      .filter(e => e?.tag === 'div' && typeof e.text?.content === 'string')
      .map(e => e.text.content as string);

    const headerDiv = mdDivs[0]!;
    expect(headerDiv).toContain('\\[click\\]\\(lark://evil\\)');
    expect(headerDiv).not.toContain('[click](');
    expect(headerDiv.split('\n')).toHaveLength(2);

    const memberDiv = mdDivs[1]!;
    expect(memberDiv).toContain('\\[bad\\]\\(javascript:alert\\(1\\)\\)');
    expect(memberDiv).toContain('/repo/\\[dir\\]\\(https://evil.example\\)');
    expect(memberDiv).not.toContain('[bad](');
    expect(memberDiv).not.toContain('[dir](');
    expect(memberDiv.split('\n')).toHaveLength(2);
  });

  it('buildProjectGroupRolesCard 转义群名与 Bot 名中的链接与控制字符', () => {
    const group = chat({
      chatId: 'oc_proj_md',
      name: 'proj [phish](https://evil.example)\n# spoof',
      memberBots: [member({ botName: 'coord [link](https://evil.example)\r\u0007x' })],
    });
    const bots: GroupsBotInput[] = [
      { larkAppId: LARK_APP_ID, botName: 'coord [link](https://evil.example)\r\u0007x' },
    ];
    const json = buildProjectGroupRolesCard(
      { chats: [group], bots },
      group,
      { coordinatorAppId: LARK_APP_ID, workerAppIds: [] },
      { invokerOpenId: INVOKER, locale: 'zh' },
    );
    const parsed = JSON.parse(json);
    const mdDivs = (parsed.elements as any[])
      .filter(e => e?.tag === 'div' && typeof e.text?.content === 'string')
      .map(e => e.text.content as string);
    expect(mdDivs[0]).toContain('\\[phish\\]\\(https://evil.example\\)');
    expect(mdDivs[0]).not.toContain('[phish](');
    expect(mdDivs[0]!.split('\n')).toHaveLength(2);
    expect(mdDivs[1]).toContain('\\[link\\]\\(https://evil.example\\)');
    expect(mdDivs[1]).not.toContain('[link](');
    expect(mdDivs[1]).not.toContain('\u0007');
    expect(mdDivs[1]!.split('\n')).toHaveLength(2);
  });

  it('buildGroupsRoleCard 对多行 roleContent 预览转义链接并清洗控制字符，同时保留合法换行与表单原值', () => {
    const rawRole = 'line1 [phish](https://evil.example)\r\nline2 ![pic](https://evil.example/a.png)\u0000\u0007\tkept';
    const json = buildGroupsRoleCard(
      chat({ chatId: 'oc_role_md', name: 'room [a](https://evil.example)\nspoof' }),
      {
        botName: 'bot [b](https://evil.example)\nspoof',
        larkAppId: LARK_APP_ID,
        status: 'in',
        hasRole: true,
        oncallWorkingDir: null,
        isOwnerBot: false,
        bind: { enabled: true },
        unbind: { enabled: false },
      },
      rawRole,
      { invokerOpenId: INVOKER, locale: 'zh', page: 1 },
    );
    const parsed = JSON.parse(json);
    const headerDiv = (parsed.elements as any[])[0].text.content as string;
    expect(headerDiv).not.toContain('[a](');
    expect(headerDiv).not.toContain('[b](');
    expect(headerDiv.split('\n')).toHaveLength(2);

    const previewDiv = (parsed.elements as any[])[2].text.content as string;
    expect(previewDiv).toContain('\\[phish\\]\\(https://evil.example\\)');
    expect(previewDiv).toContain('!\\[pic\\]\\(https://evil.example/a.png\\)');
    expect(previewDiv).not.toContain('[phish](');
    expect(previewDiv).not.toContain('![pic](');
    expect(previewDiv).not.toContain('\u0000');
    expect(previewDiv).not.toContain('\u0007');
    expect(previewDiv).not.toContain('\r');
    // 多行 role 保留换行与制表符
    expect(previewDiv).toContain('\nline2 ');
    expect(previewDiv).toContain('\tkept');

    // 表单输入框仍保留原始内容用于编辑
    const form = (parsed.elements as any[]).find(e => e?.tag === 'form');
    const roleInput = form.elements.find((e: any) => e?.name === 'role');
    expect(roleInput.default_value).toBe(rawRole);
  });
});

describe('groups-card 回调路径穿越与非法工作目录阻断', () => {
  it.each([
    '..',
    '.',
    '../admin',
    'oc_1/../../admin',
    'oc_1\\admin',
    'oc_1?scope=admin',
    'oc_1#frag',
    'oc_1%2fadmin',
    'oc_1 with space',
    'oc_1\u0000',
  ])('非法 chatId (%j) 触发写/读子路径前 fail-closed，0 次子路径请求', async (badChatId) => {
    const deps = makeDeps(async () => ({
      status: 200,
      body: {
        chats: [chat({ chatId: badChatId, memberBots: [member({ inChat: true })] })],
        bots: [SELF_BOT],
      },
      raw: '',
    }));

    const r = await handleGroupsCardAction(
      makeAction({
        action: GROUPS_ACTION_ROLE_DELETE,
        invoker_open_id: INVOKER,
        chat_id: badChatId,
        app_id: LARK_APP_ID,
      }),
      LARK_APP_ID,
      deps,
    );

    expect(deps.requestSpy).toHaveBeenCalledTimes(1);
    expect(r.card).toBeUndefined();
    expect(r.toast?.type).toBe('error');
    expect(r.toast?.content).toContain('invalid_identifier');
  });

  it.each([
    '..',
    '.',
    '../other',
    'cli_a/b',
    'cli_a\\b',
    'cli_a?x=1',
    'cli_a#x',
    'cli_a%2fb',
    'cli_a b',
    'cli_a\u0000',
  ])('非法 larkAppId (%j) 触发 role_delete/add_bot/role_open 前 fail-closed，0 次子路径请求', async (badAppId) => {
    const badBot: GroupsBotInput = { larkAppId: badAppId, botName: 'bad-bot' };
    for (const action of [GROUPS_ACTION_ROLE_DELETE, GROUPS_ACTION_ADD_BOT, GROUPS_ACTION_ROLE_OPEN]) {
      const deps = makeDeps(async () => ({
        status: 200,
        body: {
          chats: [chat({
            chatId: 'oc_safe',
            memberBots: [{ larkAppId: badAppId, botName: 'bad-bot', inChat: action !== GROUPS_ACTION_ADD_BOT, oncallChat: null }],
          })],
          bots: [badBot],
        },
        raw: '',
      }));

      const r = await handleGroupsCardAction(
        makeAction({
          action,
          invoker_open_id: INVOKER,
          chat_id: 'oc_safe',
          app_id: badAppId,
        }),
        LARK_APP_ID,
        deps,
      );

      expect(deps.requestSpy).toHaveBeenCalledTimes(1);
      expect(r.card).toBeUndefined();
      expect(r.toast?.type).toBe('error');
      expect(r.toast?.content).toContain('invalid_identifier');
    }
  });

  it.each([
    '/repo\u0000/dir',
    '/repo\n/dir',
    '/repo\r\n/dir',
    '/repo\u0007/dir',
  ])('oncall_bind 拒绝路径内部含控制字符的 working_dir (%j)，0 次 POST 请求', async (badDir) => {
    const deps = makeDeps(async () => ({
      status: 200,
      body: {
        chats: [chat({ chatId: 'oc_bind', memberBots: [member({ inChat: true, oncallChat: null })] })],
        bots: [SELF_BOT],
      },
      raw: '',
    }));

    const r = await handleGroupsCardAction(
      makeAction(
        {
          action: GROUPS_ACTION_ONCALL_BIND,
          invoker_open_id: INVOKER,
          chat_id: 'oc_bind',
          app_id: LARK_APP_ID,
        },
        { formValue: { [`working_dir_${oncallSuffix(LARK_APP_ID)}`]: badDir } },
      ),
      LARK_APP_ID,
      deps,
    );

    expect(deps.requestSpy).toHaveBeenCalledTimes(1);
    expect(r.card).toBeUndefined();
    expect(r.toast?.type).toBe('error');
    expect(r.toast?.content).toContain('invalid_working_dir');
  });

  it.each([
    '/repo/app',
    '~',
    '~/projects/demo',
    'relative/path',
    '.',
    '/repo/../etc/passwd',
    '../../etc',
    'C:\\Users\\dev\\repo',
    'D:/work/app',
  ])(
    'oncall_bind 透传 daemon 可校验的合法路径形态 (%j)',
    async (goodDir) => {
      const deps = makeDeps(async (req: any) => {
        if (req.method === 'GET') {
          return {
            status: 200,
            body: {
              chats: [chat({ chatId: 'oc_bind_ok', memberBots: [member({ inChat: true, oncallChat: null })] })],
              bots: [SELF_BOT],
            },
            raw: '',
          };
        }
        return { status: 200, body: { ok: true }, raw: '{"ok":true}' };
      });

      const r = await handleGroupsCardAction(
        makeAction(
          {
            action: GROUPS_ACTION_ONCALL_BIND,
            invoker_open_id: INVOKER,
            chat_id: 'oc_bind_ok',
            app_id: LARK_APP_ID,
          },
          { formValue: { [`working_dir_${oncallSuffix(LARK_APP_ID)}`]: goodDir } },
        ),
        LARK_APP_ID,
        deps,
      );

      expect(deps.requestSpy).toHaveBeenCalledTimes(3);
      expect(deps.requestSpy.mock.calls[1]![0]).toEqual({
        method: 'POST',
        path: '/__daemon/groups/oc_bind_ok/oncall/cli_test/bind',
        body: { workingDir: goodDir },
      });
      expect(r.toast).toBeUndefined();
      expect(r.card?.type).toBe('raw');
    },
  );

  it('primary 工作目录为纯空白时回退 legacy working_dir', async () => {
    const deps = makeDeps(async (req: any) => {
      if (req.method === 'GET') {
        return {
          status: 200,
          body: {
            chats: [chat({ chatId: 'oc_bind_trim', memberBots: [member({ inChat: true, oncallChat: null })] })],
            bots: [SELF_BOT],
          },
          raw: '',
        };
      }
      return { status: 200, body: { ok: true }, raw: '{"ok":true}' };
    });

    const r = await handleGroupsCardAction(
      makeAction(
        { action: GROUPS_ACTION_ONCALL_BIND, invoker_open_id: INVOKER, chat_id: 'oc_bind_trim', app_id: LARK_APP_ID },
        {
          formValue: {
            [`working_dir_${oncallSuffix(LARK_APP_ID)}`]: '   ',
            working_dir: '/legacy-dir',
          },
        },
      ),
      LARK_APP_ID,
      deps,
    );

    expect(deps.requestSpy).toHaveBeenCalledTimes(3);
    expect(deps.requestSpy.mock.calls[1]![0]).toEqual({
      method: 'POST',
      path: '/__daemon/groups/oc_bind_trim/oncall/cli_test/bind',
      body: { workingDir: '/legacy-dir' },
    });
    expect(r.toast).toBeUndefined();
  });
});

describe('groups-card 写/读响应严格校验与异常容错', () => {
  it.each([
    { label: 'HTTP 302 重定向', resp: { status: 302, body: null }, expectedReason: 'http_302' },
    { label: 'HTTP 302 带 ok:true 载荷', resp: { status: 302, body: { ok: true } }, expectedReason: 'http_302' },
    { label: 'HTTP 0 网络异常', resp: { status: 0, body: undefined }, expectedReason: 'http_0' },
    { label: 'HTTP 0 带 ok:true 载荷', resp: { status: 0, body: { ok: true } }, expectedReason: 'http_0' },
    { label: 'HTTP NaN 异常状态', resp: { status: Number.NaN, body: { ok: true } }, expectedReason: 'http_NaN' },
    { label: 'HTTP 200 HTML 报错页', resp: { status: 200, body: '<html>502 Bad Gateway</html>' }, expectedReason: 'invalid_response' },
    { label: 'HTTP 200 null 载荷', resp: { status: 200, body: null }, expectedReason: 'invalid_response' },
    { label: 'HTTP 200 数组载荷', resp: { status: 200, body: [] }, expectedReason: 'invalid_response' },
    { label: 'HTTP 200 空对象缺少成功凭据', resp: { status: 200, body: {} }, expectedReason: 'invalid_response' },
    { label: 'HTTP 200 空 result', resp: { status: 200, body: { result: [] } }, expectedReason: 'invalid_response' },
    { label: 'HTTP 200 result 项缺少 ok', resp: { status: 200, body: { result: [{ id: 'cli_other' }] } }, expectedReason: 'invalid_response' },
    { label: 'HTTP 200 顶层 ok:false 绕过成功 result', resp: { status: 200, body: { ok: false, result: [{ id: 'cli_other', ok: true }] } }, expectedReason: 'invalid_response' },
    { label: 'HTTP 200 字符串 ok 绕过成功 result', resp: { status: 200, body: { ok: 'false', result: [{ id: 'cli_other', ok: true }] } }, expectedReason: 'invalid_response' },
    { label: 'HTTP 200 仅带 error 字段', resp: { status: 200, body: { error: 'denied' } }, expectedReason: 'denied' },
    { label: 'HTTP 200 字符串 ok:"false"', resp: { status: 200, body: { ok: 'false' } }, expectedReason: 'invalid_response' },
    { label: 'HTTP 200 批量部分失败仅带 error', resp: { status: 200, body: { result: [{ error: 'partial' }] } }, expectedReason: 'partial' },
    { label: 'HTTP 200 批量项为 null', resp: { status: 200, body: { result: [null] } }, expectedReason: 'invalid_response' },
    { label: 'HTTP 200 非数组 result', resp: { status: 200, body: { result: 'oops' } }, expectedReason: 'invalid_response' },
  ])('writeGroupAction fail-closed：$label', async ({ resp, expectedReason }) => {
    const otherBot: GroupsBotInput = { larkAppId: 'cli_other', botName: 'other-bot' };
    const deps = makeDeps(async (req: any) => {
      if (req.method === 'GET') {
        return {
          status: 200,
          body: {
            chats: [chat({
              chatId: 'oc_w',
              memberBots: [member({ inChat: true }), { larkAppId: 'cli_other', botName: 'other-bot', inChat: false }],
            })],
            bots: [SELF_BOT, otherBot],
          },
          raw: '',
        };
      }
      return { ...resp, raw: '' };
    });

    const r = await handleGroupsCardAction(
      makeAction({
        action: GROUPS_ACTION_ADD_BOT,
        invoker_open_id: INVOKER,
        chat_id: 'oc_w',
        app_id: 'cli_other',
      }),
      LARK_APP_ID,
      deps,
    );

    // 只调用 GET matrix + POST add-bots，不误刷 fresh matrix
    expect(deps.requestSpy).toHaveBeenCalledTimes(2);
    expect(r.card).toBeUndefined();
    expect(r.toast?.type).toBe('error');
    expect(r.toast?.content).toContain(expectedReason);
  });

  it('writeGroupAction 允许 HTTP 204 No Content 且无 body', async () => {
    const deps = makeDeps(async (req: any) => {
      if (req.method === 'GET') {
        return {
          status: 200,
          body: { chats: [chat({ chatId: 'oc_204', memberBots: [member({ inChat: true })] })], bots: [SELF_BOT] },
          raw: '',
        };
      }
      return { status: 204, body: undefined, raw: '' };
    });

    const r = await handleGroupsCardAction(
      makeAction({
        action: GROUPS_ACTION_ROLE_DELETE,
        invoker_open_id: INVOKER,
        chat_id: 'oc_204',
        app_id: LARK_APP_ID,
      }),
      LARK_APP_ID,
      deps,
    );

    expect(deps.requestSpy).toHaveBeenCalledTimes(3);
    expect(r.toast).toBeUndefined();
    expect(r.card?.type).toBe('raw');
  });

  it.each([
    { label: 'null body', body: null, expectedReason: 'invalid_response' },
    { label: 'HTML 字符串', body: '<html>err</html>', expectedReason: 'invalid_response' },
    { label: 'chats 非数组', body: { chats: 'bad', bots: [] }, expectedReason: 'invalid_response' },
    { label: 'chats 含 null', body: { chats: [null], bots: [] }, expectedReason: 'invalid_response' },
    { label: 'chat memberBots 为 null', body: { chats: [{ chatId: 'oc_bad', memberBots: null }], bots: [] }, expectedReason: 'invalid_response' },
    { label: 'member 缺 larkAppId', body: { chats: [{ chatId: 'oc_bad', memberBots: [{ botName: 'bot' }] }], bots: [] }, expectedReason: 'invalid_response' },
    { label: 'oncall workingDir 为 null', body: { chats: [{ chatId: 'oc_bad', memberBots: [{ larkAppId: 'cli_x', oncallChat: { chatId: 'oc_bad', workingDir: null } }] }], bots: [{ larkAppId: 'cli_x', botName: 'x' }] }, expectedReason: 'invalid_response' },
    { label: 'oncall chatId 缺失', body: { chats: [{ chatId: 'oc_bad', memberBots: [{ larkAppId: 'cli_x', oncallChat: { workingDir: '/repo' } }] }], bots: [{ larkAppId: 'cli_x', botName: 'x' }] }, expectedReason: 'invalid_response' },
    { label: 'bots 含 null', body: { chats: [], bots: [null] }, expectedReason: 'invalid_response' },
    { label: 'bot 缺 botName', body: { chats: [], bots: [{ larkAppId: 'cli_x' }] }, expectedReason: 'invalid_response' },
    { label: 'bots 缺失', body: { chats: [] }, expectedReason: 'invalid_response' },
    { label: '200 带 ok:false 与 error', body: { ok: false, error: 'db_down', chats: [], bots: [] }, expectedReason: 'db_down' },
    { label: '200 仅带 error', body: { error: 'stale_token', chats: [], bots: [] }, expectedReason: 'stale_token' },
  ])('loadGroupsMatrix 异常 200 载荷 fail-closed：$label', async ({ body, expectedReason }) => {
    const deps = makeDeps(async () => ({ status: 200, body, raw: '' }));
    const r = await handleGroupsCardAction(
      makeAction({ action: GROUPS_ACTION_REFRESH, invoker_open_id: INVOKER }),
      LARK_APP_ID,
      deps,
    );
    expect(r.card).toBeUndefined();
    expect(r.toast?.type).toBe('error');
    expect(r.toast?.content).toContain(expectedReason);
  });

  it.each([
    { label: 'ok:false + error', body: { ok: false, error: 'io_err' }, expectedReason: 'io_err' },
    { label: '仅 error 字段', body: { error: 'forbidden', content: '' }, expectedReason: 'forbidden' },
    { label: '缺少 content 字段', body: { ok: true }, expectedReason: 'invalid_response' },
    { label: 'content 非字符串', body: { content: 123 }, expectedReason: 'invalid_response' },
    { label: 'HTML 报错页', body: '<html>error</html>', expectedReason: 'invalid_response' },
  ])('role_open 异常 200 载荷 fail-closed（不打开空白编辑器）：$label', async ({ body, expectedReason }) => {
    const deps = makeDeps(async (req: any) => {
      if (req.path === '/__daemon/groups-matrix') {
        return {
          status: 200,
          body: { chats: [chat({ chatId: 'oc_r', memberBots: [member({ inChat: true })] })], bots: [SELF_BOT] },
          raw: '',
        };
      }
      return { status: 200, body, raw: '' };
    });

    const r = await handleGroupsCardAction(
      makeAction({
        action: GROUPS_ACTION_ROLE_OPEN,
        invoker_open_id: INVOKER,
        chat_id: 'oc_r',
        app_id: LARK_APP_ID,
      }),
      LARK_APP_ID,
      deps,
    );

    expect(r.card).toBeUndefined();
    expect(r.toast?.type).toBe('error');
    expect(r.toast?.content).toContain(expectedReason);
  });

  it('role_open 对 content:null（尚未配置 Role）打开空编辑器', async () => {
    const deps = makeDeps(async (req: any) => {
      if (req.path === '/__daemon/groups-matrix') {
        return {
          status: 200,
          body: { chats: [chat({ chatId: 'oc_r', memberBots: [member({ inChat: true })] })], bots: [SELF_BOT] },
          raw: '',
        };
      }
      return { status: 200, body: { chatId: 'oc_r', content: null, hasRole: false }, raw: '' };
    });

    const r = await handleGroupsCardAction(
      makeAction({
        action: GROUPS_ACTION_ROLE_OPEN,
        invoker_open_id: INVOKER,
        chat_id: 'oc_r',
        app_id: LARK_APP_ID,
      }),
      LARK_APP_ID,
      deps,
    );

    expect(r.toast).toBeUndefined();
    expect(r.card?.type).toBe('raw');
    const form = (r.card?.data as any).elements.find((e: any) => e?.tag === 'form' && e?.name === 'groups_role_form');
    const roleInput = form?.elements.find((e: any) => e?.name === 'role');
    expect(roleInput?.default_value).toBe('');
  });

  it('oncall 字段为字符串且 workingDir 为空串时按已绑定状态接受', async () => {
    const deps = makeDeps(async () => ({
      status: 200,
      body: {
        chats: [chat({
          chatId: 'oc_oncall_empty',
          memberBots: [member({
            inChat: true,
            oncallChat: { chatId: 'oc_oncall_empty', workingDir: '' },
          })],
        })],
        bots: [SELF_BOT],
      },
      raw: '',
    }));

    const r = await handleGroupsCardAction(
      makeAction({
        action: GROUPS_ACTION_DETAIL,
        invoker_open_id: INVOKER,
        chat_id: 'oc_oncall_empty',
      }),
      LARK_APP_ID,
      deps,
    );

    expect(r.toast).toBeUndefined();
    expect(r.card?.type).toBe('raw');
    expect(JSON.stringify(r.card?.data)).toContain('dash_groups_oncall_unbind');
  });

  it.each([
    null,
    undefined,
    'raw-err',
    Object.create(null),
    { toString() { throw new Error('toString failed'); } },
  ])('请求抛出非 Error 值 (%j) 不触发二次崩溃', async (thrown) => {
    const depsList = makeDeps(async () => { throw thrown; });
    const listRes = await handleGroupsCardAction(
      makeAction({ action: GROUPS_ACTION_REFRESH, invoker_open_id: INVOKER }),
      LARK_APP_ID,
      depsList,
    );
    expect(listRes.toast?.type).toBe('error');
    expect(listRes.card).toBeUndefined();

    const depsWrite = makeDeps(async (req: any) => {
      if (req.method === 'GET') {
        return {
          status: 200,
          body: { chats: [chat({ chatId: 'oc_t', memberBots: [member({ inChat: true })] })], bots: [SELF_BOT] },
          raw: '',
        };
      }
      throw thrown;
    });
    const writeRes = await handleGroupsCardAction(
      makeAction({
        action: GROUPS_ACTION_ROLE_DELETE,
        invoker_open_id: INVOKER,
        chat_id: 'oc_t',
        app_id: LARK_APP_ID,
      }),
      LARK_APP_ID,
      depsWrite,
    );
    expect(writeRes.toast?.type).toBe('error');
    expect(writeRes.card).toBeUndefined();

    const depsRoleOpen = makeDeps(async (req: any) => {
      if (req.path === '/__daemon/groups-matrix') {
        return {
          status: 200,
          body: { chats: [chat({ chatId: 'oc_t', memberBots: [member({ inChat: true })] })], bots: [SELF_BOT] },
          raw: '',
        };
      }
      throw thrown;
    });
    const roleRes = await handleGroupsCardAction(
      makeAction({
        action: GROUPS_ACTION_ROLE_OPEN,
        invoker_open_id: INVOKER,
        chat_id: 'oc_t',
        app_id: LARK_APP_ID,
      }),
      LARK_APP_ID,
      depsRoleOpen,
    );
    expect(roleRes.toast?.type).toBe('error');
    expect(roleRes.card).toBeUndefined();
  });
});

describe('groups-card 分页除零修复', () => {
  const chats = makePaginatedChats();

  it.each([0.5, 0.01, 0.999, 0, -2, Number.NaN, Number.POSITIVE_INFINITY])(
    'pageSize=%s 时回退默认每页条数，保持 3 页且不出现 Infinity 或 page_size=0',
    (badPageSize) => {
      const json = buildGroupsCard(
        { chats, bots: [SELF_BOT] },
        { invokerOpenId: INVOKER, locale: 'zh', page: 1, pageSize: badPageSize },
      );
      const card = JSON.parse(json);

      expectDefaultSizePage(card, chats, 1);
      const values = collectActionValues(card);
      expect(values.some(v => v.action === GROUPS_ACTION_PAGE && v.page === '2')).toBe(true);
      expect(values.some(v => v.page_size === '0')).toBe(false);
      expect(json).not.toContain('Infinity');
    },
  );
});

describe('groups-card 回调载荷防御性解析、page 规范化与 worker ID 限流', () => {
  it.each([null, undefined, 'string', 42, ['array']])(
    '非纯对象 action.value (%j) fail-closed 返回 not_invoker 且不调用 client',
    async (badValue) => {
      const deps = makeDeps(async () => ({ status: 200, body: { chats: [], bots: [] }, raw: '' }));
      const r = await handleGroupsCardAction(makeAction(badValue), LARK_APP_ID, deps);
      expect(r.card).toBeUndefined();
      expect(r.toast?.type).toBe('info');
      expect(deps.createClient).not.toHaveBeenCalled();
    },
  );

  it('拒绝纯空白 invoker_open_id/operator.open_id 及原型链继承属性', async () => {
    const deps = makeDeps(async () => ({ status: 200, body: { chats: [], bots: [] }, raw: '' }));

    const blankRes = await handleGroupsCardAction(
      makeAction({ action: GROUPS_ACTION_REFRESH, invoker_open_id: '   ' }, { operator: { open_id: '   ' } }),
      LARK_APP_ID,
      deps,
    );
    expect(blankRes.card).toBeUndefined();
    expect(blankRes.toast?.type).toBe('info');

    const inheritedValue = Object.create({
      action: GROUPS_ACTION_REFRESH,
      invoker_open_id: INVOKER,
    });
    const protoRes = await handleGroupsCardAction(makeAction(inheritedValue), LARK_APP_ID, deps);
    expect(protoRes.card).toBeUndefined();
    expect(protoRes.toast?.type).toBe('info');
    expect(deps.createClient).not.toHaveBeenCalled();
  });

  it('非字符串 project_worker_app_ids（如数字/数组/对象）不抛 TypeError', async () => {
    const group = chat({ chatId: 'oc_proj_bad_workers', name: 'proj' });
    for (const badWorkers of [123, ['cli_w1'], { a: 1 }]) {
      const deps = makeDeps(async () => ({
        status: 200,
        body: { chats: [group], bots: [SELF_BOT] },
        raw: '',
      }));

      const r = await handleGroupsCardAction(
        makeAction({
          action: GROUPS_ACTION_PROJECT_ROLES,
          invoker_open_id: INVOKER,
          chat_id: 'oc_proj_bad_workers',
          origin: 'project_roles',
          project_coordinator_app_id: '',
          project_worker_app_ids: badWorkers,
        }),
        LARK_APP_ID,
        deps,
      );

      expect(r.toast).toBeUndefined();
      expect(r.card?.type).toBe('raw');
      // 空串 project_coordinator_app_id 回退至 larkAppId
      expect(JSON.stringify(r.card?.data)).toContain(`"project_coordinator_app_id":"${LARK_APP_ID}"`);
    }
  });

  it('page 为空时回退到 action.option，拒绝带尾随脏字符的 page 和 page_size', async () => {
    const chats = makePaginatedChats();
    const deps = makeDeps(async () => ({ status: 200, body: { chats, bots: [SELF_BOT] }, raw: '' }));

    const fallbackRes = await handleGroupsCardAction(
      makeAction(
        { action: GROUPS_ACTION_PAGE, invoker_open_id: INVOKER, page: '' },
        { option: '2' },
      ),
      LARK_APP_ID,
      deps,
    );
    expectDefaultSizePage(fallbackRes.card?.data, chats, 2);

    const dirtyPageRes = await handleGroupsCardAction(
      makeAction({ action: GROUPS_ACTION_PAGE, invoker_open_id: INVOKER, page: '2evil' }),
      LARK_APP_ID,
      deps,
    );
    // "2evil" 被拒绝后回退到第 1 页（而非 parseInt 的 2）
    expectDefaultSizePage(dirtyPageRes.card?.data, chats, 1);

    const dirtyPageSizeRes = await handleGroupsCardAction(
      makeAction({ action: GROUPS_ACTION_REFRESH, invoker_open_id: INVOKER, page_size: '2evil' }),
      LARK_APP_ID,
      deps,
    );
    expectDefaultSizePage(dirtyPageSizeRes.card?.data, chats, 1);
  });

  it('buildGroupsDetailCard 与 buildGroupsRoleCard 规范化 opts.page，拒绝负数/越界并将小数取整', () => {
    const group = chat({ chatId: 'oc_norm_page', name: 'norm-room' });

    for (const invalidPage of [-5, 0, Number.NaN, 1e21]) {
      const detail = JSON.parse(buildGroupsDetailCard(
        { chats: [group], bots: [SELF_BOT] },
        group,
        { invokerOpenId: INVOKER, locale: 'zh', page: invalidPage },
      ));
      for (const v of collectActionValues(detail)) {
        expect(v.page).toBeUndefined();
      }

      const roleCard = JSON.parse(buildGroupsRoleCard(
        group,
        {
          botName: 'self-bot',
          larkAppId: LARK_APP_ID,
          status: 'in',
          hasRole: false,
          oncallWorkingDir: null,
          isOwnerBot: false,
          bind: { enabled: true },
          unbind: { enabled: false },
        },
        '',
        { invokerOpenId: INVOKER, locale: 'zh', page: invalidPage },
      ));
      for (const v of collectActionValues(roleCard)) {
        expect(v.page).toBeUndefined();
      }
    }

    const fractionalDetail = JSON.parse(buildGroupsDetailCard(
      { chats: [group], bots: [SELF_BOT] },
      group,
      { invokerOpenId: INVOKER, locale: 'zh', page: 1.9 },
    ));
    const detailPages = collectActionValues(fractionalDetail).map(v => v.page).filter(Boolean);
    expect(detailPages.length).toBeGreaterThan(0);
    for (const p of detailPages) expect(p).toBe('1');
  });

  it('project_worker_app_ids 去重、过滤非法段并按写入接口上限保留 64 个', async () => {
    const group = chat({ chatId: 'oc_cap', name: 'cap-room' });
    const duplicatedAndOversized = [
      '..',
      'cli_bad/id',
      'cli_bad?q=1',
      ...Array.from({ length: 120 }, (_, i) => `cli_w_${i % 80}`),
      ...Array.from({ length: 80 }, (_, i) => `cli_w_${i}`),
    ];

    const deps = makeDeps(async () => ({
      status: 200,
      body: { chats: [group], bots: [SELF_BOT] },
      raw: '',
    }));

    const r = await handleGroupsCardAction(
      makeAction({
        action: GROUPS_ACTION_PROJECT_ROLES,
        invoker_open_id: INVOKER,
        chat_id: 'oc_cap',
        origin: 'project_roles',
        project_coordinator_app_id: LARK_APP_ID,
        project_worker_app_ids: duplicatedAndOversized.join(','),
      }),
      LARK_APP_ID,
      deps,
    );

    expect(r.toast).toBeUndefined();
    const values = collectActionValues(r.card?.data);
    const workerField = values.find(v => typeof v.project_worker_app_ids === 'string')?.project_worker_app_ids as string;
    expect(workerField).toBeDefined();
    const parsedWorkers = workerField.split(',');
    expect(parsedWorkers.length).toBe(64);
    expect(new Set(parsedWorkers).size).toBe(64);
    expect(parsedWorkers).not.toContain('..');
    expect(parsedWorkers).not.toContain('cli_bad/id');
    expect(parsedWorkers).not.toContain('cli_bad?q=1');
  });
});
