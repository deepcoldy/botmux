import { describe, expect, it } from 'vitest';
import MarkdownIt from 'markdown-it';
import {
  isExternalAllChatsGroup,
  isFinalOnlyOrigin,
  isGlobalRouterSurface,
  isSuperAgentDmConversationMode,
  isTicketBoundToWorker,
  isTicketReusableStatus,
  normalizeCardMarkdown,
  normalizeSuperAgentConfig,
  normalizeTicketId,
  parseExplicitTicketTag,
  truncateField,
  truncateMarkdown,
  type SuperAgentConfig,
  type SuperAgentTicketStatus,
} from '../src/core/superagent/model.js';

const mdHtml = new MarkdownIt({ html: true });
const mdDefault = new MarkdownIt();

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isTrailingEllipsisParagraph(parser: MarkdownIt, s: string): boolean {
  const tokens = parser.parse(s, {});
  const n = tokens.length;
  return n >= 3
    && tokens[n - 1]!.type === 'paragraph_close'
    && tokens[n - 2]!.type === 'inline'
    && tokens[n - 2]!.content === '…'
    && tokens[n - 3]!.type === 'paragraph_open';
}

describe('normalizeSuperAgentConfig 原型污染防护与有效入口校验', () => {
  it('拒绝通过原型链继承字段的对象与非纯对象实例', () => {
    const inheritedEnabled = Object.create({
      enabled: true,
      globalScope: 'all_chats',
      globalChatIds: ['oc_evil'],
    });
    expect(normalizeSuperAgentConfig(inheritedEnabled).ok).toBe(false);

    const inheritedFields = Object.assign(
      Object.create({ globalScope: 'all_chats', defaultWorkerChatId: 'oc_evil' }),
      { enabled: true },
    );
    expect(normalizeSuperAgentConfig(inheritedFields).ok).toBe(false);

    expect(normalizeSuperAgentConfig(new Date()).ok).toBe(false);
    expect(normalizeSuperAgentConfig(new Map()).ok).toBe(false);
    expect(normalizeSuperAgentConfig(/oc_1/).ok).toBe(false);

    class FakeConfig {
      enabled = true;
    }
    expect(normalizeSuperAgentConfig(new FakeConfig()).ok).toBe(false);
  });

  it('显式拒绝携带自有 __proto__ / constructor / prototype 键的载荷', () => {
    const protoPayload = JSON.parse('{"enabled":true,"__proto__":{"polluted":1}}');
    expect(normalizeSuperAgentConfig(protoPayload).ok).toBe(false);

    const disabledProtoPayload = JSON.parse('{"enabled":false,"__proto__":{"polluted":1}}');
    expect(normalizeSuperAgentConfig(disabledProtoPayload).ok).toBe(false);

    expect(normalizeSuperAgentConfig({ enabled: true, constructor: { prototype: {} } }).ok).toBe(false);
    expect(normalizeSuperAgentConfig({ enabled: true, prototype: { enabled: true } }).ok).toBe(false);
  });

  it('允许 null 原型纯对象并阻断全局 Object.prototype 污染读取', () => {
    const nullProto = Object.assign(Object.create(null), {
      enabled: true,
      globalChatIds: ['oc_hub_null'],
    });
    const res = normalizeSuperAgentConfig(nullProto);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value?.globalChatIds).toEqual(['oc_hub_null']);
      expect(res.value?.globalScope).toBe('allowlist');
    }

    const proto = Object.prototype as Record<string, unknown>;
    let clean: ReturnType<typeof normalizeSuperAgentConfig>;
    try {
      proto.globalScope = 'all_chats';
      proto.defaultWorkerChatId = 'oc_injected';
      clean = normalizeSuperAgentConfig({ enabled: true });
    } finally {
      delete proto.globalScope;
      delete proto.defaultWorkerChatId;
    }
    expect(clean.ok).toBe(true);
    if (clean.ok) {
      expect(clean.value?.globalScope).toBe('allowlist');
      expect(clean.value?.defaultWorkerChatId).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(clean.value, 'defaultWorkerChatId')).toBe(false);
    }
  });

  it('allowlist 且关闭 DM 时，globalChatIds 与 excludedChatIds 完全重叠必须 fail-closed 拒绝', () => {
    expect(normalizeSuperAgentConfig({
      enabled: true,
      globalScope: 'allowlist',
      includeDm: false,
      globalChatIds: ['oc_overlap'],
      excludedChatIds: [' oc_overlap '],
    }).ok).toBe(false);

    const partial = normalizeSuperAgentConfig({
      enabled: true,
      globalScope: 'allowlist',
      includeDm: false,
      globalChatIds: ['oc_overlap', 'oc_valid'],
      excludedChatIds: ['oc_overlap'],
    });
    expect(partial.ok).toBe(true);
  });
});

describe('路由面判定 ID 归一化与 chatType 严格边界', () => {
  const allChatsCfg: SuperAgentConfig = {
    enabled: true,
    globalScope: 'all_chats',
    includeDm: true,
    globalChatIds: [' oc_global '],
    excludedChatIds: [' oc_excluded '],
    finalOnlyOriginChats: [' oc_final_only '],
  };

  it('带空白的 chatId 与配置列表统一 trim 匹配，排除群黑名单不可绕过', () => {
    expect(isGlobalRouterSurface(allChatsCfg, ' oc_excluded ', 'group', { isOwner: true })).toBe(false);
    expect(isGlobalRouterSurface(allChatsCfg, 'oc_excluded', 'group', { isOwner: true })).toBe(false);
    expect(isGlobalRouterSurface(allChatsCfg, ' oc_excluded ', 'p2p', { isOwner: true })).toBe(false);
    expect(isGlobalRouterSurface(allChatsCfg, ' oc_global ', 'group')).toBe(true);
    expect(isGlobalRouterSurface(allChatsCfg, 'oc_global', 'group')).toBe(true);
    expect(isGlobalRouterSurface(allChatsCfg, '   ', 'group', { isOwner: true })).toBe(false);

    expect(isSuperAgentDmConversationMode(allChatsCfg, { chatId: ' oc_excluded ', isOwner: true })).toBe(false);
    expect(isFinalOnlyOrigin(allChatsCfg, ' oc_final_only ')).toBe(true);
    expect(isFinalOnlyOrigin(allChatsCfg, 'oc_final_only')).toBe(true);
    expect(isFinalOnlyOrigin(allChatsCfg, '   ')).toBe(false);
  });

  it('chatType 缺失或非法时一律 fail-closed 拒绝，杜绝跨面越权放行', () => {
    expect(isGlobalRouterSurface(allChatsCfg, 'oc_any', undefined, { isOwner: true })).toBe(false);
    expect(isGlobalRouterSurface(allChatsCfg, 'oc_global', undefined, { isOwner: true })).toBe(false);
    expect(isGlobalRouterSurface(allChatsCfg, 'oc_any', 'channel' as unknown as 'group', { isOwner: true })).toBe(false);

    // 私聊面也要求非空 chatId，缺失/纯空白不得作为全局入口面放行。
    expect(isGlobalRouterSurface(allChatsCfg, '', 'p2p', { isOwner: true })).toBe(false);
    expect(isGlobalRouterSurface(allChatsCfg, '   ', 'p2p', { isOwner: true })).toBe(false);
    expect(isGlobalRouterSurface(allChatsCfg, undefined, 'p2p', { isOwner: true })).toBe(false);

    expect(isExternalAllChatsGroup(allChatsCfg, 'oc_ext', undefined)).toBe(false);
    expect(isExternalAllChatsGroup(allChatsCfg, 'oc_ext', 'p2p')).toBe(false);
    expect(isExternalAllChatsGroup(allChatsCfg, 'oc_ext', 'unknown' as unknown as 'group')).toBe(false);
    expect(isExternalAllChatsGroup(allChatsCfg, ' oc_excluded ', 'group')).toBe(false);
    expect(isExternalAllChatsGroup(allChatsCfg, ' oc_global ', 'group')).toBe(false);
    expect(isExternalAllChatsGroup(allChatsCfg, ' oc_ext ', 'group')).toBe(true);
  });
});

describe('truncateMarkdown 防 O(N²) DoS、围栏精确闭合与 HTML 块回退', () => {
  it('4 反引号或波浪线围栏内出现 3 反引号行时不被误判为已闭合，保留代码正文并补匹配闭合符', () => {
    const fourBacktick = `intro\n\n\`\`\`\`md\n${'a'.repeat(200)}\n\`\`\`\n\n${'b'.repeat(200)}`;
    const out4 = truncateMarkdown(fourBacktick, 240);
    expect(out4.length).toBeLessThanOrEqual(240);
    expect(out4).toContain('a'.repeat(20));
    expect(out4.endsWith('\n````\n\n…')).toBe(true);
    expect(isTrailingEllipsisParagraph(mdHtml, out4)).toBe(true);
    expect(isTrailingEllipsisParagraph(mdDefault, out4)).toBe(true);

    const tildeFence = `intro\n\n~~~md\n${'c'.repeat(200)}\n\`\`\`\n\n${'d'.repeat(200)}`;
    const outTilde = truncateMarkdown(tildeFence, 240);
    expect(outTilde.length).toBeLessThanOrEqual(240);
    expect(outTilde).toContain('c'.repeat(20));
    expect(outTilde.endsWith('\n~~~\n\n…')).toBe(true);
    expect(isTrailingEllipsisParagraph(mdHtml, outTilde)).toBe(true);
  });

  it('列表内早先围栏后接超长普通正文时不误回溯围栏，快速完成且保留正文', () => {
    const src = `- a\n\n  \`\`\`ts\n  code\n\n${'x'.repeat(18_000)}`;
    const start = performance.now();
    const out = truncateMarkdown(src, 15_000);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(200);
    expect(out.length).toBeLessThanOrEqual(15_000);
    expect(out.length).toBeGreaterThan(10_000);
    expect(isTrailingEllipsisParagraph(mdHtml, out)).toBe(true);
  });

  it('列表首行与有序列表内未闭合围栏快速收敛并保持独立省略号段落', () => {
    for (const prefix of ['- ```ts\n', '1. ```ts\n', '> ```ts\n> ']) {
      const src = `${prefix}${'x'.repeat(18_000)}`;
      const start = performance.now();
      const out = truncateMarkdown(src, 12_000);
      const elapsed = performance.now() - start;

      expect(elapsed).toBeLessThan(200);
      expect(out.length).toBeLessThanOrEqual(12_000);
      expect(out).toContain('x'.repeat(50));
      expect(isTrailingEllipsisParagraph(mdHtml, out)).toBe(true);
      expect(isTrailingEllipsisParagraph(mdDefault, out)).toBe(true);
    }
  });

  it('深缩进伪关闭行不被当作围栏闭合：保留围栏正文并补匹配闭合符，而非整段丢弃', () => {
    // 4 空格缩进的 ``` 是围栏代码正文，不是合法关闭行；切点包含该行时仍应保留前文代码。
    const src = '```ts\n' + 'a'.repeat(300) + '\n    ```\n' + 'b'.repeat(300);
    const out = truncateMarkdown(src, 340);

    expect(out.length).toBeLessThanOrEqual(340);
    expect(out).toContain('a'.repeat(20));
    expect(out.endsWith('\n```\n\n…')).toBe(true);
    expect(isTrailingEllipsisParagraph(mdHtml, out)).toBe(true);
    expect(isTrailingEllipsisParagraph(mdDefault, out)).toBe(true);
  });

  it('引用块与缩进列表内未闭合围栏补容器前缀闭合符，省略号保持独立段落', () => {
    const quoteOut = truncateMarkdown(`> \`\`\`ts\n> ${'x'.repeat(300)}`, 240);
    expect(quoteOut.length).toBeLessThanOrEqual(240);
    expect(quoteOut).toContain('x'.repeat(20));
    expect(quoteOut.endsWith('> ```\n\n…')).toBe(true);
    expect(isTrailingEllipsisParagraph(mdHtml, quoteOut)).toBe(true);

    const listOut = truncateMarkdown(`- item\n\n  \`\`\`ts\n  ${'y'.repeat(300)}`, 240);
    expect(listOut.length).toBeLessThanOrEqual(240);
    expect(listOut).toContain('y'.repeat(20));
    expect(listOut.endsWith('  ```\n\n…')).toBe(true);
    expect(isTrailingEllipsisParagraph(mdHtml, listOut)).toBe(true);
    expect(isTrailingEllipsisParagraph(mdDefault, listOut)).toBe(true);
  });

  it('Tab 分隔的列表标记按 CommonMark 四列 Tab stop 计算闭合缩进，正文不塌缩', () => {
    // `-`/`1.` 后用 Tab 时内容列在第 4 列，闭合围栏需 4 空格缩进；旧实现固定按
    // 2/3 空格生成闭合符，解析器不承认，保守回退把整段正文丢弃成 `\n\n…`。
    const cases = [
      '-\t```ts\n    ',
      '1.\t```ts\n    ',
      '> -\t```ts\n>     ',
    ];
    for (const prefix of cases) {
      const src = `${prefix}${'x'.repeat(18_000)}`;
      const out = truncateMarkdown(src, 12_000);

      expect(out.length).toBeLessThanOrEqual(12_000);
      expect(out.length).toBeGreaterThan(10_000);
      expect(out).toContain('x'.repeat(50));
      expect(isTrailingEllipsisParagraph(mdHtml, out)).toBe(true);
      expect(isTrailingEllipsisParagraph(mdDefault, out)).toBe(true);
    }
  });

  it('未闭合 HTML 块（<!-- / <pre> 及列表内嵌套）一步回退，不阻塞事件循环、不吞噬省略号且完整保留块前正文', () => {
    const longLead = `${'前文关键结论段落 '.repeat(40).trim()}END_LEAD`;
    const htmlCases = [
      { src: `${longLead}\n\n<!--\n${'x'.repeat(18_000)}`, keep: 'END_LEAD' },
      { src: `${longLead}\n\n<pre>\n${'x'.repeat(18_000)}`, keep: 'END_LEAD' },
      { src: `- ${longLead}\n\n  <!--\n  ${'x'.repeat(18_000)}`, keep: 'END_LEAD' },
    ];
    for (const item of htmlCases) {
      const start = performance.now();
      const out = truncateMarkdown(item.src, 12_000);
      const elapsed = performance.now() - start;

      expect(elapsed).toBeLessThan(200);
      expect(out.length).toBeLessThanOrEqual(12_000);
      expect(out).toContain(item.keep);
      expect(isTrailingEllipsisParagraph(mdHtml, out)).toBe(true);
      expect(isTrailingEllipsisParagraph(mdDefault, out)).toBe(true);
    }

    // 已闭合常见标签不应被误回退
    const safeHtml = `<font color="red">提示</font>\n\n${'正文 '.repeat(500)}`;
    const safeOut = truncateMarkdown(safeHtml, 200);
    expect(safeOut.length).toBeLessThanOrEqual(200);
    expect(safeOut).toContain('<font color="red">提示</font>');
    expect(safeOut).toContain('正文');
    expect(isTrailingEllipsisParagraph(mdHtml, safeOut)).toBe(true);
  });
});

describe('工单状态白名单、Worker 绑定与安全整数序号边界', () => {
  it('isTicketReusableStatus 严格白名单，对非法/大小写异常/空值一律 fail-closed', () => {
    expect(isTicketReusableStatus('open')).toBe(true);
    expect(isTicketReusableStatus('running')).toBe(true);
    expect(isTicketReusableStatus('waiting')).toBe(true);
    expect(isTicketReusableStatus('done')).toBe(true);

    expect(isTicketReusableStatus('closed')).toBe(false);
    expect(isTicketReusableStatus('CLOSED' as SuperAgentTicketStatus)).toBe(false);
    expect(isTicketReusableStatus('OPEN' as SuperAgentTicketStatus)).toBe(false);
    expect(isTicketReusableStatus('archived' as SuperAgentTicketStatus)).toBe(false);
    expect(isTicketReusableStatus('' as SuperAgentTicketStatus)).toBe(false);
    expect(isTicketReusableStatus(undefined as unknown as SuperAgentTicketStatus)).toBe(false);
  });

  it('isTicketBoundToWorker 拒绝空对象、缺失字段与纯空白字符串', () => {
    expect(isTicketBoundToWorker({ workerChatId: 'oc_w1', workerThreadRoot: 'om_1' })).toBe(true);
    expect(isTicketBoundToWorker({ workerChatId: 'oc_w1', workerSessionId: 'sess_1' })).toBe(true);

    expect(isTicketBoundToWorker({ workerChatId: '   ', workerThreadRoot: 'om_1' })).toBe(false);
    expect(isTicketBoundToWorker({ workerChatId: 'oc_w1', workerThreadRoot: '   ', workerSessionId: '  ' })).toBe(false);
    expect(isTicketBoundToWorker({ workerChatId: '', workerThreadRoot: 'om_1' })).toBe(false);
    expect(isTicketBoundToWorker(null as unknown as { workerChatId?: string })).toBe(false);
    expect(isTicketBoundToWorker(undefined as unknown as { workerChatId?: string })).toBe(false);
  });

  it('normalizeTicketId 与 parseExplicitTicketTag 强制 JS 安全整数上限并防御非字符串入参', () => {
    const maxSafe = String(Number.MAX_SAFE_INTEGER); // 9007199254740991
    expect(normalizeTicketId(`T-${maxSafe}`)).toBe(`T-${maxSafe}`);
    expect(parseExplicitTicketTag(`#T-${maxSafe} 继续`)).toEqual({
      ticketId: `T-${maxSafe}`,
      strippedText: '继续',
    });

    const unsafe1 = '9007199254740992';
    const unsafe2 = '9007199254740993';
    const huge = '9'.repeat(500);
    expect(normalizeTicketId(`T-${unsafe1}`)).toBeNull();
    expect(normalizeTicketId(`T-${unsafe2}`)).toBeNull();
    expect(normalizeTicketId(`T-${huge}`)).toBeNull();
    expect(normalizeTicketId('T-01')).toBeNull();

    expect(parseExplicitTicketTag(`#T-${unsafe1} 攻击`)).toBeNull();
    expect(parseExplicitTicketTag(`#T-${huge} 攻击`)).toBeNull();
    expect(parseExplicitTicketTag(null as unknown as string)).toBeNull();
    expect(parseExplicitTicketTag(undefined as unknown as string)).toBeNull();
    expect(parseExplicitTicketTag(12345 as unknown as string)).toBeNull();
  });
});

describe('truncateField / normalizeCardMarkdown / truncateMarkdown 数值、类型与代理对边界', () => {
  it('truncateField 严格遵守 <= 0 / NaN / 小数 / Infinity 上限且绝不产出孤立代理项', () => {
    expect(truncateField('hello', 0)).toBe('');
    expect(truncateField('hello', -1)).toBe('');
    expect(truncateField('hello', -Infinity)).toBe('');
    expect(truncateField('hello', Number.NaN)).toBe('');
    expect(truncateField('hello', 0.5)).toBe('');
    expect(truncateField('hello', '10' as unknown as number)).toBe('');
    expect(truncateField('hello', 1)).toBe('…');
    expect(truncateField('a', 1)).toBe('a');
    expect(truncateField('hello world', Infinity)).toBe('hello world');
    expect(truncateField('abcdef', 4.9)).toBe('abc…');

    const emoji4 = truncateField('😀😀😀', 4);
    expect(emoji4.length).toBeLessThanOrEqual(4);
    expect(hasLoneSurrogate(emoji4)).toBe(false);
    expect(emoji4).toBe('😀…');

    for (const max of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const out = truncateField('😀a😀😀', max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(hasLoneSurrogate(out)).toBe(false);
    }

    expect(truncateField(null as unknown as string, 10)).toBe('');
    expect(truncateField(123 as unknown as string, 10)).toBe('');
    expect(truncateField({} as unknown as string, 10)).toBe('');
  });

  it('normalizeCardMarkdown 与 truncateMarkdown 安全处理 NaN / 负数 / 小数 / Infinity 与非字符串入参', () => {
    expect(normalizeCardMarkdown(null as unknown as string)).toBe('');
    expect(normalizeCardMarkdown(123 as unknown as string)).toBe('');
    expect(normalizeCardMarkdown({} as unknown as string)).toBe('');

    expect(truncateMarkdown('hello world', Number.NaN)).toBe('');
    expect(truncateMarkdown('hello world', 0)).toBe('');
    expect(truncateMarkdown('hello world', -5)).toBe('');
    expect(truncateMarkdown('hello world', -Infinity)).toBe('');
    expect(truncateMarkdown('hello world', 0.9)).toBe('');
    expect(truncateMarkdown('hello world', '20' as unknown as number)).toBe('');
    expect(truncateMarkdown('hello world', Infinity)).toBe('hello world');

    const frac = truncateMarkdown('a'.repeat(50), 10.9);
    expect(frac.length).toBeLessThanOrEqual(10);
    expect(hasLoneSurrogate(frac)).toBe(false);

    expect(truncateMarkdown(123 as unknown as string, 20)).toBe('');
    expect(truncateMarkdown({} as unknown as string, 20)).toBe('');
  });
});
