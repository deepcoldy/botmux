import { expect, it, vi } from 'vitest';
import { readBotDefaultsDeepLink } from '../src/dashboard/web/bot-defaults-page.js';
import { findBotDefaultsSection, parseBotDefaultsTab } from '../src/dashboard/web/bot-defaults.js';
import { botProfileCapabilities, botProfileSectionSupported, botProfileTabs } from '../src/dashboard/web/providers/profile.js';

it('exposes the new workspace only for Feishu and keeps the existing handoff section under Cards', () => {
  const section = findBotDefaultsSection('oncall-self-improve')!;
  expect(parseBotDefaultsTab('oncall')).toBe('oncall');
  const lark = botProfileCapabilities('lark');
  expect(botProfileTabs(lark).slice(0, 5)).toEqual(['overview', 'common', 'oncall', 'sessions', 'security']);
  expect(botProfileSectionSupported(lark, section)).toBe(true);
  for (const kind of ['wecom', 'dingtalk'] as const) {
    const caps = botProfileCapabilities(kind);
    expect(botProfileTabs(caps)).not.toContain('oncall');
    expect(botProfileSectionSupported(caps, section)).toBe(false);
  }
  try {
    vi.stubGlobal('location', { hash: '#/bot-defaults?tab=oncall&section=oncall' });
    expect(readBotDefaultsDeepLink()).toMatchObject({ tab: 'cards', section: { id: 'oncall' } });
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  '#/bot-defaults?tab=memory',
  '#/bot-defaults?section=bot-memory',
])('lands the legacy memory link in the expanded Advanced disclosure target: %s', hash => {
  try {
    vi.stubGlobal('location', { hash });
    expect(readBotDefaultsDeepLink()).toMatchObject({ tab: 'advanced', section: { id: 'bot-memory' }, field: null });
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  'ocTrace.record',
  'ocTrace.scope',
  'ocTrace.groupRegex',
  'ocTrace.includePrivate',
  'botDefaults.oncallTraceBytedcli',
  'botDefaults.oncallTraceDirField',
])('resolves a field-only trace link %s to the legacy Oncall target instead of dropping it', field => {
  try {
    vi.stubGlobal('location', { hash: `#/bot-defaults?bot=A&field=${field}` });
    expect(readBotDefaultsDeepLink()).toMatchObject({ tab: 'oncall', section: { id: 'oncall-traces' }, field });
  } finally { vi.unstubAllGlobals(); }
});

it('disambiguates a field-only trace link by explicit tab=advanced to the Advanced editor', () => {
  try {
    vi.stubGlobal('location', { hash: '#/bot-defaults?bot=A&tab=advanced&field=ocTrace.record' });
    expect(readBotDefaultsDeepLink()).toMatchObject({ tab: 'advanced', section: { id: 'advanced-traces' }, field: 'ocTrace.record' });
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  ['botDefaults.ownerGroupFollowTestName', 'oncall-owner-group-follow'],
  ['botDefaults.autoStartExcludedChats', 'oncall-auto-start'],
  ['botDefaults.groupJoinCommandField', 'oncall-auto-start'],
  ['ocTrace.scope', 'oncall-traces'],
  ['ocTrace.groupRegex', 'oncall-traces'],
  ['ocTrace.includePrivate', 'oncall-traces'],
])('takes %s to its Oncall card, including older Working Directory links', (field, id) => {
  const section = findBotDefaultsSection(id)!;
  expect(section.fieldKeys).toContain(field);
  expect(findBotDefaultsSection('working-dir')?.fieldKeys).not.toContain(field);
  expect(botProfileSectionSupported(botProfileCapabilities('wecom'), section)).toBe(false);
  try {
    for (const sectionId of ['working-dir', id]) {
      vi.stubGlobal('location', { hash: `#/bot-defaults?tab=common&section=${sectionId}&field=${field}` });
      expect(readBotDefaultsDeepLink()).toMatchObject({ tab: 'oncall', section: { id }, field });
    }
  } finally { vi.unstubAllGlobals(); }
});

it.each(['working-dir', 'oncall-traces'])('maps the legacy regex switch deep link from %s to scope', sectionId => {
  try {
    vi.stubGlobal('location', {
      hash: `#/bot-defaults?tab=common&section=${sectionId}&field=ocTrace.groupRegexEnabled`,
    });
    expect(readBotDefaultsDeepLink()).toMatchObject({
      tab: 'oncall', section: { id: 'oncall-traces' }, field: 'ocTrace.scope',
    });
  } finally { vi.unstubAllGlobals(); }
});
