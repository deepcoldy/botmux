import { describe, expect, it } from 'vitest';
import { triggerEnvDigest, validTriggerEnv } from '../src/services/trigger-env.js';

describe('validTriggerEnv', () => {
  it('accepts a normal provider environment map', () => {
    expect(validTriggerEnv({
      PROVIDER_API_KEY: 'fixture-credential',
      PROVIDER_REGION: 'example',
      HTTPS_PROXY: 'http://127.0.0.1:8080',
      ANTHROPIC_BASE_URL: 'https://example.invalid',
      CLAUDE_EFFORT: 'high',
    })).toBe(true);
  });

  it('rejects non-object inputs and empty maps', () => {
    expect(validTriggerEnv(undefined)).toBe(false);
    expect(validTriggerEnv(null)).toBe(false);
    expect(validTriggerEnv('PROVIDER_API_KEY=x')).toBe(false);
    expect(validTriggerEnv(['PROVIDER_API_KEY'])).toBe(false);
    expect(validTriggerEnv(42)).toBe(false);
    expect(validTriggerEnv({})).toBe(false);
  });

  it('rejects keys that are not valid POSIX env names', () => {
    for (const key of ['bad-name', '1LEADING_DIGIT', 'HAS SPACE', 'A.B', '']) {
      expect(validTriggerEnv({ [key]: 'x' }), `key ${JSON.stringify(key)}`).toBe(false);
    }
  });

  it('rejects botmux-reserved identity, routing and data-root keys', () => {
    for (const key of [
      'BOTMUX_OWNER_OPEN_ID',
      'BOTMUX_SESSION_ID',
      'BOTMUX_DAEMON_IPC_PORT',
      '__OWNER_OPEN_ID',
      'SESSION_DATA_DIR',
      'BOTS_CONFIG',
      'LARK_APP_ID',
      'LARK_APP_SECRET',
      'CODEX_HOME',
      'CLAUDE_CONFIG_DIR',
      'LARKSUITE_CLI_DATA_DIR',
      'TMPDIR',
      'TMP',
      'TEMP',
    ]) {
      expect(validTriggerEnv({ [key]: 'value' }), `reserved key ${key}`).toBe(false);
    }
  });

  it('rejects keys owned by the identity wrapper even when the bot does not use it', () => {
    // The edge validator uses the strictest lock context so a request can never
    // pre-empt the shell/git identity wrappers.
    for (const key of ['ZDOTDIR', 'BASH_ENV', 'GIT_ASKPASS', 'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_2', 'GIT_CONFIG_VALUE_2']) {
      expect(validTriggerEnv({ [key]: 'value' }), `identity key ${key}`).toBe(false);
    }
  });

  it('rejects dynamic-loader, node options and unbounded git config injection keys', () => {
    for (const key of [
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'LD_BIND_NOW',
      'DYLD_INSERT_LIBRARIES',
      'DYLD_FALLBACK_LIBRARY_PATH',
      'NODE_OPTIONS',
      'GIT_CONFIG_KEY_3',
      'GIT_CONFIG_VALUE_9',
    ]) {
      expect(validTriggerEnv({ [key]: 'value' }), `injection key ${key}`).toBe(false);
    }
  });

  it('rejects PATH and HOME so a request cannot retarget binary or config resolution', () => {
    expect(validTriggerEnv({ PATH: '/tmp/evil' })).toBe(false);
    expect(validTriggerEnv({ HOME: '/tmp/evil-home' })).toBe(false);
  });

  it('rejects non-string values and NUL bytes', () => {
    expect(validTriggerEnv({ PROVIDER_REGION: false })).toBe(false);
    expect(validTriggerEnv({ PROVIDER_REGION: 42 })).toBe(false);
    expect(validTriggerEnv({ PROVIDER_REGION: null })).toBe(false);
    expect(validTriggerEnv({ PROVIDER_REGION: { nested: true } })).toBe(false);
    expect(validTriggerEnv({ PROVIDER_API_KEY: 'a\0b' })).toBe(false);
  });

  it('enforces the entry-count and total-byte bounds at their boundaries', () => {
    const sixtyFour: Record<string, string> = {};
    for (let i = 0; i < 64; i += 1) sixtyFour[`K${i}`] = 'v';
    expect(validTriggerEnv(sixtyFour)).toBe(true);

    const sixtyFive: Record<string, string> = {};
    for (let i = 0; i < 65; i += 1) sixtyFive[`K${i}`] = 'v';
    expect(validTriggerEnv(sixtyFive)).toBe(false);

    expect(validTriggerEnv({ BIG: 'x'.repeat(32 * 1024) })).toBe(false);
    // Per entry the budget counts key bytes + value bytes + 2: 3 + v + 2 <= 32768.
    expect(validTriggerEnv({ BIG: 'x'.repeat(32 * 1024 - 5) })).toBe(true);
  });
});

describe('triggerEnvDigest', () => {
  it('is a sha256 digest of the canonical map and is order-independent', () => {
    const digest = triggerEnvDigest({ PROVIDER_API_KEY: 'k', PROVIDER_REGION: 'r' });
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(triggerEnvDigest({ PROVIDER_REGION: 'r', PROVIDER_API_KEY: 'k' })).toBe(digest);
  });

  it('binds every value so a changed credential changes the digest', () => {
    expect(triggerEnvDigest({ PROVIDER_API_KEY: 'a' }))
      .not.toBe(triggerEnvDigest({ PROVIDER_API_KEY: 'b' }));
    expect(triggerEnvDigest({ A: '1' })).not.toBe(triggerEnvDigest({ A: '1', B: '2' }));
  });
});
