/**
 * schedule-model-override.test.ts
 *
 * Per-task model / reasoning effort (ScheduledTask.model / .reasoningEffort),
 * resolved against the live bot at fire time.
 *
 * The point of the unit is fail-soft: a schedule pins its model months before a
 * run, and by then the bot may run another CLI or a model that dropped a level.
 * None of that may turn into a skipped run — it degrades to the bot's own
 * configuration and reports why.
 */
import { describe, it, expect } from 'vitest';
import { resolveScheduleModelOverride } from '../src/core/schedule-model-override.js';

const CODEX = { cliId: 'codex' as const, model: 'gpt-5.5' };

describe('resolveScheduleModelOverride — nothing asked for', () => {
  it('a task without an override resolves to nothing and warns about nothing', () => {
    expect(resolveScheduleModelOverride({}, CODEX)).toEqual({ warnings: [] });
  });

  it('an all-whitespace model is not an override', () => {
    expect(resolveScheduleModelOverride({ model: '   ' }, CODEX)).toEqual({ warnings: [] });
  });
});

describe('resolveScheduleModelOverride — codex', () => {
  it('passes a pinned model and effort through', () => {
    expect(resolveScheduleModelOverride(
      { model: 'gpt-5.6-sol', reasoningEffort: 'xhigh' },
      CODEX,
    )).toEqual({ model: 'gpt-5.6-sol', reasoningEffort: 'xhigh', warnings: [] });
  });

  it('trims the stored model', () => {
    expect(resolveScheduleModelOverride({ model: '  gpt-5.2  ' }, CODEX).model).toBe('gpt-5.2');
  });

  it('validates effort against the TASK model, not the bot model', () => {
    // ultra exists on gpt-5.6-sol but not on the bot's configured gpt-5.5. The
    // task pinned the former, so the pairing is legal.
    const resolved = resolveScheduleModelOverride(
      { model: 'gpt-5.6-sol', reasoningEffort: 'ultra' },
      CODEX,
    );
    expect(resolved).toEqual({ model: 'gpt-5.6-sol', reasoningEffort: 'ultra', warnings: [] });
  });

  it('drops an effort the resolved model does not offer, keeping the model', () => {
    const resolved = resolveScheduleModelOverride(
      { model: 'gpt-5.5', reasoningEffort: 'ultra' },
      CODEX,
    );
    expect(resolved.model).toBe('gpt-5.5');
    expect(resolved.reasoningEffort).toBeUndefined();
    expect(resolved.warnings).toHaveLength(1);
    expect(resolved.warnings[0]).toContain('ultra');
  });

  it('an effort-only task is validated against the BOT model', () => {
    // No task model → the run uses gpt-5.5, which caps at xhigh.
    expect(resolveScheduleModelOverride({ reasoningEffort: 'ultra' }, CODEX).reasoningEffort)
      .toBeUndefined();
    expect(resolveScheduleModelOverride({ reasoningEffort: 'high' }, CODEX))
      .toEqual({ reasoningEffort: 'high', warnings: [] });
  });
});

describe('resolveScheduleModelOverride — CLI gate', () => {
  it.each([
    { cliId: 'codex', model: 'gpt-5.5' },
    { cliId: 'codex-app', model: 'gpt-5.5' },
    { cliId: 'grok', model: 'grok-4.6' },
    { cliId: 'traex', model: 'gpt-6-astra' },
    { cliId: 'remote-runner', model: 'provider-model' },
    { cliId: 'claude-code', model: 'claude-opus-5' },
    { cliId: 'kimi', model: 'kimi-code/k3' },
    { cliId: 'zcode', model: 'provider-model' },
    { cliId: 'antigravity', model: 'gemini-3-pro' },
  ] as const)('preserves the existing $cliId task override contract', ({ cliId, model }) => {
    expect(resolveScheduleModelOverride({ model, reasoningEffort: 'high' }, { cliId }))
      .toEqual({ model, reasoningEffort: 'high', warnings: [] });
  });

  it.each([
    { model: 'minimax/MiniMax-M3' },
    { reasoningEffort: 'high' as const },
    { model: 'minimax/MiniMax-M3.1-Flash', reasoningEffort: 'max' as const },
  ])('keeps a stored MiniMax task on the bot configuration: %j', task => {
    const resolved = resolveScheduleModelOverride(task, {
      cliId: 'minimax', model: 'minimax/MiniMax-M3.1-Flash',
    });
    expect(resolved.model).toBeUndefined();
    expect(resolved.reasoningEffort).toBeUndefined();
    expect(resolved.warnings).toHaveLength(1);
    expect(resolved.warnings[0]).toContain('minimax');
  });

  it('does not warn for a MiniMax task without overrides', () => {
    expect(resolveScheduleModelOverride({}, { cliId: 'minimax' })).toEqual({ warnings: [] });
  });

  it('drops both on a CLI without the per-turn model contract', () => {
    // Mirrors the trigger API gate: a codex model id must never reach an OpenCode
    // bot just because someone re-pointed the task's bot.
    const resolved = resolveScheduleModelOverride(
      { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
      { cliId: 'opencode' },
    );
    expect(resolved.model).toBeUndefined();
    expect(resolved.reasoningEffort).toBeUndefined();
    expect(resolved.warnings).toHaveLength(1);
    expect(resolved.warnings[0]).toContain('opencode');
  });

  it('says so explicitly when the bot has no cliId at all', () => {
    const resolved = resolveScheduleModelOverride({ model: 'gpt-5.5' }, {});
    expect(resolved.model).toBeUndefined();
    expect(resolved.warnings[0]).toContain('(unset)');
  });

  it('a task with no override stays silent even on an unsupported CLI', () => {
    expect(resolveScheduleModelOverride({}, { cliId: 'opencode' })).toEqual({ warnings: [] });
  });

  it('claude-code takes an override too, but not codex-only ultra', () => {
    expect(resolveScheduleModelOverride(
      { model: 'claude-opus-5', reasoningEffort: 'max' },
      { cliId: 'claude-code' },
    )).toEqual({ model: 'claude-opus-5', reasoningEffort: 'max', warnings: [] });

    const ultra = resolveScheduleModelOverride(
      { model: 'claude-opus-5', reasoningEffort: 'ultra' },
      { cliId: 'claude-code' },
    );
    expect(ultra.model).toBe('claude-opus-5');
    expect(ultra.reasoningEffort).toBeUndefined();
  });

  it('antigravity accepts per-task model overrides and enforces its effort rules', () => {
    // Tier-encoded catalog slugs (e.g. gemini-helium-high) carry their tier in the
    // model id itself: keep the model override and drop standalone effort with a warning.
    const tiered = resolveScheduleModelOverride(
      { model: 'gemini-helium-high', reasoningEffort: 'high' },
      { cliId: 'antigravity', model: 'gemini-4-neon-high' },
    );
    expect(tiered.model).toBe('gemini-helium-high');
    expect(tiered.reasoningEffort).toBeUndefined();
    expect(tiered.warnings).toHaveLength(1);

    // Model-only tier-encoded override passes cleanly without warnings.
    expect(resolveScheduleModelOverride(
      { model: 'gemini-helium-high' },
      { cliId: 'antigravity', model: 'gemini-4-neon-high' },
    )).toEqual({ model: 'gemini-helium-high', warnings: [] });

    // Non-tiered models accept low/medium/high and drop unsupported ultra.
    const unsupportedEffort = resolveScheduleModelOverride(
      { model: 'gemini-3-pro', reasoningEffort: 'ultra' },
      { cliId: 'antigravity' },
    );
    expect(unsupportedEffort.model).toBe('gemini-3-pro');
    expect(unsupportedEffort.reasoningEffort).toBeUndefined();
    expect(unsupportedEffort.warnings).toHaveLength(1);
  });
});

describe('resolveScheduleModelOverride — group-default launch models', () => {
  const thread = (chatId: string) => ({ chatId, scope: 'thread' as const, chatType: 'group' as const });
  const bot = (model: string, groupDefaultModels: Record<string, { antigravity: string }>) => ({
    cliId: 'antigravity' as const, model, groupDefaultModels,
  });

  it('drops an effort that the actual tier-encoded group default cannot accept', () => {
    const resolved = resolveScheduleModelOverride(
      { reasoningEffort: 'high' },
      bot('gemini-3-pro', { oc_a: { antigravity: 'gemini-helium-low' } }),
      [thread('oc_a')],
    );
    expect(resolved.reasoningEffort).toBeUndefined();
    expect(resolved.warnings).toHaveLength(1);
    expect(resolved.warnings[0]).toContain('gemini-helium-low');
  });

  it('keeps an effort supported by the group base model even when the bot model encodes a tier', () => {
    expect(resolveScheduleModelOverride(
      { reasoningEffort: 'high' },
      bot('gemini-helium-low', { oc_a: { antigravity: 'gemini-3-pro' } }),
      [thread('oc_a')],
    )).toEqual({ reasoningEffort: 'high', warnings: [] });
  });

  it('ignores group defaults for chat-scope and p2p sessions', () => {
    const config = bot('gemini-3-pro', { oc_a: { antigravity: 'gemini-helium-low' } });
    for (const target of [
      { chatId: 'oc_a', scope: 'chat' as const, chatType: 'group' as const },
      { chatId: 'oc_a', scope: 'thread' as const, chatType: 'p2p' as const },
    ]) {
      expect(resolveScheduleModelOverride({ reasoningEffort: 'high' }, config, [target]))
        .toEqual({ reasoningEffort: 'high', warnings: [] });
    }
  });

  it('requires the effort to be valid for every multi-chat target', () => {
    const targets = [thread('oc_a'), thread('oc_b')];
    const rejected = resolveScheduleModelOverride(
      { reasoningEffort: 'high' },
      bot('gemini-3-pro', {
        oc_a: { antigravity: 'gemini-4-neon' },
        oc_b: { antigravity: 'gemini-helium-low' },
      }),
      targets,
    );
    expect(rejected.reasoningEffort).toBeUndefined();
    expect(rejected.warnings[0]).toContain('gemini-helium-low');

    expect(resolveScheduleModelOverride(
      { reasoningEffort: 'high' },
      bot('gemini-3-pro', {
        oc_a: { antigravity: 'gemini-4-neon' },
        oc_b: { antigravity: 'gemini-3-pro' },
      }),
      targets,
    )).toEqual({ reasoningEffort: 'high', warnings: [] });
  });

  it('keeps an explicit task model ahead of the group default', () => {
    expect(resolveScheduleModelOverride(
      { model: 'gemini-3-pro', reasoningEffort: 'high' },
      bot('gemini-helium-low', { oc_a: { antigravity: 'gemini-helium-low' } }),
      [thread('oc_a')],
    )).toEqual({ model: 'gemini-3-pro', reasoningEffort: 'high', warnings: [] });
  });
});

describe('resolveScheduleModelOverride — caller-resolved launch model (routes)', () => {
  const codexCfg = {
    cliId: 'codex' as const,
    model: 'gpt-6.2-sol',
    groupDefaultModels: { oc_a: { codex: 'gpt-5.6-sol' } },
  };
  const target = (launchModel?: string) => ({
    chatId: 'oc_a', scope: 'thread' as const, chatType: 'group' as const,
    groupDefaultModelsSnapshot: { codex: 'gpt-5.6-sol' }, launchModel,
  });

  it('uses the routed backup model even when the group default supports the level', () => {
    // The Codex defaultTasks route rewrites gpt-5.6-sol -> gpt-5.5 at launch, and
    // gpt-5.5 has no ultra level.
    const resolved = resolveScheduleModelOverride(
      { reasoningEffort: 'ultra' },
      codexCfg,
      [target('gpt-5.5')],
    );
    expect(resolved.reasoningEffort).toBeUndefined();
    expect(resolved.warnings).toHaveLength(1);
    expect(resolved.warnings[0]).toContain('gpt-5.5');
  });

  it('keeps a level supported by the routed model despite the group default differing', () => {
    const resolved = resolveScheduleModelOverride(
      { reasoningEffort: 'ultra' },
      codexCfg,
      [target('gpt-5.6-sol')],
    );
    expect(resolved).toEqual({ reasoningEffort: 'ultra', warnings: [] });
  });

  it('honors an explicitly undefined resolved model as the CLI default', () => {
    const resolved = resolveScheduleModelOverride(
      { reasoningEffort: 'high' },
      codexCfg,
      [target(undefined)],
    );
    // codex's default table accepts the common levels without a model row.
    expect(resolved.reasoningEffort).toBe('high');
    expect(resolved.warnings).toHaveLength(0);
  });
});
