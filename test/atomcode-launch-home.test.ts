import { describe, expect, it } from 'vitest';
import { isolatedAtomcodeHomeForSession } from '../src/services/atomcode-launch-home.js';
import type { DaemonSession } from '../src/core/types.js';

function resolveHome(overrides: {
  session?: Partial<DaemonSession['session']>;
  initConfig?: Partial<DaemonSession['initConfig']>;
  botReadIsolation?: boolean;
  botWrapperCli?: string;
  sessionDataDir?: string;
} = {}): string | undefined {
  return isolatedAtomcodeHomeForSession({
    larkAppId: 'cli_atom',
    session: {
      cliId: 'atomcode', sandbox: true, backendType: 'pty',
      ...overrides.session,
    } as DaemonSession['session'],
    initConfig: overrides.initConfig as DaemonSession['initConfig'],
    cliId: 'atomcode',
    botReadIsolation: overrides.botReadIsolation,
    botWrapperCli: overrides.botWrapperCli,
    sessionDataDir: overrides.sessionDataDir ?? '/srv/bm/data',
    envSandbox: '',
  });
}

describe('isolatedAtomcodeHomeForSession', () => {
  it('derives the regular and assistant BOT_HOME roots from frozen launch facts', () => {
    expect(resolveHome()).toBe('/srv/bm/bots/cli_atom/atomcode');
    expect(resolveHome({
      session: { assistantOwnerOpenId: 'ou_0123456789abcdef0123456789abcdef' },
    })).toBe('/srv/bm/bots/cli_atom/users/ou_0123456789abcdef0123456789abcdef/atomcode');
  });

  it('uses the same readIsolation and backend-aware mode resolution as the worker', () => {
    expect(resolveHome({
      session: { sandbox: undefined },
      initConfig: { backendType: 'pty', readIsolation: true },
    })).toBe('/srv/bm/bots/cli_atom/atomcode');
    // Restored legacy rows have neither a sandbox stamp nor initConfig, but
    // forkWorker still forwards the LIVE bot readIsolation value.
    expect(resolveHome({ session: { sandbox: undefined }, botReadIsolation: true }))
      .toBe('/srv/bm/bots/cli_atom/atomcode');
    expect(resolveHome({ session: { backendType: 'riff' } })).toBeUndefined();
  });

  it('does not redirect non-sandbox, scratch, wrapper, non-legacy binding, or missing-data-root launches', () => {
    expect(resolveHome({ session: { sandbox: false } })).toBeUndefined();
    expect(resolveHome({ session: { sandbox: 'off' } })).toBeUndefined();
    expect(resolveHome({ session: { sandbox: 'scratch' } })).toBeUndefined();
    expect(resolveHome({ botWrapperCli: 'shim' })).toBeUndefined();
    expect(resolveHome({
      session: { cliInstanceBinding: { version: 1, source: 'pool', instanceId: 'i', cliId: 'codex', codexHome: '/pool', authMode: 'isolated' } },
    })).toBeUndefined();
    expect(resolveHome({ sessionDataDir: '' })).toBeUndefined();
  });

  it('does not build a path from another CLI or an invalid assistant owner', () => {
    expect(resolveHome({ session: { cliId: 'codex' } })).toBeUndefined();
    expect(resolveHome({ session: { assistantOwnerOpenId: 'not-an-open-id' } })).toBeUndefined();
  });
});
