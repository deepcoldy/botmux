import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { resolveBunExecutable, spawnNodeTsScript, spawnSyncBunTsEvalWithRepoImports } from './helpers/ts-runner.js';

function probe(mode: string) {
  const result = spawnSyncBunTsEvalWithRepoImports("await import('./test/fixtures/pty-reader-probe.ts')", {
    cwd: process.cwd(), env: { ...process.env, BOTMUX_TEST_PTY_PROBE_MODE: mode }, encoding: 'utf8', timeout: 8000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, String(result.stderr)).toBe(0);
  return JSON.parse(String(result.stdout).trim());
}

/** What the exit-* probes write right before exiting (see the fixture). */
const EXIT_OUTPUT = Array.from({ length: 256 }, (_, i) => String(i).padStart(62, '0') + '\r\n').join('') + 'TAIL';

describe.skipIf(!resolveBunExecutable())('Bun.Terminal compatibility', () => {
  it('survives idle gaps and decodes UTF-8 split across separate writes', () => {
    const result = probe('gap');
    expect(result.output).toBe('first你好last');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(350);
    expect(result.exit).toEqual({ exitCode: 0, signal: 0 });
  });
  it('preserves interactive input and terminal resizing', () => {
    const result = probe('input');
    expect(result.output).toContain('31 99');
    expect(result.output).toContain('reply:hello');
    expect(result.exit).toEqual({ exitCode: 0, signal: 0 });
  });
  it('keeps an idle child alive until explicitly cancelled and reports its signal', () => {
    const result = probe('cancel');
    expect(result.liveBeforeKill).toBe(true);
    expect(result.output).toBe('READY');
    expect(result.exit.signal).toBe(15);
  });
  it('nudgeRead is a harmless no-op while echo stays interactive', () => {
    const result = probe('echo-nudge');
    expect(result.output).toContain('r:11;');
    const slow = (result.echoLatencies as number[]).filter(ms => ms >= 15);
    expect(slow.length, JSON.stringify(result.echoLatencies)).toBeLessThanOrEqual(2);
  });
  it('preserves buffered output across pause/resume and large bursts', () => {
    const result = probe('pause');
    expect(result.output).toBe('first' + 'A'.repeat(262144) + 'last');
    expect(result.exit).toEqual({ exitCode: 0, signal: 0 });
  });
  it('drains all queued output before onExit even while delivery is paused', () => {
    const result = probe('pause-exit');
    expect(result.output).toBe('first' + 'A'.repeat(262144) + 'TAIL_AFTER_PAUSE');
    expect(result.exit).toEqual({ exitCode: 0, signal: 0 });
  });
  it('keeps output the child wrote before exiting when the reader had not caught up', () => {
    const result = probe('exit-burst');
    expect(result.output.length).toBe(EXIT_OUTPUT.length);
    expect(result.output).toBe(EXIT_OUTPUT);
    expect(result.exit).toEqual({ exitCode: 0, signal: 0 });
  });
  it('keeps queued output when a background process holds the terminal open after child exit', () => {
    const result = probe('exit-stall');
    expect(result.teardownStalls).toBe(0);
    const output = String(result.output).replace(/^\d+:/, '');
    expect(output.length).toBe(EXIT_OUTPUT.length);
    expect(output).toBe(EXIT_OUTPUT);
    expect(result.heldOpen).toBe(true);
    expect(result.exit).toEqual({ exitCode: 0, signal: 0 });
  });
});

describe('pure Node runtime boundary', () => {
  it('fails with a clear Bun.Terminal hint instead of loading a native addon', async () => {
    const child = spawnNodeTsScript(resolve('test/fixtures/pty-node-runtime-error.ts'), [], { stdio: 'pipe' });
    let output = '';
    let error = '';
    child.stdout!.on('data', data => { output += data; });
    child.stderr!.on('data', data => { error += data; });
    const code = await new Promise<number | null>((resolveExit, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Node boundary probe timed out')); }, 8000);
      child.on('error', reject);
      child.once('close', value => { clearTimeout(timer); resolveExit(value); });
    });
    expect(code, error).toBe(0);
    const result = JSON.parse(output.trim());
    expect(result.error).toContain('Bun.Terminal');
    expect(result.error).toContain('Node.js');
  });
});
