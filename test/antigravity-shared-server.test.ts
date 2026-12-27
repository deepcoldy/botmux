import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  AgyCliServerClient,
  antigravityConversationTitle,
  createAntigravitySharedServerBinding,
  discoverAntigravityCliServer,
  isMatchingAntigravityServerExe,
  redactDiscoveredAntigravityServer,
  resolveAntigravityServerFilePath,
  resolveAntigravitySharedStateDir,
} from '../src/services/antigravity-shared-server.js';
import { __setLoopbackTransportForTests } from '../src/core/loopback-fetch.js';
import {
  antigravityBridgeSpec,
  createAntigravityAdapter,
  supportsAntigravitySharedServer,
} from '../src/adapters/cli/antigravity.js';
import {
  isExistingAppServerSharedAdoptPersistedSession,
  isSharedAdoptPersistedSession,
  isSharedAdoptSession,
} from '../src/core/shared-adopt.js';
import { isAntigravityQuotaAutoRotateEligible } from '../src/core/antigravity-rotation.js';
import { findConflictingAntigravitySharedBinding, antigravitySharedBindingForSession } from '../src/core/command-handler.js';
import { applyGlobalSessionEnvOps, invalidateGlobalConfigCache } from '../src/global-config.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { validateBotConfigEntries } from '../src/setup/bots-config-validation.js';
import { buildAntigravitySharedConvSelectCard } from '../src/im/lark/card-builder.js';
import { larkToolBindingEffective } from '../src/core/lark-tool-binding.js';
import { modelPinView } from '../src/core/model-pin.js';
import { discoverWorkspaceSessions } from '../src/core/workspace-recycle-model.js';
import type { Session } from '../src/types.js';

function writeServerFile(
  dir: string,
  payload: Record<string, unknown>,
  opts: { mode?: number; name?: string } = {},
): string {
  const daemonDir = join(dir, '.gemini', 'antigravity-cli', 'daemon');
  mkdirSync(daemonDir, { recursive: true });
  const filePath = join(daemonDir, opts.name ?? 'cli-server.json');
  writeFileSync(filePath, JSON.stringify(payload), { mode: opts.mode ?? 0o600 });
  if (opts.mode !== undefined) chmodSync(filePath, opts.mode);
  return filePath;
}

describe('Antigravity shared CLI server discovery & attestation', () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'botmux-agy-shared-'));
  });

  afterEach(() => {
    __setLoopbackTransportForTests(undefined);
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('resolves default and home-relative serverFile and shared state dir paths cleanly', () => {
    expect(resolveAntigravityServerFilePath(undefined, tempHome))
      .toBe(join(tempHome, '.gemini', 'antigravity-cli', 'daemon', 'cli-server.json'));
    expect(resolveAntigravityServerFilePath('/var/tmp/agy.json', tempHome))
      .toBe('/var/tmp/agy.json');
    expect(resolveAntigravitySharedStateDir(undefined, tempHome))
      .toBe(join(tempHome, '.gemini', 'antigravity-cli'));
    expect(resolveAntigravitySharedStateDir('/custom/agy-root/daemon/cli-server.json', tempHome))
      .toBe('/custom/agy-root');
    expect(resolveAntigravitySharedStateDir('/var/tmp/agy.json', tempHome))
      .toBe(join(tempHome, '.gemini', 'antigravity-cli'));
  });

  it('freezes the session-effective HOME and rejects discovery paths agy cannot read', () => {
    expect(createAntigravitySharedServerBinding(undefined, tempHome)).toEqual({
      transport: 'agy-connect',
      serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json',
      home: tempHome,
    });
    expect(() => createAntigravitySharedServerBinding('/custom/agy/daemon/cli-server.json', tempHome))
      .toThrow(/thin client default/);
    expect(() => createAntigravitySharedServerBinding(undefined, 'relative-home'))
      .toThrow(/absolute effective HOME/);
  });

  it('uses global sessionEnv HOME and honors cliLaunchSnapshot skip-bot-set semantics', () => {
    const previousConfigPath = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    const hostHome = process.env.HOME;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(tempHome, 'config.json');
    invalidateGlobalConfigCache();
    const ds = (cliLaunchSnapshot?: unknown) => ({
      session: { sessionId: 'sess-source', status: 'active', backendType: 'pty', cliLaunchSnapshot },
      chatId: 'oc_source', larkAppId: 'cli_source',
    }) as any;
    const bot = (home?: string) => ({
      cliId: 'antigravity', backendType: 'pty',
      existingAppServer: { serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json' },
      ...(home ? { env: { HOME: home } } : {}),
    }) as any;
    try {
      const globalHome = join(tempHome, 'global-home');
      applyGlobalSessionEnvOps([{ op: 'set', key: 'HOME', value: globalHome }]);
      expect(antigravitySharedBindingForSession(ds(), bot()).home).toBe(globalHome);

      applyGlobalSessionEnvOps([{ op: 'reset', key: 'HOME' }]);
      const botHome = join(tempHome, 'bot-home');
      expect(antigravitySharedBindingForSession(
        ds({ cliId: 'antigravity', state: 'pending' }), bot(botHome),
      ).home).toBe(hostHome);
    } finally {
      if (previousConfigPath === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previousConfigPath;
      invalidateGlobalConfigCache();
    }
  });

  it.each(['local', 'remote-control'] as const)(
    'accepts valid cli-server.json in mode=%s and redacts csrfToken in summary',
    (mode) => {
      const secret = 'super-secret-csrf-token-12345';
      writeServerFile(tempHome, {
        schemaVersion: 1,
        protocolVersion: 1,
        pid: process.pid,
        port: 13733,
        csrfToken: secret,
        mode,
        version: '1.6.1',
        exePath: '/usr/local/bin/agy',
      });

      const discovered = discoverAntigravityCliServer({
        home: tempHome,
        isProcessAlive: () => true,
        readStartIdentity: () => 'start-id-1',
      });

      expect(discovered.port).toBe(13733);
      expect(discovered.baseUrl).toBe('http://127.0.0.1:13733');
      expect(discovered.mode).toBe(mode);
      expect(discovered.version).toBe('1.6.1');
      expect(discovered.csrfToken).toBe(secret);

      const redacted = redactDiscoveredAntigravityServer(discovered);
      expect(redacted).toContain('port=13733');
      expect(redacted).toContain(`mode=${mode}`);
      expect(redacted).not.toContain(secret);
    },
  );

  it('fails closed when cli-server.json is missing', () => {
    expect(() => discoverAntigravityCliServer({ home: tempHome }))
      .toThrow(/agy server start.*agy remote-control start/);
  });

  it('rejects symlinked cli-server.json', () => {
    const realPath = writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: 'tok',
      mode: 'local',
      version: '1.6.1',
    }, { name: 'real-server.json' });
    const linkPath = join(tempHome, '.gemini', 'antigravity-cli', 'daemon', 'cli-server.json');
    symlinkSync(realPath, linkPath);

    expect(() => discoverAntigravityCliServer({
      home: tempHome,
      isProcessAlive: () => true,
      readStartIdentity: () => 'start-id-1',
    })).toThrow(/symlink/);
  });

  it('rejects world- or group-readable permissions on POSIX', () => {
    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: 'tok',
      mode: 'local',
      version: '1.6.1',
    }, { mode: 0o644 });

    expect(() => discoverAntigravityCliServer({
      home: tempHome,
      platform: 'linux',
      isProcessAlive: () => true,
      readStartIdentity: () => 'start-id-1',
    })).toThrow(/unsafe permissions/);
  });

  it('rejects unsupported schemaVersion, protocolVersion, mode, port, csrfToken, and old agy versions', () => {
    const base = {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: 'valid-token',
      mode: 'local',
      version: '1.6.1',
    };

    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ ...base, schemaVersion: 2 }, /schemaVersion/],
      [{ ...base, protocolVersion: 2 }, /protocolVersion/],
      [{ ...base, mode: 'cloud' }, /mode/],
      [{ ...base, port: 0 }, /port/],
      [{ ...base, port: 70000 }, /port/],
      [{ ...base, csrfToken: '' }, /CSRF token/i],
      [{ ...base, csrfToken: 'bad\ntoken' }, /CSRF token/i],
      [{ ...base, version: '1.5.32' }, /agy >= 1\.6\.0/],
    ];

    for (const [payload, pattern] of cases) {
      writeServerFile(tempHome, payload);
      expect(() => discoverAntigravityCliServer({
        home: tempHome,
        isProcessAlive: () => true,
        readStartIdentity: () => 'start-id-1',
      })).toThrow(pattern);
    }
  });

  it('rejects dead PID and unverifiable startIdentity', () => {
    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: 999999,
      port: 13733,
      csrfToken: 'valid-token',
      mode: 'remote-control',
      version: '1.6.1',
    });

    expect(() => discoverAntigravityCliServer({
      home: tempHome,
      isProcessAlive: () => false,
      readStartIdentity: () => 'start-id-1',
    })).toThrow(/not running/);

    expect(() => discoverAntigravityCliServer({
      home: tempHome,
      isProcessAlive: () => true,
      readStartIdentity: () => undefined,
    })).toThrow(/attest/);
  });

  it('rejects non-regular files, malformed/non-object JSON, invalid PIDs, and honors win32 mode exemption', () => {
    const dirAsFile = join(tempHome, '.gemini', 'antigravity-cli', 'daemon', 'cli-server.json');
    mkdirSync(dirAsFile, { recursive: true });
    expect(() => discoverAntigravityCliServer({ home: tempHome })).toThrow(/regular file/);
    rmSync(dirAsFile, { recursive: true, force: true });

    const daemonDir = join(tempHome, '.gemini', 'antigravity-cli', 'daemon');
    mkdirSync(daemonDir, { recursive: true });
    writeFileSync(dirAsFile, '{not-json', { mode: 0o600 });
    expect(() => discoverAntigravityCliServer({ home: tempHome })).toThrow(/invalid JSON/);

    writeFileSync(dirAsFile, '[]', { mode: 0o600 });
    expect(() => discoverAntigravityCliServer({ home: tempHome })).toThrow(/JSON object/);

    for (const badPid of [0, -1, 1.5, '123']) {
      writeServerFile(tempHome, {
        schemaVersion: 1,
        protocolVersion: 1,
        pid: badPid,
        port: 13733,
        csrfToken: 'tok',
        mode: 'local',
        version: '1.6.1',
      });
      expect(() => discoverAntigravityCliServer({ home: tempHome })).toThrow(/invalid pid/);
    }

    // Real defaultIsProcessAlive check: live process.pid succeeds, dead huge PID fails closed
    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: 'tok',
      mode: 'local',
      version: '1.6.1',
    });
    expect(discoverAntigravityCliServer({ home: tempHome }).pid).toBe(process.pid);

    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: 999999999,
      port: 13733,
      csrfToken: 'tok',
      mode: 'local',
      version: '1.6.1',
    });
    expect(() => discoverAntigravityCliServer({ home: tempHome })).toThrow(/not running/);

    // win32 mode exemption does not fail on 0644
    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: 'tok',
      mode: 'local',
      version: '1.6.1',
    }, { mode: 0o644 });
    expect(discoverAntigravityCliServer({
      home: tempHome,
      platform: 'win32',
      isProcessAlive: () => true,
      readStartIdentity: () => 'win-id',
    }).port).toBe(13733);
  });

  it('matches exact, deleted, and same-directory in-place upgraded .old Linux executables while rejecting cross-dir, unrelated, or malformed names', () => {
    const expected = '/home/user/.local/bin/agy';

    // Positive cases
    expect(isMatchingAntigravityServerExe('/home/user/.local/bin/agy', expected)).toBe(true);
    expect(isMatchingAntigravityServerExe('/opt/antigravity/bin/agy', expected)).toBe(true);
    expect(isMatchingAntigravityServerExe('/home/user/.local/bin/agy (deleted)', expected)).toBe(true);
    expect(isMatchingAntigravityServerExe('/home/user/.local/bin/agy.1234567890123456789.old', expected)).toBe(true);
    expect(isMatchingAntigravityServerExe('/home/user/.local/bin/agy.1234567890123456789.old (deleted)', expected)).toBe(true);
    expect(isMatchingAntigravityServerExe('/home/user/.local/bin/agy.0.old', expected)).toBe(true);
    // Expected basename containing regex metacharacters (e.g. dot) is matched literally
    expect(isMatchingAntigravityServerExe('/opt/bin/agy-1.6.12345.old', '/opt/bin/agy-1.6')).toBe(true);
    expect(isMatchingAntigravityServerExe('/opt/bin/agy-1X6.12345.old', '/opt/bin/agy-1.6')).toBe(false);

    // Symlinked parent directory (e.g. symlinked home dir -> real storage dir)
    const realBinDir = join(tempHome, 'real-home', '.local', 'bin');
    const otherBinDir = join(tempHome, 'other-bin');
    mkdirSync(realBinDir, { recursive: true });
    mkdirSync(otherBinDir, { recursive: true });
    const symlinkHome = join(tempHome, 'link-home');
    symlinkSync(join(tempHome, 'real-home'), symlinkHome);
    const symlinkExpectedExe = join(symlinkHome, '.local', 'bin', 'agy');
    expect(isMatchingAntigravityServerExe(
      join(realBinDir, 'agy.1234567890123456789.old'),
      symlinkExpectedExe,
    )).toBe(true);
    expect(isMatchingAntigravityServerExe(
      `${join(realBinDir, 'agy.1234567890123456789.old')} (deleted)`,
      symlinkExpectedExe,
    )).toBe(true);
    expect(isMatchingAntigravityServerExe(
      join(otherBinDir, 'agy.1234567890123456789.old'),
      symlinkExpectedExe,
    )).toBe(false);

    // Recorded exePath is itself a symlink into another directory
    // (e.g. /usr/local/bin/agy -> /opt/antigravity/bin/agy): canonicalize the
    // executable itself so the upgraded .old in the target dir still matches.
    const targetBinDir = join(tempHome, 'opt', 'antigravity', 'bin');
    const exeLinkDir = join(tempHome, 'usr-local-bin');
    mkdirSync(targetBinDir, { recursive: true });
    mkdirSync(exeLinkDir, { recursive: true });
    const targetExe = join(targetBinDir, 'agy');
    writeFileSync(targetExe, '');
    const crossDirExeSymlink = join(exeLinkDir, 'agy');
    symlinkSync(targetExe, crossDirExeSymlink);
    expect(isMatchingAntigravityServerExe(targetExe, crossDirExeSymlink)).toBe(true);
    expect(isMatchingAntigravityServerExe(
      join(targetBinDir, 'agy.1234567890123456789.old'),
      crossDirExeSymlink,
    )).toBe(true);
    expect(isMatchingAntigravityServerExe(
      `${join(targetBinDir, 'agy.1234567890123456789.old')} (deleted)`,
      crossDirExeSymlink,
    )).toBe(true);
    expect(isMatchingAntigravityServerExe(
      join(otherBinDir, 'agy.1234567890123456789.old'),
      crossDirExeSymlink,
    )).toBe(false);

    // Dangling window: the target was renamed to .old and the replacement is
    // not written yet, so the recorded symlink still points at a missing file.
    const oldImage = join(targetBinDir, 'agy.1234567890123456789.old');
    writeFileSync(oldImage, '');
    rmSync(targetExe);
    expect(isMatchingAntigravityServerExe(oldImage, crossDirExeSymlink)).toBe(true);
    expect(isMatchingAntigravityServerExe(`${oldImage} (deleted)`, crossDirExeSymlink)).toBe(true);
    expect(isMatchingAntigravityServerExe(
      join(otherBinDir, 'agy.1234567890123456789.old'),
      crossDirExeSymlink,
    )).toBe(false);

    // Relative symlink targets are resolved against the link's directory.
    const relativeLinkDir = join(tempHome, 'relative-link-bin');
    mkdirSync(relativeLinkDir, { recursive: true });
    const relativeExeSymlink = join(relativeLinkDir, 'agy');
    symlinkSync(join('..', 'opt', 'antigravity', 'bin', 'agy'), relativeExeSymlink);
    expect(isMatchingAntigravityServerExe(oldImage, relativeExeSymlink)).toBe(true);

    // Bypass 1: a .old file located in the LINK directory must not be accepted
    // via the lexical parent shortcut when the recorded exe is a symlink.
    expect(isMatchingAntigravityServerExe(
      join(exeLinkDir, 'agy.1234567890123456789.old'),
      crossDirExeSymlink,
    )).toBe(false);

    // Bypass 2: the symlink target parent is missing while the link's parent is
    // itself an alias to the live directory. The unresolvable symlink target
    // must fail closed instead of falling back to the link parent.
    const aliasLiveDir = join(tempHome, 'alias-real', 'bin');
    const aliasParentLink = join(tempHome, 'alias-link');
    mkdirSync(aliasLiveDir, { recursive: true });
    symlinkSync(join(tempHome, 'alias-real'), aliasParentLink);
    const brokenExeSymlink = join(aliasParentLink, 'bin', 'agy');
    symlinkSync(join(tempHome, 'missing-target-parent', 'target', 'agy'), brokenExeSymlink);
    expect(isMatchingAntigravityServerExe(
      join(aliasLiveDir, 'agy.456.old'),
      brokenExeSymlink,
    )).toBe(false);

    // Negative cases: PID-reuse defense must reject cross-directory .old, unrelated binaries, and malformed suffixes
    expect(isMatchingAntigravityServerExe('/tmp/agy.123.old', '/opt/agy')).toBe(false);
    const rejected = [
      '/usr/bin/bash',
      '/usr/bin/bash (deleted)',
      '/tmp/agy.123.old',
      '/opt/antigravity/bin/agy.0.old',
      '/home/user/.local/bin/other.12345.old',
      '/home/user/.local/bin/other.12345.old (deleted)',
      '/home/user/.local/bin/agy2.12345.old',
      '/home/user/.local/bin/myagy.12345.old',
      '/home/user/.local/bin/agy.backup',
      '/home/user/.local/bin/agy.old',
      '/home/user/.local/bin/agy..old',
      '/home/user/.local/bin/agy.12345.old.extra',
      '/home/user/.local/bin/agy.12345.old2',
      '/home/user/.local/bin/agy.12345.OLD',
      '/home/user/.local/bin/agy.abc.old',
      '/home/user/.local/bin/agy.123abc.old',
      '/home/user/.local/bin/agy.12.34.old',
      '/home/user/.local/bin/agy.-123.old',
      '/home/user/.local/bin/agy. 123.old',
      '/home/user/.local/bin/agy.123.old.456.old',
      '/home/user/.local/bin/agy (deleted).12345.old',
      '/home/user/.local/bin/agy.12345.old (deleted) (deleted)',
      '',
      ' (deleted)',
    ];
    for (const candidate of rejected) {
      expect(isMatchingAntigravityServerExe(candidate, expected), candidate).toBe(false);
    }
    expect(isMatchingAntigravityServerExe('/home/user/.local/bin/agy.12345.old', '')).toBe(false);
    expect(isMatchingAntigravityServerExe('/.12345.old', '/')).toBe(false);
  });

  it('attests Linux /proc/<pid>/exe during discovery for in-place .old upgrades and rejects mismatched PIDs', () => {
    const realBinDir = join(tempHome, 'real-home', '.local', 'bin');
    const otherBinDir = join(tempHome, 'other-bin');
    mkdirSync(realBinDir, { recursive: true });
    mkdirSync(otherBinDir, { recursive: true });
    const symlinkHome = join(tempHome, 'link-home');
    symlinkSync(join(tempHome, 'real-home'), symlinkHome);
    const symlinkExpectedExe = join(symlinkHome, '.local', 'bin', 'agy');

    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: 'valid-token',
      mode: 'local',
      version: '1.6.1',
      exePath: symlinkExpectedExe,
    });

    const acceptedExeLinks = [
      symlinkExpectedExe,
      `${symlinkExpectedExe} (deleted)`,
      join(symlinkHome, '.local', 'bin', 'agy.1234567890123456789.old'),
      `${join(symlinkHome, '.local', 'bin', 'agy.1234567890123456789.old')} (deleted)`,
      join(realBinDir, 'agy.1234567890123456789.old'),
      `${join(realBinDir, 'agy.1234567890123456789.old')} (deleted)`,
    ];
    for (const exeLink of acceptedExeLinks) {
      const discovered = discoverAntigravityCliServer({
        home: tempHome,
        platform: 'linux',
        isProcessAlive: () => true,
        readStartIdentity: () => 'start-id-1',
        readExeLink: () => exeLink,
      });
      expect(discovered.port, exeLink).toBe(13733);
    }

    const rejectedExeLinks = [
      '/usr/bin/bash',
      '/tmp/agy.123.old',
      join(otherBinDir, 'agy.1234567890123456789.old'),
      join(realBinDir, 'other.12345.old'),
      join(realBinDir, 'agy.backup'),
      join(realBinDir, 'agy.12345.old.extra'),
      join(realBinDir, 'agy..old'),
      join(realBinDir, 'agy.abc.old'),
      '',
      ' (deleted)',
    ];
    for (const exeLink of rejectedExeLinks) {
      expect(() => discoverAntigravityCliServer({
        home: tempHome,
        platform: 'linux',
        isProcessAlive: () => true,
        readStartIdentity: () => 'start-id-1',
        readExeLink: () => exeLink,
      }), exeLink || '<empty>').toThrow(/executable mismatch/);
    }

    // Unreadable / unavailable /proc/<pid>/exe (e.g. undefined or EACCES/ENOENT) stays non-fatal
    expect(discoverAntigravityCliServer({
      home: tempHome,
      platform: 'linux',
      isProcessAlive: () => true,
      readStartIdentity: () => 'start-id-1',
      readExeLink: () => undefined,
    }).port).toBe(13733);

    expect(discoverAntigravityCliServer({
      home: tempHome,
      platform: 'linux',
      isProcessAlive: () => true,
      readStartIdentity: () => 'start-id-1',
      readExeLink: () => {
        const err = new Error('EACCES') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      },
    }).port).toBe(13733);
  });

  it('attests an upgraded server when recorded exePath is a symlink into another directory', () => {
    const targetBinDir = join(tempHome, 'opt', 'antigravity', 'bin');
    const exeLinkDir = join(tempHome, 'usr-local-bin');
    const otherBinDir = join(tempHome, 'other-bin');
    mkdirSync(targetBinDir, { recursive: true });
    mkdirSync(exeLinkDir, { recursive: true });
    mkdirSync(otherBinDir, { recursive: true });
    const targetExe = join(targetBinDir, 'agy');
    writeFileSync(targetExe, '');
    const exeSymlink = join(exeLinkDir, 'agy');
    symlinkSync(targetExe, exeSymlink);

    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13734,
      csrfToken: 'valid-token',
      mode: 'local',
      version: '1.6.1',
      exePath: exeSymlink,
    });

    const acceptedExeLinks = [
      join(targetBinDir, 'agy.1234567890123456789.old'),
      `${join(targetBinDir, 'agy.1234567890123456789.old')} (deleted)`,
    ];
    for (const exeLink of acceptedExeLinks) {
      const discovered = discoverAntigravityCliServer({
        home: tempHome,
        platform: 'linux',
        isProcessAlive: () => true,
        readStartIdentity: () => 'start-id-1',
        readExeLink: () => exeLink,
      });
      expect(discovered.port, exeLink).toBe(13734);
    }

    expect(() => discoverAntigravityCliServer({
      home: tempHome,
      platform: 'linux',
      isProcessAlive: () => true,
      readStartIdentity: () => 'start-id-1',
      readExeLink: () => join(otherBinDir, 'agy.1234567890123456789.old'),
    })).toThrow(/executable mismatch/);

    // Bypass 1: a .old in the link directory must not pass via the lexical
    // parent shortcut when the recorded exePath is a symlink elsewhere.
    expect(() => discoverAntigravityCliServer({
      home: tempHome,
      platform: 'linux',
      isProcessAlive: () => true,
      readStartIdentity: () => 'start-id-1',
      readExeLink: () => join(exeLinkDir, 'agy.1234567890123456789.old'),
    })).toThrow(/executable mismatch/);

    // Dangling window: target renamed away and replacement not yet written.
    rmSync(targetExe);
    for (const exeLink of acceptedExeLinks) {
      const discovered = discoverAntigravityCliServer({
        home: tempHome,
        platform: 'linux',
        isProcessAlive: () => true,
        readStartIdentity: () => 'start-id-1',
        readExeLink: () => exeLink,
      });
      expect(discovered.port, `dangling ${exeLink}`).toBe(13734);
    }
    expect(() => discoverAntigravityCliServer({
      home: tempHome,
      platform: 'linux',
      isProcessAlive: () => true,
      readStartIdentity: () => 'start-id-1',
      readExeLink: () => join(otherBinDir, 'agy.1234567890123456789.old'),
    })).toThrow(/executable mismatch/);
  });

  it('fails closed when a known exe symlink target cannot resolve despite a link-parent alias', () => {
    const liveDir = join(tempHome, 'alias-real', 'bin');
    const aliasParentLink = join(tempHome, 'alias-link');
    mkdirSync(liveDir, { recursive: true });
    symlinkSync(join(tempHome, 'alias-real'), aliasParentLink);
    const brokenExeSymlink = join(aliasParentLink, 'bin', 'agy');
    symlinkSync(join(tempHome, 'missing-target-parent', 'target', 'agy'), brokenExeSymlink);

    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13735,
      csrfToken: 'valid-token',
      mode: 'local',
      version: '1.6.1',
      exePath: brokenExeSymlink,
    });

    expect(() => discoverAntigravityCliServer({
      home: tempHome,
      platform: 'linux',
      isProcessAlive: () => true,
      readStartIdentity: () => 'start-id-1',
      readExeLink: () => join(liveDir, 'agy.456.old'),
    })).toThrow(/executable mismatch/);
  });
});

describe('AgyCliServerClient Connect HTTP+JSON calls', () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'botmux-agy-client-'));
  });

  afterEach(() => {
    __setLoopbackTransportForTests(undefined);
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('lists and fetches conversations with Connect headers and refreshes once on 401/403', async () => {
    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: 'stale-token-1',
      mode: 'remote-control',
      version: '1.6.1',
    });

    const seenTokens: string[] = [];
    const seenUrls: string[] = [];
    __setLoopbackTransportForTests(async (url, opts) => {
      seenUrls.push(url);
      const headers = (opts.headers ?? {}) as Record<string, string>;
      const token = headers['x-antigravity-csrf-token'] ?? '';
      seenTokens.push(token);
      expect(headers['Connect-Protocol-Version']).toBe('1');
      if (token === 'stale-token-1') {
        // Simulate server restart rotating token on disk before retry
        writeServerFile(tempHome, {
          schemaVersion: 1,
          protocolVersion: 1,
          pid: process.pid,
          port: 14888,
          csrfToken: 'fresh-token-2',
          mode: 'local',
          version: '1.6.1',
        });
        return new Response(
          JSON.stringify({ code: 'permission_denied', message: 'bad csrf' }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/ListConversations')) {
        return new Response(
          JSON.stringify({
            conversations: [
              {
                id: 'conv-1',
                annotations: { title: 'Debug Shared Server', archived: false },
                state: {
                  runState: 'RUN_STATE_IDLE',
                  updateTime: '2026-12-20T12:00:00Z',
                },
                metadata: { createTime: '2026-12-20T11:00:00Z' },
              },
              {
                id: 'conv-archived',
                annotations: { title: 'Old Archived', archived: true },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/GetConversation')) {
        const parsed = JSON.parse(typeof opts.body === 'string' ? opts.body : '{}');
        if (parsed.conversationId === 'conv-1') {
          return new Response(
            JSON.stringify({
              conversation: {
                id: 'conv-1',
                annotations: { title: 'Debug Shared Server' },
                state: { runState: 'RUN_STATE_RUNNING' },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ code: 'not_found', message: 'not found' }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('unexpected', { status: 500 });
    });

    const client = new AgyCliServerClient({
      home: tempHome,
      discover: (opts) => discoverAntigravityCliServer({
        ...opts,
        isProcessAlive: () => true,
        readStartIdentity: () => 'start-id-1',
      }),
    });

    const listed = await client.listConversations({ pageSize: 20 });
    expect(seenTokens).toEqual(['stale-token-1', 'fresh-token-2']);
    expect(seenUrls).toEqual([
      'http://127.0.0.1:13733/product.v1.ConversationService/ListConversations',
      'http://127.0.0.1:14888/product.v1.ConversationService/ListConversations',
    ]);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.conversationId).toBe('conv-1');
    expect(antigravityConversationTitle(listed[0]!)).toBe('Debug Shared Server');

    const fetched = await client.getConversation('conv-1');
    expect(fetched?.runState).toBe('RUN_STATE_RUNNING');

    const missing = await client.getConversation('conv-missing');
    expect(missing).toBeUndefined();
  });

  it('never leaks csrfToken in error messages when RPC fails', async () => {
    const secret = 'top-secret-csrf-9999';
    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: secret,
      mode: 'local',
      version: '1.6.1',
    });

    __setLoopbackTransportForTests(async () => new Response(
      JSON.stringify({ message: `failed with ${secret}` }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    ));

    const client = new AgyCliServerClient({
      home: tempHome,
      discover: (opts) => discoverAntigravityCliServer({
        ...opts,
        isProcessAlive: () => true,
        readStartIdentity: () => 'start-id-1',
      }),
    });

    await expect(client.listConversations()).rejects.toThrow(/HTTP 500/);
    try {
      await client.listConversations();
    } catch (err) {
      expect(String(err)).not.toContain(secret);
    }
  });

  it('bounds 401 retries to once, distinguishes Connect not_found 404 from alien 404, invalidates cache on PID drift, and does not double-retry AbortError', async () => {
    const secret = 'secret-tok-drift';
    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: secret,
      mode: 'local',
      version: '1.6.1',
    });

    // 1. Bounded 401 retry: fails after exactly 2 calls (initial + 1 retry)
    let authAttempts = 0;
    __setLoopbackTransportForTests(async () => {
      authAttempts++;
      return new Response(JSON.stringify({ code: 'unauthenticated' }), { status: 401 });
    });
    const client401 = new AgyCliServerClient({
      home: tempHome,
      discover: (opts) => discoverAntigravityCliServer({
        ...opts,
        isProcessAlive: () => true,
        readStartIdentity: () => 'id-1',
      }),
    });
    await expect(client401.listConversations()).rejects.toThrow(/HTTP 401/);
    expect(authAttempts).toBe(2);

    // 2. Plain HTTP 404 without Connect { code: 'not_found' } throws instead of returning undefined
    __setLoopbackTransportForTests(async () => new Response('<html>404</html>', { status: 404 }));
    await expect(client401.getConversation('conv-1')).rejects.toThrow(/HTTP 404/);

    // 3. AbortError does NOT retry twice and scrubs secrets
    let abortCalls = 0;
    __setLoopbackTransportForTests(async () => {
      abortCalls++;
      const err = new Error(`timed out with ${secret}`);
      err.name = 'AbortError';
      throw err;
    });
    try {
      await client401.listConversations();
      expect.unreachable('should throw');
    } catch (err) {
      expect(String(err)).not.toContain(secret);
    }
    expect(abortCalls).toBe(1);

    // 4. Cache invalidates immediately on startIdentity drift before sending CSRF token
    let currentIdentity = 'id-old';
    let discoverCount = 0;
    const seenTokens: string[] = [];
    __setLoopbackTransportForTests(async (_url, opts) => {
      const headers = (opts.headers ?? {}) as Record<string, string>;
      seenTokens.push(headers['x-antigravity-csrf-token'] ?? '');
      return new Response(JSON.stringify({ conversations: [] }), { status: 200 });
    });
    const driftClient = new AgyCliServerClient({
      home: tempHome,
      readStartIdentity: () => currentIdentity,
      discover: (opts) => {
        discoverCount++;
        return discoverAntigravityCliServer({
          ...opts,
          isProcessAlive: () => true,
          readStartIdentity: () => currentIdentity,
        });
      },
    });
    await driftClient.listConversations();
    expect(discoverCount).toBe(1);

    // Simulate PID restart/reuse with new identity and rotated token on disk
    currentIdentity = 'id-new';
    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13734,
      csrfToken: 'rotated-after-drift',
      mode: 'local',
      version: '1.6.1',
    });
    await driftClient.listConversations();
    expect(discoverCount).toBe(2);
    expect(seenTokens).toEqual([secret, 'rotated-after-drift']);
  });
});

describe('Antigravity adapter & shared-server invariants', () => {
  it('checks agy >= 1.6.0 for shared server support', () => {
    expect(supportsAntigravitySharedServer('1.6.0')).toBe(true);
    expect(supportsAntigravitySharedServer('1.6.1')).toBe(true);
    expect(supportsAntigravitySharedServer('1.10.0')).toBe(true);
    expect(supportsAntigravitySharedServer('1.5.32')).toBe(false);
    expect(supportsAntigravitySharedServer(undefined)).toBe(false);
  });

  it('exposes appServerShare on antigravityBridgeSpec, builds thin-client args, rejects old cliVersion, and resets shared state on non-shared buildArgs', () => {
    expect(antigravityBridgeSpec.spawn?.appServerShare).toBe(true);
    const adapter = createAntigravityAdapter('/usr/local/bin/agy');
    const convId = 'de944915-f46a-444e-a8e1-70afdd4fb7c4';
    const args = adapter.buildArgs({
      sessionId: 'sess-shared-1',
      resume: true,
      resumeSessionId: convId,
      workingDir: '/tmp',
      cliVersion: '1.6.1',
      antigravityStateName: 'botmux-should-be-ignored',
      antigravityStateDir: '/tmp/shared-agy-root',
      antigravitySharedServer: true,
    });

    expect(args[0]).toBe('--server');
    expect(args).toContain('--conversation');
    expect(args[args.indexOf('--conversation') + 1]).toBe(convId);
    expect(args).not.toContain('--app_data_dir');

    // Thin clients do not hold presence/<id>.lock; observation anchors on bound id
    const obs = adapter.resolveActiveSessionIdObservation?.({ cliPid: 999999, cliCwd: '/tmp' });
    expect(obs).toEqual({ sessionId: convId, source: 'native-log' });

    // Rejects old binary version fail-closed
    expect(() => adapter.buildArgs({
      sessionId: 'sess-shared-old',
      resume: true,
      resumeSessionId: convId,
      workingDir: '/tmp',
      cliVersion: '1.5.32',
      antigravitySharedServer: true,
    })).toThrow(/1\.6\.0/);

    // Subsequent non-shared buildArgs resets sharedServerAttached back to false
    const standaloneArgs = adapter.buildArgs({
      sessionId: 'sess-standalone',
      resume: false,
      workingDir: '/tmp',
      cliVersion: '1.6.1',
      antigravityStateName: 'botmux-standalone',
    });
    expect(standaloneArgs).not.toContain('--server');
    expect(standaloneArgs).toContain('--app_data_dir');
  });

  it('refuses antigravitySharedServer buildArgs without an explicit conversationId', () => {
    const adapter = createAntigravityAdapter('/usr/local/bin/agy');
    expect(() => adapter.buildArgs({
      sessionId: 'sess-shared-no-id',
      resume: false,
      workingDir: '/tmp',
      cliVersion: '1.6.1',
      antigravitySharedServer: true,
    })).toThrow(/conversationId/);
  });

  it('recognizes sharedServer across shared-adopt, rotation, pin, lark-tool-binding, and workspace-recycle guards', () => {
    const sharedSession: Session = {
      sessionId: 'sess-agy-shared',
      chatId: 'oc_1',
      larkAppId: 'cli_a1',
      rootMessageId: 'om_1',
      title: 'Antigravity: Demo',
      workingDir: '/tmp',
      createdAt: '2026-12-20T00:00:00Z',
      lastActiveAt: '2026-12-20T00:00:00Z',
      status: 'active',
      cliId: 'antigravity',
      cliSessionId: 'de944915-f46a-444e-a8e1-70afdd4fb7c4',
      sharedServer: {
        transport: 'agy-connect',
        serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json', home: '/tmp/agy-home',
      },
      modelPin: { model: 'gemini-helium-medium', pinnedAt: '2026-12-20T00:00:00Z' },
    };

    expect(isSharedAdoptPersistedSession(sharedSession)).toBe(true);
    expect(isExistingAppServerSharedAdoptPersistedSession(sharedSession)).toBe(true);
    expect(isSharedAdoptSession({ session: sharedSession })).toBe(true);

    // Quota auto-rotation must NOT touch shared-server sessions
    expect(isAntigravityQuotaAutoRotateEligible({
      effectiveCliId: 'antigravity',
      usageLimit: { kind: 'usage', observedAt: Date.now() },
      suppressRecoveryCard: false,
      isAdoptSession: isSharedAdoptSession({ session: sharedSession }),
      isRemoteBackend: false,
      isTransferring: false,
      hasProtectedMutation: false,
      hasPendingFork: false,
      restartInFlight: false,
    })).toBe(false);

    // Model pin is suspended while attached
    expect(modelPinView(sharedSession, { cliId: 'antigravity' })?.active).toBe(false);

    // Managed lark-cli wrapper disabled on shared server
    expect(larkToolBindingEffective({
      chatId: 'oc_1',
      backendType: 'tmux',
      sharedServer: sharedSession.sharedServer,
    })).toBe(false);

    // Workspace recycle excludes shared-server sessions
    const discovery = discoverWorkspaceSessions([sharedSession], '/tmp');
    expect(discovery.targets).toHaveLength(0);
    expect(discovery.excluded).toEqual([
      expect.objectContaining({ sessionId: 'sess-agy-shared', reason: 'external_or_shared_session' }),
    ]);
  });

  it('enforces single active BotMux binding per Antigravity conversationId', () => {
    const active = [
      {
        session: {
          sessionId: 'sess-1',
          status: 'active' as const,
          cliId: 'antigravity',
          cliSessionId: 'DE944915-F46A-444E-A8E1-70AFDD4FB7C4',
          sharedServer: {
            transport: 'agy-connect' as const,
            serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json', home: '/tmp/agy-home',
          },
        },
      },
    ];
    const closedStored = [
      {
        sessionId: 'sess-closed',
        status: 'closed' as const,
        cliId: 'antigravity',
        cliSessionId: '11111111-1111-1111-1111-111111111111',
        sharedServer: {
          transport: 'agy-connect' as const,
          serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json', home: '/tmp/agy-home',
        },
      },
    ];

    expect(findConflictingAntigravitySharedBinding('de944915-f46a-444e-a8e1-70afdd4fb7c4', 'sess-2', active as any))
      .toBe('sess-1');
    expect(findConflictingAntigravitySharedBinding('de944915-f46a-444e-a8e1-70afdd4fb7c4', 'sess-1', active as any))
      .toBeUndefined();
    expect(findConflictingAntigravitySharedBinding('11111111-1111-1111-1111-111111111111', 'sess-2', [], closedStored as any))
      .toBeUndefined();
  });

  it('builds Antigravity shared conversation picker card with antigravity_shared_conv_select key and clean runState', () => {
    const cardJson = buildAntigravitySharedConvSelectCard(
      [{ conversationId: 'conv-abc', title: 'Live WebUI Session', runState: 'RUN_STATE_IDLE', updatedAtMs: Date.UTC(2026, 11, 20, 12, 0) }],
      'om_root_1',
      'en',
    );
    const parsed = JSON.parse(cardJson);
    const select = parsed.elements[1].actions[0];
    expect(select.value).toEqual({ key: 'antigravity_shared_conv_select', root_id: 'om_root_1' });
    expect(JSON.parse(select.options[0].value)).toEqual({ conversationId: 'conv-abc' });
    expect(select.options[0].text.content).toContain('IDLE');
    expect(select.options[0].text.content).not.toContain('RUN_STATE_ID');
  });

  it('validates bots.json combinations for antigravity existingAppServer fail-closed', () => {
    const makeEntry = (extra: Record<string, unknown>) => [{
      name: 'agy-shared',
      larkAppId: 'cli_agy_1',
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      ...extra,
    }];

    expect(validateBotConfigEntries(makeEntry({ existingAppServer: {} }))).toEqual({ ok: true, count: 1 });

    const nonCanonicalTransport = validateBotConfigEntries(makeEntry({
      existingAppServer: {},
      env: { AGY_BOTMUX_TRANSPORT: ' Terminal ' },
    }));
    expect(nonCanonicalTransport.ok).toBe(false);
    if (!nonCanonicalTransport.ok) expect(nonCanonicalTransport.message).toMatch(/terminal or acp/);
    expect(() => parseBotConfigsFromText(JSON.stringify(makeEntry({
      existingAppServer: {},
      env: { AGY_BOTMUX_TRANSPORT: ' Terminal ' },
    })))).toThrow(/terminal or acp/);

    const acpRes = validateBotConfigEntries(makeEntry({
      existingAppServer: {},
      env: { AGY_BOTMUX_TRANSPORT: 'acp' },
    }));
    expect(acpRes.ok).toBe(false);
    if (!acpRes.ok) expect(acpRes.message).toMatch(/AGY_BOTMUX_TRANSPORT=acp/);

    const sandboxRes = validateBotConfigEntries(makeEntry({
      existingAppServer: {},
      sandbox: true,
    }));
    expect(sandboxRes.ok).toBe(false);
    if (!sandboxRes.ok) expect(sandboxRes.message).toMatch(/sandbox/);

    const readIsoRes = validateBotConfigEntries(makeEntry({
      existingAppServer: {},
      readIsolation: true,
    }));
    expect(readIsoRes.ok).toBe(false);
    if (!readIsoRes.ok) expect(readIsoRes.message).toMatch(/readIsolation/);

    const wrapperRes = validateBotConfigEntries(makeEntry({
      existingAppServer: {},
      wrapperCli: 'some-wrapper',
    }));
    expect(wrapperRes.ok).toBe(false);
    if (!wrapperRes.ok) expect(wrapperRes.message).toMatch(/wrapperCli/);
  });
});
