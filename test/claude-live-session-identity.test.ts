/**
 * The conversation a re-attached Claude is running goes into its runtime
 * identity, and the session contract reuses the runtime a running turn was
 * submitted under only when that identity matches. So the answer must come from
 * the live process itself and be wrong never: a recycled pid's leftover record,
 * a record whose start time cannot be checked, or one that disagrees with the
 * conversation the process holds open must give no answer at all — the worker
 * then binds a new runtime, as it did before it read the record.
 *
 * The live process here is the test process itself: its pid, its start time
 * from /proc (or `ps` on macOS), and the files it holds open.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudePidStatePath, readClaudeLiveSessionId } from '../src/adapters/cli/claude-code.js';
import { __setDarwinLibprocProviderForTest, DARWIN_SZOMB } from '../src/utils/darwin-libproc.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';

const pid = process.pid;
const sid = randomUUID();
let root: string;
let dataDir: string;
const held: number[] = [];

/** What Claude itself writes as procStart for this process. */
const recordedStart = () => process.platform === 'darwin'
  ? execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' } }).trim()
  : readProcessStartIdentity(pid);
const writeRecord = (fields: Record<string, unknown>) => {
  const path = claudePidStatePath(pid, dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ pid, sessionId: sid, cwd: root, kind: 'interactive', procStart: recordedStart(), ...fields }));
};
/** Hold a session's tasks lock open, the way Claude does for its active one. */
const holdTasksLock = (session: string) => {
  const dir = join(dataDir, 'tasks', session);
  mkdirSync(dir, { recursive: true });
  held.push(openSync(join(dir, '.lock'), 'a'));
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'claude-live-session-'));
  dataDir = join(root, 'config');
});
afterEach(() => {
  for (const fd of held.splice(0)) closeSync(fd);
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('the conversation a live Claude declares for its runtime identity', () => {
  it('is the one its own record names, when the record carries this process\'s start time', () => {
    writeRecord({});
    expect(readClaudeLiveSessionId(pid, dataDir)).toBe(sid);
    holdTasksLock(sid);
    expect(readClaudeLiveSessionId(pid, dataDir)).toBe(sid);
  });

  it.each([
    ['another process\'s start time (a recycled pid\'s leftover)', { procStart: '1' }],
    ['no start time to check', { procStart: undefined }],
    ['another pid', { pid: pid + 1 }],
    ['no session id', { sessionId: 'not-a-session' }],
  ])('is unknown for a record with %s', (_case, fields) => {
    writeRecord(fields);
    expect(readClaudeLiveSessionId(pid, dataDir)).toBeUndefined();
  });

  it.runIf(process.platform === 'darwin')('compares macOS start times in UTC, whatever zone the daemon runs in', () => {
    const zone = process.env.TZ;
    process.env.TZ = 'Asia/Shanghai';
    try {
      writeRecord({});
      expect(readClaudeLiveSessionId(pid, dataDir)).toBe(sid);
      writeRecord({ procStart: execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'Asia/Shanghai' } }).trim() });
      expect(readClaudeLiveSessionId(pid, dataDir)).toBeUndefined();
    } finally {
      if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    }
  });

  it('is unknown when there is no record', () => {
    expect(readClaudeLiveSessionId(pid, dataDir)).toBeUndefined();
  });

  it('is unknown for a record whose process is gone, so its start time cannot be checked', () => {
    // The kernel hands out pids below this, so this one is never live.
    const gone = process.platform === 'darwin' ? 99_999 + 1 : Number(readFileSync('/proc/sys/kernel/pid_max', 'utf8'));
    expect(readProcessStartIdentity(gone)).toBeUndefined();
    const path = claudePidStatePath(gone, dataDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ pid: gone, sessionId: sid, cwd: root, kind: 'interactive', procStart: '123' }));
    expect(readClaudeLiveSessionId(gone, dataDir)).toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux')('rejects a real zombie process with a matching birth time', async () => {
    const parent = spawn('sh', ['-c', 'sleep 0 & echo $!; exec sleep 30'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parentExited = new Promise<void>(resolve => parent.once('exit', () => resolve()));
    let zombiePid = 0;
    try {
      const output = await new Promise<string>((resolve, reject) => {
        let text = '';
        parent.stdout!.on('data', chunk => {
          text += chunk;
          if (text.trim()) resolve(text.trim());
        });
        parent.once('error', reject);
      });
      zombiePid = Number(output);
      expect(zombiePid).toBeGreaterThan(0);

      const deadline = Date.now() + 5_000;
      for (;;) {
        try {
          const stat = readFileSync(`/proc/${zombiePid}/stat`, 'utf8');
          if (stat.slice(stat.lastIndexOf(')') + 2).trimStart().startsWith('Z ')) break;
        } catch {
          // The child may exit between the pid report and the first stat read.
        }
        if (Date.now() >= deadline) throw new Error('child did not become a zombie');
        await new Promise(resolve => setTimeout(resolve, 20));
      }

      const procStart = readProcessStartIdentity(zombiePid);
      expect(procStart).toMatch(/^\d+$/);
      const path = claudePidStatePath(zombiePid, dataDir);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({
        pid: zombiePid,
        sessionId: sid,
        cwd: root,
        kind: 'interactive',
        procStart,
      }));
      expect(readClaudeLiveSessionId(zombiePid, dataDir)).toBeUndefined();
      // A non-root caller cannot read a zombie's fd table. Do not let that
      // later fail-closed path hide a broken /proc state check.
      expect(readClaudeLiveSessionId(zombiePid, dataDir, {
        listOpenFilePaths: () => [],
      })).toBeUndefined();
    } finally {
      parent.kill('SIGKILL');
      await parentExited;
    }
  });

  it('is unknown when the process holds another conversation open (a record that kept its spawn-time id)', () => {
    writeRecord({});
    holdTasksLock(randomUUID());
    expect(readClaudeLiveSessionId(pid, dataDir)).toBeUndefined();
  });
});

describe('readClaudeLiveSessionId platform provider corroboration', () => {
  const openPathsFor = (session: string, kind: 'tasks' | 'transcript') => kind === 'tasks'
    ? [join(dataDir, 'tasks', session, '.lock')]
    : [join(dataDir, 'projects', '-tmp-project', `${session}.jsonl`)];

  it.each(['tasks', 'transcript'] as const)('on macOS accepts a matching open %s and rejects a mismatching one', kind => {
    writeRecord({ procStart: 'start-token' });
    const base = {
      platform: 'darwin' as const,
      processState: () => 'live' as const,
      readStartToken: () => 'start-token',
    };
    expect(readClaudeLiveSessionId(pid, dataDir, {
      ...base,
      listOpenFilePaths: () => openPathsFor(sid, kind),
    })).toBe(sid);
    expect(readClaudeLiveSessionId(pid, dataDir, {
      ...base,
      listOpenFilePaths: () => openPathsFor(randomUUID(), kind),
    })).toBeUndefined();
  });

  it.each(['linux', 'darwin'] as const)('fails closed when the %s open-file probe is unavailable', platform => {
    writeRecord({ procStart: 'start-token' });
    expect(readClaudeLiveSessionId(pid, dataDir, {
      platform,
      processState: () => 'live',
      readStartToken: () => 'start-token',
      listOpenFilePaths: () => undefined,
    })).toBeUndefined();
  });

  it.each(['linux', 'darwin'] as const)('rejects a %s zombie even when start time and open files look valid', (platform) => {
    writeRecord({ procStart: 'start-token' });
    expect(readClaudeLiveSessionId(pid, dataDir, {
      platform,
      processState: () => 'zombie',
      readStartToken: () => 'start-token',
      listOpenFilePaths: () => openPathsFor(sid, 'tasks'),
    })).toBeUndefined();
  });

  it.each(['linux', 'darwin'] as const)('rejects a %s exited or unreadable process', (platform) => {
    writeRecord({ procStart: 'start-token' });
    expect(readClaudeLiveSessionId(pid, dataDir, {
      platform,
      processState: () => 'gone',
      readStartToken: () => 'start-token',
      listOpenFilePaths: () => [],
    })).toBeUndefined();
  });

  it('fails closed for a Darwin zombie reported by the libproc provider', () => {
    __setDarwinLibprocProviderForTest({
      readProcessBsdInfo: () => ({
        pid,
        ppid: 1,
        uid: 0,
        status: DARWIN_SZOMB,
        comm: 'claude',
        name: 'claude',
        startTvsec: 1n,
        startTvusec: 0n,
      }),
    } as any);
    try {
      writeRecord({ procStart: 'start-token' });
      expect(readClaudeLiveSessionId(pid, dataDir, {
        platform: 'darwin',
        readStartToken: () => 'start-token',
        listOpenFilePaths: () => [],
      })).toBeUndefined();
    } finally {
      __setDarwinLibprocProviderForTest(null);
    }
  });
});
