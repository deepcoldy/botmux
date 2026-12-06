import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const repo = fileURLToPath(new URL('..', import.meta.url));

function createFixture(
  topicUnavailablePolicy?: 'stop',
  session: Record<string, unknown> = {},
  turnId = 'om_turn_idempotency',
) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-turn-idempotency-'));
  const dataDir = join(root, 'data');
  const sessionId = 'sid_turn_idempotency';
  mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
  writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId, turnId }));
  writeFileSync(join(root, 'bots.json'), JSON.stringify([{
    larkAppId: 'cli_test', larkAppSecret: 'test-secret', cliId: 'codex', replyCardMode: 'legacy', topicUnavailablePolicy,
  }]));
  seedPersistedSessionRows(dataDir, 'cli_test', { [sessionId]: {
    sessionId, status: 'active', cliId: 'codex', larkAppId: 'cli_test',
    chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
    ...session,
  } });
  const run = (
    kind: 'progress' | 'final' | 'auxiliary',
    content: string,
    extraArgs: string[] = [],
    topicState = 'live',
  ) => {
    const hasAddressing = extraArgs.some(arg =>
      arg === '--mention' || arg.startsWith('--mention=')
      || arg === '--mention-back' || arg === '--no-mention');
    const result = spawnSyncTsScript(fixture, [
      'send', ...(hasAddressing ? [] : ['--no-mention']),
      '--response-kind', kind, ...extraArgs, content,
    ], {
      cwd: repo,
      env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: join(root, 'bots.json'), BOTMUX_SESSION_ID: sessionId, BOTMUX_TURN_ID: turnId,
        BOTMUX_LARK_APP_ID: 'cli_test', BOTMUX_TEST_ALLOW_IMAGE_UPLOAD: '1',
        ...(topicUnavailablePolicy ? { BOTMUX_TEST_TOPIC_STATE: topicState } : {}) },
      encoding: 'utf8', timeout: 30_000,
    });
    const requests = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='));
    return { result, requests };
  };
  return { root, dataDir, sessionId, turnId, run };
}

describe('botmux send per-turn final idempotency', () => {
  it.each([false, true])('replays an identical mention-conversion mode and refuses changing it (explicitOnly=%s)', explicitOnly => {
    const f = createFixture();
    const content = '请 @Reviewer 看这里。';
    function send(disableConversion: boolean) {
      return f.run('final', content, ['--mention', 'ou_fedcba9876543210fedcba9876543210:Reviewer', ...(disableConversion ? ['--no-auto-mention'] : [])]);
    }
    try {
      const first = send(explicitOnly);
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests).toHaveLength(1);
      expect(first.requests[0]?.includes(content)).toBe(explicitOnly);

      const retry = send(explicitOnly);
      expect(retry.result.status, String(retry.result.stderr)).toBe(0);
      expect(retry.requests).toEqual([]);
      expect(JSON.parse(String(retry.result.stdout).trim())).toMatchObject({ replayed: true });

      const changed = send(!explicitOnly);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(changed.result.status).toBe(2);
      expect(changed.requests).toEqual([]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it('accepts a durable final for the current turn at its exact frozen destination', () => {
    const turnId = 'om_turn_idempotency';
    const f = createFixture(undefined, {
      turnReplyContexts: {
        [turnId]: { target: { mode: 'thread', rootMessageId: 'om_original_topic' } },
      },
    }, turnId);
    try {
      new TurnSendLedger(f.dataDir).enableHandoffFence({
        larkAppId: 'cli_test', sessionId: f.sessionId, turnId,
      }, true);

      const attempt = f.run('final', 'answer');

      expect(attempt.result.status, String(attempt.result.stderr)).toBe(0);
      expect(attempt.requests).toHaveLength(1);
      expect(attempt.requests[0]).toContain('/im/v1/messages/om_original_topic/reply');

      const override = f.run('final', 'answer', ['--top-level']);
      expect(override.result.status).toBe(2);
      expect(override.requests).toHaveLength(0);
      expect(String(override.result.stderr)).toContain('bound to the original conversation');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  it('does not reserve or publish when a thread source has no message identity', () => {
    const f = createFixture('stop', { rootMessageId: '' });
    try {
      const attempt = f.run('final', 'answer', ['--top-level']);
      expect(attempt.result.status).not.toBe(0);
      expect(String(attempt.result.stderr)).toContain('TOPIC_SEND_CHECK_FAILED');
      expect(attempt.requests).toHaveLength(0);
      // Official read/maintenance paths may create directories and a prune marker.
      // They must not create a reservation or delivery record for this refusal.
      expect(new TurnSendLedger(f.dataDir).inspect()).toEqual([]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  it.each([['--top-level'], ['--top-level', '--chat-id', 'oc_other'], ['--into', 'om_other']])(
    'does not erase a chat turn quote source with destination arguments %j', (...args) => {
      const f = createFixture('stop', { scope: 'chat', replyTargets: {
        om_turn_idempotency: { rootMessageId: 'om_quote', quoteOnly: true, updatedAt: new Date().toISOString() },
      } });
      try {
        const attempt = f.run('final', 'answer', args, 'deleted');
        expect(attempt.result.status).not.toBe(0);
        expect(String(attempt.result.stderr)).toContain('TOPIC_SEND_BLOCKED');
        expect(attempt.requests).toHaveLength(0);
        // Official read/maintenance paths may create directories and a prune marker.
        // They must not create a reservation or delivery record for this refusal.
        expect(new TurnSendLedger(f.dataDir).inspect()).toEqual([]);
      } finally { rmSync(f.root, { recursive: true, force: true }); }
    }, 30_000,
  );
  it('keeps the executing thread source when an explicit destination session is unthreaded', () => {
    const f = createFixture('stop');
    try {
      seedPersistedSessionRows(f.dataDir, 'cli_test', { sid_other: {
        sessionId: 'sid_other', status: 'active', cliId: 'codex', larkAppId: 'cli_test',
        chatId: 'oc_other', rootMessageId: 'om_other', scope: 'chat', chatType: 'group', workingDir: f.root,
      } });
      const attempt = f.run('final', 'answer', ['--session-id', 'sid_other', '--top-level'], 'deleted');
      expect(attempt.result.status).not.toBe(0);
      expect(String(attempt.result.stderr)).toContain('TOPIC_SEND_BLOCKED');
      expect(attempt.requests).toHaveLength(0);
      // Official read/maintenance paths may create directories and a prune marker.
      // They must not create a reservation or delivery record for this refusal.
      expect(new TurnSendLedger(f.dataDir).inspect()).toEqual([]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  it.each(['deleted', 'missing', 'unknown'])('returns the existing final without a new effect when the source is %s', state => {
    const f = createFixture('stop');
    try {
      const first = f.run('final', 'answer');
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests).toHaveLength(1);
      const recordPath = readdirLedger(f.dataDir);
      const original = readFileSync(recordPath, 'utf8');
      const retry = f.run('final', 'answer', [], state);
      expect(retry.result.status, String(retry.result.stderr)).toBe(0);
      expect(JSON.parse(String(retry.result.stdout).trim())).toMatchObject({
        messageId: 'om_separate_message', replayed: true,
      });
      expect(retry.requests).toHaveLength(0);
      expect(readFileSync(recordPath, 'utf8')).toBe(original);
      const restored = f.run('final', 'answer');
      expect(restored.result.status, String(restored.result.stderr)).toBe(0);
      expect(restored.requests).toHaveLength(0);
      expect(JSON.parse(String(restored.result.stdout).trim())).toMatchObject({ messageId: 'om_separate_message', replayed: true });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it.each([{ args: [] }, { args: ['--top-level', '--chat-id', 'oc_other'] }])('does not reserve or send after source loss despite destination arguments $args', ({ args }) => {
    const f = createFixture('stop');
    try {
      const attempt = f.run('final', 'answer', args, 'deleted');
      expect(attempt.result.status).not.toBe(0);
      expect(String(attempt.result.stderr)).toContain('TOPIC_SEND_BLOCKED');
      expect(attempt.requests).toHaveLength(0);
      // Official read/maintenance paths may create directories and a prune marker.
      // They must not create a reservation or delivery record for this refusal.
      expect(new TurnSendLedger(f.dataDir).inspect()).toEqual([]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  it.each(['deleted', 'missing', 'unknown'])('retains an unknown provider checkpoint without sending when the source is %s', async state => {
    const f = createFixture('stop');
    try {
      const ledger = new TurnSendLedger(f.dataDir);
      const key = { larkAppId: 'cli_test', sessionId: f.sessionId, turnId: f.turnId };
      await expect(ledger.executeNonIdempotentSequence(key, 'final', 'original request', 1,
        async (_index, effects) => {
          effects.providerRequestStarted();
          throw new Error('unknown test provider response');
        }, 'original-target')).rejects.toThrow('unknown test provider response');
      const path = ledger.recordPath(key);
      const original = readFileSync(path, 'utf8');
      const before = ledger.inspect();
      expect(before).toHaveLength(1);
      const retry = f.run('final', 'answer', [], state);
      expect(retry.result.status).not.toBe(0);
      expect(String(retry.result.stderr)).toContain(state === 'deleted' ? 'TOPIC_SEND_BLOCKED' : 'TOPIC_SEND_CHECK_FAILED');
      expect(retry.requests).toEqual([]);
      expect(readFileSync(path, 'utf8')).toBe(original);
      expect(ledger.inspect()).toEqual(before);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it('reuses the original id for the same final and blocks final/progress changes', () => {
    const f = createFixture();
    try {
      const first = f.run('final', 'authoritative answer');
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests).toHaveLength(1);
      expect(String(first.result.stderr)).toContain('--response-kind auxiliary');

      const retry = f.run('final', 'authoritative answer');
      expect(retry.result.status, String(retry.result.stderr)).toBe(0);
      expect(retry.requests).toHaveLength(0);
      expect(JSON.parse(String(retry.result.stdout).trim())).toMatchObject({
        messageId: 'om_separate_message', replayed: true,
      });

      const changed = f.run('final', 'changed answer');
      expect(changed.result.status).toBe(2);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(String(changed.result.stderr)).toContain('--response-kind auxiliary');
      expect(changed.requests).toHaveLength(0);

      const progress = f.run('progress', 'late progress');
      expect(progress.result.status).toBe(2);
      expect(String(progress.result.stderr)).toContain('本轮 final 已完成');
      expect(String(progress.result.stderr)).toContain('--response-kind auxiliary');
      expect(progress.requests).toHaveLength(0);

      const record = JSON.parse(readFileSync(readdirLedger(f.dataDir), 'utf8'));
      expect(record.final.messageId).toBe('om_separate_message');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it('still permits an explicit auxiliary message after final', () => {
    const f = createFixture();
    try {
      expect(f.run('final', 'answer').result.status).toBe(0);
      const auxiliary = f.run('auxiliary', 'supplement');
      expect(auxiliary.result.status, String(auxiliary.result.stderr)).toBe(0);
      expect(auxiliary.requests).toHaveLength(1);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  it.each([
    ['another chat', ['--top-level', '--chat-id', 'oc_other']],
    ['another mention target', ['--mention', 'ou_bbb8a7001a23792d9ecee879da159939:Other']],
    ['voice instead of text', ['--voice']],
  ] as const)('refuses the same final body sent with %s instead of replaying success', (_label, args) => {
    const f = createFixture();
    try {
      expect(f.run('final', 'same visible answer').result.status).toBe(0);

      const changed = f.run('final', 'same visible answer', [...args]);
      expect(changed.result.status).toBe(2);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(String(changed.result.stderr)).toContain('--response-kind auxiliary');
      expect(changed.requests).toHaveLength(0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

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

  // The relay restages every attachment to relay-staging/<request id>-att<i>-<name>,
  // so a retried final presents the same bytes under a new path and mtime.
  function restage(f: { root: string }, attempt: number, name: string, bytes: string): string {
    const path = join(f.root, 'relay-staging', `${attempt}0f3c-att0-${name}`);
    mkdirSync(join(f.root, 'relay-staging'), { recursive: true });
    writeFileSync(path, bytes);
    utimesSync(path, attempt * 1000, attempt * 1000);
    return path;
  }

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

  it('opportunistically prunes completed records older than 30 days without touching the send', () => {
    const f = createFixture();
    try {
      expect(f.run('final', 'answer').result.status).toBe(0);
      const recordPath = readdirLedger(f.dataDir);
      const record = JSON.parse(readFileSync(recordPath, 'utf8'));
      record.final.deliveredAtMs = Date.now() - 31 * 24 * 60 * 60_000;
      writeFileSync(recordPath, JSON.stringify(record));
      // The first send legitimately wrote today's throttle marker. Removing it
      // simulates the next due maintenance window without waiting 24 hours.
      rmSync(join(f.dataDir, 'turn-send-ledger', '.completed-prune'), { force: true });

      const auxiliary = f.run('auxiliary', 'supplement');
      expect(auxiliary.result.status, String(auxiliary.result.stderr)).toBe(0);
      expect(auxiliary.requests).toHaveLength(1);
      expect(existsSync(recordPath)).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  it('automatically advances PID marker to queued turn when active turn has delivered final', () => {
    const f = createFixture(undefined, {
      scope: 'chat',
      replyTargets: {
        om_turn_idempotency: { rootMessageId: 'om_trigger_1', quoteOnly: true },
        om_turn_2: { rootMessageId: 'om_trigger_2', quoteOnly: true },
      },
    });
    try {
      const turn1 = f.run('final', 'turn 1 answer');
      expect(turn1.result.status, String(turn1.result.stderr)).toBe(0);
      expect(turn1.requests).toHaveLength(1);
      expect(turn1.requests[0]).toContain('/open-apis/im/v1/messages/om_trigger_1/reply');

      const markerPath = join(f.dataDir, '.botmux-cli-pids', String(process.pid));
      writeFileSync(markerPath, JSON.stringify({
        sessionId: f.sessionId,
        turnId: 'om_turn_idempotency',
        queuedTurns: [{ turnId: 'om_turn_2' }],
      }));

      const turn2 = f.run('final', 'turn 2 answer');
      expect(turn2.result.status, String(turn2.result.stderr)).toBe(0);
      expect(turn2.requests).toHaveLength(1);
      expect(turn2.requests[0]).toContain('/open-apis/im/v1/messages/om_trigger_2/reply');

      const markerAfter = JSON.parse(readFileSync(markerPath, 'utf8'));
      expect(markerAfter.turnId).toBe('om_turn_2');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  it('keeps a scheduled turn current when first-final cleanup cannot reach its daemon', () => {
    const scheduledTurn = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const f = createFixture(undefined, { scope: 'chat' }, scheduledTurn);
    try {
      const markerPath = join(f.dataDir, '.botmux-cli-pids', String(process.pid));
      writeFileSync(markerPath, JSON.stringify({
        sessionId: f.sessionId,
        turnId: scheduledTurn,
        queuedTurns: [{ turnId: 'om_turn_2' }],
      }));

      const first = f.run('final', 'scheduled answer', ['--schedule-remove-self']);
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests).toHaveLength(1);
      expect(String(first.result.stderr)).toContain('当前 turn 已保留');
      const receipt = String(first.result.stdout).split('\n')
        .findLast(line => line.startsWith('{'));
      expect(JSON.parse(receipt!)).toMatchObject({
        scheduleSelfCleanup: {
          requested: true,
          taskId: 'a1b2c3d4',
          removed: false,
        },
      });
      const markerAfter = JSON.parse(readFileSync(markerPath, 'utf8'));
      expect(markerAfter.turnId).toBe(scheduledTurn);
      expect(markerAfter.queuedTurns).toEqual([{ turnId: 'om_turn_2' }]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it('keeps a scheduled turn current when replayed final cleanup cannot reach its daemon', () => {
    const scheduledTurn = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const f = createFixture(undefined, { scope: 'chat' }, scheduledTurn);
    try {
      const first = f.run('final', 'scheduled answer');
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests).toHaveLength(1);

      const markerPath = join(f.dataDir, '.botmux-cli-pids', String(process.pid));
      writeFileSync(markerPath, JSON.stringify({
        sessionId: f.sessionId,
        turnId: scheduledTurn,
        queuedTurns: [{ turnId: 'om_turn_2' }],
      }));

      const retry = f.run('final', 'scheduled answer', ['--schedule-remove-self']);
      expect(retry.result.status, String(retry.result.stderr)).toBe(0);
      expect(retry.requests).toHaveLength(0);
      expect(String(retry.result.stderr)).toContain('当前 turn 已保留');
      expect(JSON.parse(String(retry.result.stdout).trim())).toMatchObject({
        replayed: true,
        scheduleSelfCleanup: {
          requested: true,
          taskId: 'a1b2c3d4',
          removed: false,
        },
      });
      const markerAfter = JSON.parse(readFileSync(markerPath, 'utf8'));
      expect(markerAfter.turnId).toBe(scheduledTurn);
      expect(markerAfter.queuedTurns).toEqual([{ turnId: 'om_turn_2' }]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it('promotes auxiliary to final and quotes queued turn when active turn has delivered final and successor has not', () => {
    const f = createFixture(undefined, {
      scope: 'chat',
      replyTargets: {
        om_turn_idempotency: { rootMessageId: 'om_trigger_1', quoteOnly: true },
        om_turn_2: { rootMessageId: 'om_trigger_2', quoteOnly: true },
      },
    });
    try {
      const turn1 = f.run('final', 'turn 1 answer');
      expect(turn1.result.status, String(turn1.result.stderr)).toBe(0);

      const markerPath = join(f.dataDir, '.botmux-cli-pids', String(process.pid));
      writeFileSync(markerPath, JSON.stringify({
        sessionId: f.sessionId,
        turnId: 'om_turn_idempotency',
        queuedTurns: [{ turnId: 'om_turn_2' }],
      }));

      // Caller sends auxiliary (e.g. Claude Code fallback)
      const turn2 = f.run('auxiliary', 'turn 2 answer');
      expect(turn2.result.status, String(turn2.result.stderr)).toBe(0);
      expect(turn2.requests).toHaveLength(1);
      expect(turn2.requests[0]).toContain('/open-apis/im/v1/messages/om_trigger_2/reply');

      // The delivery was recorded as final in the ledger for turn 2
      const ledger = new TurnSendLedger(f.dataDir);
      const record = ledger.read({ larkAppId: 'cli_test', sessionId: f.sessionId, turnId: 'om_turn_2' });
      expect(record?.final).toBeDefined();
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);
});

/** Path of the single record the fixture's session wrote (per-session layout). */
function readdirLedger(dataDir: string): string {
  const root = join(dataDir, 'turn-send-ledger');
  const sessions = readdirSync(root).filter(name => !name.startsWith('.'));
  expect(sessions).toHaveLength(1);
  const sessionDir = join(root, sessions[0]!);
  return join(sessionDir, readdirSync(sessionDir).find(name => name.endsWith('.json'))!);
}
