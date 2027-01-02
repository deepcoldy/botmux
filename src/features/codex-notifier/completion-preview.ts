export const CODEX_COMPLETION_TRUNCATION_MARKER = '…';

const TRUNCATION_SUFFIX = `\n\n${CODEX_COMPLETION_TRUNCATION_MARKER}`;

export interface CodexCompletionPreview {
  /** Markdown source without a display truncation marker. */
  content: string;
  truncated: boolean;
}

/**
 * Normalize the completion preview at both the event and rendering boundaries.
 * The marker is kept as metadata so the renderer can place it outside structural
 * elements instead of letting a table cell or code fence absorb it.
 */
export function prepareCodexCompletionPreview(value: string, maxChars: number): CodexCompletionPreview {
  const normalized = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const chars = Array.from(normalized);
  if (chars.length > maxChars) {
    const markerChars = Array.from(TRUNCATION_SUFFIX).length;
    return {
      content: chars.slice(0, Math.max(0, maxChars - markerChars)).join('').trimEnd(),
      truncated: true,
    };
  }
  if (normalized.endsWith(TRUNCATION_SUFFIX)) {
    return { content: normalized.slice(0, -TRUNCATION_SUFFIX.length).trimEnd(), truncated: true };
  }
  // Events created before the separated-marker format have exactly maxChars
  // and end in an inline ellipsis. Normalize them at the display boundary too.
  if (chars.length === maxChars && normalized.endsWith(CODEX_COMPLETION_TRUNCATION_MARKER)) {
    return { content: chars.slice(0, -1).join('').trimEnd(), truncated: true };
  }
  return { content: normalized, truncated: false };
}

/** Serialize the event-boundary preview while retaining the character ceiling. */
export function formatCodexCompletionPreview(preview: CodexCompletionPreview, maxChars: number): string {
  if (!preview.truncated) return preview.content;
  const markerChars = Array.from(TRUNCATION_SUFFIX).length;
  const prefix = Array.from(preview.content)
    .slice(0, Math.max(0, maxChars - markerChars))
    .join('')
    .trimEnd();
  return `${prefix}${TRUNCATION_SUFFIX}`;
}
