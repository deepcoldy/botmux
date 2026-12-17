import { describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { normalizeModelDisplayNames, withModelDisplayName } from '../src/services/model-display-name.js';
import { normalizeCardUsageSnapshot } from '../src/cli/card-usage-normalize.js';
import MarkdownIt from 'markdown-it';
import { replyFooterPresentation } from '../src/services/reply-card-render.js';
import { buildReplyCardFooter, cardUsageRuntimeSegment, type CardUsageSnapshot } from '../src/im/lark/md-card.js';

/** Visible text of an inline Markdown fragment, NBSP and the invisible footer marker read as spaces. */
function renderedText(markdown: string): string {
  return new MarkdownIt().renderInline(markdown).replace(/<[^>]+>/g, '').replace(/&gt;/g, '>').replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&').replace(/\u00a0|\u2063/g, ' ').replace(/ +/g, ' ').trim();
}

/** Signed footer with the brand segment turned off: the runtime segment is its
 * only part, so the invisible signature marker follows it directly. */
function modelOnlyFooter(identity: Partial<CardUsageSnapshot>): string {
  return buildReplyCardFooter({
    usage: { context: null, tokens: null, ...identity },
    presentation: replyFooterPresentation({ replyFooterBrand: false }, undefined),
  })!.content;
}

// Fixture map shared by the pure-function cases. The daemon-path cases reach the
// same map through the bot-registry mock below. The mock factory is deliberately
// a zero-argument factory with no vi.hoisted/importOriginal: this file also runs
// in the Bun test leg (test/helpers/bun-leg-selectors.ts defers only files that
// use module-registry APIs Bun cannot reproduce), so the mock must stay in the
// supported shape.
const MODEL_DISPLAY_NAMES: Record<string, string> = {
  'ep-alpha': 'Provider Alpha',
  'ep-beta': 'Provider Beta',
};

vi.mock('../src/bot-registry.js', () => ({
  resolveUsageDisplay: () => 'off',
  resolveCostDisplay: () => 'off',
  DEFAULT_COST_DISPLAY: 'off',
  getBot: (appId: string) => ({
    config: {
      modelDisplayNames: appId === 'cli_model_display_test' ? MODEL_DISPLAY_NAMES : undefined,
    },
  }),
}));

const { getDaemonReplyCardUsageSnapshot, getDaemonStreamingCardUsageSnapshot, getDaemonReplyCardRenderSnapshot }
  = await import('../src/core/worker-pool.js');

const usage = (): CardUsageSnapshot => ({
  context: null, tokens: null, model: 'ep-alpha', reasoningEffort: 'xhigh', modelBackendVariant: 'max',
});
function session(): DaemonSession {
  return {
    larkAppId: 'cli_model_display_test', workerGeneration: 1,
    activeModel: 'ep-alpha', activeReasoningEffort: 'xhigh',
    session: { sessionId: 'model-display-session', cliId: 'traex', model: 'old-launch-model',
      reasoningEffort: 'low', modelBackendVariant: 'max', workerGeneration: 1 },
  } as unknown as DaemonSession;
}

describe('model display names', () => {
  it('normalizes only bounded plain labels and exact IDs', () => {
    expect(normalizeModelDisplayNames({ 'ep-alpha': ' Provider Alpha ', ' ep-beta': 'Wrong', empty: '',
      control: 'bad\nlabel', long: 'x'.repeat(129), invalid: 1 })).toEqual({ 'ep-alpha': 'Provider Alpha' });
    expect(normalizeModelDisplayNames(null)).toBeUndefined();
    expect(normalizeModelDisplayNames(['Provider Alpha'])).toBeUndefined();
  });

  it('does not read inherited label entries', () => {
    expect(withModelDisplayName(usage(), Object.create({ 'ep-alpha': 'Wrong' }))).toEqual(usage());
  });

  it('never substitutes the invocation ID, effort, variant or usage data', () => {
    const original = usage();
    const mapped = withModelDisplayName(original, MODEL_DISPLAY_NAMES);
    expect(original).toEqual(usage());
    expect(mapped).toMatchObject({ ...original, modelDisplayName: 'Provider Alpha', modelDisplayNameModel: 'ep-alpha' });
    expect(cardUsageRuntimeSegment(mapped)).toBe('**Provider Alpha** (XHigh)');
    expect(mapped.modelBackendVariant).toBe('max');
  });

  it('keeps unmapped runtime IDs and their existing formatting', () => {
    const original = { ...usage(), model: 'unknown-model' };
    expect(withModelDisplayName(original, MODEL_DISPLAY_NAMES)).toBe(original);
    expect(cardUsageRuntimeSegment(original)).toBe('**unknown-model** Max · xhigh');
  });

  it('does not match an ID across provider prefixes', () => {
    const original = { ...usage(), model: 'another/ep-alpha' };
    expect(withModelDisplayName(original, MODEL_DISPLAY_NAMES)).toBe(original);
    expect(cardUsageRuntimeSegment(original)).toContain('**ep-alpha**');
  });

  it('drops a stale label when an actual model changes', () => {
    const old = withModelDisplayName(usage(), MODEL_DISPLAY_NAMES);
    const next = withModelDisplayName({ ...old, model: 'unknown-model' }, MODEL_DISPLAY_NAMES);
    expect(next.modelDisplayName).toBeUndefined();
    expect(cardUsageRuntimeSegment(next)).toContain('**unknown-model**');
  });

  it('preserves a bound frozen label without a current map', () => {
    const frozen = withModelDisplayName(usage(), MODEL_DISPLAY_NAMES);
    expect(cardUsageRuntimeSegment(withModelDisplayName(frozen))).toBe('**Provider Alpha** (XHigh)');
  });

  it('requires a nonempty matching runtime ID in the renderer', () => {
    expect(cardUsageRuntimeSegment({ context: null, tokens: null, modelDisplayName: 'Wrong' })).toBeNull();
    expect(cardUsageRuntimeSegment({ ...usage(), modelDisplayName: 'Wrong', modelDisplayNameModel: 'ep-beta' }))
      .toContain('**ep-alpha**');
  });

  it('does not guess effort from a display label or launch preference', () => {
    const ds = session(); ds.activeReasoningEffort = undefined;
    const current = getDaemonReplyCardUsageSnapshot(ds, 'traex');
    expect(current.reasoningEffort).toBeUndefined();
    expect(cardUsageRuntimeSegment(current)).toBe('**Provider Alpha**');
  });

  it('retains native Antigravity labels when no map is configured', () => {
    const native = { context: null, tokens: null, model: 'Gemini 4 Neon (XHigh)' };
    expect(renderedText(cardUsageRuntimeSegment(withModelDisplayName(native))!)).toBe('Gemini 4 Neon (XHigh)');
  });

  // Feishu pairs `**` by CommonMark flanking rules; markdown-it reproduces them.
  // A model-only signed footer carries an invisible marker straight after the
  // runtime segment, so a label ending in punctuation must still render bold.
  it.each([
    ['native qualifier', { model: 'Gemini 4 Hydrogen (Medium)' }, 'Gemini 4 Hydrogen (Medium)', 'Gemini 4 Hydrogen'],
    ['mapped qualifier', { model: 'ep-alpha', modelDisplayName: 'Alpha (beta)', modelDisplayNameModel: 'ep-alpha' }, 'Alpha (beta)', 'Alpha'],
    ['truncated label', { model: 'm'.repeat(80) }, `${'m'.repeat(63)}…`, 'm'.repeat(63)],
    ['trailing CJK punctuation', { model: '模型（预览）' }, '模型（预览）', '模型'],
    ['symbol-only last word', { model: 'Model -' }, 'Model -', 'Model'],
    ['escaped trailing character', { model: 'foo>' }, 'foo>', 'foo'],
    ['escaped bracket pair', { model: 'x[y]' }, 'x[y]', 'x[y'],
    ['trailing named HTML entity', { model: 'Model&amp;' }, 'Model&', 'Model'],
    ['trailing named symbol entity', { model: 'Model&copy;' }, 'Model©', 'Model'],
    ['trailing decimal entity', { model: 'Model&#35;' }, 'Model#', 'Model'],
    ['trailing hex entity', { model: 'Model&#x23;' }, 'Model#', 'Model'],
    ['entity before parenthesized qualifier', { model: 'Model&amp; (Medium)' }, 'Model& (Medium)', 'Model'],
  ])('renders a model-only footer bold for a %s', (_name, identity, visible, strong) => {
    const footer = modelOnlyFooter(identity);
    const md = new MarkdownIt();
    const html = md.renderInline(footer).replace(/\u00a0/g, ' ');
    expect(html).not.toContain('**');
    expect(html).toContain(`<strong>${md.utils.escapeHtml(strong)}</strong>`);
    expect(renderedText(footer)).toContain(visible);
  });

  it('leaves an all-punctuation label unbolded instead of emitting literal asterisks', () => {
    const footer = modelOnlyFooter({ model: '???' });
    expect(new MarkdownIt().renderInline(footer)).not.toContain('*');
  });

  it('escapes label markup instead of interpreting a configured label', () => {
    const mapped = withModelDisplayName(usage(), { 'ep-alpha': '**Wrong**' });
    expect(renderedText(cardUsageRuntimeSegment(mapped)!)).toBe('**Wrong** (XHigh)');
  });

  it('keeps selected/last-execution effort provenance on mapped labels', () => {
    const last = withModelDisplayName(
      { ...usage(), reasoningEffort: 'high', reasoningEffortSource: 'last-execution' }, MODEL_DISPLAY_NAMES);
    expect(cardUsageRuntimeSegment(last, 'zh')).toBe('**Provider Alpha** (High（最近执行）)');
    expect(cardUsageRuntimeSegment(last, 'en')).toBe('**Provider Alpha** (High (last run))');
    const selected = withModelDisplayName(
      { ...usage(), reasoningEffort: 'xhigh', reasoningEffortSource: 'selected' }, MODEL_DISPLAY_NAMES);
    expect(cardUsageRuntimeSegment(selected, 'zh')).toBe('**Provider Alpha** (XHigh（已选）)');
    expect(cardUsageRuntimeSegment(selected, 'en')).toBe('**Provider Alpha** (XHigh (selected))');
    // The raw-ID branch keeps the same provenance wording.
    const rawLast = { ...usage(), reasoningEffort: 'high', reasoningEffortSource: 'last-execution' as const };
    expect(cardUsageRuntimeSegment(rawLast, 'zh')).toContain('high（最近执行）');
  });

  it('rejects C1 controls and Unicode line separators in keys and labels', () => {
    expect(normalizeModelDisplayNames({ 'ep-alpha': 'Bad\u0085Name' })).toBeUndefined();
    expect(normalizeModelDisplayNames({ 'ep-alpha': 'Bad\u2028Name' })).toBeUndefined();
    expect(normalizeModelDisplayNames({ 'ep\u009balpha': 'Ok' })).toBeUndefined();
    const ipc = normalizeCardUsageSnapshot(
      { ...usage(), modelDisplayName: 'Bad\u0085Name', modelDisplayNameModel: 'ep-alpha' })!;
    expect(ipc.modelDisplayName).toBeUndefined();
  });

  it('caps accepted entries at 200 after filtering invalid rows', () => {
    const starved: Record<string, string> = {};
    for (let i = 0; i < 200; i += 1) starved[`bad${i}`] = 'bad\nlabel';
    starved['ep-alpha'] = 'Provider Alpha';
    expect(normalizeModelDisplayNames(starved)).toEqual({ 'ep-alpha': 'Provider Alpha' });
    const many: Record<string, string> = {};
    for (let i = 0; i < 205; i += 1) many[`ep-${i}`] = `Name ${i}`;
    const normalized = normalizeModelDisplayNames(many)!;
    expect(Object.keys(normalized)).toHaveLength(200);
    expect(normalized['ep-0']).toBe('Name 0');
    expect(normalized['ep-199']).toBe('Name 199');
    expect(normalized['ep-204']).toBeUndefined();
  });
});

describe('model display IPC and daemon paths', () => {
  it('preserves a matching name through the send IPC whitelist', () => {
    const normalized = normalizeCardUsageSnapshot(withModelDisplayName(usage(), MODEL_DISPLAY_NAMES))!;
    expect(normalized.model).toBe('ep-alpha');
    expect(cardUsageRuntimeSegment(normalized)).toBe('**Provider Alpha** (XHigh)');
  });

  it('rejects unbound, mismatched and control-character IPC labels', () => {
    for (const extra of [{ modelDisplayName: 'Wrong' },
      { modelDisplayName: 'Wrong', modelDisplayNameModel: 'ep-beta' },
      { modelDisplayName: 'bad\nlabel', modelDisplayNameModel: 'ep-alpha' }]) {
      expect(normalizeCardUsageSnapshot({ ...usage(), ...extra })!.modelDisplayName).toBeUndefined();
    }
  });

  it('uses actual runtime IDs in both reply and streaming cards with metrics off', () => {
    const ds = session();
    for (const getter of [getDaemonReplyCardUsageSnapshot, getDaemonStreamingCardUsageSnapshot]) {
      const current = getter(ds, 'traex');
      expect(current.model).toBe('ep-alpha');
      expect(current.reasoningEffort).toBe('xhigh');
      // traex without a live observation carries the last-execution source;
      // the mapped branch must preserve that provenance wording.
      expect(cardUsageRuntimeSegment(current, 'zh')).toBe('**Provider Alpha** (XHigh（最近执行）)');
      expect(cardUsageRuntimeSegment(current, 'en')).toBe('**Provider Alpha** (XHigh (last run))');
    }
    expect(ds.session.model).toBe('old-launch-model');
  });

  it('does not borrow another Bot mapping for the same runtime ID', () => {
    const ds = session(); ds.larkAppId = 'cli_other_bot';
    expect(getDaemonReplyCardUsageSnapshot(ds, 'traex').modelDisplayName).toBeUndefined();
  });

  it('resolves the final executor override instead of reusing the live model label', () => {
    const snapshot = getDaemonReplyCardRenderSnapshot(session(), { replyModel: 'ep-beta', replyReasoningEffort: 'high' }, 'traex');
    expect(snapshot.usage.model).toBe('ep-beta');
    expect(snapshot.usage.reasoningEffortSource).toBe('last-execution');
    expect(cardUsageRuntimeSegment(snapshot.usage, 'zh')).toBe('**Provider Beta** (High（最近执行）)');
    const unknown = getDaemonReplyCardRenderSnapshot(session(), { replyModel: 'unknown-model' }, 'traex');
    expect(unknown.usage.modelDisplayName).toBeUndefined();
  });

  it('preserves reasoningEffortSource through the IPC whitelist for mapped cards', () => {
    const bound = withModelDisplayName(
      { ...usage(), reasoningEffort: 'high', reasoningEffortSource: 'last-execution' }, MODEL_DISPLAY_NAMES);
    const normalized = normalizeCardUsageSnapshot(JSON.parse(JSON.stringify(bound)) as unknown)!;
    expect(normalized.reasoningEffortSource).toBe('last-execution');
    expect(normalized.modelDisplayName).toBe('Provider Alpha');
    expect(cardUsageRuntimeSegment(normalized, 'zh')).toBe('**Provider Alpha** (High（最近执行）)');
    expect(cardUsageRuntimeSegment(normalized, 'en')).toBe('**Provider Alpha** (High (last run))');
    // Only the two protocol enums survive; an unknown provenance value is dropped.
    const forged = normalizeCardUsageSnapshot({ ...usage(), reasoningEffortSource: 'bogus' })!;
    expect(forged.reasoningEffortSource).toBeUndefined();
  });
});
