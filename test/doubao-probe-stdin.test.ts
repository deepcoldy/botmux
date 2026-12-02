import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDoubaoAdapter } from '../src/adapters/cli/doubao.js';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    const pidFile = join(root, 'pid');
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* Already reaped. */ }
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

// Execute a self-contained JS fixture with the current Node/Bun runtime.
// No login, network, native CLI, or host session state is involved.
function executable(body: string): string {
  const root = mkdtempSync(join(tmpdir(), 'doubao-stdin-test-'));
  roots.push(root);
  const file = join(root, 'doubao');
  writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  chmodSync(file, 0o700);
  return file;
}

// These executable shebang fixtures are POSIX-only; production also retains
// the Windows direct-child termination path.
describe.skipIf(process.platform === 'win32')('Doubao read-only model probes', () => {
  it('supplies private, readable EOF stdin to version and model discovery', async () => {
    const file = executable(`
      const fs = require('node:fs');
      const stat = fs.fstatSync(0);
      if (!stat.isFile()) {
        console.error('stdin must be a terminal, pipe or regular file');
        process.exit(1);
      }
      if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) process.exit(2);
      if (fs.readSync(0, Buffer.alloc(1), 0, 1, null) !== 0) process.exit(3);
      if (process.env.DOUBAO_CLI_NO_UPDATE_CHECK !== '1') process.exit(4);
      if (process.argv[2] === '--version') console.log('doubao 2.37.4');
      else console.log(JSON.stringify({
        result: { models: [{ id: 'model-id-61', name: 'GPT 6.1 Sol' }] }
      }));
    `);
    const adapter = createDoubaoAdapter(file);
    const models = await adapter.detectModels!();
    expect(models).toEqual(['model-id-61']);
    expect(adapter.buildArgs({
      sessionId: 'test', resume: false, disableCliBypass: true,
      model: models![0], reasoningEffort: 'xhigh',
    })).toEqual(['--model', 'model-id-61', '--effort', 'xhigh']);
  });

  it('keeps account failures unknown even when stdout contains a valid model list', async () => {
    const file = executable(`
      if (process.argv[2] === '--version') console.log('doubao 2.37.4');
      else {
        console.log(JSON.stringify({ result: { models: [{ id: 'not-available' }] } }));
        console.error('account unavailable');
        process.exitCode = 3;
      }
    `);
    await expect(createDoubaoAdapter(file).detectModels!()).resolves.toBeNull();
  });

  it.each(['stdout', 'stderr'] as const)('rejects oversized %s without accepting partial results', async stream => {
    const file = executable(`
      if (process.argv[2] === '--version') console.log('doubao 2.37.4');
      else {
        process.stdout.write(JSON.stringify({ result: { models: [{ id: 'partial' }] } }));
        process.${stream}.write(' '.repeat(2 * 1024 * 1024));
      }
    `);
    await expect(createDoubaoAdapter(file).detectModels!()).resolves.toBeNull();
  });

  it('retains legacy model diagnostics from a nonzero exit', async () => {
    const file = executable(`
      if (process.argv[2] === '--version') console.log('doubao 2.36.2');
      else {
        console.error('Error: Unsupported --model value. Available models: Auto, Legacy model. Start doubao without --model.');
        process.exitCode = 1;
      }
    `);
    await expect(createDoubaoAdapter(file).detectModels!()).resolves.toEqual(['Auto', 'Legacy model']);
  });

  it('returns unknown for a missing executable', async () => {
    const file = executable('');
    rmSync(file);
    await expect(createDoubaoAdapter(file).detectModels!()).resolves.toBeNull();
  });

  it('cleans private stdin files after concurrent discoveries', async () => {
    const file = executable(`
      if (process.argv[2] === '--version') console.log('doubao 2.37.4');
      else console.log(JSON.stringify({ result: { models: [{ id: 'concurrent' }] } }));
    `);
    const root = mkdtempSync(join(tmpdir(), 'doubao-probe-cleanup-'));
    roots.push(root);
    vi.stubEnv('TMPDIR', root);
    vi.stubEnv('TEMP', root);
    await expect(Promise.all(Array.from({ length: 4 }, () =>
      createDoubaoAdapter(file).detectModels!(),
    ))).resolves.toEqual(Array.from({ length: 4 }, () => ['concurrent']));
    expect(readdirSync(root)).toEqual([]);
  });

  it('bounds a probe that ignores graceful termination', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-probe-timeout-'));
    roots.push(root);
    const pidFile = join(root, 'pid');
    const file = executable(`
      if (process.argv[2] === '--version') console.log('doubao 2.37.4');
      else {
        require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 10000);
      }
    `);
    let first = true;
    const now = () => { if (first) { first = false; return 0; } return 9000; };
    await expect(createDoubaoAdapter(file, { now }).detectModels!()).resolves.toBeNull();
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    // Allow the OS to finish reaping an already-killed, task-owned child.
    for (let i = 0; i < 50; i++) {
      try { process.kill(pid, 0); } catch { return; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it.skipIf(process.platform === 'win32')('retires descendants retaining the captured pipes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-probe-descendant-'));
    roots.push(root);
    const pidFile = join(root, 'pid');
    const descendant = `
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 10000);
    `;
    const file = executable(`
      if (process.argv[2] === '--version') console.log('doubao 2.37.4');
      else {
        const child = require('node:child_process').spawn(process.execPath,
          ['-e', ${JSON.stringify(descendant)}], { stdio: ['ignore', 'inherit', 'inherit'] });
        child.unref();
      }
    `);
    let first = true;
    const now = () => { if (first) { first = false; return 0; } return 9000; };
    await expect(createDoubaoAdapter(file, { now }).detectModels!()).resolves.toBeNull();
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    for (let i = 0; i < 50; i++) {
      try { process.kill(pid, 0); } catch { return; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
