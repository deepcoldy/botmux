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

/** Cumulative idle and total CPU time of the CPUs this process may use. */
function readCpuTimes() {
  let allowed;
  try { allowed = parseAllowedCpus(readFileSync('/proc/self/status', 'utf8')); } catch { /* not Linux */ }
  let idle = 0;
  let total = 0;
  cpus().forEach(({ times }, index) => {
    if (allowed && !allowed.has(index)) return;
    idle += times.idle;
    for (const value of Object.values(times)) total += value;
  });
  return { idle, total };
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
    samples = [last];
  };

  return {
    get open() { return open; },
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
