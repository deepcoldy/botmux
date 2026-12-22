import { applyWorkerLaunchModel } from '../src/core/worker-launch-model.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as store from '../src/services/session-store.js';
import * as registry from '../src/bot-registry.js';
import { composeRowFromActive } from '../src/core/dashboard-rows.js';
import { getDaemonStreamingCardUsageSnapshot, __testOnly_sessionAgentConfig } from '../src/core/worker-pool.js';
import { clearTakeoverModelSources, modelPinText, modelPinView, validateModelPin, type ModelPin } from '../src/core/model-pin.js';
import { resolveSessionLaunchModel, resolveSessionLaunchEffort, resolveSessionModelPinView } from '../src/core/session-model.js';
import { reasoningEffortsForCliModel } from '../src/services/codex-reasoning-effort.js';
import { inheritSessionLaunchConfiguration } from '../src/core/session-launch-inheritance.js';
import { buildSessionCard } from '../src/im/lark/card-builder.js';
import type { Session } from '../src/types.js';
const pin: ModelPin = { model: 'gpt-6.1-terra', effort: 'high', source: 'topic-header', setBy: 'owner', setAt: '2026-11-06T00:00:00.000Z' };
const bot = { cliId: 'codex' as const, model: 'gpt-6.1-sol' };
const subject = () => ({ session: { cliId: 'codex' as const, chatType: 'group' as const, model: 'record', modelPin: { ...pin }, groupDefaultModels: { codex: 'group' } }, spawnModelOverride: undefined as string | undefined });
describe('explicit topic launch choice', () => {
  it('orders dispatch > one-shot > pin > group > live > record, including p2p', () => {
    const ds: any = subject();
    ds.session.dispatchLaunchSpec = { effective: { model: 'dispatch' } }; ds.spawnModelOverride = 'once';
    expect(resolveSessionLaunchModel(ds, bot)).toBe('dispatch'); delete ds.session.dispatchLaunchSpec;
    expect(resolveSessionLaunchModel(ds, bot)).toBe('once'); delete ds.spawnModelOverride;
    expect(resolveSessionLaunchModel(ds, bot)).toBe(pin.model);
    ds.session.chatType = 'p2p'; expect(resolveSessionLaunchModel(ds, bot)).toBe(pin.model);
    ds.session.chatType = 'group'; delete ds.session.modelPin; expect(resolveSessionLaunchModel(ds, bot)).toBe('group');
    delete ds.session.groupDefaultModels; expect(resolveSessionLaunchModel(ds, bot)).toBe(bot.model);
    expect(resolveSessionLaunchModel(ds, { cliId: 'claude-code', model: 'opus' })).toBe('record');
  });
  it('retains but deactivates a mismatched CLI pin, with a visible cause', () => {    const ds = subject(); delete (ds.session as any).groupDefaultModels;
    const changed = { cliId: 'claude-code' as const, model: 'opus' };
    expect(resolveSessionLaunchModel(ds, changed)).toBe('record');
    expect(resolveSessionLaunchEffort(ds, changed, 'record', 'low')).toBe('low');
    const view = modelPinView(ds.session, changed)!;
    expect(view.active).toBe(false); expect(view.inactiveReason).toBeTruthy();
    expect(modelPinText(view)).toContain(pin.model); expect(ds.session.modelPin).toEqual(pin);
  });
  it.each([
    [(s: any) => { s.adoptedFrom = { source: 'external' }; }, 'traditional adopt', bot.model],
    [(s: any) => { s.existingAppServerEndpoint = 'ws://app-server.example:1234'; }, 'codex --remote viewer', 'group'],
  ])('suspends a pinned choice for a shared-adopt session and reactivates it after disconnect (%s)', (mark, _label, fallbackModel: string) => {
    const ds: any = subject();
    mark(ds.session);
    expect(resolveSessionLaunchModel(ds, bot)).toBe(fallbackModel);
    expect(resolveSessionLaunchEffort(ds, bot, fallbackModel, 'low')).toBe('low');
    const view = modelPinView(ds.session, bot, { model: fallbackModel, effort: 'low' })!;
    expect(view.active).toBe(false);
    expect(view.inactiveReason).toContain('接管');
    expect(view.effortDowngradeNote).toBeUndefined();
    expect(view.pendingEffortNote).toBeUndefined();
    expect(ds.session.modelPin).toEqual(pin);
    delete ds.session.adoptedFrom; delete ds.session.existingAppServerEndpoint;
    expect(resolveSessionLaunchModel(ds, bot)).toBe(pin.model);
    expect(modelPinView(ds.session, bot)?.active).toBe(true);
  });
  it('never applies a pinned effort during adopt even when the fallback launch model equals the pin model', () => {
    // Without its own adopt gate, the model-bound effort check alone would let
    // the pin effort through whenever the bot default happens to be the same
    // model — the adopted CLI still does not consume it.
    const sameModelBot = { cliId: 'codex' as const, model: pin.model };
    const ds: any = subject();
    ds.session.adoptedFrom = { source: 'external' };
    delete ds.session.groupDefaultModels;
    expect(resolveSessionLaunchModel(ds, sameModelBot)).toBe(pin.model);
    expect(resolveSessionLaunchEffort(ds, sameModelBot, pin.model, 'low')).toBe('low');
    expect(modelPinView(ds.session, sameModelBot, { adopted: true, model: pin.model, effort: 'low' })?.active).toBe(false);
  });
  it('omits standalone effort for Antigravity built-in tier and orchestrator models while keeping it for unsuffixed base models', () => {
    const agy = { cliId: 'antigravity' as const };
    const variant = 'gemini-4-neon-low';
    const modelPin: ModelPin = { ...pin, model: variant, effort: undefined };
    const ds = { session: { ...agy, modelPin } };
    // Hyphenated tier models encode their own tier; launch always omits --effort.
    expect(resolveSessionLaunchEffort(ds, agy, variant, 'medium')).toBeUndefined();
    expect(resolveSessionLaunchEffort(ds, agy, 'gemini-4-neon-high', 'medium')).toBeUndefined();
    expect(resolveSessionLaunchEffort({ ...ds, adoptedFrom: {} }, agy, variant, 'medium')).toBeUndefined();
    modelPin.effort = 'high';
    expect(resolveSessionLaunchEffort(ds, agy, variant, 'medium')).toBeUndefined();
    delete modelPin.effort;
    // Unsuffixed base family models keep standalone effort.
    modelPin.model = 'gemini-4-neon';
    expect(resolveSessionLaunchEffort(ds, agy, modelPin.model, 'medium')).toBe('medium');
    modelPin.effort = 'high';
    expect(resolveSessionLaunchEffort(ds, agy, modelPin.model, 'medium')).toBe('high');
    delete modelPin.effort;
    // Hyphenated tier & orchestrator & -thinking models all omit --effort.
    for (const disallowed of [
      'gemini-4-neon-xhigh',
      'claude-opus-5-5-high',
      'claude-sonnet-5-5-medium',
      'gemini-4-hydrogen-xhigh',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-neon',
      'gemini-3.1-pro-low-thinking',
      'claude-opus-4-6-thinking',
    ]) {
      modelPin.model = disallowed;
      expect(resolveSessionLaunchEffort(ds, agy, disallowed, 'medium')).toBeUndefined();
    }
    // An explicit pin effort on a disallowed model is still dropped at launch.
    modelPin.model = 'claude-opus-4-6-thinking';
    modelPin.effort = 'medium';
    expect(resolveSessionLaunchEffort(ds, agy, modelPin.model, 'medium')).toBeUndefined();
    modelPin.effort = 'low';
    expect(resolveSessionLaunchEffort(ds, agy, modelPin.model, undefined)).toBeUndefined();
    delete modelPin.effort;
  });
  it('reports no Antigravity effort levels for built-in tier, orchestrator, and -thinking ids and rejects explicit efforts at write time', () => {
    expect(reasoningEffortsForCliModel('antigravity', 'gemini-3.1-pro-low-thinking')).toEqual([]);
    expect(reasoningEffortsForCliModel('antigravity', 'claude-opus-4-6-thinking')).toEqual([]);
    expect(reasoningEffortsForCliModel('antigravity', 'gemini-4-neon-high')).toEqual([]);
    expect(reasoningEffortsForCliModel('antigravity', 'gemini-4-neon-xhigh')).toEqual([]);
    expect(reasoningEffortsForCliModel('antigravity', 'claude-opus-5-5-medium')).toEqual([]);
    expect(reasoningEffortsForCliModel('antigravity', 'gemini-pro-orchestrator')).toEqual([]);
    expect(reasoningEffortsForCliModel('antigravity', 'gemini-pro-orchestrator-neon')).toEqual([]);
    // The suffix rule is case/whitespace tolerant, matching the resolver.
    expect(reasoningEffortsForCliModel('antigravity', 'Gemini-X-THINKING ')).toEqual([]);
    // Unsuffixed base models and empty (CLI default) keep the verified Antigravity table.
    expect(reasoningEffortsForCliModel('antigravity', 'gemini-4-neon')).toEqual(['low', 'medium', 'high']);
    expect(reasoningEffortsForCliModel('antigravity', undefined)).toEqual(['low', 'medium', 'high']);
    expect(validateModelPin({ model: 'gemini-3.1-pro-low-thinking', effort: 'medium' }, { cliId: 'antigravity' })).toBeTruthy();
    expect(validateModelPin({ model: 'claude-opus-4-6-thinking', effort: 'high' }, { cliId: 'antigravity' })).toBeTruthy();
    expect(validateModelPin({ model: 'gemini-4-neon-high', effort: 'high' }, { cliId: 'antigravity' })).toBeTruthy();
    expect(validateModelPin({ model: 'gemini-pro-orchestrator', effort: 'low' }, { cliId: 'antigravity' })).toBeTruthy();
    // Model-only pins and unsuffixed base models remain valid writes.
    expect(validateModelPin({ model: 'gemini-3.1-pro-low-thinking' }, { cliId: 'antigravity' })).toBeUndefined();
    expect(validateModelPin({ model: 'gemini-4-neon-high' }, { cliId: 'antigravity' })).toBeUndefined();
    expect(validateModelPin({ model: 'gemini-4-neon', effort: 'high' }, { cliId: 'antigravity' })).toBeUndefined();
  });
  it('gates effort on the FINAL effective model for disallowed Antigravity ids, independent of the level source', () => {
    // #5289: the disallowed-effort rule applies uniformly on the FINAL model
    // independent of where the residual level came from.
    const agy = { cliId: 'antigravity' as const };
    const thinking = 'gemini-3.1-pro-low-thinking';
    const otherThinking = 'claude-opus-4-6-thinking';
    const noPin: any = { session: { cliId: 'antigravity' } };
    // Residual session-row effort on disallowed Antigravity models.
    expect(resolveSessionLaunchEffort(noPin, agy, thinking, 'medium')).toBeUndefined();
    expect(resolveSessionLaunchEffort(noPin, agy, otherThinking, 'high')).toBeUndefined();
    expect(resolveSessionLaunchEffort(noPin, agy, 'gemini-4-neon-high', 'medium')).toBeUndefined();
    expect(resolveSessionLaunchEffort(noPin, agy, 'gemini-pro-orchestrator', 'high')).toBeUndefined();
    // A mismatched pin falls back to `prior`; the final model still decides.
    const mismatched: any = { session: { cliId: 'antigravity', modelPin: { ...pin, model: 'gemini-4-neon' } } };
    expect(resolveSessionLaunchEffort(mismatched, agy, thinking, 'medium')).toBeUndefined();
    // An adopt-suspended pin returns `prior`; same final-model gate.
    const adopted: any = { session: { cliId: 'antigravity', modelPin: { ...pin, model: 'gemini-4-neon' } }, adoptedFrom: {} };
    expect(resolveSessionLaunchEffort(adopted, agy, thinking, 'medium')).toBeUndefined();
    // A stale frozen dispatch spec must not bypass the model constraint, while
    // its priority boundary is preserved for effort-capable models.
    const staleDispatch: any = {
      session: { cliId: 'antigravity', modelPin: { ...pin }, dispatchLaunchSpec: { effective: { model: thinking, reasoningEffort: 'medium' } } },
    };
    expect(resolveSessionLaunchEffort(staleDispatch, agy, thinking, 'medium')).toBeUndefined();
    const supportedDispatch: any = {
      session: { cliId: 'antigravity', modelPin: { ...pin }, dispatchLaunchSpec: { effective: { model: 'gemini-4-neon', reasoningEffort: 'high' } } },
    };
    expect(resolveSessionLaunchEffort(supportedDispatch, agy, 'gemini-4-neon', 'medium')).toBe('high');
    // Positive controls: unsuffixed effort-capable Antigravity models keep the residual level.
    expect(resolveSessionLaunchEffort(noPin, agy, 'gemini-4-neon', 'medium')).toBe('medium');
    expect(resolveSessionLaunchEffort(noPin, agy, 'gemini-3.5-flash', 'high')).toBe('high');
    // Out-of-table legacy levels on a base model are launch-filtered (the saved
    // session value is preserved by worker-pool, but must not reach argv/ACP).
    for (const bad of ['xhigh', 'max', 'ultra'] as const) {
      expect(resolveSessionLaunchEffort(noPin, agy, 'gemini-4-neon', bad)).toBeUndefined();
    }
    // Space-separated native orchestrator display labels are disallowed too.
    expect(resolveSessionLaunchEffort(noPin, agy, 'Gemini Orchestrator', 'high')).toBeUndefined();
    expect(resolveSessionLaunchEffort(noPin, agy, 'Native Orchestrator', 'high')).toBeUndefined();
    // Other CLIs keep their existing no-pin inheritance unchanged.
    expect(resolveSessionLaunchEffort({ session: { cliId: 'codex' } }, { cliId: 'codex' }, 'gpt-6.1-terra', 'medium')).toBe('medium');
  });
  it('applies pin effort only to its matching model and gates levels its verified row refutes', () => {
    const ds = subject();
    expect(resolveSessionLaunchEffort(ds, bot, pin.model, 'low')).toBe('high');
    expect(resolveSessionLaunchEffort(ds, bot, 'other', 'low')).toBe('low');
    // A model without a table row is decided by the worker's launch-time
    // catalogue check (codex-reasoning-live-catalog.test.ts), not here.
    ds.session.modelPin.effort = 'ultra'; ds.session.modelPin.model = 'gpt-6-luna';
    expect(resolveSessionLaunchEffort(ds, bot, 'gpt-6-luna', 'low')).toBe('low');
    expect(modelPinView(ds.session, bot)).toMatchObject({ active: true, effortDowngradeNote: expect.any(String) });
    expect(modelPinView(ds.session, bot)?.inactiveReason).toBeUndefined();
  });
  it.each([
    [{ cliId: 'dsh-tui' }, { model: 'm' }],
    [{ cliId: 'codex', backendType: 'riff' }, { model: 'm' }],
    [{ cliId: 'codex' }, { model: 'x y' }],
    [{ cliId: 'codex' }, { model: 'gpt-5.2', effort: 'ultra' }],
    [{ cliId: 'cursor' }, { model: 'm', effort: 'high' }],
    [{ cliId: 'pi' }, { model: 'provider/new', effort: 'high' }],
  ] as const)('rejects unsupported explicit writes %j %j', (cfg, input) => {
    expect(validateModelPin(input, cfg)).toBeTruthy();
  });
  it('distinguishes Pi resume pinning from a model capability rejection', () => {
    const input = { model: 'provider/new', effort: 'high' };
    const piError = validateModelPin(input, { cliId: 'pi' });
    const capabilityError = validateModelPin(input, { cliId: 'cursor' });
    expect(piError).toBeTruthy();
    expect(capabilityError).toBeTruthy();
    // Do not pin prose: the two semantic failures must not share one message.
    expect(piError).not.toBe(capabilityError);
  });
  it('accepts model-capable CLIs without a curated model list and a second CLI effort', () => {
    expect(validateModelPin({ model: 'provider/new' }, { cliId: 'pi' })).toBeUndefined();
    expect(validateModelPin({ model: 'sonnet', effort: 'high' }, { cliId: 'claude-code' })).toBeUndefined();
  });
  it('copies explicit provenance on fork/recovery without aliasing or manufacturing a pin', () => {
    const parent = { model: 'bot-default', modelPin: { ...pin } } as Session;
    const child = {} as Session; inheritSessionLaunchConfiguration(parent, child);
    expect(child.modelPin).toEqual(pin); child.modelPin!.model = 'child-only'; expect(parent.modelPin).toEqual(pin);
    const old = {} as Session; inheritSessionLaunchConfiguration({ model: 'inherited' } as Session, old);
    expect(old.modelPin).toBeUndefined();
  });
});

it('App takeover clears every model source together', () => {
  const ds = { session: { model: 'record', modelPin: { ...pin } }, spawnModelOverride: 'one-shot', codexCapacityOverride: { model: 'one-shot' } };
  clearTakeoverModelSources(ds);
  expect(ds.session.model).toBeUndefined(); expect(ds.session.modelPin).toBeUndefined(); expect(ds.spawnModelOverride).toBeUndefined();
  expect(ds.codexCapacityOverride).toBeUndefined();
});

it('the worker applies restart/message launch fields and clears flags without changing an absent legacy payload', () => {
  const cfg = { model: 'old', reasoningEffort: 'low' as import('../src/services/codex-reasoning-effort.js').CodexReasoningEffort | undefined };
  applyWorkerLaunchModel(cfg, {}); expect(cfg).toEqual({ model: 'old', reasoningEffort: 'low' });
  applyWorkerLaunchModel(cfg, { model: pin.model, reasoningEffort: pin.effort }); expect(cfg).toEqual({ model: pin.model, reasoningEffort: pin.effort });
  applyWorkerLaunchModel(cfg, { model: null, reasoningEffort: null }); expect(cfg.model).toBeUndefined(); expect(cfg.reasoningEffort).toBeUndefined();
});

it('exposes pin model/source and inactive reason on the real session card payload', async () => {
  const { buildSessionCard } = await import('../src/im/lark/card-builder.js');
  const view = modelPinView({ cliId: 'codex', modelPin: pin }, { cliId: 'claude-code' });
  const card = JSON.parse(buildSessionCard('id', 'root', '', 'topic', 'codex', false, false, 'zh', false, undefined, undefined, view));
  const labels = card.elements.filter((e: any) => e.tag === 'div').map((e: any) => e.text?.content ?? '');
  expect(labels.some((label: string) => label.includes(pin.model) && label.includes(pin.source))).toBe(true);
  expect(labels.some((label: string) => label.includes(view!.inactiveReason!))).toBe(true);
});

it.each([
  ['gpt-6-astra', 'low'],
  ['gpt-6.1-terra', 'high'],
])('launch presentation carries spawn override %s and actual effort %s without changing priority', async (override, effort) => {
  const { resolveSessionModelPinView } = await import('../src/core/session-model.js');
  const ds: any = { session: { cliId: 'codex', reasoningEffort: 'low', modelPin: { ...pin } }, spawnModelOverride: override };
  const view = resolveSessionModelPinView(ds, bot)!;
  expect(view).toMatchObject({ active: false, shadowedBy: 'spawn-override', launchModel: override, launchEffort: effort });
  expect(view.inactiveReason).toBeUndefined(); expect(ds.spawnModelOverride).toBe(override);
  expect(modelPinText(view)).toContain(override);
});
it('a dispatch choice for the same model keeps its own effort above a persisted pin', async () => {
  const ds: any = { session: { cliId: 'codex', reasoningEffort: 'high', modelPin: { ...pin }, dispatchLaunchSpec: { effective: { model: pin.model, reasoningEffort: 'low' } } } };
  expect(resolveSessionModelPinView(ds, bot)).toMatchObject({ active: false, shadowedBy: 'dispatch', launchModel: pin.model, launchEffort: 'low' });
  expect(resolveSessionLaunchEffort(ds, bot, pin.model, 'high')).toBe('low');
});

describe('model pin presentation across dashboard and card snapshots', () => {
  const presentationBot = { cliId: 'codex' as const, model: 'gpt-6.1-sol', reasoningEffort: 'low' as const, apiOnly: true };
  afterEach(() => vi.restoreAllMocks());

  it.each(['gpt-6-astra', 'gpt-6.1-terra'])('dashboard and card snapshots match actual spawn choice under override %s', override => {
    vi.spyOn(store, 'updateSession').mockImplementation(() => {});
    vi.spyOn(registry, 'getBotBrand').mockReturnValue('feishu');
    vi.spyOn(registry, 'getBot').mockReturnValue({ config: presentationBot } as any);
    const ds: any = { session: { sessionId: 'presentation-pin', cliId: 'codex', agentFrozen: true, reasoningEffort: 'low',
      modelPin: { model: 'gpt-6.1-terra', effort: 'high', source: 'command', setBy: 'owner', setAt: 'now' },
      larkAppId: 'presentation-app', chatId: 'virtual_pin', rootMessageId: 'root', chatType: 'p2p', scope: 'thread', status: 'active', createdAt: new Date().toISOString() },
      larkAppId: 'presentation-app', chatId: 'virtual_pin', chatType: 'p2p', scope: 'thread', worker: { killed: false }, workerReady: true, hasHistory: true,
      spawnedAt: Date.now(), lastMessageAt: Date.now(), spawnModelOverride: override };
    const launch = __testOnly_sessionAgentConfig(ds, presentationBot);
    const view = resolveSessionModelPinView(ds, presentationBot)!;
    expect(view).toMatchObject({ active: false, shadowedBy: 'spawn-override', launchModel: launch.model, launchEffort: launch.reasoningEffort });
    expect(composeRowFromActive(ds, { includeTokenUsage: false }).modelPin).toEqual(view);
    expect(getDaemonStreamingCardUsageSnapshot(ds).modelPin).toEqual(view);
    const card = JSON.parse(buildSessionCard('id', 'root', '', 'topic', 'codex', false, false, 'zh', false, undefined, undefined, view));
    expect(JSON.stringify(card.elements)).toContain('spawn-override');
    expect(ds.spawnModelOverride).toBe(override);
  });

  it('explains the current model effort separately from the waiting pin on every existing presentation path', () => {
    vi.spyOn(store, 'updateSession').mockImplementation(() => {});
    vi.spyOn(registry, 'getBotBrand').mockReturnValue('feishu');
    vi.spyOn(registry, 'getBot').mockReturnValue({ config: presentationBot } as any);
    const ds: any = { session: { sessionId: 'waiting-pin', cliId: 'codex', agentFrozen: true, reasoningEffort: 'low',
      modelPin: { model: 'gpt-6.1-terra', effort: 'high', source: 'command', setBy: 'owner', setAt: 'now' },
      larkAppId: 'presentation-app', chatId: 'virtual_pin', rootMessageId: 'root', status: 'active', createdAt: new Date().toISOString() },
      activeModel: 'gpt-6-astra', activeReasoningEffort: 'low', larkAppId: 'presentation-app', chatId: 'virtual_pin',
      worker: { killed: false }, workerReady: true, hasHistory: true, spawnedAt: Date.now(), lastMessageAt: Date.now() };
    const view = resolveSessionModelPinView(ds, presentationBot)!;
    expect(view.launchEffort).toBe('high');
    for (const value of ['gpt-6-astra', 'low', 'gpt-6.1-terra', 'high']) expect(view.pendingEffortNote).toContain(value);
    expect(composeRowFromActive(ds, { includeTokenUsage: false }).modelPin?.pendingEffortNote).toBe(view.pendingEffortNote);
    expect(getDaemonStreamingCardUsageSnapshot(ds).modelPin?.pendingEffortNote).toBe(view.pendingEffortNote);
    expect(modelPinText(view)).toContain(view.pendingEffortNote);
    const card = JSON.parse(buildSessionCard('id', 'root', '', 'topic', 'codex', false, false, 'zh', false, undefined, undefined, view));
    expect(JSON.stringify(card.elements)).toContain(view.pendingEffortNote);
  });

  it('does not promise an unsupported waiting pin effort will apply', () => {
    const view = resolveSessionModelPinView({ session: { cliId: 'codex', reasoningEffort: 'low',
      modelPin: { model: 'gpt-6-luna', effort: 'ultra', source: 'command', setBy: 'owner', setAt: 'now' } },
      activeModel: 'gpt-6-astra', activeReasoningEffort: 'low' }, presentationBot)!;
    expect(view.effortDowngradeNote).toBeTruthy();
    expect(view.pendingEffortNote).toBeUndefined();
    expect(view.launchEffort).toBe('low');
  });
});
