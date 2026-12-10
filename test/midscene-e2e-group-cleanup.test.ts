import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getBot } from '../src/bot-registry.js';
import {
  cleanupE2ESessionGroups,
  defaultDeps,
  e2eSessionGroupCreatedAt,
  exactE2ESessionGroupCleanupError,
  registerCleanupBots,
  resolveDismissSessionError,
  shouldCleanupE2ESessionGroup,
  type E2EGroupCleanupDeps,
} from './e2e-browser/e2e-group-cleanup.js';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const OLD = `e2e-sg-${NOW - 3 * 60 * 60 * 1000}`;
const RECENT = `e2e-sg-${NOW - 30 * 60 * 1000}`;

function deps(overrides: Partial<E2EGroupCleanupDeps> = {}) {
  return {
    listChats: vi.fn(async () => []),
    disbandChat: vi.fn(async () => ({ ok: true }) as const),
    leaveChat: vi.fn(async () => ({ ok: true }) as const),
    now: () => NOW,
    ...overrides,
  } satisfies E2EGroupCleanupDeps;
}

describe('E2E session-group cleanup', () => {
  it('matches only timestamped e2e-sg names that are at least two hours old', () => {
    expect(e2eSessionGroupCreatedAt(OLD)).toBe(NOW - 3 * 60 * 60 * 1000);
    expect(shouldCleanupE2ESessionGroup({ name: OLD }, NOW)).toBe(true);
    expect(shouldCleanupE2ESessionGroup({ name: RECENT }, NOW)).toBe(false);
    expect(shouldCleanupE2ESessionGroup({ name: 'e2e-sg-manual' }, NOW)).toBe(false);
    expect(shouldCleanupE2ESessionGroup({ name: `prefix-${OLD}` }, NOW)).toBe(false);
    expect(shouldCleanupE2ESessionGroup({ name: OLD }, NOW, { exactName: RECENT })).toBe(false);
    expect(shouldCleanupE2ESessionGroup({ name: RECENT }, NOW, { exactName: RECENT, olderThanMs: 0 })).toBe(true);
  });

  it('tries another member Bot as disbander before anybody leaves', async () => {
    const fake = deps({
      listChats: vi.fn(async () => [{ chatId: 'oc_old', name: OLD }]),
      disbandChat: vi.fn(async (appId: string) => appId === 'app-a'
        ? { ok: false as const, error: 'not owner' }
        : { ok: true as const }),
    });
    const report = await cleanupE2ESessionGroups(['app-a', 'app-b'], {}, fake);
    expect(report).toMatchObject({ matched: 1, disbanded: 1, left: 0, failed: 0 });
    expect(fake.disbandChat).toHaveBeenCalledTimes(2);
    expect(fake.leaveChat).not.toHaveBeenCalled();
  });

  it('falls back to leaving when disband is denied and continues after another group fails', async () => {
    const secondOld = `e2e-sg-${NOW - 4 * 60 * 60 * 1000}`;
    const fake = deps({
      listChats: vi.fn(async () => [
        { chatId: 'oc_failed', name: OLD },
        { chatId: 'oc_clean', name: secondOld },
      ]),
      disbandChat: vi.fn(async (_appId: string, chatId: string) => chatId === 'oc_clean'
        ? { ok: true as const }
        : { ok: false as const, error: 'permission denied' }),
      leaveChat: vi.fn(async () => ({ ok: false as const, error: 'permission denied' })),
    });
    const report = await cleanupE2ESessionGroups(['app-a'], {}, fake);
    expect(report.matched).toBe(2);
    expect(report.failed).toBe(1);
    expect(report.disbanded).toBe(1);
  });

  it('detaches the Bot when no candidate can disband the group', async () => {
    const fake = deps({
      listChats: vi.fn(async () => [{ chatId: 'oc_old', name: OLD }]),
      disbandChat: vi.fn(async () => ({ ok: false as const, error: 'not owner' })),
    });
    const report = await cleanupE2ESessionGroups(['app-a'], {}, fake);
    expect(report).toMatchObject({ matched: 1, disbanded: 0, left: 1, failed: 0 });
    expect(exactE2ESessionGroupCleanupError(report)).toContain('leaving does not dissolve');
    expect(fake.leaveChat).toHaveBeenCalledWith('app-a', 'oc_old');
  });

  it('treats an already dissolved group as an idempotent success', async () => {
    const fake = deps({
      listChats: vi.fn(async () => [{ chatId: 'oc_old', name: OLD }]),
      disbandChat: vi.fn(async () => ({ ok: false as const, error: 'chat dissolved (code: 232009)' })),
    });
    const report = await cleanupE2ESessionGroups(['app-a'], {}, fake);
    expect(report.disbanded).toBe(1);
    expect(report.failed).toBe(0);
    expect(fake.leaveChat).not.toHaveBeenCalled();
  });

  it('accepts exact cleanup only for confirmed disband or a complete absence check', () => {
    expect(exactE2ESessionGroupCleanupError({
      matched: 0, disbanded: 0, left: 0, remaining: 0, listFailures: 0, errors: [],
    })).toBeNull();
    expect(exactE2ESessionGroupCleanupError({
      matched: 2, disbanded: 2, left: 0, remaining: 0, listFailures: 0, errors: ['an earlier Bot was not owner'],
    })).toBeNull();
    expect(exactE2ESessionGroupCleanupError({
      matched: 1, disbanded: 0, left: 1, remaining: 0, listFailures: 0, errors: [],
    })).toContain('leaving does not dissolve');
  });

  it('does not mistake a Bot membership miss for a dissolved group', async () => {
    const fake = deps({
      listChats: vi.fn(async () => [{ chatId: 'oc_old', name: OLD }]),
      disbandChat: vi.fn(async () => ({ ok: false as const, error: 'bot is not in chat (230002)' })),
      leaveChat: vi.fn(async () => ({ ok: false as const, error: 'bot is not in chat (230002)' })),
    });
    const report = await cleanupE2ESessionGroups(['app-a'], {}, fake);
    expect(report.disbanded).toBe(0);
    expect(exactE2ESessionGroupCleanupError(report)).toContain('leaving does not dissolve');
  });

  it('keeps a listing failure isolated from other Bots and never blocks startup indefinitely', async () => {
    const fake = deps({
      listChats: vi.fn(async (appId: string) => {
        if (appId === 'app-a') throw new Error('network unavailable');
        return [{ chatId: 'oc_old', name: OLD }];
      }),
    });
    const report = await cleanupE2ESessionGroups(['app-a', 'app-b'], {}, fake);
    expect(report.disbanded).toBe(1);
    expect(report.listFailures).toBe(1);
    expect(exactE2ESessionGroupCleanupError(report)).toContain('listing(s) failed');

    const boundedFake = deps({
      listChats: vi.fn(async () => [{ chatId: 'oc_old', name: OLD }]),
    });
    const expired = cleanupE2ESessionGroups(['app-a'], { maxDurationMs: 0 }, boundedFake);
    await expect(expired).resolves.toMatchObject({ matched: 1, remaining: 1, disbanded: 0 });
  });

  it('registers configured bots for the real groups-store path so it does not fail with Bot not registered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-group-cleanup-reg-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'cli_cleanup_regression_app';
    const viaDepsApp = 'cli_cleanup_default_deps_app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: appId, larkAppSecret: 'fake-secret', cliId: 'codex' },
      { larkAppId: viaDepsApp, larkAppSecret: 'fake-secret', cliId: 'claude-code' },
    ]));
    try {
      // The runner/Midscene process only parses bots.json; before registration
      // getBot throws and every real listing becomes a listFailure.
      expect(() => getBot(appId)).toThrow(/Bot not registered/);
      await registerCleanupBots([appId, 'cli_not_in_config']);
      expect(() => getBot(appId)).not.toThrow();

      // The real default-deps seam must register its apps itself (no network
      // call is made by constructing the deps).
      expect(() => getBot(viaDepsApp)).toThrow(/Bot not registered/);
      const deps = await defaultDeps([viaDepsApp]);
      expect(typeof deps.listChats).toBe('function');
      expect(() => getBot(viaDepsApp)).not.toThrow();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('surfaces the UI dismiss error when OpenAPI only has a zero-match listing', () => {
    const uiError = new Error('no /dismiss confirmation card within 60s');
    const empty = { matched: 0, disbanded: 0, left: 0, remaining: 0, listFailures: 0, errors: [] };
    // The raw report verdict is null (no failure signal) ...
    expect(exactE2ESessionGroupCleanupError(empty)).toBeNull();
    // ... but the combined dismissal decision must preserve the UI error.
    const decision = resolveDismissSessionError(uiError, { ...empty, failed: 0 });
    expect(decision).toBe(uiError);
  });

  it('accepts a zero-match listing when the UI dismiss itself succeeded', () => {
    const empty = { matched: 0, disbanded: 0, left: 0, remaining: 0, listFailures: 0, errors: [] };
    expect(resolveDismissSessionError(undefined, { ...empty, failed: 0 })).toBeNull();
  });

  it('accepts a failed UI dismiss when OpenAPI positively disbanded the group', () => {
    const report = { matched: 1, disbanded: 1, left: 0, remaining: 0, listFailures: 0, failed: 0, errors: [] };
    expect(resolveDismissSessionError(new Error('ui click timeout'), report)).toBeNull();
  });

  it('still rejects leave-only and listing failures even without a UI error', () => {
    const leaveOnly = { matched: 1, disbanded: 0, left: 1, remaining: 0, listFailures: 0, failed: 0, errors: [] };
    expect(resolveDismissSessionError(undefined, leaveOnly)).not.toBeNull();
    const listFailed = { matched: 0, disbanded: 0, left: 0, remaining: 0, listFailures: 1, failed: 0, errors: ['x'] };
    expect(resolveDismissSessionError(undefined, listFailed)).not.toBeNull();
  });

  it('does not match gone codes as substrings of larger numbers', async () => {
    for (const bogus of ['(code: 2320090)', '(code: 1232009)', '2320099']) {
      const fake = deps({
        listChats: vi.fn(async () => [{ chatId: 'oc_old', name: OLD }]),
        disbandChat: vi.fn(async () => ({ ok: false as const, error: `unexpected ${bogus}` })),
        leaveChat: vi.fn(async () => ({ ok: false as const, error: 'still here' })),
      });
      const report = await cleanupE2ESessionGroups(['app-a'], {}, fake);
      expect(report.disbanded, bogus).toBe(0);
      expect(report.failed, bogus).toBe(1);
    }
  });

  it('recognizes a code preserved from an HTTP-thrown already-gone error', async () => {
    const fake = deps({
      listChats: vi.fn(async () => [{ chatId: 'oc_old', name: OLD }]),
      disbandChat: vi.fn(async () => ({
        ok: false as const,
        error: 'Request failed with status code 400 (code: 232009)',
      })),
    });
    const report = await cleanupE2ESessionGroups(['app-a'], {}, fake);
    expect(report).toMatchObject({ matched: 1, disbanded: 1, failed: 0 });
  });
});
