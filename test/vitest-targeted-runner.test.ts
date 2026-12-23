import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  chunkTargetFiles,
  loadAndValidateTargetFiles,
  parseVitestTargetedArgs,
  runVitestTargeted,
} from '../scripts/run-vitest-targeted.mjs';
import { VITEST_ONLY_ALLOWLIST_ENV, loadVitestOnlyAllowlist } from '../scripts/duration-shards.mjs';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = join(ROOT, 'scripts/run-vitest-targeted.mjs');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

describe('run-vitest-targeted argument parsing, validation, and chunking', () => {
  it('parses --files-from, --vitest-only-allowlist, --shard, --dry-run, chunk bounds, and forwards extra Vitest args', () => {
    expect(parseVitestTargetedArgs(['--files-from', 'targets.txt', '--maxWorkers=2'])).toEqual({
      filesFrom: 'targets.txt',
      vitestOnlyAllowlist: false,
      shard: undefined,
      dryRun: false,
      chunkSize: 80,
      chunkBytes: 32 * 1024,
      extraArgs: ['--maxWorkers=2'],
    });
    expect(parseVitestTargetedArgs(['--files-from=targets.txt', '--chunk-size=10', '--chunk-bytes=1024', '--bail'])).toEqual({
      filesFrom: 'targets.txt',
      vitestOnlyAllowlist: false,
      shard: undefined,
      dryRun: false,
      chunkSize: 10,
      chunkBytes: 1024,
      extraArgs: ['--bail'],
    });
    expect(parseVitestTargetedArgs(['--vitest-only-allowlist', '--shard=1/2', '--dry-run', '--maxWorkers=2'])).toEqual({
      filesFrom: undefined,
      vitestOnlyAllowlist: true,
      shard: { index: 1, count: 2 },
      dryRun: true,
      chunkSize: 80,
      chunkBytes: 32 * 1024,
      extraArgs: ['--maxWorkers=2'],
    });

    for (const invalid of [
      [],
      ['--files-from'],
      ['--files-from='],
      ['--files-from=a.txt', '--files-from=b.txt'],
      ['--files-from=a.txt', '--vitest-only-allowlist'],
      ['--files-from=a.txt', '--shard=1/1'],
      ['--vitest-only-allowlist', '--shard=0/1'],
      ['--vitest-only-allowlist', '--shard=2/1'],
      ['--vitest-only-allowlist', '--shard=1/1', '--shard=1/2'],
      ['--files-from=a.txt', '--chunk-size=0'],
      ['--files-from=a.txt', '--chunk-bytes=10'],
    ]) {
      expect(() => parseVitestTargetedArgs(invalid)).toThrow();
    }
  });

  it('loads, normalizes, and deduplicates valid unit tests while rejecting empty, invalid, or missing entries', () => {
    const dir = makeTempDir('vitest-targeted-load-');
    writeRel(dir, 'test/a.test.ts', 'export {};\n');
    writeRel(dir, 'test/sub/b.spec.ts', 'export {};\n');

    const validList = join(dir, 'valid.txt');
    writeFileSync(validList, '# comment\n\n./test/a.test.ts\ntest\\sub\\b.spec.ts\ntest/a.test.ts\n', 'utf8');
    expect(loadAndValidateTargetFiles(validList, dir)).toEqual(['test/a.test.ts', 'test/sub/b.spec.ts']);

    const emptyList = join(dir, 'empty.txt');
    writeFileSync(emptyList, '# only comments\n\n', 'utf8');
    expect(() => loadAndValidateTargetFiles(emptyList, dir)).toThrow(/0 targeted Vitest files/);

    const missingList = join(dir, 'missing.txt');
    writeFileSync(missingList, 'test/not-on-disk.test.ts\n', 'utf8');
    expect(() => loadAndValidateTargetFiles(missingList, dir)).toThrow(/missing targeted Vitest file/);

    const badPaths = join(dir, 'invalid.txt');
    writeFileSync(badPaths, 'test/foo.e2e.ts\n', 'utf8');
    expect(() => loadAndValidateTargetFiles(badPaths, dir)).toThrow(/invalid targeted Vitest path/);

    const traversal = join(dir, 'traversal.txt');
    writeFileSync(traversal, '../escape.test.ts\n', 'utf8');
    expect(() => loadAndValidateTargetFiles(traversal, dir)).toThrow(/invalid targeted Vitest path/);

    expect(() => loadAndValidateTargetFiles(join(dir, 'does-not-exist.txt'), dir)).toThrow(/does not exist/);
  });

  it('chunks files by both maxFiles and maxBytes without dropping or reordering entries', () => {
    const files = Array.from({ length: 10 }, (_, i) => `test/case-${String(i).padStart(2, '0')}.test.ts`);
    expect(chunkTargetFiles(files, { maxFiles: 4, maxBytes: 1024 })).toEqual([
      files.slice(0, 4),
      files.slice(4, 8),
      files.slice(8, 10),
    ]);

    // Tight byte cap splits into small argv-safe chunks even when maxFiles is large.
    const byteChunks = chunkTargetFiles(files, { maxFiles: 100, maxBytes: 45 });
    expect(byteChunks.length).toBeGreaterThan(2);
    expect(byteChunks.flat()).toEqual(files);
  });

  it('runs each chunk with --project unit --passWithNoTests=false and stops on first failure', () => {
    const dir = makeTempDir('vitest-targeted-exec-');
    const files = ['test/one.test.ts', 'test/two.test.ts', 'test/three.test.ts'];
    for (const f of files) writeRel(dir, f, 'export {};\n');
    const listFile = join(dir, 'targets.txt');
    writeFileSync(listFile, `${files.join('\n')}\n`, 'utf8');

    const calls: Array<{ args: string[]; env?: Record<string, string | undefined> }> = [];
    const okCode = runVitestTargeted(['--files-from', listFile, '--chunk-size=2', '--maxWorkers=2'], {
      cwd: dir,
      log: () => {},
      spawnVitest: (args, _cwd, env) => {
        calls.push({ args, env });
        return 0;
      },
    });
    expect(okCode).toBe(0);
    expect(calls).toEqual([
      {
        args: ['run', '--project', 'unit', '--passWithNoTests=false', '--maxWorkers=2', 'test/one.test.ts', 'test/three.test.ts'],
        env: { [VITEST_ONLY_ALLOWLIST_ENV]: undefined },
      },
      {
        args: ['run', '--project', 'unit', '--passWithNoTests=false', '--maxWorkers=2', 'test/two.test.ts'],
        env: { [VITEST_ONLY_ALLOWLIST_ENV]: undefined },
      },
    ]);

    const failCalls: string[][] = [];
    const failCode = runVitestTargeted(['--files-from', listFile, '--chunk-size=2'], {
      cwd: dir,
      log: () => {},
      spawnVitest: (args) => {
        failCalls.push(args);
        return 1;
      },
    });
    expect(failCode).toBe(1);
    expect(failCalls).toHaveLength(1);
  });

  it('supports --vitest-only-allowlist (with explicit env switch, shard plan, and --dry-run)', () => {
    const dir = makeTempDir('vitest-allowlist-exec-');
    writeRel(dir, 'test/a.test.ts', 'export {};\n');
    writeRel(dir, 'test/b.test.ts', 'export {};\n');
    writeRel(dir, 'test/vitest-only-allowlist.json', '["test/a.test.ts","test/b.test.ts"]\n');

    const logs: string[] = [];
    const dryCalls: string[][] = [];
    expect(runVitestTargeted(['--vitest-only-allowlist', '--shard=1/1', '--dry-run'], {
      cwd: dir,
      log: (msg) => logs.push(msg),
      spawnVitest: (args) => {
        dryCalls.push(args);
        return 0;
      },
    })).toBe(0);
    expect(dryCalls).toEqual([]);
    expect(logs.join('\n')).toContain('Shard 1/1: 2/2 allowlist file(s)');

    const execCalls: Array<{ args: string[]; env?: Record<string, string | undefined> }> = [];
    expect(runVitestTargeted(['--vitest-only-allowlist', '--shard=1/2', '--maxWorkers=2'], {
      cwd: dir,
      log: () => {},
      spawnVitest: (args, _cwd, env) => {
        execCalls.push({ args, env });
        return 0;
      },
    })).toBe(0);
    expect(execCalls).toEqual([
      {
        args: ['run', '--project', 'unit', '--passWithNoTests=false', '--shard=1/2', '--maxWorkers=2'],
        env: { [VITEST_ONLY_ALLOWLIST_ENV]: '1' },
      },
    ]);

    // A non-empty allowlist with an accidentally empty shard still fails closed.
    expect(() => runVitestTargeted(['--vitest-only-allowlist', '--shard=3/3', '--dry-run'], {
      cwd: dir,
      log: () => {},
    })).toThrow(/0 allowlist Vitest files/);

    // Fails closed when an allowlist file is missing from disk.
    writeRel(dir, 'test/vitest-only-allowlist.json', '["test/a.test.ts","test/missing.test.ts"]\n');
    expect(() => runVitestTargeted(['--vitest-only-allowlist', '--dry-run'], { cwd: dir, log: () => {} }))
      .toThrow(/missing Vitest-only allowlist file/);
  });

  it('executes the completed empty allowlist with an explicit no-tests success only in that mode', () => {
    const dir = makeTempDir('vitest-empty-allowlist-exec-');
    writeRel(dir, 'test/vitest-only-allowlist.json', '[]\n');
    const calls: Array<{ args: string[]; env?: Record<string, string | undefined> }> = [];
    const logs: string[] = [];

    expect(runVitestTargeted(['--vitest-only-allowlist', '--shard=2/2'], {
      cwd: dir,
      log: (msg) => logs.push(msg),
      spawnVitest: (args, _cwd, env) => {
        calls.push({ args, env });
        return 0;
      },
    })).toBe(0);
    expect(calls).toEqual([{
      args: ['run', '--project', 'unit', '--passWithNoTests=true', '--shard=2/2'],
      env: { [VITEST_ONLY_ALLOWLIST_ENV]: '1' },
    }]);
    expect(logs.join('\n')).toContain('Shard 2/2: 0/0 allowlist file(s)');
    expect(logs.join('\n')).toContain('(0 allowlist file(s)) passed');
  });

  it('exits non-zero via CLI on an empty target file and passes on a real unit test and allowlist dry-run', () => {
    const dir = makeTempDir('vitest-targeted-cli-');
    const emptyFile = join(dir, 'empty.txt');
    writeFileSync(emptyFile, '\n', 'utf8');
    const emptyRes = spawnSyncTsScript(SCRIPT, ['--files-from', emptyFile], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(emptyRes.status).toBe(1);
    expect(emptyRes.stderr).toContain('0 targeted Vitest files');

    const validFile = join(dir, 'valid.txt');
    writeFileSync(validFile, 'test/ci-unit-shards.test.ts\n', 'utf8');
    const okRes = spawnSyncTsScript(SCRIPT, ['--files-from', validFile, '--maxWorkers=2'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(okRes.status, okRes.stderr).toBe(0);
    expect(okRes.stdout).toContain('[vitest-targeted] Running 1 targeted unit test file(s)');
    expect(okRes.stdout).toContain('[vitest-targeted] All 1 targeted unit test file(s) passed.');

    const allowlistCount = loadVitestOnlyAllowlist().length;
    const dryRes = spawnSyncTsScript(SCRIPT, ['--vitest-only-allowlist', '--shard=1/1', '--dry-run'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(dryRes.status, dryRes.stderr).toBe(0);
    expect(dryRes.stdout).toContain(`Shard 1/1: ${allowlistCount}/${allowlistCount} allowlist file(s)`);
  });
});
