/**
 * The narrow title/preview cleaner's tag set. Kept deliberately small — it is
 * the mirror of blocks that can lead an envelope-less prompt, not the full
 * envelope set (see {@link BOTMUX_ENVELOPE_TAGS}).
 *
 * `attrs:false` mirrors the legacy literal opener (`<botmux_formatting>` with
 * no attributes); `attrs:true` mirrors the legacy `<tag\b[^>]*>` opener (a
 * word boundary after the name, then any characters up to `>`).
 */
type DisplayTagSpec = { tag: string; attrs: boolean; form: 'paired' | 'self' };
const DISPLAY_TAG_SPECS: readonly DisplayTagSpec[] = [
  { tag: 'botmux_formatting', attrs: false, form: 'paired' },
  { tag: 'botmux_response_style', attrs: false, form: 'paired' },
  { tag: 'botmux_steward', attrs: true, form: 'paired' },
  // Order is load-bearing and must match the legacy regex chain:
  // message_location runs BEFORE cross_chat_reply_hint. Removing an inner
  // self-closing <message_location/> first changes where the outer
  // cross_chat opener's first '>' falls; reversing the order over-strips
  // nested malformed overlaps.
  { tag: 'message_location', attrs: true, form: 'self' },
  { tag: 'cross_chat_reply_hint', attrs: true, form: 'paired' },
];

/**
 * Strip botmux-internal prompt blocks from text that is shown back to a human
 * as the user's own words (/adopt titles, /rewind previews, card excerpts).
 *
 * Why this is block-level rather than a generic `<[^>]+>` tag strip: the
 * follow-up-only `<botmux_formatting>` block (#2716) is APPENDED AFTER the
 * user's text in bare (`replyDelivery=transcript` + solo) turns, which carry
 * no `<user_message>` envelope for the usual extractors to key on. A tag-only
 * strip removes the angle brackets but leaves the block's body in the visible
 * text, so the whole element (tags + body) must go.
 *
 * Linear O(N) per-pattern removers chained in the SAME order as the legacy
 * regex chain, preserving its opening boundaries (literal `<tag>` for
 * formatting/response_style; `<tag\b[^>]*>` for the attribute-bearing tags)
 * and element forms. The legacy lazy regexes were O(N²) on repeated UNCLOSED
 * opens (each opener rescanned the tail for a close); here every search region
 * is consumed by advancing the cursor, and a paired tag with no close anywhere
 * ends that pass immediately. Malformed input only — every block botmux itself
 * renders is well-formed.
 */
export function stripBotmuxDisplayBlocks(text: string): string {
  return DISPLAY_TAG_SPECS.reduce((acc, spec) => removeDisplayPattern(acc, spec), text);
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function removeDisplayPattern(text: string, spec: DisplayTagSpec): string {
  const literal = `<${spec.tag}`;
  const closeTag = `</${spec.tag}>`;
  const n = text.length;
  const out: string[] = [];
  let cursor = 0; // start of the unprocessed tail
  while (cursor < n) {
    const openIdx = text.indexOf(literal, cursor);
    if (openIdx === -1) { out.push(text.slice(cursor)); break; }
    out.push(text.slice(cursor, openIdx)); // verbatim gap before this opener
    const afterName = openIdx + literal.length; // char right after the tag name
    if (!spec.attrs) {
      // Legacy exact opener `<tag>` (no attributes).
      if (text[afterName] !== '>') { out.push('<'); cursor = openIdx + 1; continue; }
    } else if (isWordChar(text[afterName])) {
      // Legacy `\b` boundary: `<tagX>` is not `<tag\b…>`.
      out.push('<'); cursor = openIdx + 1; continue;
    }
    const gt = text.indexOf('>', afterName);
    if (gt === -1) { out.push(text.slice(openIdx)); break; }
    if (spec.form === 'self') {
      // message_location matches only the self-closing `<tag … />` form.
      if (text[gt - 1] === '/') { out.push(' '); cursor = gt + 1; }
      else { out.push(text.slice(openIdx, gt + 1)); cursor = gt + 1; }
      continue;
    }
    const closeIdx = text.indexOf(closeTag, gt + 1);
    if (closeIdx === -1) {
      // No close after this opener, so no later opener can match either; emit
      // the rest verbatim in one shot (avoids repeated tail scans).
      out.push(text.slice(openIdx));
      cursor = n;
      break;
    }
    out.push(' ');
    cursor = closeIdx + closeTag.length;
  }
  return out.join('');
}

/**
 * Known BotMux envelope tags stripped as whole elements when extracting user
 * text from envelope-less prompts (hook injection mode or bare transcript mode,
 * where `<user_message>` is omitted).
 *
 * `<botmux_task>` is intentionally NOT listed here: its inner body IS the
 * task instruction, so callers unwrap its outer tags via `unwrapBotmuxTaskTags`
 * instead of deleting its body.
 */
export const BOTMUX_ENVELOPE_TAGS: ReadonlySet<string> = new Set([
  'botmux_routing',
  'botmux_builtin_skills',
  'botmux_skill_help',
  'identity',
  'botmux_credentials',
  'botmux_lark_tool',
  'session_id',
  'role',
  'project_group_mode',
  'botmux_steward',
  'summary_memory',
  'botmux_reminder',
  'botmux_response_style',
  'botmux_formatting',
  'whiteboard',
  'botmux_group_join',
  'chat_context_policy',
  'chat_context',
  'shared_group_context',
  'message_location',
  'cross_chat_reply_hint',
  'sender',
  'substitute_trigger',
  'substitute_target',
  'substitute_policy',
  'attachments',
  'mentions',
  'available_bots',
  'botmux_link_refs',
  'botmux_skills',
  'botmux_skills_refresh',
  'botmux_headless_session',
  'botmux_http_response_mode',
  'botmux_silent_schedule',
  'botmux_lead_dispatch',
  'botmux_collab',
  'sender_note',
]);

/**
 * Strip BotMux envelope blocks using a linear cursor walk (O(N), no regex
 * backtracking). When `replacement` is provided (e.g. `' '`), each stripped
 * self-closing or paired block emits `replacement` so adjacent tokens never
 * glue together.
 */
export function stripBotmuxEnvelopeBlocks(
  text: string,
  opts?: { replacement?: string },
): string {
  const replacement = opts?.replacement ?? '';
  let i = 0;
  let out = '';
  // Tags that already appeared once without a matching close tag. Their next
  // occurrences are treated as ordinary text: retrying the close-tag search for
  // each of them would rescan the whole tail every time (quadratic on inputs
  // like '<summary_memory>x'.repeat(N)). Malformed inputs only — every block
  // botmux itself renders is well-formed, so this never triggers in production.
  const deadTags = new Set<string>();
  while (i < text.length) {
    if (text[i] !== '<') {
      out += text[i];
      i++;
      continue;
    }
    let nameEnd = -1;
    for (let j = i + 1; j < text.length; j++) {
      const ch = text[j];
      // '<' is also a name delimiter: a legal tag name never contains '<'.
      // Including it bounds the inner scan when a run of '<' is followed by a
      // single delimiter (otherwise every '<' rescans the whole run — quadratic
      // on inputs like '<'.repeat(N) + ' >').
      if (ch === '>' || ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '/' || ch === '<') {
        nameEnd = j;
        break;
      }
    }
    if (nameEnd === -1) {
      out += text.slice(i);
      break;
    }
    const delim = text[nameEnd];
    if (delim === '<') {
      out += text[i];
      i++;
      continue;
    }
    const tagName = text.slice(i + 1, nameEnd);
    const recognized = BOTMUX_ENVELOPE_TAGS.has(tagName);
    if (recognized && !deadTags.has(tagName)) {
      if (delim === '/') {
        if (text[nameEnd + 1] === '>') {
          if (replacement) out += replacement;
          i = nameEnd + 2;
          continue;
        }
        out += text[i];
        i++;
        continue;
      }
      const openTagEnd = text.indexOf('>', nameEnd);
      if (openTagEnd === -1) {
        out += text.slice(i);
        break;
      }
      const nextLt = text.indexOf('<', nameEnd);
      if (nextLt !== -1 && nextLt < openTagEnd) {
        out += text[i];
        i++;
        continue;
      }
      if (text[openTagEnd - 1] === '/') {
        if (replacement) out += replacement;
        i = openTagEnd + 1;
        continue;
      }
      const closeTag = `</${tagName}>`;
      const closeIdx = text.indexOf(closeTag, openTagEnd + 1);
      if (closeIdx === -1) {
        // No close tag for this open tag. Mark it dead so later same-named open
        // tags skip the tail-rescan, then emit the leading '<' and advance by
        // one — do NOT break: later, *other* well-formed blocks must still be
        // stripped (e.g. '<summary_memory>x<attachments>f</attachments>' keeps
        // stripping the attachments block).
        deadTags.add(tagName);
        out += text[i];
        i++;
        continue;
      }
      if (replacement) out += replacement;
      i = closeIdx + closeTag.length;
      continue;
    }
    out += text[i];
    i++;
  }
  return out;
}

/** Unwrap outer `<botmux_task ...>...</botmux_task>` tags while preserving the
 *  task instruction body. Uses `[^<>]*` so repeated unclosed tags stay O(N). */
export function unwrapBotmuxTaskTags(text: string): string {
  return text
    .replace(/<botmux_task\b[^<>]*>/gi, '')
    .replace(/<\/botmux_task>/gi, '');
}

const CLAUDE_PASTED_CONTENT_WRAPPER_RE = /^\s*<pasted_content(?=[\s>])([^<>]*)>\r?\n?([\s\S]*?)\r?\n?<\/pasted_content(?=[\s>])([^<>]*)>\s*$/;
const CLAUDE_PASTED_CONTENT_ID_RE = /(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/;

function claudePastedContentWrapperId(attributes: string): string | undefined {
  const match = CLAUDE_PASTED_CONTENT_ID_RE.exec(attributes);
  return match ? match[1] ?? match[2] ?? match[3] ?? '' : undefined;
}

/** Unwrap the `<pasted_content id="…">…</pasted_content id="…">` shell that
 *  Claude Code ≥2.1.33x writes around multi-line bracketed pastes in transcript
 *  `user` and `queue-operation` records. The observed closing tag carries the
 *  same id; literal lookalike elements and mismatched wrappers stay verbatim. */
export function unwrapClaudePastedContent(text: string): string {
  const match = CLAUDE_PASTED_CONTENT_WRAPPER_RE.exec(text);
  if (!match) return text;
  const openingId = claudePastedContentWrapperId(match[1]!);
  const closingId = claudePastedContentWrapperId(match[3]!);
  return openingId === closingId ? match[2]! : text;
}
