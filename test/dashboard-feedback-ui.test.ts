import { createElement, useState } from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BOT_PROFILE_SHARED_PARTS, BotDefaultsCard } from '../src/dashboard/web/bot-defaults-page.js';
import { botDefaultsSectionDomId, type BotDefaultsRow, type BotDefaultsTab } from '../src/dashboard/web/bot-defaults.js';
import type { PatchBot } from '../src/dashboard/web/bot-defaults-page.js';
import { __testOnly_resetGroupsSnapshotCache } from '../src/dashboard/web/groups-api.js';
import { t, ui } from '../src/dashboard/web/ui.js';
import { BotProfileRequestContext } from '../src/dashboard/web/wecom-bot-config.js';
import { validateWecomMessageConfig } from '../src/im/wecom/config/message-config.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';

const appId = 'cli_feedback_fixture';
const url = `/api/bots/${appId}/feedback`;
const initialBot: BotDefaultsRow = { larkAppId: appId, botName: 'Fixture', cliId: 'codex', defaultOncall: { enabled: true } };
const cliState = { options: [], ttadkModelDefault: '', ttadkModelSuggestions: [] };
const originalLocale = ui.locale;
let mounted: TestRenderer.ReactTestRenderer | undefined;

const defaultPolicy = {
  enabled: true, audience: 'everyone', buttonAlign: 'right',
  visibleSemantics: ['positive', 'negative'],
  buttons: [
    { key: 'good', label: 'Good', semantic: 'positive' },
    { key: 'wrong', label: 'Wrong', semantic: 'negative' },
  ],
  negativeFollowup: { comment: { placeholder: 'What went wrong?', maxLength: 375 } },
} as const;

function setTestLocale(locale: typeof originalLocale) {
  vi.stubGlobal('window', { localStorage: { setItem() {} } });
  vi.stubGlobal('document', { documentElement: {} });
  ui.setLocale(locale);
  vi.unstubAllGlobals();
}

beforeEach(() => {
  setTestLocale('en');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  __testOnly_resetGroupsSnapshotCache();
});
afterEach(async () => {
  if (mounted) await act(async () => mounted?.unmount());
  mounted = undefined;
  vi.unstubAllGlobals();
  setTestLocale(originalLocale);
});

function action(root: ReactTestInstance, name: string) {
  return root.findByProps({ 'data-action': name });
}

function input(root: ReactTestInstance, name: string) {
  return root.findByProps({ 'data-input': name });
}

async function change(node: ReactTestInstance, value: string) {
  await act(async () => node.props.onChange({ currentTarget: { value } }));
}

function getTile(id: string) {
  return mounted!.root.findByProps({ id: botDefaultsSectionDomId(id) });
}

const reviewerWarnings = { unresolved: ['reviewer@example.com'], transient: ['busy@example.com'] };

function warningLines(root: ReactTestInstance) {
  return root.findAllByProps({ className: 'bd-feedback-warning' })
    .flatMap(node => node.findAllByType('p').map(line => line.children.join('')));
}

it('keeps the disabled form visible, activates on edits, and saves an explicit switch-off', async () => {
  const request = vi.fn(async (_method: string, _path: string, body: unknown) => ({
    ok: true, status: 200, body: { ok: true, feedback: JSON.parse((body as { feedback: string }).feedback) },
  }));
  function Profile() {
    const [bot, setBot] = useState(initialBot);
    const patchBot: PatchBot = (_, patch) => setBot(current => typeof patch === 'function' ? patch(current) : { ...current, ...patch });
    return createElement(BotProfileRequestContext.Provider, { value: request },
      createElement(BOT_PROFILE_SHARED_PARTS.FeedbackSettingsSection, {
        active: true, bot, patchBot, supportsChatOverrides: false, supportsExtensions: false,
      }));
  }
  await act(async () => { mounted = TestRenderer.create(createElement(Profile)); });
  const root = mounted!.root;
  const toggle = () => action(root, 'toggle-feedback');
  const switchOff = () => act(async () => toggle().props.onChange({ currentTarget: { checked: false } }));
  const audience = root.findByProps({ 'data-field': 'feedback-audience' });
  const assertEnabled = () => {
    expect(toggle().props.checked).toBe(true);
    expect(action(root, 'save-feedback-policy').props.disabled).toBe(false);
  };

  expect(toggle().props.checked).toBe(false);
  expect(root.findByProps({ className: 'bd-feedback-fields is-disabled-preview' })).toBeDefined();
  expect(input(root, 'feedback-custom-reason')).toBeDefined();
  await act(async () => audience.findByProps({ value: 'requester' }).props.onClick());
  assertEnabled();

  await switchOff();
  await act(async () => audience.findByProps({ value: 'reviewers' }).props.onChange());
  assertEnabled();

  await switchOff();
  await change(input(root, 'feedback-reviewer'), 'reviewer@example.com');
  await act(async () => action(root, 'add-feedback-reviewers').parent!.props.onSubmit({ preventDefault() {} }));
  assertEnabled();

  await switchOff();
  const preset = root.findByProps({ className: 'bd-feedback-presets' }).findAllByType('button')[0];
  await act(async () => preset.props.onClick());
  assertEnabled();

  await switchOff();
  await change(input(root, 'feedback-custom-reason'), 'Better evidence');
  await act(async () => action(root, 'add-feedback-reason').parent!.props.onSubmit({ preventDefault() {} }));
  assertEnabled();

  await switchOff();
  const checks = root.findByProps({ className: 'bd-feedback-checks' }).findAllByType('input');
  for (const checkbox of [checks[0], checks.at(-1)!]) {
    await act(async () => checkbox.props.onChange({ currentTarget: { checked: !checkbox.props.checked } }));
    assertEnabled();
    await switchOff();
  }

  expect(input(root, 'feedback-custom-reason')).toBeDefined();
  await act(async () => action(root, 'save-feedback-policy').props.onClick());
  expect(request).toHaveBeenCalledExactlyOnceWith('PUT', url, { feedback: '{"enabled":false}' });
  expect(toggle().props.checked).toBe(false);
  expect(root.findByProps({ className: 'bd-feedback-fields is-disabled-preview' })).toBeDefined();
});

it('saves the Oncall preset with reviewers and synchronizes confirmed saves in both directions', async () => {
  vi.stubGlobal('fetch', vi.fn(async (value: unknown) => String(value).includes('/oncall-self-improvement')
    ? Response.json({ candidates: [], proposals: [] })
    : Response.json({})));
  const request = vi.fn(async (_method: string, _path: string, body: unknown) => {
    const { feedback } = body as { feedback: string };
    const policy = JSON.parse(feedback);
    const warnings = policy.audience === 'reviewers' ? reviewerWarnings : undefined;
    return { ok: true, status: 200, body: { ok: true, feedback: policy, reviewerWarnings: warnings } };
  });
  const send = (method: string, path: string, body?: unknown) => path === url
    ? request(method, path, body)
    : Promise.resolve({ ok: true, status: 200, body: { candidates: [], proposals: [] } });
  const locate = vi.fn();
  const patch = vi.fn();
  function Profile() {
    const [bot, setBot] = useState(initialBot);
    const [activeTab, setTab] = useState<BotDefaultsTab>('oncall');
    const patchBot: PatchBot = (id, change) => {
      patch(id, change);
      setBot(current => typeof change === 'function' ? change(current) : { ...current, ...change });
    };
    return createElement(BotProfileRequestContext.Provider, { value: send },
      createElement(BotDefaultsCard, {
        bot, bots: [], cliState, patchBot, brandEnabled: true, activeTab, onTabChange: setTab,
        onLocate: id => { locate(id); if (id === 'feedback') setTab('cards'); },
        filterQuery: '', modifiedOnly: false, onFilterQuery: vi.fn(), onModifiedOnly: vi.fn(), onClearFilter: vi.fn(),
      }));
  }

  await act(async () => { mounted = TestRenderer.create(createElement(Profile)); });
  const oncall = getTile('oncall-feedback');
  expect(oncall.findByType('h3').findAllByType('span').some(span => span.children.includes(t('botDefaults.oncallFeedbackTitle')))).toBe(true);
  await act(async () => action(oncall, 'apply-oncall-feedback-preset').props.onClick());
  await act(async () => action(oncall, 'save-feedback-policy').props.onClick());
  expect(request).not.toHaveBeenCalled();
  expect(oncall.findAllByProps({ role: 'status' }).some(node => node.children.includes(t('botDefaults.feedbackReviewersRequired')))).toBe(true);

  const reviewer = input(oncall, 'feedback-reviewer');
  await change(reviewer, 'reviewer@example.com; busy@example.com; invalid');
  const add = action(oncall, 'add-feedback-reviewers');
  await act(async () => add.parent!.props.onSubmit({ preventDefault() {} }));
  expect(reviewer.props['aria-invalid']).toBe(true);
  await change(reviewer, '');
  await act(async () => action(oncall, 'save-feedback-policy').props.onClick());
  expect(request).toHaveBeenCalledTimes(1);
  const [method, path, body] = request.mock.calls[0];
  expect([method, path]).toEqual(['PUT', url]);
  const feedback = JSON.parse((body as { feedback: string }).feedback);
  expect(feedback).toEqual({
    enabled: true, audience: 'reviewers', reviewers: ['reviewer@example.com', 'busy@example.com'], allowReselect: false,
    negativeFollowup: {
      reasons: [
        { key: 'wrong_cause', label: 'Wrong root cause' }, { key: 'missed', label: 'Missed the real issue' },
        { key: 'noise', label: 'Just noise' }, { key: 'outdated', label: 'Outdated knowledge' },
      ],
      comment: { enabled: true, required: false },
    },
  });
  expect(() => normalizeFeedbackPolicy(feedback)).not.toThrow();
  expect(patch).toHaveBeenCalledWith(appId, { feedback });
  expect(oncall.findByProps({ className: 'is-warning' }).findByType('button').props['aria-label']).toContain('reviewer@example.com');
  expect(oncall.findByProps({ className: 'bd-feedback-warning' }).props.role).toBe('alert');
  expect(warningLines(oncall)).toEqual([
    t('botDefaults.feedbackReviewerUnresolved', { emails: 'reviewer@example.com' }),
    t('botDefaults.feedbackReviewerTransient', { emails: 'busy@example.com' }),
  ]);

  await act(async () => action(oncall, 'open-feedback-advanced').props.onClick());
  expect(locate).toHaveBeenCalledWith('feedback');
  expect(mounted!.root.findByProps({ id: 'bd-panel-cards' }).props.hidden).toBe(false);
  const cards = getTile('feedback');
  expect(JSON.parse(input(cards, 'feedback-default-json').props.value)).toEqual(feedback);
  expect(input(cards, 'feedback-reviewer')).toBeDefined();
  expect(warningLines(cards)).toEqual(warningLines(oncall));
  await act(async () => cards.findByProps({ className: 'is-warning' }).findByType('button').props.onClick());
  expect(cards.findAllByProps({ className: 'is-warning' })).toHaveLength(0);
  expect(warningLines(cards)).toEqual([t('botDefaults.feedbackReviewerTransient', { emails: 'busy@example.com' })]);
  const cardsEveryone = cards.findByProps({ 'data-field': 'feedback-audience' }).findByProps({ value: 'everyone' });
  await act(async () => cardsEveryone.props.onChange());
  expect(warningLines(cards)).toHaveLength(0);

  await change(input(cards, 'feedback-default-json'), JSON.stringify(defaultPolicy));
  await act(async () => action(cards, 'save-feedback-json').props.onClick());
  expect(request).toHaveBeenCalledWith('PUT', url, { feedback: expect.any(String) });
  expect(patch).toHaveBeenLastCalledWith(appId, { feedback: { ...defaultPolicy, reviewers: [] } });
  await act(async () => mounted!.root.findByProps({ id: 'bd-tab-oncall' }).props.onClick());
  const everyone = oncall.findByProps({ 'data-field': 'feedback-audience' }).findByProps({ value: 'everyone' });
  expect(everyone.props.checked).toBe(true);
  expect(oncall.findAllByProps({ 'data-input': 'feedback-reviewer' })).toHaveLength(0);

  const requester = oncall.findByProps({ 'data-field': 'feedback-audience' }).findByProps({ value: 'requester' });
  await act(async () => requester.props.onChange());
  await act(async () => action(oncall, 'save-feedback-policy').props.onClick());
  const visualSave = JSON.parse((request.mock.calls.at(-1)![2] as { feedback: string }).feedback);
  expect(visualSave).toMatchObject({
    audience: 'requester', reviewers: [], buttons: defaultPolicy.buttons, buttonAlign: 'right',
    visibleSemantics: defaultPolicy.visibleSemantics, negativeFollowup: defaultPolicy.negativeFollowup,
  });
});

it('loads a chat override on selection and keeps both JSON editors independent', async () => {
  const chatId = 'oc_first';
  const otherChat = 'oc_second';
  const originalOverride = { allowReselect: true };
  const presetPolicy = normalizeFeedbackPolicy({ ...defaultPolicy, audience: 'reviewers', reviewers: ['on_default'] });
  let returnedOverride: object | null = originalOverride;
  const fetcher = vi.fn(async (request: unknown) => {
    const path = String(request);
    if (path === '/api/groups') return Response.json({
      chats: [chatId, otherChat].map(id => ({ chatId: id, name: id, memberBots: [{ larkAppId: appId, inChat: true }] })),
    });
    if (path.includes('/feedback/effective?')) return Response.json({ ok: true, trace: {
      reason: 'enabled', effective: presetPolicy, sources: { enabled: 'bot', allowReselect: 'chat' },
      layers: { bot: presetPolicy, ...(path.endsWith(chatId) && returnedOverride ? { chat: returnedOverride } : {}) },
    } });
    throw new Error(`Unexpected fetch: ${path}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const request = vi.fn(async (_method: string, _path: string, body: unknown) => {
    returnedOverride = (body as { feedback: object }).feedback;
    return { ok: true, status: 200, body: { ok: true, feedback: returnedOverride, reviewerWarnings } };
  });
  const patchBot = vi.fn();
  await act(async () => {
    mounted = TestRenderer.create(createElement(BotProfileRequestContext.Provider, { value: request },
      createElement(BOT_PROFILE_SHARED_PARTS.FeedbackSettingsSection, {
        active: true, bot: { ...initialBot, feedback: presetPolicy }, patchBot, supportsExtensions: false,
      })));
  });
  const root = mounted!.root;
  const defaultJson = () => input(root, 'feedback-default-json').props.value;
  const chatJson = () => input(root, 'feedback-chat-json').props.value;
  const savedDefault = defaultJson();
  const selection = input(root, 'feedback-chat');
  expect(root.findByProps({ className: 'bd-feedback-advanced bd-feedback-chat-overrides' }).type).toBe('section');
  expect(root.findByType('details').props.open).toBeUndefined();
  await change(selection, chatId);
  expect(fetcher).toHaveBeenCalledWith(`${url}/effective?chatId=${chatId}`, expect.objectContaining({ signal: expect.anything() }));
  expect(JSON.parse(chatJson())).toEqual(originalOverride);
  expect(root.findByProps({ className: 'bd-feedback-effective' }).findByType('span').children.join('')).toContain(t('botDefaults.feedbackSource.chat'));

  await act(async () => action(root, 'load-effective-feedback').props.onClick());
  expect(JSON.parse(chatJson())).toEqual(presetPolicy);
  await change(input(root, 'feedback-chat-json'), '{"enabled":false}');
  expect(defaultJson()).toBe(savedDefault);
  await act(async () => action(root, 'save-chat-feedback').props.onClick());
  expect(request).toHaveBeenCalledExactlyOnceWith('PUT', `/api/bots/${appId}/chats/${chatId}/feedback`, { feedback: { enabled: false } });
  expect(patchBot).not.toHaveBeenCalled();
  expect(defaultJson()).toBe(savedDefault);

  const chatReviewers = { reviewers: ['reviewer@example.com', 'busy@example.com'] };
  await change(input(root, 'feedback-chat-json'), JSON.stringify(chatReviewers));
  await act(async () => action(root, 'save-chat-feedback').props.onClick());
  expect(warningLines(root)).toEqual([
    t('botDefaults.feedbackReviewerUnresolved', { emails: 'reviewer@example.com' }),
    t('botDefaults.feedbackReviewerTransient', { emails: 'busy@example.com' }),
  ]);
  await change(input(root, 'feedback-chat-json'), JSON.stringify({ ...chatReviewers, reviewers: ['busy@example.com'] }));
  expect(warningLines(root)).toEqual([t('botDefaults.feedbackReviewerTransient', { emails: 'busy@example.com' })]);
  expect(defaultJson()).toBe(savedDefault);

  await change(selection, otherChat);
  expect(warningLines(root)).toHaveLength(0);
  expect(JSON.parse(chatJson())).toBeNull();
  await act(async () => action(root, 'preview-chat-feedback').props.onClick());
  expect(JSON.parse(root.findByType('pre').children.join('')).effective).toEqual(presetPolicy);
});

it('saves native WeCom reviewers while leaving chat overrides and extensions hidden', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const patchBot = vi.fn();
  const request = vi.fn(async (_method: string, _path: string, body: unknown) => {
    const { feedback } = body as { feedback: string };
    const normalized = validateWecomMessageConfig({ feedback: JSON.parse(feedback) }).feedback;
    return { ok: true, status: 200, body: { ok: true, feedback: normalized } };
  });
  function WecomProfile() {
    const [bot, setBot] = useState<BotDefaultsRow>({ ...initialBot, provider: 'wecom' });
    const applyPatch: PatchBot = (id, patch) => {
      patchBot(id, patch);
      setBot(current => typeof patch === 'function' ? patch(current) : { ...current, ...patch });
    };
    return createElement(BotProfileRequestContext.Provider, { value: request },
      createElement(BOT_PROFILE_SHARED_PARTS.FeedbackSettingsSection, {
        active: true, bot, patchBot: applyPatch, supportsChatOverrides: false, supportsExtensions: false,
      }));
  }
  await act(async () => { mounted = TestRenderer.create(createElement(WecomProfile)); });
  const root = mounted!.root;
  await act(async () => action(root, 'toggle-feedback').props.onChange({ currentTarget: { checked: true } }));
  expect(JSON.parse(input(root, 'feedback-default-json').props.value)).toMatchObject({ enabled: true, audience: 'requester' });
  const reviewers = root.findByProps({ 'data-field': 'feedback-audience' }).findByProps({ value: 'reviewers' });
  await act(async () => reviewers.props.onChange());
  const reviewer = input(root, 'feedback-reviewer');
  const add = () => act(async () => action(root, 'add-feedback-reviewers').parent!.props.onSubmit({ preventDefault() {} }));
  await change(reviewer, 'native,withcomma native;withsemicolon');
  await add();
  await act(async () => reviewer.props.onPaste({
    clipboardData: { getData: () => 'pasted,withcomma\r\npasted;withsemicolon' },
    currentTarget: { selectionStart: 0, selectionEnd: 0 },
    preventDefault() {},
  }));
  await add();
  const reviewerIds = ['native,withcomma', 'native;withsemicolon', 'pasted,withcomma', 'pasted;withsemicolon'];
  await act(async () => action(root, 'save-feedback-policy').props.onClick());
  expect(patchBot).toHaveBeenCalledWith(expect.any(String), {
    feedback: expect.objectContaining({ enabled: true, audience: 'reviewers', reviewers: reviewerIds }),
  });
  expect(JSON.parse(input(root, 'feedback-default-json').props.value).reviewers).toEqual(reviewerIds);
  expect(root.findAllByProps({ 'data-input': 'feedback-chat' })).toHaveLength(0);
  expect(fetcher).not.toHaveBeenCalled();
});
