import type { Cron } from 'croner';

/** Replay Croner's first planned occurrence across a clock change. Search
 * the preceding day for the last second before the offset changed (at most
 * 17 bisections), irrespective of cron frequency or the size of the gap. */
function firstCronAcrossClockChange(job: Cron, at: number): Date | null {
  const format = new Intl.DateTimeFormat('en', { timeZone: job.options.timezone, timeZoneName: 'longOffset' });
  const offset = (sec: number) => format.formatToParts(sec * 1000).find(p => p.type === 'timeZoneName')?.value;
  let after = Math.floor(at / 1000);
  let before = after - 24 * 60 * 60;
  const previous = offset(before);
  if (previous === offset(after)) return null;
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (offset(middle) === previous) before = middle;
    else after = middle;
  }
  return job.nextRun(new Date(before * 1000));
}

/** In a repeated hour Croner can return the first pass's UTC instant.
 * Continue from the last wall time reached before the clock rolled back. */
export function nextCronAfter(job: Cron, now: number): Date | null {
  const next = job.nextRun(new Date(now));
  if (!next || next.getTime() > now) return next;
  const resumed = firstCronAcrossClockChange(job, now);
  return resumed && resumed.getTime() > now ? resumed : null;
}
