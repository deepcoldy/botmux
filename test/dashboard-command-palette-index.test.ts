/**
 * ⌘K 索引的覆盖面与 Bot 配置相关的可达性：
 *
 *   - 覆盖：路由表里的每个页面要么在侧边栏 / 索引子页面里，要么写明理由排除；设置页的每个区块、
 *     Bot 配置页的每个分类和每个区块、数据洞察的每个 tab 都进索引——新加页面或分区忘了登记就红。
 *   - 可达：「Bot 配置」「机器人配置」「bot settings」直达 Bot 配置页，分类、区块、配置项（「普通群」）
 *     可直达定位，按 bot 名或 app id 直达那个 bot 的配置；中英两种界面都要成立。
 *   - 不抢：新收录的子页面 / 分类不能把主页面挤下首条（「会话」「sessions」「设置」这类高频短词）。
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { searchPalette, type PaletteItem } from '../src/dashboard/web/command-palette-model.js';
import {
  buildActionItems,
  buildBotDefaultsSectionItems,
  buildBotDefaultsTabItems,
  buildBotItems,
  buildPageItems,
  buildSessionItems,
  buildSettingItems,
  type PalettePageEntry,
} from '../src/dashboard/web/command-palette-sources.js';
import { SETTINGS_SECTIONS } from '../src/dashboard/web/settings-sections.js';
import { providerDescriptor } from '../src/dashboard/web/providers/registry.js';
import type { ProviderCopy } from '../src/dashboard/web/providers/types.js';
import {
  BOT_DEFAULTS_SECTIONS,
  BOT_DEFAULTS_TABS,
  BOT_DEFAULTS_CONFIG_TABS,
  BOT_DEFAULTS_TAB_LABEL_KEYS,
  botDefaultsHref,
  botDefaultsSectionDomId,
  findBotDefaultsSection,
  parseBotDefaultsTab,
  type BotDefaultsTab,
} from '../src/dashboard/web/bot-defaults.js';
import { AutoStartControls, BotAgentSection, BotDefaultsTabs, OncallImprovementSection, OwnerGroupFollowControls, readBotDefaultsDeepLink, resolveBotDefaultsTarget } from '../src/dashboard/web/bot-defaults-page.js';
import { TraceSettings } from '../src/dashboard/web/oncall-traces.js';
import { botProfileCapabilities, botProfileTabs } from '../src/dashboard/web/providers/profile.js';
import { dashboardRoutes, findDashboardRoute } from '../src/dashboard/web/dashboard-routes.js';
import { INSIGHT_TABS } from '../src/dashboard/web/insight-tabs.js';
import { NAV_ITEMS, NAV_SUBPAGES, PALETTE_UNINDEXED_ROUTES, type NavItem } from '../src/dashboard/web/nav-items.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { REPLY_FOOTER_KEYS } from '../src/services/reply-footer.js';
import { STREAMING_CARD_BUTTON_IDS } from '../src/im/lark/streaming-card-buttons.js';
import { knownBots, loadNameMaps, t, ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const zh = createDashboardTranslator('zh');
const en = createDashboardTranslator('en');

const navLabel = (item: NavItem): string => (item.labelKey ? t(item.labelKey) : item.label ?? item.id);

function navPage(id: string): PalettePageEntry {
  const item = NAV_ITEMS.find(entry => entry.id === id)!;
  return { id: item.id, href: item.href, label: navLabel(item), labelKey: item.labelKey, aliases: item.aliases };
}

/** 与壳层 paletteNavPages() 同样的组装：子页面挂在父页面下。 */
function subPages(): PalettePageEntry[] {
  return NAV_SUBPAGES.map(sub => {
    const parent = NAV_ITEMS.find(item => item.id === sub.parentId)!;
    return { id: sub.id, href: sub.href, label: t(sub.labelKey), labelKey: sub.labelKey, aliases: sub.aliases, parent: { label: navLabel(parent), labelKey: parent.labelKey } };
  });
}

function topItem(items: PaletteItem[], query: string): PaletteItem | undefined {
  const row = searchPalette({ items, query, scope: 'all' }).rows[0];
  return row?.type === 'item' ? row.item : undefined;
}

// 反向扫描读取的区块组件源码：配置项行写在这些组件里。
const BOT_CONFIG_SOURCE_FILES = [
  'bot-defaults-page.tsx', 'mermaid-settings.tsx', 'blocked-users-editor.tsx', 'session-env-editor.tsx', 'prompt-cache-editor.tsx',
  'provider-recovery-editor.tsx', 'execution-concurrency-editor.tsx',
  'traex-auto-model-editor.tsx', 'quiet-preset-section.tsx',
  'group-chat-policy-bot-section.tsx',
  'native-owner-send-bot-section.tsx',
  'reply-cost-settings.tsx',
  'wecom-bot-defaults-card.tsx', 'bot-profile-ui.tsx',
];

/**
 * 共享区块里按平台切换的文案写成 `tr(copy.<槽位>)`，键在 providers/ 的文案表里（数据，不是源码）。
 * 扫描前按真实文案表展开成下面扫描规则认得的平台分支：飞书那一支是 ⌘K 登记的键，企业微信的键
 * 与之不同时作为变体出现，照旧要在 PROVIDER_LABEL_VARIANTS / PROVIDER_HEADING_VARIANTS 里逐条登记。
 */
function resolveProviderCopy(source: string): string {
  const lark = providerDescriptor('lark').copy;
  const wecom = providerDescriptor('wecom').copy;
  return source.replace(/\btr\(copy\.(\w+)\)/g, (whole, slot: string) => {
    const larkKey = lark[slot as keyof ProviderCopy];
    const wecomKey = wecom[slot as keyof ProviderCopy];
    if (!larkKey || !wecomKey) return `(unknown copy slot) ${whole}`;
    return larkKey === wecomKey ? `tr('${larkKey}')` : `provider === 'wecom' ? tr('${wecomKey}') : tr('${larkKey}')`;
  });
}

function readBotConfigSource(file: string): string {
  return resolveProviderCopy(readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8'));
}

function readBotConfigSources(): string {
  return BOT_CONFIG_SOURCE_FILES.map(readBotConfigSource).join('\n');
}

type OpeningTag = { start: number; end: number; body: string; selfClosing: boolean };

function isTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || /[\s/>]/.test(ch);
}

/** 每个 `<tagName ...>` 开标签；按花括号深度和字符串边界找结尾，`{v => v > 0}` 里的 `>` 不会把标签提前截断。 */
function openingTags(source: string, tagName: string): OpeningTag[] {
  const tags: OpeningTag[] = [];
  const tagStart = `<${tagName}`;
  let pos = 0;
  while (pos < source.length) {
    const idx = source.indexOf(tagStart, pos);
    if (idx === -1) break;
    if (!isTagBoundary(source[idx + tagStart.length])) {
      pos = idx + tagStart.length;
      continue;
    }
    let i = idx + tagStart.length;
    const bodyStart = i;
    let braceDepth = 0;
    let inString: string | null = null;
    let closed = false;
    while (i < source.length) {
      const ch = source[i]!;
      if (inString !== null) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === inString) inString = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        inString = ch;
        i++;
        continue;
      }
      if (ch === '{') {
        braceDepth++;
        i++;
        continue;
      }
      if (ch === '}') {
        if (braceDepth > 0) braceDepth--;
        i++;
        continue;
      }
      if (ch === '>' && braceDepth === 0) {
        const body = source.slice(bodyStart, i);
        tags.push({ start: idx, end: i + 1, body, selfClosing: body.trimEnd().endsWith('/') });
        closed = true;
        break;
      }
      i++;
    }
    if (!closed) break;
    pos = i + 1;
  }
  return tags;
}

/** 每个非自闭合 `<tagName>` 元素的子节点源码，到与之配对的 `</tagName>` 为止（同名嵌套计深度）。 */
function elementChildren(source: string, tagName: string): string[] {
  const children: string[] = [];
  const open = `<${tagName}`;
  const close = `</${tagName}>`;
  for (const tag of openingTags(source, tagName)) {
    if (tag.selfClosing) continue;
    let depth = 1;
    let i = tag.end;
    while (depth > 0) {
      const nextClose = source.indexOf(close, i);
      if (nextClose === -1) break;
      let nextOpen = source.indexOf(open, i);
      while (nextOpen !== -1 && nextOpen < nextClose && !isTagBoundary(source[nextOpen + open.length])) {
        nextOpen = source.indexOf(open, nextOpen + 1);
      }
      if (nextOpen !== -1 && nextOpen < nextClose) {
        if (!openingTags(source.slice(nextOpen), tagName)[0]?.selfClosing) depth++;
        i = nextOpen + open.length;
        continue;
      }
      depth--;
      if (depth === 0) children.push(source.slice(tag.end, nextClose));
      i = nextClose + close.length;
    }
  }
  return children;
}

/** 只留元素自己的文本子节点：嵌套元素连同属性和内容一起去掉。 */
function directText(children: string): string {
  let text = '';
  let i = 0;
  while (i < children.length) {
    const match = /<([A-Za-z][\w.]*)/.exec(children.slice(i));
    if (!match) {
      text += children.slice(i);
      break;
    }
    const at = i + match.index;
    text += children.slice(i, at);
    const name = match[1]!;
    const rest = children.slice(at);
    const tag = openingTags(rest, name)[0];
    if (!tag || tag.start !== 0) {
      text += match[0];
      i = at + match[0].length;
      continue;
    }
    if (tag.selfClosing) {
      i = at + tag.end;
      continue;
    }
    const inner = elementChildren(rest, name)[0];
    i = inner === undefined ? at + tag.end : at + tag.end + inner.length + `</${name}>`.length;
  }
  return text;
}

/** JSX 文本里的 `{tr('key')}` 与三元 `{tr(cond ? 'a' : 'b')}`。 */
function trTextKeys(text: string): string[] {
  const keys: string[] = [];
  for (const m of text.matchAll(/\{\s*tr\(\s*'([^']+)'\s*\)\s*\}/g)) keys.push(m[1]!);
  for (const m of text.matchAll(/\{\s*tr\([^?(){}]+\?\s*'([^']+)'\s*:\s*'([^']+)'\s*\)\s*\}/g)) keys.push(m[1]!, m[2]!);
  return keys;
}

/**
 * 区块组件里以「可见标签」写出的全部 tr() 键，按写法而非按键名找：
 * 1. `<FieldTitle>` / 共享 `<BotFieldTitle>` 的直接文本子节点（含跨行写法）；
 * 2. 选项组的 `groupName={tr(...)}`；
 * 3. `<ToggleRow>` 的 `title`（字面量与三元两支）；
 * 4. `<label>` 自己的直接文本，以及其内 `<span>` / `<strong>` / `<small>` 的直接文本子节点
 *    （`<label htmlFor>{tr()}</label><input/>`、裸复选框、输入框行）；
 * 5. 紧挨 `<DropdownField>` 的 `<span>` 标题（下拉框没有 `<label>`，标题就是它前面那个 span）；
 * 6. 按常量列表展开的键（REPLY_FOOTER_KEYS / STREAMING_CARD_BUTTON_IDS）与一键静默预设的小标题；
 * 7. `<h4 className="bd-subsection-title">` 小组标题的直接文本（深链也能定位到 h4）。
 * 已知缺口（不静默跳过，登记在此）：常量数组里的 `tr(option.labelKey)`（如
 * OWNER_REMINDER_STATE_OPTIONS 的 6 个同区块同义勾选项，登记会给 ⌘K 增同义噪音）——
 * 后续要收时需要新增加常量展开规则；
 * 以及 `<button>{tr()}</button>` 可展开控件（如 autoStartExcludedChats）——需新增 button 标签扫描；
 * 同区块同译文去重（riffModel 与 agentModel 的 zh 译文都是「模型」，条目被
 * buildBotDefaultsSectionItems 的 seen 去重丢掉，⌘K 搜不到）——属条目生成侧，另行跟进。
 * 只认 tr() 键：硬编码中文的标题（「高级 JSON」「每聊天覆盖」，英文界面也显示中文）读不到，是已知缺口，另行跟进。
 */
function renderedBotConfigLabelKeys(sources: string): Set<string> {
  const keys = new Set<string>();
  const add = (found: Iterable<string>) => { for (const key of found) keys.add(key); };
  for (const name of ['FieldTitle', 'BotFieldTitle']) {
    for (const children of elementChildren(sources, name)) add(trTextKeys(directText(children)));
  }
  add([...sources.matchAll(/\bgroupName=\{tr\('([^']+)'\)\}/g)].map(m => m[1]!));
  for (const tag of openingTags(sources, 'ToggleRow')) {
    const literal = /\btitle=\{tr\('([^']+)'\)\}/.exec(tag.body);
    if (literal) add([literal[1]!]);
    const ternary = /\btitle=\{tr\([^?(){}]+\?\s*'([^']+)'\s*:\s*'([^']+)'\)\}/.exec(tag.body);
    if (ternary) add([ternary[1]!, ternary[2]!]);
    // Provider-specific literal labels can share a visible title with a translated branch.
    const conditionalTitle = /\btitle=\{([^{}]*\?[^{}]*)\}/.exec(tag.body);
    if (conditionalTitle) add([...conditionalTitle[1]!.matchAll(/\btr\('([^']+)'\)/g)].map(match => match[1]!));
  }
  for (const label of elementChildren(sources, 'label')) {
    // label 自己的直接文本（嵌套元素的文本会被 directText 剥掉，不和下面的子元素重复计数）。
    add(trTextKeys(directText(label)));
    for (const tagName of ['span', 'strong', 'small']) {
      for (const children of elementChildren(label, tagName)) add(trTextKeys(directText(children)));
    }
  }
  add([...sources.matchAll(/<span>\{tr\('([^']+)'\)\}<\/span>\s*<DropdownField\b/g)].map(m => m[1]!));
  // Radio cards are real controls rather than <label> rows. Index only the
  // visible option name; the short explanatory text is not a separate setting.
  for (const button of openingTags(sources, 'button')) {
    if (!/\brole=["']radio["']/.test(button.body)) continue;
    const body = sources.slice(button.start);
    for (const tag of openingTags(body, 'span')) {
      if (!/\bbd-mode-opt-name\b/.test(tag.body)) continue;
      const children = elementChildren(body.slice(tag.start), 'span')[0];
      if (children !== undefined) add([...children.matchAll(/\btr\('([^']+)'\)/g)].map(match => match[1]!));
    }
  }
  if (openingTags(sources, 'ToggleRow').some(tag => /\btitle=\{/.test(tag.body) && tag.body.includes('tr(`botDefaults.${key}`)'))) add(REPLY_FOOTER_KEYS.map(key => `botDefaults.${key}`));
  if (sources.includes('tr(`botDefaults.streamingButton.${id}`)')) {
    add(STREAMING_CARD_BUTTON_IDS.map(id => `botDefaults.streamingButton.${id}`));
  }
  add([...sources.matchAll(/<h4 className="bd-card-setting-heading">\{tr\('(quietPreset\.[^']+)'\)\}<\/h4>/g)].map(m => m[1]!));
  for (const tag of openingTags(sources, 'h4')) {
    if (!/\bclassName=["']bd-subsection-title["']/.test(tag.body)) continue;
    const children = elementChildren(sources.slice(tag.start), 'h4')[0];
    if (children !== undefined) add(trTextKeys(directText(children)));
  }
  return keys;
}

function renderedOncallLabels(): Set<string> {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    const bot = { larkAppId: 'cli_palette', ownerGroupFollow: { includeRules: [{ field: 'name', op: 'contains', pattern: 'sample' } as const] } };
    renderer = TestRenderer.create(createElement('div', null,
      createElement(TraceSettings, {
        bot: { ...bot, defaultOncall: { enabled: false, traceDir: '/traces', traceGroupNameRegexEnabled: true, traceGroupNameRegex: 'incident' } },
        saved: vi.fn(),
      }),
      createElement(OwnerGroupFollowControls, { bot, patchBot: () => {}, flat: true }),
      createElement(AutoStartControls, { bot, putCardPref: async () => ({ ok: true, status: 200, body: {} }), flat: true }),
      createElement(OncallImprovementSection, {
        active: false, patchBot: () => {}, bot: {
          ...bot, defaultOncall: { enabled: true, workingDir: '/workspace', since: 0 },
          oncallSelfImprovement: { enabled: true, time: '18:00', timezone: 'Asia/Shanghai', teamRole: true,
            playbookSkillName: 'oncall-playbook', skillPaths: [],
            analyzer: { kind: 'openai-compatible', endpoint: 'https://example.test/v1', model: 'fixture' } },
        },
      }),
    ));
  });
  const labels = new Set(renderer.root.findAll(node => typeof node.type === 'string').flatMap(node => [
    ...node.children.filter(child => typeof child === 'string'), node.props['aria-label'], node.props.placeholder,
  ].filter((label): label is string => typeof label === 'string')));
  act(() => renderer.unmount());
  return labels;
}

// 反向扫描会读到、但不是配置项的标签。逐条写明理由；不在这里的键一律要登记进 BOT_DEFAULTS_SECTIONS。
const NOT_CONFIG_LABELS: ReadonlyMap<string, string> = new Map([
  ['botDefaults.stewardModeAppend', '「管家指引」单选组的选项；组本身只有 aria-label，搜索落到已登记的 botDefaults.stewardGuide 那一行'],
  ['botDefaults.stewardModeReplace', '同上，「管家指引」单选组的另一个选项'],
  ['sessionEnv.keyLabel', '新增/去掉环境变量弹窗里的表单字段名，只在弹窗打开时出现，页面上没有可定位的行'],
  ['sessionEnv.valueLabel', '同上，环境变量弹窗里的值字段名'],
  ['botDefaults.autoStartExcludedChatsHelp', '排除群文本框上方的说明文案，不是配置项；其入口 autoStartExcludedChats 是可展开 <button>，扫描器不识别 button 标签，登记需新增扫描规则，另行跟进'],
  ['botDefaults.autoWorktreeNotifyHelp', '自动 worktree 提示开关下方的说明文案与 FieldTitle 帮助气泡，不是独立配置项；设置行标签 botDefaults.autoWorktreeNotify 已登记进 working-dir 区块 fieldKeys'],
  ['botDefaults.autoWorktreeNotifyInherited', 'Agent 工作区模板未显式设置提示偏好时的「保留各 Bot 当前偏好」状态说明，不是配置项；显式设置时落到已登记的 botDefaults.autoWorktreeNotify'],
  ['botDefaults.quotaFallbackKinds', '额度回退条件的小组标题；各条件行已经登记，标题不另增同义搜索项'],
  ['botDefaults.ownerReminderStates', '主人提醒状态的小组标题；搜索落到已登记的主人提醒配置行'],
  ['botDefaults.oncallImproveCurrentBotCliHelp', '当前 Bot CLI 选项的资格说明；搜索入口是已登记的分析器区块'],
  ['botDefaults.oncallImproveUseFollow', '自我改进筛选模式下的复用开关；搜索入口是已登记的扫描范围'],
  ['botDefaults.mermaidDistinct', 'Mermaid 图表上限输入下方的计数说明，不是独立配置项；输入行标签 botDefaults.mermaidCount 已登记'],
  ['botDefaults.mermaidTotal', 'Mermaid 超时输入下方的范围说明，不是独立配置项；输入行标签 botDefaults.mermaidSeconds 已登记'],
  ['botDefaults.mermaidZero', 'Mermaid 缓存输入下方的取值说明，不是独立配置项；输入行标签 botDefaults.mermaidHours 已登记'],
  ['botDefaults.mermaidFullWidth', 'Mermaid 图片宽度下方的全宽说明，输入行标签 botDefaults.mermaidWidth 已登记'],
  ['botDefaults.turnModel', '本轮费用自定义价格编辑器（仅本机 owner、折叠详情内）的模型名输入标签；搜索入口是已登记的 botDefaults.replyFooterCost，价格字段名由动态拼接生成不进扫描'],
]);

const BOT_CONFIG_KEY_NAMESPACES = ['botDefaults.', 'sessionEnv.', 'quietPreset.', 'promptCache.', 'providerRecovery.', 'executionConcurrency.', 'roles.', 'blocked.'];

/**
 * 企业微信分支换掉的可见标签 → ⌘K 落到同一行 / 同一格子所用的已登记键。
 * 区块组件由飞书与企业微信共用，少数标签按平台换文案；⌘K 索引目前只登记飞书文案，企业微信
 * 的索引留给后续的 provider 能力表。这里逐条登记：扫描到没登记的企业微信标签、登记了却不再
 * 渲染、或者指向未登记键的条目，都会让用例变红。
 */
const PROVIDER_LABEL_VARIANTS: ReadonlyMap<string, string> = new Map([
  ['botDefaults.wecom.autoStreaming', 'botDefaults.autoStreaming'],
  ['botDefaults.wecom.commandTriggerEnabled', 'botDefaults.commandTriggerEnabled'],
  ['botDefaults.wecom.allowedUsersLabel', 'blocked.sectionTitle'],
  ['botDefaults.wecom.blockedUsersLabel', 'blocked.sectionTitle'],
  ['botDefaults.wecom.groupModeLabel', 'botDefaults.groupRegular'],
]);

/**
 * 同上，区块标题的企业微信变体 → 它替换的已登记标题。两种写法都算：共用区块里的
 * `provider === 'wecom' ? tr(变体) : tr(飞书键)`，以及只在企业微信卡里出现、挂在已登记格子下的专属区块标题。
 */
const PROVIDER_HEADING_VARIANTS: ReadonlyMap<string, string> = new Map([
  ['botDefaults.wecom.commandTriggerTitle', 'botDefaults.sectionCommandTrigger'],
  ['botDefaults.wecom.accessTitle', 'blocked.sectionTitle'],
]);

/** 写成 `provider === 'wecom' ? tr('变体') : tr('飞书键')` 的平台分支。 */
const PROVIDER_BRANCH = /provider\s*===\s*'wecom'\s*\?\s*tr\('([^']+)'\)\s*:\s*tr\('([^']+)'\)/;
const CJK_LITERAL = /(['"`])[^'"`]*[\u4e00-\u9fff][^'"`]*\1/;

/** 取顶层组件函数的源码（到下一个顶层声明为止），与它在文件里的先后位置无关。 */
function componentSource(page: string, name: string): string {
  const start = page.indexOf(`\nexport function ${name}(`);
  if (start < 0) return '';
  const rest = page.slice(start + 1);
  const next = /\n(?:export\s+)?(?:async\s+)?(?:function|const|let|type|interface|class)\s/.exec(rest.slice(1));
  return next ? rest.slice(0, next.index + 1) : rest;
}

/** 某个位置所在的、尚未闭合的 `<section>` 开标签；不在任何 section 里时返回 undefined。 */
function enclosingSection(source: string, at: number): { body: string } | undefined {
  const before = source.slice(0, at);
  const opens = openingTags(before, 'section').filter(tag => !tag.selfClosing);
  const closes = [...before.matchAll(/<\/section>/g)].map(match => match.index!);
  const events = [
    ...opens.map(tag => ({ at: tag.start, open: tag as { body: string } | null })),
    ...closes.map(index => ({ at: index, open: null })),
  ].sort((a, b) => a.at - b.at);
  const stack: Array<{ body: string }> = [];
  for (const event of events) {
    if (event.open) stack.push(event.open);
    else stack.pop();
  }
  return stack.at(-1);
}

describe('⌘K index coverage', () => {
  it('every dashboard route is in the sidebar or NAV_SUBPAGES, or excluded on purpose with a reason', () => {
    const indexedHrefs = [...NAV_ITEMS.map(item => item.href), ...NAV_SUBPAGES.map(sub => sub.href)];
    const uncovered = dashboardRoutes
      .filter(route => !indexedHrefs.some(href => findDashboardRoute(href)?.id === route.id))
      .filter(route => !(route.id in PALETTE_UNINDEXED_ROUTES))
      .map(route => route.id);
    expect(uncovered, `routes missing from the ⌘K index: ${uncovered.join(', ')}`).toEqual([]);
    // 排除名单不能留着已经不存在的路由。
    const stale = Object.keys(PALETTE_UNINDEXED_ROUTES).filter(id => !dashboardRoutes.some(route => route.id === id));
    expect(stale).toEqual([]);
  });

  it('every sub-page lands on a real route under an existing sidebar item, and is translated in both locales', () => {
    for (const sub of NAV_SUBPAGES) {
      expect(findDashboardRoute(sub.href), sub.href).toBeDefined();
      expect(NAV_ITEMS.some(item => item.id === sub.parentId), sub.parentId).toBe(true);
      expect(zh(sub.labelKey), sub.labelKey).not.toBe(sub.labelKey);
      expect(en(sub.labelKey), sub.labelKey).not.toBe(sub.labelKey);
    }
  });

  it('indexes every Insights tab (overview is the page itself)', () => {
    for (const tab of INSIGHT_TABS.filter(entry => entry.key !== 'overview')) {
      expect(NAV_SUBPAGES.some(sub => sub.href === `#/insights?tab=${tab.key}`), tab.key).toBe(true);
    }
  });

  it('indexes every Bot config category, with the same labels the page renders', () => {
    const items = buildBotDefaultsTabItems();
    expect(items.map(item => item.primary.href)).toEqual(botProfileTabs(botProfileCapabilities('lark')).map(tab => botDefaultsHref({ tab })));
    expect(items.some(item => item.key === 'setting:bot-defaults:memory')).toBe(false);
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(createElement(BotDefaultsTabs, { active: 'common', onChange: () => {} })); });
    const tabNodes = renderer.root.findAll(node => node.type === 'button' && node.props.role === 'tab');
    // tablist 只承载纯页内配置分类，顺序与登记表一致；Oncall 不再是 role="tab"。
    expect(tabNodes.map(node => node.props.id)).toEqual(BOT_DEFAULTS_CONFIG_TABS.map(tab => `bd-tab-${tab}`));
    const rendered = tabNodes.map(node => node.children.join(''));
    const configItems = items.filter(item => !item.primary.href.includes('tab=oncall'));
    expect(configItems.map(item => item.title)).toEqual(rendered.map(label => expect.stringContaining(label)));
    // Oncall 仍在 ⌘K 索引里（沿用 tabOncall 文案键），导航入口则用独立的「Oncall 值班」文案。
    const oncallItem = items.find(item => item.primary.href.includes('tab=oncall'));
    expect(oncallItem).toBeDefined();
    expect(oncallItem!.title).toContain(t(BOT_DEFAULTS_TAB_LABEL_KEYS.oncall));
    const entryLabel = renderer.root.findByProps({ className: 'bd-oncall-entry-label' });
    expect(entryLabel.children.join('')).toBe(t('botDefaults.oncallEntry'));
    expect(renderer.root.findByProps({ id: 'bd-tab-oncall' }).props.role).toBeUndefined();
    act(() => renderer.unmount());
    for (const tab of BOT_DEFAULTS_TABS) {
      expect(en(BOT_DEFAULTS_TAB_LABEL_KEYS[tab])).not.toBe(BOT_DEFAULTS_TAB_LABEL_KEYS[tab]);
    }
    expect(en('botDefaults.oncallEntryOpen')).not.toBe('botDefaults.oncallEntryOpen');
  });

  // 源码结构护栏(K4)：设置页的区块是 SettingsBody 内部的 JSX（组件不导出、依赖整套设置数据），
  // import 不出来，只能读文本反查；守的是「设置页新加区块却没进 ⌘K 索引 / 没给深链可用的 id」。
  it('every settings block has an id and is in the ⌘K settings index', () => {
    const source = readFileSync(new URL('../src/dashboard/web/settings-page.tsx', import.meta.url), 'utf8');
    const blocks = [...source.matchAll(/<SettingsBlock\b([\s\S]*?)\btitle=/g)].map(match => match[1]!);
    expect(blocks.length).toBeGreaterThan(10);
    const ids = blocks.map(attrs => /\bid="([^"]+)"/.exec(attrs)?.[1] ?? null);
    expect(ids.filter(id => id === null), 'SettingsBlock without an id').toEqual([]);
    const indexed = new Set(SETTINGS_SECTIONS.map(entry => entry.id));
    expect(ids.filter(id => !indexed.has(id!)), 'settings blocks missing from the index').toEqual([]);
  });

  const botDefaultsPageSource = () => readFileSync(new URL('../src/dashboard/web/bot-defaults-page.tsx', import.meta.url), 'utf8');
  // 企业微信资料卡在自己的文件里，复用飞书卡的区块组件（由 bot-defaults-page 经 props 交给它）。
  const wecomCardSource = () => readFileSync(new URL('../src/dashboard/web/wecom-bot-defaults-card.tsx', import.meta.url), 'utf8');

  // 源码结构护栏(K4)：分类网格是 BotDefaultsEditor 内部的 JSX（依赖整套 bot 数据与接口），渲染不出来，
  // 只能读文本反查；守的是「某个分类里新加了格子却没登记进 BOT_DEFAULTS_SECTIONS / 没挂深链落点 id」。
  it('every tile in the Bot config category panels carries a registered section id of that category', () => {
    const page = botDefaultsPageSource();
    const registeredByTab = new Map(BOT_DEFAULTS_TABS.map(tab => [tab, new Set(
      BOT_DEFAULTS_SECTIONS.filter(section => section.tab === tab && !section.tile).map(section => section.id),
    )]));
    /** 一张资料卡五个分类面板里的格子；只读的运行状态格不进设置索引，但里面不能有可编辑控件。 */
    const panelTiles = (source: string, card: string, tabs: readonly BotDefaultsTab[], panelStart: (tab: BotDefaultsTab) => string) => {
      const starts = tabs.map(tab => ({ tab, at: source.indexOf(panelStart(tab)) }));
      expect(starts.every(entry => entry.at > 0), card).toBe(true);
      return starts.map(({ tab, at }, index) => {
        const end = starts[index + 1]?.at ?? source.indexOf('</BotProfileLayout>', at);
        const panel = source.slice(at, end);
        for (const tag of openingTags(panel, 'section').filter(tag => /\bdata-runtime-status\b/.test(tag.body))) {
          const children = elementChildren(panel.slice(tag.start), 'section')[0] ?? '';
          expect(openingTags(children, 'BotRuntimeStatus'), `${card}/${tab}`).toHaveLength(1);
          for (const control of ['input', 'select', 'textarea', 'FieldTitle', 'BotFieldTitle', 'ToggleRow', 'DropdownField', 'ModelPickerField']) {
            expect(openingTags(children, control), `${card}/${tab}: read-only status contains ${control}`).toHaveLength(0);
          }
        }
        const tiles = openingTags(panel, 'section')
          .filter(tag => /className="bd-tile(?:[ "])/.test(tag.body) && !/\bdata-runtime-status\b/.test(tag.body))
          .map(tag => ({
            id: /botDefaultsSectionDomId\('([^']+)'\)/.exec(tag.body)?.[1] ?? '(no id)',
            providerOnly: /\bdata-provider-only="wecom"/.test(tag.body),
          }));
        return { tab, tiles };
      });
    };

    // 飞书资料卡：格子与各平台共用的登记一一对应（缺登记、缺落点 id、登记了却没有格子都红），且不允许
    // 平台专属格子（data-provider-only，或登记表里标了 provider 的区块）。
    // 面板已改为 LazyTabPanel 懒挂载（id 传给组件，运行时仍渲染为 bd-panel-<tab>），按组件开头定位。
    const larkPanels = panelTiles(componentSource(page, 'BotDefaultsCard'), 'BotDefaultsCard', botProfileTabs(botProfileCapabilities('lark')),
      tab => `<LazyTabPanel id="${tab}"`);
    const tiles: string[] = [];
    for (const { tab, tiles: found } of larkPanels) {
      if (registeredByTab.get(tab)!.size > 0) expect(found.length, tab).toBeGreaterThan(0);
      expect(found.filter(tile => tile.providerOnly).map(tile => tile.id), `BotDefaultsCard/${tab}: provider-only tile`).toEqual([]);
      tiles.push(...found.map(tile => `${tab}:${tile.id}`));
    }
    const registered = BOT_DEFAULTS_SECTIONS.filter(section => !section.tile && !section.provider)
      .map(section => `${section.tab}:${section.id}`);
    expect([...tiles].sort()).toEqual([...registered].sort());

    // 企业微信资料卡复用同一套区块：它自己挂的格子都得带同分类里已登记的区块 id。企业微信专属格子
    // （WecomNativeTiles 按分类挂出、登记表里标了 provider: 'wecom'）的 id 是按分类拼出来的，读文本看不到；
    // 它们的落点与 ⌘K 条目由 dashboard-bot-config-palette-landing 渲染真实卡片逐项校验。
    for (const { tab, tiles: found } of panelTiles(componentSource(wecomCardSource(), 'WecomBotDefaultsCard'), 'WecomBotDefaultsCard',
      botProfileTabs(botProfileCapabilities('wecom')), tab => `id="bd-panel-${tab}"`)) {
      const registeredHere = registeredByTab.get(tab)!;
      const misplaced = found.filter(tile => !registeredHere.has(tile.id));
      expect(misplaced.map(tile => tile.id), `WecomBotDefaultsCard/${tab}`).toEqual([]);
    }

    // 合放在别的格子里的区块：那个格子得存在、同分类，而且自己不是合放的。
    for (const section of BOT_DEFAULTS_SECTIONS.filter(entry => entry.tile)) {
      const host = findBotDefaultsSection(section.tile);
      expect(host?.tab, section.id).toBe(section.tab);
      expect(host?.tile, section.id).toBeUndefined();
    }
    expect(new Set(BOT_DEFAULTS_SECTIONS.map(section => section.id)).size).toBe(BOT_DEFAULTS_SECTIONS.length);
  });

  // 源码结构护栏(K4)：区块标题写在各区块组件内部，组件依赖整套 bot 数据渲染不出来，只能读文本反查；
  // 守的是「新加区块组件却没登记」以及「区块标题写死中文、英文界面搜不到」。
  it('every Bot config section heading uses a translation key that is in the section index', () => {
    const titleKeys = new Set(BOT_DEFAULTS_SECTIONS.map(section => section.titleKey));
    const headings: string[] = [];
    // 标题可能写在随区块拆分出的组件里（oncall-traces）；h3 上的 data-oc-section
    // 等导航属性不影响“这是区块标题”的判定。
    const headingFiles = ['bot-defaults-page.tsx', 'wecom-bot-defaults-card.tsx', 'blocked-users-editor.tsx', 'group-chat-policy-bot-section.tsx', 'native-owner-send-bot-section.tsx', 'bot-profile-ui.tsx', 'oncall-traces.tsx'];
    for (const file of headingFiles) {
      const source = readBotConfigSource(file);
      // 区块标题是带 bd-section-title class 的 <h3>，或不带 class/id 的裸 <h3>（含
      // oncall-improve-title 特例）；弹窗/阅读器里带其它 id/class 或动态标题的 h3 不算。
      headings.push(...[...source.matchAll(/<h3\b([^>]*)>([\s\S]*?)<\/h3>/g)]
        .filter(match => {
          const attrs = match[1] ?? '';
          const body = match[2]!;
          const isSectionTitle = /className="bd-section-title"/.test(attrs)
            || /^\s*$/.test(attrs)
            || /\bid="oncall-improve-title"/.test(attrs);
          if (!isSectionTitle) return false;
          if (file === 'bot-profile-ui.tsx' && body === '{props.title}') return false;
          // Trace 阅读器的动态会话标题，不是设置区块标题。
          if (file === 'oncall-traces.tsx' && body.trim() === '{title}') return false;
          return true;
        })
        .map(match => match[2]!));
      for (const tag of openingTags(source, 'BotSettingSection')) {
        // 只读运行状态格（不进设置索引）里的标题豁免；判断的是真正包住它的那个 section。
        if (/\bdata-runtime-status\b/.test(enclosingSection(source, tag.start)?.body ?? '')) continue;
        const title = /\btitle=(\{tr\('[^']+'\)\}|"[^"]*")/.exec(tag.body)?.[1];
        headings.push(title ?? `(unrecognized title) ${tag.body}`);
      }
    }
    // 平台专属区块的标题写在它们自己的组件里（企业微信的 wecom-native-*），不在扫描范围内，由渲染落点测试校验。
    expect(headings.length).toBeGreaterThanOrEqual(BOT_DEFAULTS_SECTIONS.filter(section => !section.provider).length);
    const variants: Array<[string, string]> = [];
    const keys = headings.map(body => {
      const visible = body.replace(/help=\{[^}]*\}/g, '').replace(/help="[^"]*"/g, '');
      // 标题里不许有写死的中文（包括平台分支里的那一支）。
      if (CJK_LITERAL.test(visible) || /[\u4e00-\u9fff]/.test(visible.replace(/\{[^}]*\}/g, ''))) return `(literal) ${body.trim()}`;
      const branch = PROVIDER_BRANCH.exec(visible);
      if (branch) {
        variants.push([branch[1]!, branch[2]!]);
        return branch[2]!;
      }
      const key = /\btr\('([^']+)'\)/.exec(visible)?.[1];
      // 企业微信专属区块的标题：必须逐条登记，按它替换的已登记标题校验。
      const replaced = key ? PROVIDER_HEADING_VARIANTS.get(key) : undefined;
      if (key && replaced) {
        variants.push([key, replaced]);
        return replaced;
      }
      return key ?? `(literal) ${body.trim()}`;
    });
    // OncallWorkbench 自动化 tab 内部子面板的标题（filters/test/greeting/command/exclusions）。
    // 它们不是 BOT_DEFAULTS_SECTIONS 里的顶级设置区块（顶级的 follow/reply 仍用
    // botDefaults.oncallV2*Section 键），由工作台导航/落点测试覆盖；这里只要求译文存在。
    const WORKBENCH_PANE_HEADING_KEYS = new Set([
      'oncallBoard.filters', 'oncallBoard.test', 'oncallBoard.greeting',
      'oncallBoard.command', 'oncallBoard.exclusions',
    ]);
    expect(keys.filter(key => !titleKeys.has(key) && !WORKBENCH_PANE_HEADING_KEYS.has(key)), 'section headings missing from BOT_DEFAULTS_SECTIONS').toEqual([]);
    for (const key of WORKBENCH_PANE_HEADING_KEYS) {
      expect(zh(key), key).not.toBe(key);
      expect(en(key), key).not.toBe(key);
    }
    // 平台分支的标题：飞书那一支已在上面按登记表校验；企业微信那一支必须逐条登记、两种语言都有译文。
    expect(variants.sort(), 'provider heading variants').toEqual([...PROVIDER_HEADING_VARIANTS].sort());
    for (const [variant] of variants) {
      expect(zh(variant), variant).not.toBe(variant);
      expect(en(variant), variant).not.toBe(variant);
    }
  });

  // 源码结构护栏(K4)：配置项行在各区块组件内部渲染，组件依赖整套 bot 数据渲染不出来，只能读文本反查；
  // 守的是「登记的配置项键拼错 / 已删 / 不是看得见的标签」——那样落地时按文字找不到那一行。
  it('every indexed Bot config title and option exists in both locales and is rendered as a label', () => {
    const rendered = renderedBotConfigLabelKeys(readBotConfigSources());
    const oncallLabels = renderedOncallLabels();
    for (const section of BOT_DEFAULTS_SECTIONS) {
      for (const key of [section.titleKey, ...(section.fieldKeys ?? []), ...(section.legacyFieldKeys ?? [])]) {
        expect(zh(key), key).not.toBe(key);
        expect(en(key), key).not.toBe(key);
      }
      // 落地时按文字找这一行，所以它得是看得见的标签（写法见 renderedBotConfigLabelKeys）。平台专属区块的
      // 配置项不在扫描的源码里，由 dashboard-bot-config-palette-landing 渲染真实卡片逐项校验落点。
      if (section.provider) continue;
      for (const key of section.fieldKeys ?? []) {
        expect(rendered.has(key) || ((section.tab === 'oncall' || section.id === 'advanced-traces') && oncallLabels.has(t(key))), key).toBe(true);
      }
      for (const key of section.legacyFieldKeys ?? []) {
        // A legacy link is intentionally not a visible field. If the UI starts
        // rendering that label again it must move back to fieldKeys.
        expect(rendered.has(key), `${key} is visible again and must be a fieldKey`).toBe(false);
      }
    }
  });

  // 源码结构护栏(K4)：JSX 标签解析回归护栏；
  // 守的是「ToggleRow 属性中包含带有 => 箭头函数或大于号时，避免正则提前闭合导致 title 属性漏解析」。
  it('extracts ToggleRow title even when attributes before title contain arrow functions with >', () => {
    const fixture = '<ToggleRow onChange={v => { doSomething(v > 0); }} title={tr(\'botDefaults.arrowRegressionTestKey\')} />';
    expect([...renderedBotConfigLabelKeys(fixture)]).toEqual(['botDefaults.arrowRegressionTestKey']);
  });

  // 源码结构护栏(K4)：反向扫描按写法识别标签的回归护栏；
  // 守的是「跨行的 FieldTitle、label 里的 span、下拉框前的 span 都算标签，嵌套元素里的文字和属性里的 tr() 不算」。
  it('reads label text by JSX position, not by key name', () => {
    const fixture = [
      "<ToggleRow title={provider === 'wecom' ? tr('botDefaults.fixtureVariant') : tr('botDefaults.fixtureConditional')} help={tr('botDefaults.fixtureHiddenHelp')} />",
      '<FieldTitle help={tr(\'botDefaults.fixtureHelp\')}>',
      '  {tr(\'botDefaults.fixtureTitle\')}',
      '</FieldTitle>',
      '<BotFieldTitle help={tr(\'botDefaults.fixtureSharedHelp\')}>{tr(\'botDefaults.fixtureSharedTitle\')}</BotFieldTitle>',
      '<label><input type="checkbox" /><span>{tr(\'botDefaults.fixtureCheckbox\')}</span></label>',
      '<label><span><strong>{tr(\'botDefaults.fixtureLang\')}</strong><em>{tr(\'botDefaults.fixtureBadge\')}</em></span></label>',
      '<div className="bd-field"><span>{tr(\'botDefaults.fixtureDropdown\')}</span>',
      '  <DropdownField ariaLabel={tr(\'botDefaults.fixtureAria\')} /></div>',
      '<div><span>{tr(\'botDefaults.fixtureDescription\')}</span></div>',
      '<h4 className="bd-subsection-title" title={tr(\'botDefaults.fixtureTooltip\')}>',
      '  {tr(\'botDefaults.fixtureSubsection\')}',
      '  <em>{tr(\'botDefaults.fixtureNestedDescription\')}</em>',
      '</h4>',
      '<h4>{tr(\'botDefaults.fixtureOtherHeading\')}</h4>',
    ].join('\n');
    expect([...renderedBotConfigLabelKeys(fixture)].sort()).toEqual([
      'botDefaults.fixtureCheckbox', 'botDefaults.fixtureConditional', 'botDefaults.fixtureDropdown', 'botDefaults.fixtureLang',
      'botDefaults.fixtureSharedTitle', 'botDefaults.fixtureSubsection', 'botDefaults.fixtureTitle', 'botDefaults.fixtureVariant',
    ]);
  });

  it('reads visible radio option names without indexing their explanatory text', () => {
    const fixture = '<button role="radio"><span className="bd-mode-opt-name">{selected ? tr(\'botDefaults.fixtureVariant\') : tr(\'botDefaults.fixtureConditional\')}</span><span className="bd-mode-opt-short">{tr(\'botDefaults.fixtureHiddenHelp\')}</span></button>';
    expect([...renderedBotConfigLabelKeys(fixture)].sort()).toEqual(['botDefaults.fixtureConditional', 'botDefaults.fixtureVariant']);
  });

  // 源码结构护栏(K4)：配置项标签写在各区块组件内部，组件依赖整套 bot 数据渲染不出来，只能读文本反查；
  // 守的是「区块组件里新增了可见配置项或选项组标签，却忘记在 BOT_DEFAULTS_SECTIONS.fieldKeys 登记」——
  // 漏登记会导致新配置项在 ⌘K 里搜不到、也不能深链定位。
  it('every rendered Bot config label is indexed in BOT_DEFAULTS_SECTIONS fieldKeys or titleKey', () => {
    // 只校验全部区块的并集，不校验键登在了哪个区块：登错区块这里仍是绿的，深链会落到错的 tile 而找不到那一行。
    // 按区块渲染范围逐块校验另行跟进。
    const indexedKeys = new Set(BOT_DEFAULTS_SECTIONS.flatMap(section => [section.titleKey, ...(section.fieldKeys ?? []), ...(section.legacyFieldKeys ?? []), ...(section.aliasKeys ?? [])]));
    const rendered = [...renderedBotConfigLabelKeys(readBotConfigSources())]
      .filter(key => BOT_CONFIG_KEY_NAMESPACES.some(prefix => key.startsWith(prefix)));
    const unindexed = rendered.filter(key => !indexedKeys.has(key) && !NOT_CONFIG_LABELS.has(key) && !PROVIDER_LABEL_VARIANTS.has(key));
    expect(unindexed, 'rendered Bot config labels missing from BOT_DEFAULTS_SECTIONS').toEqual([]);
    // 名单只放扫描真读到、又确实没登记的键：过时或已登记的条目要删掉，不留静默豁免。
    const stale = [...NOT_CONFIG_LABELS.keys()].filter(key => !rendered.includes(key) || indexedKeys.has(key));
    expect(stale, 'NOT_CONFIG_LABELS entries that are no longer rendered, or are indexed after all').toEqual([]);
    // 企业微信变体同样不留静默豁免：必须真被渲染、自己没登记、指向的落点键已登记。
    const staleVariants = [...PROVIDER_LABEL_VARIANTS]
      .filter(([variant, target]) => !rendered.includes(variant) || indexedKeys.has(variant) || !indexedKeys.has(target))
      .map(([variant]) => variant);
    expect(staleVariants, 'PROVIDER_LABEL_VARIANTS entries that are stale or point at an unindexed key').toEqual([]);
  });

  // 源码结构护栏(K4)：平台分支写在区块组件的 JSX 属性与文本里，组件依赖整套 bot 数据渲染不出来，只能读文本反查；
  // 守的是「企业微信分支写死中文、英文界面显示中文、扫描器也读不到这个标签」——上面几条护栏都只认 tr() 键。
  it('no provider branch in the Bot config sections hardcodes visible text', () => {
    const offending = readBotConfigSources().split('\n')
      .filter(line => /provider\s*===\s*'wecom'/.test(line))
      .filter(line => /[?:]\s*\(?\s*(['"`])[^'"`]*[\u4e00-\u9fff]/.test(line))
      .map(line => line.trim().slice(0, 160));
    expect(offending).toEqual([]);
  });
});

describe('⌘K reaches the Bot config page, its categories and each bot', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const indexItems = (): PaletteItem[] => [
    ...buildPageItems(['bot-defaults', 'settings', 'agents', 'sessions'].map(navPage)),
    ...buildBotDefaultsTabItems(),
    ...buildBotItems([
      { larkAppId: 'cli_dev123', name: '开发助手' },
      { larkAppId: 'cli_unnamed9', name: 'cli_unnamed9' },
    ]),
    ...buildSessionItems([
      { sessionId: 's1', status: 'working', title: '修登录页', larkAppId: 'cli_dev123', botName: 'cli_dev123', lastMessageAt: Date.now() },
      { sessionId: 's2', status: 'idle', title: '整理文档', larkAppId: 'cli_dev123', botName: 'cli_dev123', lastMessageAt: Date.now() - 1_000 },
    ]),
  ];

  for (const locale of ['zh', 'en'] as const) {
    it.each([
      { cliId: 'dsh', field: 'botDefaults.agentTurnTimeout' },
      { cliId: 'minimax', field: 'botDefaults.minimaxTurnBudget' },
      { cliId: 'atomcode', field: 'botDefaults.minimaxTurnBudget' },
    ])(`finds the rendered $cliId budget field and preserves its deep link (${locale} UI)`, async ({ cliId, field }) => {
      vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
      vi.stubGlobal('document', { documentElement: {}, addEventListener: () => {}, removeEventListener: () => {} });
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        json: async () => ({ models: [], profiles: [] }),
      })));
      ui.setLocale(locale);
      let renderer: TestRenderer.ReactTestRenderer | undefined;
      try {
        await act(async () => {
          renderer = TestRenderer.create(createElement(BotAgentSection, {
            bot: { larkAppId: 'cli_budget_search', cliId, agentSelectionKey: cliId },
            sessionFallback: cliId,
            cliState: { options: [{ id: cliId, label: cliId }], ttadkModelDefault: '', ttadkModelSuggestions: [] },
            patchBot: () => {},
          }));
        });
        const label = renderer!.root.findByProps({ 'data-input': 'agentTurnTimeout' }).parent!
          .findByProps({ className: 'bd-field-title-text' }).children.join('');
        expect(label).toBe(createDashboardTranslator(locale)(field));
        const items = buildBotDefaultsSectionItems();
        const href = botDefaultsHref({ section: 'agent', field });
        for (const query of [label, zh(field), en(field)]) {
          expect(topItem(items, query)?.primary.href, query).toBe(href);
        }
        vi.stubGlobal('location', { hash: href });
        expect(readBotDefaultsDeepLink()).toEqual({ tab: 'common', section: findBotDefaultsSection('agent'), field });
      } finally {
        if (renderer) act(() => renderer!.unmount());
        ui.setLocale('zh');
      }
    });

    it(`finds the page, its categories and bots with ${locale} UI`, () => {
      vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
      vi.stubGlobal('document', { documentElement: {} });
      ui.setLocale(locale);
      try {
        const tr = createDashboardTranslator(locale);
        const items = indexItems();
        for (const query of ['Bot 配置', 'bot 配置', '机器人配置', 'Bot Config', 'bot settings']) {
          expect(topItem(items, query)?.key, query).toBe('page:bot-defaults');
        }
        // 搜「Bot 配置」时五个分类也在结果里。
        const settingRows = searchPalette({ items, query: tr('nav.botDefaults'), scope: 'setting' }).rows;
        expect(settingRows.filter(row => row.type === 'item' && row.item.key.startsWith('setting:bot-defaults:'))).toHaveLength(botProfileTabs(botProfileCapabilities('lark')).length);
        // 分类名直达那个分类。
        const security = topItem(items, tr('botDefaults.tabSecurity'));
        expect(security?.primary.href).toBe('#/bot-defaults?tab=security');
        // bot 名 / app id 直达那个 bot 的配置，排在带同一 app id 的会话前面。
        expect(topItem(items, '开发助手')?.primary.href).toBe('#/bot-defaults?bot=cli_dev123');
        expect(topItem(items, 'cli_dev123')?.primary.href).toBe('#/bot-defaults?bot=cli_dev123');
        expect(topItem(items, 'cli_unnamed9')?.primary.href).toBe('#/bot-defaults?bot=cli_unnamed9');
      } finally {
        ui.setLocale('zh');
      }
    });
  }

  it('lists registry bots that have no friendly name yet, under their app id', async () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        bots: [{ larkAppId: 'cli_named', botName: '有名字的 Bot' }, { larkAppId: 'cli_raw', botName: 'cli_raw' }],
        chats: [],
      }),
    })));
    await loadNameMaps();
    expect(knownBots()).toEqual(expect.arrayContaining([
      { larkAppId: 'cli_named', name: '有名字的 Bot' },
      { larkAppId: 'cli_raw', name: 'cli_raw' },
    ]));
  });

  describe('sub-pages, categories, sections and options do not push the main pages off the top', () => {
    const allItems = (): PaletteItem[] => [
      ...buildPageItems([...NAV_ITEMS.map(item => navPage(item.id)), ...subPages()]),
      ...buildBotDefaultsTabItems(),
      ...buildBotDefaultsSectionItems(),
      ...buildSettingItems(),
    ];
    const subPageKeys = new Set(NAV_SUBPAGES.map(sub => `page:${sub.id}`));
    const isSubItem = (key: string) => subPageKeys.has(key) || /^setting:bot-defaults(-section|-field)?:/.test(key);
    const shortLabelKeys = [
      ...NAV_SUBPAGES.map(sub => sub.labelKey),
      ...BOT_DEFAULTS_TABS.map(tab => BOT_DEFAULTS_TAB_LABEL_KEYS[tab]),
      ...BOT_DEFAULTS_SECTIONS.flatMap(section => [section.titleKey, ...(section.fieldKeys ?? [])]),
    ];
    const order = (items: PaletteItem[], query: string): string[] =>
      searchPalette({ items, query, scope: 'all' }).rows.flatMap(row => (row.type === 'item' ? [row.item.key] : []));
    const expectAheadOfSubItems = (items: PaletteItem[], query: string, pageId: string) => {
      const keys = order(items, query);
      const mine = keys.indexOf(`page:${pageId}`);
      expect(mine, `${query}: page:${pageId} missing`).toBeGreaterThanOrEqual(0);
      const firstSub = keys.findIndex(isSubItem);
      if (firstSub >= 0) expect(mine, `${query}: ${keys[firstSub]} ranks above page:${pageId}`).toBeLessThan(firstSub);
    };

    for (const locale of ['zh', 'en'] as const) {
      it(`keeps each main page ahead when searching its own id or name (${locale} UI)`, () => {
        vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
        vi.stubGlobal('document', { documentElement: {} });
        ui.setLocale(locale);
        try {
          const items = allItems();
          for (const item of NAV_ITEMS) {
            const names = item.labelKey ? [zh(item.labelKey), en(item.labelKey)] : [navLabel(item)];
            for (const query of [item.id, ...names, ...(item.aliases ?? [])]) expectAheadOfSubItems(items, query, item.id);
          }
          // 子页面 / 分类的短名恰好是某个主页面名字的开头（「会话」之于「会话控制」）时，主页面在前。
          let prefixPairs = 0;
          for (const short of shortLabelKeys.flatMap(key => [zh(key), en(key)])) {
            for (const item of NAV_ITEMS.filter(entry => entry.labelKey)) {
              if (![zh(item.labelKey!), en(item.labelKey!)].some(name => name.toLowerCase().startsWith(short.toLowerCase()))) continue;
              prefixPairs++;
              expectAheadOfSubItems(items, short, item.id);
            }
          }
          expect(prefixPairs).toBeGreaterThan(0);
          // 「设置」的首个页面是全局设置，不是经由别名命中的 Bot 配置。
          expect(order(items, '设置').find(key => key.startsWith('page:'))).toBe('page:settings');
        } finally {
          ui.setLocale('zh');
        }
      });
    }

    it('keeps a directly named main page ahead of same-named settings without hiding the workflow option', () => {
      vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
      vi.stubGlobal('document', { documentElement: {} });
      const workflowField = 'setting:bot-defaults-field:grant:botDefaults.workflowAutoApproveHumanGates';
      try {
        for (const locale of ['zh', 'en'] as const) {
          ui.setLocale(locale);
          const items = allItems();
          for (const query of ['工作流', 'Workflows', 'workflows']) {
            expect(order(items, query)[0], `${locale}: ${query}`).toBe('page:workflows');
          }
          for (const query of ['工作流', 'workflow']) {
            expect(order(items, query), `${locale}: ${query} must retain the setting`).toContain(workflowField);
          }
        }
      } finally {
        ui.setLocale('zh');
      }
    });
  });

  for (const locale of ['zh', 'en'] as const) {
    it(`finds Bot config sections and options, in either language (${locale} UI)`, () => {
      vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
      vi.stubGlobal('document', { documentElement: {} });
      ui.setLocale(locale);
      try {
        const tr = createDashboardTranslator(locale);
        const other = locale === 'zh' ? en : zh;
        const items = [...buildBotDefaultsTabItems(), ...buildBotDefaultsSectionItems(), ...buildSettingItems()];
        const topSetting = (query: string) => {
          const row = searchPalette({ items, query, scope: 'setting' }).rows[0];
          return row?.type === 'item' ? row.item : undefined;
        };
        // 「普通群」这类区块里的配置项：直达那一行，界面语言和另一种语言的叫法都行。
        const regularHref = botDefaultsHref({ section: 'session-mode', field: 'botDefaults.groupRegular' });
        expect(topSetting(tr('botDefaults.groupRegular'))?.primary.href).toBe(regularHref);
        expect(topSetting(other('botDefaults.groupRegular'))?.primary.href).toBe(regularHref);
        // 区块标题直达区块；合放在别的格子里的区块也有自己的条目。
        expect(topSetting(tr('botDefaults.sectionSessionMode'))?.primary.href).toBe(botDefaultsHref({ section: 'session-mode' }));
        expect(topSetting(tr('botDefaults.networkPolicy'))?.primary.href).toBe(botDefaultsHref({ section: 'network-policy' }));
        // 各平台共用的每个区块都有条目，标题带「Bot 配置 ›」（平台专属区块只在那个平台的部署里列出）。
        for (const section of BOT_DEFAULTS_SECTIONS.filter(entry => !entry.provider)) {
          const item = items.find(entry => entry.key === `setting:bot-defaults-section:${section.id}`);
          expect(item?.title, section.id).toBe(`${tr('nav.botDefaults')} › ${tr(section.titleKey)}`);
        }
      } finally {
        ui.setLocale('zh');
      }
    });
  }

  describe('with the full ⌘K item set', () => {
    // 面板里真实组装的条目：快捷操作、页面（含子页面）、Bot 配置的分类 / 区块 / 配置项、全局设置、bot。
    const fullItems = (): PaletteItem[] => [
      ...buildActionItems({ openCreateSession: () => {}, openCreateBot: () => {} }),
      ...buildSettingItems(),
      ...buildBotDefaultsTabItems(),
      ...buildBotDefaultsSectionItems(),
      ...buildBotItems([{ larkAppId: 'cli_dev123', name: '开发助手' }]),
      ...buildPageItems([...NAV_ITEMS.map(item => navPage(item.id)), ...subPages()]),
    ];
    const visible = (items: PaletteItem[], query: string, expanded?: ReadonlyMap<'setting', number>) =>
      searchPalette({ items, query, scope: 'all', expanded }).rows.flatMap(row => (row.type === 'item' ? [row.item] : []));

    for (const locale of ['zh', 'en'] as const) {
      it(`keeps the categories, and quick actions, ahead of the sections and options under them (${locale} UI)`, () => {
        vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
        vi.stubGlobal('document', { documentElement: {} });
        ui.setLocale(locale);
        try {
          const items = fullItems();
          const expandedSettings = new Map([['setting', 1]] as const);
          for (const alias of ['记忆', '长期记忆', 'memory', 'wiki']) {
            expect(visible(items, alias, expandedSettings).map(item => item.primary.href)).toContain(botDefaultsHref({ section: 'bot-memory' }));
          }
          // 搜页面名时，展开设置结果后，分类优先于区块和配置项。
          for (const query of [zh('nav.botDefaults'), en('nav.botDefaults')]) {
            const keys = visible(items, query, expandedSettings).map(item => item.key);
            expect(keys[0], query).toBe('page:bot-defaults');
            for (const tab of botProfileTabs(botProfileCapabilities('lark'))) expect(keys, `${query}: ${tab}`).toContain(`setting:bot-defaults:${tab}`);
          }
          // 搜分类名：排在最前的 Bot 配置条目是分类本身，不是它下面的区块。
          for (const tab of botProfileTabs(botProfileCapabilities('lark'))) {
            for (const query of [zh(BOT_DEFAULTS_TAB_LABEL_KEYS[tab]), en(BOT_DEFAULTS_TAB_LABEL_KEYS[tab])]) {
              const first = visible(items, query).find(item => item.key.startsWith('setting:bot-defaults'));
              expect(first?.key, query).toBe(`setting:bot-defaults:${tab}`);
            }
          }
          // 全局设置页的英文名：中文界面里它只能靠关键词命中，也得排第一——十几个设置区块的关键词里
          // 都挂着同一个「Global Settings」，整句全等规则若对它们也生效，就会和页面打平、把页面挤下去。
          expect(visible(items, en('nav.settings'))[0]?.key).toBe('page:settings');
          // 快捷操作的多词别名整句打全（「new bot」「new session」）：快捷操作排第一。
          for (const action of items.filter(item => item.kind === 'action')) {
            for (const phrase of (action.keywords ?? []).filter(keyword => /\s/.test(keyword))) {
              expect(visible(items, phrase)[0]?.key, phrase).toBe(action.key);
            }
          }
        } finally {
          ui.setLocale('zh');
        }
      });
    }
  });

  describe('Bot config deep-link landing', () => {
    // 极简 DOM：落点解析只用 getElementById / querySelectorAll / closest / textContent。
    class FakeEl {
      parent: FakeEl | null = null;
      children: FakeEl[] = [];
      constructor(readonly tag: string, readonly classes: string[] = [], readonly text = '', readonly id = '', readonly attrs: Record<string, string> = {}) {}
      add(...kids: FakeEl[]): this { for (const kid of kids) { kid.parent = this; this.children.push(kid); } return this; }
      get textContent(): string { return this.text + this.children.map(kid => kid.textContent).join(''); }
      getAttribute(name: string): string | null { return this.attrs[name] ?? null; }
      matches(selector: string): boolean {
        return selector.split(',').map(part => part.trim()).some(part => (part.startsWith('.') ? this.classes.includes(part.slice(1)) : this.tag === part));
      }
      querySelectorAll(selector: string): FakeEl[] {
        return this.children.flatMap(kid => [...(kid.matches(selector) ? [kid] : []), ...kid.querySelectorAll(selector)]);
      }
      closest(selector: string): FakeEl | null {
        for (let el: FakeEl | null = this; el; el = el.parent) if (el.matches(selector)) return el;
        return null;
      }
      find(id: string): FakeEl | null {
        if (this.id === id) return this;
        for (const kid of this.children) { const hit = kid.find(id); if (hit) return hit; }
        return null;
      }
    }
    const doc = (root: FakeEl) => ({ getElementById: (id: string) => root.find(id) }) as unknown as Pick<Document, 'getElementById'>;
    const section = (id: string) => findBotDefaultsSection(id)!;
    const titleOf = (key: string) => new FakeEl('span', ['bd-field-title-text'], zh(key));

    it('lands on the option row inside its section', () => {
      const row = new FakeEl('div', ['bd-mode-group']).add(new FakeEl('h4', ['bd-mode-group-title'], zh('botDefaults.groupRegular')));
      const root = new FakeEl('main').add(
        new FakeEl('button', [], '', 'bd-tab-sessions'),
        new FakeEl('section', ['bd-tile'], '', botDefaultsSectionDomId('session-mode')).add(new FakeEl('section', ['bd-section']).add(row)),
      );
      const result = resolveBotDefaultsTarget({ tab: 'sessions', section: section('session-mode'), field: 'botDefaults.groupRegular' }, doc(root), zh);
      expect(result).toEqual({ target: row, block: 'center', missing: null });
    });

    it('stops at the section and names the option when this bot does not show it', () => {
      const tile = new FakeEl('section', ['bd-tile'], '', botDefaultsSectionDomId('agent')).add(new FakeEl('div', ['bd-field']).add(titleOf('botDefaults.agentModel')));
      const root = new FakeEl('main').add(new FakeEl('button', [], '', 'bd-tab-common'), tile);
      const result = resolveBotDefaultsTarget({ tab: 'common', section: section('agent'), field: 'botDefaults.riffJwtEnv' }, doc(root), zh);
      expect(result).toEqual({ target: tile, block: 'start', missing: zh('botDefaults.riffJwtEnv') });
    });

    it('stops at the category and names the section when this bot does not show it', () => {
      const tabButton = new FakeEl('button', [], '', 'bd-tab-security');
      const root = new FakeEl('main').add(tabButton);
      const result = resolveBotDefaultsTarget({ tab: 'security', section: section('codex-auth'), field: null }, doc(root), zh);
      expect(result).toEqual({ target: tabButton, block: 'center', missing: zh('botDefaults.sectionCodexAuth') });
    });

    it('lands migrated automation fields back in the Working Directory tile for non-Oncall profiles', () => {
      // 国际版 Lark / apiOnly 形态下 normalizeDeepLinkForBot 把链接校正回 working-dir，
      // 但 field 仍是从 Oncall 区块迁来的自动接待键；resolver 要在 Working Directory 格子里
      // 按控件形状（这里是「自动排除群」开关按钮）找到行，而不是报「当前 Bot 不显示」。
      const label = zh('botDefaults.autoStartExcludedChats');
      const toggle = new FakeEl('button', ['btn-sm'], label);
      const tile = new FakeEl('section', ['bd-tile'], '', botDefaultsSectionDomId('working-dir'))
        .add(new FakeEl('section', ['bd-section']).add(
          new FakeEl('h4', ['bd-subsection-title'], zh('botDefaults.sectionAutoStart')),
          toggle,
        ));
      const root = new FakeEl('main').add(new FakeEl('button', [], '', 'bd-tab-common'), tile);
      const link = { tab: 'common' as const, section: section('working-dir'), field: 'botDefaults.autoStartExcludedChats' };
      const result = resolveBotDefaultsTarget(link, doc(root), zh, 'lark');
      expect(result.missing).toBeNull();
      expect(result.block).toBe('center');
      expect(result.target).toBe(toggle);
    });

    it('finds a section that shares its tile with another one by its heading', () => {
      const network = new FakeEl('section', ['bd-section']).add(new FakeEl('h3', [], zh('botDefaults.networkPolicy')));
      const root = new FakeEl('main').add(new FakeEl('section', ['bd-tile'], '', botDefaultsSectionDomId('sandbox')).add(
        new FakeEl('section', ['bd-section']).add(new FakeEl('h3', ['bd-section-title']).add(titleOf('botDefaults.sectionSandbox'))),
        network,
      ));
      const result = resolveBotDefaultsTarget({ tab: 'security', section: section('network-policy'), field: null }, doc(root), zh);
      expect(result).toEqual({ target: network, block: 'start', missing: null });
    });

    // 补登进索引的配置行并不都渲染成 .bd-field-title-text：裸 span / 共享 FieldTitle /
    // label 直接文本 / strong 都是实际写法。落地函数认不出这些形状时会误报「当前 Bot 不显示该项」。
    const landingShapes: Array<{ name: string; tab: BotDefaultsTab; sectionId: string; field: string; build(): { tile: FakeEl; row: FakeEl } }> = [
      {
        name: 'bare span before a DropdownField in a bd-field', tab: 'common', sectionId: 'agent', field: 'botDefaults.agentCli',
        build() {
          const row = new FakeEl('div', ['bd-field']).add(new FakeEl('span', [], zh(this.field)), new FakeEl('div'));
          return { row, tile: new FakeEl('section', ['bd-tile'], '', botDefaultsSectionDomId(this.sectionId)).add(row) };
        },
      },
      {
        name: 'shared FieldTitle .ui-field-title-text in a settings-field-row', tab: 'sessions', sectionId: 'prompt-cache', field: 'promptCache.idleMinutes',
        build() {
          const row = new FakeEl('div', ['settings-field-row']).add(
            new FakeEl('span', ['ui-field-title']).add(new FakeEl('span', ['ui-field-title-text'], zh(this.field))));
          return { row, tile: new FakeEl('section', ['bd-tile'], '', botDefaultsSectionDomId(this.sectionId)).add(row) };
        },
      },
      {
        name: 'strong inside a label.toggle-row', tab: 'cards', sectionId: 'card-behavior', field: 'quietPreset.switch',
        build() {
          const row = new FakeEl('label', ['toggle-row']).add(
            new FakeEl('span', ['toggle-tx']).add(new FakeEl('strong', [], zh(this.field))));
          return { row, tile: new FakeEl('section', ['bd-tile'], '', botDefaultsSectionDomId(this.sectionId)).add(row) };
        },
      },
      {
        name: 'label direct text with a sibling input in a bd-row', tab: 'advanced', sectionId: 'codex-app-display', field: 'botDefaults.noProgressNotifyTimeoutLabel',
        build() {
          const row = new FakeEl('div', ['bd-row']).add(new FakeEl('label', [], zh(this.field)), new FakeEl('input'));
          return { row, tile: new FakeEl('section', ['bd-tile'], '', botDefaultsSectionDomId(this.sectionId)).add(row) };
        },
      },
      {
        name: 'label direct text in a session-group-tag-name row', tab: 'sessions', sectionId: 'session-mode', field: 'botDefaults.sgTagName',
        build() {
          const row = new FakeEl('div', ['bd-sg-tag-name']).add(new FakeEl('label', [], zh(this.field)), new FakeEl('input'));
          return { row, tile: new FakeEl('section', ['bd-tile'], '', botDefaultsSectionDomId(this.sectionId)).add(row) };
        },
      },
      {
        name: 'bare span inside a model-toggle label without a row container', tab: 'common', sectionId: 'agent', field: 'botDefaults.autoModelTitle',
        build() {
          const row = new FakeEl('label', ['bd-auto-model-toggle']).add(new FakeEl('input'), new FakeEl('span', [], zh(this.field)));
          return { row, tile: new FakeEl('section', ['bd-tile'], '', botDefaultsSectionDomId(this.sectionId)).add(row) };
        },
      },
    ];

    for (const shape of landingShapes) {
      it(`lands on a label rendered as ${shape.name}`, () => {
        const { tile, row } = shape.build();
        const root = new FakeEl('main').add(new FakeEl('button', [], '', `bd-tab-${shape.tab}`), tile);
        const result = resolveBotDefaultsTarget(
          { tab: shape.tab, section: section(shape.sectionId), field: shape.field }, doc(root), zh);
        expect(result.missing, shape.name).toBeNull();
        // 有行容器时落在整行（closest 缺容器选择器时这条会红）；没有行容器的退回 label 本身（构造里 row 即 label）。
        expect(result.target, shape.name).toBe(row);
      });
    }

    it('reads tab / section / field from the hash, deriving the category from the section', () => {
      vi.stubGlobal('location', { hash: botDefaultsHref({ section: 'session-mode', field: 'botDefaults.groupRegular' }) });
      expect(readBotDefaultsDeepLink()).toEqual({ tab: 'sessions', section: section('session-mode'), field: 'botDefaults.groupRegular' });
      vi.stubGlobal('location', { hash: botDefaultsHref({ tab: 'cards' }) });
      expect(readBotDefaultsDeepLink()).toEqual({ tab: 'cards', section: null, field: null });
      vi.stubGlobal('location', { hash: '#/bot-defaults?tab=common&section=session-mode' });
      expect(readBotDefaultsDeepLink()?.tab).toBe('sessions');
      // 不在该区块登记表里的配置项当没给：落到区块本身，不误报「当前 Bot 不显示」。
      vi.stubGlobal('location', { hash: botDefaultsHref({ section: 'agent', field: 'botDefaults.nope' }) });
      expect(readBotDefaultsDeepLink()).toEqual({ tab: 'common', section: section('agent'), field: null });
      vi.stubGlobal('location', { hash: '#/bot-defaults?section=bogus&field=x' });
      expect(readBotDefaultsDeepLink()).toBeNull();
      vi.stubGlobal('location', { hash: '#/bot-defaults' });
      expect(readBotDefaultsDeepLink()).toBeNull();
    });
  });

  it('builds and parses Bot config deep links', () => {
    expect(botDefaultsHref()).toBe('#/bot-defaults');
    expect(botDefaultsHref({ bot: 'cli_a', tab: 'cards' })).toBe('#/bot-defaults?bot=cli_a&tab=cards');
    expect(botDefaultsHref({ section: 'session-mode', field: 'botDefaults.groupRegular' })).toBe('#/bot-defaults?section=session-mode&field=botDefaults.groupRegular');
    expect(parseBotDefaultsTab('security')).toBe('security');
    expect(parseBotDefaultsTab('bogus')).toBeNull();
    expect(parseBotDefaultsTab(null)).toBeNull();
  });
});
