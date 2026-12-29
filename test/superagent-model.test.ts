import { describe, expect, it } from 'vitest';
import MarkdownIt from 'markdown-it';
import {
  isFinalOnlyOrigin,
  isGlobalRouterSurface,
  normalizeCardMarkdown,
  normalizeSuperAgentConfig,
  normalizeTicketId,
  parseExplicitTicketTag,
  truncateMarkdown,
} from '../src/core/superagent/model.js';
import { formatSuperAgentResult, parseSuperAgentArgs } from '../src/cli/superagent-command.js';

const md = new MarkdownIt();

/** 严格判定：结果末尾必须是 paragraph_open / inline('…') / paragraph_close。 */
function strictSuffixParagraph(s: string): boolean {
  const tokens = md.parse(s, {});
  const n = tokens.length;
  return n >= 3
    && tokens[n - 1]!.type === 'paragraph_close'
    && tokens[n - 2]!.type === 'inline'
    && tokens[n - 2]!.content === '…'
    && tokens[n - 3]!.type === 'paragraph_open';
}

describe('superagent model & config normalization', () => {
  it('默认关闭：null/undefined/enabled=false 返回 null（零副作用）', () => {
    expect(normalizeSuperAgentConfig(undefined)).toEqual({ ok: true, value: null });
    expect(normalizeSuperAgentConfig(null)).toEqual({ ok: true, value: null });
    expect(normalizeSuperAgentConfig({ enabled: false })).toEqual({ ok: true, value: null });
  });

  it('开启时应用安全默认值并去重 globalChatIds', () => {
    const res = normalizeSuperAgentConfig({
      enabled: true,
      globalChatIds: ['oc_hub_1', 'oc_hub_1', 'oc_hub_2'],
      defaultWorkerChatId: 'oc_workers',
      defaultWorkerAppId: 'cli_worker_a',
      routerPrompt: '  优先派发给同仓库子线程  ',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toEqual({
      enabled: true,
      routerSessionMode: 'unified',
      globalScope: 'allowlist',
      globalChatIds: ['oc_hub_1', 'oc_hub_2'],
      includeDm: true,
      defaultWorkerChatId: 'oc_workers',
      defaultWorkerAppId: 'cli_worker_a',
      routerPrompt: '优先派发给同仓库子线程',
      routerPromptMode: 'append',
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    });
    expect(normalizeSuperAgentConfig({ enabled: true, routerSessionMode: 'per_chat', routerHomeChatId: 'oc_home_1' })).toMatchObject({
      ok: true,
      value: { routerSessionMode: 'per_chat', routerHomeChatId: 'oc_home_1' },
    });
    expect(normalizeSuperAgentConfig({ enabled: true, routerSessionMode: 'invalid' }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, routerHomeChatId: 'bad_chat' }).ok).toBe(false);
  });

  it('routerPromptMode 校验：默认 append，replace 必须配置 routerPrompt，非法值拒绝', () => {
    const replaced = normalizeSuperAgentConfig({
      enabled: true,
      routerPrompt: '  自定义路由提示  ',
      routerPromptMode: 'replace',
    });
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) return;
    expect(replaced.value?.routerPrompt).toBe('自定义路由提示');
    expect(replaced.value?.routerPromptMode).toBe('replace');

    const roundTrip = normalizeSuperAgentConfig(JSON.parse(JSON.stringify(replaced.value)));
    expect(roundTrip.ok && roundTrip.value?.routerPromptMode).toBe('replace');

    expect(normalizeSuperAgentConfig({ enabled: true, routerPromptMode: 'replace' }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, routerPrompt: '   ', routerPromptMode: 'replace' }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, routerPrompt: 'x', routerPromptMode: 'override' }).ok).toBe(false);
  });

  it('finalOnlyOriginChats 去重/trim、校验并在 normalize 返回白名单中往返保留', () => {
    const res = normalizeSuperAgentConfig({
      enabled: true,
      finalOnlyOriginChats: [' oc_dm_owner ', 'oc_dm_owner', 'oc_other'],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value?.finalOnlyOriginChats).toEqual(['oc_dm_owner', 'oc_other']);
    expect(isFinalOnlyOrigin(res.value ?? undefined, 'oc_dm_owner')).toBe(true);
    expect(isFinalOnlyOrigin(res.value ?? undefined, 'oc_other')).toBe(true);
    expect(isFinalOnlyOrigin(res.value ?? undefined, 'oc_unlisted')).toBe(false);
    expect(isFinalOnlyOrigin(undefined, 'oc_dm_owner')).toBe(false);

    // 往返归一化不丢字段（dashboard / bot-registry 都会走 normalize）。
    const roundTrip = normalizeSuperAgentConfig(JSON.parse(JSON.stringify(res.value)));
    expect(roundTrip.ok && roundTrip.value?.finalOnlyOriginChats).toEqual(['oc_dm_owner', 'oc_other']);

    expect(normalizeSuperAgentConfig({ enabled: true, finalOnlyOriginChats: 'bad' }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, finalOnlyOriginChats: ['not_a_chat'] }).ok).toBe(false);
  });

  it('支持 globalScope=all_chats 与 excludedChatIds，并拒绝非法 globalScope', () => {
    const res = normalizeSuperAgentConfig({
      enabled: true,
      globalScope: 'all_chats',
      includeDm: false,
      excludedChatIds: ['oc_oncall_1', 'oc_oncall_1'],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value?.globalScope).toBe('all_chats');
    expect(res.value?.includeDm).toBe(false);
    expect(res.value?.excludedChatIds).toEqual(['oc_oncall_1']);
    expect(normalizeSuperAgentConfig({ enabled: true, globalScope: 'everyone' }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, excludedChatIds: ['bad'] }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, routerHomeChatId: 'oc_oncall_1', excludedChatIds: ['oc_oncall_1'] }).ok).toBe(false);
  });

  it('非法配置 fail-closed 拒绝（includeDm=false 且无群 / 非法 ID / 越界数值）', () => {
    expect(normalizeSuperAgentConfig('bad').ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, includeDm: false }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, globalChatIds: ['not_a_chat'] }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, defaultWorkerAppId: 'ou_wrong_prefix' }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, maxInlineTickets: 0 }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, maxHandbacksPerMessage: 99 }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, stickySingleActiveWindowMs: -1 }).ok).toBe(false);
  });

  it('isGlobalRouterSurface 准确区分 DM、白名单群、all_chats 外部群 Owner 闸与 excludedChatIds', () => {
    const cfg = { enabled: true, globalScope: 'allowlist' as const, includeDm: true, globalChatIds: ['oc_global'] };
    // 默认白名单 bot 的私聊只可能来自授权者，按 Owner 入口处理。
    expect(isGlobalRouterSurface(cfg, 'oc_dm_1', 'p2p')).toBe(true);
    expect(isGlobalRouterSurface(cfg, 'oc_global', 'group')).toBe(true);
    expect(isGlobalRouterSurface(cfg, 'oc_other_group', 'group', { isOwner: true })).toBe(false);
    expect(isGlobalRouterSurface({ enabled: true, includeDm: false, globalChatIds: ['oc_global'] }, 'oc_dm_1', 'p2p')).toBe(false);
    expect(isGlobalRouterSurface(undefined, 'oc_dm_1', 'p2p')).toBe(false);
    // p2pOpen / 无白名单 open 模式把私聊开放给任意人：必须叠加 Owner 闸（fail-closed）。
    expect(isGlobalRouterSurface(cfg, 'oc_stranger_dm', 'p2p', { dmOpen: true, isOwner: true })).toBe(true);
    expect(isGlobalRouterSurface(cfg, 'oc_stranger_dm', 'p2p', { dmOpen: true, isOwner: false })).toBe(false);
    expect(isGlobalRouterSurface(cfg, 'oc_stranger_dm', 'p2p', { dmOpen: true })).toBe(false);

    const allChatsCfg = {
      enabled: true,
      globalScope: 'all_chats' as const,
      includeDm: true,
      excludedChatIds: ['oc_excluded'],
    };
    // all_chats 外部群：仅 Owner 生效，非 Owner 与缺省均为 false（fail-closed）
    expect(isGlobalRouterSurface(allChatsCfg, 'oc_any_group', 'group', { isOwner: true })).toBe(true);
    expect(isGlobalRouterSurface(allChatsCfg, 'oc_any_group', 'group', { isOwner: false })).toBe(false);
    expect(isGlobalRouterSurface(allChatsCfg, 'oc_any_group', 'group')).toBe(false);
    // excludedChatIds 即便 Owner 也不生效
    expect(isGlobalRouterSurface(allChatsCfg, 'oc_excluded', 'group', { isOwner: true })).toBe(false);
  });

  it('parseExplicitTicketTag 支持 #T-N / #TN / [T-N] / T-N: 并拒绝空正文与代码块', () => {
    expect(parseExplicitTicketTag('#T-3 帮我补一下单测')).toEqual({ ticketId: 'T-3', strippedText: '帮我补一下单测' });
    expect(parseExplicitTicketTag('#t12 继续跑构建')).toEqual({ ticketId: 'T-12', strippedText: '继续跑构建' });
    expect(parseExplicitTicketTag('[T-7] 查下日志')).toEqual({ ticketId: 'T-7', strippedText: '查下日志' });
    expect(parseExplicitTicketTag('T-9：把 diff 发我')).toEqual({ ticketId: 'T-9', strippedText: '把 diff 发我' });
    expect(parseExplicitTicketTag('#T-3')).toBeNull();
    expect(parseExplicitTicketTag('/close #T-3')).toBeNull();
    expect(parseExplicitTicketTag('```\n#T-3 code\n```')).toBeNull();
    expect(normalizeTicketId('#t5')).toBe('T-5');
    expect(normalizeTicketId('T-0')).toBeNull();
  });

  it('CLI 参数解析支持 route / relay / handback / subscribe / close', () => {
    const editRoute = parseSuperAgentArgs(['route', '--ticket', 'T-37', '--message', '按 Owner 指示修改文档',
      '--owner-edit-doc', 'https://example.larksuite.com/docx/doc_owner_task_1']);
    expect(editRoute.ok && !editRoute.help && editRoute.parsed.request.ownerEditDocumentId).toBe('doc_owner_task_1');
    const badEditRoute = parseSuperAgentArgs(['route', '--ticket', 'T-37', '--message', 'x', '--owner-edit-doc', 'bad doc']);
    expect(badEditRoute.ok).toBe(false);
    const wikiEditRoute = parseSuperAgentArgs(['route', '--ticket', 'T-37', '--message', 'x', '--owner-edit-doc',
      'https://example.larksuite.com/wiki/wiki_node_token']);
    expect(wikiEditRoute.ok).toBe(false);
    const nonRouteEdit = parseSuperAgentArgs(['relay', '--ticket', 'T-37', '--status', 'completed', 'x', '--owner-edit-doc', 'doc_owner_task_1']);
    expect(nonRouteEdit.ok).toBe(false);

    const r1 = parseSuperAgentArgs(['route', '--new', '--title', '修登录 bug', '--brief', '查 auth.ts', '--json']);
    expect(r1.ok && !r1.help && r1.parsed).toMatchObject({
      action: 'route',
      json: true,
      request: { action: 'route', isNew: true, title: '修登录 bug', brief: '查 auth.ts' },
    });

    const r2 = parseSuperAgentArgs(['relay', '--ticket', 'T-2', '--status', 'completed', '已修完并合并']);
    expect(r2.ok && !r2.help && r2.parsed.request).toMatchObject({
      action: 'relay',
      ticketId: 'T-2',
      status: 'completed',
      message: '已修完并合并',
    });

    const r3 = parseSuperAgentArgs(['handback', '--ticket', 'T-2', '--reason', '属于前端需求', '--message', '改下按钮颜色', '--unsubscribe']);
    expect(r3.ok && !r3.help && r3.parsed.request).toMatchObject({
      action: 'handback',
      ticketId: 'T-2',
      reason: '属于前端需求',
      message: '改下按钮颜色',
      unsubscribe: true,
    });

    const rNewGrp = parseSuperAgentArgs([
      'route', '--new', '--origin-chat', 'oc_origin_1', '--new-group', '--group-name', '支付超时专项群', '--group-mode', 'topic',
      '--title', '排查支付超时', '--brief', '先看近 1h Argos 日志',
    ]);
    expect(rNewGrp.ok && !rNewGrp.help && rNewGrp.parsed.request).toMatchObject({
      action: 'route',
      isNew: true,
      originChatId: 'oc_origin_1',
      createGroup: true,
      groupName: '支付超时专项群',
      groupMode: 'topic',
      title: '排查支付超时',
    });
    expect(parseSuperAgentArgs(['route', '--new', '--new-group', '--group-mode', 'invalid']).ok).toBe(false);

    expect(parseSuperAgentArgs(['subscribe', '--kind', 'invalid']).ok).toBe(false);
    expect(parseSuperAgentArgs(['--help'])).toEqual({ ok: true, help: true });
    expect(formatSuperAgentResult('status', { enabled: false })).toContain('未开启');
    expect(formatSuperAgentResult('route', {
      mode: 'new',
      createdGroup: true,
      groupName: '支付超时专项群',
      ticket: { ticketId: 'T-9', title: '排查支付超时', workerChatId: 'oc_new_9', workerThreadRoot: 'om_9' },
    })).toContain('新建跟进群：支付超时专项群 (oc_new_9)');
    expect(formatSuperAgentResult('relay', {
      internalCompletion: true,
      globalChatId: 'oc_dm_owner',
      ticket: { ticketId: 'T-9' },
    })).toContain('已内部同步 T-9 给全局 Router oc_dm_owner');
    expect(formatSuperAgentResult('relay', {
      internalCompletion: true,
      internalSyncPending: true,
      globalMessageId: '',
      ticket: { ticketId: 'T-9' },
    })).toContain('已保留 T-9 的内部完成事件');
    expect(formatSuperAgentResult('relay', {
      lateAfterClose: true,
      globalMessageId: '',
      ticket: { ticketId: 'T-9' },
    })).toContain('已人工关闭，迟到回传仅保留历史记录');
  });
});


describe('superagent card markdown rendering', () => {
  it('normalizeCardMarkdown 统一换行但保留段落、缩进和代码块', () => {
    const source = '\n两份变更：\r\n\r\n**alpha_repo** !12\r\n[https://example.test/a](https://example.test/a)\r\n\r\n- 第一层\r\n  - 第二层\r\n\r\n```ts\r\nconst a = 1;\r\n```\r\n\n';
    const normalized = normalizeCardMarkdown(source);
    expect(normalized).toBe('两份变更：\n\n**alpha_repo** !12\n[https://example.test/a](https://example.test/a)\n\n- 第一层\n  - 第二层\n\n```ts\nconst a = 1;\n```');
    expect(normalized).not.toContain('\r');
  });

  it('truncateMarkdown 原样保留段落、单换行、空行、列表层级、加粗、链接、行内代码和多行代码块', () => {
    const rich = [
      '两份变更：',
      '',
      '**alpha_repo** !12',
      '[https://example.test/alpha](https://example.test/alpha)',
      '',
      '**beta_repo** !34',
      '[https://example.test/beta](https://example.test/beta)',
      '',
      '- 第一层',
      '  - 第二层',
      '单换行后的行内 `code` 与 **加粗**',
      '',
      '```ts',
      'const a = 1;',
      'const b = 2;',
      '```',
    ].join('\n');
    expect(truncateMarkdown(rich, 20_000)).toBe(rich);
  });

  it('truncateMarkdown 对长文本在安全边界截断，闭合代码块且不裸露标记', () => {
    const longCode = [
      '## 结果',
      '',
      '```ts',
      ...Array.from({ length: 40 }, (_, i) => `const item_${i} = "${'x'.repeat(12)}";`),
      '```',
      '',
      '结尾段落',
    ].join('\n');
    const truncated = truncateMarkdown(longCode, 260);
    expect(truncated.length).toBeLessThanOrEqual(260);
    expect(truncated.endsWith('…')).toBe(true);
    const fences = truncated.match(/^```/gm) ?? [];
    expect(fences.length % 2).toBe(0);
    expect(truncated.endsWith('```\n\n…')).toBe(true);
  });

  it('truncateMarkdown 截断保证长度/代理对安全且省略号不落入代码块（不合成错位闭合符）', () => {
    const md = new MarkdownIt();
    const ellipsisInCode = (s: string): boolean =>
      md.parse(s, {}).some(t => (t.type === 'fence' || t.type === 'code_block') && t.content.includes('…'));

    const longBold = `**${'长文本 '.repeat(80)}**`;
    const boldOut = truncateMarkdown(longBold, 160);
    expect(boldOut.length).toBeLessThanOrEqual(160);
    expect(boldOut.endsWith('…')).toBe(true);
    // 未配对的源标记按 CommonMark 作字面量保留；实现不再追加可能错位的 **。
    expect(ellipsisInCode(boldOut)).toBe(false);

    const longInline = `前缀 ${'`' + 'code '.repeat(80) + '`'}`;
    const inlineOut = truncateMarkdown(longInline, 160);
    expect(inlineOut.length).toBeLessThanOrEqual(160);
    expect(ellipsisInCode(inlineOut)).toBe(false);

    const longLink = `前文 [很长的链接文字 ${'说明 '.repeat(80)}](https://example.test/path) 后文`;
    const linkOut = truncateMarkdown(longLink, 160);
    expect(linkOut.length).toBeLessThanOrEqual(160);
    // 截断落在链接文字中间时保留可读正文；未闭合的方括号按字面量渲染，不能把前文一起删掉。
    expect(linkOut).toContain('前文');
    expect(linkOut).toContain('[很长的链接文字');

    const emoji = truncateMarkdown('😀'.repeat(200), 120);
    expect(emoji.length).toBeLessThanOrEqual(120);
    for (let i = 0; i < emoji.length; i += 1) {
      const code = emoji.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = emoji.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i += 1;
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
      }
    }
  });

  it('truncateMarkdown 对任意小 max 都不输出孤立代理项', () => {
    for (const max of [0, 1, 2, 3, 4, 5, 8, 16]) {
      for (const sample of ['😀', 'a😀b', '``[😀)a', '中😀'.repeat(10)]) {
        const out = truncateMarkdown(sample, max);
        expect(out.length).toBeLessThanOrEqual(max);
        for (let i = 0; i < out.length; i += 1) {
          const code = out.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = out.charCodeAt(i + 1);
            expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
            i += 1;
          } else {
            expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
          }
        }
      }
    }
  });

  it('truncateMarkdown 遇到超长围栏标记必须收敛且不超长（回归不动点死循环）', () => {
    // 17 个反引号的围栏开标记 + 20k 上限：旧实现在收缩循环里反复追加同等长度的闭合符，永不收敛。
    for (const markerLen of [16, 17, 20, 600]) {
      const prefixLen = 19_980 - 1 - markerLen;
      const source = `${'a'.repeat(prefixLen)}\n${'`'.repeat(markerLen)}\n${'x'.repeat(300)}`;
      const out = truncateMarkdown(source, 20_000);
      expect(out.length).toBeLessThanOrEqual(20_000);
      const fences = out.match(/^ {0,3}(`{3,}|~{3,})/gm) ?? [];
      expect(fences.length % 2).toBe(0);
      expect(out.endsWith('…')).toBe(true);
    }
  });

  it('truncateMarkdown 不会因正文开头一个未闭合方括号把整段报告塌缩成省略号', () => {
    const report = `${'正文内容 '.repeat(5_000)}`;
    const source = `今天的结论：见 [附录说明。\n\n${report}`;
    const out = truncateMarkdown(source, 20_000);
    expect(out.length).toBeLessThanOrEqual(20_000);
    // 旧实现只保留 '今天的结论：见'（约 8 字）；修复后应保留绝大部分正文。
    expect(out.length).toBeGreaterThan(15_000);
    expect(out).toContain('今天的结论：见');
    expect(out).toContain('正文内容');
  });

  it('truncateMarkdown 在固定种子的混合 Markdown 语料上始终满足长度与代理对不变量', () => {
    const alphabet = ['a', ' ', '\n', '`', '*', '[', ']', '(', ')', '\\', '~', '😀', '中'];
    let seed = 20261216;
    const rnd = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let iter = 0; iter < 3_000; iter += 1) {
      const len = Math.floor(rnd() * 1200);
      let source = '';
      for (let i = 0; i < len; i += 1) source += alphabet[Math.floor(rnd() * alphabet.length)];
      const max = [1, 2, 3, 4, 10, 80, 260, 20_000][Math.floor(rnd() * 8)]!;
      const out = truncateMarkdown(source, max);
      expect(out.length).toBeLessThanOrEqual(max);
      for (let i = 0; i < out.length; i += 1) {
        const code = out.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = out.charCodeAt(i + 1);
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
          i += 1;
        } else {
          expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
        }
      }
    }
  });

  it('truncateMarkdown 不重复转义特殊字符', () => {
    const special = 'A & B < C > D * E _ F [x] `y` \\ 路径';
    expect(truncateMarkdown(special, 1000)).toBe(special);
    expect(truncateMarkdown(special, 1000)).not.toContain('&amp;');
    expect(truncateMarkdown(special, 1000)).not.toContain('&lt;');
  });

  it('truncateMarkdown 行内标记不跨段落闭合，不在无关末段追加可见标记', () => {
    const bold = `**unclosed\n\n${'plain text '.repeat(40)}`;
    const boldOut = truncateMarkdown(bold, 100);
    // 末段是普通文本，旧实现会在末尾补一个原文不存在的 **；源段自身的单个 ** 作为字面量保留。
    expect(boldOut.endsWith('**\n\n…')).toBe(false);
    expect(boldOut).toContain('plain text');
    expect(boldOut).not.toContain('plain text**');
    expect(boldOut).toContain('**unclosed');

    const code = '`unclosed\n\n' + 'plain text '.repeat(40);
    const codeOut = truncateMarkdown(code, 100);
    expect(codeOut.endsWith('`\n\n…')).toBe(false);
    expect(codeOut).toContain('plain text');
    // 第一段的未闭合反引号是源文自身的字面标记，不应被搬到末段。
    expect(codeOut).not.toMatch(/plain text`/);
    expect(codeOut).toContain('`unclosed');
  });

  it('truncateMarkdown 嵌套列表围栏要么正确补闭合、要么保守回退，省略号绝不进代码块', () => {
    const md = new MarkdownIt();
    const ellipsisInCode = (s: string): boolean =>
      md.parse(s, {}).some(t => (t.type === 'fence' || t.type === 'code_block') && t.content.includes('…'));

    const nested = '- outer\n  - inner\n\n    ```ts\n' + 'x'.repeat(200) + '\n    ```\n';
    const out = truncateMarkdown(nested, 100);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out).toContain('- outer');
    expect(out.endsWith('…')).toBe(true);
    expect(ellipsisInCode(out)).toBe(false);

    // 常规列 0 围栏保留正文并补列 0 闭合符。
    const normal = '```ts\n' + 'y'.repeat(200) + '\n```\n';
    const normalOut = truncateMarkdown(normal, 100);
    expect(normalOut.length).toBeLessThanOrEqual(100);
    expect(normalOut.endsWith('```\n\n…')).toBe(true);
    expect(ellipsisInCode(normalOut)).toBe(false);
  });

  it('truncateMarkdown 无空行的标题/列表块边界也重置行内状态（R2 双向）', () => {
    const heading = `**unclosed\n# heading\n${'plain text '.repeat(40)}`;
    const headingOut = truncateMarkdown(heading, 100);
    expect(headingOut).not.toMatch(/plain text\*\*/);
    expect(headingOut).toContain('# heading');

    const list = `**unclosed\n- item boundary\n${'plain text '.repeat(40)}`;
    const listOut = truncateMarkdown(list, 100);
    expect(listOut).not.toMatch(/plain text\*\*/);
  });

  it('truncateMarkdown NBSP 文本行按内容保留且结构安全（不被当空白行误切）', () => {
    const md = new MarkdownIt();
    const bold = `**open\n\u00a0\n${'long body '.repeat(30)}**`;
    const boldOut = truncateMarkdown(bold, 100);
    expect(boldOut.length).toBeLessThanOrEqual(100);
    expect(boldOut).toContain('open');
    expect(boldOut).toContain('long body');
    expect(md.parse(boldOut, {}).some(t => (t.type === 'fence' || t.type === 'code_block') && t.content.includes('…'))).toBe(false);

    const code = '`open\n\u00a0\n' + 'long body '.repeat(30) + '`';
    const codeOut = truncateMarkdown(code, 100);
    expect(codeOut.length).toBeLessThanOrEqual(100);
    expect(codeOut).toContain('long body');
    expect(md.parse(codeOut, {}).some(t => (t.type === 'fence' || t.type === 'code_block') && t.content.includes('…'))).toBe(false);
  });

  it('truncateMarkdown 2/3 空格列表围栏与过深伪关闭都保证后缀独立、不注入错误闭合（R2/R5）', () => {
    const strictSuffix = (s: string): boolean => {
      const tokens = md.parse(s, {});
      const n = tokens.length;
      return n >= 3
        && tokens[n - 1]!.type === 'paragraph_close'
        && tokens[n - 2]!.type === 'inline'
        && tokens[n - 2]!.content === '…'
        && tokens[n - 3]!.type === 'paragraph_open';
    };

    const twoSpace = '- outer\n  - inner\n\n  ```ts\n' + 'x'.repeat(200) + '\n  ```\n';
    const out2 = truncateMarkdown(twoSpace, 100);
    expect(out2.length).toBeLessThanOrEqual(100);
    expect(out2).toContain('- outer');
    expect(out2.endsWith('…')).toBe(true);
    // 要么正确补了同缩进闭合，要么保守丢弃围栏；两种结果后缀都必须是独立段落。
    expect(strictSuffix(out2)).toBe(true);

    const threeSpace = '- a\n\n   ```ts\n' + 'z'.repeat(200) + '\n   ```\n';
    const out3 = truncateMarkdown(threeSpace, 100);
    expect(out3.length).toBeLessThanOrEqual(100);
    expect(strictSuffix(out3)).toBe(true);

    // 4 空格围栏内 8 空格的「伪关闭」仍是代码正文，不得据此错误闭合后把后缀吞进代码块。
    const pseudoClose = '- a\n  - b\n\n    ```ts\n' + 'x'.repeat(60) + '\n        ```\n' + 'y'.repeat(60) + '\n';
    const out4 = truncateMarkdown(pseudoClose, 120);
    expect(out4.length).toBeLessThanOrEqual(120);
    expect(out4).not.toContain('…```');
    expect(out4).not.toMatch(/\*\*literal-code\*\*/);
    expect(strictSuffix(out4)).toBe(true);
  });

  it('truncateMarkdown 已闭合围栏及其后长正文都保留，不被误判成未闭合而回退（R4 P2-1）', () => {
    const suffixIsParagraph = strictSuffixParagraph;
    const input = 'intro\n\n```ts\ncode1\ncode2\n```\n\n' + 'x'.repeat(200);
    const out = truncateMarkdown(input, 120);
    expect(out.length).toBeLessThanOrEqual(120);
    expect(out).toContain('intro');
    expect(out).toContain('code1');
    expect(out).toContain('code2');
    expect(out).toMatch(/x{5,}/);
    expect(suffixIsParagraph(out)).toBe(true);
  });

  it('truncateMarkdown 源文代码块里本来就有的省略号不会触发误回退（R4 P2-2）', () => {
    const suffixIsParagraph = strictSuffixParagraph;
    // 合法 4 空格缩进代码块，正文含源文省略号，后接长正文。
    const indented = '    …\n\n' + 'x'.repeat(2000);
    const out1 = truncateMarkdown(indented, 120);
    expect(out1.length).toBeLessThanOrEqual(120);
    expect(out1).toMatch(/x{5,}/);
    expect(suffixIsParagraph(out1)).toBe(true);

    // 未闭合围栏正文开头自带省略号：补闭合后新增后缀仍须是独立段落。
    const fenced = '```ts\n…\n' + 'x'.repeat(200);
    const out2 = truncateMarkdown(fenced, 100);
    expect(out2.length).toBeLessThanOrEqual(100);
    expect(suffixIsParagraph(out2)).toBe(true);
  });

  it('truncateMarkdown 后缀判定不被更早的源文省略号段落欺骗（R5 P2 组合反例）', () => {
    // 开头先有一个独立 … 段落，后接 3 空格顶层围栏与 6 空格伪关闭（不构成合法关闭）。
    const combo = '…\n\n   ```ts\n' + 'x'.repeat(60) + '\n      ```\n' + 'y'.repeat(120);
    for (const max of [70, 80, 100, 120]) {
      const out = truncateMarkdown(combo, max);
      expect(out.length).toBeLessThanOrEqual(max);
      // 新增后缀必须是 token 流末尾的独立 … 段落，而不是复用开头那个源文 …。
      expect(strictSuffixParagraph(out)).toBe(true);
    }
  });

  it('truncateMarkdown 极端长围栏标记在同步路径上有时间防护（R4 P3）', () => {
    const input = '`'.repeat(19_999) + '\n' + 'x'.repeat(300);
    const start = performance.now();
    const out = truncateMarkdown(input, 20_000);
    const elapsed = performance.now() - start;
    expect(out.length).toBeLessThanOrEqual(20_000);
    // 病态输入也必须快速返回，不能在 daemon 同步路径上阻塞事件循环。
    expect(elapsed).toBeLessThan(200);
  });

  it('normalizeCardMarkdown 不吞 Unicode 空白，但 trim 能判空', () => {
    // NBSP / U+3000 / VT / FF / EM SPACE / U+2028：归一化保留（不破坏排版），trim 后为空。
    const unicodeWhitespace = ['\u00a0', '\u3000', '\v', '\f', '\u2003', '\u2028'];
    for (const ws of unicodeWhitespace) {
      const normalized = normalizeCardMarkdown(ws.repeat(10));
      expect(normalized.trim()).toBe('');
    }
  });
});
