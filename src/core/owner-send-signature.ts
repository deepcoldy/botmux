export const OWNER_SEND_SIGNATURE_MAX = 500;

/** Canonical persisted form: CRLF-insensitive, surrounding whitespace ignored, empty means off. */
export function normalizeOwnerSendSignature(value: string): string {
  return value.replace(/\r\n/g, '\n').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Match a complete, line-aligned suffix while tolerating CRLF in the incoming
 * body. The match retains its original offset so splitting never rewrites the
 * unsigned body's line endings. */
function signatureSuffix(text: string, normalized: string): RegExpExecArray | null {
  const source = escapeRegExp(normalized).replace(/\n/g, '\\r?\\n');
  return new RegExp(`(?:^|\\r?\\n)${source}$`).exec(text.trimEnd());
}

export interface OwnerSendSignatureParts {
  /** Canonical unsigned body; an already-appended signature is removed. */
  body: string;
  /** Normalized configured signature, or an empty string when signing is off. */
  signature: string;
}

/**
 * Split the canonical body/signature pair for transports that render them as
 * separate blocks. This uses the same suffix recognition as the text appender,
 * so an upstream that already appended the signature cannot make it appear twice.
 */
export function splitOwnerSendSignature(text: string, signature: string | undefined): OwnerSendSignatureParts {
  const normalized = normalizeOwnerSendSignature(signature ?? '');
  if (!normalized) return { body: text, signature: '' };
  const trimmed = text.trimEnd();
  const suffix = signatureSuffix(trimmed, normalized);
  if (suffix) return { body: trimmed.slice(0, suffix.index).trimEnd(), signature: normalized };
  return { body: trimmed, signature: normalized };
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
  const trimmed = text.trimEnd();
  if (signatureSuffix(trimmed, normalized)) return text;
  return trimmed ? `${trimmed}\n\n${normalized}` : normalized;
}
