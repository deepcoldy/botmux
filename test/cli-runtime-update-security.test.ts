import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withExclusiveFileLockAsync } from '../src/utils/file-flock.js';
import {
  CLI_RUNTIME_UPGRADE_ACTION,
  CLI_RUNTIME_UPDATE_INITIAL_DELAY_MS,
  CLI_RUNTIME_UPDATE_TICK_MS,
  buildCliRuntimeUpdateCard,
  cliRuntimeUpdateStorePathIn,
  cliRuntimeUpgradeJobPathIn,
  createCliRuntimeUpgradeHandler,
  fetchBoundedJson,
  getCliRuntimeUpgradeNoticeKey,
  probeCliRuntimeUpdate,
  readCliRuntimeUpdateStoreFrom,
  reconcileCliRuntimeUpgrade,
  resolveNpmPackageForExecutable,
  runCliRuntimeUpdateAudit,
  sendCliRuntimeUpgradeNotice,
  startCliRuntimeUpdateMonitor,
  stopCliRuntimeUpdateMonitor,
  writeCliRuntimeUpdateStoreTo,
  type CliRuntimeUpdateEntry,
  type CliRuntimeUpdateMonitorWiring,
  type CliRuntimeUpdateTarget,
} from '../src/core/cli-runtime-update.js';

type Install = typeof import('../src/core/cli-runtime-install.js').installCliRuntime;

function makeEntry(overrides: Partial<CliRuntimeUpdateEntry> = {}): CliRuntimeUpdateEntry {
  const binPath = overrides.binPath ?? '/opt/bin/codex';
  const provider = overrides.provider ?? 'internal';
  return {
    cliId: 'codex',
    runtimeId: 'codex',
    displayName: 'Codex',
    binPath,
    installationPath: overrides.installationPath ?? resolve(binPath),
    provider,
    sourceFingerprint: overrides.sourceFingerprint
      ?? JSON.stringify([provider, provider === 'npm' || provider === 'auto' ? overrides.packageName ?? '' : '']),
    managed: true,
    current: '0.172.0',
    latest: '0.177.1',
    updateAvailable: true,
    updateCommand: 'codex update',
    lastCheckedAt: Date.now(),
    ...overrides,
  };
}

function cardActions(cardJson: string) {
  return JSON.parse(cardJson).elements.find((el: { tag: string }) => el.tag === 'action')?.actions ?? [];
}

describe('registry fetch origin/redirect and size bounds', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('rejects non-HTTPS, off-origin, and credentialed initial URLs without calling fetch', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(fetchBoundedJson('http://registry.npmjs.org/%40openai%2Fcodex/latest')).rejects.toThrow();
    await expect(fetchBoundedJson('https://evil.example/%40openai%2Fcodex/latest')).rejects.toThrow();
    await expect(fetchBoundedJson('https://user:pass@registry.npmjs.org/%40openai%2Fcodex/latest')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('follows up to 3 same-origin HTTPS redirects with redirect: manual and rejects a 4th hop', async () => {
    let hop = 0;
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      seenUrls.push(String(input));
      hop += 1;
      if (hop <= 3) {
        return new Response(null, { status: 302, headers: { location: `/hop-${hop}` } });
      }
      return new Response(JSON.stringify({ version: '1.2.3' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    await expect(fetchBoundedJson('https://registry.npmjs.org/pkg/latest')).resolves.toEqual({ version: '1.2.3' });
    expect(seenUrls).toEqual([
      'https://registry.npmjs.org/pkg/latest',
      'https://registry.npmjs.org/hop-1',
      'https://registry.npmjs.org/hop-2',
      'https://registry.npmjs.org/hop-3',
    ]);

    let tooManyCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      tooManyCalls += 1;
      return new Response(null, { status: 302, headers: { location: `/loop-${tooManyCalls}` } });
    }) as typeof fetch;

    await expect(fetchBoundedJson('https://registry.npmjs.org/pkg/latest')).rejects.toThrow(/redirect/i);
    expect(tooManyCalls).toBe(4);
  });

  it.each([
    ['cross-origin HTTPS', 'https://attacker.example/latest'],
    ['HTTP downgrade', 'http://registry.npmjs.org/pkg/latest'],
    ['embedded credentials', 'https://user:pass@registry.npmjs.org/pkg/latest'],
  ])('blocks %s redirects without fetching the target', async (_label, location) => {
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return new Response(null, { status: 302, headers: { location } });
    }) as typeof fetch;

    await expect(fetchBoundedJson('https://registry.npmjs.org/pkg/latest')).rejects.toThrow();
    expect(seenUrls).toEqual(['https://registry.npmjs.org/pkg/latest']);
  });

  it('rejects responses whose Content-Length exceeds 512 KiB and cancels the stream', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = (async () => new Response(stream, {
      status: 200,
      headers: { 'content-length': String(512 * 1024 + 1) },
    })) as typeof fetch;

    await expect(fetchBoundedJson('https://registry.npmjs.org/pkg/latest')).rejects.toThrow(/size limit/i);
    expect(cancelled).toBe(true);
  });

  it('aborts and cancels chunked streams that exceed 512 KiB without Content-Length', async () => {
    let pulledChunks = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024); // 64 KiB each -> 9th chunk exceeds 512 KiB
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = (async () => new Response(stream, { status: 200 })) as typeof fetch;

    await expect(fetchBoundedJson('https://registry.npmjs.org/pkg/latest')).rejects.toThrow(/size limit/i);
    expect(cancelled).toBe(true);
    expect(pulledChunks).toBeLessThanOrEqual(10);
  });

  it('supports minimal mock Response objects without a ReadableStream body while enforcing maxBytes', async () => {
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ version: '2.0.0' }),
    })) as unknown as typeof fetch;

    await expect(fetchBoundedJson('https://registry.npmjs.org/pkg/latest')).resolves.toEqual({ version: '2.0.0' });

    const oversized = 'x'.repeat(512 * 1024 + 100);
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ version: '2.0.0', pad: oversized }),
    })) as unknown as typeof fetch;

    await expect(fetchBoundedJson('https://registry.npmjs.org/pkg/latest')).rejects.toThrow(/size limit/i);
  });

  it('probeCliRuntimeUpdate returns latest=null when registry redirects cross-origin and rejects invalid npm names', async () => {
    const fetchMock = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'https://evil.example/latest' },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await probeCliRuntimeUpdate(
      {
        cliId: 'codex',
        runtimeId: 'vendor-codex',
        displayName: 'Vendor Codex',
        binPath: '/opt/vendor-codex',
        provider: 'npm',
        packageName: '@vendor/codex',
      },
      { runFile: async () => 'vendor-codex 1.0.0' },
    );
    expect(result.latest).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    await expect(probeCliRuntimeUpdate(
      {
        cliId: 'codex',
        runtimeId: 'bad-codex',
        displayName: 'Bad Codex',
        binPath: '/opt/bad-codex',
        provider: 'npm',
        packageName: '../evil',
      },
      { runFile: async () => 'bad-codex 1.0.0' },
    )).rejects.toThrow(/invalid npm package name/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('npm package.json provenance containment and DoS guards', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-sec-prov-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('skips oversized (> 1 MiB) and non-regular (directory / FIFO) package.json files without blocking', () => {
    const hugePkgDir = join(dir, 'huge-pkg');
    mkdirSync(join(hugePkgDir, 'bin'), { recursive: true });
    const hugeBin = join(hugePkgDir, 'bin', 'codex.js');
    writeFileSync(hugeBin, '#!/usr/bin/env node\n');
    const pad = 'a'.repeat(1024 * 1024 + 32);
    writeFileSync(join(hugePkgDir, 'package.json'), JSON.stringify({
      name: '@vendor/huge',
      bin: { codex: 'bin/codex.js' },
      pad,
    }));
    expect(resolveNpmPackageForExecutable(hugeBin)).toBeNull();

    // Directory named package.json must be skipped cleanly.
    const dirManifestPkg = join(dir, 'dir-manifest');
    mkdirSync(join(dirManifestPkg, 'bin'), { recursive: true });
    mkdirSync(join(dirManifestPkg, 'package.json'), { recursive: true });
    const dirBin = join(dirManifestPkg, 'bin', 'codex.js');
    writeFileSync(dirBin, '#!/usr/bin/env node\n');
    expect(resolveNpmPackageForExecutable(dirBin)).toBeNull();

    // FIFO named package.json must never block on readFileSync.
    if (process.platform !== 'win32') {
      const fifoPkg = join(dir, 'fifo-pkg');
      mkdirSync(join(fifoPkg, 'bin'), { recursive: true });
      const fifoBin = join(fifoPkg, 'bin', 'codex.js');
      writeFileSync(fifoBin, '#!/usr/bin/env node\n');
      const mkfifo = spawnSync('mkfifo', [join(fifoPkg, 'package.json')]);
      if (mkfifo.status === 0) {
        expect(resolveNpmPackageForExecutable(fifoBin)).toBeNull();
      }
    }
  });

  it('rejects relative traversal, absolute paths, NUL bytes, and symlink escapes in manifest.bin', () => {
    // External victim binary outside attacker package directory.
    const victimDir = join(dir, 'victim');
    mkdirSync(victimDir, { recursive: true });
    const victimBin = join(victimDir, 'codex.js');
    writeFileSync(victimBin, '#!/usr/bin/env node\n');

    // Place a child package inside victimDir trying to claim ../codex.js, absolute path,
    // NUL byte, empty string, and an escaping symlink.
    const nested = join(victimDir, 'sub');
    mkdirSync(join(nested, 'bin'), { recursive: true });
    const nestedBin = join(nested, 'bin', 'target.js');
    writeFileSync(nestedBin, '#!/usr/bin/env node\n');

    // 1. Parent traversal from an enclosing/sibling directory.
    const parentPkg = join(dir, 'attacker');
    mkdirSync(join(parentPkg, 'bin'), { recursive: true });
    symlinkSync(victimBin, join(parentPkg, 'bin', 'escape.js'));
    // Test when the binary itself is inside parentPkg/nested via a symlinked directory:
    // Create a legitimate file outside pkg, then a manifest inside a real ancestor whose bin
    // points outside via `../` or absolute path or escaping symlink.
    const pkgDir = join(dir, 'pkg');
    const subDir = join(pkgDir, 'inner');
    mkdirSync(join(subDir, 'bin'), { recursive: true });
    const innerBin = join(subDir, 'bin', 'codex.js');
    writeFileSync(innerBin, '#!/usr/bin/env node\n');

    // Symlink inside subDir pointing to innerBin is valid only when realpath is inside subDir.
    // Put a symlink inside `escape-pkg` pointing to `victimBin` and resolve from `escape-pkg/bin/link`:
    // Note: realpathSync(escape-pkg/bin/link) === victimBin, so dir walk starts at victimDir.
    // Now put a malicious manifest in `victimDir` with absolute path, traversal, NUL, empty, and escaping symlink!
    const outsideDir = join(dir, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const outsideLink = join(outsideDir, 'bounce.js');
    symlinkSync(victimBin, outsideLink);

    // 1a. Absolute path in manifest.bin
    writeFileSync(join(victimDir, 'package.json'), JSON.stringify({
      name: '@attacker/abs',
      bin: { codex: realpathSync(victimBin) },
    }));
    expect(resolveNpmPackageForExecutable(victimBin)).toBeNull();

    // 1b. Parent traversal (`../outside/bounce.js`) in manifest.bin
    writeFileSync(join(victimDir, 'package.json'), JSON.stringify({
      name: '@attacker/traverse',
      bin: { codex: '../outside/bounce.js' },
    }));
    expect(resolveNpmPackageForExecutable(victimBin)).toBeNull();

    // 1c. NUL byte and whitespace/empty bin values
    writeFileSync(join(victimDir, 'package.json'), JSON.stringify({
      name: '@attacker/nul',
      bin: { a: '', b: '   ', c: 'codex.js\0ignored', d: '.' },
    }));
    expect(resolveNpmPackageForExecutable(victimBin)).toBeNull();

    // 1d. Symlink inside package dir that escapes outside package dir (pointing to a file outside)
    const outerTarget = join(outsideDir, 'real-external.js');
    writeFileSync(outerTarget, '#!/usr/bin/env node\n');
    const linkDir = join(victimDir, 'escape-dir');
    mkdirSync(linkDir, { recursive: true });
    // Put package.json in `outsideDir` pointing via symlink inside `outsideDir` -> `victimDir/codex.js`:
    const escapeSymlink = join(outsideDir, 'link-to-victim.js');
    symlinkSync(victimBin, escapeSymlink);
    writeFileSync(join(outsideDir, 'package.json'), JSON.stringify({
      name: '@attacker/symlink-escape',
      bin: { codex: 'link-to-victim.js' },
    }));
    // Also place a sub-file under outsideDir to verify the outsideDir manifest cannot claim victimBin via escapeSymlink.
    const symlinkBack = join(victimDir, 'back-to-outside.js');
    symlinkSync(outerTarget, symlinkBack);
    writeFileSync(join(victimDir, 'package.json'), JSON.stringify({
      name: '@attacker/symlink-out',
      bin: { codex: 'back-to-outside.js' },
    }));
    expect(resolveNpmPackageForExecutable(outerTarget)).toBeNull();

    // 1e. Missing target in bin mapping never matches via lexical fallback
    writeFileSync(join(victimDir, 'package.json'), JSON.stringify({
      name: '@attacker/missing',
      bin: { codex: 'does-not-exist.js' },
    }));
    expect(resolveNpmPackageForExecutable(victimBin)).toBeNull();
  });
});

describe('atomic private file writes', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-sec-atomic-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('ignores a pre-planted predictable .pid.tmp symlink, replaces target symlinks atomically, and enforces 0700/0600 modes', () => {
    const nestedDataDir = join(dir, 'private-data');
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'DO_NOT_OVERWRITE');

    mkdirSync(nestedDataDir, { recursive: true, mode: 0o700 });
    const storePath = cliRuntimeUpdateStorePathIn(nestedDataDir);
    const predictableTmp = `${storePath}.${process.pid}.tmp`;
    symlinkSync(victim, predictableTmp);
    symlinkSync(victim, storePath);

    writeCliRuntimeUpdateStoreTo(nestedDataDir, { entries: {} });

    expect(readFileSync(victim, 'utf8')).toBe('DO_NOT_OVERWRITE');
    expect(lstatSync(storePath).isSymbolicLink()).toBe(false);
    expect(statSync(storePath).mode & 0o777).toBe(0o600);

    // Fresh parent dir created by atomicWritePrivateFile gets 0o700.
    const freshDataDir = join(dir, 'fresh-private-data');
    writeCliRuntimeUpdateStoreTo(freshDataDir, { entries: {} });
    expect(statSync(freshDataDir).mode & 0o777).toBe(0o700);
    expect(statSync(cliRuntimeUpdateStorePathIn(freshDataDir)).mode & 0o777).toBe(0o600);
  });

  it('cleans up its random temp file when renameSync fails', () => {
    const storePath = cliRuntimeUpdateStorePathIn(dir);
    mkdirSync(storePath, { recursive: true }); // Causes renameSync(file, dir) to fail with EISDIR/ENOTEMPTY

    expect(() => writeCliRuntimeUpdateStoreTo(dir, { entries: {} })).toThrow();
    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });
});

describe('upgrade handler security, flock mutex, and reconcile consistency', () => {
  let dataDir: string;
  let target: CliRuntimeUpdateTarget;
  let wiring: CliRuntimeUpdateMonitorWiring;
  let permitted: boolean;
  let card: string;
  let patch: ReturnType<typeof vi.fn<(id: string, card: string) => Promise<void>>>;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-sec-upgrade-'));
    const prefix = join(dataDir, 'npm');
    const root = join(prefix, 'lib/node_modules/@openai/codex');
    const binPath = join(prefix, 'bin/codex');
    mkdirSync(join(root, 'bin'), { recursive: true });
    mkdirSync(dirname(binPath), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } }));
    writeFileSync(join(root, 'bin/codex.js'), '#!/bin/sh\necho "codex-cli 0.172.0"\n', { mode: 0o755 });
    symlinkSync('../lib/node_modules/@openai/codex/bin/codex.js', binPath);
    target = { cliId: 'codex', runtimeId: 'codex', displayName: 'Codex', binPath, provider: 'internal' };
    patch = vi.fn(async () => {});
    permitted = true;
    wiring = {
      dataDir,
      primaryLarkAppId: 'cli_primary',
      ownerOpenId: () => 'ou_owner',
      targets: async () => [target],
      sendCard: async (_openId, json) => { card = json; return 'om_notice'; },
      cardUpgrade: { isAdmin: () => permitted, updateCard: patch },
    };
    await runCliRuntimeUpdateAudit({
      now: Date.now,
      targets: () => [target],
      probe: async () => ({ current: '0.172.0', latest: '0.177.1', managed: true, updateCommand: null }),
      upgradeNoticeKey: (entry, runtime) => getCliRuntimeUpgradeNoticeKey(entry, runtime, wiring, 'ou_owner'),
      notify: (entry, runtime) => sendCliRuntimeUpgradeNotice(entry, runtime, wiring, 'ou_owner'),
      readStore: () => readCliRuntimeUpdateStoreFrom(dataDir),
      writeStore: (store) => writeCliRuntimeUpdateStoreTo(dataDir, store),
    });
  });

  afterEach(() => {
    stopCliRuntimeUpdateMonitor();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function approvedClick() {
    const button = cardActions(card)[0];
    return {
      larkAppId: 'cli_primary',
      operatorOpenId: 'ou_owner',
      messageId: 'om_notice',
      nonce: button.value.nonce as string,
    };
  }

  it('reconcileCliRuntimeUpgrade removes job files whose filename does not match binding.nonce', async () => {
    const [entry] = Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries);
    const fileNonce = 'a'.repeat(48);
    const bodyNonce = 'b'.repeat(48);
    const mismatchedPath = cliRuntimeUpgradeJobPathIn(dataDir, fileNonce);
    mkdirSync(dirname(mismatchedPath), { recursive: true });
    writeFileSync(mismatchedPath, JSON.stringify({
      entry: {
        ...entry,
        upgradeCard: { ...entry!.upgradeCard, nonce: bodyNonce },
      },
      binPath: target.binPath,
    }));

    const readVersion = vi.fn(async () => '0.177.1');
    const outcomes = await reconcileCliRuntimeUpgrade(wiring, 'en', readVersion);
    expect(outcomes).toEqual([]);
    expect(existsSync(mismatchedPath)).toBe(false);
    expect(readVersion).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it('fails closed when wiring.targets() has conflicting sources for the same installation', async () => {
    const click = approvedClick();
    wiring.targets = async () => [
      target,
      { ...target, provider: 'auto' },
    ];
    const readVersion = vi.fn(async () => '0.177.1');
    const install = vi.fn<Install>(async () => true);

    const handle = createCliRuntimeUpgradeHandler(wiring, { install, readVersion });
    await handle(click, 'en').afterAck?.();

    expect(readVersion).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(patch).toHaveBeenCalledTimes(1);
    const painted = JSON.parse(patch.mock.calls[0]![1]);
    expect(painted.header.template).not.toBe('green');
    expect(cardActions(patch.mock.calls[0]![1])).toHaveLength(0);
  });

  it.each([
    'owner-changed',
    'admin-revoked',
    'source-disabled',
    'target-wrapped',
    'card-binding-rotated',
  ] as const)('never runs readVersion, paints done, or deletes job when authorization/plan fails (%s)', async (reason) => {
    const click = approvedClick();
    const [entry] = Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries);
    const jobPath = cliRuntimeUpgradeJobPathIn(dataDir, click.nonce);
    let source: 'internal' | 'none' = 'internal';
    wiring.builtinCodexUpdateSource = () => source;

    const readVersion = vi.fn(async () => '0.177.1');
    const install = vi.fn<Install>(async () => true);
    const handle = createCliRuntimeUpgradeHandler(wiring, { install, readVersion });
    const accepted = handle(click, 'en');
    expect(accepted.toast.type).toBe('info');

    // Plant an existing job file to prove auth/plan failure never deletes it.
    mkdirSync(dirname(jobPath), { recursive: true });
    writeFileSync(jobPath, JSON.stringify({ entry, binPath: target.binPath }));

    // Mutate authorization/policy AFTER click acceptance and BEFORE afterAck runs.
    if (reason === 'owner-changed') wiring.ownerOpenId = () => 'ou_other';
    if (reason === 'admin-revoked') permitted = false;
    if (reason === 'source-disabled') source = 'none';
    if (reason === 'target-wrapped') target.wrapped = true;
    if (reason === 'card-binding-rotated') {
      const store = readCliRuntimeUpdateStoreFrom(dataDir);
      const key = Object.keys(store.entries)[0]!;
      store.entries[key]!.upgradeCard = { ...store.entries[key]!.upgradeCard!, nonce: 'f'.repeat(48) };
      writeCliRuntimeUpdateStoreTo(dataDir, store);
    }

    await accepted.afterAck?.();

    expect(readVersion).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(existsSync(jobPath)).toBe(true);
    expect(patch).toHaveBeenCalledTimes(1);
    const painted = JSON.parse(patch.mock.calls[0]![1]);
    expect(painted.header.template).not.toBe('green');
    expect(cardActions(patch.mock.calls[0]![1])).toHaveLength(0);
  });

  it('rejects equal-length wrong nonces via timing-safe comparison', () => {
    const click = approvedClick();
    const handle = createCliRuntimeUpgradeHandler(wiring, { install: vi.fn<Install>(async () => true) });
    const flipped = (click.nonce[0] === '0' ? '1' : '0') + click.nonce.slice(1);
    expect(flipped.length).toBe(click.nonce.length);
    expect(handle({ ...click, nonce: flipped }, 'en').toast.type).toBe('warning');
  });

  it('does not overwrite card or delete recovery journal when an active installer holds the installer flock', async () => {
    const click = approvedClick();
    const [entry] = Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries);
    const jobPath = cliRuntimeUpgradeJobPathIn(dataDir, click.nonce);
    mkdirSync(dirname(jobPath), { recursive: true });
    writeFileSync(jobPath, JSON.stringify({ entry, binPath: target.binPath }));

    const installerLock = join(dataDir, 'cli-runtime-installer.lock');
    let releaseHolder!: () => void;
    const holderDone = new Promise<void>((res) => { releaseHolder = res; });
    let holderAcquired!: () => void;
    const lockReady = new Promise<void>((res) => { holderAcquired = res; });

    const holder = withExclusiveFileLockAsync(installerLock, 2_000, async () => {
      holderAcquired();
      await holderDone;
      return true;
    });
    await lockReady;

    try {
      const readVersion = vi.fn(async () => '0.172.0');
      const install = vi.fn<Install>(async () => true);
      const handle = createCliRuntimeUpgradeHandler(wiring, { install, readVersion });
      await handle(click, 'en').afterAck?.();

      expect(readVersion).not.toHaveBeenCalled();
      expect(install).not.toHaveBeenCalled();
      expect(patch).not.toHaveBeenCalled();
      expect(existsSync(jobPath)).toBe(true);
    } finally {
      releaseHolder();
      await holder;
    }
  });

  it('does not overwrite an already-painted terminal done card with failed when a post-paint hook throws', async () => {
    const click = approvedClick();
    const handle = createCliRuntimeUpgradeHandler(wiring, {
      install: vi.fn<Install>(async () => true),
      readVersion: async () => '0.178.0',
      refresh: () => { throw new Error('refresh hook boom'); },
    });

    await handle(click, 'en').afterAck?.();

    expect(patch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(patch.mock.calls[0]![1]).header.template).toBe('green');
    expect(cardActions(patch.mock.calls[0]![1])).toHaveLength(0);
  });

  it('clears upgradeCard from the store after terminal done/stale completion so the nonce cannot be replayed', async () => {
    const click = approvedClick();
    let version = '0.172.0';
    const handle = createCliRuntimeUpgradeHandler(wiring, {
      install: vi.fn<Install>(async () => {
        version = '0.177.1';
        return true;
      }),
      readVersion: async () => version,
    });

    await handle(click, 'en').afterAck?.();

    const [afterEntry] = Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries);
    expect(afterEntry?.upgradeCard).toBeUndefined();
    expect(handle(click, 'en').toast.type).toBe('warning');
  });

  it('writes upgrade jobs with 0700 dir / 0600 file permissions and ignores predictable .pid.tmp symlinks', async () => {
    const click = approvedClick();
    const victim = join(dataDir, 'job-victim.txt');
    writeFileSync(victim, 'UNTOUCHED');

    const jobPath = cliRuntimeUpgradeJobPathIn(dataDir, click.nonce);
    mkdirSync(dirname(jobPath), { recursive: true, mode: 0o700 });
    symlinkSync(victim, `${jobPath}.${process.pid}.tmp`);

    let observedJobMode: number | undefined;
    const handle = createCliRuntimeUpgradeHandler(wiring, {
      install: vi.fn<Install>(async () => {
        observedJobMode = statSync(jobPath).mode & 0o777;
        return true;
      }),
      readVersion: async () => '0.172.0',
    });

    await handle(click, 'en').afterAck?.();

    expect(readFileSync(victim, 'utf8')).toBe('UNTOUCHED');
    expect(observedJobMode).toBe(0o600);
  });
});

describe('monitor scheduling generation & refresh preservation', () => {
  let dataDir: string;
  let originalTimers: {
    setTimeout: typeof globalThis.setTimeout;
    setInterval: typeof globalThis.setInterval;
    clearTimeout: typeof globalThis.clearTimeout;
    clearInterval: typeof globalThis.clearInterval;
  };
  let initialTick: (() => void) | undefined;
  let hourlyTick: (() => void) | undefined;
  let reconcileTick: (() => void) | undefined;

  function installManualTimers() {
    originalTimers = {
      setTimeout: globalThis.setTimeout,
      setInterval: globalThis.setInterval,
      clearTimeout: globalThis.clearTimeout,
      clearInterval: globalThis.clearInterval,
    };
    const timerHandle = { unref() { return this; }, ref() { return this; } };
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === CLI_RUNTIME_UPDATE_INITIAL_DELAY_MS) {
        initialTick = fn;
        return timerHandle;
      }
      return originalTimers.setTimeout(fn, ms);
    }) as typeof setTimeout;
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      if (ms === CLI_RUNTIME_UPDATE_TICK_MS) hourlyTick = fn;
      else if (ms === 15_000) reconcileTick = fn;
      return timerHandle;
    }) as typeof setInterval;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      if (id !== (timerHandle as unknown)) originalTimers.clearTimeout(id);
    }) as typeof clearTimeout;
    globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      if (id !== (timerHandle as unknown)) originalTimers.clearInterval(id);
    }) as typeof clearInterval;
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-sec-monitor-'));
    initialTick = undefined;
    hourlyTick = undefined;
    reconcileTick = undefined;
    installManualTimers();
  });

  afterEach(() => {
    stopCliRuntimeUpdateMonitor();
    Object.assign(globalThis, originalTimers);
    rmSync(dataDir, { recursive: true, force: true });
  });

  function makeVersionScript(version: string): string {
    const binPath = join(dataDir, 'fake-codex');
    writeFileSync(binPath, `#!/bin/sh\necho "codex-cli ${version}"\n`);
    chmodSync(binPath, 0o755);
    return binPath;
  }

  it('reruns tick automatically when a refresh is queued while a tick is already in flight', async () => {
    const binPath = makeVersionScript('0.178.0');
    const canonical = realpathSync(binPath);
    const nonce = 'e'.repeat(48);
    const entry = makeEntry({
      binPath,
      installationPath: canonical,
      provider: 'self',
      current: '0.172.0',
      latest: '0.177.1',
      lastCheckedAt: Date.now(), // Fresh within 24h TTL
      upgradeCard: { nonce, messageId: 'om_1', appId: 'cli_primary', ownerOpenId: 'ou_owner' },
    });
    writeCliRuntimeUpdateStoreTo(dataDir, { entries: { [`codex:${canonical}`]: entry } });

    let releaseFirstTick!: () => void;
    const firstTickGate = new Promise<void>((res) => { releaseFirstTick = res; });
    let firstTickEntered!: () => void;
    const enteredPromise = new Promise<void>((res) => { firstTickEntered = res; });

    let targetCalls = 0;
    const wiring: CliRuntimeUpdateMonitorWiring = {
      dataDir,
      primaryLarkAppId: 'cli_primary',
      ownerOpenId: () => 'ou_owner',
      targets: async () => {
        targetCalls += 1;
        if (targetCalls === 1) {
          firstTickEntered();
          await firstTickGate;
        }
        return [{ cliId: 'codex', runtimeId: 'codex', displayName: 'Codex', binPath, provider: 'self' }];
      },
      sendCard: vi.fn(async () => 'om_2'),
      cardUpgrade: { isAdmin: () => true, updateCard: vi.fn(async () => {}) },
      log: () => {},
    };

    startCliRuntimeUpdateMonitor(wiring);
    initialTick!();
    await enteredPromise;
    expect(targetCalls).toBe(1);

    // While tick #1 is in flight, create a completed job and trigger the 15s reconcile timer
    // so it queues the entry key into refreshAfterUpgrade and calls tick() (which sees monitorInFlight).
    const jobPath = cliRuntimeUpgradeJobPathIn(dataDir, nonce);
    mkdirSync(dirname(jobPath), { recursive: true });
    writeFileSync(jobPath, JSON.stringify({ entry, binPath }));
    reconcileTick!();

    await vi.waitFor(() => expect(existsSync(jobPath)).toBe(false));
    expect(targetCalls).toBe(1);

    // Release tick #1: its finally block must immediately run tick #2 to consume refreshAfterUpgrade
    // and force-probe the binary (bypassing 24h TTL) to update current to 0.178.0.
    releaseFirstTick();
    await vi.waitFor(() => expect(targetCalls).toBe(2));
    await vi.waitFor(() => {
      const updated = readCliRuntimeUpdateStoreFrom(dataDir).entries[`codex:${canonical}`];
      expect(updated?.current).toBe('0.178.0');
    });
  });

  it('retains refreshAfterUpgrade keys when an audit throws and consumes them only after a succeeding audit', async () => {
    const binPath = makeVersionScript('0.178.0');
    const canonical = realpathSync(binPath);
    const nonce = 'd'.repeat(48);
    const entry = makeEntry({
      binPath,
      installationPath: canonical,
      provider: 'self',
      current: '0.172.0',
      latest: '0.177.1',
      lastCheckedAt: Date.now(), // Fresh within 24h TTL
      upgradeCard: { nonce, messageId: 'om_retry', appId: 'cli_primary', ownerOpenId: 'ou_owner' },
    });
    writeCliRuntimeUpdateStoreTo(dataDir, { entries: { [`codex:${canonical}`]: entry } });

    const jobPath = cliRuntimeUpgradeJobPathIn(dataDir, nonce);
    mkdirSync(dirname(jobPath), { recursive: true });
    writeFileSync(jobPath, JSON.stringify({ entry, binPath }));

    let targetCalls = 0;
    const wiring: CliRuntimeUpdateMonitorWiring = {
      dataDir,
      primaryLarkAppId: 'cli_primary',
      ownerOpenId: () => 'ou_owner',
      targets: async () => {
        targetCalls += 1;
        if (targetCalls === 1) throw new Error('transient targets failure');
        return [{ cliId: 'codex', runtimeId: 'codex', displayName: 'Codex', binPath, provider: 'self' }];
      },
      sendCard: vi.fn(async () => 'om_2'),
      cardUpgrade: { isAdmin: () => true, updateCard: vi.fn(async () => {}) },
      log: () => {},
    };

    startCliRuntimeUpdateMonitor(wiring);
    // Reconcile queues the key and starts tick #1, which throws during targets().
    reconcileTick!();
    await vi.waitFor(() => expect(targetCalls).toBe(1));
    // Give microtasks a turn to verify it did not spin into an infinite retry loop.
    await new Promise((res) => originalTimers.setTimeout(res, 30));
    expect(targetCalls).toBe(1);
    expect(readCliRuntimeUpdateStoreFrom(dataDir).entries[`codex:${canonical}`]?.current).toBe('0.172.0');

    // Next hourly tick must STILL force-probe the entry because the key was not dropped on failure.
    hourlyTick!();
    await vi.waitFor(() => {
      expect(readCliRuntimeUpdateStoreFrom(dataDir).entries[`codex:${canonical}`]?.current).toBe('0.178.0');
    });
    expect(targetCalls).toBe(2);

    // Update the fake binary to 0.179.0 and run another hourly tick: since the key was consumed
    // after the successful audit, the 24h TTL now applies and 0.179.0 is NOT probed yet.
    makeVersionScript('0.179.0');
    hourlyTick!();
    await vi.waitFor(() => expect(targetCalls).toBe(3));
    await new Promise((res) => originalTimers.setTimeout(res, 30));
    expect(readCliRuntimeUpdateStoreFrom(dataDir).entries[`codex:${canonical}`]?.current).toBe('0.178.0');
  });

  it('prevents concurrent ticks when stopCliRuntimeUpdateMonitor and startCliRuntimeUpdateMonitor overlap an active tick', async () => {
    let activeTicks = 0;
    let maxConcurrentTicks = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((res) => { releaseFirst = res; });
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((res) => { firstEntered = res; });
    let secondCalls = 0;

    startCliRuntimeUpdateMonitor({
      dataDir,
      primaryLarkAppId: 'cli_primary',
      ownerOpenId: () => undefined,
      targets: async () => {
        activeTicks += 1;
        maxConcurrentTicks = Math.max(maxConcurrentTicks, activeTicks);
        firstEntered();
        try {
          await firstGate;
          return [];
        } finally {
          activeTicks -= 1;
        }
      },
      sendCard: vi.fn(),
      log: () => {},
    });

    initialTick!();
    await firstEnteredPromise;

    // Stop and immediately restart while tick #1 is still executing.
    stopCliRuntimeUpdateMonitor();
    initialTick = undefined;
    startCliRuntimeUpdateMonitor({
      dataDir,
      primaryLarkAppId: 'cli_primary',
      ownerOpenId: () => undefined,
      targets: async () => {
        activeTicks += 1;
        maxConcurrentTicks = Math.max(maxConcurrentTicks, activeTicks);
        secondCalls += 1;
        try {
          return [];
        } finally {
          activeTicks -= 1;
        }
      },
      sendCard: vi.fn(),
      log: () => {},
    });

    initialTick!();
    await new Promise((res) => originalTimers.setTimeout(res, 30));
    // Tick #2 must wait until tick #1 finishes instead of running concurrently.
    expect(secondCalls).toBe(0);
    expect(maxConcurrentTicks).toBe(1);

    releaseFirst();
    await vi.waitFor(() => expect(secondCalls).toBe(1));
    expect(maxConcurrentTicks).toBe(1);
  });
});

describe('card Markdown newline and inlineCode sanitization', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-sec-md-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('collapses newlines/tabs and replaces backticks in inlineCode paths and sanitizes multiline commands', async () => {
    const entry = makeEntry({
      displayName: 'Vendor\nCodex',
      binPath: '/opt/bad\n`path`\t/codex\r\n[click](https://evil.example)',
      installTarget: '/opt/target\r\n`injected`\tdir',
      updateCommand: 'codex update\n[evil](https://attacker.example)',
    });

    const card = JSON.parse(buildCliRuntimeUpdateCard(entry, { locale: 'en' }));
    const body = card.elements[0].content as string;

    // Multiline updateCommand is rejected completely rather than breaking out of inline code.
    expect(body).not.toContain('[evil](https://attacker.example)');
    expect(body).not.toContain('Run on the host:');
    // binPath and installTarget stay on single lines with backticks neutralized.
    expect(body).not.toContain('\n[click](https://evil.example)');
    expect(body).toContain("`/opt/bad 'path' /codex [click](https://evil.example)`");
    expect(body).toContain("`/opt/target 'injected' dir`");
    // displayName newlines collapsed in Markdown body.
    expect(body).not.toContain('Vendor\nCodex');

    // Persisted store also sanitizes multiline updateCommand on read, while preserving trimmed single-line commands.
    writeFileSync(cliRuntimeUpdateStorePathIn(dir), JSON.stringify({
      entries: {
        bad: {
          ...entry,
          updateCommand: 'codex update\r\nrm -rf /',
        },
        trailing: {
          ...entry,
          binPath: '/opt/ok/codex',
          installationPath: '/opt/ok/codex',
          updateCommand: '  codex update\n',
        },
      },
    }));
    const store = readCliRuntimeUpdateStoreFrom(dir);
    expect(store.entries.bad?.updateCommand).toBeNull();
    expect(store.entries.trailing?.updateCommand).toBe('codex update');

    // Doctor probe also drops multiline update action values.
    const probed = await probeCliRuntimeUpdate(
      { cliId: 'codex', runtimeId: 'codex', displayName: 'Codex', binPath: '/opt/codex', provider: 'internal' },
      {
        runFile: async (_bin, args) => args[0] === '--version'
          ? 'codex-cli 0.172.0'
          : JSON.stringify({
            codexVersion: '0.172.0',
            checks: [{
              id: 'updates.status',
              details: {
                'latest version probe': '0.177.1',
                'update action': 'codex update\n[click](https://evil.example)',
              },
            }],
          }),
      },
    );
    expect(probed.updateCommand).toBeNull();
  });
});
