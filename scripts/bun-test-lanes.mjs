/**
 * Extra lanes for the Bun leg, open only while the machine has CPU to spare.
 *
 * The pool runs a fixed number of files at a time, because more of them on a busy
 * runner make real-process tests miss their deadlines. But the slowest files mostly
 * wait (a real worker sits out a quiet window, a fake CLI answers after a delay), so
 * a third of every shard's CPU went unused while each lane was held by a sleeping file.
 *
 * The controller watches the CPUs over a sliding window. Enough idle cores for a whole
 * window opens one more lane; none left closes one, which then finishes its file and
 * takes no other. Each change starts a new window, so the next decision already sees
 * the start-up it caused. On a saturated runner no extra lane opens and the pool is
 * exactly the fixed one.
 */
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** CPU indexes this process may run on (Linux affinity), or undefined for all of them. */
export function parseAllowedCpus(status) {
  const list = /^Cpus_allowed_list:\s*(\S+)/m.exec(status)?.[1];
  if (!list) return undefined;
  const allowed = new Set();
  for (const range of list.split(',')) {
    const [first, last = first] = range.split('-').map(Number);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return undefined;
    for (let cpu = first; cpu <= last; cpu += 1) allowed.add(cpu);
  }
  return allowed;
}

/**
 * Translate host-wide idle time into the CPUs available under a cgroup quota.
 *
 * A two-core container on an idle 64-core host still sees 62/64 idle CPUs when
 * its two cores are fully throttled. Subtract the idle time belonging to CPUs
 * outside the quota before calculating a share. `null` means unlimited;
 * `undefined` means the quota cannot be established and fails closed.
 */
export function constrainCpuTimes({ idle, total, cpus: visible }, quota) {
  if (quota === undefined || visible <= 0) return { idle: 0, total };
  if (quota === null || quota >= visible) return { idle, total };
  if (!Number.isFinite(quota) || quota <= 0) return { idle: 0, total };
  const constrainedTotal = total * quota / visible;
  // At most (visible - quota) cores' worth of idle time can be attributed to
  // capacity outside the quota. Clamp foreign/host load to zero usable idle.
  const constrainedIdle = Math.max(0, idle - (total - constrainedTotal));
  return { idle: Math.min(constrainedIdle, constrainedTotal), total: constrainedTotal };
}

/** Parse one quota/period pair: null is unlimited, undefined is malformed. */
function parseCpuQuota(quota, period) {
  const rawQuota = String(quota).trim();
  const rawPeriod = String(period).trim();
  if (rawQuota === 'max' || rawQuota === '-1') return null;
  const value = Number(rawQuota);
  const duration = Number(rawPeriod);
  if (!Number.isFinite(value) || !Number.isFinite(duration) || value <= 0 || duration <= 0) return undefined;
  return value / duration;
}

function cgroupAncestry(root, path) {
  const base = resolve(root);
  const parts = String(path).split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) throw new Error('invalid cgroup path');
  const result = [];
  let current = resolve(base, ...parts);
  for (;;) {
    result.push(current);
    if (current === base) return result;
    current = dirname(current);
  }
}

function readQuotaAncestry(root, path, readAt) {
  let effective = null;
  for (const directory of cgroupAncestry(root, path)) {
    const quota = readAt(directory);
    if (quota === undefined) return undefined;
    if (quota !== null && (effective === null || quota < effective)) effective = quota;
  }
  return effective;
}

/**
 * Read the tightest v1/v2 quota on the process's cgroup ancestry.
 * The reader is injectable so the kernel parser is tested with exact fixtures.
 */
export function readCgroupCpuQuota(cgroupText, read, root = '/sys/fs/cgroup') {
  const entries = String(cgroupText).split('\n').map(line => /^(\d+):([^:]*):(.*)$/.exec(line)).filter(Boolean);
  const v2 = entries.find(match => match[1] === '0' && match[2] === '');
  if (v2) {
    try {
      return readQuotaAncestry(root, v2[3], directory => {
        let limit;
        try {
          limit = read(join(directory, 'cpu.max'));
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
          // The kernel creates no cpu.max in the root cgroup, nor where the cpu
          // controller is off: such a level sets no limit. A directory that is not
          // there at all is a hidden level, and its limit stays unknown.
          read(join(directory, 'cgroup.controllers'));
          return null;
        }
        const fields = limit.trim().split(/\s+/);
        return fields.length === 2 ? parseCpuQuota(fields[0], fields[1]) : undefined;
      });
    } catch { return undefined; }
  }
  const v1 = entries.find(match => match[2].split(',').includes('cpu'));
  if (!v1) return undefined;
  // Both spellings occur in the wild; one is commonly a symlink to the other.
  for (const controller of ['cpu', 'cpu,cpuacct']) {
    try {
      return readQuotaAncestry(join(root, controller), v1[3], directory => {
        const quota = read(join(directory, 'cpu.cfs_quota_us'));
        const period = read(join(directory, 'cpu.cfs_period_us'));
        return parseCpuQuota(quota, period);
      });
    } catch { /* try the other conventional v1 mount */ }
  }
  return undefined;
}

function readCpuQuota() {
  return readCgroupCpuQuota(
    readFileSync('/proc/self/cgroup', 'utf8'),
    path => readFileSync(path, 'utf8'),
  );
}

/** Cumulative idle and total CPU time of the CPUs this process may use. */
function readCpuTimes() {
  let allowed;
  try { allowed = parseAllowedCpus(readFileSync('/proc/self/status', 'utf8')); } catch { /* not Linux */ }
  let idle = 0;
  let total = 0;
  let visible = 0;
  cpus().forEach(({ times }, index) => {
    if (allowed && !allowed.has(index)) return;
    visible += 1;
    idle += times.idle;
    for (const value of Object.values(times)) total += value;
  });
  let quota = null;
  if (process.platform === 'linux') {
    try { quota = readCpuQuota(); } catch { quota = undefined; }
  }
  return constrainCpuTimes({ idle, total, cpus: visible }, quota);
}

/**
 * How many CPUs this process can really use: its affinity, cut down to the cgroup quota.
 * An unknown quota (`undefined`) counts as none, so nothing that needs spare CPUs starts.
 */
export function usableCpuCount(visible, quota) {
  if (quota === undefined) return 0;
  return quota === null ? visible : Math.min(visible, quota);
}

/**
 * Extra lanes this machine may open at all.
 *
 * Idle time alone is not enough on a small runner. With extra lanes, 5 of 14 shards on
 * 8-CPU slots failed, in assorted files, against 1 of 114 with a fixed count; on 16-CPU
 * slots none of 26 did. Below the limit the pool is exactly the fixed one.
 */
export const MIN_CPUS_FOR_EXTRA_LANES = 12;
export function extraLanesFor(usableCpus, lanes) {
  return usableCpus >= MIN_CPUS_FOR_EXTRA_LANES ? lanes : 0;
}

/** {@link usableCpuCount} of the running process. */
export function readUsableCpuCount() {
  let visible = cpus().length;
  if (process.platform !== 'linux') return visible;
  try { visible = parseAllowedCpus(readFileSync('/proc/self/status', 'utf8'))?.size ?? visible; } catch { /* keep all */ }
  try { return usableCpuCount(visible, readCpuQuota()); } catch { return 0; }
}

const pause = ms => new Promise(done => { setTimeout(done, ms); });

/**
 * @param {{ extraLanes: number; openAt: number; closeAt: number; windowMs?: number; pollMs?: number; read?: () => { idle: number; total: number }; sleep?: (ms: number) => Promise<unknown> }} options
 *   `openAt` / `closeAt`: idle share (0..1) of the usable CPUs that opens / closes a lane.
 */
export function createLaneController({
  extraLanes, openAt, closeAt, windowMs = 3_000, pollMs = 500, read = readCpuTimes, sleep = pause,
}) {
  const polls = Math.max(1, Math.ceil(windowMs / pollMs));
  let open = 0;
  let peak = 0;
  let samples = [];
  let stopped = false;

  const observe = () => {
    samples.push(read());
    if (samples.length <= polls) return;
    const first = samples.shift();
    const last = samples.at(-1);
    const elapsed = last.total - first.total;
    if (elapsed <= 0) return;
    const idle = (last.idle - first.idle) / elapsed;
    if (idle >= openAt && open < extraLanes) open += 1;
    else if (idle < closeAt && open > 0) open -= 1;
    else return;
    peak = Math.max(peak, open);
    samples = [last];
  };

  return {
    get open() { return open; },
    /** The most lanes that were open at once. */
    get peak() { return peak; },
    /** Watch the CPUs for as long as `wanted()` says there is something left to start. */
    async watch(wanted) {
      if (extraLanes < 1) return;
      while (!stopped && wanted()) {
        observe();
        await sleep(pollMs);
      }
    },
    /** True as soon as extra lane number `lane` may take a file, false when stopped or nothing is left. */
    async admit(lane, wanted) {
      while (!stopped && wanted()) {
        if (lane < open) return true;
        await sleep(pollMs);
      }
      return false;
    },
    /** Stop watching and release every blocked admission; safe to call more than once. */
    stop() { stopped = true; },
  };
}
