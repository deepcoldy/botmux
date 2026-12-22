/** Browser list projection and its opt-in, reversible packed JSON representation. */

export const SESSIONS_PACKED_ACCEPT = 'application/vnd.botmux.sessions-packed+json';

/**
 * Heavy list-only fields. The four preview texts are NOT all dropped: the
 * compact ones (`previewUserText` <=120 / `previewBotText` <=220 chars, already
 * capped by the preview builder) are exactly the one-line summaries the board
 * cards render at first paint, so they stay. Only the full-length transcripts
 * (up to 4,000 chars each) and the large reply/dispatch structures are omitted;
 * the browser hydrates the full texts on hover/focus via `view=single`.
 * Anonymous redaction runs upstream in `projectSessionsForAudience`, which
 * strips every preview field for `anonymous` before this projection.
 */
const LIST_OMITTED_FIELDS = new Set([
  'replyTargets',
  'turnReplyContexts',
  'codexAppDispatchLedger',
  'previewUserFullText',
  'previewBotFullText',
]);

// Must match the capped short bounds produced by buildSessionMessagePreview
// (USER_PREVIEW_LENGTH / BOT_PREVIEW_LENGTH). Some providers (e.g. WeCom)
// historically put raw text in the short field, so enforce the bound at this
// shared list boundary before packing; `view=single` still returns full text.
const USER_SHORT_LIMIT = 120;
const BOT_SHORT_LIMIT = 220;

function capShortPreview(value: unknown, limit: number): unknown {
  if (typeof value !== 'string') return value;
  const chars = Array.from(value);
  if (chars.length <= limit) return value;
  return `${chars.slice(0, limit - 1).join('')}…`;
}

/** Full rows remain available through view=single and the daemon detail route. */
export function projectSessionRowsForList<T extends Record<string, unknown>>(
  rows: T[],
  view: string | null,
): T[] {
  if (view !== 'board' && view !== 'closed') return rows;
  return rows.map(row => {
    const projected: Record<string, unknown> = { ...row };
    for (const key of LIST_OMITTED_FIELDS) delete projected[key];
    if (typeof projected.previewUserText === 'string') {
      projected.previewUserText = capShortPreview(projected.previewUserText, USER_SHORT_LIMIT);
    }
    if (typeof projected.previewBotText === 'string') {
      projected.previewBotText = capShortPreview(projected.previewBotText, BOT_SHORT_LIMIT);
    }
    // Providers such as WeCom do not carry Lark preview timestamps. Preserve a
    // content-free availability marker so their visible cards can still hydrate
    // the full single row on demand instead of losing the preview hotspot.
    if (typeof row.previewUserText === 'string' && row.previewUserText
      || typeof row.previewUserFullText === 'string' && row.previewUserFullText) {
      projected.previewUserAvailable = true;
    }
    if (typeof row.previewBotText === 'string' && row.previewBotText
      || typeof row.previewBotFullText === 'string' && row.previewBotFullText) {
      projected.previewBotAvailable = true;
    }
    return projected as T;
  });
}

export function acceptsPackedSessionPage(accept: string | string[] | undefined): boolean {
  const value = Array.isArray(accept) ? accept.join(',') : accept ?? '';
  return value.split(',').some(part => part.trim().toLowerCase() === SESSIONS_PACKED_ACCEPT);
}

type PackedValue = null | boolean | number | {
  n?: number;
  a?: PackedValue[];
  o?: Record<string, PackedValue>;
  null?: 0;
};

/** Encode a JSON value. Negative integers reference the shared string table;
 * negative numeric values and explicit nulls are wrapped so the encoding is
 * unambiguous. A null array slot at the row level means “field absent”. */
function encodeValue(value: unknown, intern: (text: string) => number): PackedValue {
  if (value === null || value === undefined) return { null: 0 };
  if (typeof value === 'string') return intern(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { null: 0 };
    return value < 0 ? { n: value } : value;
  }
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) return { a: Array.from(value, item => encodeValue(item, intern)) };
  if (typeof value === 'object') {
    return {
      o: Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, encodeValue(item, intern)])),
    };
  }
  throw new Error('unsupported_session_value');
}

export interface PackedSessionRows {
  sessions: PackedValue[][];
  sessionFields: string[];
  sessionStrings: string[];
}

export function packSessionRows(rows: Array<Record<string, unknown>>): PackedSessionRows {
  const sessionFields: string[] = [];
  const seenFields = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (row[key] === undefined || seenFields.has(key)) continue;
      seenFields.add(key);
      sessionFields.push(key);
    }
  }
  const sessionStrings: string[] = [];
  const stringIds = new Map<string, number>();
  const intern = (text: string): number => {
    let id = stringIds.get(text);
    if (id === undefined) {
      id = sessionStrings.length;
      sessionStrings.push(text);
      stringIds.set(text, id);
    }
    return -1 - id;
  };
  const sessions = rows.map(row => sessionFields.map(key => (
    Object.prototype.hasOwnProperty.call(row, key) && row[key] !== undefined
      ? encodeValue(row[key], intern)
      : null
  )));
  return { sessions, sessionFields, sessionStrings };
}

function invalidPackedPage(): Error {
  return new Error('invalid_packed_session_page');
}

function decodeValue(value: PackedValue, strings: readonly string[]): unknown {
  if (typeof value === 'number') {
    if (value >= 0 && Number.isFinite(value)) return value;
    if (!Number.isSafeInteger(value)) throw invalidPackedPage();
    const text = strings[-1 - value];
    if (typeof text !== 'string') throw invalidPackedPage();
    return text;
  }
  if (typeof value === 'boolean') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidPackedPage();
  const keys = Object.keys(value);
  if (keys.length !== 1) throw invalidPackedPage();
  if (value.null === 0) return null;
  if (typeof value.n === 'number' && Number.isFinite(value.n) && value.n < 0) return value.n;
  if (Array.isArray(value.a)) return value.a.map(item => decodeValue(item, strings));
  if (value.o && typeof value.o === 'object' && !Array.isArray(value.o)) {
    return Object.fromEntries(Object.entries(value.o).map(([key, item]) => [key, decodeValue(item, strings)]));
  }
  throw invalidPackedPage();
}

/** Decode only when the negotiated metadata is present; legacy/plain fixtures
 * and responses pass through unchanged. The string table is not retained in
 * the returned page, so callers do not accidentally keep the transport alive. */
export function unpackSessionPageResponse<T = Record<string, unknown>>(input: unknown): T {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input as T;
  const body = input as Record<string, unknown>;
  const packed = body.sessionFields !== undefined || body.sessionStrings !== undefined;
  if (!packed) return input as T;
  if (!Array.isArray(body.sessionFields) || !body.sessionFields.every(key => typeof key === 'string')
    || !Array.isArray(body.sessionStrings) || !body.sessionStrings.every(text => typeof text === 'string')
    || !Array.isArray(body.sessions)) throw invalidPackedPage();
  const fields = body.sessionFields as string[];
  const strings = body.sessionStrings as string[];
  const sessions = body.sessions.map((rawRow: unknown) => {
    if (!Array.isArray(rawRow) || rawRow.length !== fields.length) throw invalidPackedPage();
    const entries: Array<[string, unknown]> = [];
    for (let index = 0; index < fields.length; index += 1) {
      const value = rawRow[index] as PackedValue;
      if (value === null) continue;
      entries.push([fields[index]!, decodeValue(value, strings)]);
    }
    return Object.fromEntries(entries);
  });
  const { sessionFields: _fields, sessionStrings: _strings, ...rest } = body;
  return { ...rest, sessions } as T;
}
