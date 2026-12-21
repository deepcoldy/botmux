import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DINGTALK_PLUGIN_ENABLE_COMMAND,
  DINGTALK_PLUGIN_INSTALL_COMMAND,
  DINGTALK_PLUGIN_PACKAGE,
  DINGTALK_PLUGIN_SERVICE_START_COMMAND,
  detectLegacyDingtalkConfig,
  dingtalkMigrationMessages,
  inspectDingtalkMigration,
  runDingtalkMigrationCli,
} from '../src/core/dingtalk-migration.js';
import { fleetStopWaitMs, resolveFleetMembers } from '../src/core/fleet-runtime.js';
import type { FleetState } from '../src/core/fleet-supervisor-policy.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function legacyFixture(configText = '{not json') {
  const root = mkdtempSync(join(tmpdir(), 'botmux-dingtalk-migration-'));
  dirs.push(root);
  const connection = join(root, 'connections', 'a'.repeat(64));
  const secrets = join(connection, 'secrets');
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  const config = join(connection, 'config.json');
  const secret = join(secrets, 'credential.secret');
  writeFileSync(config, configText, { mode: 0o600 });
  writeFileSync(secret, Buffer.from([0xff, 0x00, 0x73, 0x65, 0x63, 0x72, 0x65, 0x74]), { mode: 0o600 });
  return { root, connection, config, secret };
}

const emptyRegistry = () => ({ plugins: {} });
const officialRegistry = () => ({
  plugins: {
    dingtalk: {
      packageName: DINGTALK_PLUGIN_PACKAGE,
      manifest: { service: { nativeGateway: 1 } },
    },
  },
});

describe('legacy DingTalk migration shim', () => {
  it('detects even malformed legacy config without opening or changing config and secrets', () => {
    const f = legacyFixture();
    const before = [readFileSync(f.config), readFileSync(f.secret)];
    const entries = readdirSync(f.connection, { withFileTypes: true }).map(row => row.name);

    expect(detectLegacyDingtalkConfig(f.root)).toBe('present');
    const status = inspectDingtalkMigration({ root: f.root, readRegistry: emptyRegistry });
    expect(status).toEqual({ legacy: 'present', plugin: 'missing' });
    expect(dingtalkMigrationMessages(status).join('\n')).toContain(DINGTALK_PLUGIN_INSTALL_COMMAND);
    expect([readFileSync(f.config), readFileSync(f.secret)]).toEqual(before);
    expect(readdirSync(f.connection, { withFileTypes: true }).map(row => row.name)).toEqual(entries);
  });

  it('keeps startup quiet and does not read the plugin registry without legacy config', () => {
    const root = join(mkdtempSync(join(tmpdir(), 'botmux-dingtalk-absent-')), 'missing');
    dirs.push(root);
    const readRegistry = vi.fn(() => { throw new Error('must not be read'); });
    const status = inspectDingtalkMigration({ root, readRegistry });
    expect(status.legacy).toBe('absent');
    expect(dingtalkMigrationMessages(status)).toEqual([]);
    expect(readRegistry).not.toHaveBeenCalled();
  });

  it('fails operational for an unreadable registry and never claims a successful handoff', () => {
    const f = legacyFixture();
    const status = inspectDingtalkMigration({
      root: f.root,
      readRegistry: () => { throw new Error('EACCES'); },
    });
    expect(status).toEqual({ legacy: 'present', plugin: 'unknown' });
    const guidance = dingtalkMigrationMessages(status).join('\n');
    expect(guidance).toContain(DINGTALK_PLUGIN_INSTALL_COMMAND);
    expect(guidance).not.toContain('已由官方插件接管');
  });

  it('recognizes only the official native-gateway package for old-config handoff', () => {
    const f = legacyFixture(JSON.stringify({
      version: 1,
      clientId: 'legacy-client',
      corpId: 'legacy-corp',
      robotCode: 'legacy-robot',
      allowedUsers: ['legacy-admin'],
      admins: ['legacy-admin'],
      groupSessionMode: 'per_user',
      secretEnv: 'DINGTALK_LEGACY_SECRET',
      managedCore: {
        botId: 'local_legacy', cli: 'claude-code', backend: 'tmux',
        workingDirectory: '/workspace/legacy', stateDir: '/workspace/legacy-state', port: 19000,
      },
    }));
    const installed = inspectDingtalkMigration({ root: f.root, readRegistry: officialRegistry });
    expect(installed).toEqual({ legacy: 'present', plugin: 'installed' });
    const messages = dingtalkMigrationMessages(installed).join('\n');
    expect(messages).toContain('status --json');
    expect(messages).not.toContain(DINGTALK_PLUGIN_INSTALL_COMMAND);

    const wrongPackage = inspectDingtalkMigration({
      root: f.root,
      readRegistry: () => ({
        plugins: { dingtalk: { packageName: 'unrelated-package', manifest: { service: { nativeGateway: 1 } } } },
      }),
    });
    expect(wrongPackage.plugin).toBe('missing');
  });

  it('provides actionable CLI guidance and preserves help semantics', () => {
    const lines: string[] = [];
    expect(runDingtalkMigrationCli(['status'], {
      readRegistry: emptyRegistry,
      print: line => lines.push(line),
    })).toBe(1);
    const output = lines.join('\n');
    expect(output).toContain(DINGTALK_PLUGIN_INSTALL_COMMAND);
    expect(output).toContain(DINGTALK_PLUGIN_ENABLE_COMMAND);
    expect(output).toContain(DINGTALK_PLUGIN_SERVICE_START_COMMAND);

    lines.length = 0;
    expect(runDingtalkMigrationCli(['--help'], {
      readRegistry: officialRegistry,
      print: line => lines.push(line),
    })).toBe(0);
    expect(lines.join('\n')).toContain(DINGTALK_PLUGIN_ENABLE_COMMAND);
  });

  it('does not compose a built-in fleet member when old config appears', () => {
    const f = legacyFixture();
    vi.stubEnv('BOTMUX_TOPIC_SEARCH', '0');
    vi.stubEnv('BOTMUX_DINGTALK_ROOT', f.root);
    const before = resolveFleetMembers({ baseEnv: { BOTMUX_DINGTALK_ROOT: f.root } });
    writeFileSync(join(f.connection, 'another-state.json'), '{broken', { mode: 0o600 });
    const after = resolveFleetMembers({ baseEnv: { BOTMUX_DINGTALK_ROOT: f.root } });
    expect(after).toEqual(before);
    expect(after.some(member => member.group === 'dingtalk')).toBe(false);
    expect(after.some(member => member.external?.args?.includes('dingtalk'))).toBe(false);
  });

  it('retains enough stop time for a legacy gateway during the upgrade restart', () => {
    const state = {
      procs: [{
        name: `dingtalk-${'a'.repeat(12)}`,
        status: 'online',
        pid: process.pid,
      }],
    } as FleetState;
    expect(fleetStopWaitMs(1_000, state)).toBeGreaterThan(1_000);
    expect(fleetStopWaitMs(1_000, null)).toBe(1_000);
  });
});
