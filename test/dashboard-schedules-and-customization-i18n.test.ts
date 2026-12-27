import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';

import { parseEnglishSchedule } from '../src/core/schedule-english-nl.js';
import { parseNaturalSchedule, parseSchedule } from '../src/core/scheduler.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { zh } from '../src/dashboard/web/i18n-zh.js';
import { en } from '../src/dashboard/web/i18n-en.js';
import { CRON_TEMPLATES, checkSchedule } from '../src/dashboard/web/schedules-page.js';
import { previewNextScheduleRuns } from '../src/dashboard/web/schedules-helpers.js';
import {
  CustomizationPage,
  formatCustomizationRelTime,
  localizeStages,
} from '../src/dashboard/web/customization-page.js';
import {
  FEATURE_LABELS,
  zeroInjectionPreviewNotice,
} from '../src/dashboard/web/customization-scenario.js';
import { channelBadge } from '../src/dashboard/web/customization-preview-panel.js';
import {
  CUSTOMIZATION_BLOCK_HINT_EN,
  CUSTOMIZATION_BLOCK_LABEL_EN,
  CUSTOMIZATION_FRAGMENT_LABEL_EN,
  CUSTOMIZATION_GATE_NOTE_EN,
  CUSTOMIZATION_CHANNEL_TITLE_EN,
  CUSTOMIZATION_WECOM_STAGE_BLURB_EN,
  CUSTOMIZATION_SKILL_DESCRIPTION_EN,
  customizationMetaText,
} from '../src/dashboard/web/customization-meta-en.js';
import { PROMPT_FRAGMENTS, BLOCK_META, PROMPT_STAGES } from '../src/skills/prompt-fragments.js';
import {
  wecomCustomizationFragments,
  wecomCustomizationBlocks,
  wecomCustomizationStages,
} from '../src/im/wecom/contract/prompt-fragments.js';
import { BUILTIN_SKILLS } from '../src/skills/definitions.js';
import { frontmatterDescription } from '../src/skills/injection-mode.js';
import { FederationIdentityList } from '../src/dashboard/web/federation-page.js';
import { WorkflowSidebarPage, type WorkflowSidebarFetch } from '../src/dashboard/web/workflow-sidebar-page.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const originalLocale = ui.locale;

function setTestLocale(locale: 'zh' | 'en'): void {
  vi.stubGlobal('window', {
    localStorage: { setItem() {} },
    setTimeout: globalThis.setTimeout,
  });
  vi.stubGlobal('document', { documentElement: {}, hidden: false });
  ui.setLocale(locale);
}

function collectText(node: any): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (node.type === 'style') return '';
  if (node.children) return node.children.map(collectText).join(' ');
  return '';
}

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map(m => m[1]!).sort();
}

describe('Schedules cron presets & English/Chinese NLP parsing', () => {
  const trEn = createDashboardTranslator('en');
  const trZh = createDashboardTranslator('zh');

  it('localizes cron quick preset labels in both zh and en', () => {
    expect(CRON_TEMPLATES.map(t => ({ label: trZh(t.labelKey), expr: t.expr }))).toEqual([
      { label: '工作日 09:00', expr: '0 9 * * 1-5' },
      { label: '每日 09:00', expr: '0 9 * * *' },
      { label: '每周一 09:00', expr: '0 9 * * 1' },
      { label: '每小时', expr: '0 * * * *' },
    ]);
    expect(CRON_TEMPLATES.map(t => ({ label: trEn(t.labelKey), expr: t.expr }))).toEqual([
      { label: 'Weekdays 09:00', expr: '0 9 * * 1-5' },
      { label: 'Daily 09:00', expr: '0 9 * * *' },
      { label: 'Mondays 09:00', expr: '0 9 * * 1' },
      { label: 'Hourly', expr: '0 * * * *' },
    ]);
  });

  it.each([
    ['every day at 9:00', '0 9 * * *'],
    ['every day 09:30', '30 9 * * *'],
    ['daily at 09:30', '30 9 * * *'],
    ['daily 9:00', '0 9 * * *'],
    ['daily at 9am', '0 9 * * *'],
    ['daily at 5:30 pm', '30 17 * * *'],
    ['daily at 12:00 am', '0 0 * * *'],
    ['daily at 12:30 pm', '30 12 * * *'],
    ['weekdays at 9:00', '0 9 * * 1-5'],
    ['every weekday at 09:30', '30 9 * * 1-5'],
    ['workdays 8:45', '45 8 * * 1-5'],
    ['every monday at 9:00', '0 9 * * 1'],
    ['every mon 9:00', '0 9 * * 1'],
    ['every fri at 17:30', '30 17 * * 5'],
    ['weekly on wednesday at 10:00', '0 10 * * 3'],
    ['mondays at 9:00', '0 9 * * 1'],
    ['every sunday at 8:00', '0 8 * * 0'],
    ['monthly on 1 at 9:00', '0 9 1 * *'],
    ['every month on the 15th at 10:00', '0 10 15 * *'],
    ['every hour', '0 * * * *'],
    ['hourly', '0 * * * *'],
    ['every minute', '* * * * *'],
  ])('parses English cron schedule "%s" -> "%s" consistently across frontend & backend', (input, expectedExpr) => {
    const match = parseEnglishSchedule(input);
    expect(match).toMatchObject({ kind: 'cron', expr: expectedExpr, rest: '' });

    const serverParsed = parseSchedule(input);
    expect(serverParsed.kind).toBe('cron');
    expect(serverParsed.expr).toBe(expectedExpr);

    const check = checkSchedule(input, trEn, 'Asia/Shanghai');
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.preview).toBeTruthy();

    const runs = previewNextScheduleRuns(input, 3, 'Asia/Shanghai', Date.UTC(2026, 5, 1, 0, 0, 0));
    expect(runs).toHaveLength(3);
  });

  it.each([
    'every 2 hours',
    'every 30 minutes',
    'in 30 minutes',
    'in 2 hours',
    'in 1 day',
    'in an hour',
    'in a minute',
    'tomorrow at 9:00',
    'tomorrow 09:30',
    'tomorrow at 5pm',
  ])('accepts English interval / one-shot schedule "%s" on both frontend & backend', input => {
    const serverParsed = parseSchedule(input);
    expect(['interval', 'once']).toContain(serverParsed.kind);
    expect(checkSchedule(input, trEn, 'Asia/Shanghai').ok).toBe(true);
  });

  it('supports previewing upcoming runs for "in N minutes/hours" expressions', () => {
    const base = Date.UTC(2026, 5, 1, 0, 0, 0);
    expect(previewNextScheduleRuns('in 30 minutes', 3, 'Asia/Shanghai', base)).toEqual([
      new Date(base + 30 * 60_000).toISOString(),
    ]);
    expect(previewNextScheduleRuns('in 2 hours', 3, 'Asia/Shanghai', base)).toEqual([
      new Date(base + 2 * 3_600_000).toISOString(),
    ]);
  });

  it('parses English natural-language schedule + prompt in parseNaturalSchedule', () => {
    const daily = parseNaturalSchedule('daily at 9:00 check server status');
    expect(daily).not.toBeNull();
    expect(daily!.parsed).toMatchObject({ kind: 'cron', expr: '0 9 * * *' });
    expect(daily!.prompt).toBe('check server status');

    const weekday = parseNaturalSchedule('weekdays at 09:30 send standup');
    expect(weekday).not.toBeNull();
    expect(weekday!.parsed).toMatchObject({ kind: 'cron', expr: '30 9 * * 1-5' });
    expect(weekday!.prompt).toBe('send standup');

    const once = parseNaturalSchedule('in 30 minutes remind me to check CI');
    expect(once).not.toBeNull();
    expect(once!.parsed.kind).toBe('once');
    expect(once!.prompt).toBe('remind me to check CI');
  });

  it.each([
    '每天 09:00',
    '每日 9点30分',
    '每周一 09:00',
    '每个工作日 09:00',
    '每月1号 09:00',
    '每小时',
    '每2小时',
    '每30分钟',
    '30分钟后',
    '2小时后',
    '明天 09:00',
  ])('preserves existing Chinese schedule parsing for "%s"', input => {
    expect(() => parseSchedule(input)).not.toThrow();
    expect(checkSchedule(input, trZh, 'Asia/Shanghai').ok).toBe(true);
  });

  it.each([
    'daily 25:00',
    'every day at 24:00',
    'daily at 13:00 pm',
    'daily at 0:00 am',
    'weekdays at 10:65',
    'every monday',
    'monthly on 0 at 9:00',
    'monthly on 32 at 9:00',
    'in 0 minutes',
    'in 99999999 days',
    'tomorrow at 25:00',
    'daily at 9:00 extra junk',
  ])('rejects invalid English schedule "%s" on both frontend & backend', input => {
    expect(() => parseSchedule(input)).toThrow(/invalid/i);
    expect(checkSchedule(input, trEn, 'Asia/Shanghai').ok).toBe(false);
  });
});

describe('Customization, Federation, and Workflow Sidebar i18n', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  beforeEach(() => {
    setTestLocale('zh');
  });

  afterEach(async () => {
    if (renderer) {
      await act(async () => { renderer?.unmount(); });
      renderer = undefined;
    }
    setTestLocale(originalLocale);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('formats relative history timestamps in both zh and en', () => {
    const trZh = createDashboardTranslator('zh');
    const trEn = createDashboardTranslator('en');
    const now = Date.UTC(2026, 5, 10, 12, 0, 0);
    const ago = (ms: number) => new Date(now - ms).toISOString();

    expect(formatCustomizationRelTime(ago(12_000), trZh, now)).toBe('12s 前');
    expect(formatCustomizationRelTime(ago(5 * 60_000), trZh, now)).toBe('5m 前');
    expect(formatCustomizationRelTime(ago(3 * 3_600_000), trZh, now)).toBe('3h 前');
    expect(formatCustomizationRelTime(ago(2 * 86_400_000), trZh, now)).toBe('2d 前');

    expect(formatCustomizationRelTime(ago(12_000), trEn, now)).toBe('12s ago');
    expect(formatCustomizationRelTime(ago(5 * 60_000), trEn, now)).toBe('5m ago');
    expect(formatCustomizationRelTime(ago(3 * 3_600_000), trEn, now)).toBe('3h ago');
    expect(formatCustomizationRelTime(ago(2 * 86_400_000), trEn, now)).toBe('2d ago');
  });

  it('localizes zeroInjectionPreviewNotice and channelBadge in both zh and en', () => {
    const trZh = createDashboardTranslator('zh');
    const trEn = createDashboardTranslator('en');

    expect(zeroInjectionPreviewNotice('new', 'feishu', trZh)).toContain('零注入');
    expect(zeroInjectionPreviewNotice('new', 'feishu', trEn)).toContain('Zero-injection');
    expect(zeroInjectionPreviewNotice('send', 'feishu', trEn)).toContain('terminal feedback');
    expect(zeroInjectionPreviewNotice('new', 'wecom', trEn)).toContain('WeCom gateway');

    expect(channelBadge('hook-additional-context', trZh)).toBe('Hook 不可见注入');
    expect(channelBadge('hook-additional-context', trEn)).toBe('Hook Invisible Context');
    expect(channelBadge('pty-inline', trZh)).toBe('PTY 内联');
    expect(channelBadge('pty-inline', trEn)).toBe('PTY Inline');
    expect(channelBadge('terminal-echo', trZh)).toBe('终端回显');
    expect(channelBadge('terminal-echo', trEn)).toBe('Terminal Echo');
  });

  it('renders CustomizationPage in English without leaked Chinese UI chrome', async () => {
    setTestLocale('en');
    const snapshot = {
      enabled: true,
      blocks: [{ id: 'routing_system', label: 'System Prompt · Routing' }],
      fragments: [
        {
          key: 'ai.routing.intro',
          block: 'routing_system',
          stage: 'new',
          label: 'Opening intro',
          kind: 'editable',
          locales: { zh: { factory: 'ZH-INTRO', override: null }, en: { factory: 'EN-INTRO', override: null } },
        },
        {
          key: 'ai.routing.intro_transcript',
          block: 'routing_system',
          stage: 'new',
          label: 'Opening intro (transcript)',
          kind: 'editable',
          locales: { zh: { factory: 'ZH-TRANSCRIPT', override: null }, en: { factory: 'EN-TRANSCRIPT', override: null } },
        },
      ],
      skills: [
        { name: 'botmux-send', description: 'send skill', factory: 'SKILL-BODY', override: null, disabled: false },
      ],
      history: [
        { id: 'snap-1', at: new Date(Date.now() - 120_000).toISOString(), label: 'manual', summary: { promptKeys: 1, skills: 0, enabled: true } },
      ],
    };
    const preview = {
      ok: true,
      stage: 'new',
      locale: 'en',
      scenario: { cliId: 'claude-code', replyDelivery: 'send', chatMode: 'group-multi-bot', promptInjection: 'default' },
      hookMode: false,
      pathSummary: 'PATH:new:claude-code:send',
      activeKeys: ['ai.routing.intro'],
      inactiveReasons: { 'ai.routing.intro_transcript': 'Transcript mode only' },
      channels: [{
        id: 'new-preview',
        label: 'System prompt output',
        channelKind: 'system-prompt',
        text: 'EN-INTRO',
        charCount: 8,
        estTokens: 2,
        fragmentKeys: ['ai.routing.intro'],
      }],
    };
    globalThis.fetch = vi.fn(async (url: any) => {
      const path = String(url);
      if (path === '/api/bots') return new Response(JSON.stringify({ bots: [] }));
      if (path === '/api/customization/preview') return new Response(JSON.stringify(preview));
      return new Response(JSON.stringify(snapshot));
    }) as any;

    await act(async () => {
      renderer = TestRenderer.create(createElement(CustomizationPage));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const rendered = collectText(renderer!.toJSON());
    expect(rendered).toContain('Customization Center');
    expect(rendered).toContain('Enable customization');
    expect(rendered).toContain('Session Start');
    expect(rendered).toContain('Every New Message');
    expect(rendered).toContain('After Send');
    expect(rendered).toContain('Built-in Skills');
    expect(rendered).toContain('Preview by Bot / Runtime Scenario');
    expect(rendered).toContain('Live Final Output');
    expect(rendered).toContain('Export bundle');
    expect(rendered).toContain('Import bundle');
    expect(rendered).toContain('Reset all to factory');
    // No leaked Chinese UI chrome on the English page.
    expect(rendered).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('renders FederationIdentityList in both zh and en', () => {
    const memberships = [
      { teamId: 't1', teamName: 'Alpha', hubIdentityConflict: true },
      { teamId: 't2', teamName: 'Beta', hubDeploymentId: 'hub-1', hubIdentityConflict: false },
      { teamId: 't3', teamName: 'Gamma', hubIdentityConflict: false },
    ];

    setTestLocale('zh');
    const htmlZh = renderToStaticMarkup(createElement(FederationIdentityList, { memberships }));
    expect(htmlZh).toContain('跨机团队');
    expect(htmlZh).toContain('已拒绝跨机写入');
    expect(htmlZh).toContain('团队身份已固定');
    expect(htmlZh).toContain('尚未确认团队身份');

    setTestLocale('en');
    const htmlEn = renderToStaticMarkup(createElement(FederationIdentityList, { memberships }));
    expect(htmlEn).toContain('Cross-Host Teams');
    expect(htmlEn).toContain('cross-host writes have been rejected');
    expect(htmlEn).toContain('Team identity pinned');
    expect(htmlEn).toContain('Team identity not yet confirmed');
    expect(htmlEn).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('renders WorkflowSidebarPage in both zh and en', async () => {
    const fetcher: WorkflowSidebarFetch = async () => new Response(JSON.stringify({ ok: false }), {
      status: 401,
      headers: { 'content-type': 'application/json', 'x-botmux-login-url': '/auth/feishu' },
    });

    setTestLocale('en');
    await act(async () => {
      renderer = TestRenderer.create(createElement(WorkflowSidebarPage, {
        target: { appId: 'cli_a', runId: 'run-1' },
        fetcher,
      }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const enDenied = collectText(renderer!.toJSON());
    expect(enDenied).toContain('Please verify your Feishu identity first.');
    expect(enDenied).toContain('Sign in');
    expect(enDenied).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('enforces 1:1 zh/en own-property key and placeholder parity across all new namespaces', () => {
    const prefixes = ['schedules.preset.', 'customization.', 'federation.', 'workflowSidebar.'];
    const zhKeys = Object.keys(zh).filter(k => prefixes.some(p => k.startsWith(p))).sort();
    const enKeys = Object.keys(en).filter(k => prefixes.some(p => k.startsWith(p))).sort();

    expect(zhKeys.length).toBeGreaterThan(100);
    expect(enKeys).toEqual(zhKeys);

    // Every dynamic lookup key in CRON_TEMPLATES and FEATURE_LABELS exists in both.
    for (const template of CRON_TEMPLATES) {
      expect(Object.prototype.hasOwnProperty.call(zh, template.labelKey), `zh missing ${template.labelKey}`).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(en, template.labelKey), `en missing ${template.labelKey}`).toBe(true);
    }
    for (const feature of FEATURE_LABELS) {
      expect(Object.prototype.hasOwnProperty.call(zh, feature.labelKey), `zh missing ${feature.labelKey}`).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(en, feature.labelKey), `en missing ${feature.labelKey}`).toBe(true);
    }

    for (const key of zhKeys) {
      expect(Object.prototype.hasOwnProperty.call(zh, key), `zh missing ${key}`).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(en, key), `en missing ${key}`).toBe(true);
      expect(zh[key].trim().length, `empty zh value for ${key}`).toBeGreaterThan(0);
      expect(en[key].trim().length, `empty en value for ${key}`).toBeGreaterThan(0);
      // Placeholders like {count}, {error}, {n} must match across locales.
      // Exclude literal display chip "{占位符}" / "{placeholder}" which is not an interpolated variable.
      if (key !== 'customization.legend.placeholderChip') {
        expect(extractPlaceholders(en[key]), `placeholder mismatch for ${key}`).toEqual(extractPlaceholders(zh[key]));
      }
    }
  });
});

describe('Customization catalog metadata localization (real API shape)', () => {
  it('covers every real Feishu + WeCom stage/block/fragment id with English metadata', () => {
    // The GET /api/customization snapshot serves canonical zh metadata straight
    // from either catalog; the render-layer EN map must cover every current id
    // or an English UI silently falls back to Chinese.
    const wecomBlocks = wecomCustomizationBlocks();
    const allBlocks = { ...BLOCK_META, ...wecomBlocks };
    const allFragments = [...PROMPT_FRAGMENTS, ...wecomCustomizationFragments()];

    for (const stage of PROMPT_STAGES) {
      expect(['new', 'followup', 'send']).toContain(stage.id);
    }
    for (const stage of wecomCustomizationStages()) {
      expect(CUSTOMIZATION_WECOM_STAGE_BLURB_EN[stage.id], `missing EN wecom blurb ${stage.id}`).toBeTruthy();
    }
    for (const [id, meta] of Object.entries(allBlocks)) {
      expect(CUSTOMIZATION_BLOCK_LABEL_EN[id], `missing EN block label ${id}`).toBeTruthy();
      if (meta.hint) {
        expect(CUSTOMIZATION_BLOCK_HINT_EN[id], `missing EN block hint ${id}`).toBeTruthy();
      }
    }
    for (const frag of allFragments) {
      expect(CUSTOMIZATION_FRAGMENT_LABEL_EN[frag.key], `missing EN fragment label ${frag.key}`).toBeTruthy();
      if (frag.gateLabel) {
        expect(CUSTOMIZATION_GATE_NOTE_EN[frag.key], `missing EN gate note ${frag.key}`).toBeTruthy();
      }
      // English overrides must not themselves contain CJK.
      expect(CUSTOMIZATION_FRAGMENT_LABEL_EN[frag.key] ?? '').not.toMatch(/[一-鿿]/);
      if (frag.gateLabel) expect(CUSTOMIZATION_GATE_NOTE_EN[frag.key] ?? '').not.toMatch(/[一-鿿]/);
    }
    for (const skill of BUILTIN_SKILLS) {
      expect(CUSTOMIZATION_SKILL_DESCRIPTION_EN[skill.name], `missing EN skill description ${skill.name}`).toBeTruthy();
    }
    // Every canonical channel title emitted by the preview builder must map,
    // including id-colliding hookMode/CLI variants.
    for (const zhTitle of [
      'botmux send · 成功后的终端提示',
      '--append-system-prompt · 系统规则',
      'CLI 系统提示参数 · 系统规则',
      'MojoBackend.decorate · 每轮前置提示',
      '企业微信网关 · <botmux_task> 可信说明',
      'UserPromptSubmit Hook · additionalContext（终端不可见）',
      'PTY · 用户原文与稳定上下文',
      'PTY · 首轮完整内联输入',
      'PTY · 本轮完整内联输入',
    ]) {
      expect(CUSTOMIZATION_CHANNEL_TITLE_EN[zhTitle], `missing EN channel title ${zhTitle}`).toBeTruthy();
      expect(CUSTOMIZATION_CHANNEL_TITLE_EN[zhTitle]).not.toMatch(/[一-鿿]/);
    }
  });

  it('renders real catalog metadata in English instead of the zh server labels', async () => {
    setTestLocale('en');
    // Build a snapshot with the REAL catalog metadata (the exact Chinese strings
    // the API returns) but Latin factory bodies, so the assertion isolates the
    // metadata localization under test.
    const snapshot = {
      enabled: true,
      stages: PROMPT_STAGES.map(s => ({ id: s.id, label: s.label, blurb: s.blurb })),
      blocks: Object.entries(BLOCK_META).map(([id, meta]) => ({ id, ...meta })),
      fragments: PROMPT_FRAGMENTS.map(f => ({
        key: f.key,
        block: f.block,
        stage: f.stage,
        label: f.label,
        kind: f.kind,
        gateLabel: f.gateLabel,
        locales: {
          zh: { factory: `ZH-BODY-${f.key}`, override: null },
          en: { factory: `EN-BODY-${f.key}`, override: null },
        },
      })),
      skills: [],
      history: [],
    };
    const preview = {
      ok: true, stage: 'new', locale: 'en',
      scenario: { cliId: 'claude-code', replyDelivery: 'send', chatMode: 'group-multi-bot', promptInjection: 'default' },
      hookMode: false, pathSummary: 'PATH',
      activeKeys: ['ai.routing.intro', 'ai.routing.intro_transcript'],
      inactiveReasons: {},
      channels: [{
        id: 'opening-hook', label: 'UserPromptSubmit Hook · additionalContext（终端不可见）',
        channelKind: 'hook-additional-context', text: 'hook body', charCount: 9, estTokens: 2,
        fragmentKeys: ['ai.routing.intro'],
      }],
    };
    globalThis.fetch = vi.fn(async (url: any) => {
      const path = String(url);
      if (path.includes('/api/customization/preview')) return new Response(JSON.stringify(preview), { status: 200, headers: { 'content-type': 'application/json' } });
      if (path.includes('/api/bots') || path.includes('/api/provider-roster')) return new Response(JSON.stringify({ bots: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as any;

    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => {
      renderer = TestRenderer.create(createElement(CustomizationPage));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const text = collectText(renderer!.toJSON());

    // Stage tabs re-localized by stable id even though data.stages is zh.
    expect(text).toContain('Session Start');
    expect(text).not.toContain('会话开始');
    // Block + fragment names from the real catalog are translated.
    expect(text).toContain('System prompt path · routing rules');
    expect(text).not.toContain('系统提示路径 · 路由规则');
    expect(text).toContain('Opening note (standard send mode)');
    expect(text).not.toContain('开场说明（标准 send 模式）');
    // Gate note translated too.
    expect(text).toContain('Replaces the standard version above only when replyDelivery=transcript');
    expect(text).not.toContain('仅 replyDelivery=transcript（自动转发最终回复）时替代上面的标准版');
    // Stable-id preview channel titles are localized in both the editor group
    // header and the preview panel.
    expect(text).toContain('additionalContext (invisible in terminal)');
    expect(text).not.toContain('终端不可见');

    await act(async () => { renderer?.unmount(); });
    ui.setLocale(originalLocale);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves WeCom catalog, hookMode PTY variants, and skill descriptions to English', () => {
    const trEn = createDashboardTranslator('en');
    const zhStages = [{ id: 'new' as const, label: '会话开始', blurb: '企业微信会话的首轮：网关写进 <botmux_task>' }];
    const feishu = localizeStages(zhStages as any, trEn, 'en', 'feishu');
    const wecom = localizeStages(zhStages as any, trEn, 'en', 'wecom');
    expect(feishu[0]!.blurb).toContain('Two paths');
    expect(wecom[0]!.blurb).toContain('WeCom session');
    expect(wecom[0]!.blurb).not.toContain('Two paths');
    // zh UI leaves server metadata untouched.
    expect(localizeStages(zhStages as any, trEn, 'zh', 'wecom')[0]!.blurb).toBe(zhStages[0]!.blurb);
    // WeCom-specific stable metadata.
    expect(customizationMetaText(CUSTOMIZATION_FRAGMENT_LABEL_EN, 'wecom.task.delivery_self_send', '回复方式：模型自己发送', 'en'))
      .toBe('Reply delivery: model sends it itself');
    expect(customizationMetaText(CUSTOMIZATION_BLOCK_LABEL_EN, 'wecom_delivery', '<botmux_task> 回复发送方式', 'en'))
      .toBe('<botmux_task> reply delivery method');
    expect(CUSTOMIZATION_WECOM_STAGE_BLURB_EN.followup).toContain('WeCom');
    // id-colliding PTY titles resolve by canonical zh title (hookMode variant).
    expect(customizationMetaText(CUSTOMIZATION_CHANNEL_TITLE_EN, 'PTY · 用户原文与稳定上下文', 'PTY · 用户原文与稳定上下文', 'en'))
      .toBe('PTY · user text and stable context');
    expect(customizationMetaText(CUSTOMIZATION_CHANNEL_TITLE_EN, 'PTY · 首轮完整内联输入', 'PTY · 首轮完整内联输入', 'en'))
      .toBe('PTY · first-turn full inline input');
    expect(customizationMetaText(CUSTOMIZATION_CHANNEL_TITLE_EN, 'MojoBackend.decorate · 每轮前置提示', 'MojoBackend.decorate · 每轮前置提示', 'en'))
      .toContain('per-turn preamble');
    // zh UI keeps the canonical server string.
    expect(customizationMetaText(CUSTOMIZATION_FRAGMENT_LABEL_EN, 'wecom.task.channel_group', '通道与受众：群聊', 'zh'))
      .toBe('通道与受众：群聊');
    // Real built-in skill descriptions have English overrides keyed by name.
    const skill = BUILTIN_SKILLS[0]!;
    const zhDesc = frontmatterDescription(skill.content);
    expect(zhDesc).toMatch(/[一-鿿]/);
    expect(customizationMetaText(CUSTOMIZATION_SKILL_DESCRIPTION_EN, skill.name, zhDesc, 'en')).not.toMatch(/[一-鿿]/);
  });

  it('renders the Built-in Skills tab with English descriptions for real skills', async () => {
    setTestLocale('en');
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-send')!;
    const zhDescription = frontmatterDescription(skill.content);
    const snapshot = {
      enabled: true,
      stages: PROMPT_STAGES.map(s => ({ id: s.id, label: s.label, blurb: s.blurb })),
      blocks: Object.entries(BLOCK_META).map(([id, meta]) => ({ id, ...meta })),
      fragments: [],
      skills: [{ name: skill.name, description: zhDescription, factory: skill.content, override: null, disabled: false }],
      history: [],
    };
    globalThis.fetch = vi.fn(async (url: any) => {
      const path = String(url);
      if (path.includes('/api/bots') || path.includes('/api/provider-roster')) return new Response(JSON.stringify({ bots: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as any;

    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => { renderer = TestRenderer.create(createElement(CustomizationPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Open the Built-in Skills tab.
    const skillsButton = renderer!.root.findAllByType('button')
      .find(b => collectText(b.props.children).includes('Built-in Skills'));
    expect(skillsButton).toBeTruthy();
    await act(async () => { skillsButton!.props.onClick(); });
    await act(async () => { await Promise.resolve(); });

    const text = collectText(renderer!.toJSON());
    expect(text).toContain('Send messages, attachments and cards to Feishu');
    expect(text).not.toContain(zhDescription.slice(0, 12));

    await act(async () => { renderer?.unmount(); });
    ui.setLocale(originalLocale);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('guards customizationMetaText and all exported EN maps against Object.prototype keys', () => {
    const protoKeys = [
      '__proto__',
      'constructor',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
      'propertyIsEnumerable',
      'toLocaleString',
    ] as const;

    // 1) Even when given a plain object literal with Object.prototype,
    // customizationMetaText must reject inherited prototype keys and return zh.
    const plainMap: Record<string, string> = { valid_key: 'Valid English' };
    expect(customizationMetaText(plainMap, 'valid_key', '中文标签', 'en')).toBe('Valid English');
    expect(customizationMetaText(plainMap, 'valid_key', '中文标签', 'zh')).toBe('中文标签');
    expect(customizationMetaText(plainMap, 'missing_key', '中文标签', 'en')).toBe('中文标签');
    for (const key of protoKeys) {
      expect(customizationMetaText(plainMap, key, '中文回退', 'en')).toBe('中文回退');
      expect(customizationMetaText(plainMap, key, '中文回退', 'zh')).toBe('中文回退');
    }

    // 2) Every exported CUSTOMIZATION_*_EN map is null-prototype so even direct
    // bracket indexing on prototype keys yields undefined rather than a function/object.
    const exportedMaps = [
      CUSTOMIZATION_BLOCK_LABEL_EN,
      CUSTOMIZATION_BLOCK_HINT_EN,
      CUSTOMIZATION_FRAGMENT_LABEL_EN,
      CUSTOMIZATION_GATE_NOTE_EN,
      CUSTOMIZATION_CHANNEL_TITLE_EN,
      CUSTOMIZATION_WECOM_STAGE_BLURB_EN,
      CUSTOMIZATION_SKILL_DESCRIPTION_EN,
    ];
    for (const map of exportedMaps) {
      expect(Object.getPrototypeOf(map)).toBeNull();
      for (const key of protoKeys) {
        expect(map[key]).toBeUndefined();
        expect(customizationMetaText(map, key, '中文回退', 'en')).toBe('中文回退');
      }
    }
  });

  it('passes prototype-key stage ids through localizeStages without throwing', () => {
    const trEn = createDashboardTranslator('en');
    const weirdStages = [
      { id: '__proto__' as any, label: '原始原型阶段', blurb: '原型说明' },
      { id: 'constructor' as any, label: '原始构造阶段', blurb: '构造说明' },
      { id: 'toString' as any, label: '原始字符串阶段', blurb: '字符串说明' },
      { id: 'unknown_stage' as any, label: '未知阶段', blurb: '未知说明' },
      { id: 'new' as const, label: '会话开始', blurb: '默认说明' },
    ];

    for (const scope of ['feishu', 'wecom'] as const) {
      const result = localizeStages(weirdStages, trEn, 'en', scope);
      expect(result.slice(0, 4)).toEqual(weirdStages.slice(0, 4));
      expect(result[4]!.label).toBe('Session Start');
      expect(result[4]!.blurb).not.toBe('默认说明');
    }
  });

  it('handles prototype-key fragment keys safely during render and search in CustomizationPage', async () => {
    setTestLocale('en');
    const snapshot = {
      enabled: true,
      stages: PROMPT_STAGES.map(s => ({ id: s.id, label: s.label, blurb: s.blurb })),
      blocks: [{ id: 'constructor', label: 'Fallback Block Label', hint: 'Fallback Block Hint' }],
      fragments: [
        {
          key: 'constructor',
          block: 'constructor',
          stage: 'new',
          label: 'Fallback Constructor Label',
          kind: 'editable',
          gateLabel: 'Fallback Constructor Gate',
          locales: {
            zh: { factory: 'PROTO-CONSTRUCTOR-BODY', override: null },
            en: { factory: 'PROTO-CONSTRUCTOR-BODY', override: null },
          },
        },
        {
          key: 'toString',
          block: 'constructor',
          stage: 'new',
          label: 'Fallback ToString Label',
          kind: 'editable',
          locales: {
            zh: { factory: 'PROTO-TOSTRING-BODY', override: null },
            en: { factory: 'PROTO-TOSTRING-BODY', override: null },
          },
        },
        {
          key: 'ai.routing.intro',
          block: 'constructor',
          stage: 'new',
          label: '开场说明（标准 send 模式）',
          kind: 'editable',
          locales: {
            zh: { factory: 'NORMAL-BODY', override: null },
            en: { factory: 'NORMAL-BODY', override: null },
          },
        },
      ],
      skills: [],
      history: [],
    };
    const preview = {
      ok: true,
      stage: 'new',
      locale: 'en',
      scenario: { cliId: 'claude-code', replyDelivery: 'send', chatMode: 'group-multi-bot', promptInjection: 'default' },
      hookMode: false,
      pathSummary: 'PATH',
      activeKeys: ['constructor', 'toString', 'ai.routing.intro'],
      inactiveReasons: {},
      channels: [{
        id: 'proto-channel',
        label: 'valueOf',
        channelKind: 'system-prompt',
        text: 'PROTO-CONSTRUCTOR-BODY',
        charCount: 22,
        estTokens: 6,
        fragmentKeys: ['constructor', 'toString', 'ai.routing.intro'],
      }],
    };
    globalThis.fetch = vi.fn(async (url: any) => {
      const path = String(url);
      if (path.includes('/api/customization/preview')) {
        return new Response(JSON.stringify(preview), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path.includes('/api/bots') || path.includes('/api/provider-roster')) {
        return new Response(JSON.stringify({ bots: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as any;

    let renderer: TestRenderer.ReactTestRenderer | undefined;
    try {
      await act(async () => { renderer = TestRenderer.create(createElement(CustomizationPage)); });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Fallback labels/hints/gate/channel title render verbatim without pulling Object.prototype values.
      const initialText = collectText(renderer!.toJSON());
      expect(initialText).toContain('Fallback Block Label');
      expect(initialText).toContain('Fallback Block Hint');
      expect(initialText).toContain('Fallback Constructor Label');
      expect(initialText).toContain('Fallback Constructor Gate');
      expect(initialText).toContain('Fallback ToString Label');
      expect(initialText).toContain('Opening note (standard send mode)');
      expect(initialText).not.toContain('function Object');
      expect(initialText).not.toContain('function toString');

      // Typing into search executes the search filter over prototype keys and normal EN labels.
      const searchInput = renderer!.root.findAllByType('input').find(input => input.props.type === 'search')!;
      await act(async () => { searchInput.props.onChange({ target: { value: 'standard send mode' } }); });
      const enSearchText = collectText(renderer!.toJSON());
      expect(enSearchText).toContain('Opening note (standard send mode)');
      expect(enSearchText).not.toContain('Fallback Constructor Label');

      await act(async () => { searchInput.props.onChange({ target: { value: 'PROTO-TOSTRING-BODY' } }); });
      const protoSearchText = collectText(renderer!.toJSON());
      expect(protoSearchText).toContain('Fallback ToString Label');
      expect(protoSearchText).not.toContain('Fallback Constructor Label');
    } finally {
      await act(async () => { renderer?.unmount(); });
      ui.setLocale(originalLocale);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
