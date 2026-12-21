import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DINGTALK_PLUGIN_ENABLE_COMMAND,
  DINGTALK_PLUGIN_INSTALL_COMMAND,
  DINGTALK_PLUGIN_PACKAGE,
  DINGTALK_PLUGIN_SERVICE_START_COMMAND,
  detectLegacyDingtalkConfig,
  dingtalkMigrationMessages,
  hasLegacyDingtalkConfig,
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

function validLegacyConfig(): string {
  return JSON.stringify({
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
      workingDirectory: '/tmp', stateDir: '/tmp/legacy-state', port: 19000,
    },
  });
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

  it('distinguishes truly missing directories from dangling root or connections symlinks', () => {
    const base = mkdtempSync(join(tmpdir(), 'botmux-dingtalk-missing-'));
    dirs.push(base);
    expect(detectLegacyDingtalkConfig(join(base, 'missing-root'))).toBe('absent');

    const ordinary = join(base, 'ordinary');
    mkdirSync(ordinary);
    expect(detectLegacyDingtalkConfig(ordinary)).toBe('absent');

    const validRootLink = join(base, 'valid-root-link');
    symlinkSync(ordinary, validRootLink);
    expect(detectLegacyDingtalkConfig(validRootLink)).toBe('absent');

    const danglingRoot = join(base, 'dangling-root');
    symlinkSync(join(base, 'missing-target'), danglingRoot);
    expect(detectLegacyDingtalkConfig(danglingRoot)).toBe('unknown');
    expect(detectLegacyDingtalkConfig(`${danglingRoot}/`)).toBe('unknown');
    expect(detectLegacyDingtalkConfig(join(danglingRoot, 'child'))).toBe('unknown');
    expect(hasLegacyDingtalkConfig(danglingRoot)).toBe(true);
    expect(detectLegacyDingtalkConfig(join(base, 'missing-parent', 'child'))).toBe('absent');

    const danglingConnections = join(base, 'dangling-connections');
    mkdirSync(danglingConnections);
    symlinkSync(join(base, 'missing-connections'), join(danglingConnections, 'connections'));
    expect(detectLegacyDingtalkConfig(danglingConnections)).toBe('unknown');
    expect(hasLegacyDingtalkConfig(danglingConnections)).toBe(true);
  });

  it.each(['empty', 'secret-only', 'state-only'] as const)('treats a half-published %s connection as unknown', shape => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-dingtalk-incomplete-'));
    dirs.push(root);
    const connection = join(root, 'connections', 'a'.repeat(64));
    mkdirSync(connection, { recursive: true });
    if (shape === 'secret-only') {
      const secrets = join(connection, 'secrets');
      mkdirSync(secrets);
      writeFileSync(join(secrets, 'credential.secret'), 'not-read-by-presence-probe', { mode: 0o600 });
    }
    if (shape === 'state-only') writeFileSync(join(connection, 'state.json'), '{partial');

    expect(detectLegacyDingtalkConfig(root)).toBe('unknown');
    expect(hasLegacyDingtalkConfig(root)).toBe(true);
  });

    it('lets damaged or incomplete entries dominate valid siblings in either scan order', () => {
    for (const validHash of ['a', 'b'] as const) {
      const root = mkdtempSync(join(tmpdir(), 'botmux-dingtalk-mixed-order-'));
      dirs.push(root);
      const damagedHash = validHash === 'a' ? 'b' : 'a';
      const connection = join(root, 'connections', validHash.repeat(64));
      mkdirSync(connection, { recursive: true });
      writeFileSync(join(connection, 'config.json'), '{legacy');
      writeFileSync(join(root, 'connections', damagedHash.repeat(64)), '{broken');
      expect(detectLegacyDingtalkConfig(root)).toBe('unknown');
    }

    const mixed = mkdtempSync(join(tmpdir(), 'botmux-dingtalk-mixed-incomplete-'));
    dirs.push(mixed);
    const complete = join(mixed, 'connections', 'a'.repeat(64));
    const incomplete = join(mixed, 'connections', 'b'.repeat(64), 'secrets');
    mkdirSync(complete, { recursive: true });
    mkdirSync(incomplete, { recursive: true });
    writeFileSync(join(complete, 'config.json'), '{legacy');
    writeFileSync(join(incomplete, 'credential.secret'), 'not-read-by-presence-probe');
    expect(detectLegacyDingtalkConfig(mixed)).toBe('unknown');
  });

  it.each(['hashed-entry', 'connections'] as const)('keeps a damaged %s registry visible as recovery-required configuration', shape => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-dingtalk-damaged-registry-'));
    dirs.push(root);
    const target = shape === 'connections'
      ? join(root, 'connections')
      : join(root, 'connections', 'a'.repeat(64));
    if (shape === 'hashed-entry') mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '{broken');
    const readRegistry = vi.fn(() => { throw new Error('must not be read'); });

    const status = inspectDingtalkMigration({ root, readRegistry });
    expect(status).toEqual({ legacy: 'unknown', plugin: 'unknown' });
    expect(hasLegacyDingtalkConfig(root)).toBe(true);
    const guidance = dingtalkMigrationMessages(status).join('\n');
    expect(guidance).toContain('不能把此状态当作从未配置');
    expect(guidance).not.toContain(DINGTALK_PLUGIN_INSTALL_COMMAND);
    expect(readRegistry).not.toHaveBeenCalled();
    expect(readFileSync(target, 'utf8')).toBe('{broken');
  });

  it('uses the strict registry by default and never turns truncation into install guidance', () => {
    const f = legacyFixture();
    const home = mkdtempSync(join(tmpdir(), 'botmux-dingtalk-strict-registry-'));
    dirs.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.botmux');
    mkdirSync(directory, { recursive: true });
    const registry = join(directory, 'plugins-registry.json');
    const truncated = '{"schemaVersion":1,"plugins":{"recoverable-other":{"id":"recoverable-other"';
    writeFileSync(registry, truncated);

    const status = inspectDingtalkMigration({ root: f.root });
    expect(status).toEqual({ legacy: 'present', plugin: 'unknown' });
    expect(dingtalkMigrationMessages(status).join('\n')).not.toContain(DINGTALK_PLUGIN_INSTALL_COMMAND);
    const lines: string[] = [];
    expect(runDingtalkMigrationCli(['status'], { print: line => lines.push(line) })).toBe(1);
    expect(lines.join('\n')).toContain('plugins-registry.json');
    expect(lines.join('\n')).not.toContain(DINGTALK_PLUGIN_INSTALL_COMMAND);
    expect(readFileSync(registry, 'utf8')).toBe(truncated);
  });

  it('fails operational for an unreadable registry without recommending an overwrite', () => {
    const f = legacyFixture();
    const status = inspectDingtalkMigration({
      root: f.root,
      readRegistry: () => { throw new Error('EACCES'); },
    });
    expect(status).toEqual({ legacy: 'present', plugin: 'unknown' });
    const guidance = dingtalkMigrationMessages(status).join('\n');
    expect(guidance).toContain('plugins-registry.json');
    expect(guidance).not.toContain(DINGTALK_PLUGIN_INSTALL_COMMAND);
    expect(guidance).not.toContain(DINGTALK_PLUGIN_ENABLE_COMMAND);
  });

  it('recognizes only the official native-gateway package for old-config handoff', () => {
    const f = legacyFixture(validLegacyConfig());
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

  it('does not compose a built-in fleet member for a valid desired-running legacy connection', () => {
    const f = legacyFixture(validLegacyConfig());
    vi.stubEnv('BOTMUX_TOPIC_SEARCH', '0');
    vi.stubEnv('BOTMUX_DINGTALK_ROOT', f.root);
    const canonicalConfig = join(realpathSync(f.connection), 'config.json');
    const configId = createHash('sha256').update(canonicalConfig).digest('hex');
    writeFileSync(join(f.root, 'fleet-desired.json'), JSON.stringify({
      version: 1,
      connections: { [configId]: { desired: 'running', updatedAt: new Date(0).toISOString() } },
    }), { mode: 0o600 });

    const members = resolveFleetMembers({ baseEnv: { BOTMUX_DINGTALK_ROOT: f.root } });
    expect(members.some(member => member.name === `dingtalk-${configId.slice(0, 12)}`)).toBe(false);
    expect(members.some(member => member.group === 'dingtalk')).toBe(false);
    expect(members.some(member => member.external?.args?.includes('dingtalk'))).toBe(false);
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
