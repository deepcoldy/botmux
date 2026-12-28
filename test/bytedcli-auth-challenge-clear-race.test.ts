/** Deterministic cooperating-daemon publication during final challenge cleanup. */
import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytedcliSpawnArgs } from './helpers/bytedcli-spawn-args.js';

let rootHome: string;
let providerState: 'success' | 'expired' = 'success';
let publishBeforeClear = false;
let clearLockDepth = 0;
let replacementEpoch: 'same' | 'next' = 'same';
let replacementToken = 'replacement-token';
let beforeChallengeRm: (() => void) | undefined;

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => rootHome, default: { ...actual, homedir: () => rootHome } };
});

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const mockedRmSync = (path: Parameters<typeof actual.rmSync>[0], options?: Parameters<typeof actual.rmSync>[1]) => {
    if (beforeChallengeRm && String(path).endsWith('.botmux-login-challenge')) {
      const hook = beforeChallengeRm;
      beforeChallengeRm = undefined;
      hook();
    }
    return actual.rmSync(path, options);
  };
  return { ...actual, rmSync: mockedRmSync, default: { ...actual, rmSync: mockedRmSync } };
});

function writeReplacement(openId: string, durableEpoch: number): void {
  writeFileSync(join(rootHome, '.botmux', 'data', 'bytedcli-home', openId, '.botmux-login-challenge'), JSON.stringify({
    token: replacementToken, authUrl: 'https://sso.example.test/replacement',
    createdAt: Date.now(), durableEpoch,
  }));
}

vi.mock('../src/services/cli-auth-epoch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/cli-auth-epoch.js')>();
  return {
    ...actual,
    withCliAuthEpochLock<T>(key: string, fn: (currentEpoch: number) => T): T {
      if (publishBeforeClear) {
        publishBeforeClear = false;
        if (replacementEpoch === 'next') {
          actual.bumpCliAuthEpoch(key);
          actual.stampCliAuthEpoch(key, join(rootHome, '.botmux', 'data', 'bytedcli-home', key));
        }
        actual.withCliAuthEpochLock(key, currentEpoch => writeReplacement(key, currentEpoch));
      }
      clearLockDepth++;
      try { return actual.withCliAuthEpochLock(key, fn); }
      finally { clearLockDepth--; }
    },
  };
});

vi.mock('node:child_process', () => ({
  spawn: vi.fn((_cmd: string, args: string[]) => {
    const actualArgs = bytedcliSpawnArgs(args);
    const isStatus = actualArgs[0] === 'auth' && actualArgs[1] === 'status';
    const child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
      kill: vi.fn(),
    });
    setImmediate(() => {
      child.stdout.emit('data', `${JSON.stringify({
        status: 'success',
        data: isStatus ? {
          authenticated: true,
          auth_as: 'user',
          bytecloud_auth: {
            authType: 'user', expiresAt: '2030-01-01T02:00:00Z', identity: { username: 'ou_clear_race' },
          },
        } : { login_status: providerState },
        error: null,
      })}\n`);
      child.emit('close', 0);
    });
    return child;
  }),
}));

let ALICE = '';
let testUserSequence = 0;

beforeAll(() => {
  rootHome = mkdtempSync(join(tmpdir(), 'botmux-bytedcli-clear-race-'));
});

afterAll(() => {
  rmSync(rootHome, { recursive: true, force: true });
});

beforeEach(() => {
  ALICE = `ou_clear_race_${testUserSequence++}`;
  publishBeforeClear = true;
  clearLockDepth = 0;
  replacementEpoch = 'same';
  replacementToken = 'replacement-token';
  beforeChallengeRm = undefined;
  vi.resetModules();
});

describe('bytedcli conditional challenge cleanup', () => {
  it.each(['success', 'expired'] as const)('preserves a replacement during %s cleanup', async state => {
    providerState = state;
    vi.resetModules();
    const auth = await import('../src/services/bytedcli-auth.js');
    const epochs = await import('../src/services/cli-auth-epoch.js');
    epochs.bumpCliAuthEpoch(ALICE);
    const home = auth.bytedcliHomeFor(ALICE);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    epochs.stampCliAuthEpoch(ALICE, home);
    writeFileSync(join(home, '.botmux-login-challenge'), JSON.stringify({
      token: 'old-token', authUrl: 'https://sso.example.test/old', createdAt: Date.now(), durableEpoch: 1,
    }));
    beforeChallengeRm = () => {
      if (clearLockDepth > 0) {
        // A guard-removal mutant still unlinks inside the lock; do not turn the
        // fixture's reentrant publication into a lock error that hides that bug.
        writeReplacement(ALICE, epochs.readCliAuthEpoch(ALICE));
        return;
      }
      // Old code has no cleanup lock, so the replacement lands inside rmSync.
      publishBeforeClear = false;
      epochs.withCliAuthEpochLock(ALICE, currentEpoch => writeReplacement(ALICE, currentEpoch));
    };

    expect(await auth.completeBytedcliLogin(ALICE, 'old-token')).toEqual({
      state: 'failed', detail: 'Login attempt was replaced or revoked.',
    });
    expect(auth.pendingBytedcliChallenge(ALICE)).toBe('replacement-token');
    expect(JSON.parse(readFileSync(join(home, '.botmux-login-challenge'), 'utf8')).token).toBe('replacement-token');
  });

  it.each(['success', 'expired'] as const)('preserves a same-token challenge from a newer epoch during %s cleanup', async state => {
    providerState = state;
    replacementEpoch = 'next';
    replacementToken = 'old-token';
    vi.resetModules();
    const auth = await import('../src/services/bytedcli-auth.js');
    const epochs = await import('../src/services/cli-auth-epoch.js');
    epochs.bumpCliAuthEpoch(ALICE);
    const home = auth.bytedcliHomeFor(ALICE);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    epochs.stampCliAuthEpoch(ALICE, home);
    writeFileSync(join(home, '.botmux-login-challenge'), JSON.stringify({
      token: 'old-token', authUrl: 'https://sso.example.test/old', createdAt: Date.now(), durableEpoch: 1,
    }));
    beforeChallengeRm = () => {
      if (clearLockDepth > 0) {
        writeReplacement(ALICE, epochs.readCliAuthEpoch(ALICE));
        return;
      }
      publishBeforeClear = false;
      epochs.withCliAuthEpochLock(ALICE, currentEpoch => writeReplacement(ALICE, currentEpoch));
    };

    const result = await auth.completeBytedcliLogin(ALICE, 'old-token');
    expect(result).toEqual({
      state: 'failed', detail: 'Login attempt was replaced or revoked.',
    });
    expect(auth.pendingBytedcliChallenge(ALICE)).toBe('old-token');
    expect(JSON.parse(readFileSync(join(home, '.botmux-login-challenge'), 'utf8')).durableEpoch).toBe(2);
  });
});
