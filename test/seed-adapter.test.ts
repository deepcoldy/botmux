/**
 * seed-adapter.test.ts
 *
 * Seed CLI is a Claude Code fork that reuses the
 * entire Claude-family adapter, only relocating its data root to the package's
 * `.claude-runtime` and renaming the binary. These tests lock in the variant
 * wiring: data-root derivation, CLAUDE_CONFIG_DIR injection, the `.claude.json`
 * location, the `seed --resume` handoff, and that it inherits Claude's bridge
 * machinery (claudeDataDir / hook / type-ahead) verbatim.
 */
import { describe, it, expect, vi, afterEach, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { spawnSync } from 'node:child_process';

// resolveCommand() shells out to probe for the binary; mock it so an absolute
// pathOverride is returned as-is (resolveCommand short-circuits absolute paths
// before probing anyway).
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  execSync: vi.fn(() => ''),
  spawnSync: vi.fn(() => ({ stdout: '', status: 0 })),
}));

import { createSeedAdapter, deriveSeedDataDir } from '../src/adapters/cli/seed.js';
import { logger } from '../src/utils/logger.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('deriveSeedDataDir', () => {
  const defaultDataDir = join(homedir(), '.claude-runtime');

  it('derives <pkg>/.claude-runtime from a binary realpath (symlink shim → dist/cli.js)', () => {
    // Mirror the real install layout: <pkg>/dist/cli.js, reached via a shim symlink.
    // realpathSync: on macOS os.tmpdir() is itself a symlink (/var → /private/var),
    // and deriveSeedDataDir realpath-resolves the binary — compare against the
    // resolved root so the expected path isn't missing the /private prefix.
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const root = makeTempDir('seed-pkg-');
    const pkg = join(root, 'node_modules', '@bytedance-seed', 'claude-code');
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    writeFileSync(join(pkg, 'dist', 'cli.js'), '// seed');
    const shimDir = join(root, 'shim', 'bin');
    mkdirSync(shimDir, { recursive: true });
    const shim = join(shimDir, 'seed');
    symlinkSync(join(pkg, 'dist', 'cli.js'), shim);

    expect(deriveSeedDataDir(shim)).toBe(join(pkg, '.claude-runtime'));
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('derives <pkg>/.claude-runtime from an explicit relative path (./shim/bin/seed)', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const root = makeTempDir('seed-rel-');
    const pkg = join(root, 'node_modules', '@bytedance-seed', 'claude-code');
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    writeFileSync(join(pkg, 'dist', 'cli.js'), '// seed');
    const shimDir = join(root, 'shim', 'bin');
    mkdirSync(shimDir, { recursive: true });
    symlinkSync(join(pkg, 'dist', 'cli.js'), join(shimDir, 'seed'));

    const prevCwd = process.cwd();
    try {
      process.chdir(root);
      expect(deriveSeedDataDir('./shim/bin/seed')).toBe(join(pkg, '.claude-runtime'));
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('returns ~/.claude-runtime silently without logger.warn for an unresolved bare command name', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    expect(deriveSeedDataDir('seed', { env: { PATH: '' } })).toBe(defaultDataDir);
    expect(deriveSeedDataDir('seed.exe', { env: { PATH: '' } })).toBe(defaultDataDir);
    expect(deriveSeedDataDir('', { env: { PATH: '' } })).toBe(defaultDataDir);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('does not get hijacked by a file or directory named "seed" in process.cwd()', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const fileCwd = makeTempDir('seed-cwd-file-');
    writeFileSync(join(fileCwd, 'seed'), 'not a seed binary');

    const dirCwd = makeTempDir('seed-cwd-dir-');
    mkdirSync(join(dirCwd, 'seed'), { recursive: true });

    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    try {
      process.chdir(fileCwd);
      process.env.PATH = '';
      expect(deriveSeedDataDir('seed')).toBe(defaultDataDir);
      expect(createSeedAdapter().claudeDataDir).toBe(defaultDataDir);

      process.chdir(dirCwd);
      expect(deriveSeedDataDir('seed')).toBe(defaultDataDir);
      expect(createSeedAdapter().claudeDataDir).toBe(defaultDataDir);
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('inspects a bare PATH hit at the supplied cwd while keeping the launch entry bare', () => {
    const root = makeTempDir('seed-path-dot-');
    const pkg = join(root, 'node_modules', '@bytedance-seed', 'claude-code');
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    writeFileSync(join(pkg, 'dist', 'cli.js'), '// seed', { mode: 0o755 });
    symlinkSync(join(pkg, 'dist', 'cli.js'), join(root, 'seed'));
    vi.mocked(spawnSync).mockReturnValueOnce({ stdout: './seed\n', status: 0 } as ReturnType<typeof spawnSync>);

    const adapter = createSeedAdapter(undefined, { cwd: root, env: { PATH: '.' } });
    expect(adapter.resolvedBin).toBe('seed');
    expect(adapter.claudeDataDir).toBe(join(pkg, '.claude-runtime'));
  });

  it('warns and falls back to ~/.claude-runtime when an explicit path cannot be realpath-resolved', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const missing = '/nonexistent/path/to/seed';
    expect(deriveSeedDataDir(missing)).toBe(defaultDataDir);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain(missing);
  });

  it('warns and falls back to ~/.claude-runtime for a broken symlink at an explicit path', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const root = makeTempDir('seed-broken-link-');
    const broken = join(root, 'seed');
    symlinkSync(join(root, 'missing-target', 'cli.js'), broken);

    expect(deriveSeedDataDir(broken)).toBe(defaultDataDir);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain(broken);
  });

  it('treats Windows backslash paths as explicit path references rather than bare command names', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const winAbs = 'C:\\Users\\example\\AppData\\Roaming\\npm\\seed.cmd';
    const winRel = '.\\bin\\seed.cmd';

    // Unlike bare "seed.cmd", backslash-separated paths enter realpathSync and
    // emit a diagnostic warning when missing on disk.
    expect(deriveSeedDataDir('seed.cmd', { env: { PATH: '' } })).toBe(defaultDataDir);
    expect(warnSpy).not.toHaveBeenCalled();

    expect(deriveSeedDataDir(winAbs)).toBe(defaultDataDir);
    expect(deriveSeedDataDir(winRel)).toBe(defaultDataDir);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[0]?.[0]).toContain(winAbs);
    expect(warnSpy.mock.calls[1]?.[0]).toContain(winRel);
  });
});

describe('createSeedAdapter', () => {
  // Use a real on-disk layout so dataDir is the package's .claude-runtime.
  // realpathSync resolves the macOS /var → /private/var tmpdir symlink so the
  // expected paths match what the adapter (which realpaths the binary) returns.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'seed-adapter-')));
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const pkg = join(root, 'pkg', 'claude-code');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  writeFileSync(join(pkg, 'dist', 'cli.js'), '// seed');
  const bin = join(pkg, 'dist', 'cli.js'); // absolute → resolveCommand returns as-is
  const expectedDataDir = join(pkg, '.claude-runtime');
  const adapter = createSeedAdapter(bin);

  it('has id "seed"', () => {
    expect(adapter.id).toBe('seed');
  });

  it('exposes claudeDataDir at the package .claude-runtime', () => {
    expect(adapter.claudeDataDir).toBe(expectedDataDir);
  });

  it('keeps .claude.json inside the data root (CLAUDE_CONFIG_DIR layout, not ~/.claude.json)', () => {
    expect(adapter.claudeStateJsonPath).toBe(join(expectedDataDir, '.claude.json'));
  });

  it('pins CLAUDE_CONFIG_DIR to the data root so the bridge watches where seed writes', () => {
    expect(adapter.spawnEnv).toEqual({ CLAUDE_CONFIG_DIR: expectedDataDir });
  });

  it('hookInstall targets the data root settings.json (isolated from ~/.claude)', () => {
    expect(adapter.hookInstall).toMatchObject({
      configPath: join(expectedDataDir, 'settings.json'),
      format: 'claude-settings',
    });
    expect(adapter.hookInstall?.sessionStartCommand).toMatch(/session-ready$/);
  });

  it('prints a `seed --resume` handoff, preferring the CLI-native session id', () => {
    expect(adapter.buildResumeCommand?.({ sessionId: 'botmux-sid', cliSessionId: 'cli-sid' }))
      .toBe('seed --resume cli-sid');
    expect(adapter.buildResumeCommand?.({ sessionId: 'botmux-sid' }))
      .toBe('seed --resume botmux-sid');
  });

  it('inherits Claude-family behavior (type-ahead, hook-driven asks, no model curation)', () => {
    expect(adapter.supportsTypeAhead).toBe(true);
    expect(adapter.asksViaHook).toBe(true);
    expect(adapter.injectsSessionContext).toBe(true);
    expect(adapter.modelChoices).toBeUndefined(); // gateway-defined, not Anthropic aliases
  });

  it('buildArgs uses --session-id for fresh and --resume for resume (Claude protocol)', () => {
    const fresh = adapter.buildArgs({ sessionId: 'abc', resume: false });
    expect(fresh).toContain('--session-id');
    expect(fresh).toContain('abc');
    const resumed = adapter.buildArgs({ sessionId: 'abc', resume: true, resumeSessionId: 'xyz' });
    expect(resumed).toContain('--resume');
    expect(resumed).toContain('xyz');
  });

  it('keeps the data root out of ~/.claude (no pollution of the user config)', () => {
    expect(adapter.claudeDataDir).not.toBe(join(homedir(), '.claude'));
    expect(dirname(adapter.claudeStateJsonPath!)).toBe(expectedDataDir);
  });
});
