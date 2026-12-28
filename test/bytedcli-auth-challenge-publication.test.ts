/**
 * Cross-daemon challenge publication races. File-level epoch wrappers provide
 * deterministic interleavings while the real filesystem and auth module run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let rootHome: string;
let publicationMode: 'during-stamp' | 'before-lock' = 'during-stamp';

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => rootHome, default: { ...actual, homedir: () => rootHome } };
});

vi.mock('../src/services/cli-auth-epoch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/cli-auth-epoch.js')>();
  return {
    ...actual,
    stampCliAuthEpoch(openId: string, home: string) {
      if (publicationMode === 'during-stamp') actual.bumpCliAuthEpoch(openId);
      actual.stampCliAuthEpoch(openId, home);
    },
    withCliAuthEpochLock<T>(key: string, fn: (currentEpoch: number) => T): T {
      if (publicationMode === 'during-stamp') {
        // Model a non-cooperating writer: the captured epoch must still fail closed.
        return fn(actual.readCliAuthEpoch(key));
      }
      // A cooperating revocation wins immediately before publication's lock.
      actual.bumpCliAuthEpoch(key);
      return actual.withCliAuthEpochLock(key, fn);
    },
  };
});

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      kill: vi.fn(),
    });
    setImmediate(() => {
      child.stdout.emit('data', `${JSON.stringify({
        status: 'success',
        data: {
          verification_uri_complete: 'https://sso.example.test/login',
          complete_token: 'captured-login-token',
        },
        error: null,
      })}\n`);
      child.emit('close', 0);
    });
    return child;
  }),
}));

const ALICE = 'ou_challenge_publication_race';

beforeEach(() => {
  rootHome = mkdtempSync(join(tmpdir(), 'botmux-bytedcli-publication-'));
  vi.resetModules();
});

afterEach(() => {
  rmSync(rootHome, { recursive: true, force: true });
});

describe('bytedcli challenge publication epoch fencing', () => {
  it('persists the captured epoch when a non-cooperating revocation overlaps stamp and save', async () => {
    publicationMode = 'during-stamp';
    const auth = await import('../src/services/bytedcli-auth.js');

    expect(await auth.startBytedcliLogin(ALICE)).toEqual({
      state: 'failed',
      detail: 'Login attempt was replaced or revoked.',
    });
    expect(auth.pendingBytedcliChallenge(ALICE)).toBeNull();
    const saved = JSON.parse(readFileSync(
      join(auth.bytedcliHomeFor(ALICE), '.botmux-login-challenge'), 'utf8',
    )) as { durableEpoch?: unknown };
    expect(saved.durableEpoch).toBe(0);
  });

  it('does not stamp or save when revocation wins before the publication lock', async () => {
    publicationMode = 'before-lock';
    const auth = await import('../src/services/bytedcli-auth.js');

    expect(await auth.startBytedcliLogin(ALICE)).toEqual({
      state: 'failed',
      detail: 'Login attempt was replaced or revoked.',
    });
    const home = auth.bytedcliHomeFor(ALICE);
    expect(auth.pendingBytedcliChallenge(ALICE)).toBeNull();
    expect(existsSync(join(home, '.botmux-auth-epoch'))).toBe(false);
    expect(existsSync(join(home, '.botmux-login-challenge'))).toBe(false);
  });
});
