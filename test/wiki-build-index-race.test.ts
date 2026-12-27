import { afterEach, describe, expect, it } from 'vitest';
import fs, {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildWikiL1IndexMarkdown,
  initCompiledWiki,
  lintCompiledWiki,
} from '../src/core/wiki/index.js';
import { spawnTsScript, spawnSyncTsScript } from './helpers/ts-runner.js';

const tempDirs: string[] = [];
const originalReaddir = fs.readdirSync;
const originalRename = fs.renameSync;
const originalOpen = fs.openSync;
const originalClose = fs.closeSync;

function restoreFs(): void {
  fs.readdirSync = originalReaddir;
  fs.renameSync = originalRename;
  fs.openSync = originalOpen;
  fs.closeSync = originalClose;
  syncBuiltinESMExports();
}

afterEach(() => {
  restoreFs();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeWiki(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(root);
  initCompiledWiki(root, { template: 'team', now: new Date('2026-12-25T00:00:00Z') });
  return root;
}

function writePage(root: string, name: string): void {
  writeFileSync(join(root, `entities/${name}.md`), [
    '---',
    `title: "${name}"`,
    'type: entity',
    'updated: 2026-12-25',
    `summary: "${name} summary"`,
    '---',
    '',
    `# ${name}`,
    '',
  ].join('\n'));
}

function writeLedger(root: string): void {
  mkdirSync(join(root, 'ledger'));
  writeFileSync(
    join(root, 'ledger/schema.yaml'),
    'version: 1\nentity_types: [service, decision]\nrelation_types: []\nentity_files: [entities.yaml]\nrelation_files: []\n',
  );
  writeFileSync(
    join(root, 'ledger/entities.yaml'),
    'entities:\n  - id: service:safe\n    type: service\n    title: "Safe Service"\n    security:\n      classification: public\n',
  );
}

function tempFiles(root: string): string[] {
  return readdirSync(root).filter((name) => name.startsWith('.tmp-wiki-'));
}

describe('Wiki build-index publication races', () => {
  it('recollects and publishes a valid candidate when a formal page disappears before rename', () => {
    const root = makeWiki('wiki-race-delete-page-');
    writePage(root, 'worker');
    expect(buildWikiL1IndexMarkdown(root, { write: true }).written).toBe(true);
    let intercepted = 0;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (intercepted === 0 && String(to) === join(root, 'index.md') && String(from).includes('.tmp-wiki-')) {
        intercepted += 1;
        unlinkSync(join(root, 'entities/worker.md'));
      }
      return originalRename(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();

    const result = buildWikiL1IndexMarkdown(root, { write: true });
    expect(intercepted).toBe(1);
    expect(result.written).toBe(true);
    expect(result.lint?.ok).toBe(true);
    expect(readFileSync(join(root, 'index.md'), 'utf8')).not.toContain('entities/worker.md');
    expect(lintCompiledWiki(root).ok).toBe(true);
  });

  it('preserves an in-place human index edit injected immediately before rename', () => {
    const root = makeWiki('wiki-race-manual-index-');
    const human = '# HUMAN EDIT THAT MUST NOT BE LOST\n';
    let intercepted = 0;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (intercepted === 0 && String(to) === join(root, 'index.md') && String(from).includes('.tmp-wiki-')) {
        intercepted += 1;
        writeFileSync(to, human);
      }
      return originalRename(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();

    const result = buildWikiL1IndexMarkdown(root, { write: true });
    expect(intercepted).toBe(1);
    expect(result.written).toBe(false);
    expect(result.errors?.length).toBeGreaterThan(0);
    expect(readFileSync(join(root, 'index.md'), 'utf8')).toBe(human);
  });

  it('restores the old index when ledger input becomes invalid before rename', () => {
    const root = makeWiki('wiki-race-ledger-invalid-');
    writeLedger(root);
    expect(buildWikiL1IndexMarkdown(root, { write: true }).written).toBe(true);
    const original = readFileSync(join(root, 'index.md'), 'utf8');
    writeFileSync(
      join(root, 'ledger/entities.yaml'),
      [
        '',
        '  - id: decision:rollback-marker',
        '    type: decision',
        '    title: "Rollback Marker"',
        '    fact: "ROLLBACK_CANDIDATE_MARKER"',
        '    security:',
        '      classification: internal',
        '',
      ].join('\n'),
      { encoding: 'utf8', flag: 'a' },
    );
    let intercepted = 0;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (intercepted === 0 && String(to) === join(root, 'index.md') && String(from).includes('.tmp-wiki-')) {
        intercepted += 1;
        writeFileSync(
          join(root, 'ledger/entities.yaml'),
          'entities:\n  - id: service:safe\n    type: service\n    title: "Changed"\n    fact: "sk-proj-1234567890abcdef1234567890"\n    security:\n      acl_scopes: "not-an-array"\n',
        );
      }
      return originalRename(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();

    const result = buildWikiL1IndexMarkdown(root, { write: true });
    expect(intercepted).toBe(1);
    expect(result.written).toBe(false);
    expect(result.errors?.some((error) => error.startsWith('Gate 6:'))).toBe(true);
    expect(result.errors?.some((error) => error.startsWith('Gate 4:'))).toBe(true);
    expect(readFileSync(join(root, 'index.md'), 'utf8')).toBe(original);
  });

  it('fails the current lint when schema or YAML appears during directory traversal', () => {
    const schemaRoot = makeWiki('wiki-race-schema-appears-');
    mkdirSync(join(schemaRoot, 'ledger'));
    let schemaReads = 0;
    fs.readdirSync = ((path: fs.PathLike, options?: unknown) => {
      if (String(path) === join(schemaRoot, 'ledger')) {
        schemaReads += 1;
        if (schemaReads === 3) writeFileSync(join(schemaRoot, 'ledger/schema.yaml'), 'version: 99\nentity_types: []\n');
      }
      return originalReaddir(path as never, options as never);
    }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    const schemaRace = lintCompiledWiki(schemaRoot);
    restoreFs();
    expect(schemaRace.ok).toBe(false);
    expect(schemaRace.errors.some((error) => error.includes('changed during inspection'))).toBe(true);
    expect(lintCompiledWiki(schemaRoot).errors.some((error) => error.includes('"version" must be 1'))).toBe(true);

    const yamlRoot = makeWiki('wiki-race-yaml-appears-');
    mkdirSync(join(yamlRoot, 'ledger'));
    let yamlReads = 0;
    fs.readdirSync = ((path: fs.PathLike, options?: unknown) => {
      const result = originalReaddir(path as never, options as never);
      if (String(path) === join(yamlRoot, 'ledger')) {
        yamlReads += 1;
        if (yamlReads === 3) {
          writeFileSync(
            join(yamlRoot, 'ledger/late.YAML'),
            'note: "sk-proj-1234567890abcdef1234567890"\nchat: "oc_1234567890abcdef1234"\n',
          );
        }
      }
      return result;
    }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    const yamlRace = lintCompiledWiki(yamlRoot);
    restoreFs();
    expect(yamlRace.ok).toBe(false);
    expect(yamlRace.errors.some((error) => error.includes('changed during inspection'))).toBe(true);
    const stable = lintCompiledWiki(yamlRoot);
    expect(stable.errors.some((error) => error.startsWith('Gate 4:') && error.includes('late.YAML'))).toBe(true);
    expect(stable.errors.some((error) => error.startsWith('Gate 5:') && error.includes('late.YAML'))).toBe(true);
  });

  it('rejects a secret-bearing candidate before any publish rename', () => {
    const root = makeWiki('wiki-race-candidate-secret-');
    const original = readFileSync(join(root, 'index.md'), 'utf8');
    let publishRenames = 0;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === join(root, 'index.md') && String(from).includes('.tmp-wiki-')) publishRenames += 1;
      return originalRename(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();

    const result = buildWikiL1IndexMarkdown(root, {
      write: true,
      title: 'sk-proj-1234567890abcdef1234567890',
    });
    expect(result.written).toBe(false);
    expect(result.errors?.some((error) => error.startsWith('Gate 4:') && error.includes('index.md'))).toBe(true);
    expect(publishRenames).toBe(0);
    expect(readFileSync(join(root, 'index.md'), 'utf8')).toBe(original);
    expect(tempFiles(root)).toEqual([]);
  });

  it('cleans the staged index when close reports an error after closing the descriptor', () => {
    const root = makeWiki('wiki-race-close-error-');
    const original = readFileSync(join(root, 'index.md'), 'utf8');
    let stagedPath = '';
    let stagedFd = -1;
    fs.openSync = ((path: unknown, flags: unknown, mode?: unknown) => {
      const fd = originalOpen(path as never, flags as never, mode as never);
      if (String(path).includes('.tmp-wiki-')) {
        stagedPath = String(path);
        stagedFd = fd;
      }
      return fd;
    }) as typeof fs.openSync;
    fs.closeSync = ((fd: number) => {
      if (fd === stagedFd) {
        originalClose(fd);
        throw Object.assign(new Error('injected close failure after successful close'), { code: 'EIO' });
      }
      return originalClose(fd);
    }) as typeof fs.closeSync;
    syncBuiltinESMExports();

    let thrown: unknown;
    try {
      buildWikiL1IndexMarkdown(root, { write: true });
    } catch (error) {
      thrown = error;
    }
    restoreFs();
    expect((thrown as NodeJS.ErrnoException)?.code).toBe('EIO');
    expect(stagedPath).not.toBe('');
    expect(readFileSync(join(root, 'index.md'), 'utf8')).toBe(original);
    expect(tempFiles(root)).toEqual([]);
  });

  it('converges overlapped processes to fresh input without stale success or temporary files', async () => {
    const root = makeWiki('wiki-race-process-overlap-');
    for (const name of ['alpha', 'beta', 'gamma']) writePage(root, name);
    const expectedFormalPages = lintCompiledWiki(root).stats.formalPages + 1;
    const indexModule = JSON.stringify(join(process.cwd(), 'src/core/wiki/index.js'));
    const worker = join(root, 'build-worker.ts');
    writeFileSync(worker, `
      import fs from 'node:fs';
      import { existsSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { buildWikiL1IndexMarkdown } from ${indexModule};
      const [root, mode, readyPath, releasePath] = process.argv.slice(2);
      const originalRename = fs.renameSync;
      if (mode === 'slow') {
        const waitArray = new Int32Array(new SharedArrayBuffer(4));
        fs.renameSync = ((from, to) => {
          if (String(from).includes('.tmp-wiki-') && String(to) === root + '/index.md') {
            fs.writeFileSync(readyPath, 'ready\\n');
            const deadline = Date.now() + 20_000;
            while (!existsSync(releasePath)) {
              if (Date.now() > deadline) throw new Error('barrier timeout');
              Atomics.wait(waitArray, 0, 0, 10);
            }
          }
          return originalRename(from, to);
        });
        syncBuiltinESMExports();
      }
      const result = buildWikiL1IndexMarkdown(root, { write: true });
      console.log(JSON.stringify({ written: result.written, lintOk: result.lint?.ok, formalPages: result.formalPages }));
    `);
    const ready = join(root, 'ready.barrier');
    const release = join(root, 'release.barrier');
    const slowChild = spawnTsScript(worker, [root, 'slow', ready, release], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let slowStdout = '';
    let slowStderr = '';
    const slowResultPromise = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      slowChild.stdout?.on('data', (chunk) => { slowStdout += String(chunk); });
      slowChild.stderr?.on('data', (chunk) => { slowStderr += String(chunk); });
      slowChild.on('error', reject);
      slowChild.on('close', (code) => resolve({ code, stdout: slowStdout, stderr: slowStderr }));
    });

    try {
      const deadline = Date.now() + 20_000;
      while (!existsSync(ready)) {
        if (slowChild.exitCode !== null) {
          throw new Error(`slow build exited before barrier (${slowChild.exitCode}): ${slowStderr}`);
        }
        if (Date.now() > deadline) throw new Error(`timed out waiting for slow build barrier: ${slowStderr}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      writePage(root, 'delta');
      const newer = spawnSyncTsScript(worker, [root], {
        encoding: 'utf8',
        env: process.env,
        timeout: 20_000,
      });
      expect(newer.error).toBeUndefined();
      if (newer.status === 0) {
        expect(JSON.parse(newer.stdout).written).toBe(true);
      } else {
        expect(newer.stderr.length).toBeGreaterThan(0);
      }
    } finally {
      writeFileSync(release, 'release\n');
    }

    const slow = await slowResultPromise;
    expect(slow.code, slow.stderr).toBe(0);
    expect(JSON.parse(slow.stdout).formalPages).toBe(expectedFormalPages);
    expect(readFileSync(join(root, 'index.md'), 'utf8')).toContain('entities/delta.md');
    expect(lintCompiledWiki(root).ok).toBe(true);
    expect(tempFiles(root)).toEqual([]);
    expect(existsSync(join(root, '.botmux-build-index.lock'))).toBe(false);
  });
});
