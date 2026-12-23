import { describe, expect, it } from 'vitest';
import { planChildSpawnEnv } from '../src/core/child-spawn-env.js';
import { freezeRuntimeHostEnv } from '../src/core/agent-runtime.js';
import {
  antigravitySharedSpawnRequiredEnv,
  createAntigravitySharedServerBinding,
} from '../src/services/antigravity-shared-server.js';

const scope = { resume: false, cliId: 'antigravity', willReattachPersistent: false } as const;
const FORCE_KEY = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE';

describe('planChildSpawnEnv requiredEnv (runtime-plugin contract)', () => {
  it('re-asserts a host-mandated selector when a pass-through plugin resolved before it was stamped', () => {
    // Exact #5273 P2-2 shape: the hook baseline predates the force decision,
    // so the plugin env lacks the key; the worker freezes it and passes the
    // mandatory value via requiredEnv.
    const hostEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/h' };
    const pluginEnv: Record<string, string> = { ...hostEnv };
    const frozen = freezeRuntimeHostEnv(pluginEnv, hostEnv);
    const plan = planChildSpawnEnv({
      baseEnv: { ...hostEnv, [FORCE_KEY]: '1' },
      runtimeEnv: frozen,
      requiredEnv: { [FORCE_KEY]: '1' },
      scope,
    });
    expect(plan.childEnv[FORCE_KEY]).toBe('1');
  });

  it('restores a key an allowlist-shrinking plugin dropped', () => {
    const hostEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/h', [FORCE_KEY]: '1' };
    // Plugin returns only a safe subset.
    const pluginEnv: Record<string, string> = { PATH: '/usr/bin' };
    const frozen = freezeRuntimeHostEnv(pluginEnv, hostEnv);
    const plan = planChildSpawnEnv({
      baseEnv: hostEnv,
      runtimeEnv: frozen,
      requiredEnv: { [FORCE_KEY]: '1' },
      scope,
    });
    expect(plan.childEnv[FORCE_KEY]).toBe('1');
    expect(plan.childEnv.PATH).toBe('/usr/bin');
  });

  it('host requiredEnv wins over a plugin-supplied value for the same key', () => {
    const plan = planChildSpawnEnv({
      baseEnv: { [FORCE_KEY]: '1' },
      runtimeEnv: { [FORCE_KEY]: '0' },
      requiredEnv: { [FORCE_KEY]: '1' },
      scope,
    });
    expect(plan.childEnv[FORCE_KEY]).toBe('1');
  });

  it('keeps requiredEnv on the plain (non-plugin) baseEnv path too', () => {
    const plan = planChildSpawnEnv({
      baseEnv: { PATH: '/usr/bin' },
      requiredEnv: { [FORCE_KEY]: '1' },
      scope,
    });
    expect(plan.childEnv[FORCE_KEY]).toBe('1');
  });

  it.each([
    ['drops', { PATH: '/usr/bin' }],
    ['rewrites', { PATH: '/usr/bin', HOME: '/tmp/a-different-server-home' }],
  ])('re-pins frozen shared-server HOME when a runtime plugin %s it', (_kind, runtimeEnv) => {
    const binding = createAntigravitySharedServerBinding(undefined, '/tmp/frozen-agy-home');
    const requiredEnv = antigravitySharedSpawnRequiredEnv(binding);
    const hostEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/tmp/host-home' };
    const plan = planChildSpawnEnv({
      baseEnv: hostEnv,
      botEnv: requiredEnv,
      runtimeEnv: freezeRuntimeHostEnv(runtimeEnv, hostEnv),
      requiredEnv,
      scope,
    });
    // Same childEnv + injectEnv precedence as PTY and shell post-rcfile injection.
    expect({ ...plan.childEnv, ...plan.injectEnv }.HOME).toBe('/tmp/frozen-agy-home');
    expect(plan.injectEnv).toBeUndefined();
  });
});
