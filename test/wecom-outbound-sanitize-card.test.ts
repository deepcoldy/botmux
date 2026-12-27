import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeLocalAddressText } from '../src/im/lark/local-address-policy.js';
import { WecomBridge, type WecomBridgePolicy } from '../src/im/wecom/gateway/bridge.js';
import { sanitizeWecomCard } from '../src/im/wecom/gateway/bridge/outbound.js';
import type { WecomCardEvent, WecomTemplateCard } from '../src/im/wecom/protocol/types.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) {
    fn();
  }
});

const redact = (text: string) => sanitizeLocalAddressText(text, { workspaceRoots: ['/workspace'] });

describe('sanitizeWecomCard', () => {
  it.each([
    ['unclosed angle-bracket local link', '日志见 [log](</tmp/a.log'],
    ['unclosed paren local link', '文件见 [f](/etc/hosts'],
    ['unclosed workspace link', '代码见 [main](/workspace/src/index.ts'],
    ['dense bracket run exceeding inline scan budget', `${'['.repeat(6000)}](/tmp/secret.txt`],
    ['quotes, backslashes and newlines', 'He said "check C:\\Users\\alice\\secret.txt" and \\"/tmp/a.log\\"\n\\\\fileserver\\share\\doc.md'],
  ])('never crashes or corrupts card structure on %s', (_label, payload) => {
    const card: WecomTemplateCard = {
      card_type: 'button_interaction',
      task_id: 'task-malformed-1',
      main_title: { title: payload, desc: `desc: ${payload}` },
      sub_title_text: payload,
      button_list: [
        { text: '查看', key: 'action:output', style: 2 },
        { text: '停止', key: 'action:stop', style: 4 },
      ],
    };

    const sanitized = sanitizeWecomCard(card, redact);

    expect(sanitized.card_type).toBe('button_interaction');
    expect(sanitized.task_id).toBe('task-malformed-1');
    expect(sanitized.button_list).toEqual([
      { text: '查看', key: 'action:output', style: 2 },
      { text: '停止', key: 'action:stop', style: 4 },
    ]);
    expect(sanitized.main_title.title).not.toContain('/tmp/');
    expect(sanitized.main_title.title).not.toContain('/etc/hosts');
    expect(sanitized.main_title.title).not.toContain('/workspace/');
    expect(sanitized.main_title.title).not.toContain('C:\\Users\\alice');
    expect(sanitized.main_title.title).not.toContain('\\\\fileserver\\share');
    expect(sanitized.sub_title_text).toBe(redact(payload));
  });

  it('sanitizes every user-visible text field across all WecomTemplateCard sections', () => {
    const card: WecomTemplateCard = {
      card_type: 'multiple_interaction',
      task_id: 'task-all-fields',
      main_title: {
        title: '主标题 /tmp/title.log',
        desc: '主描述 http://127.0.0.1:8080/status',
      },
      source: {
        desc: '来源 /etc/hosts',
        desc_color: 2,
      },
      sub_title_text: '正文 /workspace/src/app.ts:42',
      horizontal_content_list: [
        { keyname: '键名 /tmp/k', value: '键值 /var/log/app.log' },
        { keyname: '仅键名 /etc/passwd' },
      ],
      vertical_content_list: [
        { title: '段标题 /workspace/README.md', desc: '段描述 http://localhost:3000/api' },
        { title: '无描述段 /tmp/only-title' },
      ],
      jump_list: [
        { type: 3, title: '提问 /tmp/jump-title', question: '请分析 [f](/etc/hosts' },
        { type: 1, title: '公开文档 /workspace/docs/a.md', url: 'https://example.com/docs' },
      ],
      checkbox: {
        question_key: 'q_vote',
        mode: 1,
        option_list: [
          { id: 'opt_1', text: '选项一 /tmp/opt1', is_checked: true },
          { id: 'opt_2', text: '选项二 http://127.0.0.1:9000', is_checked: false },
        ],
      },
      select_list: [
        {
          question_key: 'q_select_1',
          title: '下拉标题 /etc/hosts',
          option_list: [
            { id: 'sel_1', text: '下拉项 /workspace/pkg/a.ts' },
          ],
        },
        {
          question_key: 'q_select_2',
          option_list: [
            { id: 'sel_2', text: '无标题下拉项 /tmp/sel2' },
          ],
        },
      ],
      submit_button: {
        text: '提交 /tmp/submit',
        key: 'submit:confirm',
      },
      button_list: [
        { text: '按钮 /etc/hosts', key: 'action:ok', style: 1 },
      ],
    };

    const sanitized = sanitizeWecomCard(card, redact);

    expect(sanitized.main_title).toEqual({
      title: '主标题 【内部文件】',
      desc: '主描述 【内部文件】',
    });
    expect(sanitized.source).toEqual({
      desc: '来源 【内部文件】',
      desc_color: 2,
    });
    expect(sanitized.sub_title_text).toBe('正文 src/app.ts:42');
    expect(sanitized.horizontal_content_list).toEqual([
      { keyname: '键名 【内部文件】', value: '键值 【内部文件】' },
      { keyname: '仅键名 【内部文件】' },
    ]);
    expect(sanitized.vertical_content_list).toEqual([
      { title: '段标题 README.md', desc: '段描述 【内部文件】' },
      { title: '无描述段 【内部文件】' },
    ]);
    expect(sanitized.jump_list).toEqual([
      { type: 3, title: '提问 【内部文件】', question: '请分析 f（未提供可访问链接）' },
      { type: 1, title: '公开文档 docs/a.md', url: 'https://example.com/docs' },
    ]);
    expect(sanitized.checkbox).toEqual({
      question_key: 'q_vote',
      mode: 1,
      option_list: [
        { id: 'opt_1', text: '选项一 【内部文件】', is_checked: true },
        { id: 'opt_2', text: '选项二 【内部文件】', is_checked: false },
      ],
    });
    expect(sanitized.select_list).toEqual([
      {
        question_key: 'q_select_1',
        title: '下拉标题 【内部文件】',
        option_list: [{ id: 'sel_1', text: '下拉项 pkg/a.ts' }],
      },
      {
        question_key: 'q_select_2',
        option_list: [{ id: 'sel_2', text: '无标题下拉项 【内部文件】' }],
      },
    ]);
    expect(sanitized.submit_button).toEqual({
      text: '提交 【内部文件】',
      key: 'submit:confirm',
    });
    expect(sanitized.button_list).toEqual([
      { text: '按钮 【内部文件】', key: 'action:ok', style: 1 },
    ]);
  });

  it('preserves protocol control fields verbatim without passing them to sanitizeText', () => {
    const seenInputs: string[] = [];
    const spySanitize = (text: string) => {
      seenInputs.push(text);
      return redact(text);
    };

    const card: WecomTemplateCard = {
      card_type: 'vote_interaction',
      task_id: '/tmp/task-id-http://127.0.0.1:8080',
      main_title: { title: '请选择' },
      source: { desc_color: 3 },
      card_action: { type: 0 },
      checkbox: {
        question_key: '/etc/hosts/question_key',
        mode: 1,
        option_list: [
          { id: 'http://localhost:3000/opt-1', text: '选项A', is_checked: true },
        ],
      },
      select_list: [
        {
          question_key: '/Users/alice/select_key',
          option_list: [
            { id: 'file:///tmp/select-opt', text: '下拉A' },
          ],
        },
      ],
      submit_button: { text: '提交', key: 'submit:/tmp/secret' },
      button_list: [{ text: '取消', key: 'action:/etc/passwd', style: 4 }],
    };

    const sanitized = sanitizeWecomCard(card, spySanitize);

    expect(sanitized.card_type).toBe('vote_interaction');
    expect(sanitized.task_id).toBe('/tmp/task-id-http://127.0.0.1:8080');
    expect(sanitized.source).toEqual({ desc_color: 3 });
    expect('desc' in sanitized.source!).toBe(false);
    expect(sanitized.card_action).toEqual({ type: 0 });
    expect(sanitized.checkbox?.question_key).toBe('/etc/hosts/question_key');
    expect(sanitized.checkbox?.mode).toBe(1);
    expect(sanitized.checkbox?.option_list[0]).toEqual({
      id: 'http://localhost:3000/opt-1',
      text: '选项A',
      is_checked: true,
    });
    expect(sanitized.select_list?.[0]?.question_key).toBe('/Users/alice/select_key');
    expect(sanitized.select_list?.[0]?.option_list[0]).toEqual({
      id: 'file:///tmp/select-opt',
      text: '下拉A',
    });
    expect(sanitized.submit_button?.key).toBe('submit:/tmp/secret');
    expect(sanitized.button_list?.[0]).toEqual({
      text: '取消',
      key: 'action:/etc/passwd',
      style: 4,
    });

    expect(seenInputs).toEqual(['请选择', '选项A', '下拉A', '提交', '取消']);
  });

  it.each([
    ['loopback IPv4', 'http://127.0.0.1:8800/terminal'],
    ['localhost', 'https://localhost:3000/callback'],
    ['loopback IPv6', 'http://[::1]:8080/health'],
    ['private RFC1918 192.168', 'http://192.168.1.10:3000/app'],
    ['private RFC1918 10.x', 'http://10.0.0.5/internal'],
    ['single-label internal host', 'http://devbox:8800/panel'],
    ['.local suffix host', 'http://build.local/job/1'],
    ['file scheme', 'file:///etc/hosts'],
    ['vscode scheme', 'vscode://file/Users/alice/app.ts'],
    ['filesystem path', '/tmp/a.log'],
    ['wrapped local applink', 'https://applink.feishu.cn/client/web_url/open?url=http%3A%2F%2F127.0.0.1%3A9000'],
    ['malformed unclosed markdown target', '[log](</tmp/a.log'],
  ])('strips local URL and downgrades URL-jump type for %s when hideLocalAddresses is enabled', (_label, localUrl) => {
    const card: WecomTemplateCard = {
      card_type: 'text_notice',
      task_id: 'task-url-1',
      main_title: { title: '通知' },
      card_action: { type: 1, url: localUrl },
      jump_list: [
        { type: 1, title: '本地跳转', url: localUrl },
        { type: 2, title: '小程序异常携带本地链接', url: localUrl },
        { type: 1, title: '公网文档', url: 'https://example.com/tmp/report?a=1' },
      ],
    };

    const sanitized = sanitizeWecomCard(card, redact);

    expect(sanitized.card_action).toEqual({ type: 0 });
    expect('url' in sanitized.card_action!).toBe(false);
    expect(sanitized.jump_list).toEqual([
      { type: 0, title: '本地跳转' },
      { type: 2, title: '小程序异常携带本地链接' },
      { type: 1, title: '公网文档', url: 'https://example.com/tmp/report?a=1' },
    ]);
    expect('url' in sanitized.jump_list![0]!).toBe(false);
    expect('url' in sanitized.jump_list![1]!).toBe(false);
  });

  it('respects localHosts and allows disabling local URL stripping via options', () => {
    const card: WecomTemplateCard = {
      card_type: 'text_notice',
      task_id: 'task-url-opt',
      main_title: { title: '通知' },
      card_action: { type: 1, url: 'https://my-host.example.com:8443/ui' },
      jump_list: [
        { type: 1, title: '回环', url: 'http://127.0.0.1:8800/a' },
      ],
    };

    const strippedCustomHost = sanitizeWecomCard(card, redact, {
      hideLocalAddresses: true,
      localHosts: ['my-host.example.com'],
    });
    expect(strippedCustomHost.card_action).toEqual({ type: 0 });
    expect(strippedCustomHost.jump_list).toEqual([{ type: 0, title: '回环' }]);

    const keptWhenDisabled = sanitizeWecomCard(card, text => text, {
      hideLocalAddresses: false,
    });
    expect(keptWhenDisabled.card_action).toEqual({ type: 1, url: 'https://my-host.example.com:8443/ui' });
    expect(keptWhenDisabled.jump_list).toEqual([{ type: 1, title: '回环', url: 'http://127.0.0.1:8800/a' }]);
  });

  it('is immutable and does not share nested references or introduce undefined optional keys', () => {
    const card: WecomTemplateCard = {
      card_type: 'multiple_interaction',
      task_id: 'task-immutable',
      main_title: { title: '标题 /tmp/a' },
      source: { desc: '来源 /tmp/b', desc_color: 1 },
      horizontal_content_list: [{ keyname: 'k', value: '/tmp/c' }],
      vertical_content_list: [{ title: 'v', desc: '/tmp/d' }],
      jump_list: [{ type: 1, title: 'j', url: 'http://127.0.0.1:8080' }],
      card_action: { type: 1, url: 'http://127.0.0.1:8080' },
      checkbox: {
        question_key: 'qk',
        option_list: [{ id: '1', text: '/tmp/e' }],
      },
      select_list: [{
        question_key: 'sq',
        title: '/tmp/f',
        option_list: [{ id: '2', text: '/tmp/g' }],
      }],
      submit_button: { text: '/tmp/h', key: 'sub' },
      button_list: [{ text: '/tmp/i', key: 'btn' }],
    };
    const snapshot = structuredClone(card);

    const sanitized = sanitizeWecomCard(card, redact);

    expect(card).toEqual(snapshot);
    expect(sanitized).not.toBe(card);
    expect(sanitized.main_title).not.toBe(card.main_title);
    expect(sanitized.source).not.toBe(card.source);
    expect(sanitized.horizontal_content_list).not.toBe(card.horizontal_content_list);
    expect(sanitized.horizontal_content_list?.[0]).not.toBe(card.horizontal_content_list?.[0]);
    expect(sanitized.vertical_content_list).not.toBe(card.vertical_content_list);
    expect(sanitized.vertical_content_list?.[0]).not.toBe(card.vertical_content_list?.[0]);
    expect(sanitized.jump_list).not.toBe(card.jump_list);
    expect(sanitized.jump_list?.[0]).not.toBe(card.jump_list?.[0]);
    expect(sanitized.card_action).not.toBe(card.card_action);
    expect(sanitized.checkbox).not.toBe(card.checkbox);
    expect(sanitized.checkbox?.option_list).not.toBe(card.checkbox?.option_list);
    expect(sanitized.checkbox?.option_list[0]).not.toBe(card.checkbox?.option_list[0]);
    expect(sanitized.select_list).not.toBe(card.select_list);
    expect(sanitized.select_list?.[0]).not.toBe(card.select_list?.[0]);
    expect(sanitized.select_list?.[0]?.option_list).not.toBe(card.select_list?.[0]?.option_list);
    expect(sanitized.submit_button).not.toBe(card.submit_button);
    expect(sanitized.button_list).not.toBe(card.button_list);
    expect(sanitized.button_list?.[0]).not.toBe(card.button_list?.[0]);

    const minimal: WecomTemplateCard = {
      card_type: 'text_notice',
      task_id: 'task-min',
      main_title: { title: 'hello' },
    };
    const minimalOut = sanitizeWecomCard(minimal, redact);
    expect(Object.keys(minimalOut).sort()).toEqual(['card_type', 'main_title', 'task_id']);
    expect(Object.keys(minimalOut.main_title)).toEqual(['title']);
  });
});

describe('WecomBridge outbound card sanitization integration', () => {
  function createBridge(policy: WecomBridgePolicy) {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-outbound-card-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const sentCards: Array<{ recipient: string; card: WecomTemplateCard }> = [];
    const updatedCards: Array<{ event: WecomCardEvent; card: WecomTemplateCard }> = [];
    const bridge = new WecomBridge({
      botId: 'bot',
      allowedUsers: ['alice'],
      stateFile: join(dir, 'state.json'),
      policy: () => policy,
      transport: {
        send: vi.fn(async () => {}),
        reply: vi.fn(async () => {}),
        sendCard: vi.fn(async (recipient: string, card: WecomTemplateCard) => {
          sentCards.push({ recipient, card });
        }),
        updateCard: vi.fn(async (event: WecomCardEvent, card: WecomTemplateCard) => {
          updatedCards.push({ event, card });
        }),
      },
      core: {
        trigger: vi.fn(async () => ({ ok: true, triggerId: 't', target: { kind: 'turn' as const, sessionId: 's' } })),
        result: vi.fn(async () => ({ ok: true, state: 'completed' as const, output: { content: 'ok' } })),
        interrupt: vi.fn(async () => {}),
      },
    });
    return { bridge, sentCards, updatedCards };
  }

  it('delivers and updates cards with unclosed local links safely when hideLocalAddresses is enabled', async () => {
    const { bridge, sentCards, updatedCards } = createBridge({
      allowedUsers: ['alice'],
      hideLocalAddresses: true,
      workingDirectory: '/workspace',
    });
    const card: WecomTemplateCard = {
      card_type: 'button_interaction',
      task_id: 'task-/tmp/keep-id',
      main_title: { title: '构建失败 [log](</tmp/a.log' },
      sub_title_text: '查看 [f](/etc/hosts 或 /workspace/src/main.ts',
      card_action: { type: 1, url: 'http://127.0.0.1:8800/terminal' },
      jump_list: [
        { type: 1, title: '本地服务', url: 'http://192.168.1.2:3000/ui' },
        { type: 1, title: '文档', url: 'https://example.com/guide' },
      ],
      button_list: [{ text: '查看 /tmp/out.log', key: 'action:/tmp/btn' }],
    };
    const event: WecomCardEvent = {
      messageId: 'ev-1',
      botId: 'bot',
      userId: 'alice',
      conversationId: 'group-1',
      chatType: 'group',
      requestId: 'req-1',
      taskId: card.task_id,
      eventKey: 'action:/tmp/btn',
      receivedAt: Date.now(),
    };

    await bridge.sendCard('group-1', card);
    await bridge.updateCard(event, card);

    expect(sentCards).toHaveLength(1);
    expect(updatedCards).toHaveLength(1);
    for (const delivered of [sentCards[0]!.card, updatedCards[0]!.card]) {
      expect(delivered.task_id).toBe('task-/tmp/keep-id');
      expect(delivered.main_title.title).not.toContain('/tmp/a.log');
      expect(delivered.sub_title_text).toContain('src/main.ts');
      expect(delivered.sub_title_text).not.toContain('/etc/hosts');
      expect(delivered.card_action).toEqual({ type: 0 });
      expect(delivered.jump_list).toEqual([
        { type: 0, title: '本地服务' },
        { type: 1, title: '文档', url: 'https://example.com/guide' },
      ]);
      expect(delivered.button_list).toEqual([
        { text: '查看 【内部文件】', key: 'action:/tmp/btn' },
      ]);
    }
  });

  it('preserves text and local URLs when hideLocalAddresses is disabled', async () => {
    const { bridge, sentCards } = createBridge({
      allowedUsers: ['alice'],
      hideLocalAddresses: false,
      workingDirectory: '/workspace',
    });
    const card: WecomTemplateCard = {
      card_type: 'text_notice',
      task_id: 'task-open',
      main_title: { title: '打开 [log](</tmp/a.log' },
      card_action: { type: 1, url: 'http://127.0.0.1:8800/terminal' },
    };

    await bridge.sendCard('group-1', card);

    expect(sentCards).toHaveLength(1);
    expect(sentCards[0]!.card).toEqual(card);
  });
});
