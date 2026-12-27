import { afterEach, expect, it, vi } from 'vitest';
import { buildBotDefaultsSectionItems } from '../src/dashboard/web/command-palette-sources.js';
import { publishProviderRoster } from '../src/dashboard/web/provider-roster.js';
import { ui } from '../src/dashboard/web/ui.js';
import {
  readBotDefaultsDeepLink,
  normalizeDeepLinkForBot,
  type BotDefaultsDeepLink,
} from '../src/dashboard/web/bot-defaults-page.js';
import { findBotDefaultsSection } from '../src/dashboard/web/bot-defaults.js';

// Kimi R2 阻断 2/3 的平台分流回归：Oncall 工作台只对国内飞书开放；企微 / 钉钉链接与
// 国际版 Lark / apiOnly 形态必须回到 Common 的 Working Directory 落点，且 ⌘K 索引的
// 平台分流不丢条目、国内飞书不出现重复登记。
function stubHash(hash: string) {
  vi.stubGlobal('location', { hash });
}

afterEach(() => {
  vi.unstubAllGlobals();
  ui.authed = false;
  publishProviderRoster('lark', 0);
  publishProviderRoster('wecom', 0);
});

it('provider=wecom 旧 Working Directory 深链不迁移到 Oncall 区块，字段保留给行内落点', () => {
  stubHash('#/bot-defaults?provider=wecom&tab=common&section=working-dir&field=botDefaults.autoStartExcludedChats');
  const link = readBotDefaultsDeepLink();
  expect(link).toMatchObject({ tab: 'common', section: { id: 'working-dir' }, field: 'botDefaults.autoStartExcludedChats' });
});

it('provider=dingtalk 同样保留 Working Directory 落点', () => {
  stubHash('#/bot-defaults?provider=dingtalk&tab=common&section=working-dir&field=botDefaults.ownerGroupFollowEnabled');
  const link = readBotDefaultsDeepLink();
  expect(link?.section?.id).toBe('working-dir');
  expect(link?.tab).toBe('common');
  expect(link?.field).toBe('botDefaults.ownerGroupFollowEnabled');
});

it('不带 provider 的旧链接在飞书形态仍迁移到 Oncall 新区块（新工作台主路径）', () => {
  stubHash('#/bot-defaults?tab=common&section=working-dir&field=botDefaults.autoStartExcludedChats');
  const link = readBotDefaultsDeepLink();
  expect(link).toMatchObject({ tab: 'oncall', section: { id: 'oncall-auto-start' }, field: 'botDefaults.autoStartExcludedChats' });
});

it('旧的 sectionAutoStart 别名能迁移到 oncall-auto-start 区块（别名是组标题，落到区块本身）', () => {
  stubHash('#/bot-defaults?section=working-dir&field=botDefaults.sectionAutoStart');
  const link = readBotDefaultsDeepLink();
  expect(link?.tab).toBe('oncall');
  expect(link?.section?.id).toBe('oncall-auto-start');
  expect(link?.field).toBeNull();
});

function oncallLink(field = 'botDefaults.autoStartExcludedChats'): BotDefaultsDeepLink {
  return { tab: 'oncall', section: findBotDefaultsSection('oncall-auto-start')!, field };
}

it('normalizeDeepLinkForBot 把国际版 Lark / apiOnly 的 Oncall 落点校正回 Working Directory', () => {
  const international = normalizeDeepLinkForBot(oncallLink(), { brand: 'lark', apiOnly: false }, 'lark');
  expect(international).toMatchObject({ tab: 'common', section: { id: 'working-dir' }, field: 'botDefaults.autoStartExcludedChats' });

  const apiOnly = normalizeDeepLinkForBot(oncallLink('botDefaults.ownerGroupFollowEnabled'), { brand: 'feishu', apiOnly: true }, 'lark');
  expect(apiOnly).toMatchObject({ tab: 'common', section: { id: 'working-dir' }, field: 'botDefaults.ownerGroupFollowEnabled' });
});

it('normalizeDeepLinkForBot 对不支持 Oncall 的形态把裸 tab=oncall（无 section）确定性降级 common', () => {
  const bareOncall: BotDefaultsDeepLink = { tab: 'oncall', section: null, field: null };
  const apiOnly = normalizeDeepLinkForBot(bareOncall, { brand: 'feishu', apiOnly: true }, 'lark');
  expect(apiOnly).toEqual({ tab: 'common', section: null, field: null });
  const international = normalizeDeepLinkForBot(bareOncall, { brand: 'lark', apiOnly: false }, 'lark');
  expect(international.tab).toBe('common');
  // 国内飞书形态保留 oncall。
  const domestic = normalizeDeepLinkForBot(bareOncall, { brand: 'feishu', apiOnly: false }, 'lark');
  expect(domestic.tab).toBe('oncall');
});

it('normalizeDeepLinkForBot 对国内飞书 Bot 保留 Oncall 落点，企微 provider 回退 Working Directory', () => {
  const domestic = normalizeDeepLinkForBot(oncallLink(), { brand: 'feishu', apiOnly: false }, 'lark');
  expect(domestic.section?.id).toBe('oncall-auto-start');
  expect(domestic.tab).toBe('oncall');

  const wecom = normalizeDeepLinkForBot(oncallLink(), { brand: undefined, apiOnly: false }, 'wecom');
  expect(wecom).toMatchObject({ tab: 'common', section: { id: 'working-dir' } });
});

it('纯企微名册的 ⌘K 索引不包含 Oncall 区块，迁移字段也不以 Working Directory 旧键出现（与重构前能力门控一致）', () => {
  ui.authed = true;
  publishProviderRoster('lark', 0);
  publishProviderRoster('wecom', 1);
  const keys = new Set(buildBotDefaultsSectionItems().map(item => item.key));
  expect(keys.has('setting:bot-defaults-section:oncall-auto-start')).toBe(false);
  expect(keys.has('setting:bot-defaults-section:oncall-owner-group-follow')).toBe(false);
  expect(keys.has('setting:bot-defaults-field:oncall-auto-start:botDefaults.autoStartExcludedChats')).toBe(false);
  // 企微能力表 autoStart:false + workingDirectoryModes:false，这些自动接待字段在重构前就不进企微索引；
  // Working Directory 区块本身仍在。
  expect(keys.has('setting:bot-defaults-section:working-dir')).toBe(true);
  expect(keys.has('setting:bot-defaults-field:working-dir:botDefaults.autoStartExcludedChats')).toBe(false);
});

it('飞书名册的 ⌘K 索引把迁移字段登记在 Oncall 区块下，且 Working Directory 下不重复', () => {
  ui.authed = true;
  publishProviderRoster('lark', 1);
  publishProviderRoster('wecom', 0);
  const keys = new Set(buildBotDefaultsSectionItems().map(item => item.key));
  expect(keys.has('setting:bot-defaults-field:oncall-auto-start:botDefaults.autoStartExcludedChats')).toBe(true);
  expect(keys.has('setting:bot-defaults-field:oncall-owner-group-follow:botDefaults.ownerGroupFollowEnabled')).toBe(true);
  expect(keys.has('setting:bot-defaults-field:working-dir:botDefaults.autoStartExcludedChats')).toBe(false);
  expect(keys.has('setting:bot-defaults-field:working-dir:botDefaults.ownerGroupFollowEnabled')).toBe(false);
});

it('旧 oncall-auto-start 深链的 topicStartConfirm 字段迁到 working-dir（标题键与 help 键）', () => {
  const cases: Array<[string, string]> = [
    ['botDefaults.topicStartConfirm', 'botDefaults.topicStartConfirm'],
    // help 别名键归一到可高亮的规范字段键。
    ['botDefaults.topicStartConfirmHelp', 'botDefaults.topicStartConfirm'],
  ];
  for (const [requested, expectedField] of cases) {
    stubHash(`#/bot-defaults?section=oncall-auto-start&field=${requested}`);
    const link = readBotDefaultsDeepLink();
    expect(link).toMatchObject({ tab: 'common', section: { id: 'working-dir' }, field: expectedField });
  }
});

it('oncall-auto-start 的其余字段仍落在原区块，不被 topic 迁移影响', () => {
  stubHash('#/bot-defaults?section=oncall-auto-start&field=botDefaults.autoStartTopic');
  const link = readBotDefaultsDeepLink();
  expect(link?.section?.id).toBe('oncall-auto-start');
  expect(link?.field).toBe('botDefaults.autoStartTopic');
});
