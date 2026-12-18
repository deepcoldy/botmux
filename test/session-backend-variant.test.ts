import { describe, expect, it } from 'vitest';
import { resolveSessionBackendVariant } from '../src/core/session-backend-variant.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';

const bot = { cliId: 'traex', modelBackendVariant: 'standard' as const };

describe('session backend variant at launch', () => {
  it('pins a legacy Ark session to standard even if the terminal default is max', () => {
    const variant = resolveSessionBackendVariant({ cliId: 'traex' }, bot);
    const args = createTraexAdapter('/test/traex').buildArgs({
      sessionId: 'legacy', resume: false, model: 'ark-custom', modelBackendVariant: variant,
    });
    expect(args).toContain('model_backend_variant="standard"');
  });

  it('keeps a deliberate max choice for another session', () => {
    expect(resolveSessionBackendVariant({ cliId: 'traex', modelBackendVariant: 'max' }, bot)).toBe('max');
  });

  it('inherits a bot choice when starting a new session', () => {
    expect(resolveSessionBackendVariant({}, bot)).toBe('standard');
  });

  it('preserves explicit entry selections including an absent variant', () => {
    expect(resolveSessionBackendVariant({ cliLaunchSnapshot: { cliId: 'traex', modelBackendVariant: 'max' } }, bot)).toBe('max');
    expect(resolveSessionBackendVariant({ cliLaunchSnapshot: { cliId: 'traex', modelBackendVariant: null } }, bot)).toBeUndefined();
  });

  it('does not import defaults into another CLI, adopted session, or dispatch specification', () => {
    expect(resolveSessionBackendVariant({ cliId: 'codex' }, bot)).toBeUndefined();
    expect(resolveSessionBackendVariant({ cliId: 'traex' }, { cliId: 'codex', modelBackendVariant: 'max' })).toBeUndefined();
    expect(resolveSessionBackendVariant({ cliId: 'traex', adoptedFrom: {} }, bot)).toBeUndefined();
    expect(resolveSessionBackendVariant({ cliId: 'traex', dispatchLaunchSpec: {} }, bot)).toBeUndefined();
  });
});
