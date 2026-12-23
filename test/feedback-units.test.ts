import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { surfaceFeedbackStore } from '../src/services/feedback-surface-delivery.js';
import { feedbackAnswerGroups } from '../src/services/feedback-answer-binding.js';
import type { CompatibleFeedbackStore } from '../src/services/feedback-storage-types.js';
import { feedbackSupabaseSchemaSql } from '../src/services/feedback-supabase-schema.js';
import { FeedbackTemplatePreview } from '../src/dashboard/web/feedback-template-preview.js';
import { feedbackAnalyticsQuery, feedbackDateRange } from '../src/dashboard/web/feedback-filters.js';
import { handleFeedbackAnalyticsApi } from '../src/dashboard/feedback-analytics-api.js';
import { normalizeFeedbackHook } from '../src/services/feedback-hook-config.js';
import { readFeedbackExtensionConfig, saveFeedbackExtensionConfig } from '../src/services/feedback-extension-config.js';
import { defaultFeedbackTemplate } from '../src/services/feedback-template.js';

describe('surface feedback mapping & logical answer ordering', () => {
  it('maps a feedback surface to its original answer without inventing another delivery', async () => {
    const observed: string[] = [];
    const store = {
      findDeliveryByPlatformMessage: async (_platform: string, _app: string, messageId: string) => {
        observed.push(messageId);
        return { deliveryId: 'original', platformMessageId: messageId };
      },
      recordFeedback: async (input: { platformMessageId: string }) => {
        observed.push(input.platformMessageId);
        return { status: 'accepted' };
      },
    } as unknown as CompatibleFeedbackStore;
    const mapped = surfaceFeedbackStore(store, { appId: 'app', surfaceMessageId: 'surface', answerMessageId: 'answer', card: { schema: '2.0' } });
    expect(await mapped.findDeliveryByPlatformMessage('lark', 'app', 'surface')).toMatchObject({ deliveryId: 'original' });
    await mapped.recordFeedback({ platform: 'lark', platformAppId: 'app', platformMessageId: 'surface', operatorSubjectId: 'operator', result: 'positive', callbackKey: 'click' });
    expect(observed).toEqual(['answer', 'answer']);
  });

  it('orders completed rounds strictly and groups multi-message turns together', () => {
    type Delivery = NonNullable<Awaited<ReturnType<CompatibleFeedbackStore['findDeliveryById']>>>;
    const delivery = (turnId: string, messageId: string, status: string): Delivery => ({
      botAppId: 'app', sessionId: 'session', turnId, platformMessageId: messageId, status,
    } as Delivery);
    expect(feedbackAnswerGroups([delivery('first', 'a', 'delivered'), delivery('second', 'b', 'completed')])).toEqual([]);
    expect(feedbackAnswerGroups([delivery('first', 'a', 'completed'), delivery('second', 'b', 'completed')])
      .map(group => [group.round, group.delivery.platformMessageId])).toEqual([[1, 'a'], [2, 'b']]);
    const groups = feedbackAnswerGroups([delivery('first', 'a', 'completed'), delivery('first', 'b', 'completed'), delivery('second', 'c', 'completed')]);
    expect(groups.map(group => group.round)).toEqual([1, 2]);
    expect(groups[0].messageIds).toEqual(['a', 'b']);
  });
});

describe('Supabase schema validation, template preview, calendar filters, and analytics API', () => {
  const instanceId = '54b7e556-dd56-4018-99f9-a6c84f3d5c47';

  it('rejects unsafe Supabase schema names and invalid instance UUIDs', () => {
    for (const schema of ['', 'Public', 'a.b', 'a";drop schema public;--', 'a'.repeat(64)]) {
      expect(() => feedbackSupabaseSchemaSql(schema, instanceId), schema).toThrow('feedback_storage_schema_invalid');
    }
    for (const invalid of ['', 'not-a-uuid', `${instanceId}'`, '54b7e556dd56401899f9a6c84f3d5c47']) {
      expect(() => feedbackSupabaseSchemaSql('feedback_test', invalid), invalid).toThrow('feedback_storage_instance_invalid');
    }
  });

  it('renders native card structure in FeedbackTemplatePreview rather than raw JSON', () => {
    const card = {
      header: { title: { content: 'Example title' }, template: 'blue' },
      body: { elements: [
        { tag: 'column_set', columns: [{ elements: [{ tag: 'button', text: { content: 'Helpful' }, type: 'primary' }] }] },
        { tag: 'markdown', content: 'Visible example' },
      ] },
    };
    const html = renderToStaticMarkup(createElement(FeedbackTemplatePreview, { card, width: 320 }));
    expect(html).toContain('Example title');
    expect(html).toContain('Helpful');
    expect(html).toContain('Visible example');
    expect(html).toContain('<button');
    expect(html).not.toContain('&quot;columns&quot;');
  });

  describe('feedback calendar filters', () => {
    beforeEach(() => vi.stubEnv('TZ', 'Asia/Shanghai'));
    afterEach(() => vi.unstubAllEnvs());

    it('builds timezone-aware ranges, presets, validation errors, and DST boundaries', () => {
      const query = feedbackAnalyticsQuery({ fromDate: '2026-10-27', toDate: '2026-10-27', botAppId: 'app & one' });
      expect(query.get('from')).toBe('2026-10-26T16:00:00.000Z');
      expect(query.get('to')).toBe('2026-10-27T16:00:00.000Z');
      expect(new URLSearchParams(query.toString()).get('bot')).toBe('app & one');
      expect(feedbackAnalyticsQuery({ fromDate: '2026-10-27', toDate: '2026-10-28', botAppId: '' }).has('bot')).toBe(false);

      const now = new Date('2026-01-02T12:00:00+08:00');
      expect(feedbackDateRange(1, now)).toEqual({ fromDate: '2026-01-02', toDate: '2026-01-02' });
      expect(feedbackDateRange(7, now)).toEqual({ fromDate: '2025-12-27', toDate: '2026-01-02' });
      expect(feedbackDateRange(30, now)).toEqual({ fromDate: '2025-12-04', toDate: '2026-01-02' });

      for (const [fromDate, toDate] of [['', '2026-10-27'], ['2026-02-30', '2026-03-01'], ['2026-10-28', '2026-10-27'], ['2026-10-27', 'bad']]) {
        expect(() => feedbackAnalyticsQuery({ fromDate: fromDate!, toDate: toDate!, botAppId: '' })).toThrow('feedback.invalidRange');
      }
      expect(() => feedbackAnalyticsQuery({ fromDate: '2025-01-01', toDate: '2026-01-01', botAppId: '' })).not.toThrow();
      expect(() => feedbackAnalyticsQuery({ fromDate: '2025-01-01', toDate: '2026-01-02', botAppId: '' })).toThrow('feedback.rangeTooLarge');

      vi.stubEnv('TZ', 'America/New_York');
      const spring = feedbackAnalyticsQuery({ fromDate: '2026-03-08', toDate: '2026-03-08', botAppId: '' });
      expect(spring.get('from')).toBe('2026-03-08T05:00:00.000Z');
      expect(spring.get('to')).toBe('2026-03-09T04:00:00.000Z');
      const fall = feedbackAnalyticsQuery({ fromDate: '2026-11-01', toDate: '2026-11-01', botAppId: '' });
      expect(fall.get('from')).toBe('2026-11-01T04:00:00.000Z');
      expect(fall.get('to')).toBe('2026-11-02T05:00:00.000Z');
    });
  });

  it('handleFeedbackAnalyticsApi awaits async storage and parses typed filters and pagination', async () => {
    let resolveSummary!: (value: { delivered: number }) => void;
    const summary = new Promise<{ delivered: number }>(resolve => { resolveSummary = resolve; });
    const body1: unknown[] = [];
    const pending = handleFeedbackAnalyticsApi(
      { method: 'GET' } as any,
      { writeHead: vi.fn(), end: (value: string) => body1.push(JSON.parse(value)) } as any,
      new URL('http://localhost/api/feedback/analytics/summary?from=2026-08-10T00:00:00Z&to=2026-08-11T00:00:00Z'),
      { service: { summary: () => summary } as any },
    );
    await Promise.resolve();
    expect(body1).toEqual([]);
    resolveSummary({ delivered: 7 });
    await pending;
    expect(body1).toEqual([{ delivered: 7 }]);

    const service = { summary: vi.fn(() => ({ delivered: 1 })), trend: vi.fn(), reasons: vi.fn(), deliveries: vi.fn(() => ({ items: [] })), close: vi.fn() };
    const body2: unknown[] = [];
    const handled = await handleFeedbackAnalyticsApi(
      { method: 'GET' } as any,
      { writeHead: vi.fn(), end: vi.fn(v => body2.push(JSON.parse(String(v)))) } as any,
      new URL('http://localhost/api/feedback/analytics/deliveries?from=2026-08-10T00%3A00%3A00.000Z&to=2026-08-11T00%3A00%3A00.000Z&bot=app-a&chat=chat-a&limit=25&cursor=abc'),
      { service: service as any },
    );
    expect(handled).toBe(true);
    expect(service.deliveries).toHaveBeenCalledWith(expect.objectContaining({ botAppId: 'app-a', chatId: 'chat-a' }), { limit: 25, cursor: 'abc' });
    expect(body2).toEqual([{ items: [] }]);
  });
});

describe('feedback hook & extension configuration', () => {
  it('normalizeFeedbackHook defaults disabled, clones lists, preserves blank args, and rejects unsafe registrations', () => {
    const input = {
      id: 'review-hook', version: 1, protocolVersion: 1, hostId: 'host-example',
      command: ['/usr/bin/example', '--mode', 'review'], cwd: '/srv/example',
      allowedBotAppIds: ['app-example'], allowedChatIds: ['chat-example'], allowedActionIds: ['review'],
      timeoutMs: 5000, concurrency: 1, envRefs: { EXAMPLE_TOKEN: 'review-token' },
    };
    const normalized = normalizeFeedbackHook(input);
    expect(normalized).toEqual({ ...input, enabled: false });
    normalized.command.push('extra');
    normalized.allowedChatIds.push('other');
    expect(input.command).toHaveLength(3);
    expect(input.allowedChatIds).toEqual(['chat-example']);
    expect(normalizeFeedbackHook({ ...input, command: ['/usr/bin/printf', '%s', '', ' '] }).command)
      .toEqual(['/usr/bin/printf', '%s', '', ' ']);

    for (const change of [
      { command: ['example'] }, { command: 'sh -c example' }, { cwd: '../other' },
      { command: ['/usr/bin/example', 'bad\u0000argument'] }, { enabled: 'true' },
      { concurrency: 0 }, { timeoutMs: -1 }, { timeoutMs: 1.5 },
      { allowedChatIds: [] }, { allowedBotAppIds: ['*'] }, { allowedActionIds: ['review', 'review'] },
      { envRefs: { PATH: '/tmp/bin' } }, { envRefs: { LD_PRELOAD: 'library' } },
      { envRefs: { NODE_OPTIONS: 'options' } }, { envRefs: { EXAMPLE_TOKEN: '../secret' } },
      { envRefs: { BUN_OPTIONS: 'options' } }, { envRefs: { BOTS_CONFIG: 'other-config' } },
      { envRefs: { LARK_APP_ID: 'other-app' } }, { envRefs: { LARK_APP_SECRET: 'other-secret' } },
      { envRefs: { SESSION_DATA_DIR: 'other-dir' } },
      { env: { TOKEN: 'plaintext' } }, { protocolVersion: 2 }, { version: 0 },
    ]) {
      expect(() => normalizeFeedbackHook({ ...input, ...change }), JSON.stringify(change)).toThrow(/feedbackHook/);
    }
  });

  it('saveFeedbackExtensionConfig validates action slots, card size, optimistic versions, and references', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feedback-ext-'));
    try {
      const initial = await readFeedbackExtensionConfig(dir);
      const ratings = defaultFeedbackTemplate();
      ratings.id = 'ratings-only';
      ratings.elements = ratings.elements.filter(element => element.slot !== 'actionButtons');
      const missingSlot = {
        ...initial, templates: [defaultFeedbackTemplate(), ratings],
        hooks: [{ id: 'hook', version: 1, protocolVersion: 1, hostId: initial.hostId, command: ['/bin/true'],
          cwd: '/tmp', allowedBotAppIds: ['app'], allowedChatIds: ['chat'], allowedActionIds: ['help'],
          timeoutMs: 1000, concurrency: 1, envRefs: {}, enabled: false }],
        actions: [{ id: 'help', label: 'Help', hookId: 'hook' }],
        presentations: { app: { default: { enabled: true, actionIds: ['help'], templateId: 'default' },
          rules: [{ id: 'ratings', match: { chatId: 'chat' }, templateId: 'ratings-only' }] } },
      };
      await expect(saveFeedbackExtensionConfig(dir, 0, missingSlot, 'admin')).rejects.toThrow('feedback_template_action_slot_missing');
      expect((await readFeedbackExtensionConfig(dir)).version).toBe(0);

      const oversized = defaultFeedbackTemplate();
      for (let i = 0; i < 8; i++) oversized.elements.push({ tag: 'markdown', content: 'a'.repeat(4000) });
      await expect(saveFeedbackExtensionConfig(dir, initial.version, { ...initial, templates: [oversized] }, 'admin')).rejects.toThrow();
      expect(await readFeedbackExtensionConfig(dir)).toEqual(initial);

      await expect(saveFeedbackExtensionConfig(dir, 0, { ...initial, actions: [{ id: 'help', label: 'Help', hookId: 'missing' }] }, 'admin')).rejects.toThrow();

      const updated = await saveFeedbackExtensionConfig(dir, initial.version, { ...initial, templates: [defaultFeedbackTemplate()] }, 'admin');
      expect(updated.version).toBe(initial.version + 1);
      await expect(saveFeedbackExtensionConfig(dir, initial.version, initial, 'admin')).rejects.toThrow('conflict');
      expect(await readFeedbackExtensionConfig(dir)).toEqual(updated);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
