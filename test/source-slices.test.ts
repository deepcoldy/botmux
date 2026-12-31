import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compiledSlice, sourceModule } from './helpers/source-slices.js';

let root: string;
let shared: string;
let sequence = 0;

/** A module nobody in this process has loaded yet: modules are remembered by path. */
function moduleFile(text: string): string {
  const directory = join(root, `module-${sequence += 1}`);
  mkdirSync(directory);
  const path = join(directory, 'source.ts');
  writeFileSync(path, text);
  return path;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'slices-'));
  shared = join(root, 'shared');
  vi.stubEnv('BOTMUX_TEST_SLICE_CACHE_DIR', shared);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('compiled source slices', () => {
  it('compiles each key of a module once and keeps the keys apart, without a shared directory', () => {
    vi.stubEnv('BOTMUX_TEST_SLICE_CACHE_DIR', '');
    const path = moduleFile('const a = 1;');
    const compile = vi.fn((key: string) => `code of ${key}`);
    for (const key of ['a', 'b', 'a', 'b']) {
      expect(compiledSlice(path, key, () => compile(key))).toBe(`code of ${key}`);
    }
    expect(compile.mock.calls).toEqual([['a'], ['b']]);
  });

  it('hands the slice to the compiler with the text and AST of the module', () => {
    const path = moduleFile('export function first() {}\nexport function second() {}');
    expect(compiledSlice(path, 'names', module => {
      expect(module.text).toBe(readFileSync(path, 'utf8'));
      return module.ast.statements.map(statement => (statement as { name?: { text: string } }).name?.text).join();
    })).toBe('first,second');
    expect(sourceModule(path).ast).toBe(sourceModule(path).ast);
  });

  it('does not remember a compile that threw', () => {
    const path = moduleFile('const a = 1;');
    expect(() => compiledSlice(path, 'a', () => { throw new Error('missing function'); })).toThrow('missing function');
    expect(compiledSlice(path, 'a', () => 'found')).toBe('found');
  });

  describe('across processes', () => {
    const inAnotherProcess = async (path: string, compile: () => string) => {
      const entries = readdirSync(shared).map(name => join(shared, name));
      expect(entries).toHaveLength(1);
      return { entry: entries[0]!, read: () => freshSlice(path, compile) };
    };
    /** The same helper without this process's memory of the module. */
    async function freshSlice(path: string, compile: () => string): Promise<string> {
      const suffix = `?process=${sequence += 1}`;
      const fresh = await import(/* @vite-ignore */ `./helpers/source-slices.ts${suffix}`) as typeof import('./helpers/source-slices.js');
      return fresh.compiledSlice(path, 'key', compile);
    }

    it('reuses what another process of the run compiled', async () => {
      const path = moduleFile('const a = 1;');
      compiledSlice(path, 'key', () => 'compiled once');
      const other = await inAnotherProcess(path, () => 'compiled again');
      expect(await other.read()).toBe('compiled once');
    });

    it('compiles again after the module text changed', async () => {
      const path = moduleFile('const a = 1;');
      compiledSlice(path, 'key', () => 'old text');
      const other = await inAnotherProcess(path, () => 'new text');
      writeFileSync(path, 'const a = 2;');
      expect(await other.read()).toBe('new text');
    });

    it('treats a torn or altered entry as a miss instead of running it', async () => {
      const path = moduleFile('const a = 1;');
      compiledSlice(path, 'key', () => 'return 1;');
      const other = await inAnotherProcess(path, () => 'return 1; // compiled again');
      writeFileSync(other.entry, readFileSync(other.entry, 'utf8').slice(0, -3));
      expect(await other.read()).toBe('return 1; // compiled again');
    });

    it('shares nothing outside a run that provides a directory', async () => {
      vi.stubEnv('BOTMUX_TEST_SLICE_CACHE_DIR', '');
      const path = moduleFile('const a = 1;');
      compiledSlice(path, 'key', () => 'mine');
      expect(await freshSlice(path, () => 'theirs')).toBe('theirs');
    });
  });
});
