import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  __setDarwinLibprocProviderForTest,
  __setForceNodeBunBridgeForTest,
  darwinReadLiveProcessBsdInfo,
  darwinRunPeerSocketScanPass,
  NODE_BUN_BRIDGE_SCRIPT,
  type DarwinPeerScanBatchTarget,
} from '../src/utils/darwin-libproc.js';

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const originalBunBin = process.env.BUN_BIN;
const cleanupDirs: string[] = [];

function setPlatformForTest(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
    enumerable: originalPlatformDescriptor.enumerable,
    writable: originalPlatformDescriptor.writable,
  });
}

function createFakeBridge(): { bin: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-fake-bridge-'));
  cleanupDirs.push(dir);
  const bin = join(dir, 'fake-bun.js');
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const source = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const op = args.at(-2);
const pid = Number(args.at(-1));
fs.appendFileSync(${JSON.stringify(log)}, op + '\\n');
if (op === 'bsd') {
  console.log(JSON.stringify({
    pid, ppid: 100, uid: 501, status: 2, comm: 'node', name: 'node',
    startTvsec: String(1700000000n + BigInt(pid)), startTvusec: '123456',
  }));
} else if (op === 'scan-peers') {
  const tuples = JSON.parse(args.at(-1));
  console.log(JSON.stringify(tuples.map(() => ({
    pcbs: ['43962'],
    holders: [{ pid: 301, pcb: '43962', shared: false, procStart: '1700000301.123456' }],
  }))));
} else {
  console.log('null');
}
`;
  writeFileSync(bin, source, { mode: 0o755 });
  chmodSync(bin, 0o755);
  return { bin, log };
}

function callLog(path: string): string[] {
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean);
}

function makeTarget(): DarwinPeerScanBatchTarget {
  return { clientPort: 51_001, serverPort: 7_956, pcbs: new Set(), holdersByPid: new Map() };
}

afterEach(() => {
  __setDarwinLibprocProviderForTest(null);
  __setForceNodeBunBridgeForTest(false);
  Object.defineProperty(process, 'platform', originalPlatformDescriptor);
  if (originalBunBin === undefined) delete process.env.BUN_BIN;
  else process.env.BUN_BIN = originalBunBin;
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'darwin' || process.platform === 'win32')('cache-only Darwin Node bridge behavior', () => {
  it('attempts the bridge even when libSystem has no filesystem copy', () => {
    const bridge = createFakeBridge();
    setPlatformForTest('darwin');
    __setDarwinLibprocProviderForTest(null);
    __setForceNodeBunBridgeForTest(true);
    process.env.BUN_BIN = bridge.bin;

    // This host has no /usr/lib/libSystem.B.dylib. The old existsSync gate
    // returned before executing the fake bridge; dyld itself is mocked away.
    expect(darwinReadLiveProcessBsdInfo(301)).toMatchObject({
      pid: 301,
      ppid: 100,
      startTvsec: 1_700_000_301n,
      startTvusec: 123_456n,
    });
    expect(callLog(bridge.log)).toEqual(['bsd']);
  });

  it('uses holder birth tokens returned by the async scan without another bridge call', async () => {
    const bridge = createFakeBridge();
    setPlatformForTest('darwin');
    __setDarwinLibprocProviderForTest(null);
    __setForceNodeBunBridgeForTest(true);
    process.env.BUN_BIN = bridge.bin;
    const target = makeTarget();

    await expect(darwinRunPeerSocketScanPass([target], {
      sliceMs: 0,
      budgetMs: 5_000,
      yieldToEventLoop: () => new Promise(resolve => setImmediate(resolve)),
    })).resolves.toBe('completed');
    expect(target.holdersByPid.get(301)).toMatchObject({
      procStart: '1700000301.123456',
      shared: false,
    });
    expect(callLog(bridge.log)).toEqual(['scan-peers']);
  });
});

function executeEmbeddedBridgeAtFdLimit(options: {
  shortFinalRead: boolean;
  estimated?: number;
  changeRecheck?: boolean;
}): {
  logs: string[];
  thrown: unknown;
} {
  const { shortFinalRead, estimated = 4 * 1024 * 1024 - 256, changeRecheck = false } = options;
  const logs: string[] = [];
  const htons = (port: number) => ((port & 0xff) << 8) | ((port >>> 8) & 0xff);
  let socketReads = 0;
  const symbols = {
    proc_listpids: (_type: number, _typeinfo: number, buffer: Uint8Array | null, _size: number) => {
      if (!buffer) return 4;
      new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).setInt32(0, 301, true);
      return 4;
    },
    proc_pidinfo: (_pid: number, flavor: number, _arg: bigint, buffer: Uint8Array | null, _size: number) => {
      if (flavor === 3) {
        if (!buffer) return 136;
        const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        view.setUint32(4, 2, true);
        view.setUint32(16, 100, true);
        view.setUint32(20, 501, true);
        view.setBigUint64(120, 1_700_000_301n, true);
        view.setBigUint64(128, 123_456n, true);
        return 136;
      }
      if (!buffer) return estimated;
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      view.setInt32(0, 4, true);
      view.setUint32(4, 2, true);
      if (shortFinalRead && buffer.byteLength === 8 * 1024 * 1024) return buffer.byteLength - 8;
      return buffer.byteLength;
    },
    proc_pidfdinfo: (_pid: number, _fd: number, _flavor: number, buffer: Uint8Array, _size: number) => {
      socketReads++;
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      view.setBigUint64(168, changeRecheck && socketReads === 2 ? 0xabcdn : 0xabban, true);
      view.setInt32(256, 2, true);
      view.setInt32(264, htons(7_956), true);
      view.setInt32(268, htons(51_001), true);
      view.setInt32(344, 4, true);
      return 792;
    },
    proc_pidpath: () => 0,
    sysctl: () => -1,
  };
  const source = NODE_BUN_BRIDGE_SCRIPT.replace("import { dlopen, ptr } from 'bun:ffi';", '');
  expect(source).not.toContain("import { dlopen, ptr }");
  const fakeProcess = {
    argv: ['node', 'scan-peers', JSON.stringify([{ clientPort: 51_001, serverPort: 7_956 }])],
    exit: (code: number) => { throw { exitCode: code }; },
  };
  let thrown: unknown;
  try {
    new Function('dlopen', 'ptr', 'process', 'console', 'Buffer', source)(
      () => ({ symbols }),
      (buffer: unknown) => buffer,
      fakeProcess,
      { log: (line: unknown) => logs.push(String(line)) },
      Buffer,
    );
  } catch (error) {
    thrown = error;
  }
  return { logs, thrown };
}

describe('embedded Node bridge maximum FD buffer boundary', () => {
  it('fails the scan when the maximum-sized table is still full', () => {
    const result = executeEmbeddedBridgeAtFdLimit({ shortFinalRead: false });
    expect(result.thrown).toEqual({ exitCode: 0 });
    expect(result.logs).toEqual(['null']);
  });

  it('parses a short final read and carries the holder microsecond birth token', () => {
    const result = executeEmbeddedBridgeAtFdLimit({ shortFinalRead: true });
    expect(result.thrown).toBeUndefined();
    expect(result.logs).toHaveLength(1);
    const rows = JSON.parse(result.logs[0]);
    expect(rows[0].pcbs).toEqual(['43962']);
    expect(rows[0].holders).toEqual([{
      pid: 301,
      pcb: '43962',
      shared: false,
      procStart: '1700000301.123456',
    }]);
  });

  it.each([3 * 1024 * 1024, 8 * 1024 * 1024 + 123])(
    'clamps non-power-of-two and over-limit estimates before rejecting a full table (estimate=%d)',
    (estimated) => {
      const result = executeEmbeddedBridgeAtFdLimit({ shortFinalRead: false, estimated });
      expect(result.thrown).toEqual({ exitCode: 0 });
      expect(result.logs).toEqual(['null']);
    },
  );

  it('rejects a socket whose connection fields change on the bracketed second read', () => {
    const result = executeEmbeddedBridgeAtFdLimit({ shortFinalRead: true, changeRecheck: true });
    expect(result.thrown).toEqual({ exitCode: 0 });
    expect(result.logs).toEqual(['null']);
  });
});
