import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  buildAppCodesignArgs,
  buildInnerCliCodesignArgs,
  DEFAULT_CLI_CODESIGN_IDENTIFIER,
  DESKTOP_BUNDLE_IDENTIFIER,
  desktopAssetFilenames,
  MINIMUM_MACOS_VERSION,
  parseBuildArgs,
  renderInfoPlist,
  resolveArchConfig,
} from '../../scripts/build-native-desktop.mjs';
import { shellAssetName } from '../../src/desktop/host/update-policy.js';

const ROOT = resolve(import.meta.dirname, '../..');

describe('build-native-desktop.mjs — dual-arch & signing contract', () => {
  it('supports arm64 and x64 with macOS 13.0 deployment target matching SMAppService', () => {
    const arm64 = resolveArchConfig('arm64');
    const x64 = resolveArchConfig('x64');
    expect(arm64).toEqual({
      arch: 'arm64',
      bunTarget: 'bun-darwin-arm64',
      swiftTarget: 'arm64-apple-macos13.0',
      machoArch: 'arm64',
      plistArch: 'arm64',
    });
    expect(x64).toEqual({
      arch: 'x64',
      bunTarget: 'bun-darwin-x64',
      swiftTarget: 'x86_64-apple-macos13.0',
      machoArch: 'x86_64',
      plistArch: 'x86_64',
    });
    expect(() => resolveArchConfig('universal')).toThrow(/Unsupported --arch/);
    expect(MINIMUM_MACOS_VERSION).toBe('13.0');
  });

  it('parses --arch, --binary, --out-dir, --keychain, --dmg, --zip, and --pack-existing', () => {
    const opts = parseBuildArgs([
      '--arch', 'x64',
      '--binary', 'dist-bin/botmux-darwin-x64',
      '--out-dir', 'dist/native-desktop',
      '--keychain', '/tmp/test.keychain-db',
      '--dmg',
      '--zip',
      '--pack-existing',
    ], {});
    expect(opts).toMatchObject({
      arch: 'x64',
      binary: 'dist-bin/botmux-darwin-x64',
      outDir: 'dist/native-desktop',
      keychain: '/tmp/test.keychain-db',
      dmg: true,
      zip: true,
      packExisting: true,
    });
    expect(() => parseBuildArgs(['--arch'])).toThrow(/--arch/);
    expect(() => parseBuildArgs(['--binary'])).toThrow(/--binary/);
    expect(() => parseBuildArgs(['--bogus'])).toThrow(/Unknown argument/);
  });

  it('emits DMG/ZIP filenames that agree with update-policy shellAssetName per arch', () => {
    for (const arch of ['arm64', 'x64'] as const) {
      const assets = desktopAssetFilenames('3.61.0', arch);
      expect(assets.dmg).toBe(shellAssetName('3.61.0', arch));
      expect(assets.zip).toBe(`Botmux-3.61.0-mac-${arch}.zip`);
    }
  });

  it('renders Info.plist with matching arch priority, LSMinimumSystemVersion 13.0, and zh/en localizations', () => {
    for (const arch of ['arm64', 'x64'] as const) {
      const cfg = resolveArchConfig(arch);
      const plist = renderInfoPlist('3.61.0-rc.1', cfg);
      expect(plist).toContain(`<key>CFBundleIdentifier</key><string>${DESKTOP_BUNDLE_IDENTIFIER}</string>`);
      expect(plist).toContain('<key>CFBundleShortVersionString</key><string>3.61.0</string>');
      expect(plist).toContain('<key>CFBundleVersion</key><string>3.61.0-rc.1</string>');
      expect(plist).toContain('<key>LSMinimumSystemVersion</key><string>13.0</string>');
      expect(plist).toContain(`<key>LSArchitecturePriority</key><array><string>${cfg.plistArch}</string></array>`);
      expect(plist).toContain('<key>CFBundleLocalizations</key>');
      expect(plist).toContain('<string>zh_CN</string>');
      expect(plist).toContain('<string>en</string>');
    }
  });

  it('signs embedded CLI with --identifier com.botmux.cli and signs outer .app WITHOUT --deep', () => {
    const cliArgs = buildInnerCliCodesignArgs({
      binaryPath: '/tmp/Botmux.app/Contents/Resources/bin/botmux',
      signIdentity: 'DEADBEAF',
      entitlementsPath: '/repo/build/entitlements.mac.plist',
      keychain: '/tmp/kc.keychain-db',
    });
    expect(cliArgs).toContain('--identifier');
    expect(cliArgs[cliArgs.indexOf('--identifier') + 1]).toBe(DEFAULT_CLI_CODESIGN_IDENTIFIER);
    expect(cliArgs).toContain('--options');
    expect(cliArgs[cliArgs.indexOf('--options') + 1]).toBe('runtime');
    expect(cliArgs).toContain('--timestamp');
    expect(cliArgs).toContain('--keychain');
    expect(cliArgs).toContain('--entitlements');

    const adhocCliArgs = buildInnerCliCodesignArgs({
      binaryPath: '/tmp/Botmux.app/Contents/Resources/bin/botmux',
      signIdentity: '-',
      entitlementsPath: '/repo/build/entitlements.mac.plist',
    });
    expect(adhocCliArgs).toContain('--identifier');
    expect(adhocCliArgs).not.toContain('--options');
    expect(adhocCliArgs).not.toContain('--timestamp');

    // Outer bundle MUST NOT use --deep, which would clobber the embedded CLI's
    // com.botmux.cli identifier and disable-library-validation entitlement.
    const appArgs = buildAppCodesignArgs({
      appDir: '/tmp/Botmux.app',
      signIdentity: 'DEADBEAF',
      keychain: '/tmp/kc.keychain-db',
    });
    expect(appArgs).not.toContain('--deep');
    expect(appArgs).toContain('--options');
    expect(appArgs).toContain('--timestamp');
    expect(appArgs).toContain('--keychain');
  });
});

describe('release.yml — native Swift desktop build, signing, notarization, and release attachment', () => {
  const releaseYml = readFileSync(resolve(ROOT, '.github/workflows/release.yml'), 'utf-8');
  const doc = parseYaml(releaseYml) as {
    jobs: Record<string, {
      if?: string;
      needs?: string | string[];
      'runs-on'?: string;
      environment?: string;
      steps?: Array<{ name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> }>;
    }>;
  };
  const desktop = doc.jobs.desktop;
  const desktopRuns = (desktop.steps ?? []).map(s => s.run ?? '').join('\n');
  const releaseScript = readFileSync(resolve(ROOT, 'scripts/release-native-macos-desktop.sh'), 'utf-8');
  const prepareScript = readFileSync(resolve(ROOT, 'scripts/prepare-macos-desktop-binaries.sh'), 'utf-8');

  it('replaces electron-builder in the desktop job and reuses signed darwin CLI binaries', () => {
    expect(desktop['runs-on']).toBe('macos-15');
    expect(desktop.environment).toBe('macos-signing');
    expect(desktopRuns).not.toContain('electron-builder');
    expect(desktopRuns).not.toContain('desktop:bundle');
    expect(desktopRuns).not.toContain('desktop:runtime');

    const needs = Array.isArray(desktop.needs) ? desktop.needs : [desktop.needs];
    expect(needs).toContain('sign-darwin-binaries');
    expect(desktop.if).toContain('workflow_dispatch');
    expect(desktop.if).toContain("needs.sign-darwin-binaries.result == 'success'");

    const downloadStep = (desktop.steps ?? []).find(s => (s.uses ?? '').includes('download-artifact'));
    expect(downloadStep?.with?.name).toBe('bun-binaries-darwin');
    expect(desktopRuns).toContain('scripts/prepare-macos-desktop-binaries.sh');
    expect(desktopRuns).toContain('scripts/release-native-macos-desktop.sh');
  });

  it('registers temporary keychain before import, notarizes, staples, and verifies both arches', () => {
    const registerIdx = releaseScript.indexOf('security list-keychain -d user -s "$KEYCHAIN_PATH"');
    const importIdx = releaseScript.indexOf('security import "$CERT_PATH"');
    expect(registerIdx).toBeGreaterThan(-1);
    expect(importIdx).toBeGreaterThan(registerIdx);
    expect(releaseScript).toContain('security set-key-partition-list');
    expect(releaseScript).toMatch(/list-keychain -d user -s "\$\{ORIGINAL_KEYCHAINS\[@\]\}"/);

    expect(releaseScript).toContain('for arch in arm64 x64');
    expect(releaseScript).toContain('--binary "$DIST_DIR/botmux-darwin-$arch"');
    expect(releaseScript).toContain('xcrun notarytool submit');
    expect(releaseScript).toContain('--wait');
    expect(releaseScript).toContain('xcrun stapler staple');
    expect(releaseScript).toContain('xcrun stapler validate');
    expect(releaseScript).toContain('codesign --verify --deep --strict');
    expect(releaseScript).toContain('spctl --assess --verbose --type exec');
    expect(releaseScript).toContain('spctl --assess --verbose --type open --context context:primary-signature');

    // release.yml verify step enforces the same end-to-end verification + com.botmux.cli identity
    expect(desktopRuns).toContain('codesign --verify --deep --strict');
    expect(desktopRuns).toContain('spctl --assess --verbose --type exec');
    expect(desktopRuns).toContain('xcrun stapler validate');
    expect(desktopRuns).toContain('com.botmux.cli');

    // workflow_dispatch binary reuse script verifies sha256 + codesign before reuse
    expect(prepareScript).toContain('shasum -a 256 -c');
    expect(prepareScript).toContain('codesign --verify --strict');
  });

  it('uploads and verifies arm64 + x64 DMG and ZIP assets in attach/refresh jobs without gating CLI publish', () => {
    const uploadStep = (desktop.steps ?? []).find(s => (s.uses ?? '').includes('upload-artifact'));
    expect(uploadStep?.with?.name).toBe('botmux-macos');
    expect(String(uploadStep?.with?.path)).toContain('dist/native-desktop/Botmux-*.dmg');
    expect(String(uploadStep?.with?.path)).toContain('dist/native-desktop/Botmux-*.zip');

    for (const jobName of ['attach-desktop-assets', 'refresh-desktop-assets'] as const) {
      const runs = (doc.jobs[jobName].steps ?? []).map(s => s.run ?? '').join('\n');
      expect(runs).toContain('for arch in arm64 x64');
      expect(runs).toContain('Botmux-${VERSION}-mac-${arch}.dmg');
      expect(runs).toContain('Botmux-${VERSION}-mac-${arch}.zip');
      expect(runs).toContain('cmp "release-assets/${name}" "downloaded-assets/${name}"');
    }

    // refresh-desktop-assets is transitively downstream of sign-darwin-binaries
    // (which is skipped on workflow_dispatch), so it MUST opt out of implicit success()
    // with !cancelled() and explicitly check needs.desktop.result == 'success'.
    expect(doc.jobs['refresh-desktop-assets'].if).toContain('!cancelled()');
    expect(doc.jobs['refresh-desktop-assets'].if).toContain("needs.desktop.result == 'success'");

    // Core CLI publish path must remain decoupled from desktop packaging/notarization.
    for (const coreJob of ['release', 'binary-subpackages', 'publish-github-release'] as const) {
      const needs = Array.isArray(doc.jobs[coreJob].needs) ? doc.jobs[coreJob].needs : [doc.jobs[coreJob].needs];
      expect(needs).not.toContain('desktop');
    }

    // PR CI darwin leg also compiles and verifies the native Swift shell for both arches.
    const ciYml = readFileSync(resolve(ROOT, '.github/workflows/ci.yml'), 'utf-8');
    expect(ciYml).toContain('bun scripts/build-native-desktop.mjs');
    expect(ciYml).toContain('--binary "dist-bin/botmux-darwin-$arch"');
  });
});

// 非文本断言：把 src/desktop/native/status/index.html 中的脚本作为运行夹具在 VM 中执行，
// 断言状态页对 legacyAutostart 告警与中/英语言切换的真实 DOM 行为，不断言源码文本写法。
describe('native status page behavior (legacyAutostart warning + zh/en i18n)', () => {
  function runStatusPage(opts: {
    language: string;
    loginState: { openAtLogin: boolean; legacyAutostart: boolean; legacyPath: string };
    overview: Record<string, unknown>;
  }) {
    const html = readFileSync(resolve(ROOT, 'src/desktop/native/status/index.html'), 'utf-8');
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    if (!scriptMatch) throw new Error('inline script not found in status/index.html');

    const elements = new Map<string, Record<string, unknown>>();
    for (const id of [
      'dot', 'title', 'lang-toggle', 'meta', 'align', 'update', 'legacy-autostart',
      'launch-error', 'dash', 'start', 'restart', 'takeover', 'apply-update',
      'retry', 'logs', 'open-logs', 'log', 'version', 'login', 'login-label', 'login-text',
    ]) {
      elements.set(id, {
        id,
        hidden: true,
        disabled: false,
        checked: false,
        textContent: '',
        title: '',
        dataset: {},
        scrollTop: 0,
        scrollHeight: 0,
      });
    }

    const setLanguageCalls: string[] = [];
    let currentLang = opts.language;
    const api = {
      getOverview: async () => opts.overview,
      start: async () => ({ code: 0 }),
      restart: async () => ({ code: 0 }),
      takeover: async () => ({ code: 0 }),
      checkUpdate: async () => ({}),
      applyUpdate: async () => ({ ok: true }),
      retryDashboard: async () => true,
      listLogTargets: async () => [],
      tailLogs: async () => ({ text: '' }),
      openLogsDir: async () => '',
      openBotmuxHome: async () => '',
      getLoginItem: async () => opts.loginState,
      setLoginItem: async (enabled: boolean) => ({ ...opts.loginState, openAtLogin: enabled }),
      getLanguage: async () => currentLang,
      setLanguage: async (next: string) => {
        setLanguageCalls.push(next);
        currentLang = next;
        return next;
      },
    };

    const document = {
      documentElement: { lang: 'zh-CN' },
      getElementById: (id: string) => elements.get(id),
    };
    const sandbox: Record<string, unknown> = {
      window: { botmuxDesktop: api },
      document,
      navigator: { language: opts.language === 'zh' ? 'zh-CN' : 'en-US' },
    };
    (sandbox.window as Record<string, unknown>).document = document;
    vm.runInNewContext(scriptMatch[1], sandbox);
    return { elements, setLanguageCalls, document };
  }

  it('displays legacyAutostart warning with path and disable guidance, and switches copy between zh and en', async () => {
    const legacyPath = '/Users/demo/Library/LaunchAgents/com.botmux.daemon.plist';
    const { elements, setLanguageCalls, document } = runStatusPage({
      language: 'zh',
      loginState: { openAtLogin: true, legacyAutostart: true, legacyPath },
      overview: {
        state: { status: 'stopped', runtimeSource: 'bundled', runtimeManaged: true, botCount: 1, onlineDaemonCount: 0 },
        alignment: { kind: 'unknown' },
        update: { current: '3.61.0', available: false, restartPending: false, policy: 'remind' },
      },
    });
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(elements.get('login')?.checked).toBe(true);
    expect(elements.get('legacy-autostart')?.hidden).toBe(false);
    expect(String(elements.get('legacy-autostart')?.textContent)).toContain(legacyPath);
    expect(String(elements.get('legacy-autostart')?.textContent)).toContain('botmux autostart disable');
    expect(elements.get('title')?.textContent).toBe('已停止');
    expect(elements.get('start')?.textContent).toBe('启动 Botmux');
    expect(elements.get('login-text')?.textContent).toBe('开机启动');

    // Toggle to English
    const toggle = elements.get('lang-toggle')?.onclick as (() => void) | undefined;
    toggle?.();
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(setLanguageCalls).toEqual(['en']);
    expect(document.documentElement.lang).toBe('en');
    expect(elements.get('title')?.textContent).toBe('Stopped');
    expect(elements.get('start')?.textContent).toBe('Start Botmux');
    expect(elements.get('login-text')?.textContent).toBe('Launch at Login');
    expect(String(elements.get('legacy-autostart')?.textContent)).toContain('Legacy CLI LaunchAgent detected');
    expect(String(elements.get('legacy-autostart')?.textContent)).toContain('botmux autostart disable');
  });

  it('hides legacyAutostart notice when no legacy LaunchAgent exists', async () => {
    const { elements } = runStatusPage({
      language: 'en',
      loginState: { openAtLogin: false, legacyAutostart: false, legacyPath: '/Users/demo/Library/LaunchAgents/com.botmux.daemon.plist' },
      overview: {
        state: { status: 'not_configured', runtimeSource: 'bundled', runtimeManaged: true, botCount: 0, onlineDaemonCount: 0 },
        alignment: { kind: 'unknown' },
        update: { current: '3.61.0', available: false, restartPending: false, policy: 'remind' },
      },
    });
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(elements.get('legacy-autostart')?.hidden).toBe(true);
    expect(elements.get('title')?.textContent).toBe('No Bot Configured');
    expect(elements.get('start')?.textContent).toBe('Set Up / Add Bot');
  });
});
