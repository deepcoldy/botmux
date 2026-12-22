/**
 * Concurrency regression for the Pi turn-boundary extension materialization.
 *
 * In a compiled single-file binary the extension is materialized to a shared
 * fixed path (`~/.botmux/pi-skills/extensions/pi-turn-boundary-extension.js`).
 * Several worker generations can materialize it at once (first deploy / content
 * upgrade). A truncating `writeFileSync` lets a concurrent reader observe an
 * empty/partial file; Pi treats an unreadable `--extension` as fatal. The fix is
 * the repo atomic temp-file + rename helper, so readers only ever see the
 * complete old or complete new content.
 *
 * This drives REAL child processes (a tight reader plus concurrent writers)
 * because the truncate window is not observable inside one synchronous event
 * loop. The stale content the writers install is itself written atomically, so
 * any partial read is attributable to the materialize write under test.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PI_TURN_BOUNDARY_EXTENSION_SOURCE } from '../src/adapters/cli/pi-turn-boundary-extension-data.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import type { ChildProcess } from 'node:child_process';

const READER_MS = 7_000;
const WRITER_CYCLES = 300;
const WRITER_COUNT = 4;

function waitForExit(child: ChildProcess, timeoutMs = 30_000): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('child process timed out'));
    }, timeoutMs);
    child.once('exit', code => {
      clearTimeout(timer);
      resolve(code);
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe('Pi extension materialization atomicity under concurrency', () => {
  const children: ChildProcess[] = [];
  let home: string | undefined;

  afterEach(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    children.length = 0;
    if (home) rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  it('never lets a concurrent reader observe a partial extension file', async () => {
    home = mkdtempSync(join(tmpdir(), 'pi-ext-atomic-'));
    const extDir = join(home, '.botmux', 'pi-skills', 'extensions');
    const extPath = join(extDir, 'pi-turn-boundary-extension.js');
    const resultPath = join(home, 'reader-result.json');
    const stale = `// stale extension marker ${'x'.repeat(4000)}\n`;

    const childEnv = { ...process.env, HOME: home, TMPDIR: home };

    const readerSource = `
      import { readFileSync, writeFileSync } from 'node:fs';
      const extPath = ${JSON.stringify(extPath)};
      const resultPath = ${JSON.stringify(resultPath)};
      const FULL = ${JSON.stringify(PI_TURN_BOUNDARY_EXTENSION_SOURCE)};
      const STALE = ${JSON.stringify(stale)};
      const deadline = Date.now() + ${READER_MS};
      let reads = 0;
      let bad = 0;
      let firstBad = '';
      while (Date.now() < deadline) {
        let content;
        try { content = readFileSync(extPath, 'utf8'); } catch { continue; }
        reads += 1;
        if (content !== FULL && content !== STALE) {
          bad += 1;
          if (!firstBad) firstBad = 'PARTIAL length=' + content.length + ' expected=' + FULL.length;
        }
      }
      writeFileSync(resultPath, JSON.stringify({ reads, bad, firstBad }));
    `;

    const writerSource = `
      import { mkdirSync } from 'node:fs';
      import { atomicWriteFileSync } from './src/utils/atomic-write.js';
      import { materializePiTurnBoundaryExtension } from './src/adapters/cli/pi.js';
      const extDir = ${JSON.stringify(extDir)};
      const extPath = ${JSON.stringify(extPath)};
      const stale = ${JSON.stringify(stale)};
      mkdirSync(extDir, { recursive: true });
      for (let i = 0; i < ${WRITER_CYCLES}; i++) {
        atomicWriteFileSync(extPath, stale, { mode: 0o644 });
        materializePiTurnBoundaryExtension();
      }
    `;

    const reader = spawnTsEvalWithRepoImports(readerSource, {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(reader);
    let readerErr = '';
    reader.stderr?.on('data', chunk => { readerErr += String(chunk); });

    const writers = Array.from({ length: WRITER_COUNT }, () => {
      const writer = spawnTsEvalWithRepoImports(writerSource, {
        cwd: process.cwd(),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(writer);
      let err = '';
      writer.stderr?.on('data', chunk => { err += String(chunk); });
      writer.on('exit', code => {
        if (code !== 0) readerErr += `writer exited ${code}: ${err.slice(-500)}\n`;
      });
      return writer;
    });

    await Promise.all(writers.map(w => waitForExit(w)));
    await waitForExit(reader, READER_MS + 20_000);

    let result: { reads: number; bad: number; firstBad?: string };
    try {
      result = JSON.parse(readFileSync(resultPath, 'utf8'));
    } catch (error) {
      throw new Error(`reader did not write a result: ${String(error)}\nstderr=${readerErr}`);
    }
    // Positive control: the reader must have actually sampled the shared file.
    expect(result.reads, `reader samples=${result.reads}`).toBeGreaterThan(100);
    expect(result.bad, `${result.firstBad ?? ''}\n${readerErr}`).toBe(0);
  }, 40_000);
});
