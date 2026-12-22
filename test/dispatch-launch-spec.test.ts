import { describe, expect, it, vi } from 'vitest';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { resolveDispatchLaunchSpec } from '../src/core/dispatch-launch-spec.js';

describe('dispatch launch spec validation', () => {
  const target = { cliId: 'codex' as const, model: 'gpt-5.6-sol', reasoningEffort: 'medium' as const };

  it('accepts catalog-verified gpt-6-astra + high', async () => {
    await expect(resolveDispatchLaunchSpec({ requested: { model: 'gpt-6-astra', reasoningEffort: 'high' }, target,
      detectModels: async () => ['gpt-6-astra'] })).resolves.toEqual({ ok: true,
      requested: { model: 'gpt-6-astra', reasoningEffort: 'high' }, effective: { model: 'gpt-6-astra', reasoningEffort: 'high' } });
  });

  it.each([
    { model: 'DeepSeek-V4-Pro', reasoningEffort: 'xhigh' },
    { model: 'auto', reasoningEffort: 'ultra', traexAutoModel: { enabled: true, models: ['DeepSeek-V4-Pro'] } },
  ])('retains parse-loaded TraeX $reasoningEffort on a catalog-verified model override', async config => {
    const target = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'dispatch_test', larkAppSecret: 'fixture', cliId: 'traex', ...config,
    }]))[0]!;
    expect(target.reasoningEffort).toBe(config.reasoningEffort);
    const detectModels = vi.fn(async () => ['future-live-model']);
    const result = await resolveDispatchLaunchSpec({ requested: { model: 'future-live-model' }, target, detectModels });
    expect(result).toEqual({ ok: true, requested: { model: 'future-live-model' },
      effective: { model: 'future-live-model', reasoningEffort: config.reasoningEffort } });
    expect(detectModels).toHaveBeenCalledOnce();
  });

  it('rejects a catalog-verified Codex model incompatible with inherited effort', async () => {
    const target = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'dispatch_codex', larkAppSecret: 'fixture', cliId: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'ultra',
    }]))[0]!;
    await expect(resolveDispatchLaunchSpec({ requested: { model: 'gpt-5.4' }, target,
      detectModels: async () => ['gpt-5.4'] })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('不支持') });
  });

  it('leaves Pi thinking session-local while allowing a classic dispatch model override', async () => {
    const target = { cliId: 'pi' as const, model: 'provider/default', reasoningEffort: 'high' as const };
    const detectModels = vi.fn(async () => ['provider/selected']);
    const model = 'provider/selected';
    await expect(resolveDispatchLaunchSpec({
      requested: { model, reasoningEffort: 'high' }, target, detectModels,
    })).resolves.toMatchObject({ ok: false });
    expect(detectModels).not.toHaveBeenCalled();
    await expect(resolveDispatchLaunchSpec({
      requested: { model }, target, detectModels,
    })).resolves.toEqual({ ok: true, requested: { model }, effective: { model } });
  });

  it('fails closed on missing live model, null/failed probe, thrown error, or static fallback, and only defers explicit unprobed outcomes', async () => {
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'gpt-nope', reasoningEffort: 'high' },
      target,
      detectModels: async () => ['gpt-5.6-sol'],
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('实时 model catalog') });

    // Plain null, explicit failure, static fallback, and thrown exceptions all fail closed.
    for (const detectModels of [
      async () => null,
      async () => ({ status: 'failed' as const, error: 'cli crashed' }),
      async () => ({ status: 'static_fallback' as const }),
      async () => { throw new Error('spawn failed'); },
    ]) {
      await expect(resolveDispatchLaunchSpec({
        requested: { model: 'gpt-nope', reasoningEffort: 'high' },
        target,
        detectModels,
      })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('实时 model catalog') });
    }

    // Explicitly unprobed outcome (e.g. Claude credential isolation / wrapper)
    // defers model authorization to the target daemon's dispatchLaunchPolicy.allowedModels.
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'claude-opus-5', reasoningEffort: 'high' },
      target: { cliId: 'claude-code', model: 'opus' },
      detectModels: async () => ({ status: 'unprobed', reason: 'claude_credential_isolation' }),
    })).resolves.toEqual({
      ok: true,
      requested: { model: 'claude-opus-5', reasoningEffort: 'high' },
      effective: { model: 'claude-opus-5', reasoningEffort: 'high' },
    });
  });

  it('skips catalog probe when only --reasoning-effort is overridden without --model', async () => {
    const detectModels = vi.fn(async () => ['gpt-5.6-sol']);
    await expect(resolveDispatchLaunchSpec({
      requested: { reasoningEffort: 'high' },
      target,
      detectModels,
    })).resolves.toEqual({
      ok: true,
      requested: { reasoningEffort: 'high' },
      effective: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    });
    expect(detectModels).not.toHaveBeenCalled();
  });

  it('drops inherited target effort on model-only overrides to Antigravity built-in tier/orchestrator and Claude Haiku, and rejects explicit effort', async () => {
    const agyTarget = { cliId: 'antigravity' as const, model: 'gemini-4-neon', reasoningEffort: 'high' as const };
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'gemini-4-neon-xhigh' },
      target: agyTarget,
      detectModels: async () => ['gemini-4-neon-xhigh', 'gemini-pro-orchestrator'],
    })).resolves.toEqual({
      ok: true,
      requested: { model: 'gemini-4-neon-xhigh' },
      effective: { model: 'gemini-4-neon-xhigh' },
    });
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'gemini-pro-orchestrator' },
      target: agyTarget,
      detectModels: async () => ['gemini-4-neon-xhigh', 'gemini-pro-orchestrator'],
    })).resolves.toEqual({
      ok: true,
      requested: { model: 'gemini-pro-orchestrator' },
      effective: { model: 'gemini-pro-orchestrator' },
    });
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'gemini-4-neon-xhigh', reasoningEffort: 'high' },
      target: agyTarget,
      detectModels: async () => ['gemini-4-neon-xhigh'],
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('不支持独立 --reasoning-effort') });

    const claudeTarget = { cliId: 'claude-code' as const, model: 'opus', reasoningEffort: 'high' as const };
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'haiku' },
      target: claudeTarget,
      detectModels: async () => ({ status: 'unprobed', reason: 'claude_credential_isolation' }),
    })).resolves.toEqual({
      ok: true,
      requested: { model: 'haiku' },
      effective: { model: 'haiku' },
    });
    await expect(resolveDispatchLaunchSpec({
      requested: { model: 'haiku', reasoningEffort: 'low' },
      target: claudeTarget,
      detectModels: async () => ({ status: 'unprobed', reason: 'claude_credential_isolation' }),
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('不支持独立 --reasoning-effort') });
  });

  it('rejects an invalid effort before consulting the catalog', async () => {
    const detectModels = vi.fn(async () => ['gpt-6-astra']);
    await expect(resolveDispatchLaunchSpec({ requested: { model: 'gpt-6-astra', reasoningEffort: 'extreme' },
      target: { cliId: 'traex', model: 'DeepSeek-V4-Pro' }, detectModels }))
      .resolves.toMatchObject({ ok: false, error: expect.stringContaining('只接受') });
    expect(detectModels).not.toHaveBeenCalled();
  });
});
