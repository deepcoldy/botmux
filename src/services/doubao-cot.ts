import {
  AtomcodeCotCollector,
  batchAtomcodeCotEntries,
  normalizeAtomcodeCotMarker,
  type AtomcodeCotMarker,
} from './atomcode-cot.js';

export type DoubaoCotMarker = AtomcodeCotMarker;
export const batchDoubaoCotEntries = batchAtomcodeCotEntries;

/** Doubao speaks the same ACP v1 thought/tool/plan update shapes as AtomCode.
 * Unlike OnlyLoops, Doubao's agent_thought_chunk is explicitly requested as
 * user-visible reasoning progress, so no additional visibility annotation is
 * required. Final assistant text remains protected by the collector's flush. */
export class DoubaoCotCollector extends AtomcodeCotCollector {}

/** Validate an OSC `cot` control marker emitted by `doubao-runner`. */
export function normalizeDoubaoCotMarker(cliId: string | undefined, payload: unknown): DoubaoCotMarker | undefined {
  if (cliId !== 'doubao') return undefined;
  return normalizeAtomcodeCotMarker('atomcode', payload);
}
