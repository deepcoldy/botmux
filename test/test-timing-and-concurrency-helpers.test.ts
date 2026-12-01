import { mkdtempSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseTestMsEnv } from '../src/utils/timing.js';
import {
  nextTraexFirstPromptPollDelayMs,
  TRAEX_FIRST_PROMPT_FAST_POLL_MS,
  TRAEX_FIRST_PROMPT_SLOW_POLL_MS,
} from '../src/core/traex-first-prompt-readiness.js';
import { readTraexCatalogWithRetry } from '../src/services/traex-model-catalog-retry.js';
import {
  decideSessionStartGatedSubmitWarning,
  SUBMIT_GATED_MIN_WAIT_MS,
  SUBMIT_POST_SESSION_START_GRACE_MS,
} from '../src/services/submit-failure-diagnosis.js';
import { cleanupPrivateTmuxRoot } from './helpers/private-tmux-cleanup.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseTestMsEnv', () => {
  it('returns undefined when unset or invalid so production defaults stay untouched', () => {
    const key = 'BOTMUX_TEST_PARSE_MS_UNIT';
    vi.stubEnv(key, undefined);
    expect(parseTestMsEnv(key)).toBeUndefined();

    for (const invalid of ['', '0', '-50', 'NaN', 'Infinity', 'abc']) {
      vi.stubEnv(key, invalid);
      expect(parseTestMsEnv(key), `invalid value ${JSON.stringify(invalid)}`).toBeUndefined();
    }
  });

  it('parses strictly positive finite millisecond values', () => {
    const key = 'BOTMUX_TEST_PARSE_MS_UNIT';
    vi.stubEnv(key, '2500');
    expect(parseTestMsEnv(key)).toBe(2500);
  });
});

describe('test-only timer overrides preserve production defaults when unset', () => {
  it('nextTraexFirstPromptPollDelayMs uses production constants when env is unset and overrides only fast poll when set', () => {
    vi.stubEnv('BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS', undefined);
    expect(nextTraexFirstPromptPollDelayMs(0, 10_000)).toBe(TRAEX_FIRST_PROMPT_FAST_POLL_MS);
    expect(nextTraexFirstPromptPollDelayMs(10_000, 10_000)).toBe(TRAEX_FIRST_PROMPT_SLOW_POLL_MS);

    vi.stubEnv('BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS', '300');
    expect(nextTraexFirstPromptPollDelayMs(0, 10_000)).toBe(300);
    expect(nextTraexFirstPromptPollDelayMs(10_000, 10_000)).toBe(TRAEX_FIRST_PROMPT_SLOW_POLL_MS);
  });

  it('readTraexCatalogWithRetry keeps 30s default retry wait when unset and honors env override when set', async () => {
    const observedDefault: number[] = [];
    vi.stubEnv('BOTMUX_TEST_TRAEX_CATALOG_RETRY_WAIT_MS', undefined);
    await readTraexCatalogWithRetry({
      read: async () => null,
      isCurrent: () => true,
      wait: async ms => { observedDefault.push(ms); },
    });
    expect(observedDefault).toEqual([30_000, 30_000]);

    const observedOverride: number[] = [];
    vi.stubEnv('BOTMUX_TEST_TRAEX_CATALOG_RETRY_WAIT_MS', '1000');
    await readTraexCatalogWithRetry({
      read: async () => null,
      isCurrent: () => true,
      wait: async ms => { observedOverride.push(ms); },
    });
    expect(observedOverride).toEqual([1_000, 1_000]);
  });

  it('decideSessionStartGatedSubmitWarning keeps default grace/minWait when unset and honors env overrides when set', () => {
    vi.stubEnv('BOTMUX_TEST_SUBMIT_POST_SESSION_START_GRACE_MS', undefined);
    vi.stubEnv('BOTMUX_TEST_SUBMIT_GATED_MIN_WAIT_MS', undefined);
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: SUBMIT_POST_SESSION_START_GRACE_MS - 1,
    })).toEqual({ warn: false, reason: 'post-session-start-grace' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: SUBMIT_GATED_MIN_WAIT_MS - 1,
    })).toEqual({ warn: false, reason: 'min-wait' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: SUBMIT_GATED_MIN_WAIT_MS,
    })).toEqual({ warn: true, reason: 'record-missing-after-session-start' });

    vi.stubEnv('BOTMUX_TEST_SUBMIT_POST_SESSION_START_GRACE_MS', '1000');
    vi.stubEnv('BOTMUX_TEST_SUBMIT_GATED_MIN_WAIT_MS', '4000');
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: 999,
    })).toEqual({ warn: false, reason: 'post-session-start-grace' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: 3999,
    })).toEqual({ warn: false, reason: 'min-wait' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: 4000,
    })).toEqual({ warn: true, reason: 'record-missing-after-session-start' });
  });
});

describe('cleanupPrivateTmuxRoot', () => {
  it('preserves tmuxRoot and reports failure when a live socket cannot be proven dead', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-tmux-cleanup-'));
    tempDirs.push(root);
    const uid = process.getuid?.() ?? 0;
    const sockDir = join(root, `tmux-${uid}`);
    mkdirSync(sockDir, { recursive: true });
    writeFileSync(join(sockDir, 'botmux'), '');

    const failures = cleanupPrivateTmuxRoot(root, {}, ['botmux', 'default'], {
      killServer: (_tmux, socket) => socket.endsWith('/botmux')
        ? { ok: false, killServerStatus: 42, tmuxFailed: ['inspection_unknown'] }
        : { ok: false, killServerStatus: 1, tmuxFailed: [] },
    });

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('inspection_unknown');
    expect(existsSync(root)).toBe(true);
  });

  it('removes tmuxRoot when started sockets prove dead and absent sockets have no failures', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-tmux-cleanup-'));
    tempDirs.push(root);
    const uid = process.getuid?.() ?? 0;
    const sockDir = join(root, `tmux-${uid}`);
    mkdirSync(sockDir, { recursive: true });
    writeFileSync(join(sockDir, 'botmux'), '');

    const failures = cleanupPrivateTmuxRoot(root, {}, ['botmux', 'default'], {
      killServer: (_tmux, socket) => socket.endsWith('/botmux')
        ? { ok: true, killServerStatus: 0, tmuxFailed: [] }
        : { ok: false, killServerStatus: 1, tmuxFailed: [] },
    });

    expect(failures).toEqual([]);
    expect(existsSync(root)).toBe(false);
  });
});
