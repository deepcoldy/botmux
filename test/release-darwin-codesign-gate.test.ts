import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * botmux 3.18.14's darwin-arm64 binary shipped with an INVALID ad-hoc Mach-O
 * signature. Bun 1.4.0's `bun build --compile` hashed the last partial page
 * zero-padded and left stale signature bytes past the new one (oven-sh/bun#39764,
 * fixed in #39837 → 1.4.1). Every release gate stayed green because the macos-14
 * runner tolerated the bad signature and ran the binary anyway; macOS 27 SIGKILLs
 * it before main(), which is all `botmux upgrade` saw (exit 137).
 *
 * These release guarantees are what this suite keeps from quietly vanishing —
 * the repo has no workflow lint, so a deleted step is first noticed after a tag
 * has already published (see ci-musl-gate.test.ts for the same reasoning):
 *   • release.yml verifies EVERY darwin binary with `codesign --verify --strict`
 *     (the smoke step only executes the host arch; the cross-built one is not run)
 *   • scripts/smoke-bun-binary.mjs checks the signature before anything else on
 *     darwin, so the PR gate and the release gate agree
 *   • stable releases replace the preliminary ad-hoc signature with one Developer
 *     ID designated requirement before npm or GitHub publishes the CLI
 *   • the build Bun is pinned to a version that carries the fix, and every pin in
 *     the repo agrees with package.json's `packageManager`
 *
 * Parsed as text, comments stripped, so prose ABOUT the gate can never satisfy an
 * assertion that the gate exists.
 */

const root = resolve(import.meta.dirname, '..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf-8');

const stripHashComments = (src: string) => src
  .split('\n')
  .map((line) => line.replace(/(^|\s)#.*$/, '$1'))
  .join('\n');
const stripJsComments = (src: string) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((line) => line.replace(/(^|\s)\/\/.*$/, '$1'))
  .join('\n');

const RELEASE = stripHashComments(read('.github/workflows/release.yml'));
const DARWIN_BUILD = stripHashComments(read('.github/actions/build-darwin-binaries/action.yml'));
const CI = stripHashComments(read('.github/workflows/ci.yml'));
const GLIBC_SH = stripHashComments(read('scripts/build-linux-glibc-baseline.sh'));
const SMOKE = stripJsComments(read('scripts/smoke-bun-binary.mjs'));
const BUILD = stripJsComments(read('scripts/build-bun-binary.mjs'));
const STABLE_SIGN = stripHashComments(read('scripts/sign-macos-cli-binaries.sh'));
const EMBED_PLUGIN = stripJsComments(read('scripts/bun-native-embed-plugin.mjs'));
const TERMINAL_SMOKE = stripJsComments(read('src/cli/terminal-smoke.ts'));
const HC_SMOKE = stripJsComments(read('src/cli/hc-smoke.ts'));
const CLI = stripJsComments(read('src/cli.ts'));
const CLI_ENTITLEMENTS = read('build/entitlements.mac.plist');
const STALE_APPROVAL = stripHashComments(read('.github/workflows/cancel-stale-release-approvals.yml'));
const PKG = JSON.parse(read('package.json')) as { packageManager?: string };

/** The step body from its `- name:` line up to the next step. */
function step(yaml: string, name: string): string {
  const start = yaml.indexOf(`- name: ${name}`);
  if (start < 0) return '';
  const rest = yaml.slice(start + 1);
  const next = rest.search(/\n\s*- name: /);
  return rest.slice(0, next < 0 ? undefined : next);
}

const semver = (v: string) => v.split('.').map(Number) as [number, number, number];
const gte = (a: string, b: string) => {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
};

/** First Bun version known to write a valid darwin ad-hoc signature (#39837).
 *  A FLOOR, not the pin: package.json may be ahead (it is — 1.5.0), and this
 *  only has to stay at or below it. Deliberately NOT bumped in lockstep, so the
 *  assertion below keeps testing "the pin carries the fix" instead of restating
 *  whatever the pin currently happens to be.
 *  ⚠️ ONLY for the HOST arch — see the build-bun-binary.mjs suite below: 1.4.1
 *  still writes an invalid signature when cross-compiling darwin-x64, and 1.4.2
 *  through 1.5.0 re-measured identically, so this pin is necessary but NOT sufficient. */
const FIRST_GOOD_BUN = '1.4.1';

describe('release darwin build action — every binary is codesign-verified before it ships', () => {
  const verify = step(DARWIN_BUILD, 'Verify Mach-O signatures on every darwin binary');

  it('has the verification step', () => {
    expect(verify).not.toBe('');
  });

  it('runs codesign --verify --strict (strict is what newer macOS enforces)', () => {
    // Anchored to the start of a line so the EXECUTED command must carry --strict.
    // An `echo "codesign --verify --strict $f"` progress line is not a comment and
    // survives stripHashComments; without the anchor it satisfied this assertion
    // while the real invocation had dropped --strict — the exact parameter that
    // separates "rejects 3.18.14's bad signature" from "lets it through".
    expect(verify).toMatch(/^\s*codesign --verify --strict/m);
  });

  it('iterates ALL darwin outputs, not just the host arch the smoke step runs', () => {
    expect(verify).toMatch(/for f in dist-bin\/botmux-darwin-\*/);
  });

  it('fails closed when no darwin binary is present (found=0 → exit 1)', () => {
    // A glob that matches nothing must not turn into a silent pass.
    expect(verify).toMatch(/found=0/);
    expect(verify).toMatch(/\[ "\$found" = 0 \][\s\S]*exit 1/);
  });

  it('skips sourcemap/checksum siblings so a .map file cannot fail (or pass for) the binary', () => {
    // `sourcemap: 'linked'` emits botmux-darwin-<arch>.map next to the binary.
    expect(verify).toMatch(/\*\.map/);
  });

  it('is shared by both macOS release paths (stable signed and prerelease ad-hoc)', () => {
    const uses = RELEASE.match(/uses: \.\/\.github\/actions\/build-darwin-binaries/g) ?? [];
    expect(uses).toHaveLength(2);
  });

  it('runs BEFORE the smoke step in the same action', () => {
    const smokeIdx = DARWIN_BUILD.indexOf('- name: Smoke-test the host-arch binary');
    const verifyIdx = DARWIN_BUILD.indexOf('- name: Verify Mach-O signatures on every darwin binary');
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(smokeIdx).toBeGreaterThan(verifyIdx);
  });
});

describe('smoke-bun-binary.mjs — the shared smoke checks the signature first on darwin', () => {
  it('verifies with codesign --strict when running on darwin', () => {
    expect(SMOKE).toMatch(/process\.platform === 'darwin'/);
    expect(SMOKE).toMatch(/execFileSync\('codesign', \['--verify', '--strict'/);
  });

  it('treats a bad signature as a hard failure', () => {
    expect(SMOKE).toMatch(/fail\('codesign'/);
  });

  it('does not let a live fleet leak into the scratch fleet through inherited env', () => {
    // Measured: run from inside a botmux session, the smoke supervisor inherited
    // BOTMUX_DAEMON_IPC_PORT (the real daemon) and BOTS_CONFIG (the real registry).
    expect(SMOKE).toMatch(/startsWith\('BOTMUX_'\)/);
    expect(SMOKE).toMatch(/'BOTS_CONFIG'/);
    expect(SMOKE).toMatch(/'SESSION_DATA_DIR'/);
  });
});

describe('build-bun-binary.mjs — re-signs darwin output, because the bun pin is not enough', () => {
  /**
   * MEASURED on the v3.19.0 release run (bun 1.4.1 on the macos-14 runner):
   *   botmux-darwin-arm64: valid on disk                                   ← native
   *   botmux-darwin-x64: invalid signature (code or signature have been modified)
   *   In architecture: x86_64
   *
   * Reproduced locally with bun 1.4.1 by parsing the CodeDirectory and recomputing
   * the page hashes (no macOS required). A bare `bun build --compile` of a two-line
   * hello-world — no repo plugin, no dist/cli.js — shows the same split, so the
   * defect is upstream, not something this repo's native-embed plugin causes:
   *   plain hello → bun-darwin-arm64: VALID   (15095/15095 page hashes)
   *   plain hello → bun-darwin-x64:   INVALID (2/16792 mismatch, incl. slot 0)
   * The x64 CodeDirectory also stops early — codeLimit 68776432 vs signature start
   * 94548464 — leaving ~25 MB outside the signed range.
   *
   * oven-sh/bun#39837 is titled "fix invalid ad-hoc code signature on
   * darwin-arm64" and its test only compiles --target=bun-darwin-arm64; nothing
   * upstream covers x86_64. So bumping the pin again does NOT close this, and
   * these assertions exist so nobody deletes the re-sign after reading
   * "the Bun pin is already new enough".
   *
   * RE-MEASURED the same way when the pin moved 1.4.1 → 1.4.2 (1.4.0 as a
   * control, so the check is known to discriminate between versions):
   *   1.4.0 → arm64 INVALID (1/15483)      x64 INVALID (2/17124)
   *   1.4.2 → arm64 VALID   (15075/15075)  x64 INVALID (2/16792, incl. slot 0)
   * Identical split to 1.4.1: the x64 cross-compile cell is still broken.
   * RE-MEASURED again when the pin moved 1.4.2 → 1.4.3 (1.4.2 as the control,
   * reproducing the numbers above exactly):
   *   1.4.3 → arm64 VALID   (17167/17167)  x64 INVALID (2/19065, incl. slot 0)
   * RE-MEASURED again when the pin moved 1.4.3 → 1.4.4 (1.4.3 as the control,
   * reproducing the line above exactly):
   *   1.4.4 → arm64 VALID   (21599/21599)  x64 INVALID (2/23777, incl. slot 0)
   * RE-MEASURED on the 1.5.0 JIT cross-compiler with the same page-hash probe:
   *   1.5.0 → arm64 VALID   (33793/33793)  x64 INVALID (2/36507, incl. slot 0)
   */
  it('ad-hoc re-signs with codesign --force --sign -', () => {
    // #39764 reports --remove-signature and BUN_NO_CODESIGN_MACHO_BINARY=1 as NOT
    // working; --force re-signing is the fix confirmed there.
    expect(BUILD).toMatch(/codesign', '--force', '--sign', '-'/);
  });

  it('verifies its own output with --strict, so a bad signature fails the build', () => {
    expect(BUILD).toMatch(/codesign', '--verify', '--strict'/);
  });

  it('throws when signing or verification fails (never warns and continues)', () => {
    expect(BUILD).toMatch(/throw new Error\(`ad-hoc codesign failed/);
    expect(BUILD).toMatch(/throw new Error\(`codesign --verify --strict failed/);
  });

  it('signs on the darwin TARGET, not merely when the host happens to be macOS', () => {
    // The bug is arch-specific and cross-compiled, so keying off the target is
    // what makes darwin-x64 (built on an arm64 runner) get re-signed at all.
    expect(BUILD).toMatch(/if \(platform === 'darwin'\) adhocResignDarwin\(outfile\)/);
  });

  it('degrades to a warning when a darwin target is cross-built off macOS', () => {
    // codesign is macOS-only. release.yml builds darwin on macOS, so the
    // shipped path always signs; `--all` on a Linux dev box must still work.
    expect(BUILD).toMatch(/process\.platform !== 'darwin'/);
    expect(BUILD).toMatch(/cannot ad-hoc sign/);
  });

  it('re-signs both darwin arches rather than special-casing x64', () => {
    // Idempotent, and keeps working if the arch-conditional upstream bug moves.
    expect(BUILD).not.toMatch(/=== 'x64'[\s\S]{0,80}codesign/);
  });
});

describe('stable releases — Developer ID identity survives CLI binary replacement', () => {
  const signJobStart = RELEASE.indexOf('\n  sign-darwin-binaries:');
  const subpackagesStart = RELEASE.indexOf('\n  binary-subpackages:');
  const signJob = signJobStart < 0 || subpackagesStart < 0
    ? ''
    : RELEASE.slice(signJobStart, subpackagesStart);
  const subpackages = subpackagesStart < 0
    ? ''
    : RELEASE.slice(subpackagesStart, RELEASE.indexOf('\n  attach-bun-binaries:'));

  it('uses the protected macos-signing environment only for stable tags', () => {
    expect(signJob).not.toBe('');
    expect(signJob).toMatch(/environment:\s*macos-signing/);
    expect(signJob).toContain("needs.preflight.outputs.tag == 'latest'");
    expect(signJob).toContain('MAC_CSC_LINK: ${{ secrets.MAC_CSC_LINK }}');
    expect(signJob).toContain('MAC_CSC_KEY_PASSWORD: ${{ secrets.MAC_CSC_KEY_PASSWORD }}');
  });

  it('replaces the darwin artifact only after both binaries are signed and smoked', () => {
    const sign = signJob.indexOf('scripts/sign-macos-cli-binaries.sh dist-bin');
    const generalSmoke = signJob.indexOf('node scripts/smoke-bun-binary.mjs dist-bin/botmux-darwin-arm64');
    const terminalSmoke = signJob.indexOf('dist-bin/botmux-darwin-arm64 __terminal-smoke');
    const hcSmoke = signJob.indexOf('dist-bin/botmux-darwin-arm64 __hc-smoke');
    const replace = signJob.indexOf('overwrite: true');
    expect(sign).toBeGreaterThan(-1);
    expect(generalSmoke).toBeGreaterThan(sign);
    expect(terminalSmoke).toBeGreaterThan(generalSmoke);
    expect(hcSmoke).toBeGreaterThan(terminalSmoke);
    expect(replace).toBeGreaterThan(hcSmoke);
    expect(signJob).toContain('name: bun-binaries-darwin');
    expect(signJob).toMatch(/overwrite:\s*true/);
  });

  it('fails stable npm publication closed when signing was skipped or failed', () => {
    expect(subpackages).toContain('sign-darwin-binaries');
    expect(subpackages).toContain("needs.preflight.outputs.tag != 'latest'");
    expect(subpackages).toContain("needs.sign-darwin-binaries.result == 'success'");
    for (const prerequisite of ['preflight', 'bun-binaries', 'bun-binaries-musl']) {
      expect(subpackages).toContain(`needs.${prerequisite}.result == 'success'`);
    }
  });

  it('signs x64 and arm64 with one explicit non-ad-hoc identity', () => {
    expect(STABLE_SIGN).toMatch(/for arch in x64 arm64/);
    expect(STABLE_SIGN).toContain('--sign "$IDENTITY"');
    expect(STABLE_SIGN).toContain('--identifier "$IDENTIFIER"');
    expect(STABLE_SIGN).toContain('--options runtime');
    expect(STABLE_SIGN).toContain('--timestamp');
    expect(STABLE_SIGN).toContain('--entitlements "$ENTITLEMENTS"');
    expect(STABLE_SIGN).toContain('build/entitlements.mac.plist');
    expect(CLI_ENTITLEMENTS).toContain('com.apple.security.cs.disable-library-validation');
    expect(STABLE_SIGN).not.toMatch(/--sign\s+['"]?-['"]?/);
  });

  it('registers the temporary keychain in the user search domain before importing', () => {
    // On a headless CI runner a freshly `security create-keychain`d keychain is
    // not added to the user search domain automatically. `security import -k`
    // and `set-key-partition-list` resolve the imported key through that search
    // domain, so without this step the stable sign job dies with
    // errSecItemNotFound ("The specified item could not be found in the
    // keychain") before any binary is signed. The native desktop pipeline performs this
    // registration internally for the desktop job; this CLI script must do it
    // explicitly.
    const register = STABLE_SIGN.indexOf('security list-keychain -d user -s "$KEYCHAIN_PATH"');
    const importCert = STABLE_SIGN.indexOf('security import "$CERT_PATH"');
    expect(register).toBeGreaterThan(-1);
    expect(importCert).toBeGreaterThan(-1);
    expect(register).toBeLessThan(importCert);
    // Restore the previous search list before deleting the temporary keychain.
    expect(STABLE_SIGN).toMatch(/list-keychain -d user -s "\$\{ORIGINAL_KEYCHAINS\[@\]\}"/);
  });

  it('rejects an unstable identity and pins one designated requirement across arches', () => {
    expect(STABLE_SIGN).toContain('Developer ID Application:');
    expect(STABLE_SIGN).toContain('TeamIdentifier');
    expect(STABLE_SIGN).toContain('*cdhash*');
    expect(STABLE_SIGN).toContain('darwin x64 and arm64 designated requirements differ');
    expect(STABLE_SIGN).toContain('cd "$DIST_DIR"');
    expect(STABLE_SIGN).toContain('shasum -a 256 "$binary_name" > "$binary_name.sha256"');
  });

  // 源码结构护栏(K1)：编译态单文件二进制没有磁盘 dist/ 或 node_modules。发版 smoke 必须在二进制内
  // 真正创建 Bun.Terminal，并释放、校验、执行内嵌 herdr-core；这里只守 CLI 与内嵌资产的编译态接线。
  it('executes Bun.Terminal and the embedded herdr-core through compiled-binary-only smoke commands', () => {
    expect(CLI).toContain("case '__terminal-smoke'");
    expect(CLI).toContain("await import('./cli/terminal-smoke.js')");
    expect(TERMINAL_SMOKE).toContain("from '../utils/pty.js'");
    expect(TERMINAL_SMOKE).toContain('runBunTerminalSmoke');
    expect(TERMINAL_SMOKE).toContain('encoding: null');
    expect(CLI).toContain("case '__hc-smoke'");
    expect(CLI).toContain("await import('./cli/hc-smoke.js')");
    expect(HC_SMOKE).toContain('materializeEmbeddedHc()');
    expect(HC_SMOKE).toContain('probeHcAvailability');
    expect(EMBED_PLUGIN).toMatch(/hc-embedded-asset/);
    expect(EMBED_PLUGIN).toContain("with { type: 'file' }");
    expect(EMBED_PLUGIN).toContain('export const hcEmbeddedAsset = {');
    expect(EMBED_PLUGIN).toContain('thirdPartyNotices:');
  });

  it('never lets the stale-approval sweep cancel a release-blocking stable signing run', () => {
    // The sweep intentionally has no checkout step. Every `gh run` invocation
    // therefore needs an explicit repository context instead of relying on .git.
    expect(STALE_APPROVAL).toContain('GH_REPO: ${{ github.repository }}');
    expect(STALE_APPROVAL).toContain('databaseId,createdAt,displayTitle,event,headBranch,url');
    expect(STALE_APPROVAL).toContain('[ "$event" = "push" ]');
    expect(STALE_APPROVAL).toContain('[[ "$ref" == v* ]]');
    expect(STALE_APPROVAL).toContain('[[ "$version" != *"-"* ]]');
    const exemption = STALE_APPROVAL.indexOf('keep stable release run');
    const cancellation = STALE_APPROVAL.indexOf('gh run cancel "$id"');
    expect(exemption).toBeGreaterThan(-1);
    expect(cancellation).toBeGreaterThan(exemption);
  });
});

describe('ci.yml — darwin is gated on PRs, not only at release', () => {
  /**
   * Until this job existed, `darwin`/`macos` appeared ZERO times in ci.yml, so the
   * signature failure path was reachable only in a release run — which is how both
   * incidents escaped: 3.18.14 shipped an unrunnable darwin-arm64 binary, and
   * v3.19.0 burned a tag on the cross-built darwin-x64 with no Release behind it.
   *
   * Following the MECHANISM vs MEANS note in ci-musl-gate.test.ts: what must hold
   * is that CI compiles the darwin artifacts on macOS and verifies their signatures
   * with the same strictness the release does — not that any particular job name or
   * runner label is used.
   */
  const job = (() => {
    const start = CI.indexOf('bun-binary-darwin:');
    return start < 0 ? '' : CI.slice(start);
  })();

  it('defines a darwin binary job', () => {
    expect(CI).toMatch(/^ {2}bun-binary-darwin:/m);
  });

  it('MECHANISM: runs on macOS (codesign exists nowhere else)', () => {
    // A linux runner cannot invoke codesign at all, so a darwin job scheduled
    // there could only ever compile — never verify.
    expect(job).toMatch(/runs-on:\s*macos-/);
  });

  it('compiles BOTH darwin arches, since the defect lives in the cross-built one', () => {
    // The v3.19.0 failure was darwin-x64 on an arm64 runner while the native
    // arm64 output was valid on the same run. Building only the host arch would
    // reproduce exactly the blind spot that let it ship.
    expect(job).toContain('bun-darwin-x64');
    expect(job).toContain('bun-darwin-arm64');
  });

  it('THE LOAD-BEARING GATE: codesign --verify --strict, iterating every darwin output', () => {
    // Anchored to line start for the same reason as the release.yml assertion
    // above: an `echo` of the command is not a comment and survives comment
    // stripping, so an unanchored match can be satisfied while the executed
    // command has dropped --strict.
    expect(job).toMatch(/^\s*codesign --verify --strict/m);
    expect(job).toMatch(/for f in dist-bin\/botmux-darwin-\*/);
  });

  it('fails closed when no darwin binary is present (found=0 → exit 1)', () => {
    expect(job).toMatch(/found=0/);
    expect(job).toMatch(/\[ "\$found" = 0 \][\s\S]*exit 1/);
  });

  it('skips .map/.sha256 siblings (codesign rejects a non-Mach-O file)', () => {
    expect(job).toMatch(/\*\.map/);
  });

  it('proves each output is really the arch it is named after', () => {
    // Without this the signature verdict can be VACUOUS: if --target were ignored
    // or the native fell back to the host prebuild, both outputs would be native
    // arm64, codesign would pass them both (native signing was never broken), and
    // the job would be green while darwin-x64 users got an unexecutable binary.
    expect(job).toMatch(/lipo -archs/);
    expect(job).toMatch(/x86_64/);
    // Must fail closed, not merely print the mismatch.
    expect(job).toMatch(/REFUSING[\s\S]{0,200}exit 1/);
  });

  it('EXECUTES the host-arch binary through the shared smoke script', () => {
    // Running it proves the compiled darwin runtime starts and its embedded assets
    // load; the explicit terminal and hc smoke commands exercise the two runtime
    // paths that no linux leg can execute on a real macOS terminal.
    expect(job).toMatch(/node scripts\/smoke-bun-binary\.mjs/);
  });

  it('stamps a version BEFORE compiling (or the smoke version check cannot pass)', () => {
    // Same ordering constraint as the musl leg: `npm version` must come after
    // install (--frozen-lockfile must see the committed manifest) and before the
    // compile that bakes the value in, else the binary reports the `unknown`
    // sentinel the smoke script rejects.
    const install = job.indexOf('bun install --frozen-lockfile');
    const version = job.indexOf('npm version');
    const compile = job.indexOf('bun scripts/build-bun-binary.mjs');
    expect(install).toBeGreaterThan(-1);
    expect(version).toBeGreaterThan(install);
    expect(compile).toBeGreaterThan(version);
  });

  it('PARITY: the PR gate uses the same builder and smoke script as the release', () => {
    // Parity is the actual invariant — it is what stops the PR gate from being
    // left behind on a weaker path when the release moves on, or vice versa.
    for (const src of [CI, DARWIN_BUILD]) {
      expect(src).toContain('scripts/build-bun-binary.mjs');
      expect(src).toContain('scripts/smoke-bun-binary.mjs');
    }
  });

  it('tracks the release runner ARCH, so the cross-compiled cell stays covered', () => {
    // Not cosmetic: the defect only exists when darwin-x64 is CROSS-built, which
    // requires an arm64 (Apple silicon) runner — macos-13 is x64 and would make
    // x64 the native output and arm64 the cross-built one. The verify loop covers
    // both, so the gate stays correct either way, but drifting away from the
    // release's runner means CI stops exercising the cell that actually ships.
    const signStart = RELEASE.indexOf('\n  sign-darwin-binaries:');
    const signEnd = RELEASE.indexOf('\n  binary-subpackages:');
    const releaseSignJob = signStart < 0 || signEnd < 0 ? '' : RELEASE.slice(signStart, signEnd);
    const releaseRunner = releaseSignJob.match(/runs-on:\s*(macos-[\w.]+)/)?.[1];
    expect(releaseRunner, 'could not read the release darwin signing runner — re-anchor this test').toBeDefined();
    expect(job).toMatch(new RegExp(`runs-on:\\s*${releaseRunner!.replace(/\./g, '\\.')}`));
  });
});

describe('skia native gate — release AND the PR darwin job enforce the same sentinel', () => {
  /**
   * v3.40.0 shipped botmux-darwin-x64 without @napi-rs/canvas's skia native: the
   * two darwin targets are cross-built on one arm64 runner, the x64 canvas
   * subpackage is not installed there, and Bun only embeds a `.node` it can
   * statically resolve — so the worker died at module load (`Cannot find native
   * binding`). The smoke step only executes the HOST arch, so nothing inspected
   * the x64 file. These two gates grep each darwin binary for a skia-only symbol.
   *
   * The sentinel is ONE constant, used verbatim in both workflows, and chosen so
   * the gate cannot silently self-defeat:
   *   • `SkBitmap` — measured 3 hits in the pinned skia (darwin-x64/arm64 AND
   *     linux), 0 in rolldown / lightningcss / sharp and the Bun runtime. This is
   *     the ONLY string that is both present in a stripped release .node and
   *     absent everywhere else.
   *   • NOT `Create Custom GC ThreadsafeFunction` — a generic napi-rs runtime
   *     string that rolldown and lightningcss also carry (1 hit each). Embedding
   *     any second napi-rs native would make a MISSING skia grep-match anyway,
   *     turning the gate permanently green.
   *   • NOT `SkCanvas` / `GrDirectContext` — 0 hits in the published, stripped
   *     skia.*.node, so the gate would fail forever against a real skia.
   *
   * Asserted as parsed text (comments stripped), and anchored to the executed
   * shell line, so prose ABOUT the gate can neither satisfy nor hide it.
   */
  const SENTINEL = 'SkBitmap';
  const REL_SKIA = step(DARWIN_BUILD, 'Verify the canvas skia native is embedded in every darwin binary');
  const CI_SKIA = step(CI, 'Verify the canvas skia native is embedded in every darwin binary');

  /** The executed run body, dedented because composite/job YAML indentation differs. */
  const runBody = (s: string) => {
    const i = s.indexOf('run: |');
    if (i < 0) return '';
    const lines = s.slice(i + 'run: |'.length).split('\n');
    const indents = lines.filter((line) => line.trim()).map((line) => line.match(/^\s*/)?.[0].length ?? 0);
    const cut = Math.min(...indents);
    return lines.map((line) => line.slice(cut)).join('\n');
  };
  /** The exact string handed to `grep -aq "…"` (the executed sentinel). */
  const sentinelOf = (s: string) => s.match(/grep -aq "([^"]+)"/)?.[1];

  it('exists in BOTH the release build action and the ci.yml darwin job (parity, not release-only)', () => {
    expect(REL_SKIA).not.toBe('');
    expect(CI_SKIA).not.toBe('');
  });

  it(`uses the same skia-only sentinel ${SENTINEL} in both files`, () => {
    // The one constant, verbatim, in the EXECUTED job — not merely somewhere in
    // the file (the explanatory comments mention the rejected strings too).
    expect(sentinelOf(REL_SKIA)).toBe(SENTINEL);
    expect(sentinelOf(CI_SKIA)).toBe(SENTINEL);
    // Anchored so an `echo`/comment mentioning the string cannot satisfy it.
    expect(REL_SKIA).toMatch(new RegExp(`^\\s*if ! grep -aq "${SENTINEL}" "\\$f"; then`, 'm'));
    expect(CI_SKIA).toMatch(new RegExp(`^\\s*if ! grep -aq "${SENTINEL}" "\\$f"; then`, 'm'));
  });

  it('rejects the shared napi-rs string that would let a non-skia native pass', () => {
    // If this string (or a SkCanvas/GrDirectContext that stripped skia lacks) is
    // ever swapped back in, the gate is worthless — so pin it OUT explicitly.
    for (const s of [REL_SKIA, CI_SKIA]) {
      expect(s).not.toContain('Create Custom GC ThreadsafeFunction');
      expect(sentinelOf(s)).not.toBe('SkCanvas');
      expect(sentinelOf(s)).not.toBe('GrDirectContext');
    }
  });

  it('iterates every darwin output with the identical fail-closed body in both', () => {
    for (const s of [REL_SKIA, CI_SKIA]) {
      expect(s).toMatch(/for f in dist-bin\/botmux-darwin-\*/);
      // sourcemap sibling must be skipped or grep would inspect a .map
      expect(s).toMatch(/\*\.map/);
      // fail closed: an empty glob is not a pass
      expect(s).toMatch(/found=0/);
      expect(s).toMatch(/\[ "\$found" = 0 \][\s\S]*exit 1/);
      // and a binary missing skia fails the build
      expect(s).toMatch(/::error::skia native missing from \$f/);
    }
    // Byte-for-byte the same executed body, so the PR gate can never be weaker.
    expect(runBody(CI_SKIA)).toBe(runBody(REL_SKIA));
  });

  it('runs AFTER the signature check and BEFORE the smoke step in both build definitions', () => {
    for (const src of [DARWIN_BUILD, CI]) {
      const skiaIdx = src.indexOf('- name: Verify the canvas skia native is embedded in every darwin binary');
      expect(skiaIdx).toBeGreaterThan(src.indexOf('- name: Verify Mach-O signatures on every darwin binary'));
      expect(src.indexOf('- name: Smoke-test the host-arch binary')).toBeGreaterThan(skiaIdx);
    }
  });

  it('ships through the shared release action rather than an unguarded Linux-matrix branch', () => {
    expect(RELEASE).not.toMatch(/if:\s*matrix\.glibc_baseline == ''/);
    expect(RELEASE).toContain('uses: ./.github/actions/build-darwin-binaries');
  });
});

describe('Bun pin — carries the darwin codesign fix and is consistent everywhere', () => {
  const pinned = PKG.packageManager?.match(/^bun@(\d+\.\d+\.\d+)$/)?.[1];

  it('package.json pins a bun version', () => {
    expect(pinned).toBeDefined();
  });

  it(`is at least ${FIRST_GOOD_BUN} (1.4.0 writes an invalid darwin signature)`, () => {
    expect(gte(pinned!, FIRST_GOOD_BUN)).toBe(true);
  });

  it('every setup-bun and npm-installed bun in the workflows uses the same version', () => {
    const versions = new Set<string>();
    for (const src of [RELEASE, CI, GLIBC_SH]) {
      for (const m of src.matchAll(/bun-version:\s*(\d+\.\d+\.\d+)/g)) versions.add(m[1]);
      for (const m of src.matchAll(/bun@(\d+\.\d+\.\d+)/g)) versions.add(m[1]);
    }
    expect(versions.size).toBeGreaterThan(0);
    expect([...versions]).toEqual([pinned]);
  });

  it('the release stable darwin build/sign job actually installs the pinned bun', () => {
    // Belt and braces for the line that matters most: the job that emits the
    // signed darwin binaries. A pin drifting only here is the 3.18.14 shape.
    const start = RELEASE.indexOf('\n  sign-darwin-binaries:');
    const end = RELEASE.indexOf('\n  binary-subpackages:');
    const compileJob = start < 0 || end < 0 ? '' : RELEASE.slice(start, end);
    expect(compileJob).toMatch(new RegExp(`bun-version:\\s*${pinned!.replace(/\./g, '\\.')}`));
  });
});
