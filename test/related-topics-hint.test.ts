import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => {
  const actual = require('node:child_process') as typeof import('node:child_process');
  return { ...actual, execFile: vi.fn(), execSync: vi.fn(() => ''), execFileSync: vi.fn(() => '') };
});
vi.mock('../src/utils/pty.js', () => ({ spawn: vi.fn() }));
vi.mock('node:fs', () => {
  const memfs = require('memfs') as typeof import('memfs');
  return memfs.fs;
});
vi.mock('../src/config.js', () => ({
  config: { web: { externalHost: 'localhost' }, session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'tmux', cliId: 'claude-code' } },
}));
vi.mock('../src/im/lark/client.js', () => ({ downloadMessageResource: vi.fn(), listChatBotMembers: vi.fn(async () => []) }));
const getBotMock = vi.fn(() => ({ config: { larkAppId: 'app_test', cliId: 'claude-code' } as Record<string, unknown> }));
vi.mock('../src/bot-registry.js', () => ({
  getBot: (...args: unknown[]) => getBotMock(...args), getAllBots: vi.fn(() => []),
  resolveReplyDelivery: vi.fn(() => 'send'), getOwnerOpenId: vi.fn(() => undefined),
}));
const getSessionMock = vi.fn(() => undefined as any);
vi.mock('../src/services/session-store.js', () => ({
  getSession: (...args: unknown[]) => getSessionMock(...args),
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(), cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(), createSession: vi.fn(), updateSession: vi.fn(),
}));
vi.mock('../src/services/whiteboard-store.js', () => ({
  ensureDefaultWhiteboard: vi.fn(), getWhiteboard: vi.fn(), whiteboardBoardPath: vi.fn(), whiteboardEnabled: vi.fn(() => false),
}));
const activeRegistryMock = vi.fn((): Map<string, any> | undefined => undefined);
vi.mock('../src/core/worker-pool.js', () => ({
  dshRuntimeForSession: vi.fn(), forkWorker: vi.fn(), killStalePids: vi.fn(), sweepDeadPidMarkers: vi.fn(),
  getActiveSessionsRegistry: (...args: unknown[]) => activeRegistryMock(...args), getCurrentCliVersion: vi.fn(() => '1.0.0'),
}));
vi.mock('../src/adapters/hook-installer.js', () => ({
  hasInstalledPromptHookCached: vi.fn(() => true),
  hasInstalledSessionRulesHookCached: vi.fn(() => false),
}));
vi.mock('../src/core/protected-http-egress.js', () => ({ collectProtectedHttpEgressPolicies: vi.fn(() => []) }));

import { normalizeSessionTagConfig } from '../src/services/session-tag-config-validation.js';
import type { SessionTagState } from '../src/services/session-tag-config.js';
import {
  buildRelatedTopicsHint, fitRelatedTopicsHintToBudget, relatedTopicsHintForSession,
  RELATED_TOPICS_MAX_CHARS, RELATED_TOPICS_MAX_ITEMS,
} from '../src/services/related-topics-hint.js';
import type { TopicSummary } from '../src/services/topic-search/query.js';
import * as topicQuery from '../src/services/topic-search/query.js';
import * as topicSources from '../src/services/topic-search/sources.js';
import type { Session } from '../src/types.js';
import { buildFollowUpCliInput, buildHookEnvelope, buildNewTopicCliInput } from '../src/core/session-manager.js';
import { claimPromptContext, fingerprintPromptText, prefixOf } from '../src/services/prompt-context-store.js';

const SESSION_ID = 'related-hook-session';
const TURN_ID = 'related-turn-1';

function tagState(path: string[], seq: number): SessionTagState {
  return { nonce: 'n', messageId: 'om_card', options: { options: [], toggles: [] },
    selection: { path, toggles: {} }, seq, sentAt: '2026-01-01T00:00:00.000Z' };
}

function summary(anchor: string, sessionId: string, title = `title ${anchor}`): TopicSummary {
  return { anchor, scope: 'thread', chatId: 'oc_chat', chatName: 'chat', title, link: null,
    lastActiveAt: 1000, status: 'open', sessions: [{ sessionId, bot: 'bot', cliId: 'claude-code', status: 'active' }], notes: [] };
}

beforeEach(() => {
  vi.stubEnv('SESSION_DATA_DIR', '/tmp/test-sessions');
  activeRegistryMock.mockReturnValue(undefined);
  getSessionMock.mockReturnValue(undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('related topic hint assembly', () => {
  it('keeps the nested switch opt-in and preserves an explicit true value', () => {
    const base = { enabled: true, optionsCommand: 'options', submitCommand: 'submit' };
    expect(normalizeSessionTagConfig(base)?.relatedTopicsHint).toBeUndefined();
    expect(normalizeSessionTagConfig({ ...base, relatedTopicsHint: true })?.relatedTopicsHint).toBe(true);
  });

  it('escapes every historical field, caps items and characters, and never includes message bodies', () => {
    const topics = Array.from({ length: 8 }, (_, index) => ({
      ...summary(`om_${index}"><script>`, `session_${index}`, index === 0 ? `<script>&\"'${'长'.repeat(100)}` : undefined),
      body: `SECRET_BODY_${index}`,
    }));
    const block = buildRelatedTopicsHint('proj-a"><script>', topics);
    expect(block.length).toBeLessThanOrEqual(RELATED_TOPICS_MAX_CHARS);
    expect((block.match(/<topic /g) ?? []).length).toBeLessThanOrEqual(RELATED_TOPICS_MAX_ITEMS);
    expect(block).not.toContain('<script>');
    expect(block).not.toContain('SECRET_BODY');
    expect(block).toContain('&lt;script&gt;');
    expect(block).toContain('botmux topic show');
    expect(block).toContain('botmux topic search --tag');
    const title = buildRelatedTopicsHint('proj-a', [summary('om_long', 's_long', 'x'.repeat(100))])
      .match(/title="([^"]*)"/)?.[1];
    expect(Array.from(title ?? '')).toHaveLength(60);
  });

  it('drops trailing entries before dropping the whole block when a smaller budget is required', () => {
    const block = buildRelatedTopicsHint('proj-a', Array.from({ length: 5 }, (_, i) => summary(`om_${i}`, `s_${i}`)));
    const shrunk = fitRelatedTopicsHintToBudget(block, block.length - 80);
    expect(shrunk.length).toBeLessThanOrEqual(block.length - 80);
    expect((shrunk.match(/<topic /g) ?? []).length).toBeLessThan(5);
    expect(fitRelatedTopicsHintToBudget(block, 20)).toBe('');
  });

  it('trims the lowest-ranked trailing topics one at a time and keeps the catalog partial', () => {
    const block = buildRelatedTopicsHint('proj-a', Array.from({ length: 5 }, (_, i) => summary(`om_${i}`, `s_${i}`)));
    const lastTopicLine = block.split('\n').find(line => line.includes('om_4'))!;
    // Budget exactly one removed topic line plus its separator: only om_4 must go.
    const budget = block.length - lastTopicLine.length - 1;
    const shrunk = fitRelatedTopicsHintToBudget(block, budget);
    expect(shrunk).not.toBe('');
    expect(shrunk.length).toBeLessThanOrEqual(budget);
    expect((shrunk.match(/<topic /g) ?? []).length).toBe(4);
    expect(shrunk).toContain('om_0');
    expect(shrunk).toContain('om_3');
    expect(shrunk).not.toContain('om_4');
    expect(shrunk).toContain('<related_topics');
    expect(shrunk).toContain('</related_topics>');
  });

  it('omits last_active_at for missing, zero, negative and non-finite timestamps', () => {
    const topics = [0, -1, Number.NaN, Number.POSITIVE_INFINITY].map((lastActiveAt, index) => ({
      ...summary(`om_invalid_${index}`, `s_invalid_${index}`), lastActiveAt,
    }));
    const block = buildRelatedTopicsHint('proj-a', [...topics, summary('om_valid', 's_valid')]);
    expect(block).not.toContain('last_active_at="1970-01-01T00:00:00.000Z"');
    for (const line of block.split('\n').filter(line => line.includes('om_invalid_'))) {
      expect(line).not.toContain('last_active_at');
    }
    expect(block.split('\n').find(line => line.includes('om_valid'))).toContain('last_active_at="1970-01-01T00:00:01.000Z"');
  });

  it('injects on the first eligible turn and once after each tag sequence change', () => {
    const ds = { session: { sessionId: 's', sessionTag: tagState(['proj-a'], 1) } as Session };
    const list = vi.fn(() => [summary('om_visible', 'visible'), summary('om_hidden', 'hidden')]);
    const options = {
      enabled: true, anchor: 'om_self', visibleSessionIds: new Set(['visible']), list,
      assistantMode: false, liveSessions: [] as Session[],
    };
    const first = relatedTopicsHintForSession(ds, options);
    expect(first).toContain('om_visible');
    expect(first).not.toContain('om_hidden');
    expect(ds.lastInjectedRelatedTopicsTagSeq).toBe(1);
    expect(relatedTopicsHintForSession(ds, options)).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(1);

    ds.session = { ...ds.session, sessionTag: tagState(['proj-a', 'next'], 2) };
    expect(relatedTopicsHintForSession(ds, options)).toContain('proj-a/next');
    expect(ds.lastInjectedRelatedTopicsTagSeq).toBe(2);
    expect(relatedTopicsHintForSession(ds, options)).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('does not consume the tag watermark when lookup fails and recovers on the next turn', () => {
    const ds = { session: { sessionId: 's', sessionTag: tagState(['proj-a'], 1) } as Session };
    const list = vi.fn()
      .mockImplementationOnce(() => { throw new Error('index temporarily busy'); })
      .mockReturnValue([summary('om_visible', 'visible')]);
    const options = { enabled: true, anchor: 'om_self', visibleSessionIds: new Set(['visible']), list };

    expect(() => relatedTopicsHintForSession(ds, options)).toThrow('index temporarily busy');
    expect(ds.lastInjectedRelatedTopicsTagSeq).toBeUndefined();
    expect(relatedTopicsHintForSession(ds, options)).toContain('om_visible');
    expect(ds.lastInjectedRelatedTopicsTagSeq).toBe(1);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('skips zero-prompt and restricted receiver sessions without querying', () => {
    const list = vi.fn(() => [summary('om_visible', 'visible')]);
    for (const session of [
      { sessionId: 'zero', sessionTag: tagState(['proj-a'], 1) },
      { sessionId: 'vc', sessionTag: tagState(['proj-a'], 1), vcMeetingReceiver: { listenerAppId: 'a', meetingId: 'm', memberId: 'u', memberEpoch: 1 } },
    ] as Session[]) {
      const ds = { session };
      expect(relatedTopicsHintForSession(ds, { enabled: true, promptInjection: session.sessionId === 'zero' ? 'none' : 'default',
        anchor: 'om_self', visibleSessionIds: new Set(['visible']), list })).toBeUndefined();
    }
    expect(list).not.toHaveBeenCalled();
    expect(relatedTopicsHintForSession({ session: { sessionId: 'off', sessionTag: tagState(['proj-a'], 1) } as Session },
      { enabled: false, anchor: 'om_self', visibleSessionIds: new Set(['visible']), list })).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
  });

  it('fail-closes assistant mode without an owner before calling the lookup', () => {
    const list = vi.fn(() => [summary('om_visible', 'visible')]);
    const ds = { session: { sessionId: 's', sessionTag: tagState(['proj-a'], 1) } as Session };
    expect(relatedTopicsHintForSession(ds, {
      enabled: true, assistantMode: true, anchor: 'om_self',
      visibleSessionIds: new Set(['visible']), list,
    })).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
  });
});

describe('related topic prompt integration', () => {
  const openingArgs = (relatedTopics: string, mentions: Array<{ name: string; openId: string }> = []) => ({
    relatedTopics, mentions, larkAppId: 'app_test', turnId: TURN_ID, sessionBackendType: 'tmux' as const,
  });

  it('shrinks or omits related topics before a 7600+ character core envelope without inline fallback', () => {
    const mentions = Array.from({ length: 70 }, (_, index) => ({
      name: `Collaborator_${index}_${'x'.repeat(30)}`, openId: `ou_${String(index).padStart(32, '0')}`,
    }));
    const related = buildRelatedTopicsHint('proj-a', Array.from({ length: 5 }, (_, i) => summary(`om_${i}`, `s_${i}`)));
    const result = buildNewTopicCliInput('work', SESSION_ID, 'claude-code', undefined,
      undefined, mentions, undefined, undefined, { name: 'Bot', openId: 'ou_bot' }, undefined, undefined,
      openingArgs(related));
    expect(result.content).toBe('work');
    const envelope = claimPromptContext(SESSION_ID, TURN_ID, fingerprintPromptText(result.content), prefixOf(result.content));
    expect(envelope).toBeDefined();
    expect(envelope!.length).toBeLessThanOrEqual(8000);
    expect(envelope!.length).toBeGreaterThan(7600);
    expect((envelope!.match(/<mention /g) ?? []).length).toBe(70);
    expect(result.content).not.toContain('<user_message>');
  });

  it('yields topics to the Codex byte limit where Claude Code still has room', () => {
    const core = `<botmux_reminder>${'提醒'.repeat(1550)}</botmux_reminder>`; // about 9.3k bytes, 3.1k characters
    const related = buildRelatedTopicsHint('proj-a', Array.from({ length: 5 }, (_, i) => summary(`om_${i}`, `s_${i}`)));
    const build = (cliId: string) => buildHookEnvelope(
      [{ key: 'reminder', text: core }, { key: 'relatedTopics', text: related }],
      new Set(['reminder', 'relatedTopics']), cliId);
    expect(build('claude-code')).toBe(`${core}\n\n${related}`);
    const codex = build('codex');
    expect(codex.startsWith(core)).toBe(true);
    expect(Buffer.byteLength(codex)).toBeLessThanOrEqual(10_000);
    expect((codex.match(/<topic /g) ?? []).length).toBeLessThan(5);
  });

  it('uses the live session watermark in the production builder, including a later tag change', () => {
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_test', cliId: 'codex-app',
      sessionTag: { enabled: true, optionsCommand: 'options', submitCommand: 'submit', relatedTopicsHint: true } } });
    const current = { sessionId: 'current', rootMessageId: 'om_self', chatId: 'oc_chat', scope: 'thread',
      larkAppId: 'app_test', sessionTag: tagState(['proj-a'], 1) } as Session;
    const other = { sessionId: 'other', rootMessageId: 'om_other', chatId: 'oc_chat', scope: 'thread',
      larkAppId: 'app_test', sessionTag: tagState(['proj-a'], 1) } as Session;
    const ds = { session: current, larkAppId: 'app_test', chatId: 'oc_chat', scope: 'thread' as const,
      lastInjectedRelatedTopicsTagSeq: undefined as number | undefined };
    activeRegistryMock.mockReturnValue(new Map([['current', ds]]));
    vi.spyOn(topicSources, 'readTopicSessions').mockReturnValue({ sessions: [current, other], sources: [],
      skipped: 0, unreadableStores: 0, unreadableAppIds: [], unmigratedAppIds: [] });
    const list = vi.spyOn(topicQuery, 'listRelatedTopicsByTag').mockReturnValue([summary('om_other', 'other')]);
    const relatedKeys = (input: ReturnType<typeof buildFollowUpCliInput>) => Object.keys(input.codexAppInput?.additionalContext ?? {})
      .filter(key => key.startsWith('botmux_related_topics'));

    const first = buildFollowUpCliInput('first', 'current', { cliId: 'codex-app', larkAppId: 'app_test' });
    expect(relatedKeys(first)).not.toEqual([]);
    expect(ds.lastInjectedRelatedTopicsTagSeq).toBe(1);
    const repeated = buildFollowUpCliInput('second', 'current', { cliId: 'codex-app', larkAppId: 'app_test' });
    expect(relatedKeys(repeated)).toEqual([]);
    expect(list).toHaveBeenCalledTimes(1);

    ds.session = { ...current, sessionTag: tagState(['proj-a', 'next'], 2) };
    const changed = buildFollowUpCliInput('third', 'current', { cliId: 'codex-app', larkAppId: 'app_test' });
    expect(relatedKeys(changed)).not.toEqual([]);
    expect(ds.lastInjectedRelatedTopicsTagSeq).toBe(2);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('never exposes another owner\'s assistant-private topics to a normal bot while retaining ordinary cross-chat visibility', () => {
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_normal', cliId: 'codex-app',
      sessionTag: { enabled: true, optionsCommand: 'options', submitCommand: 'submit', relatedTopicsHint: true } } });
    const current = { sessionId: 'current', rootMessageId: 'om_self', chatId: 'oc_current', scope: 'thread',
      larkAppId: 'app_normal', sessionTag: tagState(['proj-a'], 1) } as Session;
    const assistantPrivate = { sessionId: 'assistant_private', rootMessageId: 'om_private', chatId: 'oc_private', scope: 'thread',
      larkAppId: 'app_assistant', assistantOwnerOpenId: 'ou_owner_a', sessionTag: tagState(['proj-a'], 1) } as Session;
    const ordinaryCrossChat = { sessionId: 'ordinary_cross_chat', rootMessageId: 'om_cross_chat', chatId: 'oc_other', scope: 'thread',
      larkAppId: 'app_normal', sessionTag: tagState(['proj-a'], 1) } as Session;
    const ordinaryCrossBot = { sessionId: 'ordinary_cross_bot', rootMessageId: 'om_cross_bot', chatId: 'oc_third', scope: 'thread',
      larkAppId: 'app_other_normal', sessionTag: tagState(['proj-a'], 1) } as Session;
    const ds = { session: current, larkAppId: 'app_normal', chatId: 'oc_current', scope: 'thread' as const,
      lastInjectedRelatedTopicsTagSeq: undefined as number | undefined };
    activeRegistryMock.mockReturnValue(new Map([['current', ds]]));
    const read = vi.spyOn(topicSources, 'readTopicSessions').mockReturnValue({
      sessions: [current, assistantPrivate, ordinaryCrossChat, ordinaryCrossBot], sources: [],
      skipped: 0, unreadableStores: 0, unreadableAppIds: [], unmigratedAppIds: [],
    });
    const list = vi.spyOn(topicQuery, 'listRelatedTopicsByTag').mockReturnValue([
      summary('om_private', 'assistant_private', 'Owner A private title'),
      summary('om_cross_chat', 'ordinary_cross_chat', 'Ordinary cross-chat title'),
      summary('om_cross_bot', 'ordinary_cross_bot', 'Ordinary cross-bot title'),
    ]);

    const result = buildFollowUpCliInput('work', 'current', { cliId: 'codex-app', larkAppId: 'app_normal' });
    const related = Object.entries(result.codexAppInput?.additionalContext ?? {})
      .filter(([key]) => key.startsWith('botmux_related_topics')).map(([, entry]) => entry.value).join('');
    expect(read).toHaveBeenCalledWith('/tmp/test-sessions');
    expect(related).not.toContain('Owner A private title');
    expect(related).not.toContain('om_private');
    expect(related).toContain('Ordinary cross-chat title');
    expect(related).toContain('om_cross_chat');
    expect(related).toContain('Ordinary cross-bot title');
    expect(related).toContain('om_cross_bot');
    expect(list.mock.calls[0][3]?.visibleSessionIds).toEqual(new Set(['current', 'ordinary_cross_chat', 'ordinary_cross_bot']));
  });

  it('does not read session snapshots for ineligible follow-up turns', () => {
    getBotMock.mockReturnValue({ config: { larkAppId: 'app_normal', cliId: 'codex-app',
      sessionTag: { enabled: true, optionsCommand: 'options', submitCommand: 'submit', relatedTopicsHint: true } } });
    const read = vi.spyOn(topicSources, 'readTopicSessions');
    const list = vi.spyOn(topicQuery, 'listRelatedTopicsByTag');
    const base = { rootMessageId: 'om_self', chatId: 'oc_chat', scope: 'thread', larkAppId: 'app_normal' };
    const cases: Array<{ sessionId: string; session: Session; watermark?: number }> = [
      { sessionId: 'same-seq', session: { ...base, sessionId: 'same-seq', sessionTag: tagState(['proj-a'], 1) } as Session, watermark: 1 },
      { sessionId: 'untagged', session: { ...base, sessionId: 'untagged' } as Session },
      { sessionId: 'zero-prompt', session: { ...base, sessionId: 'zero-prompt', promptInjection: 'none', sessionTag: tagState(['proj-a'], 1) } as Session },
      { sessionId: 'meeting', session: { ...base, sessionId: 'meeting', sessionTag: tagState(['proj-a'], 1),
        vcMeetingReceiver: { listenerAppId: 'a', meetingId: 'm', memberId: 'u', memberEpoch: 1 } } as Session },
    ];

    for (const item of cases) {
      const ds = { session: item.session, larkAppId: 'app_normal', chatId: 'oc_chat', scope: 'thread' as const,
        lastInjectedRelatedTopicsTagSeq: item.watermark };
      activeRegistryMock.mockReturnValue(new Map([[item.sessionId, ds]]));
      const result = buildFollowUpCliInput('work', item.sessionId, { cliId: 'codex-app', larkAppId: 'app_normal' });
      expect(Object.keys(result.codexAppInput?.additionalContext ?? {})
        .filter(key => key.startsWith('botmux_related_topics'))).toEqual([]);
      expect(read, item.sessionId).not.toHaveBeenCalled();
      expect(list, item.sessionId).not.toHaveBeenCalled();
    }
  });

  it('stays off at the production wiring unless both switches are explicitly true', () => {
    const read = vi.spyOn(topicSources, 'readTopicSessions');
    const list = vi.spyOn(topicQuery, 'listRelatedTopicsByTag');
    const base = { rootMessageId: 'om_self', chatId: 'oc_chat', scope: 'thread', larkAppId: 'app_gate' };
    const cases: Array<{ name: string; sessionTagConfig: Record<string, unknown> }> = [
      { name: 'hint flag omitted', sessionTagConfig: { enabled: true, optionsCommand: 'options', submitCommand: 'submit' } },
      { name: 'master switch off', sessionTagConfig: { enabled: false, optionsCommand: 'options', submitCommand: 'submit', relatedTopicsHint: true } },
      { name: 'hint explicitly false', sessionTagConfig: { enabled: true, optionsCommand: 'options', submitCommand: 'submit', relatedTopicsHint: false } },
    ];

    for (const item of cases) {
      getBotMock.mockReturnValue({ config: { larkAppId: 'app_gate', cliId: 'codex-app', sessionTag: item.sessionTagConfig } });
      const session = { ...base, sessionId: `gate_${item.name}`, sessionTag: tagState(['proj-a'], 1) } as Session;
      const ds = { session, larkAppId: 'app_gate', chatId: 'oc_chat', scope: 'thread' as const,
        lastInjectedRelatedTopicsTagSeq: undefined as number | undefined };
      activeRegistryMock.mockReturnValue(new Map([[session.sessionId, ds]]));
      const result = buildFollowUpCliInput('work', session.sessionId, { cliId: 'codex-app', larkAppId: 'app_gate' });
      expect(Object.keys(result.codexAppInput?.additionalContext ?? {})
        .filter(key => key.startsWith('botmux_related_topics'), item.name)).toEqual([]);
      expect(read, item.name).not.toHaveBeenCalled();
      expect(list, item.name).not.toHaveBeenCalled();
    }
  });

  it('places the Codex App related block in untrusted additional context', () => {
    const related = buildRelatedTopicsHint('proj-a', [summary('om_one', 's_one')]);
    const result = buildFollowUpCliInput('work', SESSION_ID, {
      cliId: 'codex-app', larkAppId: 'app_test', relatedTopics: related,
    });
    const entries = Object.entries(result.codexAppInput?.additionalContext ?? {})
      .filter(([key]) => key.startsWith('botmux_related_topics'));
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every(([, entry]) => entry.kind === 'untrusted')).toBe(true);
    expect(entries.map(([, entry]) => entry.value).join('')).toBe(related);
    const zero = buildFollowUpCliInput('work', SESSION_ID, {
      cliId: 'codex-app', larkAppId: 'app_test', relatedTopics: related, promptInjection: 'none',
    });
    expect(Object.keys(zero.codexAppInput?.additionalContext ?? {})
      .filter(key => key.startsWith('botmux_related_topics'))).toEqual([]);
  });
});
