import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
  isAntigravityExistingAppServerConfig,
  isCodexExistingAppServerConfig,
  normalizeAntigravityServerFile,
  normalizeExistingAppServerConfig,
  normalizeExistingAppServerEndpoint,
} from '../src/core/existing-app-server.js';

describe('existing Codex App Server endpoint validation', () => {
  it('enables new thread creation explicitly and preserves the attach-only default', () => {
    const endpoint = 'unix:///tmp/shared.sock';
    expect(normalizeExistingAppServerConfig({ endpoint })).toEqual({ endpoint });
    expect(normalizeExistingAppServerConfig({ endpoint, newTopics: 'create' }))
      .toEqual({ endpoint, newTopics: 'create' });
    expect(() => normalizeExistingAppServerConfig({ endpoint, newTopics: true })).toThrow();
  });
  it.each([
    'unix:///home/testuser/.codex/app-server-control/app-server-control.sock',
    'unix:///tmp/codex.sock',
    'ws://127.0.0.1:9931',
  ])('accepts local endpoint %s', (endpoint) => {
    expect(normalizeExistingAppServerEndpoint(endpoint)).toBe(endpoint);
  });

  it.each([
    'unix://localhost/tmp/codex.sock',
    'unix:///tmp/codex.sock?token=secret',
    'ws://localhost:9931',
    'ws://127.0.0.1:9931/anything',
    'ws://127.0.0.1:9931?token=secret',
    'wss://127.0.0.1:9931',
    'https://127.0.0.1:9931',
    'ws://10.0.0.8:9931',
    'not-a-url',
  ])('rejects non-local or ambiguous endpoint %s', (endpoint) => {
    expect(() => normalizeExistingAppServerEndpoint(endpoint)).toThrow();
  });

  it.each([
    'unix:///tmp/codex.sock\u0000',
    'unix:///tmp/codex.sock\u001b',
    'unix:///tmp/codex.sock\u007f',
    'ws://127.0.0.1:9931\n',
  ])('rejects endpoint control characters before URL normalization', (endpoint) => {
    expect(() => normalizeExistingAppServerEndpoint(endpoint)).toThrow(/control characters/);
  });

  it('requires exactly an endpoint object when the feature is configured', () => {
    expect(normalizeExistingAppServerConfig(undefined)).toBeUndefined();
    expect(normalizeExistingAppServerConfig({
      endpoint: 'unix:///tmp/codex.sock',
    })).toEqual({
      endpoint: 'unix:///tmp/codex.sock',
    });
    expect(() => normalizeExistingAppServerConfig({})).toThrow(/endpoint/);
    expect(() => normalizeExistingAppServerConfig('unix:///tmp/codex.sock')).toThrow(/object/);
  });
});

describe('existing Antigravity shared server config validation', () => {
  it('defaults serverFile to ~/.gemini/antigravity-cli/daemon/cli-server.json when omitted', () => {
    const cfg = normalizeExistingAppServerConfig({}, 'existingAppServer', 'antigravity');
    expect(cfg).toEqual({ serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE });
    expect(isAntigravityExistingAppServerConfig(cfg)).toBe(true);
    expect(isCodexExistingAppServerConfig(cfg)).toBe(false);
  });

  it('accepts custom absolute and home-relative .json serverFile paths (including internal spaces)', () => {
    expect(normalizeAntigravityServerFile('~/.gemini/antigravity-cli/daemon/cli-server.json'))
      .toBe('~/.gemini/antigravity-cli/daemon/cli-server.json');
    expect(normalizeAntigravityServerFile('/tmp/agy-test/daemon/cli-server.json'))
      .toBe('/tmp/agy-test/daemon/cli-server.json');
    expect(normalizeAntigravityServerFile('/Users/First Last/.gemini/antigravity-cli/daemon/cli-server.json'))
      .toBe('/Users/First Last/.gemini/antigravity-cli/daemon/cli-server.json');
  });

  it.each([
    '',
    'relative/cli-server.json',
    '~/../etc/passwd.json',
    '/tmp/agy/../secret.json',
    '/tmp/agy\\cli-server.json',
    '/tmp/cli-server.txt',
    '/tmp/cli-server.json\n',
    ' /tmp/cli-server.json',
    '/tmp/cli-server.json ',
  ])('rejects unsafe or malformed serverFile %j', (raw) => {
    expect(() => normalizeAntigravityServerFile(raw)).toThrow();
  });

  it('accepts newTopics: create on antigravity while rejecting endpoint and invalid newTopics values', () => {
    expect(normalizeExistingAppServerConfig(
      { newTopics: 'create' },
      'existingAppServer',
      'antigravity',
    )).toEqual({
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      newTopics: 'create',
    });
    expect(() => normalizeExistingAppServerConfig(
      { endpoint: 'ws://127.0.0.1:13733' },
      'existingAppServer',
      'antigravity',
    )).toThrow(/serverFile/);
    expect(() => normalizeExistingAppServerConfig(
      { serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE, newTopics: 'invalid' },
      'existingAppServer',
      'antigravity',
    )).toThrow();
  });

  it('rejects Antigravity serverFile on Codex bots', () => {
    expect(() => normalizeExistingAppServerConfig(
      { serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE },
      'existingAppServer',
      'codex',
    )).toThrow(/serverFile is supported only for cliId "antigravity"/);
  });
});
