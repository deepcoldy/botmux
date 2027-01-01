/** Accept a single JSON payload, optionally wrapped in one Markdown code fence. */
export function extractSingleJsonPayload(rawOutput: string): string {
  const trimmed = rawOutput.trim();
  if (!trimmed) throw new Error('invalid_json_payload');
  if (!trimmed.startsWith('```')) return trimmed;
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  const inner = match?.[1];
  if (!inner || inner.startsWith('```') || /\r?\n```/.test(inner) || !inner.trim()) {
    throw new Error('invalid_json_payload');
  }
  return inner.trim();
}
