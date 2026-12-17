/**
 * The socket-owner scan behind every execution-identity request must not hold
 * the daemon's event loop: on a busy host it walks ~100k fds. These run it
 * against a large synthetic procfs.
 *
 * Run:  npx vitest run --project unit test/current-actor-peer-scan.test.ts
 */
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { resolveLoopbackPeerProcesses } from '../src/core/current-actor-attestation.js';
import {
  LINUX_PEER_SCAN_SHARED_SLOTS,
  linuxPeerScanWorker,
  type LinuxPeerScanWorkerMessage,
} from '../src/core/loopback-peer-scan-worker.js';
import { procStatStartTimeDigits } from '../src/utils/proc-stat.js';
import { logger } from '../src/utils/logger.js';

const SERVER_PORT = 7_951;
const PIDS = 400;
const FDS_PER_PID = 25;

function procStat(pid: number, ppid: number, start: string): string {
  const tail = ['S', String(ppid), '1', '1', '0', '-1', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', start];
  return `${pid} (proc ${pid}) ${tail.join(' ')}\n`;
}

const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
let procRoot: string;
const tcpRows: string[] = [];

/** Register an ESTABLISHED client→daemon row and return its client port. */
function connection(clientPort: number, inode: number): void {
  tcpRows.push(`${tcpRows.length}: 0100007F:${hex(clientPort)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 ${inode}`);
  writeFileSync(join(procRoot, 'net', 'tcp'), [
    'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
    ...tcpRows,
  ].join('\n'));
}

function holdSocket(pid: number, fd: number, inode: number): void {
  symlinkSync(`socket:[${inode}]`, join(procRoot, String(pid), 'fd', String(fd)));
}

beforeAll(() => {
  procRoot = mkdtempSync(join(tmpdir(), 'peer-scan-'));
  mkdirSync(join(procRoot, 'net'), { recursive: true });
  writeFileSync(join(procRoot, 'net', 'tcp6'), '');
  // A crowded host: every process holds many unrelated fds.
  for (let pid = 1_000; pid < 1_000 + PIDS; pid++) {
    const dir = join(procRoot, String(pid));
    mkdirSync(join(dir, 'fd'), { recursive: true });
    writeFileSync(join(dir, 'stat'), procStat(pid, 1, String(pid * 10)));
    for (let fd = 0; fd < FDS_PER_PID; fd++) {
      symlinkSync(fd % 3 === 0 ? `socket:[${pid * 100 + fd}]` : `/dev/pts/${fd}`, join(dir, 'fd', String(fd)));
    }
  }
  connection(50_001, 9_000_001);
  holdSocket(1_200, 100, 9_000_001);
});
afterAll(() => rmSync(procRoot, { recursive: true, force: true }));

const resolve = (clientPort: number, scanTuning: Parameters<typeof resolveLoopbackPeerProcesses>[0]['scanTuning'] = {}) =>
  resolveLoopbackPeerProcesses({ remoteAddress: '127.0.0.1', remotePort: clientPort, localPort: SERVER_PORT, procRoot, scanTuning });

describe('socket owner scan', () => {
  it('lets other work run while it walks a crowded procfs, and still finds the owner', async () => {
    // Stand-in for a health check / timer / outbound I/O callback queued while
    // the scan runs: it must get turns before the scan finishes.
    let otherTurns = 0;
    let stop = false;
    const other = () => { if (stop) return; otherTurns++; setImmediate(other); };
    setImmediate(other);
    const result = await resolve(50_001, { sliceMs: 0 });
    const turnsBeforeResult = otherTurns;
    stop = true;
    expect(result).toEqual({ ok: true, peer: { pid: 1_200, procStart: '12000' } });
    // One turn per process when every slice is exhausted immediately.
    expect(turnsBeforeResult).toBeGreaterThan(PIDS / 2);
  });

  it('refuses a socket held by two processes (inherited or passed fd)', async () => {
    connection(50_002, 9_000_002);
    holdSocket(1_010, 101, 9_000_002);
    holdSocket(1_390, 101, 9_000_002);
    expect(await resolve(50_002)).toEqual({ ok: false, reason: 'peer_unresolved' });
  });

  it('fails closed when the scan runs past its budget', async () => {
    expect(await resolve(50_001, { sliceMs: 0, budgetMs: 0 })).toEqual({ ok: false, reason: 'peer_unresolved' });
  });

  it('refuses multiple socket inodes before starting a holder scan', async () => {
    connection(50_090, 9_000_090);
    connection(50_090, 9_001_090);
    const details: string[] = [];
    expect(await resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1', remotePort: 50_090, localPort: SERVER_PORT, procRoot,
      onRefusal: detail => details.push(detail),
    })).toEqual({ ok: false, reason: 'peer_unresolved' });
    expect(details).toEqual(['ambiguous_socket_inodes(2)']);
  });

  it('fails closed when the sole holder start identity is unreadable', async () => {
    connection(50_091, 9_000_091);
    holdSocket(1_040, 130, 9_000_091);
    const statPath = join(procRoot, '1040', 'stat');
    const original = readFileSync(statPath, 'utf8');
    rmSync(statPath);
    const details: string[] = [];
    try {
      expect(await resolveLoopbackPeerProcesses({
        remoteAddress: '127.0.0.1', remotePort: 50_091, localPort: SERVER_PORT, procRoot,
        onRefusal: detail => details.push(detail),
      })).toEqual({ ok: false, reason: 'peer_unresolved' });
      expect(details).toEqual(['holder_proc_start_unreadable(pid=1040)']);
    } finally {
      writeFileSync(statPath, original);
    }
  });

  it('keeps the legacy PID <= 1 refusal in both scan backends', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'peer-scan-pid-one-'));
    try {
      mkdirSync(join(isolated, '1', 'fd'), { recursive: true });
      mkdirSync(join(isolated, 'net'), { recursive: true });
      writeFileSync(join(isolated, '1', 'stat'), procStat(1, 0, '10'));
      symlinkSync('socket:[9900092]', join(isolated, '1', 'fd', '3'));
      writeFileSync(join(isolated, 'net', 'tcp'), [
        'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
        `0: 0100007F:${hex(51_092)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 9900092`,
      ].join('\n'));
      writeFileSync(join(isolated, 'net', 'tcp6'), '');
      for (const backend of [undefined, 'inline'] as const) {
        const details: string[] = [];
        expect(await resolveLoopbackPeerProcesses({
          remoteAddress: '127.0.0.1', remotePort: 51_092, localPort: SERVER_PORT, procRoot: isolated,
          scanTuning: backend ? { backend } : {},
          onRefusal: detail => details.push(detail),
        })).toEqual({ ok: false, reason: 'peer_unresolved' });
        expect(details).toEqual(['holder_proc_start_unreadable(pid=1)']);
      }
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  it('keeps the inline fallback full-host and fail-closed', async () => {
    expect(await resolve(50_001, { backend: 'inline' })).toEqual({
      ok: true, peer: { pid: 1_200, procStart: '12000' },
    });
    expect(await resolve(50_002, { backend: 'inline' })).toEqual({ ok: false, reason: 'peer_unresolved' });
    expect(await resolve(50_001, { backend: 'inline', sliceMs: 0, budgetMs: 0 })).toEqual({
      ok: false, reason: 'peer_unresolved',
    });
  });

  it('accepts an in-budget worker result whose message queued past the parent deadline', async () => {
    // A real worker finishes well inside 500ms; the test-only delivery delay
    // puts its result deterministically behind the 500ms watchdog, independent
    // of whether the host runtime schedules timers or port messages first.
    expect(await resolve(50_001, { budgetMs: 500, resultDelayMs: 600 })).toEqual({
      ok: true, peer: { pid: 1_200, procStart: '12000' },
    });
  });

  it('separates inline event-loop yield waiting from actual scan work', async () => {
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      setImmediate(() => {
        const until = Date.now() + 50;
        while (Date.now() < until) { /* one congested callback */ }
      });
      expect(await resolve(50_001, { backend: 'inline', sliceMs: 0, budgetMs: 20 })).toEqual({
        ok: false, reason: 'peer_unresolved',
      });
      const call = warning.mock.calls.find(([message]) => message.includes('socket owner scan exceeded 20ms'));
      const diagnostics = call?.[1] as Record<string, number | string>;
      expect(diagnostics).toMatchObject({ backend: 'inline', totalPids: PIDS, queuedJobs: 1 });
      expect(diagnostics.yields).toBeGreaterThan(0);
      expect(diagnostics.yieldWaitMs).toBeGreaterThanOrEqual(20);
      expect(diagnostics.elapsedMs).toBeGreaterThanOrEqual(diagnostics.yieldWaitMs as number);
    } finally {
      warning.mockRestore();
    }
  });

  it('reports proc_scan_failed diagnostics when procfs disappears between the TCP and holder passes', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'peer-scan-vanish-'));
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const details: string[] = [];
    try {
      mkdirSync(join(isolated, 'net'), { recursive: true });
      writeFileSync(join(isolated, 'net', 'tcp6'), '');
      writeFileSync(join(isolated, 'net', 'tcp'), [
        'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
        `0: 0100007F:${hex(51_090)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 9990090`,
      ].join('\n'));
      expect(await resolveLoopbackPeerProcesses({
        remoteAddress: '127.0.0.1', remotePort: 51_090, localPort: SERVER_PORT, procRoot: isolated,
        scanTuning: { beforePass: () => rmSync(isolated, { recursive: true, force: true }) },
        onRefusal: detail => details.push(detail),
      })).toEqual({ ok: false, reason: 'peer_unresolved' });
      expect(details).toEqual(['proc_scan_failed']);
      const call = warning.mock.calls.find(([message]) => message.includes('scan failed while reading procfs'));
      const diagnostics = call?.[1] as Record<string, unknown>;
      expect(diagnostics).toMatchObject({
        backend: 'worker', totalPids: 0, scannedPids: 0, scannedFds: 0,
        fdAccessDenied: 0, queuedJobs: 1,
      });
      expect(JSON.stringify(call)).not.toContain(isolated);
    } finally {
      warning.mockRestore();
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  it('parses only TCP rows whose exact hexadecimal ports are candidates', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'peer-scan-tcp-filter-'));
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      mkdirSync(join(isolated, 'net'), { recursive: true });
      const unrelated = `0: 0100007F:${hex(40_000)} 0100007F:${hex(40_001)} 01 00000000:00000000 00:00000000 00000000 1000 0 8000000`;
      const target = `0: 0100007F:${hex(51_091)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 9990091`;
      writeFileSync(join(isolated, 'net', 'tcp'), ['header', ...Array(5_000).fill(unrelated), target].join('\n'));
      writeFileSync(join(isolated, 'net', 'tcp6'), '');
      expect(await resolveLoopbackPeerProcesses({
        remoteAddress: '127.0.0.1', remotePort: 51_091, localPort: SERVER_PORT, procRoot: isolated,
        scanTuning: { budgetMs: 0 },
      })).toEqual({ ok: false, reason: 'peer_unresolved' });
      const call = warning.mock.calls.find(([message]) => message.includes('socket owner scan exceeded 0ms'));
      expect((call?.[1] as Record<string, unknown>).tcpRowsParsed).toBe(1);
    } finally {
      warning.mockRestore();
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  it('concurrent requests each get their own owner', async () => {
    connection(50_003, 9_000_003);
    holdSocket(1_005, 102, 9_000_003);
    const [a, b] = await Promise.all([resolve(50_001, { sliceMs: 0 }), resolve(50_003, { sliceMs: 0 })]);
    expect(a).toEqual({ ok: true, peer: { pid: 1_200, procStart: '12000' } });
    expect(b).toEqual({ ok: true, peer: { pid: 1_005, procStart: '10050' } });
  });

  it('a request that arrives after the running pass swept its holder is resolved by a fresh pass', async () => {
    // Wait by observed process progress, not by a fixed number of turns: both
    // the worker and inline fallback report the number of pid dirs entered.
    // After six, the first process is provably behind the scan head.
    // invisible to the running pass and MUST be picked up by a second pass.
    const order = readdirSync(procRoot).filter(e => /^\d+$/.test(e)).map(Number);
    const behind = order[0];
    let scannedPids = 0;
    const running = resolve(50_001, { sliceMs: 0, onYield: progress => { scannedPids = progress?.scannedPids ?? 0; } });
    while (scannedPids < 6) await new Promise(r => setImmediate(r));
    connection(50_004, 9_000_004);
    holdSocket(behind, 103, 9_000_004);
    const late = resolve(50_004, { sliceMs: 0 });
    expect(await running).toEqual({ ok: true, peer: { pid: 1_200, procStart: '12000' } });
    expect(await late).toEqual({ ok: true, peer: { pid: behind, procStart: String(behind * 10) } });
  });

  it('refuses a late request whose socket has one holder behind the scan head and one ahead', async () => {
    // If a mid-scan request were squeezed into the running pass, the holder
    // that pass already swept would never be re-checked: a socket passed to or
    // inherited by that process would look uniquely owned by the second one.
    const order = readdirSync(procRoot).filter(e => /^\d+$/.test(e)).map(Number);
    const behind = order[0];
    const ahead = order[20];
    let scannedPids = 0;
    const running = resolve(50_001, { sliceMs: 0, onYield: progress => { scannedPids = progress?.scannedPids ?? 0; } });
    while (scannedPids < 6) await new Promise(r => setImmediate(r));
    connection(50_006, 9_000_006);
    holdSocket(behind, 107, 9_000_006);
    holdSocket(ahead, 107, 9_000_006);
    const late = resolve(50_006, { sliceMs: 0 });
    expect((await running).ok).toBe(true);
    expect(await late).toEqual({ ok: false, reason: 'peer_unresolved' });
  });

  it('accepts a single process that holds the socket through two duplicated fds', async () => {
    // dup()/dup2() of a socket fd is normal (two event loops, an inherited
    // stdio slot). Two fds in ONE process are still one holder; counting them
    // twice would reject an unambiguous peer.
    connection(50_007, 9_000_007);
    holdSocket(1_030, 108, 9_000_007);
    holdSocket(1_030, 109, 9_000_007);
    expect(await resolve(50_007)).toEqual({ ok: true, peer: { pid: 1_030, procStart: '10300' } });
  });

  it('pins the holder start time at the moment the fd is seen, not when the pass ends', async () => {
    // The pass spans many event-loop turns: a pid read only at the end could
    // already belong to a recycled process. Simulate PID reuse by rewriting
    // the holder's stat start time after the pass has swept it.
    const order = readdirSync(procRoot).filter(e => /^\d+$/.test(e)).map(Number);
    const holder = order[0];
    connection(50_008, 9_000_008);
    holdSocket(holder, 110, 9_000_008);
    const statPath = join(procRoot, String(holder), 'stat');
    const original = readFileSync(statPath, 'utf8');
    try {
      let scannedPids = 0;
      const promise = resolve(50_008, { sliceMs: 0, onYield: progress => { scannedPids = progress?.scannedPids ?? 0; } });
      while (scannedPids < 6) await new Promise(r => setImmediate(r));
      writeFileSync(statPath, original.replace(`${holder * 10}`, '999999'));
      expect(await promise).toEqual({ ok: true, peer: { pid: holder, procStart: String(holder * 10) } });
    } finally {
      writeFileSync(statPath, original);
    }
  });

  it('captures each coalesced socket identity at its own fd sighting during pid reuse', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'peer-scan-two-needle-reuse-'));
    let worker: Worker | undefined;
    try {
      mkdirSync(join(isolated, '1200', 'fd'), { recursive: true });
      const statPath = join(isolated, '1200', 'stat');
      writeFileSync(statPath, procStat(1_200, 1, '12000'));
      const needles = ['socket:[9800001]', 'socket:[9800002]'];
      symlinkSync(needles[0], join(isolated, '1200', 'fd', '3'));
      symlinkSync(needles[1], join(isolated, '1200', 'fd', '4'));
      const shared = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * LINUX_PEER_SCAN_SHARED_SLOTS));
      // Execute the REAL serialized worker, but instrument its builtin fs module
      // inside the test worker. The second distinct socket sighting simulates
      // pid reuse before that sighting's stat read. No production test hook or
      // dependency on fd-directory ordering is needed.
      const source = `
        const __name = (fn) => fn;
        const __realProcess = globalThis.process;
        const __testData = __realProcess.getBuiltinModule('node:worker_threads').workerData;
        const process = {
          getBuiltinModule(id) {
            const builtin = __realProcess.getBuiltinModule(id);
            if (id !== 'node:fs') return builtin;
            let sightings = 0;
            return {
              ...builtin,
              readlinkSync(path) {
                const link = builtin.readlinkSync(path);
                if (__testData.needles.includes(link)) {
                  sightings += 1;
                  if (sightings === 2) builtin.writeFileSync(__testData.statPath, __testData.rewrittenStat);
                }
                return link;
              },
            };
          },
        };
        (${linuxPeerScanWorker.toString()})()
      `;
      worker = new Worker(source, {
        eval: true,
        workerData: {
          procRoot: isolated,
          needles,
          budgetMs: 5_000,
          reportProgress: false,
          shared: shared.buffer,
          statPath,
          rewrittenStat: procStat(1_200, 1, '999999'),
        },
      });
      const message = await new Promise<LinuxPeerScanWorkerMessage>((resolveMessage, reject) => {
        const timeout = setTimeout(() => reject(new Error('two-needle worker timed out')), 10_000);
        worker!.once('error', error => { clearTimeout(timeout); reject(error); });
        worker!.on('message', (value: LinuxPeerScanWorkerMessage) => {
          if (value.type === 'result') { clearTimeout(timeout); resolveMessage(value); }
        });
      });
      if (message.type !== 'result') throw new Error('expected worker result');
      expect(message.result.outcome).toBe('completed');
      expect(message.result.holdersByNeedle[needles[0]]).toHaveLength(1);
      expect(message.result.holdersByNeedle[needles[1]]).toHaveLength(1);
      const starts = Object.values(message.result.holdersByNeedle).flat().map(holder =>
        procStatStartTimeDigits(holder.procStat ?? ''));
      // A per-PID stat cache returns 12000 twice and fails here. Whichever fd is
      // enumerated first keeps 12000; the second must observe the new identity.
      expect(starts.sort()).toEqual(['12000', '999999']);
    } finally {
      if (worker) await worker.terminate();
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  it('coalesces requests queued in the same tick into one host-wide pass', async () => {
    // Sharing one pass across queued requests is the mechanism that keeps a
    // burst of attestation calls from paying one full /proc walk each. Count
    // yields (check points): one request costs one pass; six requests queued
    // before the runner's first splice cost two passes (the first request
    // starts a pass immediately, the remaining five ride the next one), never
    // six. Wall-clock free.
    let singlePassYields = 0;
    await resolve(50_001, { sliceMs: 0, onYield: () => { singlePassYields++; } });
    let totalYields = 0;
    const tuning = { sliceMs: 0, onYield: () => { totalYields++; } };
    const pending: Array<Promise<unknown>> = [];
    for (let k = 0; k < 6; k++) {
      const clientPort = 50_010 + k;
      const inode = 9_000_010 + k;
      const pid = 1_300 + k;
      connection(clientPort, inode);
      holdSocket(pid, 120 + k, inode);
      pending.push(resolve(clientPort, tuning));
    }
    const results = await Promise.all(pending);
    expect(results.every(r => (r as { ok?: boolean }).ok)).toBe(true);
    // The first request starts a pass synchronously (1 pass); the other five
    // are queued before it resumes and ride the next pass (2 passes). Neither
    // one pass (late requests wrongly squeezed in) nor six (no sharing) is
    // acceptable; a few extra fds from earlier cases must not move the band.
    expect(totalYields).toBeGreaterThan(singlePassYields * 1.5);
    expect(totalYields).toBeLessThan(singlePassYields * 3);
  });

  it('reports specific peer_unresolved diagnostics via onRefusal without changing the return contract', async () => {
    // 1. 找不到对应 socket inode
    const missingDetails: string[] = [];
    expect(await resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1', remotePort: 59_999, localPort: SERVER_PORT, procRoot,
      onRefusal: detail => missingDetails.push(detail),
    })).toEqual({ ok: false, reason: 'peer_unresolved' });
    expect(missingDetails).toEqual(['socket_inode_not_found']);

    // 2. 多进程共享同一 socket（自建独立连接，不依赖前序用例）
    connection(50_099, 9_000_099);
    holdSocket(1_012, 121, 9_000_099);
    holdSocket(1_392, 121, 9_000_099);
    const multiDetails: string[] = [];
    expect(await resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1', remotePort: 50_099, localPort: SERVER_PORT, procRoot,
      onRefusal: detail => multiDetails.push(detail),
    })).toEqual({ ok: false, reason: 'peer_unresolved' });
    expect(multiDetails).toEqual(['multiple_socket_holders(2)']);

    // 3. 扫描超时
    const budgetDetails: string[] = [];
    expect(await resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1', remotePort: 50_001, localPort: SERVER_PORT, procRoot,
      scanTuning: { sliceMs: 0, budgetMs: 0 },
      onRefusal: detail => budgetDetails.push(detail),
    })).toEqual({ ok: false, reason: 'peer_unresolved' });
    expect(budgetDetails).toEqual(['scan_budget_exceeded']);

    // 4. 0 holder 且存在不可读的 /proc/<pid>/fd（模拟 setuid-root bwrap EACCES）
    const isolatedProc = mkdtempSync(join(tmpdir(), 'peer-scan-eacces-'));
    const blockedFdDir = join(isolatedProc, '2001', 'fd');
    try {
      mkdirSync(join(isolatedProc, 'net'), { recursive: true });
      writeFileSync(join(isolatedProc, 'net', 'tcp6'), '');
      writeFileSync(join(isolatedProc, 'net', 'tcp'), [
        'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
        `0: 0100007F:${hex(51_001)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 9900001`,
      ].join('\n'));
      mkdirSync(blockedFdDir, { recursive: true });
      writeFileSync(join(isolatedProc, '2001', 'stat'), procStat(2001, 1, '20010'));
      symlinkSync('socket:[9900001]', join(blockedFdDir, '3'));

      // 先测试普通 0 holder（无权限拒绝）
      writeFileSync(join(isolatedProc, 'net', 'tcp'), [
        'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
        `0: 0100007F:${hex(51_002)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 9900002`,
      ].join('\n'));
      const noHolderDetails: string[] = [];
      expect(await resolveLoopbackPeerProcesses({
        remoteAddress: '127.0.0.1', remotePort: 51_002, localPort: SERVER_PORT, procRoot: isolatedProc,
        onRefusal: detail => noHolderDetails.push(detail),
      })).toEqual({ ok: false, reason: 'peer_unresolved' });
      expect(noHolderDetails).toEqual(['no_socket_holder']);

      // 再测试 EACCES（root 用户 chmod 000 仍可读，因此仅在非 root 下断言 fd_eacces=1）
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        writeFileSync(join(isolatedProc, 'net', 'tcp'), [
          'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
          `0: 0100007F:${hex(51_001)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 9900001`,
        ].join('\n'));
        chmodSync(blockedFdDir, 0o000);
        const eaccesDetails: string[] = [];
        expect(await resolveLoopbackPeerProcesses({
          remoteAddress: '127.0.0.1', remotePort: 51_001, localPort: SERVER_PORT, procRoot: isolatedProc,
          onRefusal: detail => eaccesDetails.push(detail),
        })).toEqual({ ok: false, reason: 'peer_unresolved' });
        expect(eaccesDetails).toEqual(['no_socket_holder(fd_eacces=1)']);

        // 目录可读（0444 缺 x 位）时 readdirSync 成功但 readlinkSync 报 EACCES，也应按 PID 计入 fd_eacces=1
        chmodSync(blockedFdDir, 0o444);
        const readlinkDeniedDetails: string[] = [];
        expect(await resolveLoopbackPeerProcesses({
          remoteAddress: '127.0.0.1', remotePort: 51_001, localPort: SERVER_PORT, procRoot: isolatedProc,
          onRefusal: detail => readlinkDeniedDetails.push(detail),
        })).toEqual({ ok: false, reason: 'peer_unresolved' });
        expect(readlinkDeniedDetails).toEqual(['no_socket_holder(fd_eacces=1)']);
      }
    } finally {
      try { chmodSync(blockedFdDir, 0o755); } catch { /* ignore */ }
      rmSync(isolatedProc, { recursive: true, force: true });
    }
  });
});
