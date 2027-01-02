import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import type { HostReading, MemoryPsi } from './host-overload-alert.js';
import { hostCpuTicks, parseVmStat } from './resource-monitor/darwin.js';
import { parseMeminfo, parseSystemCpuTimes } from './resource-monitor/procfs.js';

export interface OverloadHostReadingDeps {
  platform?: NodeJS.Platform;
  totalmem?: () => number;
  freemem?: () => number;
  loadavg?: () => number[];
  readMeminfo?: () => string;
  readVmStat?: () => string;
  includeMemoryPsi?: boolean;
  readMemoryPressure?: () => string;
}

function readMemoryPsi(read: () => string): MemoryPsi | undefined {
  let raw: string;
  try {
    raw = read();
  } catch {
    // PSI is optional on Linux. Keep the memory-usage check if unavailable.
    return undefined;
  }
  const avg60 = new Map<string, number>();
  for (const line of raw.split('\n')) {
    const match = /^(some|full)[ \t]+(?:[^\s]+[ \t]+)*avg60=(\d+(?:\.\d+)?)(?:[ \t]|$)/.exec(line);
    if (match) avg60.set(match[1], Number(match[2]));
  }
  const someAvg60 = avg60.get('some');
  const fullAvg60 = avg60.get('full');
  if (someAvg60 === undefined || fullAvg60 === undefined || someAvg60 > 100 || fullAvg60 > 100) {
    return undefined;
  }
  return { someAvg60, fullAvg60 };
}

interface CpuTicks { total: number; idle: number }

function readHostCpuTicks(): CpuTicks {
  // os.cpus() drops iowait, which must count as idle here: a host stuck on IO
  // has to read as "CPU not busy", or the card blames the wrong resource.
  return process.platform === 'linux'
    ? parseSystemCpuTimes(readFileSync('/proc/stat', 'utf8'))
    : hostCpuTicks(cpus());
}

/**
 * Host CPU utilization (0..100) over the time since the previous call. The first
 * call, a failed read and a zero-length window return undefined: callers leave
 * the number out instead of showing a made-up 0%.
 */
export function createHostCpuSampler(read: () => CpuTicks = readHostCpuTicks): () => number | undefined {
  let previous: CpuTicks | undefined;
  return () => {
    const before = previous;
    try { previous = read(); } catch { previous = undefined; }
    if (!before || !previous) return undefined;
    const total = previous.total - before.total;
    const idle = Math.max(0, previous.idle - before.idle);
    return total > 0 ? Math.max(0, Math.min(100, ((total - idle) / total) * 100)) : undefined;
  };
}

/** Cheap host counters only: reuse the dashboard's available-memory parsers,
 * without its process sweep. A failed native read throws so the caller keeps
 * its previous overload state; substituting os.freemem() for one tick would
 * change the metric and manufacture an alert or recovery. */
export function readOverloadHostReading(deps: OverloadHostReadingDeps = {}): HostReading {
  const [load1, , load15] = (deps.loadavg ?? loadavg)();
  const reading: HostReading = {
    load1,
    load15: load15 ?? 0,
    memTotalBytes: (deps.totalmem ?? totalmem)(),
    memFreeBytes: (deps.freemem ?? freemem)(),
  };
  const hostPlatform = deps.platform ?? process.platform;
  if (hostPlatform === 'linux') {
    const raw = (deps.readMeminfo ?? (() => readFileSync('/proc/meminfo', 'utf8')))();
    // Old kernels without MemAvailable use the same MemFree fallback as the
    // dashboard; missing/malformed counters are not a valid zero reading.
    const lines = raw.split('\n');
    const counter = lines.find(line => line.startsWith('MemAvailable:'))
      ?? lines.find(line => line.startsWith('MemFree:'));
    if (!counter || !/^(?:MemAvailable|MemFree):[\t ]+\d+[\t ]+kB$/.test(counter)) {
      throw new Error('Host memory sample has no available-memory counter');
    }
    const mem = parseMeminfo(raw);
    reading.memTotalBytes = mem.memTotalBytes;
    reading.memAvailableBytes = mem.memAvailableBytes;
    if (deps.includeMemoryPsi) {
      reading.memoryPsi = readMemoryPsi(deps.readMemoryPressure ?? (() => readFileSync('/proc/pressure/memory', 'utf8')));
    }
  } else if (hostPlatform === 'darwin') {
    const raw = (deps.readVmStat ?? (() => execFileSync('/usr/bin/vm_stat', {
      encoding: 'utf8', timeout: 500, maxBuffer: 64 * 1024,
    })))();
    const mem = parseVmStat(raw, reading.memTotalBytes);
    if (!mem) throw new Error('Host memory sample has invalid vm_stat counters');
    reading.memAvailableBytes = mem.memAvailableBytes;
  }
  const available = reading.memAvailableBytes ?? reading.memFreeBytes;
  if (!Number.isFinite(reading.memTotalBytes) || reading.memTotalBytes <= 0
    || !Number.isFinite(available) || available < 0 || available > reading.memTotalBytes) {
    throw new Error('Host memory sample is outside physical-memory bounds');
  }
  return reading;
}
