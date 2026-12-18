import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import { textSpawnResult } from './helpers/spawn-result.js';

type TextSpawnSync = (
  command: string,
  args?: readonly string[],
  options?: SpawnSyncOptionsWithStringEncoding,
) => SpawnSyncReturns<string>;

const spawn = vi.fn();
const spawnSync = vi.fn<TextSpawnSync>();
const execSync = vi.fn();

// Command assertions use the bare name whether or not this host has herdr on PATH.
vi.mock('../src/utils/herdr-executable.js', () => ({ herdrExecutable: () => 'herdr' }));
vi.mock('node:child_process', () => ({ spawn, spawnSync, execSync }));

async function loadSubject() {
  return import('../src/setup/ensure-herdr-integrations.js');
}

describe('ensureHerdrIntegrations official integrations', () => {
  beforeEach(() => {
    spawn.mockReset();
    spawnSync.mockReset();
    execSync.mockReset();
    spawnSync.mockReturnValue(textSpawnResult({ status: 0 }));
    // Empty status output ⇒ every mapped integration is treated as missing.
    execSync.mockReturnValue('');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('maps the four official CLIs to herdr integrations, dedupes codex-app, and installs missing ones', async () => {
    const { ensureHerdrIntegrations } = await loadSubject();
    const result = await ensureHerdrIntegrations([
      'claude-code',
      'codex',
      'codex-app',
      'opencode',
      'hermes',
    ]);

    expect(result.attempted).toEqual(['claude', 'codex', 'hermes', 'opencode']);
    expect(result.installed).toEqual(['claude', 'codex', 'hermes', 'opencode']);
    expect(result.alreadyInstalled).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.unsupportedCliIds).toEqual([]);

    const installArgs = spawnSync.mock.calls
      .filter(([, args]) => Array.isArray(args) && args[0] === 'integration' && args[1] === 'install')
      .map(([, args]) => args);
    expect(installArgs).toHaveLength(4);
    expect(installArgs).toEqual(expect.arrayContaining([
      ['integration', 'install', 'claude'],
      ['integration', 'install', 'codex'],
      ['integration', 'install', 'hermes'],
      ['integration', 'install', 'opencode'],
    ]));
  });

  it('skips integrations the status probe reports as installed', async () => {
    execSync.mockReturnValue('claude installed (version 4)\ncodex: version 2 installed\n');
    const { ensureHerdrIntegrations } = await loadSubject();
    const result = await ensureHerdrIntegrations(['claude-code', 'codex', 'opencode']);

    expect(result.alreadyInstalled).toEqual(['claude', 'codex']);
    expect(result.installed).toEqual(['opencode']);
    const installArgs = spawnSync.mock.calls.map(([, args]) => args);
    expect(installArgs).toEqual([['integration', 'install', 'opencode']]);
  });

  it('records a failed install with a manual command and keeps going', async () => {
    spawnSync.mockImplementation((_command, args) => {
      if (Array.isArray(args) && args[2] === 'hermes') {
        return textSpawnResult({ status: 1, stderr: 'hermes boom' });
      }
      return textSpawnResult({ status: 0 });
    });
    const { ensureHerdrIntegrations } = await loadSubject();
    const result = await ensureHerdrIntegrations(['claude-code', 'hermes']);

    expect(result.installed).toEqual(['claude']);
    expect(result.failed).toEqual([{
      name: 'hermes',
      reason: 'hermes boom',
      manualCommand: 'herdr integration install hermes',
    }]);
  });

  it('does not treat traex as an unsupported CLI and performs no child calls for traex-only hosts', async () => {
    const { ensureHerdrIntegrations } = await loadSubject();
    const result = await ensureHerdrIntegrations(['traex']);

    // TraeX >= 0.214.1 reports state via native OSC 7501; no herdr integration
    // or plugin bootstrap exists anymore.
    expect(result).toEqual({
      attempted: [],
      installed: [],
      alreadyInstalled: [],
      failed: [],
      unsupportedCliIds: [],
    });
    expect(result).not.toHaveProperty('traexPlugin');
    expect(spawnSync).not.toHaveBeenCalled();
    expect(execSync).not.toHaveBeenCalled();
  });

  it('installs the official integrations for a mixed traex + claude host', async () => {
    const { ensureHerdrIntegrations } = await loadSubject();
    const result = await ensureHerdrIntegrations(['traex', 'claude-code']);

    expect(result.attempted).toEqual(['claude']);
    expect(result.installed).toEqual(['claude']);
    expect(result.unsupportedCliIds).toEqual([]);
  });

  it('lists unmapped CLIs as unsupported without attempting an install', async () => {
    const { ensureHerdrIntegrations } = await loadSubject();
    const result = await ensureHerdrIntegrations(['some-future-cli'] as any);

    expect(result.unsupportedCliIds).toEqual(['some-future-cli']);
    expect(result.attempted).toEqual([]);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('invokes herdr with a credential-redacted environment', async () => {
    for (const [key, value] of Object.entries({
      LARK_APP_SECRET: 'legacy-bot-secret',
      GITHUB_TOKEN: 'ghp_leaked',
      BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET: 'h5-app-secret',
    })) vi.stubEnv(key, value);

    const { ensureHerdrIntegrations } = await loadSubject();
    await ensureHerdrIntegrations(['claude-code']);

    expect(spawnSync.mock.calls.length).toBeGreaterThan(0);
    for (const [, , opts] of spawnSync.mock.calls) {
      const env = (opts as { env?: NodeJS.ProcessEnv })?.env;
      expect(env, 'herdr must be spawned with an explicit redacted env').toBeTruthy();
      for (const key of ['LARK_APP_SECRET', 'GITHUB_TOKEN', 'BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET']) {
        expect(key in env!, key).toBe(false);
      }
      expect(env!.PATH).toBe(process.env.PATH);
    }
  });
});
