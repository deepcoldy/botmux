import { expect } from 'vitest';

/** Vitest records every failing invariant; Bun has no expect.soft (verified on
 * 1.4.4), so use its real hard assertion. Never swallow a failure or invent
 * matcher results. A failed Bun test stops there; later steps are NOT_RUN on
 * that leg. The full Node/Vitest receipt executes the compound sequences. */
export function configExpect(actual: unknown, message?: string) {
  const soft = (expect as unknown as { soft?: typeof expect }).soft;
  return typeof soft === 'function' ? soft(actual, message) : expect(actual, message);
}
