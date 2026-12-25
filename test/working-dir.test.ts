import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configuredWorkingDirs, invalidWorkingDirs, parseWorkingDirList } from '../src/utils/working-dir.js';
import { NEW_BOT_DEFAULT_WORKING_DIR, validateNewBotWorkingDir, validateWorkingDir } from '../src/core/working-dir.js';

describe('working-dir utils', () => {
  it('parses comma-separated strings and arrays', () => {
    expect(parseWorkingDirList('/a, /b,,/c')).toEqual(['/a', '/b', '/c']);
    expect(parseWorkingDirList(['/a, /b', ' /c '])).toEqual(['/a', '/b', '/c']);
    expect(parseWorkingDirList(undefined)).toEqual([]);
  });

  it('dedupes configured dirs by resolved path', () => {
    const cwd = process.cwd();
    expect(configuredWorkingDirs({ workingDir: '., ' + cwd })).toEqual(['.']);
  });

  it('reports missing paths and files as invalid dirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-working-dir-'));
    const file = join(dir, 'not-a-dir');
    const missing = join(dir, 'missing');
    writeFileSync(file, 'x');

    expect(invalidWorkingDirs({ workingDir: [dir, file, missing] })).toEqual([
      resolve(file),
      resolve(missing),
    ]);
  });
});

describe('validateWorkingDir', () => {
  it('rejects a missing path by default and does not create it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-validate-wd-'));
    const missing = join(dir, 'missing');

    const r = validateWorkingDir(missing);
    expect(r.ok).toBe(false);
    expect(existsSync(missing)).toBe(false);
  });

  it('creates a missing path with autoCreate and flags created', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-validate-wd-'));
    const missing = join(dir, 'nested', 'deep');

    const r = validateWorkingDir(missing, undefined, { autoCreate: true });
    expect(r).toEqual({ ok: true, resolvedPath: resolve(missing), created: true });
    expect(existsSync(missing)).toBe(true);
  });

  it('does not flag created for an existing dir even with autoCreate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-validate-wd-'));

    const r = validateWorkingDir(dir, undefined, { autoCreate: true });
    expect(r).toEqual({ ok: true, resolvedPath: resolve(dir) });
  });

  it('rejects an existing file in both modes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-validate-wd-'));
    const file = join(dir, 'a-file');
    writeFileSync(file, 'x');

    expect(validateWorkingDir(file).ok).toBe(false);
    expect(validateWorkingDir(file, undefined, { autoCreate: true }).ok).toBe(false);
  });
});

describe('validateNewBotWorkingDir', () => {
  it('creates only the blank fixed-mode workspace and preserves card and explicit-path semantics', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-new-bot-home-'));
    const previousHome = process.env.HOME;
    const workspace = join(home, 'botmux-workspace');
    try {
      process.env.HOME = home;
      const fresh = validateNewBotWorkingDir('  ', 'fixed');
      expect(fresh.workingDir).toBe(NEW_BOT_DEFAULT_WORKING_DIR);
      expect(fresh.validation).toEqual({ ok: true, resolvedPath: workspace, created: true });
      expect(existsSync(workspace)).toBe(true);
      expect(validateNewBotWorkingDir(undefined, 'fixed').validation).toEqual({ ok: true, resolvedPath: workspace });

      rmSync(workspace, { recursive: true });
      const card = validateNewBotWorkingDir('', 'card');
      expect(card).toEqual({ workingDir: '~', validation: { ok: true, resolvedPath: resolve(home) } });
      expect(validateNewBotWorkingDir(undefined, undefined).workingDir).toBe('~');
      expect(existsSync(workspace)).toBe(false);

      expect(validateNewBotWorkingDir('~', 'fixed').workingDir).toBe('~');
      expect(existsSync(workspace)).toBe(false);
      const missing = join(home, 'explicit-missing');
      const explicit = validateNewBotWorkingDir(missing, 'fixed');
      expect(explicit.validation.ok).toBe(false);
      expect(existsSync(missing)).toBe(false);

      writeFileSync(workspace, 'not a directory');
      expect(validateNewBotWorkingDir('', 'fixed').validation.ok).toBe(false);
      expect(readFileSync(workspace, 'utf8')).toBe('not a directory');
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
