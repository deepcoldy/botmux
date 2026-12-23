import { describe, expect, it } from 'vitest';
import { planChildSpawnEnv } from '../src/core/child-spawn-env.js';
import { isReservedPerBotEnvKey } from '../src/core/per-bot-env.js';
import { applySessionTagPathEnv, SESSION_TAG_PATH_ENV } from '../src/core/session-tag-env.js';
import { clearBotmuxPromptEnv } from '../src/skills/zero-injection.js';

describe('BOTMUX_SESSION_TAG_PATH', () => {
  it('pins an unambiguous JSON path and deletes stale values when no selection exists', () => {
    const env: NodeJS.ProcessEnv = { [SESSION_TAG_PATH_ENV]: 'stale' };
    applySessionTagPathEnv(env, {
      selection: { path: ['proj-a', 'core service'], toggles: {} },
      seq: 1, submittedSeq: 0, sync: 'pending', cardExpired: false, sentAt: 'now',
    });
    expect(env[SESSION_TAG_PATH_ENV]).toBe('["proj-a","core service"]');
    applySessionTagPathEnv(env, null);
    expect(env[SESSION_TAG_PATH_ENV]).toBeUndefined();
  });

  it('is reserved from bots.json and survives the common child-spawn plan', () => {
    expect(isReservedPerBotEnvKey(SESSION_TAG_PATH_ENV)).toBe(true);
    const plan = planChildSpawnEnv({
      baseEnv: { [SESSION_TAG_PATH_ENV]: '["proj-a"]' },
      botEnv: { [SESSION_TAG_PATH_ENV]: 'attacker-controlled' },
      scope: { fresh: true },
    });
    expect(plan.childEnv[SESSION_TAG_PATH_ENV]).toBe('["proj-a"]');
    expect(plan.injectEnv?.[SESSION_TAG_PATH_ENV]).toBeUndefined();
  });

  it('clears the tag path together with prompt injection when promptInjection=none', () => {
    const env = { [SESSION_TAG_PATH_ENV]: '["proj-a"]' };
    clearBotmuxPromptEnv(env);
    expect(env[SESSION_TAG_PATH_ENV]).toBe('');
  });
});
