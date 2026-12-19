import { createElement, Fragment } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotAgentSection, BotCapabilityList, BotDescriptionControl, BotDefaultsPage, focusBotDefaultsTarget, isBotListHash } from '../src/dashboard/web/bot-defaults-page.js';
import { findBotDefaultsSection, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { BotProfileIdentityFields } from '../src/dashboard/web/bot-profile-ui.js';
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
  it('derives the six capability statuses from the bot and preserves their destinations', async () => {
    const onTabChange = vi.fn();
    const onLocate = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(createElement(BotCapabilityList, {
        bot: {
          ...bot, compiledWiki: { root: '/wiki' }, defaultOncall: { enabled: true, traceDir: '/traces' },
          effectiveSandboxMode: 'scratch', replyCardMode: 'unified', p2pMode: 'topic',
        },
        supportsOncall: true, onTabChange, onLocate,
      }));
    });
    const list = renderer!.root.findByProps({ 'data-bd-cap-list': true });
    const rows = list.findAllByType('button');
    expect(rows.map(row => row.props['data-bd-cap'])).toEqual(['memory', 'traces', 'sandbox', 'cards', 'oncall', 'sessions']);
    expect(rows.map(row => row.findByProps({ className: 'bd-inset-row-status is-on' }).children[1])).toEqual(
      ['On', 'Recording', 'On', 'CardsUnified', 'On', 'SessionsTopic'].map(key => t(`botDefaults.cap${key}`)),
    );
    act(() => rows.forEach(row => row.props.onClick()));
    expect(onTabChange.mock.calls).toEqual([['memory'], ['cards'], ['oncall'], ['sessions']]);
    expect(onLocate.mock.calls).toEqual([['oncall-traces', 'ocTrace.record'], ['sandbox']]);

    await act(async () => renderer!.update(createElement(BotCapabilityList, {
      bot: { ...bot, cliId: 'riff', apiOnly: true },
      supportsOncall: false, onTabChange, onLocate,
    })));
    expect(renderer!.root.findAllByType('button').map(row => row.props['data-bd-cap'])).toEqual(['memory', 'cards', 'sessions']);
    expect(renderer!.root.findAllByProps({ className: 'bd-inset-row-status is-on' })).toHaveLength(0);

    // Retained traceDir with Oncall disabled and oncall_only scope (or whitespace traceDir) must not report Recording.
    for (const defaultOncall of [
      { enabled: false, traceDir: '/retained', traceScope: 'oncall_only' as const },
      { enabled: true, traceDir: '   ' },
    ]) {
      await act(async () => renderer!.update(createElement(BotCapabilityList, {
        bot: { ...bot, defaultOncall },
        supportsOncall: true, onTabChange, onLocate,
      })));
      const tracesRow = renderer!.root.findByProps({ 'data-bd-cap': 'traces' });
      expect(tracesRow.props.className).not.toContain('is-on');
      expect(tracesRow.findByProps({ className: 'bd-inset-row-status' }).children[1]).toBe(t('botDefaults.capOff'));
    }

    // all_chats scope with a configured traceDir reports Recording even when Oncall is disabled.
    await act(async () => renderer!.update(createElement(BotCapabilityList, {
      bot: { ...bot, defaultOncall: { enabled: false, traceDir: '/all-chats', traceScope: 'all_chats' } },
      supportsOncall: true, onTabChange, onLocate,
    })));
    const allChatsTraces = renderer!.root.findByProps({ 'data-bd-cap': 'traces' });
    expect(allChatsTraces.props.className).toContain('is-on');
    expect(allChatsTraces.findByProps({ className: 'bd-inset-row-status is-on' }).children[1]).toBe(t('botDefaults.capRecording'));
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
    publishProviderRosters({ lark: 1, wecom: 0, dingtalk: 0 });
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
    publishProviderRosters({ lark: 1, wecom: 0, dingtalk: 0 });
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

  it('keeps detail actions and summary together with their respective headers', async () => {
    await mountDirectory(`${listHash}?bot=test-bot`);
    const root = renderer!.root;
    const heading = root.findByProps({ className: 'page-heading' });
    const navigation = heading.findByProps({ className: 'bd-heading-title' });
    const actions = heading.findByProps({ className: 'page-heading-actions' });
    expect(navigation.findByType('button').props['data-action']).toBe('back-to-bot-list');
    expect(navigation.findByType(DropdownMenu).props.id).toBe('bd-bot-selector');
    expect(actions.findAll(node => node.type === 'button' && node.props.id === 'bd-refresh')).toHaveLength(1);
    expect(actions.findByType(DropdownMenu).props.ariaLabel).toBe(t('botOnboarding.clone'));
    expect(heading.findAllByType('h1')).toHaveLength(0);
    expect(root.findAllByType('button').some(button => button.props.className?.includes('add-bot-btn'))).toBe(false);

    const identity = root.findByProps({ className: 'bd-profile-head' }).findByProps({ className: 'bd-profile-main' });
    const summary = identity.findByProps({ 'data-bd-summary-strip': true });
    expect(summary.props.className).toContain('bd-summary-inline');
    expect(summary.findAllByType('button').map(button => button.props['data-bd-summary']))
      .toEqual(['agent', 'directory', 'sandbox', 'oncall-self-improve', 'follow']);
    expect(summary.findByProps({ 'data-bd-summary': 'directory' }).props.title).toBeTruthy();
  });

  it('renders each common settings heading immediately above its card', async () => {
    await mountDirectory(`${listHash}?bot=test-bot`);
    const root = renderer!.root;
    for (const section of ['agent', 'working-dir', 'role']) {
      const tile = root.findByProps({ id: `bd-section-${section}` });
      const group = tile.findByProps({ className: 'bd-section' });
      const title = group.findByProps({ className: 'bd-section-title' });
      const card = group.findByProps({ className: 'bd-group-card' });
      expect(group.children).toEqual([title, card]);
    }
    const mentionCard = root.findByProps({ id: 'bd-section-agent' }).findByProps({ className: 'bd-group-card bd-mention-card' });
    expect(mentionCard.findByProps({ className: 'bd-mention-agent-setting' })).toBeDefined();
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
});
