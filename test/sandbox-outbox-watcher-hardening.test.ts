import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MAX_OUTBOX_REQUEST_BYTES,
  readOutboxRequestFileSafe,
  startOutboxWatcher,
} from '../src/adapters/backend/sandbox.js';

const roots: string[] = [];

function makeTempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function tryCreateFifo(fifoPath: string): boolean {
  if (process.platform === 'win32') return false;
  try {
    execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('readOutboxRequestFileSafe', () => {
  it('reads regular request files up to maxBytes including exact boundary and empty files', () => {
    const outbox = makeTempRoot('botmux-req-safe-ok-');
    const maxId = 'a'.repeat(128);
    writeFileSync(join(outbox, `${maxId}.req.json`), '{"ok":true}');
    const ok = readOutboxRequestFileSafe(outbox, `${maxId}.req.json`);
    expect(ok).toEqual({ ok: true, id: maxId, raw: '{"ok":true}' });

    const exact = 'x'.repeat(64);
    writeFileSync(join(outbox, 'exact-64.req.json'), exact);
    expect(readOutboxRequestFileSafe(outbox, 'exact-64.req.json', 64)).toEqual({
      ok: true,
      id: 'exact-64',
      raw: exact,
    });

    writeFileSync(join(outbox, 'empty.req.json'), '');
    expect(readOutboxRequestFileSafe(outbox, 'empty.req.json', 64)).toEqual({
      ok: true,
      id: 'empty',
      raw: '',
    });
  });

  it.each([
    ['missing suffix', 'abc.json'],
    ['empty id', '.req.json'],
    ['leading dot', '.hidden.req.json'],
    ['leading dash', '-bad.req.json'],
    ['leading underscore', '_bad.req.json'],
    ['double dot inside id', 'a..b.req.json'],
    ['leading double dot', '..escape.req.json'],
    ['posix path separator', '../escape.req.json'],
    ['nested path separator', 'sub/req.req.json'],
    ['windows path separator', 'sub\\req.req.json'],
    ['whitespace in id', 'bad id.req.json'],
    ['shell metacharacter', 'bad$id.req.json'],
    ['id longer than 128 chars', `${'a'.repeat(129)}.req.json`],
  ])('rejects malformed request name: %s', (_label, name) => {
    const outbox = makeTempRoot('botmux-req-safe-name-');
    const res = readOutboxRequestFileSafe(outbox, name);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('invalid_name');
      expect(res.id).toBeUndefined();
    }
  });

  it('refuses symlinks without reading target content', () => {
    const root = makeTempRoot('botmux-req-safe-sym-');
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);
    const secret = join(root, 'secret.json');
    writeFileSync(secret, '{"secret":"DO_NOT_READ"}');
    symlinkSync(secret, join(outbox, 'sym-1.req.json'));

    const res = readOutboxRequestFileSafe(outbox, 'sym-1.req.json');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('open_failed');
      expect(res.id).toBe('sym-1');
    }
  });

  it('refuses directories masquerading as request files', () => {
    const outbox = makeTempRoot('botmux-req-safe-dir-');
    mkdirSync(join(outbox, 'dir-1.req.json'));

    const res = readOutboxRequestFileSafe(outbox, 'dir-1.req.json');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('not_regular_file');
      expect(res.id).toBe('dir-1');
    }
  });

  it('enforces custom and default 1 MiB size limits', () => {
    const outbox = makeTempRoot('botmux-req-safe-size-');
    writeFileSync(join(outbox, 'over-64.req.json'), 'x'.repeat(65));
    const smallLimitRes = readOutboxRequestFileSafe(outbox, 'over-64.req.json', 64);
    expect(smallLimitRes.ok).toBe(false);
    if (!smallLimitRes.ok) {
      expect(smallLimitRes.reason).toBe('too_large');
      expect(smallLimitRes.id).toBe('over-64');
    }

    writeFileSync(join(outbox, 'over-default.req.json'), Buffer.alloc(MAX_OUTBOX_REQUEST_BYTES + 1, 0x61));
    const defaultLimitRes = readOutboxRequestFileSafe(outbox, 'over-default.req.json');
    expect(defaultLimitRes.ok).toBe(false);
    if (!defaultLimitRes.ok) {
      expect(defaultLimitRes.reason).toBe('too_large');
      expect(defaultLimitRes.id).toBe('over-default');
    }
  });

  it('rejects a FIFO without blocking the event loop', () => {
    const outbox = makeTempRoot('botmux-req-safe-fifo-');
    const fifoPath = join(outbox, 'fifo-1.req.json');
    if (!tryCreateFifo(fifoPath)) return;

    const start = Date.now();
    const res = readOutboxRequestFileSafe(outbox, 'fifo-1.req.json');
    const elapsed = Date.now() - start;

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('not_regular_file');
      expect(res.id).toBe('fifo-1');
    }
    expect(elapsed).toBeLessThan(1_000);
  });
});

describe('startOutboxWatcher hardening', () => {
  it('rejects FIFO, symlink, oversized, directory, and malformed requests without blocking valid requests', async () => {
    const root = makeTempRoot('botmux-watcher-dos-');
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);

    const ranLog = join(root, 'ran.log');
    const fixture = join(root, 'send-ok.mjs');
    writeFileSync(fixture, `
      import { appendFileSync, readFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      const contentPath = argv[argv.indexOf('--content-file') + 1];
      const body = readFileSync(contentPath, 'utf8');
      appendFileSync(${JSON.stringify(ranLog)}, body + '\\n');
      process.stdout.write(JSON.stringify({ ok: true, body }));
    `);

    // 1. Symlink pointing to a host file containing valid relay JSON (must NOT execute or leak)
    const hostSecret = join(root, 'host-secret.json');
    writeFileSync(join(outbox, 'secret.content'), 'SHOULD_NOT_SEND');
    writeFileSync(hostSecret, JSON.stringify({ contentFile: 'secret.content', flags: ['--no-mention'] }));
    symlinkSync(hostSecret, join(outbox, 'sym-evil.req.json'));

    // 2. Oversized request (> 1 MiB)
    writeFileSync(join(outbox, 'huge-evil.req.json'), Buffer.alloc(MAX_OUTBOX_REQUEST_BYTES + 128, 0x20));

    // 3. Directory masquerading as request
    mkdirSync(join(outbox, 'dir-evil.req.json'));

    // 4. Malformed names containing .. or invalid leading char
    writeFileSync(join(outbox, 'a..b.req.json'), JSON.stringify({ contentFile: 'secret.content', flags: [] }));
    writeFileSync(join(outbox, '-leading-dash.req.json'), JSON.stringify({ contentFile: 'secret.content', flags: [] }));

    // 5. Real FIFO without any writer (would hang synchronous readFileSync forever)
    const hasFifo = tryCreateFifo(join(outbox, 'fifo-evil.req.json'));

    // 6. Legitimate sibling request in the same outbox
    writeFileSync(join(outbox, 'good-1.content'), 'HELLO_LEGIT');
    writeFileSync(join(outbox, 'good-1.req.json'), JSON.stringify({
      contentFile: 'good-1.content',
      flags: ['--no-mention'],
    }));

    const start = Date.now();
    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-session', { cliPath: fixture });
    try {
      const goodResPath = join(outbox, 'good-1.res.json');
      await vi.waitFor(() => expect(existsSync(goodResPath)).toBe(true), { timeout: 5_000 });
      expect(Date.now() - start).toBeLessThan(4_000);

      const goodRes = JSON.parse(readFileSync(goodResPath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(goodRes.code, goodRes.stderr).toBe(0);
      expect(JSON.parse(goodRes.stdout)).toEqual({ ok: true, body: 'HELLO_LEGIT' });

      // All well-named malicious entries must produce rejection receipts and be consumed
      for (const badId of ['sym-evil', 'huge-evil', 'dir-evil', ...(hasFifo ? ['fifo-evil'] : [])]) {
        const resPath = join(outbox, `${badId}.res.json`);
        await vi.waitFor(() => expect(existsSync(resPath)).toBe(true), { timeout: 5_000 });
        const badRes = JSON.parse(readFileSync(resPath, 'utf8')) as { code: number; stdout: string; stderr: string };
        expect(badRes.code).toBe(1);
        expect(badRes.stdout).toBe('');
        expect(badRes.stderr).toContain('relay rejected');
        expect(existsSync(join(outbox, `${badId}.req.json`))).toBe(false);
      }

      // Host symlink target stays intact
      expect(existsSync(hostSecret)).toBe(true);

      // Malformed filenames must never produce .res.json receipts or execute the fixture
      expect(existsSync(join(outbox, 'a..b.res.json'))).toBe(false);
      expect(existsSync(join(outbox, '-leading-dash.res.json'))).toBe(false);
      expect(existsSync(join(outbox, 'a..b.req.json'))).toBe(false);
      expect(existsSync(join(outbox, '-leading-dash.req.json'))).toBe(false);

      // Only the single legitimate request ran the host fixture
      expect(readFileSync(ranLog, 'utf8').trim()).toBe('HELLO_LEGIT');
    } finally {
      stop();
    }
  });

  it('handles ENOENT spawn errors without crashing, writes an error receipt, and cleans staging', async () => {
    const root = makeTempRoot('botmux-watcher-enoent-');
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);

    const id = 'enoent-1';
    writeFileSync(join(outbox, `${id}.content`), 'hello');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      contentFile: `${id}.content`,
      flags: ['--no-mention'],
    }));

    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-session', {
      cliCommand: join(root, 'definitely-does-not-exist-bin'),
    });
    try {
      const resPath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(resPath)).toBe(true), { timeout: 5_000 });
      const res = JSON.parse(readFileSync(resPath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(res.code).toBe(1);
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain('relay spawn failed');
      expect(existsSync(join(outbox, `${id}.req.json`))).toBe(false);
      expect(readdirSync(join(root, 'relay-staging'))).toEqual([]);
    } finally {
      stop();
    }
  });

  it('handles EACCES spawn errors without crashing and cleans staging', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const root = makeTempRoot('botmux-watcher-eacces-');
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);

    const nonExec = join(root, 'not-executable');
    writeFileSync(nonExec, '#!/bin/sh\necho hi\n');
    chmodSync(nonExec, 0o644);

    const id = 'eacces-1';
    writeFileSync(join(outbox, `${id}.content`), 'hello');
    writeFileSync(join(outbox, `${id}.req.json`), JSON.stringify({
      contentFile: `${id}.content`,
      flags: ['--no-mention'],
    }));

    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-session', {
      cliCommand: nonExec,
    });
    try {
      const resPath = join(outbox, `${id}.res.json`);
      await vi.waitFor(() => expect(existsSync(resPath)).toBe(true), { timeout: 5_000 });
      const res = JSON.parse(readFileSync(resPath, 'utf8')) as { code: number; stdout: string; stderr: string };
      expect(res.code).toBe(1);
      expect(res.stderr).toContain('relay spawn failed');
      expect(readdirSync(join(root, 'relay-staging'))).toEqual([]);
    } finally {
      stop();
    }
  });

  it('terminates in-flight children on stop(), cleans staging, and refuses spawning new children afterward', async () => {
    const root = makeTempRoot('botmux-watcher-stop-');
    const outbox = join(root, 'outbox');
    mkdirSync(outbox);

    const pidFile = join(root, 'child.pid');
    const afterStopMarker = join(root, 'after-stop.ran');
    const fixture = join(root, 'hang-child.mjs');
    writeFileSync(fixture, `
      import { readFileSync, writeFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      const content = readFileSync(argv[argv.indexOf('--content-file') + 1], 'utf8');
      if (content === 'AFTER_STOP') {
        writeFileSync(${JSON.stringify(afterStopMarker)}, 'ran');
        process.exit(0);
      }
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 10_000);
    `);

    writeFileSync(join(outbox, 'hang-1.content'), 'HANG');
    writeFileSync(join(outbox, 'hang-1.req.json'), JSON.stringify({
      contentFile: 'hang-1.content',
      flags: ['--no-mention'],
    }));

    const stop = startOutboxWatcher(outbox, { ...process.env }, 'forced-session', { cliPath: fixture });
    let childPid: number | undefined;
    try {
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 });
      childPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(isPidAlive(childPid)).toBe(true);

      // Stop watcher while child is still running; repeated stop() must be idempotent.
      stop();
      stop();

      // In-flight child must be terminated and staging cleaned up.
      await vi.waitFor(() => expect(isPidAlive(childPid!)).toBe(false), { timeout: 5_000 });
      await vi.waitFor(() => expect(readdirSync(join(root, 'relay-staging'))).toEqual([]), { timeout: 5_000 });

      // Dropping a new valid request after stop() must NOT spawn any new child.
      writeFileSync(join(outbox, 'after-1.content'), 'AFTER_STOP');
      writeFileSync(join(outbox, 'after-1.req.json'), JSON.stringify({
        contentFile: 'after-1.content',
        flags: ['--no-mention'],
      }));
      await new Promise((r) => setTimeout(r, 600));
      expect(existsSync(afterStopMarker)).toBe(false);
      expect(existsSync(join(outbox, 'after-1.res.json'))).toBe(false);
    } finally {
      stop();
      if (childPid && isPidAlive(childPid)) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* */ }
      }
    }
  });
});
