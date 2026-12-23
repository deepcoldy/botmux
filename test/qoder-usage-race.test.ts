// Must stay the first import: this file fakes node:fs, so refuse to run outside
// the data-dir fence instead of touching live botmux data (see the helper).
import './helpers/require-fenced-data-dir.js';
import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsRace = {
  beforeLeafOpen: undefined as undefined | (() => void),
};

vi.mock('node:fs', () => {
  // Use require inside the factory for Vitest/Bun parity, matching the existing
  // secure-host-file race suite. Only the final leaf open triggers the swap;
  // protected directory opens have O_DIRECTORY and are deliberately excluded.
  const actual = require('node:fs') as typeof import('node:fs');
  return {
    ...actual,
    openSync(
      path: import('node:fs').PathLike,
      flags: import('node:fs').OpenMode,
      mode?: import('node:fs').Mode,
    ): number {
      if (
        fsRace.beforeLeafOpen
        && typeof flags === 'number'
        && (flags & actual.constants.O_DIRECTORY) === 0
        && String(path).endsWith('/sess.jsonl')
      ) {
        const hook = fsRace.beforeLeafOpen;
        fsRace.beforeLeafOpen = undefined;
        hook();
      }
      return actual.openSync(path, flags, mode);
    },
  };
});

import { __resetQoderUsageCacheForTest, readQoderUsage } from '../src/services/qoder-usage.js';

const roots: string[] = [];

afterEach(() => {
  fsRace.beforeLeafOpen = undefined;
  __resetQoderUsageCacheForTest();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('qoder-usage: protected-parent open race', () => {
  it.skipIf(process.platform === 'win32')(
    'never reads through a project symlink installed by another process at leaf open',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-open-race-'));
      roots.push(root);
      const project = join(root, 'config', 'projects', 'project');
      const parked = join(root, 'parked-project');
      const outside = join(root, 'outside');
      mkdirSync(project, { recursive: true });
      mkdirSync(outside);
      const event = (credits: number) => JSON.stringify({
        type: 'assistant',
        message: { id: 'm', model: 'hosted', usage: { credits } },
      }) + '\n';
      writeFileSync(join(project, 'sess.jsonl'), event(0.11));
      writeFileSync(join(outside, 'sess.jsonl'), event(9.99));

      let swapped = false;
      fsRace.beforeLeafOpen = () => {
        // A separate process performs the swap at the exact check→open boundary.
        // No shell string contains a path: all three values are positional args.
        execFileSync('sh', [
          '-c',
          'mv "$1" "$2" && ln -s "$3" "$1"',
          'qoder-controlled-race',
          project,
          parked,
          outside,
        ], { timeout: 5_000 });
        swapped = true;
      };

      const snap = readQoderUsage(join(project, 'sess.jsonl'), true);
      expect(swapped).toBe(true);
      expect(lstatSync(project).isSymbolicLink()).toBe(true);
      expect(snap?.credits).not.toBe(9.99);
      // Linux must retain the originally pinned directory and read its real
      // file. Darwin may instead fail closed when O_NOFOLLOW_ANY sees the link.
      if (process.platform === 'linux') expect(snap?.credits).toBe(0.11);
      expect(snap === null || snap.credits === 0.11).toBe(true);
    },
  );
});
