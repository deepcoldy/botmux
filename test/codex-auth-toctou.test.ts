import './helpers/require-fenced-data-dir.js';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The copy routine reads auth.json with an fstat before and after the read.
// Model a metadata change landing in that window deterministically (a real
// hardlink()/chmod() race would be timing-dependent); only fstatSync is
// replaced, every other fs export stays real.
const fstatMock = vi.hoisted(() => vi.fn());

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  fstatMock.mockImplementation((...args: Parameters<typeof actual.fstatSync>) => actual.fstatSync(...args));
  return { ...actual, fstatSync: fstatMock };
});

const { isolatedCodexTitleEnv } = await import('../src/services/codex-app-threads.js');
const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

const tempDirs: string[] = [];
afterEach(() => {
  fstatMock.mockReset();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): { src: string; scratch: string } {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-auth-toctou-'));
  tempDirs.push(dir);
  const src = join(dir, 'src');
  const scratch = join(dir, 'scratch');
  mkdirSync(src, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(src, 'auth.json'), '{"token":"ok"}');
  return { src, scratch };
}

describe('isolatedCodexTitleEnv auth.json read-window metadata recheck', () => {
  it('rejects a hardlink added between the pre-read and post-read fstat', () => {
    const { src, scratch } = setup();
    let calls = 0;
    fstatMock.mockImplementation((fd: number) => {
      const stat = actualFs.fstatSync(fd);
      calls += 1;
      // link() during the read leaves inode/size/mtime untouched but raises nlink.
      return calls === 2 ? { ...stat, nlink: stat.nlink + 1 } : stat;
    });

    const res = isolatedCodexTitleEnv({ CODEX_HOME: src }, scratch);

    expect(res).toEqual({ failed: 'config_changed' });
    expect(existsSync(join(scratch, 'codex-home', 'auth.json'))).toBe(false);
  });

  it('rejects a ctime change between the pre-read and post-read fstat', () => {
    const { src, scratch } = setup();
    let calls = 0;
    fstatMock.mockImplementation((fd: number) => {
      const stat = actualFs.fstatSync(fd);
      calls += 1;
      return calls === 2 ? { ...stat, ctimeMs: stat.ctimeMs + 1 } : stat;
    });

    const res = isolatedCodexTitleEnv({ CODEX_HOME: src }, scratch);

    expect(res).toEqual({ failed: 'config_changed' });
    expect(existsSync(join(scratch, 'codex-home', 'auth.json'))).toBe(false);
  });
});
