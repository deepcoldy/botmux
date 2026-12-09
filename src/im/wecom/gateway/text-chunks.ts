export function clipWecomStream(text: string): string {
  const chars: string[] = [];
  let bytes = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > 20000) {
      break;
    }
    chars.push(char);
  }
  return chars.join('');
}

/**
 * Tail-preserving byte budget for a stream card frame: the card is replaced
 * wholesale on every frame, so when the composed content exceeds the platform's
 * 20,000-byte frame bound the NEWEST content (the latest progress / final) must
 * survive — clipping the head (clipWecomStream) would silently drop the end of
 * a long answer. Breaks only at character boundaries.
 */
export function clipWecomStreamTail(text: string, maxBytes = 20000): string {
  const chars = Array.from(text);
  let total = 0;
  for (const char of chars) total += Buffer.byteLength(char, 'utf8');
  if (total <= maxBytes) return text;
  const kept: string[] = [];
  let bytes = 0;
  for (let index = chars.length - 1; index >= 0; index--) {
    const size = Buffer.byteLength(chars[index], 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    kept.push(chars[index]);
  }
  return kept.reverse().join('');
}

/** Conservative proactive-message byte budget; only the stream has a documented 20KB bound. */
export const WECOM_PROACTIVE_MESSAGE_MAX_BYTES = 3000;

export function splitWecomText(text: string, maxBytes: number = WECOM_PROACTIVE_MESSAGE_MAX_BYTES): string[] {
  const chunks: string[] = [];
  let current = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) {
      chunks.push(current);
      current = '';
      bytes = 0;
    }
    current += char;
    bytes += size;
  }
  if (current || !chunks.length) {
    chunks.push(current);
  }
  return chunks.length === 1
    ? chunks
    : chunks.map((chunk, index) => `[${index + 1}/${chunks.length}]\n${chunk}`);
}
