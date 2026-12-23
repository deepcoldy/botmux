import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { createFixture, restage } from './helpers/cli-send-turn-idempotency-fixture.js';

describe('botmux send per-turn final idempotency: attachments and special files', () => {
  it('replays an image-only final after the relay restages identical bytes', () => {
    const f = createFixture();
    const firstImage = join(f.root, 'relay-attempt-1.png');
    const retryImage = join(f.root, 'relay-attempt-2.png');
    writeFileSync(firstImage, 'same-image-bytes');
    writeFileSync(retryImage, 'same-image-bytes');
    try {
      const first = f.run('final', '', ['--images', firstImage]);
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests).toHaveLength(1);

      const retry = f.run('final', '', ['--images', retryImage]);
      expect(retry.result.status, String(retry.result.stderr)).toBe(0);
      expect(JSON.parse(String(retry.result.stdout).trim())).toMatchObject({
        messageId: 'om_separate_message', replayed: true,
      });
      expect(retry.requests).toHaveLength(0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it('refuses an image-only final retried with different bytes instead of replaying success', () => {
    const f = createFixture();
    const firstImage = join(f.root, 'relay-attempt-1.png');
    const otherImage = join(f.root, 'relay-attempt-2.png');
    writeFileSync(firstImage, 'first-image-bytes');
    writeFileSync(otherImage, 'other-image-bytes');
    try {
      expect(f.run('final', '', ['--images', firstImage]).result.status).toBe(0);

      // Byte identity is what makes a restaged retry replayable; it must not
      // degrade into "any image replays", which would silently drop a genuinely
      // different picture a second final attempt was trying to deliver.
      const changed = f.run('final', '', ['--images', otherImage]);
      expect(changed.result.status).toBe(2);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(changed.requests).toHaveLength(0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it.each([
    ['image', (f: { root: string }, attempt: number, bytes: string) => ['--images', restage(f, attempt, 'image.png', bytes)]],
    ['file', (f: { root: string }, attempt: number, bytes: string) => ['--files', restage(f, attempt, 'report.md', bytes)]],
    ['video', (f: { root: string }, attempt: number, bytes: string) => [
      '--videos', restage(f, attempt, 'replay.mp4', bytes),
      '--video-covers', restage(f, attempt, 'cover.png', `cover-${bytes}`),
    ]],
  ] as const)('replays a promoted final with a restaged %s attachment', (_kind, attach) => {
    const f = createFixture();
    try {
      writeFileSync(join(f.dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: f.sessionId, turnId: f.turnId, steerPromotedTurn: true,
      }));
      const key = { larkAppId: 'cli_test', sessionId: f.sessionId, turnId: f.turnId };
      const first = f.run('auxiliary', 'answer with attachment', attach(f, 1, 'same-bytes'));
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests.length).toBeGreaterThan(0);
      const committed = new TurnSendLedger(f.dataDir).read(key)?.final;
      expect(committed?.messageId).toBeDefined();

      const retry = f.run('final', 'answer with attachment', attach(f, 2, 'same-bytes'));
      expect(retry.result.status, String(retry.result.stderr)).toBe(0);
      expect(JSON.parse(String(retry.result.stdout).trim().split('\n').at(-1)!))
        .toMatchObject({ replayed: true, messageId: committed?.messageId });
      expect(retry.requests).toEqual([]);

      const changed = f.run('final', 'answer with attachment', attach(f, 3, 'other-bytes'));
      expect(changed.result.status).toBe(2);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(changed.requests).toEqual([]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  it('keeps an auxiliary follow-up distinct once the promoted final is committed', () => {
    const f = createFixture();
    try {
      writeFileSync(join(f.dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: f.sessionId, turnId: f.turnId, steerPromotedTurn: true,
      }));
      const key = { larkAppId: 'cli_test', sessionId: f.sessionId, turnId: f.turnId };
      expect(f.run('auxiliary', 'promoted final').result.status).toBe(0);
      const ledger = new TurnSendLedger(f.dataDir);
      const committed = ledger.read(key)?.final;
      expect(committed?.messageId).toBeDefined();

      const followUp = f.run('auxiliary', 'separate follow-up');
      expect(followUp.result.status, String(followUp.result.stderr)).toBe(0);
      expect(followUp.requests).toHaveLength(1);
      expect(ledger.read(key)?.final).toEqual(committed);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it('replays a promoted empty-body pure-file final after the relay restages identical bytes', () => {
    const f = createFixture();
    try {
      writeFileSync(join(f.dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
        sessionId: f.sessionId, turnId: f.turnId, steerPromotedTurn: true,
      }));
      const key = { larkAppId: 'cli_test', sessionId: f.sessionId, turnId: f.turnId };
      // An attachment-only file send has no body text; the file-only inspection
      // records the content marker `file-only:sha256:<hash>` as part of the
      // replay identity. Role promotion must happen before that inspection too,
      // otherwise the promoted first record and an explicit-final retry build
      // different content identities for the same bytes.
      const first = f.run('auxiliary', '', ['--files', restage(f, 1, 'report.md', 'same-bytes')]);
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests.length).toBeGreaterThan(0);
      const committed = new TurnSendLedger(f.dataDir).read(key)?.final;
      expect(committed?.messageId).toBeDefined();

      const retry = f.run('final', '', ['--files', restage(f, 2, 'report.md', 'same-bytes')]);
      expect(retry.result.status, String(retry.result.stderr)).toBe(0);
      expect(JSON.parse(String(retry.result.stdout).trim().split('\n').at(-1)!))
        .toMatchObject({ replayed: true, messageId: committed?.messageId });
      expect(retry.requests).toEqual([]);

      const changed = f.run('final', '', ['--files', restage(f, 3, 'report.md', 'other-bytes')]);
      expect(changed.result.status).toBe(2);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(changed.requests).toEqual([]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  it('does not pre-read a one-shot FIFO for a promoted empty-body pure-file send', () => {
    const f = createFixture();
    const fifo = join(f.root, 'promoted-pipe.md');
    try { execFileSync('mkfifo', [fifo], { stdio: 'ignore' }); }
    catch { rmSync(f.root, { recursive: true, force: true }); return; } // mkfifo unavailable — skip
    writeFileSync(join(f.dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
      sessionId: f.sessionId, turnId: f.turnId, steerPromotedTurn: true,
    }));
    // The one-shot writer's single write is the only bytes the FIFO carries.
    // A content hash that opens the FIFO before upload consumes those bytes;
    // the upload's second open then blocks with no writer until the spawn
    // timeout (result.status === null). Non-regular files must keep the stat
    // identity and the zero-pre-read path.
    const writer = spawn('sh', ['-c', `printf promoted-fifo-bytes > '${fifo}'`], { stdio: 'ignore' });
    try {
      const start = Date.now();
      const r = f.run('auxiliary', '', ['--files', fifo]);
      expect(r.result.status, String(r.result.stderr)).toBe(0);
      expect(r.requests.length).toBeGreaterThan(0);
      expect(Date.now() - start).toBeLessThan(10_000);
    } finally {
      writer.kill('SIGKILL');
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 45_000);

  it.each([
    ['file', (f: { root: string }, attempt: number, bytes: string) => ['--files', restage(f, attempt, 'report.md', bytes)]],
    ['video', (f: { root: string }, attempt: number, bytes: string) => [
      '--videos', restage(f, attempt, 'replay.mp4', bytes),
      '--video-covers', restage(f, attempt, 'cover.png', `cover-${bytes}`),
    ]],
  ] as const)('replays a final with a %s attachment after the relay restages identical bytes', (_kind, attach) => {
    const f = createFixture();
    try {
      const first = f.run('final', 'answer with attachment', attach(f, 1, 'same-bytes'));
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests.length).toBeGreaterThan(0);

      const retry = f.run('final', 'answer with attachment', attach(f, 2, 'same-bytes'));
      expect(retry.result.status, String(retry.result.stderr)).toBe(0);
      expect(JSON.parse(String(retry.result.stdout).trim().split('\n').at(-1)!)).toMatchObject({ replayed: true });
      expect(retry.requests).toHaveLength(0);

      const changed = f.run('final', 'answer with attachment', attach(f, 3, 'other-bytes'));
      expect(changed.result.status).toBe(2);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(changed.requests).toHaveLength(0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  it('still sends a one-shot FIFO passed as --files on a durable final', () => {
    const f = createFixture();
    const fifo = join(f.root, 'pipe.md');
    try { execFileSync('mkfifo', [fifo], { stdio: 'ignore' }); }
    catch { rmSync(f.root, { recursive: true, force: true }); return; } // mkfifo unavailable — skip
    const writer = spawn('sh', ['-c', `printf file-bytes > '${fifo}'`], { stdio: 'ignore' });
    try {
      const start = Date.now();
      const r = f.run('final', 'answer with piped file', ['--files', fifo]);
      expect(r.result.status, String(r.result.stderr)).toBe(0);
      expect(r.requests.length).toBeGreaterThan(0);
      // Hashing it for the fingerprint would consume the only read and leave
      // the upload blocked until the spawn timeout (30s).
      expect(Date.now() - start).toBeLessThan(10_000);
    } finally {
      writer.kill('SIGKILL');
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 40_000);

  it('rejects a FIFO passed as --images on a durable final instead of hanging on the second read', () => {
    const f = createFixture();
    const fifo = join(f.root, 'pipe.png');
    try { execFileSync('mkfifo', [fifo], { stdio: 'ignore' }); }
    catch { rmSync(f.root, { recursive: true, force: true }); return; } // mkfifo unavailable — skip
    // One-shot writer blocks until the reader opens the FIFO — the same shape
    // as shell process substitution <(...). It is killed if send never opens it.
    const writer = spawn('sh', ['-c', `printf png-bytes > '${fifo}'`], { stdio: 'ignore' });
    try {
      const start = Date.now();
      const r = f.run('final', '', ['--images', fifo]);
      const ms = Date.now() - start;
      expect(r.result.status, String(r.result.stderr)).toBe(1);
      expect(String(r.result.stderr)).toContain('不是普通文件');
      expect(r.requests).toHaveLength(0);
      // Without the regular-file gate send blocks in uploadImage's second read
      // of the one-shot FIFO and only dies on the spawn timeout (30s).
      expect(ms).toBeLessThan(10_000);
    } finally {
      writer.kill('SIGKILL');
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 40_000);

  it('reports a directory passed as --images with the regular-file error instead of an uncaught stack', () => {
    const f = createFixture();
    const dir = join(f.root, 'adir.png');
    mkdirSync(dir);
    try {
      const r = f.run('final', '', ['--images', dir]);
      expect(r.result.status, String(r.result.stderr)).toBe(1);
      expect(String(r.result.stderr)).toContain('不是普通文件');
      expect(String(r.result.stderr)).not.toContain('triggerUncaughtException');
      expect(r.requests).toHaveLength(0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it('refuses the same final body with a new attachment instead of silently dropping it', () => {
    const f = createFixture();
    const attachment = join(f.root, 'supplement.md');
    writeFileSync(attachment, 'supplement');
    try {
      expect(f.run('final', 'same visible answer').result.status).toBe(0);

      const changed = f.run('final', 'same visible answer', ['--files', attachment]);
      expect(changed.result.status).toBe(2);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(String(changed.result.stderr)).toContain('--response-kind auxiliary');
      expect(changed.requests).toHaveLength(0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);
});
