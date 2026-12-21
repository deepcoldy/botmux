import { createElement, Fragment } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotAgentSection, BotOverviewPanel, BotDescriptionControl, BotDefaultsPage, BOT_PROFILE_SHARED_PARTS, focusBotDefaultsTarget, isBotListHash, resolveBotDefaultsTarget } from '../src/dashboard/web/bot-defaults-page.js';
import { BotSectionRail, extractSectionRailTitle } from '../src/dashboard/web/bot-section-rail.js';
import { findBotDefaultsSection, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { BotProfileIdentityFields, BotSettingActions } from '../src/dashboard/web/bot-profile-ui.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { t } from '../src/dashboard/web/ui.js';
import { confirm } from '../src/dashboard/web/confirm-modal.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { createHashChangeHandler, pendingLeavePrompt } from '../src/dashboard/web/leave-guard.js';
import { botDefaultsQueryTransitionSyncable } from '../src/dashboard/web/bot-defaults-route.js';
import { publishProviderRosters } from '../src/dashboard/web/provider-roster.js';

vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: vi.fn(async () => true) }));

const bot: BotDefaultsRow = { larkAppId: 'test-bot', cliId: 'codex', model: 'gpt-5' };
const en = createDashboardTranslator('en');
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'unknown' }))));
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe('Bot configuration grouped settings', () => {
  const overviewProps = () => ({
    bot, active: true, cliLabel: 'Codex', supportsOncall: true,
    onTabChange: vi.fn(), onLocate: vi.fn(), patchBot: vi.fn(), putCardPref: vi.fn(),
  });
  const capability = (id: string) => renderer!.root.findByProps({ 'data-bd-cap': id });
  const switchFor = (id: string) => capability(id).findByProps({ role: 'switch' });

  it('renders the three shortcuts, six real capability states and detailed destinations', async () => {
    const props = overviewProps();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.endsWith('/feishu-mention-agent')
      ? { agent: { cli: 'codex' }, aliases: [] } : { ok: true, role: 'Review code', injectMode: 'once' })));
    await act(async () => {
      renderer = TestRenderer.create(createElement(BotOverviewPanel, {
        ...props,
        bot: { ...bot, compiledWiki: { root: '/wiki' }, defaultOncall: { enabled: true, traceDir: '/traces' },
          effectiveSandboxMode: 'scratch', disableStreamingCard: true, cliPathOverride: '/legacy/codex' },
      }));
    });
    const surface = renderer!.root.findByProps({ 'data-bd-cap-surface': true });
    const ids = ['memory', 'traces', 'sandbox', 'cards', 'oncall', 'mention'];
    expect(surface.findAllByProps({ className: 'bd-cap-cell' }).map(row => row.props['data-bd-cap'])).toEqual(ids);
    expect(ids.map(id => switchFor(id).props['aria-checked'])).toEqual([true, true, true, false, true, true]);
    expect(surface.findAllByType('svg').every(icon => icon.props.stroke === 'currentColor')).toBe(true);
    const quick = renderer!.root.findByProps({ 'data-bd-quick-strip': true });
    expect(quick.findAllByProps({ className: 'bd-qs-v' })[0].children.join('')).toContain('Codex · gpt-5');
    expect(quick.findAllByProps({ className: 'bd-qs-sub' })[2].children).toEqual([t('roles.injectModeOnce')]);
    act(() => quick.findAllByType('button').forEach(button => button.props.onClick()));
    expect(props.onLocate.mock.calls).toEqual([['agent'], ['working-dir'], ['role']]);
    props.onLocate.mockClear();
    act(() => ids.forEach(id => capability(id).findByProps({ className: 'bd-link-act' }).props.onClick()));
    expect(props.onTabChange.mock.calls).toEqual([['memory'], ['cards'], ['oncall']]);
    expect(props.onLocate.mock.calls).toEqual([['oncall-traces', 'ocTrace.record'], ['sandbox'], ['agent', 'entryAgent.feishu']]);
    act(() => renderer!.root.findByProps({ 'data-action': 'overview-open-advanced' }).props.onClick());
    expect(props.onLocate).toHaveBeenLastCalledWith('agent', 'botDefaults.advancedDisclosureTitle');
  });

  it('saves trace, sandbox and card switches through their existing APIs and routes unconfigured traces to setup', async () => {
    const props = overviewProps();
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return Response.json({});
      if (url.endsWith('/traces')) return Response.json({ ok: true, defaultOncall: { enabled: false, traceScope: 'all_chats' } });
      return Response.json({ ok: true, sandbox: true, mode: 'oncall' });
    });
    vi.stubGlobal('fetch', fetch);
    props.putCardPref.mockResolvedValue({ ok: true, body: { ok: true } });
    await act(async () => {
      renderer = TestRenderer.create(createElement(BotOverviewPanel, {
        ...props, bot: { ...bot, defaultOncall: { enabled: false, traceDir: '/traces', traceScope: 'all_chats' } },
      }));
    });
    expect(switchFor('traces').props['aria-checked']).toBe(true);
    await act(async () => switchFor('traces').props.onClick());
    await act(async () => switchFor('sandbox').props.onClick());
    await act(async () => switchFor('cards').props.onClick());
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
      ['/api/bots/test-bot/oncall-self-improvement/traces', { traceDir: '', days: 0, confirmExpiry: false }],
      ['/api/bots/test-bot/sandbox', { mode: 'oncall' }],
    ]);
    expect(props.patchBot.mock.calls).toEqual([
      ['test-bot', { defaultOncall: { enabled: false, traceScope: 'all_chats' } }],
      ['test-bot', { sandbox: true, sandboxMode: 'oncall', effectiveSandboxMode: null }],
    ]);
    expect(props.putCardPref).toHaveBeenCalledWith({ disableStreamingCard: true });
    for (const defaultOncall of [
      { enabled: false, traceDir: '/retained', traceScope: 'oncall_only' as const },
      { enabled: true, traceDir: '   ' },
    ]) {
      await act(async () => renderer!.update(createElement(BotOverviewPanel, { ...props, locked: true, bot: { ...bot, defaultOncall } })));
      expect(switchFor('traces').props['aria-checked']).toBe(false);
      await act(async () => switchFor('traces').props.onClick());
      expect(props.onLocate).toHaveBeenLastCalledWith('oncall-traces', 'ocTrace.record');
    }
    await act(async () => switchFor('sandbox').props.onClick());
    expect(props.onLocate).toHaveBeenLastCalledWith('sandbox');
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(2);
    act(() => renderer!.root.findByProps({ 'data-action': 'overview-open-advanced' }).props.onClick());
    expect(props.onTabChange).toHaveBeenLastCalledWith('advanced');
  });

  it('uses text actions for renaming and editing the bio without an empty preview', async () => {
    const onEdit = vi.fn();
    const description = 'An existing bio';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      primaryLang: 'en_us', languages: [{ lang: 'en_us', description }],
    }))));
    await act(async () => {
      renderer = TestRenderer.create(createElement(Fragment, null,
        createElement(BotProfileIdentityFields, {
          name: 'Bot', cli: 'codex', editing: false, draft: '', busy: false,
          onEdit, onDraft: vi.fn(), onSave: vi.fn(), status: null,
        }),
        createElement(BotDescriptionControl, { bot }),
      ));
    });
    const rename = renderer!.root.findByProps({ 'data-action': 'edit-bot-name' });
    const bio = () => renderer!.root.findByProps({ 'data-action': 'edit-bot-description' });
    expect(rename.children).toEqual([t('botDefaults.renameAction')]);
    act(() => rename.props.onClick());
    expect(onEdit).toHaveBeenCalledWith(true);
    expect(bio().children).toEqual([t('botDefaults.descriptionAddAction')]);
    expect(renderer!.root.findByProps({ className: 'bd-description-preview-row' }).children).toEqual([bio()]);

    await act(async () => bio().props.onClick());
    expect(bio().children).toEqual([t('botDefaults.descriptionEditAction')]);
    expect(renderer!.root.findByProps({ 'data-description-preview': true }).children).toEqual([description]);
  });

  function renderAgent(row: BotDefaultsRow, filters: { modifiedOnly?: boolean; filterQuery?: string } = {}) {
    return createElement(BotAgentSection, {
      key: row.larkAppId, bot: row, sessionFallback: 'codex', ...filters,
      cliState: { options: [], ttadkModelDefault: '', ttadkModelSuggestions: [] }, patchBot: vi.fn(),
    });
  }

  const disclosure = () => renderer!.root.findByType('details');

  it.each([
    { cliPathOverride: '/legacy/codex' },
    { turnInactivityTimeoutMs: 60_000 },
  ])('keeps advanced settings closed for an existing override (%o)', async override => {
    const configured = { ...bot, ...override };
    await act(async () => { renderer = TestRenderer.create(renderAgent(configured)); });
    expect(disclosure().props.open).toBe(false);
    expect(disclosure().findByProps({ 'data-input': 'agentInactivityTimeout' })).toBeDefined();
    expect(disclosure().findAllByProps({ 'data-action': 'save-agent' })).toHaveLength(0);
    expect(disclosure().findByType('summary').findByProps({ className: 'bd-disclosure-count' }).children)
      .toEqual([t('botDefaults.advancedDisclosureModified', { count: 1 })]);

    act(() => disclosure().props.onToggle({ currentTarget: { open: true } }));
    expect(disclosure().props.open).toBe(true);

    await act(async () => renderer!.update(renderAgent({ ...configured, larkAppId: 'another-bot' })));
    expect(disclosure().props.open).toBe(false);
  });

  it('opens for modified-only when the bot has configured advanced items', async () => {
    await act(async () => { renderer = TestRenderer.create(renderAgent(bot, { modifiedOnly: true })); });
    expect(disclosure().props.open).toBe(false);

    const configured = { ...bot, turnInactivityTimeoutMs: 60_000 };
    await act(async () => renderer!.update(renderAgent(configured)));
    expect(disclosure().props.open).toBe(false);

    await act(async () => renderer!.update(renderAgent(configured, { modifiedOnly: true })));
    expect(disclosure().props.open).toBe(true);
    act(() => disclosure().props.onToggle({ currentTarget: { open: false } }));
    expect(disclosure().props.open).toBe(false);
  });

  it('opens when the filter matches text inside the advanced disclosure', async () => {
    const label = t('botDefaults.agentInactivityTimeout');
    vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
    vi.stubGlobal('MutationObserver', class {
      observe() {}
      disconnect() {}
    });
    const body = {
      ownerDocument: {
        createTreeWalker: () => {
          let visited = false;
          return {
            currentNode: { textContent: label },
            nextNode: () => { if (visited) return null; visited = true; return {}; },
          };
        },
      },
    };
    await act(async () => {
      renderer = TestRenderer.create(renderAgent(bot, { filterQuery: 'unrelated search' }), {
        createNodeMock: element => element.props.className === 'bd-disclosure-body' ? body : null,
      });
    });
    expect(disclosure().props.open).toBe(false);
    await act(async () => renderer!.update(renderAgent(bot, { filterQuery: label })));
    expect(disclosure().props.open).toBe(true);
  });

  it('reveals every ancestor disclosure before scrolling to a deep-linked field', () => {
    class Details {
      open = false;
      constructor(public parentElement: Details | null) {}
    }
    const outer = new Details(null);
    const inner = new Details(outer);
    const section = findBotDefaultsSection('agent')!;
    const field = 'botDefaults.agentInactivityTimeout';
    const scrollIntoView = vi.fn(() => expect([inner.open, outer.open]).toEqual([true, true]));
    const target = {
      parentElement: inner, style: {}, scrollIntoView, closest: () => null,
      classList: { add: vi.fn(), remove: vi.fn() },
    };
    const fieldLabel = { textContent: en(field), closest: () => target };
    vi.stubGlobal('HTMLDetailsElement', Details);
    vi.stubGlobal('document', {
      getElementById: (id: string) => id === 'bd-section-agent' ? { querySelectorAll: () => [fieldLabel] } : null,
      querySelector: () => null,
    });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }), setTimeout: vi.fn() });
    focusBotDefaultsTarget({ tab: 'common', section, field }, en, 'lark');
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'instant', block: 'center' });
  });
});

describe('Bot directory navigation', () => {
  const listHash = '#/bot-defaults';
  const secondBotHash = `${listHash}?bot=cli_beta`;
  const directoryBots: BotDefaultsRow[] = [
    { ...bot, botName: 'Alpha', compiledWiki: { root: '/wiki' }, defaultOncall: { enabled: true, traceDir: '/traces' } },
    { larkAppId: 'cli_beta', botName: 'Beta', cliId: 'claude-code', model: 'sonnet', online: false },
  ];

  afterEach(() => {
    vi.mocked(confirm).mockClear();
    publishProviderRosters({ lark: 1, wecom: 0 });
  });

  it('uses the directory only for the route without detail parameters', () => {
    expect(isBotListHash(listHash)).toBe(true);
    expect(isBotListHash(`${listHash}?unrelated=1`)).toBe(true);
    for (const query of ['bot=a', 'provider=wecom', 'tab=memory', 'section=agent', 'field=model', 'action=revert-direct', 'open', 'bot=']) {
      expect(isBotListHash(`${listHash}?${query}`)).toBe(false);
    }
    expect(isBotListHash('')).toBe(false);
    expect(isBotListHash('#/bot-defaults-other')).toBe(false);
  });

  async function mountDirectory(hash = listHash) {
    const entries = [hash];
    const events = new EventTarget();
    const initialLocation = { pathname: '/', search: '' };
    let index = 0;
    let notifiedHash = hash;
    const location = {
      ...initialLocation,
      get hash() { return entries[index]; },
      set hash(value: string) { entries.splice(++index, entries.length, value); },
    };
    const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
      entries[index] = url.slice(url.indexOf('#'));
    });
    vi.stubGlobal('location', location);
    vi.stubGlobal('history', { state: null, replaceState });
    vi.stubGlobal('window', Object.assign(events, { requestAnimationFrame: vi.fn() }));
    const route = vi.fn();
    const shell = createHashChangeHandler({
      applyLocale: () => false, route, canSyncSameRoute: botDefaultsQueryTransitionSyncable,
    });
    events.addEventListener('hashchange', event => shell(event as HashChangeEvent));
    const notifyNavigation = async () => {
      const oldURL = `http://localhost/${notifiedHash}`;
      notifiedHash = location.hash;
      await act(async () => events.dispatchEvent(Object.assign(new Event('hashchange'), { oldURL })));
    };
    publishProviderRosters({ lark: 1, wecom: 0 });
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input);
      const response = url === '/api/bots' ? { bots: directoryBots }
        : url.endsWith('/memory') ? {
          ok: true, enabled: true, source: 'bot', root: '/wiki', entries: [],
          stats: { pageCount: 0, inboxCount: 0, pendingTraceCount: 0, lastCompiledAt: null },
          autoCompile: { enabled: false, intervalMinutes: 60 },
        } : { ok: true };
      return new Response(JSON.stringify(response));
    }));
    await act(async () => { renderer = TestRenderer.create(createElement(BotDefaultsPage)); });
    return {
      location, entries, replaceState, notifyNavigation, route,
      back: async () => { index--; await notifyNavigation(); },
    };
  }

  const rows = () => renderer!.root.findAll(node => node.type === 'button' && node.props['data-bot-list-row']);
  const selector = () => renderer!.root.findAllByType(DropdownMenu).find(node => node.props.id === 'bd-bot-selector');
  const goToDirectory = () => act(async () => {
    renderer!.root.findByProps({ 'data-action': 'back-to-bot-list' }).props.onClick();
  });

  it('keeps the bare hash, filters rows, pushes detail, and returns through Back or the page button', async () => {
    const nav = await mountDirectory();
    const root = renderer!.root;
    expect(root.findByType('h1').children).toEqual([t('botDefaults.listTitle')]);
    expect(root.findByProps({ className: 'bd-dir-count' }).children).toEqual(['2']);
    expect(root.findAllByType('button').some(button => button.props.className?.includes('add-bot-btn'))).toBe(true);
    expect(rows()).toHaveLength(2);
    expect(selector()).toBeUndefined();
    expect(nav.location.hash).toBe(listHash);
    expect(nav.replaceState).not.toHaveBeenCalled();

    const search = root.findByProps({ 'data-input': 'botListSearch' });
    const searchFor = (value: string) => act(async () => search.props.onChange({ currentTarget: { value } }));
    for (const query of ['Beta', 'cli_beta', 'CLAUDE-code', 'sonnet']) {
      await searchFor(query);
      expect(rows().map(row => row.props['data-bot-list-row'])).toEqual(['lark:cli_beta']);
    }
    await searchFor('lark');
    expect(rows()).toHaveLength(2);
    await searchFor('missing');
    expect(rows()).toHaveLength(0);
    expect(root.findByProps({ className: 'empty' }).children).toEqual([t('botDefaults.listEmptyMatch')]);
    await searchFor('sonnet');

    await act(async () => rows()[0].props.onClick());
    await nav.notifyNavigation();
    expect(nav.entries).toEqual([listHash, secondBotHash]);
    expect(rows()).toHaveLength(0);
    expect(selector()?.props).toMatchObject({ value: 'lark:cli_beta', searchable: true });
    await nav.back();
    expect(rows()).toHaveLength(2);
    expect(nav.location.hash).toBe(listHash);
    expect(nav.replaceState).not.toHaveBeenCalled();

    await act(async () => rows()[1].props.onClick());
    await nav.notifyNavigation();
    await goToDirectory();
    await nav.notifyNavigation();
    expect(nav.entries).toEqual([listHash, secondBotHash, listHash]);
    expect(rows()).toHaveLength(2);
    expect(nav.route).not.toHaveBeenCalled();
    expect(nav.replaceState).not.toHaveBeenCalled();
  });

  it('shows migration guidance for a legacy DingTalk link and lets the selector leave it', async () => {
    const nav = await mountDirectory(`${listHash}?provider=dingtalk&bot=legacy`);
    expect(renderer!.root.findByProps({ 'data-dingtalk-migration': true })).toBeDefined();
    await act(async () => selector()?.props.onChange('lark:cli_beta'));
    expect(nav.location.hash).toBe(secondBotHash);
    expect(renderer!.root.findAllByProps({ 'data-dingtalk-migration': true })).toEqual([]);
    expect(selector()?.props.value).toBe('lark:cli_beta');
  });

  it('keeps detail actions and summary together with their respective headers', async () => {
    await mountDirectory(`${listHash}?bot=test-bot`);
    const root = renderer!.root;
    expect(root.findAllByProps({ className: 'page-heading' })).toHaveLength(0);
    const heading = root.findByProps({ className: 'bd-profile-head bd-page-top' });
    const navigation = heading.findByProps({ className: 'bd-page-top-left' });
    const actions = heading.findByProps({ className: 'bd-page-top-actions' });
    expect(navigation.findByProps({ 'data-action': 'back-to-bot-list' })).toBeDefined();
    const selector = navigation.findByType(DropdownMenu);
    expect(selector.props).toMatchObject({ id: 'bd-bot-selector', label: t('botDefaults.switchBot'), searchable: true });
    expect(navigation.findByProps({ className: 'bd-avatar-slot' })).toBeDefined();
    expect(navigation.findByProps({ 'data-bot-name': true })).toBeDefined();
    expect(navigation.findByProps({ className: 'bd-meta-ok' })).toBeDefined();
    expect(actions.findAll(node => node.type === 'button' && node.props.id === 'bd-refresh')).toHaveLength(1);
    expect(actions.findByType(DropdownMenu).props.ariaLabel).toBe(t('botOnboarding.clone'));
    expect(actions.findByProps({ 'data-action': 'edit-bot-description' }).children).toEqual([t('botDefaults.editProfile')]);
    expect(root.findAllByType('button').some(button => button.props.className?.includes('add-bot-btn'))).toBe(false);
    expect(root.findByProps({ id: 'bd-tab-overview' }).props['aria-selected']).toBe(true);
    expect(root.findByProps({ id: 'bd-panel-overview' }).props.hidden).toBe(false);
    expect(root.findByProps({ className: 'bd-tab-bar-end' }).findByProps({ className: 'bd-filter-bar' })).toBeDefined();

    const identity = heading.findByProps({ className: 'bd-page-sub' });
    const summary = identity.findByProps({ 'data-bd-summary-strip': true });
    expect(summary.props.className).toContain('bd-summary-inline');
    expect(summary.findAllByType('button').map(button => button.props['data-bd-summary']))
      .toEqual(['agent', 'directory', 'sandbox', 'oncall-self-improve', 'follow']);
    expect(summary.findByProps({ 'data-bd-summary': 'directory' }).props.title).toBeTruthy();
  });

  it('renders common settings in route 1B single-column reading order with independent mention group', async () => {
    await mountDirectory(`${listHash}?bot=test-bot&tab=common`);
    const root = renderer!.root;
    const panel = root.findByProps({ id: 'bd-panel-common' });
    expect(panel.findByProps({ 'data-bd-rail-layout': true })).toBeDefined();
    const grid = panel.findByProps({ className: 'bd-tab-grid bd-tab-grid-rail bd-common-grid' });
    const directIds = grid.children
      .filter((child): child is TestRenderer.ReactTestInstance => typeof child !== 'string' && typeof child.props?.id === 'string')
      .map(child => child.props.id);
    expect(directIds).toEqual([
      'bd-section-agent',
      'bd-section-working-dir',
      'bd-section-role',
      'bd-section-feishu-mention',
    ]);
    for (const section of ['agent', 'working-dir', 'role']) {
      const tile = root.findByProps({ id: `bd-section-${section}` });
      const group = tile.findByProps({ className: 'bd-section' });
      const title = group.findByProps({ className: 'bd-section-title' });
      const card = group.findByProps({ className: 'bd-group-card' });
      expect(group.children).toEqual([title, card]);
    }
    expect(root.findByProps({ id: 'bd-section-agent' }).findAllByProps({ className: 'bd-mention-group' })).toHaveLength(0);
    const mentionGroup = root.findByProps({ id: 'bd-section-feishu-mention' });
    const mentionCard = mentionGroup.findByProps({ className: 'bd-group-card bd-mention-card' });
    expect(mentionCard.findByProps({ className: 'bd-mention-agent-setting' })).toBeDefined();
  });

  it('resolves entryAgent.feishu deep link to the standalone mention section and hides rail with fewer than two items', async () => {
    const mentionNode = { classList: { contains: (cls: string) => cls === 'bd-mention-group' } } as unknown as HTMLElement;
    const agentNode = { querySelector: () => null } as unknown as HTMLElement;
    const doc = {
      getElementById: (id: string) => id === 'bd-section-agent' ? agentNode
        : id === 'bd-section-feishu-mention' ? mentionNode : null,
    };
    const resolved = resolveBotDefaultsTarget(
      { tab: 'common', section: findBotDefaultsSection('agent')!, field: 'entryAgent.feishu' },
      doc,
      en,
      'lark',
    );
    expect(resolved.target).toBe(mentionNode);
    expect(resolved.block).toBe('start');

    expect(createDashboardTranslator('zh')('botDefaults.railTitle')).toBe('本页分组');
    expect(en('botDefaults.railTitle')).toBe('On this page');

    const onSelect = vi.fn();
    const itemA = { id: 'bd-section-agent', label: '大脑与模型', target: agentNode };
    const itemB = { id: 'bd-section-working-dir', label: '工作目录', target: mentionNode };
    await act(async () => {
      renderer = TestRenderer.create(createElement(BotSectionRail, { items: [itemA], activeId: itemA.id, onSelect }));
    });
    expect(renderer!.toJSON()).toBeNull();

    await act(async () => {
      renderer!.update(createElement(BotSectionRail, { items: [itemA, itemB], activeId: itemA.id, onSelect }));
    });
    const buttons = renderer!.root.findAllByProps({ className: 'bd-section-rail-item' })
      .concat(renderer!.root.findAllByProps({ className: 'bd-section-rail-item is-active' }));
    expect(buttons).toHaveLength(2);
    expect(renderer!.root.findByProps({ 'data-rail-target': itemA.id }).props['aria-current']).toBe('location');
    act(() => renderer!.root.findByProps({ 'data-rail-target': itemB.id }).props.onClick());
    expect(onSelect).toHaveBeenCalledWith(itemB);

    const mockHeading = {
      querySelector: (sel: string) => sel === '.bd-field-title-text' ? { textContent: '  工作目录  ' } : null,
      textContent: '工作目录 ?',
    } as unknown as HTMLElement;
    expect(extractSectionRailTitle(mockHeading)).toBe('工作目录');
  });

  it.each([['zh', '长期记忆'], ['en', 'Long-term memory']] as const)(
    'uses plain language for the common memory entry in %s',
    (locale, title) => {
      const tr = createDashboardTranslator(locale);
      expect(tr('botDefaults.compiledWikiEntry')).toBe(title);
      expect(tr('botDefaults.compiledWikiEntryHelp')).not.toMatch(/Compiled Wiki|L1/i);
    },
  );

  it('keeps a cancelled memory draft and returns after confirmation', async () => {
    const detailHash = `${listHash}?bot=test-bot&tab=memory`;
    const nav = await mountDirectory(detailHash);
    const panel = renderer!.root.findByProps({ id: 'bd-panel-memory' });
    const add = panel.findAllByType('button').find(button => button.children.includes(t('botMemory.add')))!;
    await act(async () => add.props.onClick());
    await act(async () => panel.findByType('textarea').props.onChange({ target: { value: 'Unsaved note' } }));
    expect(pendingLeavePrompt()).not.toBeNull();

    vi.mocked(confirm).mockResolvedValueOnce(false);
    await goToDirectory();
    expect(nav.location.hash).toBe(detailHash);
    expect(panel.findByType('textarea').props.value).toBe('Unsaved note');
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: t('botMemory.discard'), danger: true }));

    await goToDirectory();
    await nav.notifyNavigation();
    expect(nav.entries).toEqual([detailHash, listHash]);
    expect(rows()).toHaveLength(2);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(pendingLeavePrompt()).toBeNull();
  });

  it('marks untouched common save actions as clean without disabling clicks, and activates on edit', async () => {
    const onSave = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(createElement(Fragment, null,
        createElement(BotSettingActions, { action: 'save-clean', label: 'Save', busy: false, dirty: false, onSave }),
        createElement(BotSettingActions, { action: 'save-dirty', label: 'Save', busy: false, dirty: true, onSave }),
        createElement(BotSettingActions, { action: 'save-default', label: 'Save', busy: false, onSave }),
      ));
    });
    const cleanBtn = renderer!.root.findByProps({ 'data-action': 'save-clean' });
    expect(cleanBtn.props['data-state']).toBe('clean');
    expect(cleanBtn.props.disabled).toBe(false);
    act(() => cleanBtn.props.onClick());
    expect(onSave).toHaveBeenCalledOnce();
    expect(renderer!.root.findByProps({ 'data-action': 'save-dirty' }).props['data-state']).toBeUndefined();
    expect(renderer!.root.findByProps({ 'data-action': 'save-default' }).props['data-state']).toBeUndefined();

    await act(async () => renderer!.unmount());
    await act(async () => {
      renderer = TestRenderer.create(createElement(BOT_PROFILE_SHARED_PARTS.WorkingDirSection, {
        bot: { ...bot, defaultWorkingDir: '/repo' },
        patchBot: vi.fn(),
        putCardPref: vi.fn(),
        onOpenTraces: vi.fn(),
        onOpenMemory: vi.fn(),
      }));
    });
    const saveWd = () => renderer!.root.findByProps({ 'data-action': 'save-working-dir' });
    expect(saveWd().props['data-state']).toBe('clean');
    expect(saveWd().props.disabled).toBe(false);
    expect(renderer!.root.findByProps({ 'data-action': 'open-traces' })).toBeDefined();
    expect(renderer!.root.findByProps({ 'data-action': 'open-memory' })).toBeDefined();
    await act(async () => renderer!.root.findByProps({ 'data-input': 'workingDir' }).props.onChange({ currentTarget: { value: '/repo-next' } }));
    expect(saveWd().props['data-state']).toBeUndefined();
    await act(async () => renderer!.root.findByProps({ 'data-input': 'workingDir' }).props.onChange({ currentTarget: { value: '/repo' } }));
    expect(saveWd().props['data-state']).toBe('clean');

    await act(async () => renderer!.unmount());
    await act(async () => {
      renderer = TestRenderer.create(createElement(BotAgentSection, {
        bot, sessionFallback: 'codex',
        cliState: { options: [], ttadkModelDefault: '', ttadkModelSuggestions: [] },
        patchBot: vi.fn(),
      }));
    });
    const saveAgent = () => renderer!.root.findByProps({ 'data-action': 'save-agent' });
    expect(saveAgent().props['data-state']).toBe('clean');
    expect(saveAgent().props.disabled).toBe(false);
    await act(async () => renderer!.root.findByProps({ dataInput: 'agentReasoningEffort' }).props.onChange('high'));
    expect(saveAgent().props['data-state']).toBeUndefined();
  });
});
