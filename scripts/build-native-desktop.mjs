#!/usr/bin/env bun
// Build the native (Swift + WKWebView) Botmux.app for Apple Silicon (arm64) or Intel (x64).
//
//   bun scripts/build-native-desktop.mjs \
//     [--arch arm64|x64] [--binary <path>] [--skip-binary] \
//     [--out-dir <dir>] [--keychain <path>] \
//     [--dmg] [--zip] [--pack-existing] [--install] [--no-open]
//
// PREREQ: `bun run build` (unless `--binary` points at a prebuilt CLI binary or `--pack-existing` is set).
//
// The app is a ~1 MB Swift shell around the compiled botmux binary
// (Contents/Resources/bin/botmux, the seed for ~/.botmux/app-runtime/botmux).
// No Electron, no bundled Node, no node_modules: the binary already embeds its
// runtime and natives. The window shows the web dashboard itself.
//
// Signing: ad-hoc by default (local install). Set BOTMUX_MAC_SIGN_IDENTITY to a
// Developer ID identity to sign with the hardened runtime for distribution.
// Contents/Resources/bin/botmux is always signed with `--identifier com.botmux.cli`
// (matching scripts/sign-macos-cli-binaries.sh) so TCC grants survive runtime self-updates.
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MINIMUM_MACOS_VERSION = '13.0';
export const DEFAULT_CLI_CODESIGN_IDENTIFIER = 'com.botmux.cli';
export const DESKTOP_BUNDLE_IDENTIFIER = 'com.botmux.desktop';

export const ARCH_CONFIGS = {
  arm64: {
    arch: 'arm64',
    bunTarget: 'bun-darwin-arm64',
    swiftTarget: `arm64-apple-macos${MINIMUM_MACOS_VERSION}`,
    machoArch: 'arm64',
    plistArch: 'arm64',
  },
  x64: {
    arch: 'x64',
    bunTarget: 'bun-darwin-x64',
    swiftTarget: `x86_64-apple-macos${MINIMUM_MACOS_VERSION}`,
    machoArch: 'x86_64',
    plistArch: 'x86_64',
  },
};

export function resolveArchConfig(arch) {
  const key = arch ?? (process.arch === 'x64' ? 'x64' : 'arm64');
  const config = ARCH_CONFIGS[key];
  if (!config) {
    throw new Error(`Unsupported --arch "${arch}" (expected "arm64" or "x64")`);
  }
  return config;
}

export function parseBuildArgs(argv, env = process.env) {
  const opts = {
    arch: undefined,
    binary: undefined,
    outDir: undefined,
    keychain: env.BOTMUX_MAC_SIGN_KEYCHAIN || undefined,
    skipBinary: false,
    packExisting: false,
    dmg: false,
    zip: false,
    install: false,
    noOpen: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--arch') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--arch requires a value ("arm64" or "x64")');
      opts.arch = value;
    } else if (arg.startsWith('--arch=')) {
      opts.arch = arg.slice('--arch='.length);
    } else if (arg === '--binary') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--binary requires a file path');
      opts.binary = value;
    } else if (arg.startsWith('--binary=')) {
      opts.binary = arg.slice('--binary='.length);
    } else if (arg === '--out-dir') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--out-dir requires a directory path');
      opts.outDir = value;
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = arg.slice('--out-dir='.length);
    } else if (arg === '--keychain') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--keychain requires a path');
      opts.keychain = value;
    } else if (arg.startsWith('--keychain=')) {
      opts.keychain = arg.slice('--keychain='.length);
    } else if (arg === '--skip-binary') {
      opts.skipBinary = true;
    } else if (arg === '--pack-existing') {
      opts.packExisting = true;
    } else if (arg === '--dmg') {
      opts.dmg = true;
    } else if (arg === '--zip') {
      opts.zip = true;
    } else if (arg === '--install') {
      opts.install = true;
    } else if (arg === '--no-open') {
      opts.noOpen = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function desktopAssetFilenames(version, arch) {
  const cfg = resolveArchConfig(arch);
  return {
    dmg: `Botmux-${version}-mac-${cfg.arch}.dmg`,
    zip: `Botmux-${version}-mac-${cfg.arch}.zip`,
  };
}

export function renderInfoPlist(version, archConfig) {
  const short = version.split('-')[0];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundleLocalizations</key>
  <array>
    <string>zh_CN</string>
    <string>en</string>
  </array>
  <key>CFBundleDisplayName</key><string>Botmux</string>
  <key>CFBundleExecutable</key><string>Botmux</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundleIdentifier</key><string>${DESKTOP_BUNDLE_IDENTIFIER}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Botmux</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${short}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>LSArchitecturePriority</key><array><string>${archConfig.plistArch}</string></array>
  <key>LSMinimumSystemVersion</key><string>${MINIMUM_MACOS_VERSION}</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
`;
}

/**
 * Construct `codesign` argv for the embedded CLI binary (`Contents/Resources/bin/botmux`).
 * Always pins `--identifier com.botmux.cli` (matching `scripts/sign-macos-cli-binaries.sh`)
 * and keeps `build/entitlements.mac.plist` (`disable-library-validation` for embedded pty.node).
 */
export function buildInnerCliCodesignArgs({
  binaryPath,
  signIdentity,
  entitlementsPath,
  identifier = DEFAULT_CLI_CODESIGN_IDENTIFIER,
  keychain,
}) {
  const args = ['--force', '--sign', signIdentity];
  if (keychain) args.push('--keychain', keychain);
  args.push('--identifier', identifier);
  if (signIdentity !== '-') args.push('--options', 'runtime', '--timestamp');
  args.push('--entitlements', entitlementsPath, binaryPath);
  return args;
}

/**
 * Construct `codesign` argv for the outer `Botmux.app` bundle.
 * Deliberately omits `--deep` so signing the outer app never overwrites the embedded
 * CLI's `com.botmux.cli` identifier or entitlements.
 */
export function buildAppCodesignArgs({ appDir, signIdentity, keychain }) {
  const args = ['--force', '--sign', signIdentity];
  if (keychain) args.push('--keychain', keychain);
  if (signIdentity !== '-') args.push('--options', 'runtime', '--timestamp');
  args.push(appDir);
  return args;
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  let opts;
  try {
    opts = parseBuildArgs(process.argv.slice(2), process.env);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const archCfg = resolveArchConfig(opts.arch);
  const outDir = opts.outDir ? resolve(root, opts.outDir) : join(root, 'build', 'native-desktop');
  const workDir = join(outDir, archCfg.arch);
  const appDir = join(workDir, 'Botmux.app');
  const contents = join(appDir, 'Contents');
  const resources = join(contents, 'Resources');
  const nativeSrc = join(root, 'src', 'desktop', 'native');
  const defaultBinaryOut = join(workDir, `botmux-darwin-${archCfg.arch}`);
  const signIdentity = process.env.BOTMUX_MAC_SIGN_IDENTITY || '-';
  const cliIdentifier = process.env.BOTMUX_CODESIGN_IDENTIFIER || DEFAULT_CLI_CODESIGN_IDENTIFIER;

  if (process.platform !== 'darwin') fail('Botmux.app can only be built on macOS');

  const version = resolveVersion(root);
  mkdirSync(workDir, { recursive: true });

  if (!opts.packExisting) {
    console.log(`▶ Botmux.app ${version} (${archCfg.arch})`);

    // 1. The bundled CLI binary — either a prebuilt/signed `--binary` or built fresh.
    let binaryPath;
    if (opts.binary) {
      binaryPath = resolve(opts.binary);
      if (!existsSync(binaryPath)) fail(`--binary path does not exist: ${binaryPath}`);
      console.log(`  reusing CLI binary: ${binaryPath}`);
    } else {
      binaryPath = defaultBinaryOut;
      if (!opts.skipBinary || !existsSync(binaryPath)) {
        if (!existsSync(join(root, 'dist', 'cli.js'))) fail('dist/ is missing — run `bun run build` first');
        run(root, 'bun', ['scripts/build-bun-binary.mjs', '--target', archCfg.bunTarget, '--out', binaryPath], {
          // Bake the app version into the binary so `botmux --version` matches the app.
          env: { ...process.env, BOTMUX_VERIFY_BAKED_VERSION: version },
        });
      }
    }
    assertMachoArch(root, binaryPath, archCfg.machoArch, 'CLI binary');

    // 2. Icons (generated from the dashboard logo).
    const assetsDir = join(root, 'src', 'desktop', 'assets');
    if (!existsSync(join(assetsDir, 'trayTemplate@2x.png')) || !existsSync(join(root, 'build', 'icon.png'))) {
      run(root, 'bun', ['scripts/build-desktop-icons.mjs']);
    }

    // 3. Swift shell compiled for the target arch with minimum macOS 13.0.
    const shellBin = join(workDir, 'Botmux');
    const swiftSources = readdirSync(join(nativeSrc, 'Sources'))
      .filter(name => name.endsWith('.swift'))
      .sort()
      .map(name => join(nativeSrc, 'Sources', name));
    run(root, 'swiftc', [
      '-O', '-target', archCfg.swiftTarget,
      '-framework', 'AppKit', '-framework', 'WebKit', '-framework', 'ServiceManagement', '-framework', 'UserNotifications',
      '-o', shellBin,
      ...swiftSources,
    ]);
    assertMachoArch(root, shellBin, archCfg.machoArch, 'Swift shell');

    // 4. Assemble the bundle.
    rmSync(appDir, { recursive: true, force: true });
    mkdirSync(join(contents, 'MacOS'), { recursive: true });
    mkdirSync(join(resources, 'bin'), { recursive: true });
    cpSync(shellBin, join(contents, 'MacOS', 'Botmux'));
    chmodSync(join(contents, 'MacOS', 'Botmux'), 0o755);
    const bundledCliPath = join(resources, 'bin', 'botmux');
    cpSync(binaryPath, bundledCliPath);
    chmodSync(bundledCliPath, 0o755);
    cpSync(join(nativeSrc, 'status'), join(resources, 'status'), { recursive: true });
    cpSync(join(nativeSrc, 'bridge.js'), join(resources, 'bridge.js'));
    cpSync(join(assetsDir, 'trayTemplate@2x.png'), join(resources, 'trayTemplate.png'));
    buildIcns(root, workDir, join(root, 'build', 'icon.png'), join(resources, 'icon.icns'));
    writeFileSync(join(contents, 'Info.plist'), renderInfoPlist(version, archCfg));
    writeFileSync(join(contents, 'PkgInfo'), 'APPL????');

    // 5. Sign inside-out: embedded CLI first (preserving com.botmux.cli + entitlements),
    //    then outer Botmux.app WITHOUT --deep so the inner identifier is never clobbered.
    run(root, 'codesign', buildInnerCliCodesignArgs({
      binaryPath: bundledCliPath,
      signIdentity,
      entitlementsPath: join(root, 'build', 'entitlements.mac.plist'),
      identifier: cliIdentifier,
      keychain: opts.keychain,
    }));
    run(root, 'codesign', buildAppCodesignArgs({
      appDir,
      signIdentity,
      keychain: opts.keychain,
    }));
    run(root, 'codesign', ['--verify', '--deep', '--strict', '--verbose=2', appDir]);
    verifyEmbeddedCliSignature(bundledCliPath, cliIdentifier, signIdentity);
    verifyOuterAppSignature(appDir, DESKTOP_BUNDLE_IDENTIFIER, signIdentity);

    // 6. Smoke: execute the bundled CLI on the host architecture.
    const hostArch = process.arch === 'x64' ? 'x64' : 'arm64';
    if (archCfg.arch === hostArch) {
      const smoke = spawnSync(bundledCliPath, ['--version'], {
        encoding: 'utf-8',
        env: { ...process.env, BOTMUX_INSTALL_PROBE: '1' },
      });
      if (smoke.status !== 0) fail(`bundled binary failed --version: ${smoke.stderr || smoke.stdout}`);
      console.log(`✓ bundled botmux ${smoke.stdout.trim()} (${archCfg.arch})`);
    } else {
      console.log(`✓ bundled botmux (${archCfg.arch}, cross-built on ${hostArch}; arch & signature verified)`);
    }
    console.log(`✓ ${appDir} (${mb(du(appDir))})`);
  } else {
    if (!existsSync(appDir)) fail(`--pack-existing: app bundle not found at ${appDir}`);
    console.log(`▶ Packaging existing ${appDir} (${version}, ${archCfg.arch})`);
  }

  const assets = desktopAssetFilenames(version, archCfg.arch);

  if (opts.zip) {
    const zipPath = join(outDir, assets.zip);
    rmSync(zipPath, { force: true });
    // `ditto -c -k --sequesterRsrc --keepParent` preserves symlinks, code
    // signatures, extended attributes, and stapled notarization tickets.
    run(root, 'ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appDir, zipPath]);
    console.log(`✓ ${zipPath} (${mb(statSync(zipPath).size)})`);
  }

  if (opts.dmg) {
    const dmgPath = join(outDir, assets.dmg);
    const dmgStaging = join(workDir, 'dmg-staging');
    rmSync(dmgStaging, { recursive: true, force: true });
    rmSync(dmgPath, { force: true });
    mkdirSync(dmgStaging, { recursive: true });
    try {
      run(root, 'ditto', [appDir, join(dmgStaging, 'Botmux.app')]);
      symlinkSync('/Applications', join(dmgStaging, 'Applications'));
      createDmgWithRetry(buildDmgRetryOptions({ root, dmgPath, stagingDir: dmgStaging }));
    } catch (error) {
      rmSync(dmgStaging, { recursive: true, force: true });
      fail(error?.message ?? String(error));
    }
    rmSync(dmgStaging, { recursive: true, force: true });
    console.log(`✓ ${dmgPath} (${mb(statSync(dmgPath).size)})`);
  }

  if (opts.install) {
    const target = '/Applications/Botmux.app';
    // Quit a running copy (Electron or native) so the bundle can be replaced; the
    // fleet itself keeps running — only the shell exits.
    spawnSync('osascript', ['-e', 'tell application id "com.botmux.desktop" to quit'], { stdio: 'ignore' });
    spawnSync('sleep', ['1']);
    rmSync(target, { recursive: true, force: true });
    run(root, 'ditto', [appDir, target]);
    spawnSync('xattr', ['-dr', 'com.apple.quarantine', target], { stdio: 'ignore' });
    console.log(`✓ installed ${target}`);
    if (!opts.noOpen) run(root, 'open', [target]);
  }
}

function assertMachoArch(root, binaryPath, expectedArch, label) {
  const res = spawnSync('lipo', ['-archs', binaryPath], { cwd: root, encoding: 'utf-8' });
  if (res.status !== 0) fail(`lipo -archs failed on ${label} (${binaryPath}): ${res.stderr || res.stdout}`);
  const actual = res.stdout.trim();
  if (actual !== expectedArch) {
    fail(`${label} ${binaryPath} has Mach-O arch "${actual}", expected "${expectedArch}"`);
  }
}

function verifyEmbeddedCliSignature(cliPath, expectedIdentifier, signIdentity) {
  const details = spawnSync('codesign', ['-dv', '--verbose=4', cliPath], { encoding: 'utf-8' });
  const text = `${details.stdout ?? ''}\n${details.stderr ?? ''}`;
  if (details.status !== 0) fail(`codesign -dv failed on embedded CLI ${cliPath}: ${text}`);
  const identifier = text.match(/^Identifier=(.+)$/m)?.[1]?.trim() ?? '';
  if (identifier !== expectedIdentifier) {
    fail(`embedded CLI has Identifier="${identifier}", expected "${expectedIdentifier}"`);
  }
  if (signIdentity !== '-') {
    const team = text.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim() ?? '';
    const authority = text.match(/^Authority=(.+)$/m)?.[1]?.trim() ?? '';
    if (!team || team === 'not set') fail(`embedded CLI has no stable TeamIdentifier`);
    if (!authority.startsWith('Developer ID Application:')) {
      fail(`embedded CLI is not signed with a Developer ID Application certificate (got "${authority}")`);
    }
    const req = spawnSync('codesign', ['-dr', '-', cliPath], { encoding: 'utf-8' });
    const reqText = `${req.stdout ?? ''}\n${req.stderr ?? ''}`;
    if (req.status !== 0 || reqText.includes('cdhash')) {
      fail(`embedded CLI designated requirement is invalid or still uses cdhash: ${reqText}`);
    }
  }
}

function verifyOuterAppSignature(appDir, expectedIdentifier, signIdentity) {
  const details = spawnSync('codesign', ['-dv', '--verbose=4', appDir], { encoding: 'utf-8' });
  const text = `${details.stdout ?? ''}\n${details.stderr ?? ''}`;
  if (details.status !== 0) fail(`codesign -dv failed on ${appDir}: ${text}`);
  const identifier = text.match(/^Identifier=(.+)$/m)?.[1]?.trim() ?? '';
  if (identifier !== expectedIdentifier) {
    fail(`Botmux.app has Identifier="${identifier}", expected "${expectedIdentifier}"`);
  }
  if (signIdentity !== '-') {
    const authority = text.match(/^Authority=(.+)$/m)?.[1]?.trim() ?? '';
    if (!authority.startsWith('Developer ID Application:')) {
      fail(`Botmux.app is not signed with a Developer ID Application certificate (got "${authority}")`);
    }
  }
}

function resolveVersion(root) {
  const fromEnv = process.env.BOTMUX_DESKTOP_VERSION;
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')).version;
  let version = fromEnv || (pkg && pkg !== '0.0.0' ? pkg : '');
  if (!version) {
    const tag = spawnSync('git', ['describe', '--tags', '--abbrev=0'], { cwd: root, encoding: 'utf-8' });
    version = tag.status === 0 ? tag.stdout.trim().replace(/^v/, '') : '';
  }
  return /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version) ? version : '0.0.1-local';
}

function buildIcns(root, workDir, png, out) {
  const iconset = join(workDir, 'icon.iconset');
  rmSync(iconset, { recursive: true, force: true });
  mkdirSync(iconset, { recursive: true });
  for (const size of [16, 32, 128, 256, 512]) {
    run(root, 'sips', ['-z', String(size), String(size), png, '--out', join(iconset, `icon_${size}x${size}.png`)], { quiet: true });
    run(root, 'sips', ['-z', String(size * 2), String(size * 2), png, '--out', join(iconset, `icon_${size}x${size}@2x.png`)], { quiet: true });
  }
  run(root, 'iconutil', ['-c', 'icns', iconset, '-o', out]);
  rmSync(iconset, { recursive: true, force: true });
}

function du(path) {
  const out = spawnSync('du', ['-sk', path], { encoding: 'utf-8' });
  return Number(out.stdout.split(/\s+/)[0]) * 1024;
}

function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Shared macOS runners occasionally fail `hdiutil create` with
// "hdiutil: create failed - Resource busy" while a previous image/mount is still
// being released or Spotlight scans the staging directory. The contention is
// transient; retry only that exact signature and let every other error fail at
// once. See issue #4506 (arm64 and x64 DMG builds both hit it in CI).
export const DMG_CREATE_MAX_ATTEMPTS = 3;
export const DMG_CREATE_RETRY_DELAY_MS = [2_000, 5_000];
export const DMG_VOLUME_NAME = 'Botmux';

export function isTransientHdiutilBusy(output) {
  return /resource busy/i.test(String(output ?? ''));
}

/**
 * Create a DMG with bounded retries for transient hdiutil contention.
 * Side-effecting pieces are injected so the policy is unit-tested without
 * macOS or real processes.
 *
 * @param {object} options
 * @param {string} options.dmgPath Destination DMG path (owned by this job).
 * @param {string} options.stagingDir Folder passed to `hdiutil create -srcfolder`.
 * @param {string} [options.volumeName] hdiutil volume name (default "Botmux").
 * @param {number} [options.maxAttempts] Total attempts (default 3).
 * @param {number[]} [options.retryDelayMs] Delay before each retry (ms).
 * @param {(args: string[]) => {status: number|null, stdout?: string, stderr?: string}} options.runHdiutilCreate
 * @param {() => void} [options.cleanupBetweenRetries] Scoped cleanup of this job's
 *  stale mount/target DMG only.
 * @param {(ms: number) => void} [options.sleep]
 * @param {(message: string) => void} [options.log]
 * @returns {{ ok: true, attempts: number }}
 * @throws {Error} On a non-retryable failure or persistent Resource busy.
 */
export function createDmgWithRetry(options) {
  const {
    dmgPath,
    stagingDir,
    volumeName = 'Botmux',
    maxAttempts = DMG_CREATE_MAX_ATTEMPTS,
    retryDelayMs = DMG_CREATE_RETRY_DELAY_MS,
    runHdiutilCreate,
    cleanupBetweenRetries,
    sleep,
    log = () => {},
  } = options;
  const args = [
    'create', '-volname', volumeName, '-srcfolder', stagingDir,
    '-ov', '-format', 'UDZO', dmgPath,
  ];
  let lastOutput = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const result = runHdiutilCreate(args) ?? {};
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
    if (result.status === 0) {
      return { ok: true, attempts: attempt };
    }
    lastOutput = output || `hdiutil exited with status ${result.status ?? 'unknown'}`;
    const busy = isTransientHdiutilBusy(lastOutput);
    if (!busy || attempt === maxAttempts) {
      const reason = busy
        ? `transient hdiutil "Resource busy" persisted after ${attempt} attempt(s)`
        : 'hdiutil create failed with a non-retryable error';
      const error = new Error(`${reason}: ${lastOutput.trim().slice(-800)}`);
      error.transientBusy = busy;
      error.attempts = attempt;
      throw error;
    }
    const delayMs = retryDelayMs[Math.min(attempt - 1, retryDelayMs.length - 1)] ?? 0;
    log(`⚠ hdiutil DMG create hit transient "Resource busy" (attempt ${attempt}/${maxAttempts}); cleaning up and retrying after ${delayMs}ms`);
    try {
      cleanupBetweenRetries?.();
    } catch (cleanupError) {
      log(`⚠ DMG retry cleanup failed (continuing): ${cleanupError?.message ?? cleanupError}`);
    }
    sleep?.(delayMs);
  }
  throw new Error('createDmgWithRetry: unreachable');
}

// Ownership-scoped retry cleanup.
//
// A fixed `hdiutil detach /Volumes/Botmux -force` cannot prove the mount
// belongs to this build: the volume name is shared, a concurrent checkout or
// another build can mount the same name, and a user may already have the
// shipped DMG mounted. A timing-based "new since snapshot" diff has the same
// hole (a mount appearing inside the window is not necessarily ours) and fails
// open when the snapshot listing errors.
//
// The deterministic ownership proof is the backing image path from
// `hdiutil info -plist`: every hdiutil invocation for this build gets a
// private TMPDIR under the build's work directory, so the temporary images
// hdiutil creates for `create -srcfolder` are attributed to this build by
// path prefix. We detach only mount points whose image is under that private
// directory (or is the target DMG itself) and whose mount name matches the
// requested volume family. Anything we cannot attribute is left alone; if
// `hdiutil info` fails or yields no usable listing we detach nothing and
// still retry with backoff after removing our own target DMG. Attribution is
// recomputed on every cleanup, so a detach that failed on one attempt is
// selected and retried on the next attempt instead of being reclassified.
export function parseHdiutilInfoPlist(plistText) {
  const text = String(plistText ?? '');
  const unescapeXml = (value) =>
    value
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  const images = [];
  const imagePathRe = /<key>image-path<\/key>\s*<string>([^<]*)<\/string>/g;
  const anchors = [...text.matchAll(imagePathRe)];
  for (let i = 0; i < anchors.length; i += 1) {
    const blockStart = anchors[i].index + anchors[i][0].length;
    const blockEnd = i + 1 < anchors.length ? anchors[i + 1].index : text.length;
    const block = text.slice(blockStart, blockEnd);
    const mountPoints = [...block.matchAll(/<key>mount-point<\/key>\s*<string>([^<]*)<\/string>/g)]
      .map((match) => unescapeXml(match[1]));
    images.push({ imagePath: unescapeXml(anchors[i][1]), mountPoints });
  }
  return images;
}

function escapeRegExpLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isDmgVolumeMountPoint(mountPoint, volumeName = DMG_VOLUME_NAME) {
  const base = `/Volumes/${volumeName}`;
  if (mountPoint === base) return true;
  // macOS suffixes a colliding mount name with " 1", " 2", ...
  return new RegExp(`^${escapeRegExpLiteral(base)} \\d+$`).test(mountPoint);
}

export function isOwnedHdiImage(imagePath, ownedPrefixes) {
  const path = String(imagePath ?? '');
  return ownedPrefixes.some((prefix) => {
    if (!prefix) return false;
    const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    return path === base || path.startsWith(`${base}/`);
  });
}

/**
 * Build the production injected dependencies for createDmgWithRetry.
 * Extracted as an exported factory so the real spawn/log/cleanup wiring and
 * the mount-ownership boundary are behavior-tested with an injectable spawn
 * layer (tests never depend on the host having hdiutil) and without running
 * main() or needing macOS.
 *
 * @param {object} options
 * @param {string} options.root Repo root used as cwd for hdiutil create.
 * @param {string} options.dmgPath Target DMG owned by this job.
 * @param {string} options.stagingDir Folder passed to `hdiutil create -srcfolder`.
 * @param {string} [options.volumeName] Requested volume name (default Botmux).
 * @param {Function} [options.spawnSyncImpl] Injectable spawnSync for tests.
 */
export function buildDmgRetryOptions({
  root,
  dmgPath,
  stagingDir,
  volumeName = DMG_VOLUME_NAME,
  spawnSyncImpl = spawnSync,
}) {
  // Private temp root for this build's hdiutil intermediate images; ownership
  // of a mounted image is proven by its image-path living under this dir.
  const hdiutilTmpDir = join(dirname(stagingDir), 'hdiutil-tmp');
  mkdirSync(hdiutilTmpDir, { recursive: true });
  const hdiutilEnv = { ...process.env, TMPDIR: hdiutilTmpDir };
  const log = (message) => console.log(message);

  const runHdiutil = (args, options = {}) =>
    spawnSyncImpl('hdiutil', args, { encoding: 'utf-8', env: hdiutilEnv, ...options });

  const detachOwnedMounts = () => {
    const info = runHdiutil(['info', '-plist']);
    if (info.status !== 0 || !info.stdout) {
      // Fail closed: without a trustworthy device/image listing we detach
      // nothing. Our own target DMG is still removed by the caller and the
      // retry backoff gives transient contention time to clear.
      log('⚠ DMG retry cleanup: hdiutil info listing unavailable; skipping mount detach');
      return;
    }
    const images = parseHdiutilInfoPlist(info.stdout);
    const ownedMounts = images
      .filter((image) => isOwnedHdiImage(image.imagePath, [hdiutilTmpDir, dmgPath]))
      .flatMap((image) => image.mountPoints)
      .filter((mountPoint) => Boolean(mountPoint) && isDmgVolumeMountPoint(mountPoint, volumeName));
    for (const mountPoint of ownedMounts) {
      const detached = runHdiutil(['detach', mountPoint, '-force'], { stdio: 'ignore' });
      if (detached.status !== 0) {
        // The mount stays attributed to this build (its image path is
        // unchanged), so the next retry's cleanup selects and retries it.
        log(`⚠ DMG retry cleanup: detach ${mountPoint} failed (status ${detached.status ?? 'unknown'}); will retry on the next attempt`);
      }
    }
  };

  return {
    dmgPath,
    stagingDir,
    volumeName,
    runHdiutilCreate: (args) => {
      const result = runHdiutil(args, { cwd: root });
      // Forward hdiutil's own progress/error output so it stays in the CI log.
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error };
    },
    cleanupBetweenRetries: () => {
      try {
        detachOwnedMounts();
      } catch (cleanupError) {
        log(`⚠ DMG retry cleanup failed (continuing): ${cleanupError?.message ?? cleanupError}`);
      }
      // The target DMG is always owned by this job; remove a partial image so
      // the next attempt starts clean (hdiutil -ov would overwrite anyway).
      rmSync(dmgPath, { force: true });
    },
    sleep: (ms) => spawnSyncImpl('sleep', [String(Math.max(1, Math.round(ms / 1000)))], { stdio: 'ignore' }),
    // Surface each retry in the CI log so the bounded retry is observable
    // when the transient contention actually fires on a macOS runner.
    log,
  };
}

function run(root, cmd, argv, opts = {}) {
  const result = spawnSync(cmd, argv, {
    cwd: root,
    stdio: opts.quiet ? ['ignore', 'ignore', 'inherit'] : 'inherit',
    env: opts.env ?? process.env,
  });
  if (result.status !== 0) fail(`${cmd} ${argv.join(' ')} exited with ${result.status ?? result.signal}`);
}

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
