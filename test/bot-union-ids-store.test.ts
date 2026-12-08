/**
 * bot-union-ids-store: a local bot's OWN union_id learned from its message echo
 * (the platform roster's source of truth).
 * Run: pnpm vitest run test/bot-union-ids-store.test.ts
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { getBotUnionId, recordBotUnionId, recordBotUnionIdFromMentions } from '../src/services/bot-union-ids-store.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'botmux-unionid-')); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

function waitForExit(child: ChildProcess): Promise<number | null> {
  return new Promise(resolveExit => child.on('exit', code => resolveExit(code)));
}

describe('bot-union-ids-store', () => {
  it('records and reads back a bot union_id', () => {
    expect(getBotUnionId(dataDir, 'cli_a')).toBeUndefined();
    expect(recordBotUnionId(dataDir, 'cli_a', 'on_a')).toBe(true);
    expect(getBotUnionId(dataDir, 'cli_a')).toBe('on_a');
  });

  it('is idempotent — same value reports no change', () => {
    recordBotUnionId(dataDir, 'cli_a', 'on_a');
    expect(recordBotUnionId(dataDir, 'cli_a', 'on_a')).toBe(false);
    // a corrected value still writes
    expect(recordBotUnionId(dataDir, 'cli_a', 'on_b')).toBe(true);
    expect(getBotUnionId(dataDir, 'cli_a')).toBe('on_b');
  });

  it('rejects empty ids without polluting the store', () => {
    expect(recordBotUnionId(dataDir, '', 'on_a')).toBe(false);
    expect(recordBotUnionId(dataDir, 'cli_a', '')).toBe(false);
    expect(recordBotUnionId(dataDir, 'cli_a', '   ')).toBe(false);
    expect(getBotUnionId(dataDir, 'cli_a')).toBeUndefined();
  });

  it('keeps per-bot entries independent', () => {
    recordBotUnionId(dataDir, 'cli_a', 'on_a');
    recordBotUnionId(dataDir, 'cli_b', 'on_b');
    expect(getBotUnionId(dataDir, 'cli_a')).toBe('on_a');
    expect(getBotUnionId(dataDir, 'cli_b')).toBe('on_b');
  });

  it('preserves both entries when independent writers update the shared store', () => {
    recordBotUnionId(dataDir, 'cli_seed', 'on_seed');
    const fp = join(dataDir, 'bot-union-ids.json');

    expect(recordBotUnionId(dataDir, 'cli_a', 'on_a', 10)).toBe(true);
    expect(recordBotUnionId(dataDir, 'cli_b', 'on_b', 20)).toBe(true);

    expect(JSON.parse(readFileSync(fp, 'utf-8'))).toMatchObject({
      cli_seed: { unionId: 'on_seed' },
      cli_a: { unionId: 'on_a', learnedAt: 10 },
      cli_b: { unionId: 'on_b', learnedAt: 20 },
    });
  });

  it('does not replace a newer observation with an older one', () => {
    expect(recordBotUnionId(dataDir, 'cli_a', 'on_new', 20)).toBe(true);
    expect(recordBotUnionId(dataDir, 'cli_a', 'on_old', 10)).toBe(false);
    expect(getBotUnionId(dataDir, 'cli_a')).toBe('on_new');
  });

  it('does not lose entries when independent processes record different apps concurrently', async () => {
    // The sequential case above cannot exercise the overlapping
    // read-modify-write that withFileLockSync serializes: synchronous calls in
    // one JS realm never interleave. Spawn one child per writer process (same
    // pattern as bots-info-store.test.ts); each child records a distinct app
    // key per round, so every call is a real full-file RMW write. Removing the
    // lock makes concurrent full-map writes overwrite each other and drop keys;
    // with the lock all writers' entries survive.
    const storeUrl = pathToFileURL(resolve('src/services/bot-union-ids-store.ts')).href;
    const writers = 8;
    const rounds = 25;
    const children = Array.from({ length: writers }, (_, i) =>
      spawnTsEvalWithRepoImports(`
        import { recordBotUnionId } from ${JSON.stringify(storeUrl)};
        const dir = ${JSON.stringify(dataDir)};
        const me = ${i};
        for (let round = 0; round < ${rounds}; round++) {
          const app = 'cli_w' + me + '_r' + round;
          recordBotUnionId(dir, app, 'on_w' + me + '_r' + round);
        }
      `, { stdio: 'ignore' }));
    const codes = await Promise.all(children.map(waitForExit));
    expect(codes).toEqual(Array(writers).fill(0));

    const stored = JSON.parse(
      readFileSync(join(dataDir, 'bot-union-ids.json'), 'utf-8'),
    ) as Record<string, { unionId: string }>;
    const expectedApps: string[] = [];
    for (let i = 0; i < writers; i++) {
      for (let r = 0; r < rounds; r++) expectedApps.push(`cli_w${i}_r${r}`);
    }
    expect(Object.keys(stored).sort()).toEqual([...expectedApps].sort());
    for (const app of expectedApps) {
      const match = /^cli_w(\d+)_r(\d+)$/.exec(app);
      expect(match).not.toBeNull();
      expect(stored[app].unionId).toBe(`on_w${match![1]}_r${match![2]}`);
    }
  }, 120_000);

  it('learns own union_id from a self @mention', () => {
    const mentions = [
      { id: { open_id: 'ou_other', union_id: 'on_other' } },
      { id: { open_id: 'ou_self', union_id: 'on_self' } },
    ];
    expect(recordBotUnionIdFromMentions(dataDir, 'cli_a', 'ou_self', mentions)).toBe(true);
    expect(getBotUnionId(dataDir, 'cli_a')).toBe('on_self');
    // idempotent on repeat
    expect(recordBotUnionIdFromMentions(dataDir, 'cli_a', 'ou_self', mentions)).toBe(false);
  });

  it('ignores mentions that are not self, lack union_id, or use string/app_id ids', () => {
    expect(recordBotUnionIdFromMentions(dataDir, 'cli_a', 'ou_self', [
      { id: { open_id: 'ou_other', union_id: 'on_other' } }, // 别人
      { id: { open_id: 'ou_self' } },                        // 自己但没盖 union_id
      { id: 'cli_a' },                                        // app_id 字符串形态
    ])).toBe(false);
    expect(recordBotUnionIdFromMentions(dataDir, 'cli_a', undefined, [
      { id: { open_id: 'ou_self', union_id: 'on_self' } },   // 自己 open_id 未知 → 无从匹配
    ])).toBe(false);
    expect(recordBotUnionIdFromMentions(dataDir, 'cli_a', 'ou_self', undefined)).toBe(false);
    expect(getBotUnionId(dataDir, 'cli_a')).toBeUndefined();
  });
});
