import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const childProcess = vi.hoisted(() => ({ execFileSync: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: childProcess.execFileSync,
}));

import { resolveSessionContext } from '../src/core/session-marker.js';
import { DARWIN_SZOMB, __setDarwinLibprocProviderForTest } from '../src/utils/darwin-libproc.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const birth = 'Mon Jan 05 10:11:12 2026';

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
  __setDarwinLibprocProviderForTest(null);
  childProcess.execFileSync.mockReset();
});

describe('Antigravity shared-server Darwin marker liveness', () => {
  it('rejects a zombie thin-client turn even when ps still returns its birth timestamp', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    // POSIX ps can report a zombie's original lstart. The marker scan must use
    // non-zombie BSD metadata rather than treating a matching timestamp as live.
    childProcess.execFileSync.mockReturnValue(`${birth}\n`);
    __setDarwinLibprocProviderForTest({
      readProcessBsdInfo: () => ({
        pid: 4242,
        ppid: 1,
        uid: 501,
        status: DARWIN_SZOMB,
        comm: 'agy',
        name: 'agy',
        startTvsec: 1_767_000_000n,
        startTvusec: 0n,
      }),
    } as any);
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-darwin-zombie-'));
    try {
      seedPersistedSessionRows(dir, 'cli_agy', { sid: {
        sessionId: 'sid',
        status: 'active',
        cliId: 'antigravity',
        cliSessionId: '278299f3-8715-4d67-b7e6-35d28d2f4f74',
        sharedServer: { transport: 'agy-connect', serverFile: '/tmp/server', home: '/tmp/home' },
      } });
      mkdirSync(join(dir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(join(dir, '.botmux-cli-pids', '4242'), JSON.stringify({
        sessionId: 'sid', turnId: 'om_zombie', procStart: birth,
      }));
      expect(resolveSessionContext(dir, undefined, 1, undefined, {
        ANTIGRAVITY_CONVERSATION_ID: '278299f3-8715-4d67-b7e6-35d28d2f4f74',
      })).toEqual({ sessionId: 'sid' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
