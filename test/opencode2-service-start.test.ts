import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openCodeServiceEnv, startOpenCode2SharedService, usesOpenCode2Service } from '../src/core/opencode2-service-start.js';

describe('OpenCode 2 shared service startup', () => {
  it('respects legacy and explicit server selection', () => {
    for (const version of ['2 v0.0.0-next-16334', 'opencode v2.7.0-beta.1', '1.9.9']) {
      expect(usesOpenCode2Service(version, [])).toBe(false);
    }
    for (const arg of ['--standalone', '--server', '--server=http://localhost']) {
      expect(usesOpenCode2Service('2.6.4', [arg])).toBe(false);
    }
    expect(usesOpenCode2Service(undefined, ['--auto'])).toBe(true);
  });

  it.skipIf(process.platform !== 'linux')('propagates startup failure and rechecks on the next launch', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc2-start-'));
    const cliPath = join(home, 'opencode2');
    try {
      const request = { cliPath, env: { HOME: home } };
      writeFileSync(cliPath, '#!/bin/sh\nexit 4\n', { mode: 0o755 });
      await expect(startOpenCode2SharedService(request)).rejects.toThrow('failed (4)');
      writeFileSync(cliPath, '#!/bin/sh\nexit 0\n');
      await expect(startOpenCode2SharedService(request)).resolves.toBeUndefined();
      writeFileSync(cliPath, '#!/bin/sh\nexit 5\n');
      await expect(startOpenCode2SharedService(request)).rejects.toThrow('failed (5)');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('redacts session and identity env, retains host SESSION_DATA_DIR, and overlays only HOME/XDG from the pane', () => {
    const hostHome = '/host/home';
    const paneHome = '/pane/home';
    const hostData = '/host/session-data';
    const cleaned = openCodeServiceEnv({
      HOME: hostHome,
      PATH: '/usr/bin:/bin',
      XDG_CONFIG_HOME: '/host/config',
      XDG_STATE_HOME: '/host/state',
      SESSION_DATA_DIR: hostData,
      BOTMUX_SESSION_ID: 'session-fixture', BOTMUX_TURN_ID: 'turn', BOTMUX_CHAT_ID: 'chat',
      BOTMUX_ROOT_MESSAGE_ID: 'root', BOTMUX_LARK_APP_ID: 'app', BOTMUX_DISPATCH_ATTEMPT: '2',
      BOTMUX_ORIGIN_CHANNEL_ID: 'channel', BOTMUX_CUSTOM: 'unknown', BOTMUX: '1',
      BOTMUX_LARK_APP_SECRET: 'fixture-secret',
      BOTMUX_IDENTITY_BIN: '/host/identity/bin',
      BOTMUX_LARK_TOOL_BINDING: '/host/identity/binding',
      OPENCODE_SESSION_ID: 'ses_fixture',
      OPENCODE_CLI_CONFIG_CONTENT: '{"theme":"per-session"}',
      __OWNER_OPEN_ID: 'ou_fixture',
      ZDOTDIR: '/host/identity/bin/shell',
      BASH_ENV: '/host/identity/bin/shell/bash_env.sh',
      CLAUDECODE: 'fixture',
    }, {
      HOME: paneHome,
      XDG_CONFIG_HOME: '/pane/config',
      XDG_DATA_HOME: '/pane/data',
      XDG_STATE_HOME: '/pane/state',
      XDG_CACHE_HOME: '/pane/cache',
      XDG_RUNTIME_DIR: '/pane/runtime',
      SESSION_DATA_DIR: '/pane/session-data-must-not-win',
    });

    expect(cleaned).toMatchObject({
      HOME: paneHome,
      XDG_CONFIG_HOME: '/pane/config',
      XDG_DATA_HOME: '/pane/data',
      XDG_STATE_HOME: '/pane/state',
      XDG_CACHE_HOME: '/pane/cache',
      XDG_RUNTIME_DIR: '/pane/runtime',
      SESSION_DATA_DIR: hostData,
      PATH: '/usr/bin:/bin',
    });
    expect(Object.keys(cleaned).some(key => key.startsWith('BOTMUX_'))).toBe(false);
    expect(cleaned).not.toHaveProperty('BOTMUX');
    expect(cleaned).not.toHaveProperty('__OWNER_OPEN_ID');
    expect(cleaned).not.toHaveProperty('OPENCODE_SESSION_ID');
    expect(cleaned).not.toHaveProperty('OPENCODE_CLI_CONFIG_CONTENT');
    expect(cleaned).not.toHaveProperty('ZDOTDIR');
    expect(cleaned).not.toHaveProperty('BASH_ENV');
    expect(cleaned).not.toHaveProperty('CLAUDECODE');
  });
});
