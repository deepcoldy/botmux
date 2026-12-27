/**
 * Unit tests for the macOS scratch Seatbelt profile builder. Runs on Linux CI
 * (pure string builder — no sandbox-exec / Mac required). The end-to-end
 * symlink-farm + clonefile + confinement behaviour is covered on a Mac by
 * scripts/scratch-sandbox-darwin-probe.mjs.
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin, resolve as pathResolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildMacScratchEnv,
  buildMacScratchProfile,
  classifyMacScratchHomeDir,
  CORE_CLONE_HOME_DIRS,
  extractMacCliFlagValue,
  findMacAtomcodeSealedOverlap,
  findMacConfigRootSealedOverlap,
  findMacQoderSealedOverlap,
  isMacConfigRootSelfReferential,
  isMacPathWithin,
  macLarkKeystoreDenies,
  normalizeMacSeatbeltPath,
  planMacAtomcodeConfigRoot,
  planMacQoderConfigRoot,
  remapMacScratchCliArgs,
  rewriteMacCliFlagValue,
} from '../src/adapters/backend/scratch-sandbox-darwin.js';

const join = (lines: string[]) => lines.join('\n');
const idx = (p: string, rule: string) => p.indexOf(rule);

describe('buildMacScratchProfile — three-stage credential sealing', () => {
  it('denies all writes and re-opens the scratch clone/tmp/outbox', () => {
    const p = join(buildMacScratchProfile({
      net: true,
      writable: ['/d/s/clone/home', '/d/s/tmp', '/d/s/outbox', '/d/s/shimbin'],
    }));
    expect(p).toContain('(deny file-write*)');
    for (const w of ['/d/s/clone/home', '/d/s/tmp', '/d/s/outbox', '/d/s/shimbin']) {
      expect(p).toContain(`(allow file-write* (subpath "${w}"))`);
      expect(p).toContain(`(allow file-read* (subpath "${w}"))`);
    }
  });

  it('seals the secret root BEFORE the session re-open so a session dir under it survives', () => {
    // Session data dir lives at ~/.botmux/data — the authority root is
    // ~/.botmux (broader), the session grant (~/.botmux/data/sandboxes/s) is
    // deeper and must come after to carve the session back out.
    const p = join(buildMacScratchProfile({
      net: true,
      authorityRootDenies: ['/Users/u/.botmux'],
      writable: ['/Users/u/.botmux/data/sandboxes/s/clone/home', '/Users/u/.botmux/data/sandboxes/s/outbox'],
    }));
    const sealWrite = idx(p, '(deny file-write* (subpath "/Users/u/.botmux")');
    const sealRead = idx(p, '(deny file-read* (subpath "/Users/u/.botmux")');
    const reopen = idx(p, '(allow file-write* (subpath "/Users/u/.botmux/data/sandboxes/s/clone/home")');
    expect(sealWrite).toBeGreaterThan(0);
    expect(sealRead).toBeGreaterThan(0);
    expect(reopen).toBeGreaterThan(sealWrite);
    expect(reopen).toBeGreaterThan(sealRead);
  });

  it('keeps only the METADATA of sealed ancestors readable so realpath can reach the session tree', () => {
    // CODEX_HOME lives at <~/.botmux/data>/sandboxes/<sid>/clone/home/.codex;
    // canonicalizing it lstat()s every component, ~/.botmux included.
    const p = join(buildMacScratchProfile({
      net: true,
      authorityRootDenies: ['/Users/u/.botmux/data', '/Users/u/.botmux'],
      writable: ['/Users/u/.botmux/data/sandboxes/s/clone/home', '/Users/u/.botmux/data/sandboxes/s/outbox', '/private/tmp/x'],
      fileDenyPaths: ['/Users/u/.botmux/bots.json'],
    }));
    const ancestors = [
      '/Users/u/.botmux',
      '/Users/u/.botmux/data',
      '/Users/u/.botmux/data/sandboxes',
      '/Users/u/.botmux/data/sandboxes/s',
      '/Users/u/.botmux/data/sandboxes/s/clone',
    ];
    const seal = Math.max(
      idx(p, '(deny file-read* (subpath "/Users/u/.botmux"))'),
      idx(p, '(deny file-read* (subpath "/Users/u/.botmux/data"))'),
    );
    for (const dir of ancestors) {
      const rule = `(allow file-read-metadata (literal "${dir}"))`;
      expect(p).toContain(rule);
      expect(p.split(rule)).toHaveLength(2); // once, even though two roots cover it
      expect(idx(p, rule)).toBeGreaterThan(seal);
    }
    // Metadata only: never a content/subtree read grant on a sealed ancestor,
    // and nothing for paths outside the seal or for the user's HOME itself.
    for (const dir of ancestors) {
      expect(p).not.toContain(`(allow file-read* (subpath "${dir}"))`);
      expect(p).not.toContain(`(allow file-read* (literal "${dir}"))`);
    }
    expect(p).not.toContain('(allow file-read-metadata (literal "/Users/u"))');
    expect(p).not.toContain('(allow file-read-metadata (literal "/private/tmp"))');
    // Secrets stay sealed: the final file deny still comes last.
    expect(idx(p, '(deny file-read* (subpath "/Users/u/.botmux/bots.json"))'))
      .toBeGreaterThan(idx(p, '(allow file-read-metadata (literal "/Users/u/.botmux"))'));
  });

  it('still denies bots.json reads through the farm symlink (final file deny wins)', () => {
    const p = join(buildMacScratchProfile({
      net: true,
      authorityRootDenies: ['/Users/u/.botmux'],
      writable: ['/d/clone/home'],
      fileDenyPaths: ['/Users/u/.botmux/bots.json'],
    }));
    expect(p).toContain('(deny file-read* (subpath "/Users/u/.botmux/bots.json")');
    const fileDeny = idx(p, '(deny file-read* (subpath "/Users/u/.botmux/bots.json")');
    const rootSeal = idx(p, '(deny file-read* (subpath "/Users/u/.botmux")');
    expect(fileDeny).toBeGreaterThan(rootSeal);
  });

  it('write-seals symlink-degraded subtrees (read-native, write EPERM)', () => {
    const p = join(buildMacScratchProfile({
      net: true,
      writable: ['/d/clone/home'],
      fileWriteDenyPaths: ['/Users/u/.gitlog', '/Users/u/Library/Caches/claude-cli-nodejs'],
    }));
    expect(p).toContain('(deny file-write* (subpath "/Users/u/.gitlog")');
    expect(p).toContain('(deny file-write* (subpath "/Users/u/Library/Caches/claude-cli-nodejs")');
    // No read deny for a degraded-but-readable subtree.
    expect(p).not.toContain('(deny file-read* (subpath "/Users/u/.gitlog")');
  });

  it('grants host-real cache/temp areas (Foundation ignores HOME/TMPDIR)', () => {
    const p = join(buildMacScratchProfile({
      net: true,
      writable: [],
      hostWritable: ['/private/tmp', '/private/var/tmp', '/private/var/folders',
        '/Users/u/Library/Caches', '/Users/u/Library/Application Support', '/Users/u/Library/Logs'],
    }));
    expect(p).toContain('(allow file-write* (subpath "/private/tmp")');
    expect(p).toContain('(allow file-write* (subpath "/Users/u/Library/Application Support")');
  });

  it('claude MCP cache write-deny lands after the broad Caches allow', () => {
    const p = join(buildMacScratchProfile({
      net: true,
      hostWritable: ['/Users/u/Library/Caches'],
      fileWriteDenyPaths: ['/Users/u/Library/Caches/claude-cli-nodejs'],
    }));
    expect(idx(p, '(deny file-write* (subpath "/Users/u/Library/Caches/claude-cli-nodejs")'))
      .toBeGreaterThan(idx(p, '(allow file-write* (subpath "/Users/u/Library/Caches")'));
  });

  it('denies networking when net=false', () => {
    expect(join(buildMacScratchProfile({ net: false, writable: [] }))).toContain('(deny network*)');
    expect(join(buildMacScratchProfile({ net: true, writable: [] }))).not.toContain('(deny network*)');
  });

  it('adds literal connect grants for the MCP gateway socket', () => {
    const p = join(buildMacScratchProfile({ net: true, writable: [], mcpSocket: '/d/mcp.sock' }));
    expect(p).toContain('(allow file-write* (literal "/d/mcp.sock")');
    expect(p).toContain('(allow file-read* (literal "/d/mcp.sock")');
  });

  it('escapes quotes/backslashes and ignores non-absolute/garbage entries', () => {
    const p = join(buildMacScratchProfile({
      net: true,
      writable: ['/h/a"b'],
      authorityRootDenies: ['/h/c\\d', 'relative'],
      fileDenyPaths: ['', 'x'],
    }));
    expect(p).toContain('(allow file-write* (subpath "/h/a\\"b")');
    expect(p).toContain('(deny file-write* (subpath "/h/c\\\\d")');
    expect(p).not.toContain('relative');
  });
});

describe('macLarkKeystoreDenies (N1: scratch must seal macOS lark-cli keys)', () => {
  // Pure shape test (paths are existence-filtered, so on a Linux CI box none
  // exist and the list is empty — but the CANDIDATE shape is asserted here;
  // the real content assertion runs in the macOS darwin probe).
  it('unconditionally names the three macOS keystore directories (existence-independent)', () => {
    // Directory denies seal by subpath regardless of what exists, so they must
    // be emitted even for a missing home — covers files created after spawn.
    expect(macLarkKeystoreDenies('/Users/u')).toEqual([
      '/Users/u/Library/Application Support/lark-cli',
      '/Users/u/.lark-cli',
      '/Users/u/.lark-cli-bots',
    ]);
  });

  it('buildMacScratchProfile emits lark keystore denies read+write in stage 5', () => {
    const p = join(buildMacScratchProfile({
      net: true,
      writable: ['/clone/home'],
      homeRoot: '/Users/u',
      // a mac lark keystore handed in (as prepareMacScratchSandbox does)
      fileDenyPaths: ['/Users/u/Library/Application Support/lark-cli'],
    }), '');
    expect(p).toMatch(/deny file-read\* \(subpath "\/Users\/u\/Library\/Application Support\/lark-cli"\)/);
    expect(p).toMatch(/deny file-write\* \(subpath "\/Users\/u\/Library\/Application Support\/lark-cli"\)/);
    // and it comes AFTER the writable clone grant (last-match-wins)
    const writeGrant = idx(p, '(allow file-write* (subpath "/clone/home")');
    const readDeny = idx(p, '(deny file-read* (subpath "/Users/u/Library/Application Support/lark-cli")');
    expect(writeGrant).toBeGreaterThan(0);
    expect(readDeny).toBeGreaterThan(writeGrant);
  });

  it('remapMacScratchCliArgs remaps --data-dir inside host HOME to the COW clone and leaves external dirs untouched', () => {
    expect(remapMacScratchCliArgs(
      ['runner.js', '--data-dir', '/Users/u/.atomcode', '--cwd', '/Users/u/proj'],
      '/Users/u',
      '/clone/home',
    )).toEqual(['runner.js', '--data-dir', '/clone/home/.atomcode', '--cwd', '/Users/u/proj']);

    expect(remapMacScratchCliArgs(
      ['runner.js', '--data-dir', '/Users/u', '--permission', 'full'],
      '/Users/u',
      '/clone/home',
    )).toEqual(['runner.js', '--data-dir', '/clone/home', '--permission', 'full']);

    expect(remapMacScratchCliArgs(
      ['runner.js', '--data-dir', '/opt/custom-atomcode'],
      '/Users/u',
      '/clone/home',
    )).toEqual(['runner.js', '--data-dir', '/opt/custom-atomcode']);
  });

  it('remapMacScratchCliArgs maps Pi --session-dir into the same clone HOME', () => {
    expect(remapMacScratchCliArgs(
      ['pi', '--session-id', 'native-id', '--session-dir', '/Users/u/.pi/agent/sessions/botmux/adapter-id'],
      '/Users/u',
      '/clone/home',
    )).toEqual([
      'pi', '--session-id', 'native-id', '--session-dir', '/clone/home/.pi/agent/sessions/botmux/adapter-id',
    ]);
    expect(remapMacScratchCliArgs(
      ['pi', '--session-dir=/Users/u/.pi/agent/sessions/botmux/adapter-id'],
      '/Users/u',
      '/clone/home',
    )).toEqual(['pi', '--session-dir=/clone/home/.pi/agent/sessions/botmux/adapter-id']);
  });

  it('remapMacScratchCliArgs leaves oh-my-pi and other non-Pi session dirs untouched', () => {
    for (const args of [
      ['omp', '--session-dir', '/Users/u/.omp/sessions/adapter-id'],
      ['other-cli', '--session-dir=/Users/u/.config/other/session'],
    ]) {
      expect(remapMacScratchCliArgs(args, '/Users/u', '/clone/home')).toEqual(args);
    }
  });
});

describe('macOS scratch Qoder CLI support (.qoder COW clone, QODER_CONFIG_DIR, --config-dir, Seatbelt)', () => {
  it('includes .qoder in CORE_CLONE_HOME_DIRS alongside other core CLI state dirs', () => {
    expect(CORE_CLONE_HOME_DIRS.has('.qoder')).toBe(true);
    for (const dir of ['.atomcode', '.claude', '.codex', '.qoder', '.trae', '.trae-cn', '.claude-runtime', '.pi']) {
      expect(CORE_CLONE_HOME_DIRS.has(dir)).toBe(true);
    }
  });

  it('classifies .qoder as required core clone unless sealed by authorityRoots', () => {
    const authority = new Set(['/Users/u/.botmux']);
    expect(classifyMacScratchHomeDir('.qoder', '/Users/u/.qoder', authority)).toBe('clone-core');
    expect(classifyMacScratchHomeDir('.local', '/Users/u/.local', authority)).toBe('clone-besteffort');
    expect(classifyMacScratchHomeDir('.Trash', '/Users/u/.Trash', authority)).toBe('symlink-write-seal');
    expect(classifyMacScratchHomeDir('.cargo', '/Users/u/.cargo', authority)).toBe('symlink-write-seal');
    expect(classifyMacScratchHomeDir('Documents', '/Users/u/Documents', authority)).toBe('symlink-write-seal');

    // Explicit operator deny on ~/.qoder takes precedence over core clone (fail-closed).
    const deniedQoder = new Set(['/Users/u/.botmux', '/Users/u/.qoder']);
    expect(classifyMacScratchHomeDir('.qoder', '/Users/u/.qoder', deniedQoder)).toBe('authority-seal');
  });

  it('buildMacScratchEnv sets QODER_CONFIG_DIR inside homeCloneRoot and overrides pre-existing host values', () => {
    const env = buildMacScratchEnv({
      homeCloneRoot: '/Users/u/.botmux/data/sandboxes/s1/clone/home',
      tmp: '/Users/u/.botmux/data/sandboxes/s1/tmp',
      dataDir: '/Users/u/.botmux/data',
      outbox: '/Users/u/.botmux/data/sandboxes/s1/outbox',
      shimBin: '/Users/u/.botmux/data/sandboxes/s1/shimbin',
      hostEnv: {
        PATH: '/Users/u/.local/bin:/usr/bin:/bin',
        QODER_CONFIG_DIR: '/Users/u/.qoder',
        HTTP_PROXY: 'http://127.0.0.1:7890',
        BOTMUX_DAEMON_IPC_PORT: '19234',
      },
      mcpSocket: '/Users/u/.botmux/data/mcp.sock',
    });

    expect(env.HOME).toBe('/Users/u/.botmux/data/sandboxes/s1/clone/home');
    expect(env.QODER_CONFIG_DIR).toBe('/Users/u/.botmux/data/sandboxes/s1/clone/home/.qoder');
    expect(env.ATOMCODE_HOME).toBe('/Users/u/.botmux/data/sandboxes/s1/clone/home/.atomcode');
    expect(env.CODEX_HOME).toBe('/Users/u/.botmux/data/sandboxes/s1/clone/home/.codex');
    expect(env.TRAE_HOME).toBe('/Users/u/.botmux/data/sandboxes/s1/clone/home/.trae');
    expect(env.PATH).toBe('/Users/u/.botmux/data/sandboxes/s1/shimbin:/Users/u/.local/bin:/usr/bin:/bin');
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7890');
    expect(env.BOTMUX_DAEMON_IPC_PORT).toBe('19234');

    // Simulating worker.ts `Object.assign(childEnv, sbx.env)` ensures a pre-existing
    // host QODER_CONFIG_DIR is always redirected to the COW clone.
    const childEnv: Record<string, string> = {
      QODER_CONFIG_DIR: '/Users/u/custom-host-qoder',
      QODER_PAT: 'pat-preserved',
    };
    Object.assign(childEnv, env);
    expect(childEnv.QODER_CONFIG_DIR).toBe('/Users/u/.botmux/data/sandboxes/s1/clone/home/.qoder');
    expect(childEnv.QODER_PAT).toBe('pat-preserved');
  });

  it('remapMacScratchCliArgs remaps qoder-runner --config-dir inside host HOME while preserving --qoder-bin and --cwd', () => {
    expect(remapMacScratchCliArgs(
      [
        'qoder-runner.js',
        '--qoder-bin', '/Users/u/.local/bin/qodercli',
        '--config-dir', '/Users/u/.qoder',
        '--cwd', '/Users/u/proj',
        '--permission-mode', 'yolo',
      ],
      '/Users/u',
      '/clone/home',
    )).toEqual([
      'qoder-runner.js',
      '--qoder-bin', '/Users/u/.local/bin/qodercli',
      '--config-dir', '/clone/home/.qoder',
      '--cwd', '/Users/u/proj',
      '--permission-mode', 'yolo',
    ]);

    // Binary living directly inside ~/.qoder/bin stays untouched while --config-dir remaps.
    expect(remapMacScratchCliArgs(
      [
        'qoder-runner.js',
        '--qoder-bin', '/Users/u/.qoder/bin/qodercli/qodercli-1.1.103',
        '--config-dir', '/Users/u/.qoder/profile-a',
      ],
      '/Users/u',
      '/clone/home',
    )).toEqual([
      'qoder-runner.js',
      '--qoder-bin', '/Users/u/.qoder/bin/qodercli/qodercli-1.1.103',
      '--config-dir', '/clone/home/.qoder/profile-a',
    ]);

    // Supports `--flag=value` syntax for both --config-dir and --data-dir.
    expect(remapMacScratchCliArgs(
      ['qoder-runner.js', '--config-dir=/Users/u/.qoder', '--data-dir=/Users/u/.atomcode'],
      '/Users/u',
      '/clone/home',
    )).toEqual([
      'qoder-runner.js',
      '--config-dir=/clone/home/.qoder',
      '--data-dir=/clone/home/.atomcode',
    ]);

    // Exact homeReal, sibling prefix collision, external dir, empty/relative/dangling edge cases.
    expect(remapMacScratchCliArgs(
      ['qoder-runner.js', '--config-dir', '/Users/u'],
      '/Users/u',
      '/clone/home',
    )).toEqual(['qoder-runner.js', '--config-dir', '/clone/home']);

    expect(remapMacScratchCliArgs(
      ['qoder-runner.js', '--config-dir', '/Users/user2/.qoder'],
      '/Users/u',
      '/clone/home',
    )).toEqual(['qoder-runner.js', '--config-dir', '/Users/user2/.qoder']);

    expect(remapMacScratchCliArgs(
      ['qoder-runner.js', '--config-dir', '/opt/custom-qoder'],
      '/Users/u',
      '/clone/home',
    )).toEqual(['qoder-runner.js', '--config-dir', '/opt/custom-qoder']);

    expect(remapMacScratchCliArgs(
      ['qoder-runner.js', '--config-dir', '', '--data-dir', '.qoder', '--config-dir'],
      '/Users/u',
      '/clone/home',
    )).toEqual(['qoder-runner.js', '--config-dir', '', '--data-dir', '.qoder', '--config-dir']);
  });

  it('remapMacScratchCliArgs handles symlinked and not-yet-existing host ~/.qoder paths on disk', () => {
    const tmpRoot = realpathSync(mkdtempSync(pathJoin(tmpdir(), 'botmux-mac-scratch-qoder-')));
    try {
      const fakeHome = pathJoin(tmpRoot, 'home');
      const cloneHome = pathJoin(tmpRoot, 'clone', 'home');
      mkdirSync(fakeHome, { recursive: true });

      // Missing host ~/.qoder still remaps cleanly into cloneHome/.qoder.
      const missingQoder = pathJoin(fakeHome, '.qoder');
      expect(remapMacScratchCliArgs(
        ['qoder-runner.js', '--config-dir', missingQoder],
        fakeHome,
        cloneHome,
      )).toEqual(['qoder-runner.js', '--config-dir', pathJoin(cloneHome, '.qoder')]);

      // Existing host ~/.qoder referenced through a symlink canonicalizes and remaps.
      mkdirSync(missingQoder, { recursive: true });
      const symlinkAlias = pathJoin(tmpRoot, 'qoder-link');
      symlinkSync(missingQoder, symlinkAlias);
      expect(remapMacScratchCliArgs(
        ['qoder-runner.js', '--config-dir', symlinkAlias],
        fakeHome,
        cloneHome,
      )).toEqual(['qoder-runner.js', '--config-dir', pathJoin(cloneHome, '.qoder')]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('Seatbelt profile allows executing host ~/.qoder/bin (and ~/.local/bin symlink) while sealing writes to COW homeCloneRoot', () => {
    const cloneHome = '/Users/u/.botmux/data/sandboxes/s1/clone/home';
    const p = join(buildMacScratchProfile({
      net: true,
      authorityRootDenies: ['/Users/u/.botmux/data', '/Users/u/.botmux'],
      writable: [cloneHome, '/Users/u/.botmux/data/sandboxes/s1/tmp', '/Users/u/.botmux/data/sandboxes/s1/outbox'],
      fileDenyPaths: ['/Users/u/.botmux/bots.json', ...macLarkKeystoreDenies('/Users/u')],
      // Even when ~/.local degrades to a write-sealed symlink, reading/following
      // ~/.local/bin/qodercli -> ~/.qoder/bin/qodercli/qodercli-<ver> stays allowed.
      fileWriteDenyPaths: ['/Users/u/.local'],
    }));

    expect(p).toContain('(allow default)');
    expect(p).toContain('(allow process*)');
    expect(p).toContain('(deny file-write*)');
    // Host ~/.qoder and ~/.local are never read-denied (binary exec stays allowed),
    // while writes to degraded ~/.local are write-denied.
    expect(p).not.toContain('(deny file-read* (subpath "/Users/u/.qoder")');
    expect(p).not.toContain('(deny file-read* (subpath "/Users/u/.local")');
    expect(p).toContain('(deny file-write* (subpath "/Users/u/.local")');
    // Cloned home (including cloneHome/.qoder and cloneHome/.qoder/bin) is reopened R+W after .botmux seal.
    const sealBotmux = idx(p, '(deny file-read* (subpath "/Users/u/.botmux"))');
    const allowCloneRead = idx(p, `(allow file-read* (subpath "${cloneHome}"))`);
    const allowCloneWrite = idx(p, `(allow file-write* (subpath "${cloneHome}"))`);
    expect(allowCloneRead).toBeGreaterThan(sealBotmux);
    expect(allowCloneWrite).toBeGreaterThan(sealBotmux);
    // Sealed ancestors retain metadata-read so realpath(QODER_CONFIG_DIR) succeeds.
    expect(p).toContain('(allow file-read-metadata (literal "/Users/u/.botmux"))');
    expect(p).toContain('(allow file-read-metadata (literal "/Users/u/.botmux/data/sandboxes/s1/clone"))');
  });
});

describe('macOS scratch Qoder non-standard config root (R2 P2: actual root must land in a session clone)', () => {
  // Same canonicalizer semantics as the module's internal one: realpath when
  // the path exists, lexical resolve otherwise (the module injects its own).
  const canon = (p: string): string => {
    try { return realpathSync(p); } catch { return pathResolve(p); }
  };

  it('planMacQoderConfigRoot reuses the farm core clone only for the real default ~/.qoder', () => {
    const args = ['qoder-runner.js', '--qoder-bin', '/usr/local/bin/qodercli', '--config-dir', '/Users/u/.qoder'];
    const plan = planMacQoderConfigRoot({
      cliArgs: args,
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmQoderCoreCloneReady: true,
      canonical: canon,
    });
    expect(plan).toEqual({
      hostRoot: '/Users/u/.qoder',
      cloneRoot: '/sess/clone/home/.qoder',
      reuseFarmCoreClone: true,
    });

    // The farm entry is a symlink/missing (e.g. ~/.qoder itself is a link):
    // the standard core clone is not a real directory → dedicated required clone.
    const planNoFarm = planMacQoderConfigRoot({
      cliArgs: args,
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmQoderCoreCloneReady: false,
      canonical: canon,
    });
    expect(planNoFarm?.reuseFarmCoreClone).toBe(false);
    expect(planNoFarm?.cloneRoot).toBe('/sess/qoder-config');
  });

  it('planMacQoderConfigRoot projects every non-default root to a dedicated session clone', () => {
    const cases: Array<{ label: string; arg: string; expectedHost: string }> = [
      { label: 'custom dot-dir under HOME', arg: '/Users/u/.qoder-custom', expectedHost: '/Users/u/.qoder-custom' },
      { label: 'custom non-dot dir under HOME', arg: '/Users/u/qoder-custom', expectedHost: '/Users/u/qoder-custom' },
      { label: 'external /private/tmp root', arg: '/private/tmp/qoder-custom', expectedHost: '/private/tmp/qoder-custom' },
      { label: 'external /opt root', arg: '/opt/qoder-custom', expectedHost: '/opt/qoder-custom' },
      // Scenario C: the adapter canonicalizes a symlinked ~/.qoder to its target.
      { label: 'symlinked ~/.qoder target', arg: '/Users/u/.qoder-store', expectedHost: '/Users/u/.qoder-store' },
      // `--flag=value` form is parsed too.
      { label: 'equals form', arg: '/Users/u/.qoder-profile-a', expectedHost: '/Users/u/.qoder-profile-a' },
    ];
    for (const c of cases) {
      const cliArgs = c.label === 'equals form'
        ? ['qoder-runner.js', `--config-dir=${c.arg}`]
        : ['qoder-runner.js', '--config-dir', c.arg];
      const plan = planMacQoderConfigRoot({
        cliArgs,
        homeReal: '/Users/u',
        homeCloneRoot: '/sess/clone/home',
        sessionRoot: '/sess',
        // Even when the standard ~/.qoder core clone is ready, a different root
        // must not be aliased onto it.
        farmQoderCoreCloneReady: true,
        canonical: canon,
      });
      expect(plan?.hostRoot, c.label).toBe(c.expectedHost);
      expect(plan?.cloneRoot, c.label).toBe('/sess/qoder-config');
      expect(plan?.reuseFarmCoreClone, c.label).toBe(false);
    }
  });

  it('planMacQoderConfigRoot returns null when no absolute --config-dir is present', () => {
    expect(planMacQoderConfigRoot({
      cliArgs: ['qoder-runner.js', '--qoder-bin', 'qodercli'],
      homeReal: '/Users/u', homeCloneRoot: '/c/h', sessionRoot: '/s', farmQoderCoreCloneReady: true, canonical: canon,
    })).toBeNull();
    expect(planMacQoderConfigRoot({
      cliArgs: ['qoder-runner.js', '--config-dir', '.qoder'],
      homeReal: '/Users/u', homeCloneRoot: '/c/h', sessionRoot: '/s', farmQoderCoreCloneReady: true, canonical: canon,
    })).toBeNull();
    expect(planMacQoderConfigRoot({
      cliArgs: ['qoder-runner.js', '--config-dir'],
      homeReal: '/Users/u', homeCloneRoot: '/c/h', sessionRoot: '/s', farmQoderCoreCloneReady: true, canonical: canon,
    })).toBeNull();
    expect(extractMacCliFlagValue(['a', '--config-dir', '/x'], '--config-dir')).toBe('/x');
    expect(extractMacCliFlagValue(['a', '--config-dir=/y'], '--config-dir')).toBe('/y');
    expect(extractMacCliFlagValue(['a', '--config-dir'], '--config-dir')).toBeUndefined();
  });

  it('rewriteMacCliFlagValue rewrites both argv forms and leaves unrelated args intact', () => {
    expect(rewriteMacCliFlagValue(
      ['qoder-runner.js', '--config-dir', '/Users/u/.qoder-custom', '--cwd', '/p'],
      '--config-dir', '/sess/qoder-config',
    )).toEqual(['qoder-runner.js', '--config-dir', '/sess/qoder-config', '--cwd', '/p']);
    expect(rewriteMacCliFlagValue(
      ['qoder-runner.js', '--config-dir=/Users/u/.qoder-custom', '--permission-mode', 'yolo'],
      '--config-dir', '/sess/qoder-config',
    )).toEqual(['qoder-runner.js', '--config-dir=/sess/qoder-config', '--permission-mode', 'yolo']);
    // Dangling flag / absent flag: no crash, no change.
    expect(rewriteMacCliFlagValue(['qoder-runner.js', '--config-dir'], '--config-dir', '/x'))
      .toEqual(['qoder-runner.js', '--config-dir']);
    const original = ['qoder-runner.js', '--cwd', '/p'];
    expect(rewriteMacCliFlagValue(original, '--config-dir', '/x')).toEqual(original);
  });

  it('buildMacScratchEnv points QODER_CONFIG_DIR at the planned clone when given one', () => {
    const env = buildMacScratchEnv({
      homeCloneRoot: '/sess/clone/home',
      tmp: '/sess/tmp',
      dataDir: '/data',
      outbox: '/sess/outbox',
      shimBin: '/sess/shimbin',
      qoderConfigDir: '/sess/qoder-config',
      hostEnv: { PATH: '/usr/bin' },
    });
    expect(env.QODER_CONFIG_DIR).toBe('/sess/qoder-config');
    const def = buildMacScratchEnv({
      homeCloneRoot: '/sess/clone/home',
      tmp: '/sess/tmp',
      dataDir: '/data',
      outbox: '/sess/outbox',
      shimBin: '/sess/shimbin',
      hostEnv: { PATH: '/usr/bin' },
    });
    expect(def.QODER_CONFIG_DIR).toBe('/sess/clone/home/.qoder');
  });

  /**
   * Composition regression for review finding 6208398193 P2: materialise the
   * real symlink-farm layout on a temp filesystem, run the SAME pure steps
   * prepare runs (classify farm → plan root → materialise required clone →
   * lexical remap → authoritative flag rewrite), then apply qoder-runner's
   * flag-over-env precedence and resolve the final realpath. The effective
   * config root MUST be inside the session clone tree; the pre-fix lexical-only
   * composition is asserted as the negative control (it resolves back to host).
   */
  it.each([
    {
      label: 'custom dot-dir ~/.qoder-custom',
      layout: (home: string) => {
        mkdirSync(pathJoin(home, '.qoder'), { recursive: true });
        writeFileSync(pathJoin(home, '.qoder', 'default-state'), 'd');
        mkdirSync(pathJoin(home, '.qoder-custom'), { recursive: true });
        writeFileSync(pathJoin(home, '.qoder-custom', 'STATE'), 'custom-dot\n');
        return { adapterArg: pathJoin(home, '.qoder-custom'), hostRoot: pathJoin(home, '.qoder-custom') };
      },
    },
    {
      label: 'custom non-dot ~/qoder-custom',
      layout: (home: string) => {
        mkdirSync(pathJoin(home, '.qoder'), { recursive: true });
        mkdirSync(pathJoin(home, 'qoder-custom'), { recursive: true });
        writeFileSync(pathJoin(home, 'qoder-custom', 'STATE'), 'custom-nondot\n');
        return { adapterArg: pathJoin(home, 'qoder-custom'), hostRoot: pathJoin(home, 'qoder-custom') };
      },
    },
    {
      label: 'symlinked ~/.qoder -> in-home .qoder-store',
      layout: (home: string) => {
        mkdirSync(pathJoin(home, '.qoder-store'), { recursive: true });
        writeFileSync(pathJoin(home, '.qoder-store', 'STATE'), 'store\n');
        symlinkSync(pathJoin(home, '.qoder-store'), pathJoin(home, '.qoder'));
        // The adapter canonicalizes the symlinked config dir (qodercli.ts).
        return { adapterArg: realpathSync(pathJoin(home, '.qoder')), hostRoot: realpathSync(pathJoin(home, '.qoder-store')) };
      },
    },
  ])('composition: $label ends in a session clone, not the host', ({ layout }) => {
    const root = realpathSync(mkdtempSync(pathJoin(tmpdir(), 'pr4646-r3-compose-')));
    const home = pathJoin(root, 'home');
    const sessionRoot = pathJoin(root, 'session');
    const cloneHome = pathJoin(sessionRoot, 'clone', 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(cloneHome, { recursive: true });
    try {
      const { adapterArg, hostRoot } = layout(home);

      // Materialise the farm exactly like prepare's loop (classifier + actions).
      const degraded = new Set<string>();
      for (const ent of readdirSync(home, { withFileTypes: true })) {
        const realEntry = pathJoin(home, ent.name);
        const linkInClone = pathJoin(cloneHome, ent.name);
        if (ent.isSymbolicLink()) {
          symlinkSync(readlinkSync(realEntry), linkInClone);
          continue;
        }
        if (!ent.isDirectory()) continue;
        const policy = classifyMacScratchHomeDir(ent.name, realEntry, new Set());
        if (policy === 'clone-core' || policy === 'clone-besteffort') {
          cpSync(realEntry, linkInClone, { recursive: true });
        } else {
          symlinkSync(realEntry, linkInClone);
          if (policy === 'symlink-write-seal') degraded.add(realEntry);
        }
      }
      const farmQoderReady = (() => {
        try { const st = lstatSync(pathJoin(cloneHome, '.qoder')); return st.isDirectory() && !st.isSymbolicLink(); }
        catch { return false; }
      })();

      // --- Fixed composition (the prepare wiring) ---
      const plan = planMacQoderConfigRoot({
        cliArgs: ['qoder-runner.js', '--config-dir', adapterArg],
        homeReal: home,
        homeCloneRoot: cloneHome,
        sessionRoot,
        farmQoderCoreCloneReady: farmQoderReady,
        canonical: canon,
      });
      expect(plan).not.toBeNull();
      if (!plan!.reuseFarmCoreClone) {
        // prepare's cloneOrDegrade('core') on Mac uses cp -cR; cpSync stands in
        // for the COW materialisation in this Linux test.
        cpSync(plan!.hostRoot, plan!.cloneRoot, { recursive: true });
      }
      const remapped = remapMacScratchCliArgs(['qoder-runner.js', '--config-dir', adapterArg], home, cloneHome);
      const finalArgs = rewriteMacCliFlagValue(remapped, '--config-dir', plan!.cloneRoot);
      const finalCfg = extractMacCliFlagValue(finalArgs, '--config-dir')!;
      // qoder-runner.ts: configDir = resolve(rawConfigDir); the native CLI then
      // resolves symlinks via realpath on file access.
      const finalReal = realpathSync(pathResolve(finalCfg));
      const realSession = realpathSync(sessionRoot);
      expect(finalReal.startsWith(realSession + pathJoin('/')) || finalReal === realSession).toBe(true);
      expect(finalReal.startsWith(realpathSync(home))).toBe(false);
      // The cloned root carries the pre-existing config state (auth/sessions).
      expect(realpathSync(pathJoin(finalReal, 'STATE'))).toBeTruthy();

      // The generated profile must grant write to the dedicated clone.
      const profile = buildMacScratchProfile({
        net: true,
        writable: [cloneHome, pathJoin(sessionRoot, 'tmp'), pathJoin(sessionRoot, 'outbox'), plan!.cloneRoot],
        fileWriteDenyPaths: [...degraded],
      });
      expect(profile).toContain(`(allow file-write* (subpath "${plan!.cloneRoot}"))`);

      // --- Negative control: the PR-head lexical-only remap (no authoritative
      // rewrite) lets the runner's effective root resolve back to the host. ---
      const oldCfg = extractMacCliFlagValue(remapped, '--config-dir')!;
      const oldReal = realpathSync(pathResolve(oldCfg));
      expect(oldReal.startsWith(realpathSync(home))).toBe(true);
      expect(oldReal.startsWith(realpathSync(cloneHome))).toBe(false);
      // And the farm profile explicitly write-seals that host root.
      const oldProfile = buildMacScratchProfile({
        net: true,
        writable: [cloneHome],
        fileWriteDenyPaths: [...degraded],
      });
      expect(oldProfile).toContain(`(deny file-write* (subpath "${hostRoot}"))`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('macOS scratch Qoder sealed-root guard (R3 P1: dedicated clone must not reopen deny boundaries)', () => {
  const sealed = [
    '/Users/u/.botmux',
    '/Users/u/.botmux/data',
    '/Users/u/.qoder',
    '/Users/u/Library/Application Support/lark-cli',
    '/Users/u/.lark-cli',
    '/Users/u/.local/share/bytedcli/data',
  ];

  it('returns the overlapping sealed root for exact and nested containment in both directions', () => {
    // qoder root IS a sealed root (explicitly denied ~/.qoder).
    expect(findMacQoderSealedOverlap('/Users/u/.qoder', sealed)).toBe('/Users/u/.qoder');
    // qoder root INSIDE a sealed authority root (QODER_CONFIG_DIR under ~/.botmux).
    expect(findMacQoderSealedOverlap('/Users/u/.botmux/qoder-cfg', sealed)).toBe('/Users/u/.botmux');
    expect(findMacQoderSealedOverlap('/Users/u/.botmux/data/qoder', sealed)).toBe('/Users/u/.botmux/data');
    // a sealed path INSIDE the qoder root (denied secret subtree of ~/.qoder).
    expect(findMacQoderSealedOverlap('/Users/u/.qoder', ['/Users/u/.qoder/.auth-user.json'])).toBe('/Users/u/.qoder/.auth-user.json');
    // trailing-separator tolerance.
    expect(findMacQoderSealedOverlap('/Users/u/.qoder/', ['/Users/u/.qoder'])).toBe('/Users/u/.qoder');
  });

  it('handles the root separator / in both containment directions (R4 P2)', () => {
    // hostRoot is `/` (e.g. QODER_CONFIG_DIR=/): every sealed root is inside it.
    expect(findMacQoderSealedOverlap('/', ['/Users/u/.botmux', '/Users/u/Library/Application Support/lark-cli']))
      .toBe('/Users/u/Library/Application Support/lark-cli'); // longest match
    // sealedRoot is `/`: every config root is inside the seal.
    expect(findMacQoderSealedOverlap('/Users/u/.qoder', ['/'])).toBe('/');
    expect(findMacQoderSealedOverlap('/Users/u/.botmux/qoder-cfg', ['/'])).toBe('/');
    // Exact root equality.
    expect(findMacQoderSealedOverlap('/', ['/'])).toBe('/');
    // The helper itself must not build a `//` prefix for parent `/`.
    expect(isMacPathWithin('/Users/u/.qoder', '/')).toBe(true);
    expect(isMacPathWithin('/', '/Users/u/.botmux')).toBe(false);
    expect(isMacPathWithin('/Users/u/.qoder', '/Users/u')).toBe(true);
    expect(isMacPathWithin('/Users/u2/.qoder', '/Users/u')).toBe(false);
    expect(isMacPathWithin('/Users/u', '/Users/u')).toBe(true);
    // R5 nit: trailing separator on either side normalizes to the same dir.
    expect(isMacPathWithin('/Users/u', '/Users/u/')).toBe(true);
    expect(isMacPathWithin('/Users/u/', '/Users/u')).toBe(true);
  });

  it('R5 farm self-recursion shape: .qoder core clone target is inside its source when SESSION_DATA_DIR=~/.qoder', () => {
    // Encodes review #6208733766's shape at the pure seams the Linux suite
    // can execute (prepare itself is darwin-gated; the Mac probe section 11
    // exercises the wired cloneOrDegrade sink end-to-end).
    const home = '/Users/u';
    const sid = 's1';
    // prepare: dataDir = SESSION_DATA_DIR = ~/.qoder; sessionRoot =
    // <dataDir>/sandboxes/<sid>; farm target = <sessionRoot>/clone/home/.qoder.
    const dataDir = `${home}/.qoder`;
    const sessionRoot = `${dataDir}/sandboxes/${sid}`;
    const homeCloneRoot = `${sessionRoot}/clone/home`;
    const farmSrc = `${home}/.qoder`;
    const farmDst = `${homeCloneRoot}/.qoder`;
    // addAuthority(dirname(dataDir)) yields HOME itself, which addAuthority
    // skips (c === homeReal), so authorityRoots has no .qoder entry.
    const authorityRoots = new Set<string>([`${home}/.botmux`]);
    expect(classifyMacScratchHomeDir('.qoder', farmSrc, authorityRoots)).toBe('clone-core');
    // The cloneOrDegrade sink guard condition must fire (destination inside source).
    expect(isMacPathWithin(farmDst, farmSrc)).toBe(true);
    // Normal deployment (dataDir under ~/.botmux/data) is not self-contained.
    const normalDst = `${home}/.botmux/data/sandboxes/${sid}/clone/home/.qoder`;
    expect(isMacPathWithin(normalDst, farmSrc)).toBe(false);
    // The dedicated qoder-config layout from the R2 fix is also disjoint.
    const dedicatedDst = `${home}/.botmux/data/sandboxes/${sid}/qoder-config`;
    expect(isMacPathWithin(dedicatedDst, farmSrc)).toBe(false);
  });

  it('is disjoint for the normal deployment seal set when qoder uses the default root', () => {
    // The production seal set does NOT include ~/.qoder unless an operator deny
    // or secret enumeration puts it there; the default qoder root must pass.
    const normalSeals = [
      '/Users/u/.botmux',
      '/Users/u/.botmux/data',
      '/Users/u/Library/Application Support/lark-cli',
      '/Users/u/.lark-cli',
      '/Users/u/.lark-cli-bots',
      '/Users/u/.local/share/bytedcli/data',
    ];
    expect(findMacQoderSealedOverlap('/Users/u/.qoder', normalSeals)).toBeNull();
    // R2 custom roots (write-sealed farm dirs, NOT read+write credential seals) pass.
    expect(findMacQoderSealedOverlap('/Users/u/.qoder-custom', normalSeals)).toBeNull();
    expect(findMacQoderSealedOverlap('/Users/u/qoder-custom', normalSeals)).toBeNull();
    expect(findMacQoderSealedOverlap('/private/tmp/qoder-custom', normalSeals)).toBeNull();
    expect(findMacQoderSealedOverlap('/opt/qoder-custom', normalSeals)).toBeNull();
  });

  it('ignores empty/relative/non-absolute inputs', () => {
    expect(findMacQoderSealedOverlap('', sealed)).toBeNull();
    expect(findMacQoderSealedOverlap('.qoder', sealed)).toBeNull();
    expect(findMacQoderSealedOverlap('/Users/u/.qoder', ['', 'relative/path', '/tmp/other'])).toBeNull();
  });

  it('fails closed end-to-end at the planning seam for the R3 probe shapes', () => {
    // Mirrors the prepare wiring: plan the root, then the guard decides. The
    // three R3 P1 probe shapes must all be rejected before any clone.
    const p1Shapes: Array<{ host: string; seals: string[] }> = [
      { host: '/home/u/.qoder', seals: ['/home/u/.botmux', '/home/u/.qoder'] },
      { host: '/home/u/.qoder', seals: ['/home/u/.botmux', '/home/u/.qoder/.auth-user.json'] },
      { host: '/home/u/.botmux', seals: ['/home/u/.botmux'] },
      { host: '/home/u/.botmux/qoder-cfg', seals: ['/home/u/.botmux'] },
    ];
    for (const s of p1Shapes) {
      expect(findMacQoderSealedOverlap(s.host, s.seals), s.host).not.toBeNull();
    }
    // The five R2 legit shapes stay allowed.
    const legit = ['/home/u/.qoder', '/home/u/.qoder-custom', '/home/u/qoder-custom', '/private/tmp/qoder-custom', '/opt/qoder-custom'];
    const legitSeals = ['/home/u/.botmux', '/home/u/Library/Application Support/lark-cli'];
    for (const h of legit) {
      expect(findMacQoderSealedOverlap(h, legitSeals), h).toBeNull();
    }
  });
});

describe('macOS scratch AtomCode config root (PR-2C: custom/symlinked ATOMCODE_HOME & --data-dir parity)', () => {
  const canon = (p: string): string => {
    try { return realpathSync(p); } catch { return pathResolve(p); }
  };

  it('planMacAtomcodeConfigRoot reuses farm core clone only for real default ~/.atomcode', () => {
    const args = ['atomcode-runner.js', '--atomcode-bin', '/usr/local/bin/atomcode', '--data-dir', '/Users/u/.atomcode'];
    const plan = planMacAtomcodeConfigRoot({
      cliArgs: args,
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmAtomcodeCoreCloneReady: true,
      canonical: canon,
    });
    expect(plan).toEqual({
      hostRoot: '/Users/u/.atomcode',
      cloneRoot: '/sess/clone/home/.atomcode',
      reuseFarmCoreClone: true,
    });

    // Tilde-form default ~/.atomcode also reuses the ready farm core clone.
    const tildeDefault = planMacAtomcodeConfigRoot({
      cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/usr/local/bin/atomcode', '--data-dir', '~/.atomcode'],
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmAtomcodeCoreCloneReady: true,
      canonical: canon,
    });
    expect(tildeDefault).toEqual({
      hostRoot: '/Users/u/.atomcode',
      cloneRoot: '/sess/clone/home/.atomcode',
      reuseFarmCoreClone: true,
    });

    // When farm .atomcode is not a real dir (e.g. ~/.atomcode is a symlink or missing),
    // must plan a dedicated session-owned clone rather than reuse a farm symlink.
    const planNoFarm = planMacAtomcodeConfigRoot({
      cliArgs: args,
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmAtomcodeCoreCloneReady: false,
      canonical: canon,
    });
    expect(planNoFarm).toEqual({
      hostRoot: '/Users/u/.atomcode',
      cloneRoot: '/sess/atomcode-config',
      reuseFarmCoreClone: false,
    });
  });

  it('planMacAtomcodeConfigRoot resolves custom roots under $HOME, outside $HOME, via --data-dir or ATOMCODE_HOME (~ expansion)', () => {
    const flagCases: Array<{ label: string; cliArgs: string[]; expectedHost: string }> = [
      {
        label: 'custom dot-dir under HOME',
        cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true', '--data-dir', '/Users/u/.atomcode-custom'],
        expectedHost: '/Users/u/.atomcode-custom',
      },
      {
        label: 'custom non-dot dir under HOME',
        cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true', '--data-dir', '/Users/u/my-atomcode'],
        expectedHost: '/Users/u/my-atomcode',
      },
      {
        label: 'tilde-expanded custom dir via --data-dir',
        cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true', '--data-dir', '~/my-atomcode'],
        expectedHost: '/Users/u/my-atomcode',
      },
      {
        label: 'equals-form custom external dir',
        cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true', '--data-dir=/opt/atomcode'],
        expectedHost: '/opt/atomcode',
      },
      {
        label: 'external /private/tmp dir',
        cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true', '--data-dir', '/private/tmp/atomcode'],
        expectedHost: '/private/tmp/atomcode',
      },
    ];
    for (const c of flagCases) {
      const plan = planMacAtomcodeConfigRoot({
        cliArgs: c.cliArgs,
        homeReal: '/Users/u',
        homeCloneRoot: '/sess/clone/home',
        sessionRoot: '/sess',
        farmAtomcodeCoreCloneReady: true,
        canonical: canon,
      });
      expect(plan, c.label).toEqual({
        hostRoot: c.expectedHost,
        cloneRoot: '/sess/atomcode-config',
        reuseFarmCoreClone: false,
      });
    }

    // Env-driven ATOMCODE_HOME (no --data-dir flag) with ~ expansion.
    const envTilde = planMacAtomcodeConfigRoot({
      cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true'],
      hostEnv: { ATOMCODE_HOME: '~/my-atomcode' },
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmAtomcodeCoreCloneReady: true,
      canonical: canon,
    });
    expect(envTilde).toEqual({
      hostRoot: '/Users/u/my-atomcode',
      cloneRoot: '/sess/atomcode-config',
      reuseFarmCoreClone: false,
    });

    // Env-driven ATOMCODE_HOME outside $HOME.
    const envExternal = planMacAtomcodeConfigRoot({
      cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true'],
      hostEnv: { ATOMCODE_HOME: '/opt/atomcode' },
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmAtomcodeCoreCloneReady: true,
      canonical: canon,
    });
    expect(envExternal).toEqual({
      hostRoot: '/opt/atomcode',
      cloneRoot: '/sess/atomcode-config',
      reuseFarmCoreClone: false,
    });

    // --data-dir takes precedence over hostEnv.ATOMCODE_HOME (matching atomcode-runner.ts).
    const flagOverEnv = planMacAtomcodeConfigRoot({
      cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true', '--data-dir', '/opt/from-flag'],
      hostEnv: { ATOMCODE_HOME: '/opt/from-env' },
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmAtomcodeCoreCloneReady: true,
      canonical: canon,
    });
    expect(flagOverEnv).toEqual({
      hostRoot: '/opt/from-flag',
      cloneRoot: '/sess/atomcode-config',
      reuseFarmCoreClone: false,
    });

    // Default ~/.atomcode fallback when invoking atomcode-runner or atomcode binary without flag/env.
    const defaultFromRunner = planMacAtomcodeConfigRoot({
      cliArgs: ['__atomcode-runner', '--atomcode-bin', '/usr/local/bin/atomcode'],
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmAtomcodeCoreCloneReady: true,
      canonical: canon,
    });
    expect(defaultFromRunner).toEqual({
      hostRoot: '/Users/u/.atomcode',
      cloneRoot: '/sess/clone/home/.atomcode',
      reuseFarmCoreClone: true,
    });

    const defaultFromBin = planMacAtomcodeConfigRoot({
      cliBin: '/usr/local/bin/atomcode',
      cliArgs: ['acp'],
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmAtomcodeCoreCloneReady: false,
      canonical: canon,
    });
    expect(defaultFromBin).toEqual({
      hostRoot: '/Users/u/.atomcode',
      cloneRoot: '/sess/atomcode-config',
      reuseFarmCoreClone: false,
    });
  });

  it('planMacAtomcodeConfigRoot ignores MiniMax --data-dir, unrelated CLIs, and relative/empty values', () => {
    // MiniMax also uses --data-dir for MINIMAX_DATA_DIR — never hijack it as AtomCode.
    expect(planMacAtomcodeConfigRoot({
      cliArgs: ['minimax-runner.js', '--mcode-bin', '/usr/local/bin/mcode', '--data-dir', '/Users/u/.minimax'],
      homeReal: '/Users/u', homeCloneRoot: '/c/h', sessionRoot: '/s', farmAtomcodeCoreCloneReady: true, canonical: canon,
    })).toBeNull();
    expect(planMacAtomcodeConfigRoot({
      cliArgs: ['__minimax-runner', '--mcode-bin=/usr/local/bin/mcode', '--data-dir=/Users/u/.minimax'],
      homeReal: '/Users/u', homeCloneRoot: '/c/h', sessionRoot: '/s', farmAtomcodeCoreCloneReady: true, canonical: canon,
    })).toBeNull();
    // Unrelated CLI without --data-dir or ATOMCODE_HOME returns null.
    expect(planMacAtomcodeConfigRoot({
      cliArgs: ['qoder-runner.js', '--qoder-bin', '/bin/qodercli', '--config-dir', '/Users/u/.qoder'],
      homeReal: '/Users/u', homeCloneRoot: '/c/h', sessionRoot: '/s', farmAtomcodeCoreCloneReady: true, canonical: canon,
    })).toBeNull();
    // Relative / empty / dangling --data-dir or relative ATOMCODE_HOME returns null.
    expect(planMacAtomcodeConfigRoot({
      cliArgs: ['atomcode-runner.js', '--data-dir', '.atomcode'],
      homeReal: '/Users/u', homeCloneRoot: '/c/h', sessionRoot: '/s', farmAtomcodeCoreCloneReady: true, canonical: canon,
    })).toBeNull();
    expect(planMacAtomcodeConfigRoot({
      cliArgs: ['atomcode-runner.js', '--data-dir', '   '],
      homeReal: '/Users/u', homeCloneRoot: '/c/h', sessionRoot: '/s', farmAtomcodeCoreCloneReady: true, canonical: canon,
    })).toBeNull();
    expect(planMacAtomcodeConfigRoot({
      cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true'],
      hostEnv: { ATOMCODE_HOME: 'relative/atomcode' },
      homeReal: '/Users/u', homeCloneRoot: '/c/h', sessionRoot: '/s', farmAtomcodeCoreCloneReady: true, canonical: canon,
    })).toBeNull();
  });

  it('buildMacScratchEnv synchronizes ATOMCODE_HOME to the planned clone and overrides pre-existing host values', () => {
    const customEnv = buildMacScratchEnv({
      homeCloneRoot: '/sess/clone/home',
      tmp: '/sess/tmp',
      dataDir: '/data',
      outbox: '/sess/outbox',
      shimBin: '/sess/shimbin',
      atomcodeHome: '/sess/atomcode-config',
      hostEnv: { PATH: '/usr/bin', ATOMCODE_HOME: '/opt/host-atomcode' },
    });
    expect(customEnv.ATOMCODE_HOME).toBe('/sess/atomcode-config');

    // Simulating worker.ts `Object.assign(childEnv, sbx.env)` overrides host ATOMCODE_HOME.
    const childEnv: Record<string, string> = { ATOMCODE_HOME: '/Users/u/my-atomcode' };
    Object.assign(childEnv, customEnv);
    expect(childEnv.ATOMCODE_HOME).toBe('/sess/atomcode-config');

    // Synchronized with rewritten --data-dir argv in both space and equals forms.
    const rewrittenSpace = rewriteMacCliFlagValue(
      ['atomcode-runner.js', '--atomcode-bin', '/bin/atomcode', '--data-dir', '/opt/host-atomcode'],
      '--data-dir',
      customEnv.ATOMCODE_HOME,
    );
    expect(extractMacCliFlagValue(rewrittenSpace, '--data-dir')).toBe(customEnv.ATOMCODE_HOME);
    const rewrittenEq = rewriteMacCliFlagValue(
      ['atomcode-runner.js', '--atomcode-bin', '/bin/atomcode', '--data-dir=/opt/host-atomcode'],
      '--data-dir',
      customEnv.ATOMCODE_HOME,
    );
    expect(extractMacCliFlagValue(rewrittenEq, '--data-dir')).toBe(customEnv.ATOMCODE_HOME);

    // Default fallback when atomcodeHome is omitted stays <homeCloneRoot>/.atomcode.
    const defEnv = buildMacScratchEnv({
      homeCloneRoot: '/sess/clone/home',
      tmp: '/sess/tmp',
      dataDir: '/data',
      outbox: '/sess/outbox',
      shimBin: '/sess/shimbin',
      hostEnv: { PATH: '/usr/bin' },
    });
    expect(defEnv.ATOMCODE_HOME).toBe('/sess/clone/home/.atomcode');
  });

  it.each([
    {
      label: 'custom dot-dir ~/.atomcode-custom',
      layout: (home: string) => {
        mkdirSync(pathJoin(home, '.atomcode'), { recursive: true });
        writeFileSync(pathJoin(home, '.atomcode', 'DEFAULT'), 'd');
        mkdirSync(pathJoin(home, '.atomcode-custom'), { recursive: true });
        writeFileSync(pathJoin(home, '.atomcode-custom', 'STATE'), 'custom-dot\n');
        return { adapterArg: pathJoin(home, '.atomcode-custom'), hostRoot: pathJoin(home, '.atomcode-custom'), expectDegraded: true };
      },
    },
    {
      label: 'custom non-dot ~/my-atomcode',
      layout: (home: string) => {
        mkdirSync(pathJoin(home, '.atomcode'), { recursive: true });
        mkdirSync(pathJoin(home, 'my-atomcode'), { recursive: true });
        writeFileSync(pathJoin(home, 'my-atomcode', 'STATE'), 'custom-nondot\n');
        return { adapterArg: pathJoin(home, 'my-atomcode'), hostRoot: pathJoin(home, 'my-atomcode'), expectDegraded: true };
      },
    },
    {
      label: 'external dir outside $HOME',
      layout: (home: string, root: string) => {
        mkdirSync(pathJoin(home, '.atomcode'), { recursive: true });
        const ext = pathJoin(root, 'external-atomcode');
        mkdirSync(ext, { recursive: true });
        writeFileSync(pathJoin(ext, 'STATE'), 'external\n');
        return { adapterArg: ext, hostRoot: ext, expectDegraded: false };
      },
    },
    {
      label: 'symlinked ~/.atomcode -> in-home .atomcode-store',
      layout: (home: string) => {
        mkdirSync(pathJoin(home, '.atomcode-store'), { recursive: true });
        writeFileSync(pathJoin(home, '.atomcode-store', 'STATE'), 'symlink-store\n');
        symlinkSync(pathJoin(home, '.atomcode-store'), pathJoin(home, '.atomcode'));
        return { adapterArg: pathJoin(home, '.atomcode'), hostRoot: realpathSync(pathJoin(home, '.atomcode-store')), expectDegraded: true };
      },
    },
  ])('composition: $label ends in a dedicated session clone with synchronized ATOMCODE_HOME and --data-dir', ({ layout }) => {
    const root = realpathSync(mkdtempSync(pathJoin(tmpdir(), 'atomcode-darwin-compose-')));
    const home = pathJoin(root, 'home');
    const sessionRoot = pathJoin(root, 'session');
    const cloneHome = pathJoin(sessionRoot, 'clone', 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(cloneHome, { recursive: true });
    try {
      const { adapterArg, hostRoot, expectDegraded } = layout(home, root);

      // Materialise the symlink-farm identically to prepareMacScratchSandboxDetailed.
      const degraded = new Set<string>();
      for (const ent of readdirSync(home, { withFileTypes: true })) {
        const realEntry = pathJoin(home, ent.name);
        const linkInClone = pathJoin(cloneHome, ent.name);
        if (ent.isSymbolicLink()) {
          symlinkSync(readlinkSync(realEntry), linkInClone);
          continue;
        }
        if (!ent.isDirectory()) continue;
        const policy = classifyMacScratchHomeDir(ent.name, realEntry, new Set());
        if (policy === 'clone-core' || policy === 'clone-besteffort') {
          cpSync(realEntry, linkInClone, { recursive: true });
        } else {
          symlinkSync(realEntry, linkInClone);
          if (policy === 'symlink-write-seal') degraded.add(realEntry);
        }
      }
      const farmAtomcodeReady = (() => {
        try { const st = lstatSync(pathJoin(cloneHome, '.atomcode')); return st.isDirectory() && !st.isSymbolicLink(); }
        catch { return false; }
      })();

      // --- Hardened composition ---
      const rawArgs = ['atomcode-runner.js', '--atomcode-bin', '/usr/local/bin/atomcode', '--data-dir', adapterArg];
      const plan = planMacAtomcodeConfigRoot({
        cliArgs: rawArgs,
        homeReal: home,
        homeCloneRoot: cloneHome,
        sessionRoot,
        farmAtomcodeCoreCloneReady: farmAtomcodeReady,
        canonical: canon,
      });
      expect(plan).not.toBeNull();
      expect(plan!.reuseFarmCoreClone).toBe(false);
      expect(plan!.hostRoot).toBe(hostRoot);
      expect(plan!.cloneRoot).toBe(pathJoin(sessionRoot, 'atomcode-config'));
      cpSync(plan!.hostRoot, plan!.cloneRoot, { recursive: true });

      const env = buildMacScratchEnv({
        homeCloneRoot: cloneHome,
        tmp: pathJoin(sessionRoot, 'tmp'),
        dataDir: root,
        outbox: pathJoin(sessionRoot, 'outbox'),
        shimBin: pathJoin(sessionRoot, 'shimbin'),
        atomcodeHome: plan!.cloneRoot,
        hostEnv: { PATH: '/usr/bin' },
      });
      const remapped = remapMacScratchCliArgs(rawArgs, home, cloneHome);
      const finalArgs = rewriteMacCliFlagValue(remapped, '--data-dir', plan!.cloneRoot);
      const finalDataDir = extractMacCliFlagValue(finalArgs, '--data-dir')!;

      // Both env.ATOMCODE_HOME and --data-dir point at the exact same real session clone.
      expect(env.ATOMCODE_HOME).toBe(plan!.cloneRoot);
      expect(finalDataDir).toBe(env.ATOMCODE_HOME);
      const finalReal = realpathSync(pathResolve(finalDataDir));
      const realSession = realpathSync(sessionRoot);
      expect(isMacPathWithin(finalReal, realSession)).toBe(true);
      expect(isMacPathWithin(finalReal, realpathSync(home))).toBe(false);
      expect(realpathSync(pathJoin(finalReal, 'STATE'))).toBeTruthy();

      // Seatbelt profile grants write on the dedicated atomcode-config clone.
      const profile = buildMacScratchProfile({
        net: true,
        writable: [cloneHome, pathJoin(sessionRoot, 'tmp'), pathJoin(sessionRoot, 'outbox'), plan!.cloneRoot],
        fileWriteDenyPaths: [...degraded],
      });
      expect(profile).toContain(`(allow file-write* (subpath "${plan!.cloneRoot}"))`);

      // Negative control: pre-fix lexical remap + hardcoded ATOMCODE_HOME diverged
      // or resolved back onto a write-sealed host path.
      const oldDataDir = extractMacCliFlagValue(remapped, '--data-dir')!;
      const oldReal = realpathSync(pathResolve(oldDataDir));
      expect(oldReal).toBe(hostRoot);
      expect(isMacPathWithin(oldReal, realpathSync(cloneHome))).toBe(false);
      if (expectDegraded) {
        const oldProfile = buildMacScratchProfile({
          net: true,
          writable: [cloneHome],
          fileWriteDenyPaths: [...degraded],
        });
        expect(oldProfile).toContain(`(deny file-write* (subpath "${hostRoot}"))`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('composition: default non-symlink ~/.atomcode avoids double-clone by reusing farm core clone', () => {
    const root = realpathSync(mkdtempSync(pathJoin(tmpdir(), 'atomcode-darwin-default-')));
    const home = pathJoin(root, 'home');
    const sessionRoot = pathJoin(root, 'session');
    const cloneHome = pathJoin(sessionRoot, 'clone', 'home');
    mkdirSync(pathJoin(home, '.atomcode'), { recursive: true });
    writeFileSync(pathJoin(home, '.atomcode', 'STATE'), 'default-state\n');
    mkdirSync(cloneHome, { recursive: true });
    try {
      cpSync(pathJoin(home, '.atomcode'), pathJoin(cloneHome, '.atomcode'), { recursive: true });
      const plan = planMacAtomcodeConfigRoot({
        cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/usr/local/bin/atomcode', '--data-dir', pathJoin(home, '.atomcode')],
        homeReal: home,
        homeCloneRoot: cloneHome,
        sessionRoot,
        farmAtomcodeCoreCloneReady: true,
        canonical: canon,
      });
      expect(plan).toEqual({
        hostRoot: pathJoin(home, '.atomcode'),
        cloneRoot: pathJoin(cloneHome, '.atomcode'),
        reuseFarmCoreClone: true,
      });
      const env = buildMacScratchEnv({
        homeCloneRoot: cloneHome,
        tmp: pathJoin(sessionRoot, 'tmp'),
        dataDir: root,
        outbox: pathJoin(sessionRoot, 'outbox'),
        shimBin: pathJoin(sessionRoot, 'shimbin'),
        atomcodeHome: plan!.cloneRoot,
        hostEnv: { PATH: '/usr/bin' },
      });
      const finalArgs = rewriteMacCliFlagValue(
        remapMacScratchCliArgs(['atomcode-runner.js', '--data-dir', pathJoin(home, '.atomcode')], home, cloneHome),
        '--data-dir',
        plan!.cloneRoot,
      );
      expect(env.ATOMCODE_HOME).toBe(pathJoin(cloneHome, '.atomcode'));
      expect(extractMacCliFlagValue(finalArgs, '--data-dir')).toBe(env.ATOMCODE_HOME);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses sealed-root overlaps for AtomCode (including ~/.botmux, denyPaths, keystore, ~, and symlink targets)', () => {
    const normalSeals = [
      '/Users/u/.botmux',
      '/Users/u/.botmux/data',
      ...macLarkKeystoreDenies('/Users/u'),
      '/Users/u/.local/share/bytedcli/data',
    ];
    // Sealed overlaps refused in both directions:
    expect(findMacAtomcodeSealedOverlap('/Users/u/.botmux/atomcode', normalSeals)).toBe('/Users/u/.botmux');
    expect(findMacAtomcodeSealedOverlap('/Users/u/.botmux/data/atomcode', normalSeals)).toBe('/Users/u/.botmux/data');
    expect(findMacAtomcodeSealedOverlap('/Users/u/.lark-cli/atomcode', normalSeals)).toBe('/Users/u/.lark-cli');
    expect(findMacAtomcodeSealedOverlap('/Users/u/Library/Application Support/lark-cli', normalSeals))
      .toBe('/Users/u/Library/Application Support/lark-cli');
    expect(findMacAtomcodeSealedOverlap('/Users/u/.local/share/bytedcli/data', normalSeals))
      .toBe('/Users/u/.local/share/bytedcli/data');
    // ATOMCODE_HOME=~ expands to $HOME which contains ~/.botmux + keystores → refused!
    const tildeHomePlan = planMacAtomcodeConfigRoot({
      cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true'],
      hostEnv: { ATOMCODE_HOME: '~' },
      homeReal: '/Users/u',
      homeCloneRoot: '/sess/clone/home',
      sessionRoot: '/sess',
      farmAtomcodeCoreCloneReady: true,
      canonical: canon,
    });
    expect(tildeHomePlan?.hostRoot).toBe('/Users/u');
    expect(findMacAtomcodeSealedOverlap(tildeHomePlan!.hostRoot, normalSeals)).not.toBeNull();
    // Explicit deny on ~/.atomcode or a secret file inside ~/.atomcode → refused!
    expect(findMacAtomcodeSealedOverlap('/Users/u/.atomcode', [...normalSeals, '/Users/u/.atomcode'])).toBe('/Users/u/.atomcode');
    expect(findMacAtomcodeSealedOverlap('/Users/u/.atomcode', [...normalSeals, '/Users/u/.atomcode/credentials.json']))
      .toBe('/Users/u/.atomcode/credentials.json');
    // Root `/` → refused!
    expect(findMacConfigRootSealedOverlap('/', normalSeals)).not.toBeNull();
    // Symlinked ~/.atomcode pointing into ~/.botmux/secret canonicalizes onto the sealed root → refused!
    const symRoot = realpathSync(mkdtempSync(pathJoin(tmpdir(), 'atomcode-darwin-sealed-sym-')));
    try {
      const fakeHome = pathJoin(symRoot, 'home');
      const secretDir = pathJoin(fakeHome, '.botmux', 'secret-atomcode');
      mkdirSync(secretDir, { recursive: true });
      symlinkSync(secretDir, pathJoin(fakeHome, '.atomcode'));
      const symPlan = planMacAtomcodeConfigRoot({
        cliArgs: ['atomcode-runner.js', '--atomcode-bin', '/bin/true', '--data-dir', pathJoin(fakeHome, '.atomcode')],
        homeReal: fakeHome,
        homeCloneRoot: pathJoin(symRoot, 'sess', 'clone', 'home'),
        sessionRoot: pathJoin(symRoot, 'sess'),
        farmAtomcodeCoreCloneReady: false,
        canonical: canon,
      });
      expect(symPlan?.hostRoot).toBe(secretDir);
      expect(findMacAtomcodeSealedOverlap(symPlan!.hostRoot, [pathJoin(fakeHome, '.botmux')])).toBe(pathJoin(fakeHome, '.botmux'));
    } finally {
      rmSync(symRoot, { recursive: true, force: true });
    }
    // Legitimate AtomCode roots stay disjoint:
    for (const okRoot of ['/Users/u/.atomcode', '/Users/u/my-atomcode', '/Users/u/.atomcode-custom', '/opt/atomcode', '/private/tmp/atomcode']) {
      expect(findMacAtomcodeSealedOverlap(okRoot, normalSeals), okRoot).toBeNull();
    }
  });

  it('refuses self-referential AtomCode layouts (source contains clone dest, source inside sessionRoot, and farm self-recursion)', () => {
    const dataDir = '/Users/u/.botmux/data';
    const sessionRoot = `${dataDir}/sandboxes/s1`;
    const cloneRoot = `${sessionRoot}/atomcode-config`;

    // Source contains clone destination (e.g. ATOMCODE_HOME=$SESSION_DATA_DIR or /).
    expect(isMacConfigRootSelfReferential(dataDir, cloneRoot, sessionRoot)).toBe(true);
    expect(isMacConfigRootSelfReferential(sessionRoot, cloneRoot, sessionRoot)).toBe(true);
    expect(isMacConfigRootSelfReferential('/', cloneRoot, sessionRoot)).toBe(true);

    // Source is INSIDE sessionRoot (e.g. target inside session root / clone / outbox).
    expect(isMacConfigRootSelfReferential(`${sessionRoot}/sub`, cloneRoot, sessionRoot)).toBe(true);
    expect(isMacConfigRootSelfReferential(`${sessionRoot}/atomcode-config`, cloneRoot, sessionRoot)).toBe(true);
    expect(isMacConfigRootSelfReferential(`${sessionRoot}/clone/home/.atomcode`, cloneRoot, sessionRoot)).toBe(true);

    // Farm self-recursion shape: SESSION_DATA_DIR=~/.atomcode → farm target is inside source.
    const home = '/Users/u';
    const farmSrc = `${home}/.atomcode`;
    const farmSessionRoot = `${farmSrc}/sandboxes/s1`;
    const farmDst = `${farmSessionRoot}/clone/home/.atomcode`;
    expect(isMacPathWithin(farmDst, farmSrc)).toBe(true);
    expect(isMacConfigRootSelfReferential(farmSrc, `${farmSessionRoot}/atomcode-config`, farmSessionRoot)).toBe(true);

    // Disjoint normal layouts pass.
    expect(isMacConfigRootSelfReferential('/Users/u/.atomcode', `${sessionRoot}/clone/home/.atomcode`, sessionRoot)).toBe(false);
    expect(isMacConfigRootSelfReferential('/Users/u/my-atomcode', cloneRoot, sessionRoot)).toBe(false);
    expect(isMacConfigRootSelfReferential('/opt/atomcode', cloneRoot, sessionRoot)).toBe(false);
  });
});

/** Minimal last-match-wins Seatbelt rule evaluator for file-read* / file-write*
 *  rules emitted by buildMacScratchProfile. Allows pure cross-platform behavior
 *  verification of effective access without depending on rule-text heuristics. */
function evalSeatbeltFileAccess(
  lines: readonly string[],
  targetPath: string,
  op: 'file-read*' | 'file-write*',
): 'allow' | 'deny' {
  const target = normalizeMacSeatbeltPath(targetPath);
  if (!target) throw new Error(`invalid target path: ${targetPath}`);
  let verdict: 'allow' | 'deny' = 'allow';
  for (const line of lines) {
    if (line === '(allow default)') {
      verdict = 'allow';
      continue;
    }
    if (line === `(deny ${op})`) {
      verdict = 'deny';
      continue;
    }
    if (line === `(allow ${op})`) {
      verdict = 'allow';
      continue;
    }
    const m = line.match(/^\((allow|deny) (file-read\*|file-write\*) \((subpath|literal) "((?:\\.|[^"\\])*)"\)\)$/);
    if (!m || m[2] !== op) continue;
    const action = m[1] as 'allow' | 'deny';
    const matchKind = m[3] as 'subpath' | 'literal';
    const rulePath = m[4]!.replace(/\\(["\\])/g, '$1');
    const matched = matchKind === 'literal'
      ? target === rulePath
      : (target === rulePath || (rulePath === '/' ? target.startsWith('/') : target.startsWith(`${rulePath}/`)));
    if (matched) verdict = action;
  }
  return verdict;
}

describe('buildMacScratchProfile — Seatbelt path normalization & nested deny precedence over carves', () => {
  it('normalizeMacSeatbeltPath collapses duplicate slashes, resolves dot segments, strips trailing slashes, and preserves root', () => {
    expect(normalizeMacSeatbeltPath('/')).toBe('/');
    expect(normalizeMacSeatbeltPath('///')).toBe('/');
    expect(normalizeMacSeatbeltPath('/.')).toBe('/');
    expect(normalizeMacSeatbeltPath('/Users/bob/')).toBe('/Users/bob');
    expect(normalizeMacSeatbeltPath('/Users//bob///sub/./')).toBe('/Users/bob/sub');
    expect(normalizeMacSeatbeltPath('/Users/bob/a/../secret/')).toBe('/Users/bob/secret');
    expect(normalizeMacSeatbeltPath('/h/a"b')).toBe('/h/a"b');
    expect(normalizeMacSeatbeltPath('/h/c\\d')).toBe('/h/c\\d');
    expect(normalizeMacSeatbeltPath('')).toBeNull();
    expect(normalizeMacSeatbeltPath('relative/path')).toBeNull();
    expect(normalizeMacSeatbeltPath('/Users/bob\0evil')).toBeNull();
  });

  it('normalizes trailing slashes, duplicate slashes, and dot segments before coveredByHardDeny, isNestedInCarve, and S-expression emission', () => {
    const lines = buildMacScratchProfile({
      net: true,
      authorityRootDenies: ['/Users/bob//.botmux/'],
      writable: ['/Users/bob/.botmux/data//sandboxes/s1/clone/home/'],
      fileDenyPaths: [
        '/Users/bob/.botmux/pi-skills/blocked/',
        '/Users/bob/.botmux/pi-skills/allowed//private/.',
      ],
      denyPrecedenceCarvePaths: [
        '/Users/bob/.botmux/pi-skills/blocked',
        '/Users/bob/.botmux/pi-skills/blocked/sub/',
        '/Users/bob/.botmux/pi-skills/allowed///',
      ],
      mcpSocket: '/Users/bob/.botmux//data/./mcp.sock',
    });
    const profile = join(lines);

    // Every emitted path is normalized (no duplicate slashes, no non-root trailing slash).
    expect(profile).not.toContain('//');
    expect(profile).not.toContain('/")');
    expect(profile).toContain('(allow file-read* (literal "/Users/bob/.botmux/data/mcp.sock"))');
    expect(profile).toContain('(allow file-read-metadata (literal "/Users/bob/.botmux"))');

    // Trailing slash on fileDenyPaths must NOT let an equal or child denyPrecedenceCarvePath slip through.
    expect(profile).not.toContain('(allow file-read* (subpath "/Users/bob/.botmux/pi-skills/blocked"))');
    expect(profile).not.toContain('(allow file-read* (subpath "/Users/bob/.botmux/pi-skills/blocked/sub"))');
    expect(evalSeatbeltFileAccess(lines, '/Users/bob/.botmux/pi-skills/blocked/index.js', 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(lines, '/Users/bob/.botmux/pi-skills/blocked/sub/a.js', 'file-read*')).toBe('deny');

    // Surviving carve is normalized and its nested deny (with `//` and `/.`) is re-asserted AFTER the carve allow.
    const carveAllowIdx = lines.lastIndexOf('(allow file-read* (subpath "/Users/bob/.botmux/pi-skills/allowed"))');
    const nestedDenyIdx = lines.lastIndexOf('(deny file-read* (subpath "/Users/bob/.botmux/pi-skills/allowed/private"))');
    expect(carveAllowIdx).toBeGreaterThanOrEqual(0);
    expect(nestedDenyIdx).toBeGreaterThan(carveAllowIdx);
    expect(evalSeatbeltFileAccess(lines, '/Users/bob/.botmux/pi-skills/allowed/ext.js', 'file-read*')).toBe('allow');
    expect(evalSeatbeltFileAccess(lines, '/Users/bob/.botmux/pi-skills/allowed/ext.js', 'file-write*')).toBe('deny');
    expect(evalSeatbeltFileAccess(lines, '/Users/bob/.botmux/pi-skills/allowed/private/key.json', 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(lines, '/Users/bob/.botmux/pi-skills/allowed/private/key.json', 'file-write*')).toBe('deny');
  });

  it('enforces directory segment boundaries (/Users/bob never matches /Users/bob-2)', () => {
    const lines = buildMacScratchProfile({
      net: true,
      writable: ['/tmp/clone'],
      fileDenyPaths: ['/Users/bob', '/Users/bob-2/secret'],
      denyPrecedenceCarvePaths: ['/Users/bob/ext', '/Users/bob-2/ext', '/Users/bob-2'],
      finalWritableCarvePaths: ['/Users/bob/work'],
    });

    // `/Users/bob` covers `/Users/bob/ext` (dropped), but MUST NOT cover `/Users/bob-2` or `/Users/bob-2/ext`.
    expect(lines).not.toContain('(allow file-read* (subpath "/Users/bob/ext"))');
    expect(lines).toContain('(allow file-read* (subpath "/Users/bob-2/ext"))');
    expect(lines).toContain('(allow file-read* (subpath "/Users/bob-2"))');

    // `/Users/bob-2/secret` is nested under `/Users/bob-2` (re-asserted), NOT under `/Users/bob`.
    const bob2AllowIdx = lines.lastIndexOf('(allow file-read* (subpath "/Users/bob-2"))');
    const bob2SecretDenyIdx = lines.lastIndexOf('(deny file-read* (subpath "/Users/bob-2/secret"))');
    expect(bob2SecretDenyIdx).toBeGreaterThan(bob2AllowIdx);
    expect(evalSeatbeltFileAccess(lines, '/Users/bob-2/public.txt', 'file-read*')).toBe('allow');
    expect(evalSeatbeltFileAccess(lines, '/Users/bob-2/secret/token', 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(lines, '/Users/bob/ext/a.js', 'file-read*')).toBe('deny');

    // Reverse check: `/Users/bob/work` writable carve does not misclassify sibling `/Users/bob/work-2/secret`.
    const siblingLines = buildMacScratchProfile({
      net: true,
      writable: ['/tmp/clone'],
      fileDenyPaths: ['/Users/bob/work-2/secret'],
      finalWritableCarvePaths: ['/Users/bob/work'],
    });
    expect(siblingLines.filter(l => l === '(deny file-read* (subpath "/Users/bob/work-2/secret"))')).toHaveLength(1);
    expect(evalSeatbeltFileAccess(siblingLines, '/Users/bob/work/ok.txt', 'file-write*')).toBe('allow');
    expect(evalSeatbeltFileAccess(siblingLines, '/Users/bob/work-2/secret/k', 'file-read*')).toBe('deny');
  });

  it('prevents finalWritableCarvePaths from punching through nested fileDenyPaths, authorityRootDenies, and fileWriteDenyPaths', () => {
    const lines = buildMacScratchProfile({
      net: true,
      writable: ['/session/clone/home'],
      authorityRootDenies: ['/session/clone/home/work/.botmux/'],
      fileDenyPaths: ['/session/clone/home/work//secrets/.'],
      fileWriteDenyPaths: ['/session/clone/home/work/readonly-link/'],
      finalWritableCarvePaths: ['/session/clone/home/work/'],
    });

    const wAllowReadIdx = lines.lastIndexOf('(allow file-read* (subpath "/session/clone/home/work"))');
    const wAllowWriteIdx = lines.lastIndexOf('(allow file-write* (subpath "/session/clone/home/work"))');
    const secretDenyReadIdx = lines.lastIndexOf('(deny file-read* (subpath "/session/clone/home/work/secrets"))');
    const secretDenyWriteIdx = lines.lastIndexOf('(deny file-write* (subpath "/session/clone/home/work/secrets"))');
    const authDenyReadIdx = lines.lastIndexOf('(deny file-read* (subpath "/session/clone/home/work/.botmux"))');
    const authDenyWriteIdx = lines.lastIndexOf('(deny file-write* (subpath "/session/clone/home/work/.botmux"))');
    const roDenyWriteIdx = lines.lastIndexOf('(deny file-write* (subpath "/session/clone/home/work/readonly-link"))');

    expect(wAllowReadIdx).toBeGreaterThanOrEqual(0);
    expect(wAllowWriteIdx).toBeGreaterThanOrEqual(0);
    expect(secretDenyReadIdx).toBeGreaterThan(wAllowWriteIdx);
    expect(secretDenyWriteIdx).toBeGreaterThan(wAllowWriteIdx);
    expect(authDenyReadIdx).toBeGreaterThan(wAllowWriteIdx);
    expect(authDenyWriteIdx).toBeGreaterThan(wAllowWriteIdx);
    expect(roDenyWriteIdx).toBeGreaterThan(wAllowWriteIdx);

    // Effective last-match-wins verdicts:
    expect(evalSeatbeltFileAccess(lines, '/session/clone/home/work/ok.txt', 'file-read*')).toBe('allow');
    expect(evalSeatbeltFileAccess(lines, '/session/clone/home/work/ok.txt', 'file-write*')).toBe('allow');
    expect(evalSeatbeltFileAccess(lines, '/session/clone/home/work/secrets/tok', 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(lines, '/session/clone/home/work/secrets/tok', 'file-write*')).toBe('deny');
    expect(evalSeatbeltFileAccess(lines, '/session/clone/home/work/.botmux/bots.json', 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(lines, '/session/clone/home/work/.botmux/bots.json', 'file-write*')).toBe('deny');
    expect(evalSeatbeltFileAccess(lines, '/session/clone/home/work/readonly-link/f', 'file-read*')).toBe('allow');
    expect(evalSeatbeltFileAccess(lines, '/session/clone/home/work/readonly-link/f', 'file-write*')).toBe('deny');
  });

  it('prevents finalWritableCarvePaths equal to a deny or under a nested deny from punching through', () => {
    // Case 1: exact match (after normalization) with fileDenyPaths / authorityRootDenies → dropped.
    const exactLines = buildMacScratchProfile({
      net: true,
      writable: ['/session/clone/home'],
      authorityRootDenies: ['/Users/bob/.botmux'],
      fileDenyPaths: ['/Users/bob/secret/'],
      fileWriteDenyPaths: ['/Users/bob/ro/'],
      finalWritableCarvePaths: ['/Users/bob//secret/.', '/Users/bob/.botmux/', '/Users/bob/ro'],
    });
    expect(exactLines).not.toContain('(allow file-write* (subpath "/Users/bob/secret"))');
    expect(exactLines).not.toContain('(allow file-write* (subpath "/Users/bob/.botmux"))');
    expect(evalSeatbeltFileAccess(exactLines, '/Users/bob/secret/key', 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(exactLines, '/Users/bob/secret/key', 'file-write*')).toBe('deny');
    expect(evalSeatbeltFileAccess(exactLines, '/Users/bob/.botmux/bots.json', 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(exactLines, '/Users/bob/.botmux/bots.json', 'file-write*')).toBe('deny');
    expect(evalSeatbeltFileAccess(exactLines, '/Users/bob/ro/file', 'file-write*')).toBe('deny');

    // Case 2: finalWritableCarvePaths falls inside a subtree protected by a nested deny under an outer carve.
    const nestedTargetLines = buildMacScratchProfile({
      net: true,
      writable: ['/session/clone/home'],
      fileDenyPaths: ['/Users/bob/ext/private/'],
      denyPrecedenceCarvePaths: ['/Users/bob/ext'],
      finalWritableCarvePaths: ['/Users/bob/ext/private/sub'],
    });
    const subWriteAllowIdx = nestedTargetLines.lastIndexOf('(allow file-write* (subpath "/Users/bob/ext/private/sub"))');
    const privateDenyWriteIdx = nestedTargetLines.lastIndexOf('(deny file-write* (subpath "/Users/bob/ext/private"))');
    expect(privateDenyWriteIdx).toBeGreaterThan(subWriteAllowIdx);
    expect(evalSeatbeltFileAccess(nestedTargetLines, '/Users/bob/ext/private/sub/x', 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(nestedTargetLines, '/Users/bob/ext/private/sub/x', 'file-write*')).toBe('deny');

    // Case 3: broad finalWritableCarvePaths covering a narrower RO carve keeps the RO carve non-writable.
    const roNestedLines = buildMacScratchProfile({
      net: true,
      writable: ['/session/clone/home'],
      finalReadOnlyCarvePaths: ['/Users/bob/work/pinned-ro/'],
      finalWritableCarvePaths: ['/Users/bob/work'],
    });
    expect(evalSeatbeltFileAccess(roNestedLines, '/Users/bob/work/pinned-ro/cfg.json', 'file-read*')).toBe('allow');
    expect(evalSeatbeltFileAccess(roNestedLines, '/Users/bob/work/pinned-ro/cfg.json', 'file-write*')).toBe('deny');
    expect(evalSeatbeltFileAccess(roNestedLines, '/Users/bob/work/other.txt', 'file-write*')).toBe('allow');
  });

  it('preserves root "/" normalization and nested deny enforcement under root', () => {
    const denyRootLines = buildMacScratchProfile({
      net: true,
      writable: [],
      fileDenyPaths: ['///'],
      denyPrecedenceCarvePaths: ['/Users/bob/ext'],
    });
    expect(denyRootLines).toContain('(deny file-read* (subpath "/"))');
    expect(denyRootLines).not.toContain('(allow file-read* (subpath "/Users/bob/ext"))');
    expect(evalSeatbeltFileAccess(denyRootLines, '/Users/bob/ext/a.js', 'file-read*')).toBe('deny');

    const writableRootLines = buildMacScratchProfile({
      net: true,
      writable: [],
      fileDenyPaths: ['/Users/bob/secret/'],
      finalWritableCarvePaths: ['///'],
    });
    expect(writableRootLines).toContain('(allow file-write* (subpath "/"))');
    expect(evalSeatbeltFileAccess(writableRootLines, '/Users/bob/secret/tok', 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(writableRootLines, '/Users/bob/secret/tok', 'file-write*')).toBe('deny');
    expect(evalSeatbeltFileAccess(writableRootLines, '/tmp/ok', 'file-write*')).toBe('allow');
  });

  it('preserves legitimate native carve piercing of a parent mask while still sealing deeper nested denies', () => {
    const parentMask = '/session/clone/home/.local/share/bytedcli/data';
    const nativeFile = `${parentMask}/meego_config.json`;
    const deeperDeny = `${parentMask}/meego_config.json/nested-secret`;
    const lines = buildMacScratchProfile({
      net: true,
      writable: ['/session/clone/home'],
      fileDenyPaths: [`${parentMask}/`, deeperDeny],
      finalWritableCarvePaths: [`${nativeFile}/`],
    });
    expect(evalSeatbeltFileAccess(lines, `${parentMask}/sso_session.json`, 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(lines, nativeFile, 'file-read*')).toBe('allow');
    expect(evalSeatbeltFileAccess(lines, nativeFile, 'file-write*')).toBe('allow');
    expect(evalSeatbeltFileAccess(lines, `${deeperDeny}/k`, 'file-read*')).toBe('deny');
    expect(evalSeatbeltFileAccess(lines, `${deeperDeny}/k`, 'file-write*')).toBe('deny');
  });

  it('enforces normalized rules and nested denies over finalWritableCarvePaths in real macOS sandbox-exec when available', () => {
    if (process.platform !== 'darwin') return;
    if (spawnSync('/bin/sh', ['-c', 'command -v sandbox-exec'], { stdio: 'ignore' }).status !== 0) return;

    const root = realpathSync(mkdtempSync(pathJoin(tmpdir(), 'botmux-seatbelt-carve-')));
    try {
      const workDir = pathJoin(root, 'work');
      const secretDir = pathJoin(workDir, 'secret');
      const roDir = pathJoin(workDir, 'ro');
      const siblingDir = pathJoin(root, 'work-2');
      mkdirSync(secretDir, { recursive: true });
      mkdirSync(roDir, { recursive: true });
      mkdirSync(siblingDir, { recursive: true });
      const okFile = pathJoin(workDir, 'ok.txt');
      const secretFile = pathJoin(secretDir, 'token.txt');
      const roFile = pathJoin(roDir, 'pinned.txt');
      const siblingFile = pathJoin(siblingDir, 'sibling.txt');
      writeFileSync(okFile, 'ok');
      writeFileSync(secretFile, 'TOP_SECRET');
      writeFileSync(roFile, 'READONLY');
      writeFileSync(siblingFile, 'SIBLING');

      const lines = buildMacScratchProfile({
        net: true,
        writable: [],
        fileDenyPaths: [`${secretDir}//.`],
        fileWriteDenyPaths: [`${roDir}/`],
        finalWritableCarvePaths: [`${workDir}/`],
      });
      const profile = join(lines);

      // Normal file inside finalWritableCarvePaths is readable and writable.
      const readOk = spawnSync('sandbox-exec', ['-p', profile, '/bin/cat', okFile], { encoding: 'utf8' });
      expect(readOk.status).toBe(0);
      expect(readOk.stdout).toBe('ok');
      const writeOk = spawnSync('sandbox-exec', ['-p', profile, '/bin/sh', '-c', `printf updated > "${okFile}"`], { encoding: 'utf8' });
      expect(writeOk.status).toBe(0);

      // Nested fileDenyPaths inside finalWritableCarvePaths is blocked for BOTH read and write.
      const readSecret = spawnSync('sandbox-exec', ['-p', profile, '/bin/cat', secretFile], { encoding: 'utf8' });
      expect(readSecret.status).not.toBe(0);
      expect(readSecret.stdout).not.toContain('TOP_SECRET');
      const writeSecret = spawnSync('sandbox-exec', ['-p', profile, '/bin/sh', '-c', `printf pwn > "${secretFile}"`], { encoding: 'utf8' });
      expect(writeSecret.status).not.toBe(0);

      // Nested fileWriteDenyPaths stays readable but write-blocked.
      const readRo = spawnSync('sandbox-exec', ['-p', profile, '/bin/cat', roFile], { encoding: 'utf8' });
      expect(readRo.status).toBe(0);
      expect(readRo.stdout).toBe('READONLY');
      const writeRo = spawnSync('sandbox-exec', ['-p', profile, '/bin/sh', '-c', `printf pwn > "${roFile}"`], { encoding: 'utf8' });
      expect(writeRo.status).not.toBe(0);

      // Segment boundary: sibling `work-2` is NOT granted write by `work` carve.
      const writeSibling = spawnSync('sandbox-exec', ['-p', profile, '/bin/sh', '-c', `printf pwn > "${siblingFile}"`], { encoding: 'utf8' });
      expect(writeSibling.status).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
