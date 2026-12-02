import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { normalizeModelDisplayNames, withModelDisplayName } from '../src/services/model-display-name.js';
import { normalizeCardUsageSnapshot } from '../src/cli/card-usage-normalize.js';
import { cardUsageRuntimeSegment, type CardUsageSnapshot } from '../src/im/lark/md-card.js';

const config = vi.hoisted(() => ({ names: { 'ep-alpha': 'Provider Alpha', 'ep-beta': 'Provider Beta' } }));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/bot-registry.js')>()),
  resolveUsageDisplay: () => 'off',
  getBot: (appId: string) => ({ config: { modelDisplayNames: appId === 'cli_model_display_test' ? config.names : undefined } }),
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

beforeEach(() => { config.names = { 'ep-alpha': 'Provider Alpha', 'ep-beta': 'Provider Beta' }; });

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
    const mapped = withModelDisplayName(original, config.names);
    expect(original).toEqual(usage());
    expect(mapped).toMatchObject({ ...original, modelDisplayName: 'Provider Alpha', modelDisplayNameModel: 'ep-alpha' });
    expect(cardUsageRuntimeSegment(mapped)).toBe('**Provider\u00a0Alpha** (XHigh)');
    expect(mapped.modelBackendVariant).toBe('max');
  });

  it('keeps unmapped runtime IDs and their existing formatting', () => {
    const original = { ...usage(), model: 'unknown-model' };
    expect(withModelDisplayName(original, config.names)).toBe(original);
    expect(cardUsageRuntimeSegment(original)).toBe('**unknown-model**\u00a0Max · xhigh');
  });

  it('does not match an ID across provider prefixes', () => {
    const original = { ...usage(), model: 'another/ep-alpha' };
    expect(withModelDisplayName(original, config.names)).toBe(original);
    expect(cardUsageRuntimeSegment(original)).toContain('**ep-alpha**');
  });

  it('drops a stale label when an actual model changes', () => {
    const old = withModelDisplayName(usage(), config.names);
    const next = withModelDisplayName({ ...old, model: 'unknown-model' }, config.names);
    expect(next.modelDisplayName).toBeUndefined();
    expect(cardUsageRuntimeSegment(next)).toContain('**unknown-model**');
  });

  it('preserves a bound frozen label without a current map', () => {
    const frozen = withModelDisplayName(usage(), config.names);
    expect(cardUsageRuntimeSegment(withModelDisplayName(frozen))).toBe('**Provider\u00a0Alpha** (XHigh)');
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
    expect(cardUsageRuntimeSegment(current)).toBe('**Provider\u00a0Alpha**');
  });

  it('retains native Antigravity labels when no map is configured', () => {
    const native = { context: null, tokens: null, model: 'Gemini 4 Neon (XHigh)' };
    expect(cardUsageRuntimeSegment(withModelDisplayName(native))).toBe('**Gemini\u00a04\u00a0Neon\u00a0(XHigh)**');
  });

  it('escapes label markup instead of interpreting a configured label', () => {
    const mapped = withModelDisplayName(usage(), { 'ep-alpha': '**Wrong**' });
    expect(cardUsageRuntimeSegment(mapped)).toContain('\\*\\*Wrong\\*\\*');
  });
});

describe('model display IPC and daemon paths', () => {
  it('preserves a matching name through the send IPC whitelist', () => {
    const normalized = normalizeCardUsageSnapshot(withModelDisplayName(usage(), config.names))!;
    expect(normalized.model).toBe('ep-alpha');
    expect(cardUsageRuntimeSegment(normalized)).toBe('**Provider\u00a0Alpha** (XHigh)');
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
      expect(cardUsageRuntimeSegment(current)).toBe('**Provider\u00a0Alpha** (XHigh)');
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
    expect(cardUsageRuntimeSegment(snapshot.usage)).toBe('**Provider\u00a0Beta** (High)');
    const unknown = getDaemonReplyCardRenderSnapshot(session(), { replyModel: 'unknown-model' }, 'traex');
    expect(unknown.usage.modelDisplayName).toBeUndefined();
  });
});
