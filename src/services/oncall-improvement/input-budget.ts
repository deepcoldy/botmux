import type { Evidence } from './collector.js';

export const IMPROVEMENT_ANALYZER_INPUT_LIMIT = 160_000;
export const REVIEW_ENVELOPE_BYTES = Buffer.byteLength('{"targets":[],"evidence":[]}');

export function improvementEvidenceJson({ id, source, text, context }: Evidence): string {
  return JSON.stringify({ id, source, text, context });
}
