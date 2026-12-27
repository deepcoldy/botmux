import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { evaluateExpression } from '../helpers/github-expression.js';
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

  it('builds the desktop job with the native Swift pipeline and reuses signed darwin CLI binaries', () => {
    const runnerExpression = String(desktop['runs-on']).replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1');
    const runnerFor = (input: string) => evaluateExpression(runnerExpression, { inputs: { macos_runner: input } });
    expect(runnerFor('')).toBe('macos-15');
    expect(runnerFor('macos-15')).toBe('macos-15');
    expect(runnerFor('macos-26')).toBe('macos-26');
    expect(runnerFor('self-hosted')).toBe('macos-15');
    expect(desktop.environment).toBe('macos-signing');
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

    // R2 security fix (review P1): the manual-refresh path must build the CLI
    // from the pinned tag source instead of trusting mutable Release assets as
    // the Developer ID signing input. The prepare script compiles both arches and
    // never downloads/reuses Release attachments or their checksum files.
    expect(prepareScript).toContain('build-bun-binary.mjs');
    expect(prepareScript).toContain('--target "bun-darwin-$arch"');
    expect(prepareScript).toContain('for arch in arm64 x64');
    expect(prepareScript).toContain('lipo -archs');
    expect(prepareScript).not.toContain('gh release download');
    expect(prepareScript).not.toContain('shasum -a 256 -c');
    // The workflow invokes the source-build script and fail-closes on tags that
    // predate the native pipeline (review P2: the missing script used to 127).
    expect(desktopRuns).toContain('scripts/prepare-macos-desktop-binaries.sh dist-bin');
    expect(desktopRuns).toContain('scripts/release-native-macos-desktop.sh');
    expect(desktopRuns).toContain('predates the native Swift desktop pipeline');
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

describe('build-darwin-binaries composite — Bash-safe cross compilation', () => {
  const action = parseYaml(readFileSync(resolve(ROOT, '.github/actions/build-darwin-binaries/action.yml'), 'utf8')) as {
    runs: { steps: Array<{ name?: string; run?: string }> };
  };
  const compile = action.runs.steps.find((candidate) => candidate.name === 'Compile both darwin binaries');

  // 源码结构护栏(K2)：Linux Vitest 使用 Bash 5，旧的空数组写法在这里照样绿；
  // macOS Bash 3.2 + nounset 才会失败。双宿主行为测试另钉参数，这里只拒绝已
  // 实测有兼容性缺陷的空数组形态，避免 CI 无 macOS Bash 3.2 时回归静默存活。
  it('avoids the nounset-empty-array form in both release compile entrypoints', () => {
    const prepare = readFileSync(resolve(ROOT, 'scripts/prepare-macos-desktop-binaries.sh'), 'utf8');
    for (const source of [compile?.run ?? '', prepare]) {
      expect(source).not.toContain('compile_mode=()');
      expect(source).not.toContain('"${compile_mode[@]}"');
    }
  });

  it.each([
    { hostArch: 'arm64' as const, crossArch: 'x64' as const },
    { hostArch: 'x64' as const, crossArch: 'arm64' as const },
  ])('passes --no-aot only to the cross target from a $hostArch host', ({ hostArch, crossArch }) => {
    expect(compile?.run).toBeDefined();
    const root = mkdtempSync(join(tmpdir(), 'darwin-composite-compile-'));
    try {
      const bin = join(root, 'bin');
      const log = join(root, 'compile.log');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'node'), `#!/bin/sh\nprintf '%s\\n' '${hostArch}'\n`, { mode: 0o755 });
      writeFileSync(join(bin, 'bun'), `#!/bin/sh
printf '%s\\n' "$*" >> "$BUN_COMPILE_LOG"
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = --out ]; then out="$arg"; fi
  prev="$arg"
done
if [ -n "$out" ]; then mkdir -p "$(dirname "$out")"; printf 'binary\\n' > "$out"; fi
`, { mode: 0o755 });
      execFileSync('bash', ['-euc', compile!.run!], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          BUN_COMPILE_LOG: log,
        },
        encoding: 'utf8',
      });
      const commands = readFileSync(log, 'utf8').trim().split('\n');
      expect(commands).toHaveLength(2);
      const nativeCompile = commands.find((line) => line.includes(`--target bun-darwin-${hostArch} `));
      const crossCompile = commands.find((line) => line.includes(`--target bun-darwin-${crossArch} `));
      expect(nativeCompile).toBeDefined();
      expect(crossCompile).toBeDefined();
      expect(nativeCompile!).not.toMatch(/(?:^|\s)--no-aot(?:\s|$)/);
      expect(crossCompile!).toMatch(/(?:^|\s)--no-aot(?:\s|$)/);
      expect(existsSync(join(root, 'dist-bin', `botmux-darwin-${hostArch}`))).toBe(true);
      expect(existsSync(join(root, 'dist-bin', `botmux-darwin-${crossArch}`))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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

// 源码结构护栏(K3)：三个 Swift 修复（启动顺序、覆盖下载原子性、探针有界、file host
// 边界）在 Linux 评审机无法编译或运行 WKWebView，macOS CI 只编译打包、没有行为用例；
// 这里钉住 R2 修复的关键结构与顺序，防止回退到复审指出的确定性缺陷。
describe('R2 review fixes — native Swift structural guards', () => {
  const swiftSource = (name: string) =>
    readFileSync(resolve(ROOT, 'src/desktop/native/Sources', name), 'utf-8');

  it('starts the HostProcess serial queue before flushing queued bridge calls', () => {
    const mainSwift = swiftSource('main.swift');
    const startIdx = mainSwift.indexOf('host.start()');
    const attachIdx = mainSwift.indexOf('self.windowController?.attach(host: host)');
    expect(startIdx).toBeGreaterThan(-1);
    expect(attachIdx).toBeGreaterThan(-1);
    expect(startIdx).toBeLessThan(attachIdx);
  });

  it('downloads to a unique temp file and atomically replaces via POSIX rename on finish', () => {
    const windowSwift = swiftSource('MainWindowController.swift');
    expect(windowSwift).toContain('struct DownloadTarget');
    expect(windowSwift).toContain('completionHandler(tempURL)');
    // R4 P2: FileManager.moveItem does not overwrite an existing destination
    // (it errors on a same-name dst), so the confirmed-replace path must call
    // Darwin rename(2) directly on the same-directory temp — the same primitive
    // the Node renameSync contract test exercises.
    expect(windowSwift).toContain('import Darwin');
    expect(windowSwift).toContain('rename(target.tempURL.path, target.finalURL.path)');
    // The finish swap must neither remove-first nor use the non-overwriting moveItem.
    expect(windowSwift).not.toContain('removeItem(at: target.finalURL)');
    expect(windowSwift).not.toContain('moveItem(at: target.tempURL, to: target.finalURL)');
    expect(windowSwift).not.toContain('removeItem(at: destination)');
  });

  it('bounds the version probe with SIGTERM to SIGKILL escalation and a reader group', () => {
    const installerSwift = swiftSource('RuntimeInstaller.swift');
    expect(installerSwift).toContain('readDataToEndOfFile()');
    expect(installerSwift).toContain('DispatchGroup()');
    expect(installerSwift).toContain('proc.terminate()');
    expect(installerSwift).toContain('kill(pid, SIGKILL)');
    expect(installerSwift).toContain('timeout + grace');
  });

  it('rejects remote file:// hosts in the status-page boundary', () => {
    const windowSwift = swiftSource('MainWindowController.swift');
    expect(windowSwift).toContain('host != "localhost"');
  });
});

// 真实脚本控制流测试（Kimi R2 P2-1）：纯文本断言抓不到 `lipo -archs` 对 x64
// 输出 x86_64 而脚本拿循环键 x64 直接比较的回归。用 stub bun/lipo 在临时目录
// 执行真实的 prepare 脚本，覆盖架构映射与 fail-closed 拒绝。
describe('prepare-macos-desktop-binaries.sh — control flow with stub toolchain', () => {
  const scriptPath = resolve(ROOT, 'scripts/prepare-macos-desktop-binaries.sh');

  function harness(lipoMode: 'correct' | 'always-arm64', hostArch: 'arm64' | 'x64' = 'arm64') {
    const root = mkdtempSync(join(tmpdir(), 'pr4332-prepare-'));
    const bin = join(root, 'bin');
    const dist = join(root, 'dist-bin');
    const compileLog = join(root, 'compile.log');
    mkdirSync(bin, { recursive: true });
    mkdirSync(dist, { recursive: true });

    // Stub bun: `bun run build` is a no-op; the compile invocation gets
    // `--out <path>` and we create an empty executable at that path.
    const bunStub = join(bin, 'bun');
    writeFileSync(bunStub, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'if [ "${1:-}" = "run" ]; then exit 0; fi',
      'printf \'%s\\n\' "$*" >> "$BUN_COMPILE_LOG"',
      'prev=""',
      'for a in "$@"; do',
      '  if [ "$prev" = "--out" ]; then mkdir -p "$(dirname "$a")"; : > "$a"; chmod +x "$a"; fi',
      '  prev="$a"',
      'done',
      'exit 0',
    ].join('\n'));
    chmodSync(bunStub, 0o755);

    // Stub only the host-arch query; the real script uses the same Node probe
    // as the normal tag-push builder to decide which target is cross-compiled.
    const nodeStub = join(bin, 'node');
    writeFileSync(nodeStub, `#!/usr/bin/env bash\nprintf '%s\\n' '${hostArch}'\n`);
    chmodSync(nodeStub, 0o755);

    // Stub lipo: report the Mach-O arch the real tool would print for the
    // output path (x64 asset -> x86_64), or force arm64 to trigger the gate.
    const lipoStub = join(bin, 'lipo');
    const report = lipoMode === 'correct'
      ? 'case "$base" in *x64*) echo x86_64 ;; *arm64*) echo arm64 ;; *) echo unknown ;; esac'
      : 'echo arm64';
    writeFileSync(lipoStub, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'out=""',
      'for a in "$@"; do case "$a" in -archs) ;; *) out="$a" ;; esac; done',
      'base="$(basename "$out")"',
      report,
    ].join('\n'));
    chmodSync(lipoStub, 0o755);

    return { root, bin, dist, compileLog };
  }

  function runPrepare(h: ReturnType<typeof harness>) {
    return execFileSync('bash', [scriptPath, h.dist], {
      env: {
        ...process.env,
        PATH: `${h.bin}${process.env.PATH ? `:${process.env.PATH}` : ''}`,
        BUN_COMPILE_LOG: h.compileLog,
      },
      encoding: 'utf-8',
    });
  }

  it('maps loop arch x64 to the lipo Mach-O arch x86_64 and builds both', () => {
    const h = harness('correct');
    try {
      const out = runPrepare(h);
      expect(out).toContain('botmux-darwin-arm64 (arm64)');
      expect(out).toContain('botmux-darwin-x64 (x86_64)');
      expect(existsSync(join(h.dist, 'botmux-darwin-arm64'))).toBe(true);
      expect(existsSync(join(h.dist, 'botmux-darwin-x64'))).toBe(true);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it.each([
    { hostArch: 'arm64' as const, crossArch: 'x64' as const },
    { hostArch: 'x64' as const, crossArch: 'arm64' as const },
  ])('passes --no-aot only to the cross target on a $hostArch host', ({ hostArch, crossArch }) => {
    const h = harness('correct', hostArch);
    try {
      runPrepare(h);
      const commands = readFileSync(h.compileLog, 'utf8').trim().split('\n');
      expect(commands).toHaveLength(2);
      const nativeCompile = commands.find((line) => line.includes(`--target bun-darwin-${hostArch} `));
      const crossCompile = commands.find((line) => line.includes(`--target bun-darwin-${crossArch} `));
      expect(nativeCompile).toBeDefined();
      expect(crossCompile).toBeDefined();
      expect(nativeCompile!).not.toMatch(/(?:^|\s)--no-aot(?:\s|$)/);
      expect(crossCompile!).toMatch(/(?:^|\s)--no-aot(?:\s|$)/);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it('fails closed when lipo reports an unexpected arch for x64', () => {
    const h = harness('always-arm64');
    try {
      let status = 0;
      let stderr = '';
      try {
        runPrepare(h);
      } catch (e) {
        status = (e as { status?: number }).status ?? 1;
        stderr = String((e as { stderr?: Buffer | string }).stderr ?? '');
      }
      expect(status).not.toBe(0);
      expect(stderr).toContain('REFUSING');
      expect(stderr).toContain('expected "x86_64"');
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it('atomic rename swaps bytes and a failed rename leaves destination and source intact', () => {
    // The Swift downloadDidFinish relies on FileManager.moveItem == POSIX
    // rename(2) within one directory. Pin the contract the fix depends on:
    // a successful rename atomically replaces; a failing rename (file onto a
    // directory -> EISDIR) leaves the destination untouched — the property
    // the remove-first sequence violated.
    const dir = mkdtempSync(join(tmpdir(), 'pr4332-rename-'));
    try {
      const final = join(dir, 'report.pdf');
      const temp = join(dir, '.botmux-download-x-report.pdf');
      writeFileSync(final, 'OLD-BYTES');
      writeFileSync(temp, 'NEW-BYTES');
      renameSync(temp, final);
      expect(readFileSync(final, 'utf-8')).toBe('NEW-BYTES');
      expect(existsSync(temp)).toBe(false);

      const dirDest = join(dir, 'target-dir');
      mkdirSync(dirDest);
      const temp2 = join(dir, 'temp2');
      writeFileSync(temp2, 'NEW2');
      expect(() => renameSync(temp2, dirDest)).toThrow();
      expect(existsSync(dirDest)).toBe(true);
      expect(existsSync(temp2)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
