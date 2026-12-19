/** Test-only DSH ready-flush checkpoint protocol shared by worker and runner. */
export const DSH_TEST_READY_FLUSH_BARRIER_ENV = 'BOTMUX_TEST_READY_FLUSH_BARRIER';

const DSH_TEST_READY_FLUSH_BARRIER_PREFIX = 'BOTMUX_TEST_READY_FLUSH_BARRIER ';

export function dshTestReadyFlushBarrierContent(cliGeneration: number, episode: number): string {
  return `${DSH_TEST_READY_FLUSH_BARRIER_PREFIX}gen=${cliGeneration} episode=${episode}`;
}

/** Accept only the exact worker-emitted frame, never an arbitrary user prefix. */
export function parseDshTestReadyFlushBarrierContent(content: string): string | undefined {
  if (!content.startsWith(DSH_TEST_READY_FLUSH_BARRIER_PREFIX)) return undefined;
  const suffix = content.slice(DSH_TEST_READY_FLUSH_BARRIER_PREFIX.length);
  return /^gen=\d+ episode=\d+$/.test(suffix) ? content : undefined;
}
