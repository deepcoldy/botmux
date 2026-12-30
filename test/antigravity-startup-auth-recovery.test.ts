import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const failOpenPath = { current: '' };
const statInodeOverride = { current: '' };
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: (...args: unknown[]) => {
      if (failOpenPath.current && String(args[0]) === failOpenPath.current) {
        failOpenPath.current = '';
        throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      }
      return actual.openSync(...(args as Parameters<typeof actual.openSync>));
    },
    statSync: (...args: unknown[]) => {
      const result = actual.statSync(...(args as Parameters<typeof actual.statSync>));
      if (statInodeOverride.current && String(args[0]) === statInodeOverride.current) {
        return { ...result, dev: 12345, ino: 999999, isFile: () => true };
      }
      return result;
    },
  };
});
import { detectCliStartupBlocker } from '../src/core/cli-startup-blocker.js';
import {
  ANTIGRAVITY_STARTUP_AUTH_MAX_RETRIES,
  ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS,
  AntigravityStartupAuthRetryController,
  captureAntigravityStartupAuthLogBaseline,
  classifyAntigravityStartupAuthLog,
  readAntigravityStartupAuthLogSegment,
} from '../src/services/antigravity-startup-auth-recovery.js';

const tempDirs: string[] = [];
afterEach(() => {
  failOpenPath.current = '';
  statInodeOverride.current = '';
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LOADED_EXPIRED = 'I1230 18:12:55.317871     440 keyring.go:60] keyringAuth: loaded unified token (scopeSet=consumer), expiry=2026-12-23 22:52:00.425355662 +0800 CST expired=true';
const REFRESH_EOF = 'W1230 18:13:00.337392     440 browser.go:402] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF';
const VALIDATION_EOF = 'W1230 18:13:00.337458     440 keyring.go:80] keyringAuth: token validation failed due to network error (token may still be valid): Post "https://oauth2.googleapis.com/token": EOF';

describe('Antigravity startup sign-in page detection', () => {
  it('recognizes the captured agy 1.6.6 login screen for the antigravity CLI only', () => {
    const screen = readFileSync(
      join(process.cwd(), 'test/fixtures/startup-blockers/antigravity-1.6.6-login.txt'),
      'utf8',
    );
    expect(detectCliStartupBlocker(screen, 'antigravity')).toEqual({ kind: 'login', rule: 'antigravity-login' });
    expect(detectCliStartupBlocker(screen)).toBeNull();
    expect(detectCliStartupBlocker(screen, 'claude-code')).toBeNull();
  });
});

describe('classifyAntigravityStartupAuthLog', () => {
  it('retries when a cached token was loaded and the startup refresh failed with a transient network error', () => {
    expect(classifyAntigravityStartupAuthLog([LOADED_EXPIRED, REFRESH_EOF, VALIDATION_EOF].join('\n'))).toMatchObject({
      retryable: true,
      reason: 'transient_network',
    });
  });

  it.each([
    'Post "https://oauth2.googleapis.com/token": context deadline exceeded',
    'Post "https://oauth2.googleapis.com/token": connection reset by peer',
    'Post "https://oauth2.googleapis.com/token": i/o timeout',
  ])('accepts transient network detail %s', detail => {
    const log = `${LOADED_EXPIRED}\nW1230 18:13:00.337392     440 browser.go:402] token refresh failed due to network error: ${detail}`;
    expect(classifyAntigravityStartupAuthLog(log).retryable).toBe(true);
  });

  it('does not retry a real invalid_grant credential failure even after a loaded token', () => {
    const log = [
      LOADED_EXPIRED,
      'W1230 18:13:00.337392     440 browser.go:402] token refresh failed: oauth2: "invalid_grant" "Token has been revoked"',
    ].join('\n');
    expect(classifyAntigravityStartupAuthLog(log)).toMatchObject({
      retryable: false,
      reason: 'invalid_credentials',
    });
  });

  it('does not retry when no cached credential exists', () => {
    const log = [
      'W1230 18:12:55.198653      61 cache.go:326] Cache(userInfo): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.',
      'W1230 18:12:55.317607     440 keyring.go:80] keyringAuth: failed to load stored token: no credentials',
    ].join('\n');
    expect(classifyAntigravityStartupAuthLog(log)).toMatchObject({
      retryable: false,
      reason: 'no_credentials',
    });
  });

  it('does not retry a transient network error without proof a cached credential existed', () => {
    expect(classifyAntigravityStartupAuthLog(REFRESH_EOF)).toMatchObject({
      retryable: false,
      reason: 'no_evidence',
    });
  });

  it('does not retry an interactive login already in progress', () => {
    const log = [
      LOADED_EXPIRED,
      REFRESH_EOF,
      'I1229 15:56:26.446361   10948 unified_auth.go:66] Starting unified Google OAuth authentication flow',
      'I1229 15:56:26.448013   10948 unified_oauth.go:95] unifiedOAuth: starting unified Google sign-in flow',
    ].join('\n');
    expect(classifyAntigravityStartupAuthLog(log)).toMatchObject({
      retryable: false,
      reason: 'active_login',
    });
  });

  it('does not retry after an explicit logout', () => {
    const log = [LOADED_EXPIRED, 'I1230 18:12:55.300000 1 auth.go:10] Signed out from server: consumer'].join('\n');
    expect(classifyAntigravityStartupAuthLog(log)).toMatchObject({ retryable: false, reason: 'logged_out' });
  });

  it('does not retry without transient network evidence', () => {
    expect(classifyAntigravityStartupAuthLog(LOADED_EXPIRED)).toMatchObject({ retryable: false, reason: 'no_evidence' });
    expect(classifyAntigravityStartupAuthLog('')).toMatchObject({ retryable: false, reason: 'no_evidence' });
  });
});

describe('startup auth log segment reader', () => {
  it('reads only bytes appended after the spawn baseline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agy-auth-log-'));
    tempDirs.push(dir);
    const path = join(dir, 'session.log');
    writeFileSync(path, `${LOADED_EXPIRED}\n${REFRESH_EOF}\n`);
    const baseline = captureAntigravityStartupAuthLogBaseline(path);
    expect(readAntigravityStartupAuthLogSegment(baseline)).toBe('');
    writeFileSync(path, 'I1230 18:13:01.000000 1 manager.go:1] new launch\n', { flag: 'a' });
    const segment = readAntigravityStartupAuthLogSegment(baseline);
    expect(segment).toContain('new launch');
    expect(segment).not.toContain('token refresh failed');
  });

  it('re-reads the whole file when an in-place truncate/rewrite reuses the inode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agy-auth-log-'));
    tempDirs.push(dir);
    const path = join(dir, 'session.log');
    const oldContent = 'old content that is longer than the new launch\n';
    writeFileSync(path, oldContent);
    const baseline = captureAntigravityStartupAuthLogBaseline(path);
    // Grow past the old offset with a fresh launch's full lines; the bytes at
    // the old frontier no longer match, so the segment must start at byte 0.
    writeFileSync(path, `${LOADED_EXPIRED}\n${REFRESH_EOF}\n`);
    const segment = readAntigravityStartupAuthLogSegment(baseline);
    expect(segment).toContain(LOADED_EXPIRED);
    expect(segment).toContain(REFRESH_EOF);
    expect(segment.startsWith('I1230')).toBe(true);
  });

  it('re-reads from the start when the log is rotated to a new inode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agy-auth-log-'));
    tempDirs.push(dir);
    const path = join(dir, 'session.log');
    writeFileSync(path, 'previous launch evidence\n');
    const baseline = captureAntigravityStartupAuthLogBaseline(path);
    renameSync(path, join(dir, 'session.log.1'));
    writeFileSync(path, `${LOADED_EXPIRED}\n${REFRESH_EOF}\n`);
    const segment = readAntigravityStartupAuthLogSegment(baseline);
    expect(segment).toContain(LOADED_EXPIRED);
    expect(segment).toContain(REFRESH_EOF);
    expect(segment).not.toContain('previous launch evidence');
  });

  it('re-reads from the start when truncation shrinks the file below the offset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agy-auth-log-'));
    tempDirs.push(dir);
    const path = join(dir, 'session.log');
    writeFileSync(path, 'x'.repeat(10_000));
    const baseline = captureAntigravityStartupAuthLogBaseline(path);
    writeFileSync(path, `${LOADED_EXPIRED}\n${REFRESH_EOF}\n`);
    expect(readAntigravityStartupAuthLogSegment(baseline)).toContain(LOADED_EXPIRED);
  });

  it('fails closed when the frontier cannot be captured after the file was known to exist', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agy-auth-log-'));
    tempDirs.push(dir);
    const path = join(dir, 'session.log');
    writeFileSync(path, `${LOADED_EXPIRED}\n${REFRESH_EOF}\n`);
    failOpenPath.current = path;
    const baseline = captureAntigravityStartupAuthLogBaseline(path);
    expect(baseline.unsafe).toBe(true);
    // The old launch's evidence must never be scanned after the failure.
    expect(readAntigravityStartupAuthLogSegment(baseline)).toBe('');
  });

  it('does not scan history when a grown same-inode baseline has no verifiable frontier', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agy-auth-log-'));
    tempDirs.push(dir);
    const path = join(dir, 'session.log');
    writeFileSync(path, 'previous launch evidence\n');
    const captured = captureAntigravityStartupAuthLogBaseline(path);
    const baseline = { path, inode: captured.inode, offset: captured.offset };
    writeFileSync(path, `${LOADED_EXPIRED}\n${REFRESH_EOF}\n`, { flag: 'a' });
    expect(readAntigravityStartupAuthLogSegment(baseline)).toBe('');
  });

  it('returns empty when the log is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agy-auth-log-'));
    tempDirs.push(dir);
    const path = join(dir, 'missing.log');
    expect(readAntigravityStartupAuthLogSegment(captureAntigravityStartupAuthLogBaseline(path))).toBe('');
  });

  it('keeps both startup evidence (head) and late terminal markers (tail) for oversized segments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agy-auth-log-'));
    tempDirs.push(dir);
    const path = join(dir, 'session.log');
    writeFileSync(path, '');
    const baseline = captureAntigravityStartupAuthLogBaseline(path);
    const oauthLine = 'I1229 15:56:26 unified_auth.go:66] Starting unified Google OAuth authentication flow';
    writeFileSync(path, `${LOADED_EXPIRED}\n${REFRESH_EOF}\n${'p'.repeat(4000)}\n${oauthLine}\n`, { flag: 'a' });
    // Force the bounded window to be smaller than the whole segment.
    const segment = readAntigravityStartupAuthLogSegment(baseline, 1024);
    expect(segment).toContain('loaded unified token');
    expect(segment).toContain(oauthLine);
    expect(classifyAntigravityStartupAuthLog(segment)).toMatchObject({ reason: 'active_login' });
  });

  it('derives baseline inode from the same opened fd as the frontier (no stat/open race)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agy-auth-log-'));
    tempDirs.push(dir);
    const path = join(dir, 'session.log');
    writeFileSync(path, `old launch\n${LOADED_EXPIRED}\n${REFRESH_EOF}\n`);
    statInodeOverride.current = path; // path-based stat would report a different inode
    const baseline = captureAntigravityStartupAuthLogBaseline(path);
    statInodeOverride.current = '';
    expect(baseline.inode).toBe(`${statSync(path).dev}:${statSync(path).ino}`);
    writeFileSync(path, 'new launch line\n', { flag: 'a' });
    const segment = readAntigravityStartupAuthLogSegment(baseline);
    expect(segment).toContain('new launch line');
    expect(segment).not.toContain('token refresh failed');
  });
});

describe('AntigravityStartupAuthRetryController', () => {
  const transientLog = [LOADED_EXPIRED, REFRESH_EOF, VALIDATION_EOF].join('\n');

  it('retries with backoff and recovers successfully, then resets the budget', () => {
    const controller = new AntigravityStartupAuthRetryController();
    expect(controller.evaluate({ generation: 1, logText: transientLog })).toMatchObject({
      action: 'retry',
      attempt: 1,
      delayMs: ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS[0],
    });
    // Repeated probes before the restart fires keep holding without a second retry.
    expect(controller.evaluate({ generation: 1, logText: transientLog })).toEqual({ action: 'hold_scheduled' });
    // Replacement reaches a real prompt.
    expect(controller.notePromptReady()).toBe(1);
    // A later cold start gets the full retry budget again.
    expect(controller.evaluate({ generation: 2, logText: transientLog })).toMatchObject({ action: 'retry', attempt: 1 });
  });

  it('does not permanently latch a generation when the first read has no evidence', () => {
    const controller = new AntigravityStartupAuthRetryController();
    expect(controller.evaluate({ generation: 1, logText: '' })).toMatchObject({
      action: 'allow_blocker',
      reason: 'no_evidence',
    });
    // The screen can precede log flush; evidence arriving later in the same
    // generation must still arm the retry.
    expect(controller.evaluate({ generation: 1, logText: transientLog })).toMatchObject({
      action: 'retry',
      attempt: 1,
    });
  });

  it('does not latch no_credentials on a non-empty partial fragment without an explicit marker', () => {
    const controller = new AntigravityStartupAuthRetryController();
    expect(controller.evaluate({
      generation: 1,
      logText: 'I1230 18:12:54 manager.go:1] initializing conversation',
    })).toMatchObject({ action: 'allow_blocker', reason: 'no_evidence' });
    // The loaded-token/network evidence arrives later in the same generation.
    expect(controller.evaluate({ generation: 1, logText: transientLog })).toMatchObject({
      action: 'retry',
      attempt: 1,
    });
  });

  it('still latches an explicit missing-credential marker', () => {
    const controller = new AntigravityStartupAuthRetryController();
    expect(controller.evaluate({
      generation: 1,
      logText: 'keyring.go:80] keyringAuth: failed to load stored token: no credentials',
    })).toMatchObject({ action: 'allow_blocker', reason: 'no_credentials' });
    expect(controller.evaluate({ generation: 1, logText: transientLog })).toMatchObject({
      action: 'allow_blocker',
      reason: 'already_decided',
    });
  });

  it('stops retrying at the cap and lets the sign-in blocker surface', () => {
    const controller = new AntigravityStartupAuthRetryController();
    for (let attempt = 1; attempt <= ANTIGRAVITY_STARTUP_AUTH_MAX_RETRIES; attempt++) {
      expect(controller.evaluate({ generation: attempt, logText: transientLog })).toMatchObject({
        action: 'retry',
        attempt,
        delayMs: ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS[attempt - 1],
      });
    }
    const exhausted = controller.evaluate({ generation: ANTIGRAVITY_STARTUP_AUTH_MAX_RETRIES + 1, logText: transientLog });
    expect(exhausted).toMatchObject({ action: 'allow_blocker', reason: 'exhausted', first: true });
    // Subsequent rechecks keep allowing the blocker without re-logging.
    expect(controller.evaluate({ generation: ANTIGRAVITY_STARTUP_AUTH_MAX_RETRIES + 1, logText: transientLog }))
      .toEqual({ action: 'allow_blocker', reason: 'already_decided', first: false });
  });

  it.each([
    ['invalid_grant', [LOADED_EXPIRED, 'W1230 18:13:00.337392 440 browser.go:402] token refresh failed: invalid_grant'].join('\n'), 'invalid_credentials'],
    ['no credentials', 'keyringAuth: failed to load stored token: no credentials', 'no_credentials'],
    ['active login', [LOADED_EXPIRED, REFRESH_EOF, 'I1229 15:56:26.446361 10948 unified_auth.go:66] Starting unified Google OAuth authentication flow'].join('\n'), 'active_login'],
  ])('does not retry on %s', (_name, logText, reason) => {
    const controller = new AntigravityStartupAuthRetryController();
    expect(controller.evaluate({ generation: 1, logText })).toMatchObject({
      action: 'allow_blocker',
      reason,
      first: true,
    });
    expect(controller.notePromptReady()).toBe(0);
  });
});
