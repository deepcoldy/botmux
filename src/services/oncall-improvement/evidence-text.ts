import { scrubSecrets } from '../insight/scrub.js';

/** Normalize raw message/reply text into the bounded evidence form shared by
 *  the collector and turn-store reply reader. Keeping this in one place lets
 *  the reader reject blank/markup-only replies before its SQL LIMIT while the
 *  collector applies the exact same cleanup again before spending budget. */
export function cleanEvidenceText(raw: string): string {
  const cleaned = raw
    .replace(/<attachments\b[^>]*>[\s\S]*?<\/attachments>/gi, '')
    .replace(/\[(?:image|file|attachment|card):[^\]]*\]/gi, '')
    .replace(/\b(?:Bearer|Basic)\s+[\w.+/=:-]{8,}/gi, '[redacted]')
    .replace(/\b(?:u|t|sk)-(?:[\w-]{12,})\b/g, '[redacted]');
  return scrubSecrets(cleaned).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
}

export function evidenceText(raw: string): string {
  return cleanEvidenceText(raw).slice(0, 1200);
}
