import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  atomcodeLocalResumeHomeForSession,
  isolatedAtomcodeHomeForSession,
} from '../src/services/atomcode-launch-home.js';
import {
  buildUntrustedChainForIsolatedDir,
  isSafeUntrustedDirChain,
} from '../src/services/isolated-dir-chain.js';
import type { DaemonSession } from '../src/core/types.js';

function resolveHome(overrides: {
  larkAppId?: string;
  session?: Partial<DaemonSession['session']>;
  initConfig?: Partial<DaemonSession['initConfig']>;
  botReadIsolation?: boolean;
  botWrapperCli?: string;
  sessionDataDir?: string;
} = {}): string | undefined {
  return isolatedAtomcodeHomeForSession({
    larkAppId: overrides.larkAppId ?? 'cli_atom',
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
  it('derives the regular, oncall, and assistant BOT_HOME roots from frozen launch facts', () => {
    expect(resolveHome()).toBe('/srv/bm/bots/cli_atom/atomcode');
    expect(resolveHome({ session: { sandbox: 'oncall' } })).toBe('/srv/bm/bots/cli_atom/atomcode');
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
    // Explicit initConfig.readIsolation: false wins over live botReadIsolation.
    expect(resolveHome({
      session: { sandbox: undefined },
      initConfig: { backendType: 'pty', readIsolation: false },
      botReadIsolation: true,
    })).toBeUndefined();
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

  it('preserves botHomePath throw on unsafe larkAppId while local-resume resolver fails closed', () => {
    expect(() => resolveHome({ larkAppId: '../escape' })).toThrow();
    expect(atomcodeLocalResumeHomeForSession({
      larkAppId: '../escape',
      session: {
        sessionId: 'bm-unsafe',
        cliId: 'atomcode',
        cliSessionId: 'acp-native-1',
        sandbox: true,
        backendType: 'pty',
        workingDir: '/tmp/work',
      } as DaemonSession['session'],
      sessionDataDir: '/srv/bm/data',
      envSandbox: '',
    })).toBeNull();
  });
});

describe('AtomCode untrusted isolated dir chain helpers', () => {
  const OWNER = 'ou_0123456789abcdef0123456789abcdef';

  it('builds the ordered untrusted chain for regular, assistantMode, and fallback layouts', () => {
    expect(buildUntrustedChainForIsolatedDir(
      '/srv/bm/bots/cli_atom/atomcode',
      'cli_atom',
      undefined,
      '/srv/bm/data',
    )).toEqual([
      '/srv/bm/bots/cli_atom',
      '/srv/bm/bots/cli_atom/atomcode',
    ]);

    expect(buildUntrustedChainForIsolatedDir(
      `/srv/bm/bots/cli_atom/users/${OWNER}/atomcode`,
      'cli_atom',
      OWNER,
      '/srv/bm/data',
    )).toEqual([
      '/srv/bm/bots/cli_atom',
      '/srv/bm/bots/cli_atom/users',
      `/srv/bm/bots/cli_atom/users/${OWNER}`,
      `/srv/bm/bots/cli_atom/users/${OWNER}/atomcode`,
    ]);

    // Missing/invalid larkAppId or sessionDataDir falls back to [dirname(isolated), isolated].
    expect(buildUntrustedChainForIsolatedDir(
      '/srv/bm/bots/cli_atom/atomcode',
      undefined,
      undefined,
      '/srv/bm/data',
    )).toEqual([
      '/srv/bm/bots/cli_atom',
      '/srv/bm/bots/cli_atom/atomcode',
    ]);
    expect(buildUntrustedChainForIsolatedDir(
      '/srv/bm/bots/cli_atom/atomcode',
      '../escape',
      undefined,
      '/srv/bm/data',
    )).toEqual([
      '/srv/bm/bots/cli_atom',
      '/srv/bm/bots/cli_atom/atomcode',
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'accepts real directories and missing (ENOENT) segments, and rejects symlinks or non-directory files',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-chain-'));
      try {
        const botHome = join(root, 'bots', 'cli_atom');
        const usersDir = join(botHome, 'users');
        const ownerHome = join(usersDir, OWNER);
        const atomDir = join(ownerHome, 'atomcode');

        // All missing -> allowed (ENOENT skipped).
        expect(isSafeUntrustedDirChain([botHome, usersDir, ownerHome, atomDir])).toBe(true);

        // Real directories -> allowed.
        mkdirSync(atomDir, { recursive: true });
        expect(isSafeUntrustedDirChain([botHome, usersDir, ownerHome, atomDir])).toBe(true);

        // Regular file at leaf -> rejected.
        rmSync(atomDir, { recursive: true, force: true });
        writeFileSync(atomDir, 'not-a-dir');
        expect(isSafeUntrustedDirChain([botHome, usersDir, ownerHome, atomDir])).toBe(false);

        // Symlink at leaf -> rejected.
        const outside = join(root, 'outside');
        mkdirSync(outside, { recursive: true });
        rmSync(atomDir, { force: true });
        symlinkSync(outside, atomDir);
        expect(isSafeUntrustedDirChain([botHome, usersDir, ownerHome, atomDir])).toBe(false);

        // Symlink at intermediate users/<owner> -> rejected.
        rmSync(ownerHome, { recursive: true, force: true });
        symlinkSync(outside, ownerHome);
        expect(isSafeUntrustedDirChain([botHome, usersDir, ownerHome, atomDir])).toBe(false);

        // Symlink at intermediate users -> rejected.
        rmSync(usersDir, { recursive: true, force: true });
        symlinkSync(outside, usersDir);
        expect(isSafeUntrustedDirChain([botHome, usersDir, ownerHome, atomDir])).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
