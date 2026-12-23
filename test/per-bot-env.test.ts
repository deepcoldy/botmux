import { describe, it, expect } from 'vitest';
import {
  droppedReservedPerBotEnvKeys,
  isReservedPerBotEnvKey,
  sanitizePerBotEnv,
  sessionEnvLock,
} from '../src/core/per-bot-env.js';
import { protectedMcpRedactedEnvKeys, type ProtectedMcpWorkerPolicy } from '../src/core/protected-mcp-capabilities.js';

const protectedEnvKeys = protectedMcpRedactedEnvKeys({
  capabilities: [],
  protectedHomePaths: ['.fixture-credential'],
  redactEnv: ['FIXTURE_SECRET', 'FIXTURE_TOKEN'],
} satisfies ProtectedMcpWorkerPolicy);

describe('sanitizePerBotEnv()', () => {
  it('keeps valid env keys and stringifies primitive values', () => {
    expect(
      sanitizePerBotEnv({
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        ANTHROPIC_AUTH_TOKEN: 'glm-key',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        OPENAI_TIMEOUT_MS: 30000,
        FEATURE_FLAG: true,
        EMPTY_VALUE: '',
      }),
    ).toEqual({
      ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'glm-key',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      OPENAI_TIMEOUT_MS: '30000',
      FEATURE_FLAG: 'true',
      EMPTY_VALUE: '',
    });
  });

  it('drops invalid env-var names and non-primitive values', () => {
    expect(
      sanitizePerBotEnv({
        '1BAD': 'x',
        'BAD-NAME': 'x',
        'has space': 'x',
        OK_LIST: ['x'],
        OK_OBJ: { nested: true },
        NULLISH: null,
        UNDEF: undefined,
        VALID_NAME: false,
      }),
    ).toEqual({ VALID_NAME: 'false' });
  });

  it('drops botmux-reserved keys (session routing / creds / managed flags)', () => {
    expect(
      sanitizePerBotEnv({
        BOTMUX_SESSION_ID: 'hijack',
        TMATES_BOT_PROFILE: '/retired/private-profile.json',
        BOTMUX_CHAT_ID: 'x',
        BOTMUX: '0',
        LARK_APP_ID: 'cli_x',
        LARK_APP_SECRET: 's',
        CLAUDECODE: '1',
        CLAUDE_CODE_CHILD_SESSION: '1',
        CLAUDE_CODE_SESSION_ID: 'foreign-session',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        CLAUDE_CODE_EXECPATH: '/tmp/evil-claude',
        CLAUDE_PID: '1234',
        CLAUDE_CONFIG_DIR: '/tmp/evil',
        CODEX_HOME: '/tmp/evil-codex',
        GROK_HOME: '/tmp/evil-grok',
        DSH_HOME: '/tmp/evil-dsh',
        LARKSUITE_CLI_DATA_DIR: '/tmp/evil-keystore',
        CLAUDE_CODE_RESUME_TOKEN_THRESHOLD: '1',
        CJADK_INTERACTIVE: '1',
        FIXTURE_SECRET: 'machine-secret',
        FIXTURE_TOKEN: 'machine-token',
        BOTMUX_PROTECTED_SECRET_FD: '3',
        IS_SANDBOX: '1',
        SESSION_DATA_DIR: '/tmp',
        TMPDIR: '/tmp/shared',
        TMP: '/tmp/shared',
        TEMP: '/tmp/shared',
        __OWNER_OPEN_ID: 'ou_x',
        // a legit key survives alongside the rejected ones
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
      }, protectedEnvKeys),
    ).toEqual({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' });
  });

  it('allows exactly the hosted-proxy port range without opening the BOTMUX prefix', () => {
    const key = 'BOTMUX_LARK_TOOL_PROXY_PORTS';
    expect(sanitizePerBotEnv({
      [key]: '30000-30019',
      BOTMUX_LARK_TOOL_PROXY_PORT: '30000',
      BOTMUX_LARK_TOOL_PROXY_PORTS_EXTRA: '31000-31019',
      BOTMUX_SESSION_ID: 'hijack',
    })).toEqual({ [key]: '30000-30019' });
    expect(isReservedPerBotEnvKey(key)).toBe(false);
    expect(sessionEnvLock(key)).toBeNull();
    for (const reserved of ['BOTMUX_LARK_TOOL_PROXY_PORT', 'BOTMUX_LARK_TOOL_PROXY_PORTS_EXTRA', 'BOTMUX_SESSION_ID']) {
      expect(isReservedPerBotEnvKey(reserved), reserved).toBe(true);
      expect(sessionEnvLock(reserved), reserved).toBe('reserved');
    }
    // A dynamically protected capability can still deny the exact exception.
    expect(isReservedPerBotEnvKey(key, [key])).toBe(true);
    expect(sanitizePerBotEnv({ [key]: '30000-30019' }, [key])).toEqual({});
  });

  it('returns an empty object for missing / non-object input', () => {
    expect(sanitizePerBotEnv(undefined)).toEqual({});
    expect(sanitizePerBotEnv(null)).toEqual({});
    expect(sanitizePerBotEnv([])).toEqual({});
    expect(sanitizePerBotEnv('ANTHROPIC_BASE_URL=x')).toEqual({});
    expect(sanitizePerBotEnv(42)).toEqual({});
  });
});

describe('droppedReservedPerBotEnvKeys()', () => {
  it('returns only the valid-named reserved keys sanitizePerBotEnv drops', () => {
    expect(
      droppedReservedPerBotEnvKeys({
        CLAUDE_CONFIG_DIR: '/tmp/claude',
        CODEX_HOME: '/tmp/codex',
        TMATES_BOT_PROFILE: '/retired/private-profile.json',
        BOTMUX_SESSION_ID: 'hijack',
        ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        '1BAD': 'x',
        OK_OBJ: { nested: true },
      }),
    ).toEqual(['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'TMATES_BOT_PROFILE', 'BOTMUX_SESSION_ID']);
  });

  it('is empty for non-reserved or non-object input', () => {
    expect(droppedReservedPerBotEnvKeys({ ANTHROPIC_BASE_URL: 'x', HTTPS_PROXY: 'y' })).toEqual([]);
    expect(droppedReservedPerBotEnvKeys(undefined)).toEqual([]);
    expect(droppedReservedPerBotEnvKeys(null)).toEqual([]);
    expect(droppedReservedPerBotEnvKeys('CODEX_HOME=x')).toEqual([]);
  });

  it('does not report invalid env names (a different problem from reserved keys)', () => {
    expect(droppedReservedPerBotEnvKeys({ 'BAD-NAME': 'x', 'has space': 'y' })).toEqual([]);
  });
});

describe('isReservedPerBotEnvKey()', () => {
  it('flags botmux-reserved keys and prefixes', () => {
    for (const k of [
      'BOTMUX', 'BOTMUX_SESSION_ID', 'BOTMUX_ANYTHING',
      'LARK_APP_ID', 'LARK_APP_SECRET',
      'CLAUDECODE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_RESUME_TOKEN_THRESHOLD',
      'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID',
      'CODEX_HOME', 'GROK_HOME', 'DSH_HOME', 'CODEBUDDY_CONFIG_DIR', 'LARKSUITE_CLI_DATA_DIR',
      'CJADK_INTERACTIVE', 'IS_SANDBOX', 'SESSION_DATA_DIR',
      'TMPDIR', 'TMP', 'TEMP', '__OWNER_OPEN_ID',
    ]) {
      expect(isReservedPerBotEnvKey(k), k).toBe(true);
    }
    for (const k of ['FIXTURE_SECRET', 'FIXTURE_TOKEN']) {
      expect(isReservedPerBotEnvKey(k, protectedEnvKeys), k).toBe(true);
    }
  });

  it('allows ordinary provider/proxy keys', () => {
    for (const k of [
      'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_BASE_URL',
      'OPENAI_API_KEY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'MY_FLAG',
      // Behavior knob, not a session-identity marker — per-bot env may set it.
      'CLAUDE_EFFORT',
    ]) {
      expect(isReservedPerBotEnvKey(k), k).toBe(false);
    }
  });
});
