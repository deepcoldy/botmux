#!/usr/bin/env bun
// Build a self-contained botmux single-file executable with `bun build --compile`.
// RUN WITH BUN (uses the programmatic Bun.build API + a build plugin):
//   bun scripts/build-bun-binary.mjs [--target bun-linux-x64] [--out <path>] [--all]
//     [--no-aot] [--trim] [--explain[=text|trim|guards|…]]
//     [--experimental-code-splitting] [--experimental-native-status-relay <elf>]
//
// Native host targets default to Bun 1.5 AOT. AOT cannot cross-compile: foreign
// targets require an explicit --no-aot (release.yml uses that only for the
// darwin cross-arch cell). Disk imports remain enabled for installed plugins;
// dotenv/bunfig behavior is documented at the Bun.build call below.
//
// WHY: botmux ships on npm and needs a specific Node runtime on PATH. Users with
// two Node versions installed end up with two competing global `botmux` installs
// that shadow each other and update independently. A single Bun-compiled binary
// bundles the runtime + all JS + native addons, so distribution becomes "download
// one file, run it" with no Node on the machine.
//
// THE HARD PART — native addons: `bun --compile` only auto-embeds a `.node` that
// is *statically* `require()`d. botmux's native deps load theirs via dynamic /
// relative paths that don't survive compilation, so we rewrite their loaders at
// build time via a Bun plugin (bun-native-embed-plugin.mjs):
//   • node-pty — VERIFIED end-to-end on linux-x64: the compiled binary spawns a
//     real PTY when run from a directory with no node_modules. On macOS node-pty
//     also needs a `spawn-helper` sidecar; linux uses forkpty() and does not.
//   • @napi-rs/canvas (card PNG rendering, required in release binaries) — honors
//     NAPI_RS_NATIVE_LIBRARY_PATH; handled by the runtime bootstrap the plugin
//     injects. Missing target natives fail the build instead of losing screenshots.
//
// PREREQ: `bun run build` first — this bundles from dist/ (the same artifact npm
// ships); it does NOT recompile TypeScript.
//
// MATRIX: --all cross-compiles darwin/linux × arm64/x64. Only the host-arch
// binary is smoke-tested locally; the rest are verified by CI on native runners
// (.github/workflows/release.yml `bun-binaries`). Windows is excluded — the
// daemon is Unix-only (PTY/tmux/pm2).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { makeNativeEmbedPlugin } from './bun-native-embed-plugin.mjs';
import { warnIfBunVersionDrifts } from './check-bun-version.mjs';
import { resolveCanvasSkiaNative } from './resolve-canvas-native.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Compile targets for the botmux fleet. Kept in sync with release.yml.
//
// The `-musl` variants exist because Alpine (and most slim Docker images) link
// against musl libc, where a glibc-linked binary does not run at all — it dies in
// the loader with an error that names no cause. npm selects the right one on its
// own: each platform subpackage declares `libc: ["musl"] | ["glibc"]` (undocumented
// in `npm help package-json` but live in the wild, e.g. @napi-rs/canvas ships both).
//
// ⚠️ A musl binary MUST be compiled on musl: `pty.node` is embedded at build time,
// node-pty's linux prebuilds are glibc-only, and a from-source compile links against
// whatever libc the builder runs on (verified: glibc box → `NEEDED libc.so.6`, Alpine
// container → `NEEDED libc.musl-x86_64.so.1`). release.yml therefore runs the musl
// legs inside an Alpine container with `npm_config_build_from_source=true`. A glibc
// native in a musl binary passes the smoke and SIGSEGVs at the first PTY spawn, so
// `resolveNodePtyNative()` refuses a native whose libc does not match the target.
const RELEASE_TARGETS = [
  'bun-linux-x64',
  'bun-linux-arm64',
  'bun-linux-x64-musl',
  'bun-linux-arm64-musl',
  'bun-darwin-x64',
  'bun-darwin-arm64',
];

function parseArgs(argv) {
  const args = {
    target: undefined,
    out: undefined,
    nativeStatusRelayPath: undefined,
    all: false,
    splitting: false,
    aot: true,
    trim: false,
    explain: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') args.all = true;
    else if (a === '--experimental-code-splitting') args.splitting = true;
    else if (a === '--aot') args.aot = true;
    else if (a === '--no-aot') args.aot = false;
    else if (a === '--trim') args.trim = true;
    else if (a === '--explain') args.explain.push('text');
    else if (a.startsWith('--explain=')) args.explain.push(a.slice('--explain='.length));
    else if (a === '--target') args.target = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--experimental-native-status-relay') {
      const path = argv[++i];
      if (!path || path.startsWith('--')) throw new Error('Missing native relay ELF path');
      args.nativeStatusRelayPath = resolve(path);
    } else throw new Error(`unknown arg: ${a}`);
  }
  if (args.all && args.nativeStatusRelayPath) throw new Error('Native relay experiments require a single native Linux/glibc build');
  if (!args.aot && args.explain.length > 0) throw new Error('--explain requires AOT; remove --no-aot or the explain report');
  return args;
}

/** Map a `bun-<plat>-<arch>` target string to Node's platform/arch tokens. */
function targetToPlatformArch(target) {
  const m = /^bun-(linux|darwin|windows)-(x64|arm64)/.exec(target ?? '');
  if (!m) return { platform: process.platform, arch: process.arch };
  return { platform: m[1] === 'windows' ? 'win32' : m[1], arch: m[2] };
}

/**
 * The version to bake into the binary.
 *
 * WHY BAKE IT: every runtime version lookup ends at a `readFileSync` of the
 * install root's package.json (cli.ts `getVersion`, install-info
 * `botmuxVersionAt`). In compiled mode there IS no package.json on disk — the
 * module graph lives in the virtual read-only /$bunfs and `packageRoot()` walks
 * up to `/`, which has none. Every one of those reads fails, so `botmux
 * --version` printed `unknown` and the help banner read `botmux vunknown`.
 * Measured on the published canary before this fix.
 *
 * Compile time is the only place that knows the version for certain: release.yml
 * stamps package.json from the git tag BEFORE this script runs (the "Sync version
 * from git tag" step), so reading it here captures exactly what is being shipped.
 *
 * LOCAL VERIFICATION OVERRIDE: outside a release, package.json carries the
 * placeholder `0.0.0`, which the runtime deliberately treats as "not baked" (so a
 * local build cannot pass a placeholder off as authoritative). That makes the
 * smoke's version check fail on `unknown` for anyone compiling by hand — measured.
 * `scripts/verify-binary.mjs` therefore passes a `git describe` value through this
 * variable. It is read ONLY as a fallback, never over a real package.json version,
 * so it cannot influence a release build.
 */
function versionToBake() {
  try {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8'));
    if (typeof pkg.version === 'string' && pkg.version.length > 0 && pkg.version !== '0.0.0') return pkg.version;
  } catch { /* fall through */ }
  const override = process.env.BOTMUX_VERIFY_BAKED_VERSION;
  if (typeof override === 'string' && override.length > 0) return override;
  return '0.0.0';
}

/** Which libc a linux `pty.node` links against, read from the NEEDED names in its
 *  dynamic string table (`libc.musl-<arch>.so.1` vs `libc.so.6`). */
function nativeLibc(file) {
  const bytes = readFileSync(file);
  if (bytes.includes('libc.musl-')) return 'musl';
  if (bytes.includes('libc.so.6')) return 'glibc';
  return null;
}

/** Resolve node-pty's `pty.node` (+ macOS spawn-helper) for a target.
 *  `prebuilds/<plat>-<arch>/` wins when present (darwin always; linux unless
 *  installed with `npm_config_build_from_source=true`, which deletes them), else
 *  the local `build/Release/pty.node`. For an explicit linux target the native's
 *  libc must match (`libc` = 'musl' | 'glibc'), since a mismatch only fails at
 *  PTY spawn on the user's machine. */
function resolveNodePtyNative(platform, arch, libc) {
  const ptyRoot = dirname(require.resolve('node-pty/package.json'));
  const prebuilt = join(ptyRoot, 'prebuilds', `${platform}-${arch}`, 'pty.node');
  const localBuild = join(ptyRoot, 'build', 'Release', 'pty.node');
  const ptyNode = existsSync(prebuilt) ? prebuilt : localBuild;
  if (!existsSync(ptyNode)) {
    throw new Error(
      `node-pty native not found for ${platform}-${arch}: checked ${prebuilt} and ${localBuild}. ` +
      `Cross-compiling a target whose prebuild isn't present fails closed — build that target on its ` +
      `own runner (where \`bun install\` compiles build/Release/pty.node), as CI does.`,
    );
  }
  if (libc) {
    const linked = nativeLibc(ptyNode);
    if (linked !== libc) {
      throw new Error(
        `node-pty native ${ptyNode} links ${linked ?? 'an unknown libc'}, but the ${platform}-${arch} ` +
        `${libc} target needs a ${libc}-linked one. node-pty's linux prebuilds are glibc-only: build a ` +
        `musl target ON musl after \`npm_config_build_from_source=true bun install\` (with node-pty ` +
        `freshly installed), as CI does.`,
      );
    }
  }
  const spawnHelper = platform === 'darwin'
    ? join(ptyRoot, 'prebuilds', `${platform}-${arch}`, 'spawn-helper')
    : null; // linux uses forkpty(), no helper sidecar
  return { ptyNode, spawnHelper: spawnHelper && existsSync(spawnHelper) ? spawnHelper : null };
}

/** Run a tool, returning exit code + stderr instead of throwing on ENOENT. */
function runTool(argv) {
  try {
    const p = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'pipe' });
    return { code: p.exitCode, err: p.stderr.toString().trim() };
  } catch (e) {
    return { code: -1, err: `could not run \`${argv[0]}\`: ${e?.message ?? e}` };
  }
}

/**
 * Ad-hoc re-sign a compiled darwin binary, then verify it.
 *
 * WHY: `bun build --compile` ad-hoc-signs its own darwin output, but the signer
 * only gets the HOST arch right. On the macos-14 (arm64) release runner,
 * `--target=bun-darwin-x64` therefore lands an INVALID signature. Measured on
 * the v3.19.0 release run, where `codesign --verify --strict` reported:
 *
 *     botmux-darwin-arm64: valid on disk                                  ← native, fine
 *     botmux-darwin-x64: invalid signature (code or signature have been modified)
 *     In architecture: x86_64
 *
 * ...with bun 1.4.1 on the runner — i.e. AFTER the version bump this was
 * supposed to be fixed by. oven-sh/bun#39837 is titled "compile: fix invalid
 * ad-hoc code signature on darwin-arm64" and its test only compiles
 * `--target=bun-darwin-arm64`; nothing upstream covers x86_64. So bumping bun
 * again does NOT close this — don't read "the pin is newer" as "already fixed".
 *
 * RE-MEASURED when the pin moved 1.4.1 → 1.4.2, by cross-compiling a two-line
 * hello-world from linux and recomputing the CodeDirectory page hashes (no
 * macOS required), with 1.4.0 as a control so the check is known to discriminate:
 *   1.4.0 → darwin-arm64: INVALID (1/15483)   darwin-x64: INVALID (2/17124)
 *   1.4.2 → darwin-arm64: VALID   (15075/15075)  darwin-x64: INVALID (2/16792, incl. slot 0)
 *   1.4.3 → darwin-arm64: VALID   (17167/17167)  darwin-x64: INVALID (2/19065, incl. slot 0)
 *          (re-measured when the pin moved 1.4.2 → 1.4.3, 1.4.2 as the control)
 *   1.4.4 → darwin-arm64: VALID   (21599/21599)  darwin-x64: INVALID (2/23777, incl. slot 0)
 *          (re-measured when the pin moved 1.4.3 → 1.4.4, 1.4.3 as the control)
 *   1.5.0 → darwin-arm64: VALID   (33793/33793)  darwin-x64: INVALID (2/36507, incl. slot 0)
 *          (re-measured with the 1.5.0 JIT cross-compiler and the same CodeDirectory page-hash probe)
 * So none of 1.4.2, 1.4.3, 1.4.4 or 1.5.0 changes anything for the cross-compiled x64 cell: the arch-specific
 * defect is still there and this re-sign is still what makes the shipped
 * darwin-x64 binary runnable.
 * `codesign --force --sign -` is the re-signing fix confirmed in
 * oven-sh/bun#39764 (`BUN_NO_CODESIGN_MACHO_BINARY=1` and `--remove-signature`
 * were both reported there as NOT working).
 *
 * WHY IT MATTERS: recent macOS SIGKILLs a bad-signature binary before `main()`,
 * so 3.18.14 shipped a darwin-x64 build that could not start at all — all
 * `botmux upgrade` saw was a dead process. Nothing caught it, because
 * release.yml's `Smoke-test the host-arch binary` runs only the host arch
 * (arm64), and the arm64 binary was always fine.
 *
 * Idempotent, so this runs for BOTH darwin targets rather than special-casing
 * x64: re-signing the already-valid native output just rewrites an equivalent
 * signature, and not depending on "which arch is currently broken upstream"
 * keeps this correct if the arch-conditional bug moves.
 *
 * Signing needs macOS (`codesign` is an Apple tool), so a darwin binary
 * cross-built from Linux stays unsigned — warn loudly rather than fail, since
 * release.yml builds darwin only on macOS while `--all` on a Linux dev box is a
 * legitimate workflow. This function establishes a structurally valid
 * preliminary signature. Stable releases replace it with the repository's
 * Developer ID identity in `sign-darwin-binaries`; prereleases keep it ad-hoc.
 */
function adhocResignDarwin(outfile) {
  if (process.platform !== 'darwin') {
    console.warn(
      `⚠️  ${outfile}: darwin target cross-built on ${process.platform} — cannot ad-hoc sign, ` +
      `codesign is macOS-only. Recent macOS will SIGKILL this binary before main(). ` +
      `Release builds compile darwin on macOS (release.yml \`bun-binaries\`) and are signed there.`,
    );
    return;
  }
  const signed = runTool(['codesign', '--force', '--sign', '-', outfile]);
  if (signed.code !== 0) throw new Error(`ad-hoc codesign failed for ${outfile}: ${signed.err}`);
  // Verify with the strictness newer macOS applies at exec time, so a bad
  // signature fails the build here instead of on a user's machine. release.yml
  // re-checks this independently after the compile loop; that gate is the
  // fail-closed backstop for the release lane, this one covers every caller.
  const ok = runTool(['codesign', '--verify', '--strict', '--verbose=2', outfile]);
  if (ok.code !== 0) throw new Error(`codesign --verify --strict failed for ${outfile}: ${ok.err}`);
  console.log(`🔐 ad-hoc signed ${outfile}`);
}

function makeLazyLarkSdkPlugin() {
  const sdkDir = join(REPO_ROOT, 'dist', 'im', 'lark');
  const sourceAdapter = join(sdkDir, 'lark-sdk.js');
  const standaloneAdapter = join(sdkDir, 'lark-sdk-standalone.js');
  return {
    name: 'lazy-lark-sdk',
    setup(build) {
      // Retain regular ESM imports in the source/npm runtime. In the bundled
      // runtime the synchronous client factories can defer SDK evaluation.
      build.onResolve({ filter: /(?:^|[\\/])lark-sdk\.js$/ }, ({ path, importer, kind }) => {
        if (kind === 'import-statement' && resolve(dirname(importer), path) === sourceAdapter) {
          return { path: standaloneAdapter };
        }
      });
    },
  };
}

async function buildOne({ target, out, nativeStatusRelayPath, splitting, aot, trim, explain }) {
  const { platform, arch } = targetToPlatformArch(target);
  if (aot && target && (platform !== process.platform || arch !== process.arch)) {
    throw new Error(
      `AOT cannot cross-compile ${target} on ${process.platform}-${process.arch}. `
      + 'Build this target on a native runner, or pass --no-aot explicitly for the legacy JIT executable.',
    );
  }
  // Checked FIRST: compiling from dist/ is a hard prerequisite, and
  // resolveCanvasSkiaNative below may download a ~30 MB tarball for the target —
  // failing on a missing dist would otherwise pay that cost to report an error
  // that is knowable before any network I/O.
  const entry = join(REPO_ROOT, 'dist', 'standalone-entry.js');
  if (!existsSync(entry)) {
    throw new Error('dist/standalone-entry.js missing — run `bun run build` first (this bundles from dist/, it does not run tsc).');
  }

  const libc = platform === 'linux' && target ? (target.includes('-musl') ? 'musl' : 'glibc') : null;
  const { ptyNode, spawnHelper } = resolveNodePtyNative(platform, arch, libc);
  let nativeStatusRelay;
  if (nativeStatusRelayPath) {
    if (platform !== 'linux' || process.platform !== 'linux' || arch !== process.arch
      || !['x64', 'arm64'].includes(arch) || (libc ?? nativeLibc(ptyNode)) !== 'glibc') {
      throw new Error('Native relay experiments require a matching Linux/glibc host and target');
    }
    const image = readFileSync(nativeStatusRelayPath);
    if (image.length < 64 || image.length > 256 * 1024 || image.readUInt32BE(0) !== 0x7f454c46
      || image[4] !== 2 || image[5] !== 1 || image.readUInt16LE(18) !== (arch === 'arm64' ? 183 : 62)) {
      throw new Error('Invalid or mismatched native relay ELF');
    }
    nativeStatusRelay = { path: nativeStatusRelayPath, sha256: createHash('sha256').update(image).digest('hex') };
  }
  const skiaNode = await resolveCanvasSkiaNative(platform, arch, libc ?? (platform === 'linux' ? nativeLibc(ptyNode) : null));

  const outDir = join(REPO_ROOT, 'dist-bin', splitting ? 'split' : '');
  const outfile = out ?? join(outDir, target ? target.replace(/^bun-/, 'botmux-') : 'botmux');
  mkdirSync(dirname(outfile), { recursive: true });

  const baked = versionToBake();
  const runtimeBuildId = readFileSync(join(REPO_ROOT, 'dist', '.runtime-build-id'), 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(runtimeBuildId)) throw new Error('Invalid runtime build id; run bun run build first');
  const compileModeAsset = join(REPO_ROOT, 'dist', '.botmux-compile-mode');
  // A supervisor can outlive an in-place executable replacement. Its restart
  // resolver must identify the TARGET file's mode, not the old process's mode.
  // AOT does not preserve JS banners, so embed the marker as a compile asset.
  // Runtime source never spells either full marker: JIT cannot contain a false
  // AOT signature, and an unknown/mixed signature fails before plugin code runs.
  writeFileSync(compileModeAsset, aot ? 'BOTMUX_COMPILE_MODE_AOT_V1\n' : 'BOTMUX_COMPILE_MODE_JIT_V1\n');
  const result = await Bun.build({
    entrypoints: [entry],
    compile: {
      outfile,
      ...(target ? { target } : {}),
      assets: [compileModeAsset],
      ...(aot ? {
        aot: true,
        // Botmux installs third-party plugin services outside the executable.
        // Keep Bun's interpreter/transpiler for exactly those disk imports;
        // the built-in daemon/worker/dashboard module graph is still AOT-compiled.
        aotAllowCodeFromDisk: true,
      } : {}),
      ...(trim ? { trim: { log: explain.includes('trim') } } : {}),
      ...(aot && explain.length > 0 ? { explain } : {}),
      // Disable project bunfig/preload autoload: a preload executes code before
      // the dedicated core scrubs its per-launch credential and could read it.
      // AOT also disables dotenv autoload: unlike the JIT's Bun CLI, an AOT
      // executable cannot honor per-child --no-env-file, so implicit loading
      // would break envInheritance:"system". index-daemon/dashboard keep their
      // explicit loaders; index-plugin-supervisor and the external-service entry
      // explicitly reproduce only the legacy plugin dotenv paths.
      // JIT preserves its existing automatic dotenv behavior.
      autoloadDotenv: !aot,
      autoloadBunfig: false,
    },
    minify: true,
    // Keep the bulk of the CLI in deferred chunks so leaf commands such as
    // statusline avoid parsing it on every invocation. Bun embeds the chunks
    // in the executable. The default release still uses the flat bundle.
    splitting,
    sourcemap: 'linked',
    // Substituted as a literal at compile time. The runtime reads it through
    // `bakedBinaryVersion()` (src/utils/install-info.ts), which is written so the
    // identifier is absent under Node — where the disk read still works — and only
    // this compiled path needs the constant.
    define: { 'process.env.BOTMUX_BAKED_VERSION': JSON.stringify(baked),
      '__BOTMUX_RUNTIME_BUILD_ID__': JSON.stringify(runtimeBuildId),
      '__BOTMUX_AOT__': JSON.stringify(aot) },
    plugins: [makeNativeEmbedPlugin({ ptyNode, spawnHelper, skiaNode, nativeStatusRelay }), makeLazyLarkSdkPlugin()],
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error(`bun build failed for ${target ?? 'host'}`);
  }
  if (explain.length > 0) {
    for (const log of result.logs) console.error(log);
  }
  if (platform === 'darwin') adhocResignDarwin(outfile);
  console.log(`✅ built ${outfile} (${target ?? 'host'}; version=${baked}; aot=${aot}; trim=${trim}; pty.node=${ptyNode}${spawnHelper ? `, spawn-helper=${spawnHelper}` : ''}${skiaNode ? `, skia=${skiaNode}` : ''})`);
  return outfile;
}

/** Bun 1.5 AOT intermittently aborts in scan/link on high-core-count hosts.
 * Its public Bun.build API has no thread option, while the default comes from
 * availableParallelism. Re-exec once with a single-CPU Linux affinity instead
 * of hiding the failure or silently disabling AOT. Measured on the 64-core dev
 * host: parallel AOT failed intermittently, while serial AOT, trim and explain
 * all passed repeatedly. CI pays the same deterministic compile-time cost. */
function reexecWithBoundedAotAffinity(aot) {
  if (!aot || process.platform !== 'linux' || process.env.BOTMUX_AOT_AFFINITY === '1' || availableParallelism() <= 1) return;
  try {
    const result = Bun.spawnSync(
      ['taskset', '-c', '0', process.execPath, ...process.argv.slice(1)],
      { env: { ...process.env, BOTMUX_AOT_AFFINITY: '1' }, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' },
    );
    process.exit(result.exitCode ?? 1);
  } catch {
    // Alpine's base image has no taskset, but the musl builder already installs
    // python3 for node-gyp. Use the same one-CPU affinity without adding a package.
    try {
      const result = Bun.spawnSync(
        ['python3', '-c', 'import os,sys; os.sched_setaffinity(0,{0}); os.execvp(sys.argv[1],sys.argv[1:])', process.execPath, ...process.argv.slice(1)],
        { env: { ...process.env, BOTMUX_AOT_AFFINITY: '1' }, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' },
      );
      process.exit(result.exitCode ?? 1);
    } catch (error) {
      console.warn(`⚠️  neither taskset nor python3 is available; continuing with Bun's default AOT thread count: ${error?.message ?? error}`);
    }
  }
}

async function main() {
  if (typeof Bun === 'undefined') {
    console.error('This script must be run with Bun: `bun scripts/build-bun-binary.mjs ...`');
    process.exit(1);
  }
  // 编译产物随 bun 版本走，是最该与 CI 对齐的一步（只告警，不拦截）。
  warnIfBunVersionDrifts();
  const args = parseArgs(process.argv.slice(2));
  reexecWithBoundedAotAffinity(args.aot);
  if (args.all) {
    for (const target of RELEASE_TARGETS) {
      await buildOne({ target, out: undefined, splitting: args.splitting, aot: args.aot, trim: args.trim, explain: args.explain });
    }
  } else {
    await buildOne(args);
  }
}

await main();
