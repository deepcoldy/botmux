import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  it.skipIf(process.platform !== 'linux')('restarts only an incompatible registered service, not an unrelated startup failure', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc2-restart-'));
    const cliPath = join(home, 'opencode2');
    const events = join(home, 'events');
    const request = { cliPath, env: { HOME: home, EVENTS: events } };
    try {
      writeFileSync(cliPath, `#!/bin/sh
printf '%s\\n' "$*" >> "$EVENTS"
if [ "$2" = start ]; then
  printf '%s\\n' 'Error: Background service uses an incompatible health protocol.' >&2
  exit 1
fi
exit 0
`, { mode: 0o755 });
      await expect(startOpenCode2SharedService(request)).resolves.toBeUndefined();
      expect(readFileSync(events, 'utf8')).toBe('service start\nservice start\nservice restart\n');

      writeFileSync(events, '');
      writeFileSync(cliPath, `#!/bin/sh
printf '%s\\n' "$*" >> "$EVENTS"
if [ "$2" = start ]; then
  printf '%s\\n' 'configuration rejected' >&2
  exit 4
fi
exit 0
`);
      await expect(startOpenCode2SharedService(request)).rejects.toThrow('start failed (4)');
      expect(readFileSync(events, 'utf8')).toBe('service start\n');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('rechecks under a cross-worker lock so concurrent recovery restarts only once', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc2-concurrent-restart-'));
    const cliPath = join(home, 'opencode2');
    const events = join(home, 'events');
    const healthy = join(home, 'healthy');
    const starts = join(home, 'starts');
    mkdirSync(starts);
    const request = { cliPath, env: { HOME: home, EVENTS: events, HEALTHY: healthy, STARTS: starts } };
    try {
      writeFileSync(cliPath, `#!/bin/sh
printf '%s\\n' "$*" >> "$EVENTS"
if [ "$2" = start ]; then
  if [ -f "$HEALTHY" ]; then exit 0; fi
  : > "$STARTS/$$"
  attempt=0
  while [ "$attempt" -lt 500 ]; do
    count=0
    for seen in "$STARTS"/*; do [ -f "$seen" ] && count=$((count + 1)); done
    [ "$count" -ge 2 ] && break
    attempt=$((attempt + 1))
    sleep 0.01
  done
  [ "$count" -ge 2 ] || exit 90
  printf '%s\\n' 'Error: Background service uses an incompatible health protocol.' >&2
  exit 1
fi
if [ "$2" = restart ]; then
  sleep 0.2
  : > "$HEALTHY"
fi
exit 0
`, { mode: 0o755 });
      await Promise.all([
        startOpenCode2SharedService(request),
        startOpenCode2SharedService(request),
      ]);
      const lines = readFileSync(events, 'utf8').trim().split('\n');
      expect(lines.filter(line => line === 'service restart')).toHaveLength(1);
      expect(lines.filter(line => line === 'service start')).toHaveLength(4);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('recognizes the incompatible-service error after a large stderr prefix', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc2-large-stderr-'));
    const cliPath = join(home, 'opencode2');
    const events = join(home, 'events');
    const request = { cliPath, env: { HOME: home, EVENTS: events } };
    try {
      writeFileSync(cliPath, `#!/bin/sh
printf '%s\\n' "$*" >> "$EVENTS"
if [ "$2" = start ]; then
  printf '%70000s\\n' x >&2
  printf '%s\\n' 'Error: Background service uses an incompatible health protocol.' >&2
  exit 1
fi
exit 0
`, { mode: 0o755 });
      await expect(startOpenCode2SharedService(request)).resolves.toBeUndefined();
      const lines = readFileSync(events, 'utf8').trim().split('\n');
      expect(lines.filter(line => line === 'service restart')).toHaveLength(1);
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
