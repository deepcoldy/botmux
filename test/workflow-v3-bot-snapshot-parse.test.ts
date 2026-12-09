/**
 * Regression for #3833: a v3 workflow bot configured with sandbox:"scratch"
 * freezes scratchStorage / scratchTmpfsSizeMb / scratchDenyPaths into
 * bots.snapshot.json, but parseFrozenBotSnapshots rejected the three scratch
 * keys as "unsupported key(s)" and the sandbox boolean-only check rejected the
 * legitimate sandbox:"scratch" string — so snapshot replay (daemon-run
 * resume/retry/revision, cli-run, run-edit, library materialize, handoff,
 * blocked reassign) failed for every scratch bot even though the reconstruction
 * branch already knew how to restore the fields.
 */
import { describe, expect, it } from 'vitest';
import { botToSnapshot, parseFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import type { BotConfig } from '../src/bot-registry.js';

const SELECTOR = 'scratch-bot';

function scratchSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    [SELECTOR]: {
      larkAppId: 'app_scratch_3833',
      cliId: 'claude-code',
      workingDir: '/tmp/scratch-workdir',
      sandbox: 'scratch',
      scratchStorage: 'tmpfs',
      scratchTmpfsSizeMb: 512,
      scratchDenyPaths: ['/root/.ssh', '/etc/shadow'],
      ...overrides,
    },
  };
}

describe('parseFrozenBotSnapshots scratch sandbox replay (#3833)', () => {
  it('accepts the frozen scratch keys and restores the full scratch contract', () => {
    const snapshots = parseFrozenBotSnapshots(scratchSnapshot());
    const snapshot = snapshots.get(SELECTOR);
    expect(snapshot).toBeDefined();
    expect(snapshot?.sandbox).toBe('scratch');
    expect(snapshot?.scratchStorage).toBe('tmpfs');
    expect(snapshot?.scratchTmpfsSizeMb).toBe(512);
    expect(snapshot?.scratchDenyPaths).toEqual(['/root/.ssh', '/etc/shadow']);
  });

  it('round-trips a scratch BotConfig through botToSnapshot -> parse', () => {
    const bot = {
      larkAppId: 'app_scratch_roundtrip',
      cliId: 'claude-code',
      workingDir: '/data00/scratch-wd',
      sandbox: 'scratch',
      scratchStorage: 'disk',
      scratchTmpfsSizeMb: 2048,
      scratchDenyPaths: ['/secret'],
    } as unknown as BotConfig;

    const frozen = botToSnapshot(bot, '/data00/scratch-wd');
    expect(frozen.sandbox).toBe('scratch');
    expect(frozen.scratchStorage).toBe('disk');

    const parsed = parseFrozenBotSnapshots({ [SELECTOR]: frozen });
    const restored = parsed.get(SELECTOR);
    expect(restored?.sandbox).toBe('scratch');
    expect(restored?.scratchStorage).toBe('disk');
    expect(restored?.scratchTmpfsSizeMb).toBe(2048);
    expect(restored?.scratchDenyPaths).toEqual(['/secret']);
    expect(restored?.workingDir).toBe('/data00/scratch-wd');
  });

  it('still fails closed on unknown keys', () => {
    expect(() => parseFrozenBotSnapshots(scratchSnapshot({ evilPermission: true })))
      .toThrow(/unsupported key\(s\): evilPermission/);
  });

  it('rejects scratch fields without sandbox:"scratch"', () => {
    expect(() => parseFrozenBotSnapshots(scratchSnapshot({ sandbox: true })))
      .toThrow(/scratch\* fields require sandbox:"scratch"/);
    expect(() => parseFrozenBotSnapshots(scratchSnapshot({ sandbox: undefined })))
      .toThrow(/scratch\* fields require sandbox:"scratch"/);
  });

  it.each([
    ['scratchStorage', { scratchStorage: 'ram' }, /scratchStorage must be tmpfs or disk/],
    ['scratchTmpfsSizeMb zero', { scratchTmpfsSizeMb: 0 }, /scratchTmpfsSizeMb must be a positive integer/],
    ['scratchTmpfsSizeMb float', { scratchTmpfsSizeMb: 1.5 }, /scratchTmpfsSizeMb must be a positive integer/],
    ['scratchTmpfsSizeMb string', { scratchTmpfsSizeMb: '512' }, /scratchTmpfsSizeMb must be a positive integer/],
    ['scratchDenyPaths wrong type', { scratchDenyPaths: '/etc' }, /scratchDenyPaths must be a string array/],
    ['sandbox bad value', { sandbox: 'banana' }, /sandbox must be a boolean or one of/],
  ])('validates %s fail-closed', (_label, overrides, expectedError) => {
    expect(() => parseFrozenBotSnapshots(scratchSnapshot(overrides))).toThrow(expectedError);
  });

  it('keeps accepting the ordinary boolean sandbox shape', () => {
    const raw = {
      [SELECTOR]: {
        larkAppId: 'app_normal',
        cliId: 'codex',
        workingDir: '/tmp/normal',
        sandbox: true,
        sandboxNetwork: false,
      },
    };
    const snapshot = parseFrozenBotSnapshots(raw).get(SELECTOR);
    expect(snapshot?.sandbox).toBe(true);
    expect(snapshot?.sandboxNetwork).toBe(false);
  });
});
