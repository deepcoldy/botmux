/** Sample a relative positive-integer weight. Invalid input must fail before routing a task. */
export function selectWeighted<T extends { weight?: number }>(entries: readonly T[], rng: () => number, source: string): T {
  let total = 0;
  for (const entry of entries) {
    const weight = entry.weight ?? 1;
    if (!Number.isSafeInteger(weight) || weight <= 0) throw new Error(`${source}: invalid weights`);
    total += weight;
  }
  if (!total || !Number.isSafeInteger(total)) throw new Error(`${source}: invalid weights`);
  const random = rng();
  if (!Number.isFinite(random) || random < 0 || random >= 1) throw new Error(`${source}: RNG must return a number in [0,1)`);
  let target = random * total;
  for (const entry of entries) {
    target -= entry.weight ?? 1;
    if (target < 0) return entry;
  }
  return entries[entries.length - 1]!;
}
