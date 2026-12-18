export const OWNER_SEND_SIGNATURE_MAX = 500;

/** Canonical persisted form: CRLF-insensitive, surrounding whitespace ignored, empty means off. */
export function normalizeOwnerSendSignature(value: string): string {
  return value.replace(/\r\n/g, '\n').trim();
}

/**
 * Append a configured signature exactly once to an owner-user text message.
 * Only trailing whitespace on an unsigned body is canonicalized; all other body
 * content and arguments remain untouched. A matching line-aligned suffix makes
 * this safe when more than one transport layer applies the same rule.
 */
export function appendOwnerSendSignature(text: string, signature: string | undefined): string {
  const normalized = normalizeOwnerSendSignature(signature ?? '');
  if (!normalized) return text;
  const body = text.trimEnd();
  if (body === normalized || body.endsWith(`\n${normalized}`)) return text;
  return body ? `${body}\n\n${normalized}` : normalized;
}
