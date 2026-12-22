/**
 * Daemon-side session-env views (core/session-env-host.ts): masking of the
 * machine baseline, both tmux servers' frozen global env (read + one-off
 * removal), and a running CLI's real environment from /proc.
 */
import './helpers/require-fenced-data-dir.js';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const botConfig = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const proc = vi.hoisted(() => ({ pid: 603_127, environment: undefined as string | undefined }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = (path: Parameters<typeof actual.readFileSync>[0], options?: any) => {
    if (proc.environment !== undefined && path === `/proc/${proc.pid}/environ`) return proc.environment;
    return actual.readFileSync(path, options);
  };
  return { ...actual, readFileSync };
});
vi.mock('../src/utils/process-identity.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/utils/process-identity.js')>();
  return { ...actual, readProcessStartIdentity: (pid: number) => pid === proc.pid && proc.environment !== undefined
    ? 'fixture-process-identity'
    : actual.readProcessStartIdentity(pid) };
});
vi.mock('../src/bot-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/bot-registry.js')>()),
  getBot: () => ({ config: botConfig.current }),
}));

import { config } from '../src/config.js';
import {
  botSessionEnvView,
  globalSessionEnvView,
  liveSessionEnvView,
  parseTmuxShowEnvironmentOutput,
  readTmuxServerGlobalEnv,
  removeTmuxServerGlobalEnv,
  revealLiveSessionEnvValue,
  revealSessionEnvValue,
  sessionEnvTmuxSockets,
  tmuxServersEnvView,
} from '../src/core/session-env-host.js';
import { sessionEnvFingerprint, writeSessionEnvStamp } from '../src/services/session-env-stamp.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';

let cfgDir: string;
beforeAll(() => {
  cfgDir = mkdtempSync(join(tmpdir(), 'session-env-host-'));
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(cfgDir, 'config.json');
});
afterAll(() => {
  delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  rmSync(cfgDir, { recursive: true, force: true });
});

describe('machine baseline views', () => {
  afterEach(() => { delete process.env.SE_HOST_SECRET_TOKEN; delete process.env.GITHUB_TOKEN; delete process.env.SE_PLAIN; });

  it('masks credentials, lists redacted host names, and reveals on request', () => {
    const botmuxAmbient = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('BOTMUX')));
    for (const key of Object.keys(botmuxAmbient)) delete process.env[key];
    delete process.env.SE_BASEENV_ONLY;
    try {
      process.env.SE_HOST_SECRET_TOKEN = 'host-secret-sentinel-0000';
      process.env.GITHUB_TOKEN = 'gh-sentinel';
      process.env.SE_PLAIN = 'plain-value';
      const view = globalSessionEnvView({ baseEnv: {
        PATH: process.env.PATH ?? '',
        SE_HOST_SECRET_TOKEN: process.env.SE_HOST_SECRET_TOKEN,
        GITHUB_TOKEN: process.env.GITHUB_TOKEN,
        SE_PLAIN: process.env.SE_PLAIN,
        // Present ONLY in the explicit baseEnv, never on process.env: proves the
        // option is actually honored rather than falling back to process.env.
        SE_BASEENV_ONLY: 'baseenv-only-sentinel',
        // Reserved botmux key supplied via baseEnv must stay out of the rows.
        BOTMUX_BASEENV_PROBE: 'baseenv-secret-value',
      } });
      const json = JSON.stringify(view);
      expect(json).not.toContain('host-secret-sentinel');
      expect(json).not.toContain('gh-sentinel');
      expect(json).not.toContain('baseenv-secret-value');
      expect(view.redactedHostKeys).toContain('GITHUB_TOKEN');
      expect(view.rows.find(r => r.key === 'SE_HOST_SECRET_TOKEN')).toMatchObject({ source: 'host', masked: true });
      expect(view.rows.find(r => r.key === 'SE_PLAIN')).toMatchObject({ value: 'plain-value' });
      expect(view.rows.find(r => r.key === 'SE_BASEENV_ONLY')).toMatchObject({ value: 'baseenv-only-sentinel' });
      expect(view.rows.filter(r => r.key.startsWith('BOTMUX'))).toEqual([]);
      expect(revealSessionEnvValue('SE_HOST_SECRET_TOKEN')).toBe('host-secret-sentinel-0000');
      // viewers without reveal rights see nothing readable
      expect(JSON.stringify(globalSessionEnvView({ maskAll: true }))).not.toContain('plain-value');
    } finally {
      Object.assign(process.env, botmuxAmbient);
      delete process.env.SE_BASEENV_ONLY;
    }
  });

  it('bot view applies the global layer under the bot layer and the identity lock', () => {
    process.env.SE_PLAIN = 'plain-value';
    botConfig.current = { larkAppId: 'app_a', cliId: 'claude-code', env: { SE_PLAIN: 'bot-value', ZDOTDIR: '/z' }, envUnset: ['LANG'] };
    const view = botSessionEnvView(botConfig.current as any);
    expect(view.rows.find(r => r.key === 'SE_PLAIN')).toMatchObject({ source: 'bot', state: 'set', entry: 'set', value: 'bot-value' });
    expect(view.identityLockedKeys).toEqual(['ZDOTDIR', 'BASH_ENV']);
    expect(view.identityIgnoredKeys).toEqual(['ZDOTDIR']);
    expect(view.rows.find(r => r.key === 'ZDOTDIR')).toBeUndefined();
  });
});

const hasTmux = process.platform === 'linux' && spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;

describe('tmux servers', () => {
  it('parses tmux show-environment output preserving multiline values, internal blank lines, and ignoring unsets', () => {
    const raw = [
      'SINGLE=one',
      '-REMOVED_VAR',
      'stray line after unset',
      'MULTI=line1',
      '',
      'line3 after empty line',
      'NON_IDENTIFIER_RECORD-WITH-HYPHEN=secret',
      'trailing after rejected record',
      'VALID_RECORD=val',
      '-LIKE_UNSET',
      'AFTER=next',
      '',
    ].join('\n');

    expect(parseTmuxShowEnvironmentOutput(raw)).toEqual({
      SINGLE: 'one',
      MULTI: 'line1\n\nline3 after empty line',
      VALID_RECORD: 'val',
      AFTER: 'next',
    });
  });

  it('drops records whose names contain spaces or tabs instead of appending them to the previous variable', () => {
    // tmux set-environment accepts these names; their values must not show up
    // unmasked inside an ordinary variable.
    const raw = [
      'AAAA=harmless-value',
      'AAAA B=sk-live-SPACENAME-abcdef',
      'BBBB=harmless-b',
      'BBBB\tC=sk-live-TABNAME',
      'CCCC=harmless-c',
      '-CCCC D',
      '',
    ].join('\n');

    expect(parseTmuxShowEnvironmentOutput(raw)).toEqual({
      AAAA: 'harmless-value',
      BBBB: 'harmless-b',
      CCCC: 'harmless-c',
    });
  });

  it('joins an indented continuation line without "=" but cuts the value at one with "="', () => {
    expect(parseTmuxShowEnvironmentOutput('JSONIND=a\n  "k": 1,\nb\n')).toEqual({ JSONIND: 'a\n  "k": 1,\nb' });
    expect(parseTmuxShowEnvironmentOutput('JSONEQ=a\n  "m=2": 3,\nb\n')).toEqual({ JSONEQ: 'a' });
  });

  it('lists the default server and the managed socket, marking where new managed sessions go', () => {
    expect(sessionEnvTmuxSockets()).toEqual([{ socket: null, managed: false }, { socket: 'botmux', managed: true }]);
  });

  it.skipIf(!hasTmux)('reads each frozen global env and removes one variable on request', () => {
    // Private servers (the test fence gives this file its own TMUX_TMPDIR).
    spawnSync('tmux', ['new-session', '-d', '-s', 'd', 'sleep', '30'], { env: { ...process.env, SE_FROZEN_TOKEN: 'frozen-secret-sentinel', SE_FROZEN_PLAIN: 'p' } });
    spawnSync('tmux', ['-L', 'botmux', 'new-session', '-d', '-s', 'm', 'sleep', '30'], { env: { ...process.env, SE_MANAGED_ONLY: 'm' } });
    try {
      expect(readTmuxServerGlobalEnv(null).vars).toMatchObject({ SE_FROZEN_TOKEN: 'frozen-secret-sentinel', SE_FROZEN_PLAIN: 'p' });
      expect(readTmuxServerGlobalEnv('botmux').vars.SE_MANAGED_ONLY).toBe('m');
      const views = tmuxServersEnvView();
      expect(views.map(v => [v.socket, v.managed, v.found])).toEqual([[null, false, true], ['botmux', true, true]]);
      expect(JSON.stringify(views)).not.toContain('frozen-secret-sentinel');

      expect(removeTmuxServerGlobalEnv(null, 'SE_FROZEN_TOKEN')).toEqual({ ok: true, removed: true });
      expect(readTmuxServerGlobalEnv(null).vars.SE_FROZEN_TOKEN).toBeUndefined();
      expect(readTmuxServerGlobalEnv(null).vars.SE_FROZEN_PLAIN).toBe('p');
      expect(removeTmuxServerGlobalEnv(null, 'SE_FROZEN_TOKEN')).toEqual({ ok: true, removed: false });
      expect(removeTmuxServerGlobalEnv('elsewhere', 'SE_FROZEN_PLAIN')).toEqual({ ok: false, error: 'unknown_socket' });
    } finally {
      spawnSync('tmux', ['kill-session', '-t', 'd'], { stdio: 'ignore' });
      spawnSync('tmux', ['-L', 'botmux', 'kill-session', '-t', 'm'], { stdio: 'ignore' });
    }
  });
});

describe('running session real env', () => {
  let child: ChildProcess | undefined;
  afterEach(() => { child?.kill('SIGKILL'); child = undefined; });

  function startCli(env: Record<string, string>): number {
    child = spawn('sleep', ['30'], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env }, stdio: 'ignore' });
    return child.pid!;
  }
  function ds(pid: number, extra: Record<string, unknown> = {}): any {
    return {
      larkAppId: 'app_a',
      chatId: 'oc_x',
      session: { sessionId: 'sess-live', backendType: 'tmux', title: 't' },
      worker: { killed: false },
      localProcessAttestation: { backendType: 'tmux', credentialIsolated: false, cliPid: pid, cliProcStart: readProcessStartIdentity(pid) },
      ...extra,
    };
  }

  function withFixtureProcess(variables: Record<string, string>, check: () => void): void {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const previousBot = botConfig.current;
    proc.environment = Object.entries(variables).map(([key, value]) => `${key}=${value}`).join('\0');
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    try {
      check();
    } finally {
      Object.defineProperty(process, 'platform', platform);
      botConfig.current = previousBot;
      proc.environment = undefined;
    }
  }

  it.each([false, true])('reports wrapper-owned variables according to the running session identity (external=%s)', external => {
    const bashEnv = '/fixture/external/bashrc';
    withFixtureProcess({
      BASH_ENV: bashEnv, ZDOTDIR: '/fixture/external/zdot', BOTMUX_SESSION_ID: 'sess-live', API_SECRET_TOKEN: 'hidden-fixture-token',
    }, () => {
      botConfig.current = { cliId: 'codex', backendType: 'tmux', env: { BASH_ENV: bashEnv } };
      const session = ds(proc.pid);
      if (external) session.session.existingAppServerEndpoint = 'ws://127.0.0.1:4510';
      const view = liveSessionEnvView(session);
      expect(view.ok).toBe(true);
      if (!view.ok) return;
      const row = (key: string) => view.rows.find(r => r.key === key);
      expect.soft(row('BASH_ENV')).toMatchObject({ source: external ? 'bot' : 'reserved' });
      expect.soft(row('ZDOTDIR')).toMatchObject({ source: external ? 'other' : 'reserved' });
      expect(row('BOTMUX_SESSION_ID')).toMatchObject({ source: 'reserved' });
      expect(row('API_SECRET_TOKEN')).toMatchObject({ masked: true });
      expect(JSON.stringify(view)).not.toContain('hidden-fixture-token');
    });
  });

  it('follows the frozen backend, preserves other wrappers and declines remote process reads', () => {
    const variables = { BASH_ENV: '/fixture/shell.rc', GIT_CONFIG_COUNT: '6' };
    withFixtureProcess(variables, () => {
      botConfig.current = { cliId: 'codex', backendType: 'riff', env: variables };
      const session = ds(proc.pid);
      const view = liveSessionEnvView(session);
      expect(view.ok && view.rows.map(row => [row.key, row.source])).toEqual([
        ['BASH_ENV', 'reserved'], ['GIT_CONFIG_COUNT', 'bot'],
      ]);

      session.session.existingAppServerEndpoint = 'ws://127.0.0.1:4510';
      botConfig.current = { ...botConfig.current, triggerUserAuth: { enabled: true, tools: ['bytedcli'] } };
      const external = liveSessionEnvView(session);
      expect(external.ok && external.rows.map(row => row.source)).toEqual(['reserved', 'reserved']);

      session.initConfig = { backendType: 'riff' };
      expect(liveSessionEnvView(session)).toEqual({ ok: false, error: 'remote_backend' });
    });
  });

  it.skipIf(process.platform !== 'linux')('shows the process env masked, attributes sources and flags drift', async () => {
    botConfig.current = { larkAppId: 'app_a', cliId: 'claude-code', larkToolBinding: false, env: { BOT_SET: 'v', CHANGED: 'new' }, envUnset: ['LEAKED'] };
    const pid = startCli({ BOT_SET: 'v', CHANGED: 'old', LEAKED: 'x', LIVE_SECRET_TOKEN: 'live-secret-sentinel-0000', BOTMUX_SESSION_ID: 'sess-live' });
    await new Promise(r => setTimeout(r, 50));
    const view = liveSessionEnvView(ds(pid));
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    const row = (k: string) => view.rows.find(r => r.key === k);
    expect(row('BOT_SET')).toMatchObject({ source: 'bot' });
    expect(row('BOTMUX_SESSION_ID')).toMatchObject({ source: 'reserved' });
    expect(row('LEAKED')).toMatchObject({ drift: 'unset' });
    expect(row('CHANGED')).toMatchObject({ drift: 'changed' });
    expect(row('LIVE_SECRET_TOKEN')).toMatchObject({ masked: true });
    expect(JSON.stringify(view)).not.toContain('live-secret-sentinel');
    expect(revealLiveSessionEnvValue(ds(pid), 'LIVE_SECRET_TOKEN')).toBe('live-secret-sentinel-0000');
    expect(view.stale).toBeNull();

    // stamped with an older configuration → stale
    writeSessionEnvStamp(config.session.dataDir, 'sess-live', sessionEnvFingerprint({ set: {}, unset: [] }));
    const stale = liveSessionEnvView(ds(pid));
    expect(stale.ok && stale.stale).toBe(true);
  });

  it('refuses a pid that no longer belongs to the attested process, and adopted sessions', () => {
    expect(liveSessionEnvView(ds(process.pid, {
      localProcessAttestation: { backendType: 'tmux', credentialIsolated: false, cliPid: process.pid, cliProcStart: 'not-this-process' },
    }))).toEqual(process.platform === 'linux' ? { ok: false, error: 'process_gone' } : { ok: false, error: 'unsupported_platform' });
    expect(liveSessionEnvView(ds(process.pid, { adoptedFrom: { kind: 'tmux' } }))).toEqual({ ok: false, error: 'adopted' });
    expect(liveSessionEnvView(ds(process.pid, { worker: null }))).toEqual({ ok: false, error: 'not_running' });
  });
});
