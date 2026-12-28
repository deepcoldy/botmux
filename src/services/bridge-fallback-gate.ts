/**
 * Decision logic for "should the worker suppress its transcript-driven
 * fallback emit for this Lark turn?"
 *
 * Pure function with no I/O — kept separate from worker.ts so the rules
 * (including the type-ahead window and the adopt-vs-non-adopt branching)
 * can be tested deterministically. The worker reads marker entries from
 * disk and threads them through here.
 *
 * Rules:
 *   - Non-adopt + sentinel terminator: the model ended its final with a
 *     standalone `BOTMUX_NOTHING_TO_SEND` (or the legacy `BOTMUX_NO_REPLY`)
 *     line. Sub-cases:
 *       · NOTHING remains after stripping the sentinel → genuine silence (#554):
 *         the model was triggered but deliberately produced no answer (ambient
 *         group chatter, or a message addressed to another bot). Suppress the
 *         whole turn. isBridgeNothingToSendFinal.
 *       · PROSE remains AND the model ALREADY sent ≥1 message in-window → the
 *         trailing prose is narration / thinking the model kept out of chat and
 *         then ended with the sentinel. SUPPRESS (do not re-post it as a new
 *         answer — the length heuristic would otherwise mistake longer narration
 *         for a substantive final). This is the "already sent, then narrated,
 *         ended with sentinel" leak the send-marker branch guards.
 *       · PROSE remains AND the model sent NOTHING in-window → the prose is a
 *         real answer produced but never sent (ghosting). Do NOT drop it: callers
 *         strip the sentinel line and forward the prose (empty marker set → not
 *         suppressed).
 *     A token that only appears inline (mid-sentence, or with prose after it) is
 *     a normal answer and is left untouched.
 *   - Adopt mode never suppresses: in /adopt the model in the adopted
 *     session is unaware of botmux, so transcript drain is the ONLY
 *     channel from model to Lark. There's no `botmux send` to compete
 *     with, hence no marker to gate on.
 *   - Non-adopt + isLocal: suppress unless zero-injection forwards local
 *     finals (`forwardLocalFinal`). A local-typing turn means the
 *     attribution queue saw a user event whose content didn't match any
 *     pending Lark fingerprint. In a worker-spawned CLI that's a Web
 *     terminal hand-typed input — the user is already looking at it, no
 *     reason to push it back to the Lark thread.
 *   - Non-adopt + attributable send/report observed: suppress. New markers use
 *     exact session + turn + dispatch-attempt identity (even when provider
 *     completion crosses a timestamp boundary). Legacy markers use the bounded
 *     [turn.markTimeMs, nextBoundaryMs) window. Newer markers also carry the
 *     normalized length of the explicit `botmux send` body. A marker tagged
 *     responseKind/replyCardResponseKind 'final' is an explicit final-answer
 *     delivery, so it suppresses the fallback UNCONDITIONALLY (regardless of
 *     length) under EVERY replyDelivery, including when the marker carries no
 *     body length at all (image-only / voice sends) — see the note on
 *     markerSetDuplicatesFinal. A same-chat `detoured_send` into another topic
 *     (`--into` / another root) is still this turn's final: the transcript
 *     must not also become a card on the current anchor. A different chat, a
 *     `dispatch_report`, and a progress-only detour do not retire that prose.
 *     That comparison only ever runs for
 *     progress/kind-less sends. When the transcript final is available, only
 *     emit fallback if that final is materially longer than any single
 *     explicit send in the same window.
 *     This lets short progress updates surface a later substantive final
 *     answer, while same-size rewrites and short acknowledgements stay
 *     suppressed. Boundary handling intentionally also considers
 *     queue items that haven't reached "ready" yet (passed in via
 *     nextBoundaryMs) — without that, a model that's still mid-tool-use
 *     for turn N+1 could leak a send credit into turn N's window.
 */
import { createHash } from 'node:crypto';
import type { TurnTerminalCarrierKind } from '../core/types.js';
import { normaliseForFingerprint } from './bridge-turn-queue.js';
import { ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE } from './antigravity-transcript.js';
import { CODEX_RATE_LIMIT_ERROR_CODE } from './codex-transcript.js';
import type { TurnSendKind } from './turn-send-ledger.js';

const MATERIAL_FINAL_LENGTH_RATIO = 2;
const MATERIAL_FINAL_MIN_EXTRA_CHARS = 120;
/** Upper bound for the narrow "I already sent the final via botmux" status
 *  line. A self-report beyond this length is treated as a real answer. */
const SEND_COMPLETION_NARRATION_MAX_CHARS = 180;

/** A negation — including English contractions the bare `\bnot\b` misses
 *  (haven't / wasn't / …) and Chinese 没/未 — means the line is NOT a
 *  successful-delivery self-report. */
const SEND_COMPLETION_NEGATION = /\b(?:not|no|never|none|without)\b|n't|未|没|尚未|还没|并未/i;

/** A reported delivery failure must always fail open: a line that says the
 *  send errored / was rejected / returned a 4xx-5xx / 未送达 is an alert, not
 *  a harmless "already sent" status — suppressing it would hide the failure. */
const SEND_COMPLETION_FAILURE = new RegExp([
  '\\b(?:fail(?:ed|s|ure)?|failure|error|errored|denied|rejected|refused|undelivered|bounced|exception)\\b',
  '失败|报错|出错|异常|被拒|拒绝|未送达|没送达|无法送达|送达失败|投递失败|发送失败',
  '(?:返回|returned|status|http|code)[^0-9]{0,8}[45]\\d{2}',
].join('|'), 'i');

export const BRIDGE_NOTHING_TO_SEND_SENTINEL = 'BOTMUX_NOTHING_TO_SEND';
/** Superseded token name. Instructions no longer teach it, but the matcher
 *  below still accepts it: during a rollout (and after a restart that restores
 *  sessions spawned before the rename) in-flight turns still carry the old
 *  token in their captured system prompt, and dropping recognition would leak
 *  that literal sentinel line into Lark. The reader stays liberal; only the
 *  instruction surface moved to the new name. */
export const BRIDGE_NO_REPLY_SENTINEL_LEGACY = 'BOTMUX_NO_REPLY';
/** Explicit machine signal for a background Monitor micro-turn that cannot
 * proceed without human input. It is recognised only as the trailing standalone
 * line of an assistant final; ordinary prose and question marks are never
 * inspected. The visible request precedes the token, which is removed before
 * delivery. Unlike NOTHING_TO_SEND, this never means silence. */
export const BRIDGE_NEEDS_INPUT_SENTINEL = 'BOTMUX_NEEDS_INPUT';

/** Memory-attribution envelope tag families. Codex emits
 *  `<oai-mem-citation>`; TRAE CLI 0.223.0+ (traex) renamed it to
 *  `<trae-mem-citation>` while keeping the identical
 *  `<citation_entries>` / `<rollout_ids>` body. Every user-facing copy of a
 *  turn must clean both, with open/close tags matched per family. */
export const MEMORY_CITATION_TAG_NAMES: readonly ['oai-mem-citation', 'trae-mem-citation'] = [
  'oai-mem-citation',
  'trae-mem-citation',
];

function buildMemoryCitationBlockPattern(tag: string): RegExp {
  // The tag name is a compile-time constant from MEMORY_CITATION_TAG_NAMES.
  // The tempered tokens keep the large-malformed-input case linear instead
  // of backtracking over repeated section markers.
  return new RegExp(
    `^<${tag}>\\s*`
      + '<citation_entries>(?:(?!</citation_entries>)[\\s\\S])*?</citation_entries>\\s*'
      + '<rollout_ids>(?:(?!</rollout_ids>)[\\s\\S])*?</rollout_ids>\\s*'
      + `</${tag}>$`,
  );
}

const MEMORY_CITATION_BLOCK_PATTERNS: ReadonlyMap<string, RegExp> = new Map(
  MEMORY_CITATION_TAG_NAMES.map(tag => [tag, buildMemoryCitationBlockPattern(tag)]),
);

/** Matches any raw memory-citation open or close tag (case-insensitive, incl.
 *  trailing spaces, self-closing, attributes, or truncated tag without `>`).
 *  Plain prose mentioning the tag name without `<` does not match. */
const MEMORY_CITATION_TAG_PATTERN = new RegExp(
  `<\\/?(?:${MEMORY_CITATION_TAG_NAMES.join('|')})(?=[\\s/>]|$)`,
  'i',
);

/** Matches a standalone well-formed open or close memory-citation tag token
 *  (no attributes) for silence-only classification. */
const MEMORY_CITATION_STANDALONE_TAG_GLOBAL_PATTERN = new RegExp(
  `<\\/?(?:${MEMORY_CITATION_TAG_NAMES.join('|')})\\s*\\/?>`,
  'gi',
);

/** Exact lowercase open/close envelope tokens, walked once in forward order by
 *  the silence-only whole-envelope remover. A single linear scan keeps the
 *  nearest-open lookup O(1) amortised even when thousands of orphan closes
 *  follow one valid envelope (a per-close backward `lastIndexOf` rescans the
 *  same long prefix and degenerates to O(n²)). Complete envelopes are only ever
 *  recognised in the exact lowercase shape, so this deliberately has no `i`. */
const MEMORY_CITATION_EXACT_TOKEN_GLOBAL_PATTERN = new RegExp(
  `<(\\/?)(oai-mem-citation|trae-mem-citation)>`,
  'g',
);

/** True when `text` contains any raw memory-citation envelope tag (open or
 *  close, case-insensitive) of either family — including orphan closing tags
 *  and blocks the conservative suffix stripper deliberately preserves
 *  (inline, mid-body, malformed, cross-family). Fail-closed CoT and delivery
 *  recovery surfaces share this check so residual internal tags never reach
 *  user-visible UI. */
export function containsMemoryCitationTag(text: string): boolean {
  return MEMORY_CITATION_TAG_PATTERN.test(text);
}

function isLineBoundaryBefore(text: string, index: number): boolean {
  return index === 0 || text[index - 1] === '\n' || text[index - 1] === '\r';
}

function skipTrailingWhitespace(text: string, end: number, horizontalOnly: boolean): number {
  let cursor = end;
  if (horizontalOnly) {
    while (cursor > 0 && (text[cursor - 1] === ' ' || text[cursor - 1] === '\t')) {
      cursor -= 1;
    }
    return cursor;
  }
  while (cursor > 0 && /\s/.test(text[cursor - 1]!)) {
    cursor -= 1;
  }
  return cursor;
}

function matchTrailingEnvelopeAt(text: string, end: number): number | undefined {
  for (const tag of MEMORY_CITATION_TAG_NAMES) {
    const close = `</${tag}>`;
    if (!text.endsWith(close, end)) continue;
    const open = `<${tag}>`;
    const start = text.lastIndexOf(open, end - close.length);
    if (start < 0) return undefined;
    const pattern = MEMORY_CITATION_BLOCK_PATTERNS.get(tag);
    if (!pattern || !pattern.test(text.slice(start, end))) return undefined;
    return start;
  }
  return undefined;
}

/** Remove Codex/TraeX's internal memory-attribution envelope(s) when they form
 *  a consecutive trailing suffix of an outbound answer. The rollout keeps the
 *  blocks in its source transcript; only the copy headed to a user-facing
 *  surface is cleaned.
 *
 *  Supports both `<oai-mem-citation>` (Codex) and `<trae-mem-citation>`
 *  (TRAE CLI 0.223.0+), including stacked consecutive trailing blocks of the
 *  same or mixed families (newline-separated, blank-line-separated, or
 *  adjacent on a line that starts at column 0). The open and close tag of each
 *  block must be the same family, so a cross-mismatched envelope is left
 *  untouched.
 *
 * Deliberately conservative:
 *   - each stripped trailing run must begin at a line boundary (column 0) and
 *     be the final non-whitespace content;
 *   - both required child sections and every closing tag must be present;
 *   - inline/mid-body mentions, indented blocks, malformed/orphan tags,
 *     cross-family mismatches, and fenced examples (whose closing fence
 *     follows the XML) are preserved verbatim. */
export function stripTrailingMemoryCitation(text: string): string {
  let cursor = text.length;
  let committedCut: number | undefined;
  let needsLineBoundary = false;

  while (cursor > 0) {
    const end = skipTrailingWhitespace(text, cursor, needsLineBoundary);
    if (end === 0) break;
    const start = matchTrailingEnvelopeAt(text, end);
    if (start === undefined) break;
    if (isLineBoundaryBefore(text, start)) {
      committedCut = start;
      needsLineBoundary = false;
    } else {
      needsLineBoundary = true;
    }
    cursor = start;
  }

  if (committedCut === undefined) return text;

  // Remove the blank-line separator that belonged to the metadata suffix, but
  // otherwise leave the visible answer byte-for-byte unchanged.
  return text.slice(0, committedCut).replace(/[ \t]*(?:\r?\n[ \t]*)+$/, '');
}

/** Historical name of {@link stripTrailingMemoryCitation}; retained as a
 *  compatibility export for existing callers and tests. It now covers both
 *  the Codex and TRAE envelope families and stacked trailing runs. */
export function stripTrailingOaiMemoryCitation(text: string): string {
  return stripTrailingMemoryCitation(text);
}

const BRIDGE_SENTINEL_TOKENS: readonly string[] = [
  BRIDGE_NOTHING_TO_SEND_SENTINEL,
  BRIDGE_NO_REPLY_SENTINEL_LEGACY,
];

function hasAnyBridgeSentinelToken(text: string): boolean {
  return BRIDGE_SENTINEL_TOKENS.some(token => text.includes(token));
}

/** Remove all complete same-family memory-citation envelopes anywhere in `text`
 *  in linear time, replacing each with a newline so surrounding tokens cannot
 *  fuse across a stripped envelope. Used strictly for silence classification;
 *  outbound text delivery keeps the conservative trailing-only stripper. */
function stripAllCompleteMemoryCitationsForSilenceCheck(text: string): string {
  if (!text.includes('</citation_entries>') || !text.includes('</rollout_ids>')) {
    return text;
  }

  let out = '';
  let emittedUpTo = 0;
  // Nearest preceding exact open token and previous close end per family,
  // maintained by one forward token walk so each position is visited once.
  const lastOpenByTag = new Map<string, number>(
    MEMORY_CITATION_TAG_NAMES.map(tag => [tag, -1]),
  );
  const lastCloseEndByTag = new Map<string, number>(
    MEMORY_CITATION_TAG_NAMES.map(tag => [tag, 0]),
  );

  MEMORY_CITATION_EXACT_TOKEN_GLOBAL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MEMORY_CITATION_EXACT_TOKEN_GLOBAL_PATTERN.exec(text)) !== null) {
    const isClose = match[1] === '/';
    const tag = match[2]!;
    const tokenStart = match.index;
    const tokenEnd = tokenStart + match[0].length;

    if (!isClose) {
      lastOpenByTag.set(tag, tokenStart);
      continue;
    }

    const closeEnd = tokenEnd;
    const openIdx = lastOpenByTag.get(tag) ?? -1;
    const minOpen = Math.max(emittedUpTo, lastCloseEndByTag.get(tag) ?? 0);
    lastCloseEndByTag.set(tag, closeEnd);

    if (openIdx < minOpen) continue;
    const pattern = MEMORY_CITATION_BLOCK_PATTERNS.get(tag);
    if (!pattern || !pattern.test(text.slice(openIdx, closeEnd))) continue;

    out += text.slice(emittedUpTo, openIdx);
    out += '\n';
    emittedUpTo = closeEnd;
  }

  if (emittedUpTo === 0) return text;
  return out + text.slice(emittedUpTo);
}

function stripMemoryCitationsForSilenceCheck(text: string): string {
  const withoutComplete = stripAllCompleteMemoryCitationsForSilenceCheck(text);
  return withoutComplete.replace(MEMORY_CITATION_STANDALONE_TAG_GLOBAL_PATTERN, '\n');
}

export function isBridgeNothingToSendFinal(finalText: string | undefined): boolean {
  if (finalText === undefined || !hasAnyBridgeSentinelToken(finalText)) return false;
  // Remove complete envelopes (in any position) and standalone orphan citation
  // tags (replacing with newlines so adjacent fragments never fuse into a fake
  // sentinel) before checking whether only standalone sentinel line(s) remain.
  const withoutCitations = stripMemoryCitationsForSilenceCheck(finalText);
  // "Genuine silence" signal: the final, after stripping a trailing sentinel
  // line, has NOTHING left. This is the #554 case the sentinel exists for — the
  // model was triggered (e.g. ambient group chatter, or a message addressed to
  // another bot) and deliberately produced no answer, terminating with only the
  // sentinel. Suppress the whole turn so no noise reaches Lark.
  //
  // NOTE (behavior change vs the old drop-whole-turn rule): a final that is
  // PROSE followed by a trailing sentinel line is NO LONGER treated as silence.
  // Earlier the whole turn was dropped, which ghosted users who did real work,
  // forgot to `botmux send`, and ended with the sentinel. Now the prose is the
  // real answer: stripTrailingBridgeSentinelLine removes the sentinel line and
  // callers forward the remainder through the normal send-marker gate (so a turn
  // that already `botmux send`-ed is still suppressed, but an un-sent answer is
  // delivered instead of lost). Only a final that is EMPTY once the sentinel is
  // stripped counts as silence here.
  return stripTrailingBridgeSentinelLine(withoutCitations).trim().length === 0
    && hasTrailingBridgeSentinelLine(withoutCitations);
}

/** True when the LAST non-empty line of `finalText` is exactly a sentinel token
 *  (current or legacy). Used to tell "model deliberately terminated with the
 *  sentinel" apart from a normal answer that merely mentions the token inline
 *  or has prose after it. */
export function hasTrailingBridgeSentinelLine(finalText: string): boolean {
  const lines = finalText.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.length === 0) continue;
    return BRIDGE_SENTINEL_TOKENS.includes(line);
  }
  return false;
}

/** Remove the trailing RUN of standalone sentinel lines (current or legacy
 *  token, mixable) plus interleaved blank lines from `finalText`, returning the
 *  text that should actually reach Lark.
 *
 *  Stripping the whole trailing run — not just one line — is required to keep the
 *  "literal token never reaches Lark" guarantee: a model can emit the sentinel
 *  more than once (`prose\nTOKEN\nTOKEN`, or a bare `TOKEN\nTOKEN`). A one-line
 *  strip would leave a surviving token to leak, and a bare multi-token final
 *  would be misjudged as "not silence" and post a literal token — a regression
 *  vs the old whole-turn suppression. We peel blank + sentinel lines off the end
 *  until the last remaining line is real prose (or nothing is left).
 *
 *    - `BOTMUX_NOTHING_TO_SEND`                 → "" (silence)
 *    - `TOKEN\nTOKEN` / `TOKEN\n\nTOKEN`        → "" (silence — all tokens peeled)
 *    - `<prose>\n\nBOTMUX_NOTHING_TO_SEND`      → `<prose>` (the real answer)
 *    - `<prose>\nTOKEN\nTOKEN`                  → `<prose>` (both tokens peeled)
 *    - `<prose ending mid-sentence …TOKEN>`     → unchanged (token inline)
 *    - `TOKEN\n\n<more prose>`                  → unchanged (token not trailing)
 *  When the last non-empty line is NOT a sentinel, the input is returned as-is;
 *  leading content is untouched. Mixed current/legacy tokens in the run all peel. */
/** Index-only core of the trailing sentinel-line peel used by
 *  {@link stripTrailingBridgeSentinelLine} and the linear alternating stripper.
 *  Given an exclusive end `pos` of the prefix under consideration, walks its
 *  trailing lines backwards without allocating a line array and returns the new
 *  end plus whether a standalone sentinel line was peeled. Moving only an index
 *  keeps repeated alternation with citation envelopes linear instead of
 *  re-splitting the whole remaining string on every layer. */
function trailingTokenLineTailCutAt(text: string, pos: number, tokens: readonly string[]): { pos: number; hit: boolean } {
  let p = pos;
  let hit = false;
  while (p > 0) {
    const nl = text.lastIndexOf('\n', p - 1);
    const lineStart = nl + 1;
    const trimmed = text.slice(lineStart, p).trim();
    if (trimmed.length === 0) {
      p = nl === -1 ? 0 : nl; // drop this blank line, end before its newline
      continue;
    }
    if (tokens.includes(trimmed)) {
      hit = true;
      p = nl === -1 ? 0 : nl; // drop the token line, end before its newline
      continue;
    }
    break; // real prose — keep this line and stop
  }
  return { pos: p, hit };
}

function sentinelLineTailCutAt(text: string, pos: number): { pos: number; hit: boolean } {
  return trailingTokenLineTailCutAt(text, pos, BRIDGE_SENTINEL_TOKENS);
}

export function stripTrailingBridgeSentinelLine(finalText: string): string {
  const { pos, hit } = sentinelLineTailCutAt(finalText, finalText.length);
  // If the tail had no standalone sentinel at all, return verbatim (don't trim
  // trailing blanks of an ordinary answer — matches prior behavior).
  return hit ? finalText.slice(0, pos) : finalText;
}

/** Parse the explicit needs-input trailer without inspecting natural language.
 * A bare token has no user-visible request and therefore does not authorise a
 * delivery bypass. Complete citation envelopes may follow or separate repeated
 * needs-input lines. Preserve silence trailers for the downstream send-marker
 * gate; only this parser interprets the non-silent needs-input token. */
export function parseTrailingBridgeNeedsInput(finalText: string): { needsInput: boolean; content: string } {
  let end = finalText.length;
  let foundNeedsInput = false;
  for (;;) {
    const memoryEnd = memoryCitationTailCutAt(finalText, end);
    if (memoryEnd !== undefined) end = memoryEnd;
    const { pos, hit } = trailingTokenLineTailCutAt(
      finalText,
      end,
      [BRIDGE_NEEDS_INPUT_SENTINEL],
    );
    if (!hit) {
      if (!foundNeedsInput) return { needsInput: false, content: finalText };
      const content = finalText.slice(0, end);
      return { needsInput: bridgePostText(content, false).length > 0, content };
    }
    foundNeedsInput = true;
    // The line helper cuts at LF; consume its paired CR without trimming prose.
    end = pos > 0 && finalText[pos - 1] === '\r' && finalText[pos] === '\n' ? pos - 1 : pos;
  }
}

/** The text a transcript-drain emit path should actually post for `finalText`.
 *
 *  NON-ADOPT: strip a trailing sentinel line so the literal token never reaches
 *  Lark (prose+sentinel = the "did work, forgot to send" shape → post the prose).
 *
 *  ADOPT: preserve sentinel text verbatim. The adopted CLI is botmux-unaware,
 *  transcript drain is its only channel to Lark, and it may legitimately output
 *  that literal sentinel as content. Internal memory-citation metadata is still
 *  removed in both modes because it is never user-facing answer content.
 *
 *  Shared by emitReadyTurns and emitReadyCodexTurns so the per-mode rule lives in
 *  one place and is unit-tested directly. codex-app does not use adopt and drives
 *  its own strip on the deliverable content path. */
export function hasUserVisibleText(text: string): boolean {
  // String.trim() deliberately does not remove Unicode format controls. A
  // Remote Runner final containing only U+200B therefore used to produce a
  // footer-only Lark card. Ignore Unicode whitespace and Cf controls for the
  // visibility predicate, but preserve the original bytes whenever any real
  // text remains (for example an emoji ZWJ sequence still has visible bases).
  return String(text ?? '').replace(/[\p{White_Space}\p{Cf}]/gu, '').length > 0;
}

/** Index equivalent of the trailing separator cleanup in
 *  {@link stripTrailingMemoryCitation}: it removes
 *  `/[ \t]*(?:\r?\n[ \t]*)+$/` from `text.slice(0, cut)` and returns the new
 *  exclusive end. Returns `cut` unchanged when the tail has no newline (the
 *  regex then cannot match). Walking backwards avoids building the prefix. */
function trailingSeparatorCutEnd(text: string, cut: number): number {
  let q = cut;
  let sawNewline = false;
  for (;;) {
    while (q > 0 && (text[q - 1] === ' ' || text[q - 1] === '\t')) q -= 1;
    if (q > 0 && text[q - 1] === '\n') {
      sawNewline = true;
      q -= 1; // consume '\n'
      if (q > 0 && text[q - 1] === '\r') q -= 1; // consume optional CR (CRLF)
      continue;
    }
    break;
  }
  return sawNewline ? q : cut;
}

/** Index-only core of {@link stripTrailingMemoryCitation} on the prefix
 *  `text[0..pos)`. Returns the new exclusive end after the conservative run of
 *  trailing complete envelopes plus its separator cleanup, or `undefined` when
 *  nothing is stripped. Reuses the same boundary/match primitives so the
 *  conservative semantics are unchanged. */
function memoryCitationTailCutAt(text: string, pos: number): number | undefined {
  let cursor = pos;
  let committedCut: number | undefined;
  let needsLineBoundary = false;

  while (cursor > 0) {
    const end = skipTrailingWhitespace(text, cursor, needsLineBoundary);
    if (end === 0) break;
    const start = matchTrailingEnvelopeAt(text, end);
    if (start === undefined) break;
    if (isLineBoundaryBefore(text, start)) {
      committedCut = start;
      needsLineBoundary = false;
    } else {
      needsLineBoundary = true;
    }
    cursor = start;
  }

  if (committedCut === undefined) return undefined;
  return trailingSeparatorCutEnd(text, committedCut);
}

/** Remove any alternating trailing run of complete memory-citation envelopes
 *  and standalone bridge sentinel lines (current or legacy). Non-adopt
 *  outbound, dedup, and CoT paths use this so a citation immediately before a
 *  trailing sentinel (`<prose>\n<citation>\nBOTMUX_NOTHING_TO_SEND`) is also
 *  cleaned once the sentinel is peeled, while mid-body citations followed by
 *  visible prose stay untouched.
 *
 *  The alternating peel is driven by a single moving end index; the final
 *  prefix is sliced once. Rebuilding the whole string (split/join/slice) on
 *  every layer made stacked `envelope/sentinel` alternations O(n²). */
export function stripTrailingMemoryCitationAndSentinel(text: string): string {
  let pos = text.length;
  for (;;) {
    let moved = false;

    // One memory-citation trailing run (already loops over stacked envelopes).
    const memoryEnd = memoryCitationTailCutAt(text, pos);
    let afterMemory = pos;
    if (memoryEnd !== undefined && memoryEnd < pos) {
      afterMemory = memoryEnd;
      moved = true;
    }

    // Then the trailing standalone sentinel run, exactly as S(M(x)).
    const sentinel = sentinelLineTailCutAt(text, afterMemory);
    if (sentinel.hit && sentinel.pos < afterMemory) {
      pos = sentinel.pos;
      moved = true;
    } else {
      pos = afterMemory;
    }

    if (!moved) return text.slice(0, pos);
  }
}

export function bridgePostText(finalText: string, adoptMode: boolean): string {
  const postText = adoptMode
    ? stripTrailingMemoryCitation(finalText)
    : stripTrailingMemoryCitationAndSentinel(finalText);
  return hasUserVisibleText(postText) ? postText : '';
}

export interface BridgeSendMarker {
  attachmentsExpected?: number;
  deliveryReceipt?: { status: 'delivered' | 'partial' | 'unknown'; messages: Array<{ messageId: string; kind: 'primary' | 'attachment' }> };
  sentAtMs: number;
  /** Owning worker session. Older markers omit this and remain window-gated. */
  sessionId?: string;
  messageId?: string;
  /** Non-Lark delivery receipt, for example a dispatch relay trigger id. */
  deliveryId?: string;
  /** Where the successful user-visible action went. */
  deliveryKind?: 'current_session_send' | 'detoured_send' | 'dispatch_report';
  targetChatId?: string;
  targetRootMessageId?: string;
  targetSessionId?: string;
  dispatchRootId?: string;
  /** Cross-chat thread reply follow-up policy ('at' by default when sent to another chat). */
  crossChatFollowThread?: 'at' | 'off';
  /** A late dispatch receipt identifies its topic but cannot change the owner. */
  followThreadAliasOnly?: true;
  /** Exact source turn that authorized a followed cross-chat delivery. Host-only
   * follow bindings persist this so a later bot reply can recover the original
   * task principal without treating the reply bot as a human. */
  sourceTurnId?: string;
  /** Source session lifecycle captured when the provider delivery was accepted. */
  followThreadEpoch?: string;
  responseKind?: TurnSendKind;
  /** Task meaning of a send into the current session: `--attention` reports a
   *  blocker; an auxiliary send without it carries the task result. */
  taskDelivery?: 'blocked' | 'result';
  turnId?: string;
  dispatchAttempt?: number;
  /** The last user-visible carrier left by this send. The daemon uses this
   *  positive evidence at turn_terminal to PATCH a normal BotMux reply card
   *  in place, while files/voice/custom cards deliberately fall back to a
   *  separate compact terminal strip. Older markers omit the field and simply
   *  degrade to the live streaming-card terminal state. */
  terminalCarrier?: TurnTerminalCarrierKind;
  /** Present only for opted-in managed replies; legacy marker semantics stay intact. */
  replyCardResponseKind?: TurnSendKind;
  /** The send is explicitly an interim side effect and must never stand in for
   * the turn's eventual final/failure delivery. Remote Runner outbound_message
   * uses this while ordinary historical `botmux send` keeps its old heuristic. */
  terminalIndependent?: true;
  contentLength?: number;
  /** Full normalized body digest. A bounded preview alone cannot prove that
   * a merged execution's later answer has already been delivered. */
  contentHash?: string;
  /** Bounded, whitespace-compacted copy for dashboard session previews.
   * A complete legacy preview can also prove a merged final's full body. */
  previewText?: string;
}

/** Only an explicit final response proves completion; progress, auxiliary,
 *  and legacy markers without responseKind must not retire a pending turn. */
export function isFinalBridgeSendMarker(marker: Pick<BridgeSendMarker, 'responseKind'>): boolean {
  return marker.responseKind === 'final';
}

/** Whether an explicit final actually answers THIS conversation. Target-less
 * legacy markers keep their historical credit; a final sent to another chat,
 * another topic, or an orchestrator does not prove the source turn was delivered. */
export function finalBridgeSendMarkerCoversOwnThread(
  turn: Pick<BridgeGateInput, 'sessionId' | 'chatId' | 'rootMessageId'> & { turnId?: string },
  marker: BridgeSendMarker,
): boolean {
  return isFinalBridgeSendMarker(marker)
    && marker.terminalIndependent !== true
    && (marker.replyCardResponseKind === undefined || marker.replyCardResponseKind === 'final')
    && bridgeSendMarkerCoversOwnThread(turn, marker);
}

/** Recognize the narrow self-report a model appends after it has already
 *  delivered a folded execution's answer through `botmux send`
 *  ("已通过 botmux 发出最终结论…" / "I have sent the final answer via botmux
 *  send."). It is deliberately strict — a short answer merely *about* botmux
 *  must not match:
 *   - ≤180 visible chars and literally mentions `botmux`;
 *   - a denial ("not / no / never / -n't contraction / 未 / 没 / 尚未 / …")
 *     or a reported delivery failure (failed/error/denied/…、失败/报错/未送达、
 *     a 4xx-5xx status) rules it out and fails open — a failed-send alert must
 *     never be swallowed as a successful-delivery status;
 *   - a final-meaning word (最终/结论/答复/回复/final/answer/reply);
 *   - an explicit-send construction placing botmux between the delivery verb
 *     and its target — Chinese 已/已经 … botmux … 发出/发送/投递/送达, or
 *     English sent/delivered/posted … via/through/with/using botmux, or
 *     called/used botmux send.
 *  This text shape alone never suppresses anything; callers must additionally
 *  prove a folded predecessor final via {@link supersededFinalMarkerExplainsCompletionNarration}. */
export function isBridgeSendCompletionNarration(finalText: string | undefined): boolean {
  if (finalText === undefined) return false;
  const visible = normaliseForFingerprint(bridgePostText(finalText, false));
  if (!visible || visible.length > SEND_COMPLETION_NARRATION_MAX_CHARS) return false;
  if (!visible.toLowerCase().includes('botmux')) return false;
  // Fail open on any negation or delivery-failure report.
  if (SEND_COMPLETION_NEGATION.test(visible) || SEND_COMPLETION_FAILURE.test(visible)) return false;
  const mentionsFinal = /(?:最终|结论|答复|回复|final(?:\s+(?:answer|reply|response))?|answer|reply)/i
    .test(visible);
  const mentionsExplicitSend = /(?:已|已经).{0,12}botmux.{0,16}(?:发出|发送|投递|送达)/i
      .test(visible)
    || /(?:sent|delivered|posted).{0,32}(?:via|through|with|using)\s+botmux(?:\s+send)?/i
      .test(visible)
    || /(?:called|used)\s+botmux\s+send/i.test(visible);
  return mentionsFinal && mentionsExplicitSend;
}

export interface BridgeGateInput {
  /** Owning chat, when the caller knows it. A detour into another chat does
   *  not replace the non-empty answer this conversation is waiting for. */
  chatId?: string;
  /** Owning topic root. Same-chat delivery into another root is still a
   *  different conversation; same-chat top-level markers omit this field. */
  rootMessageId?: string;
  /** Owning BotMux session. The marker file is already per-session; retaining
   *  this field also fails closed if a misplaced new-schema marker is read. */
  sessionId?: string;
  /** Exact BotMux turn identity. Headless backends may not have a transcript
   * mark time, so a delivered final marker can still deduplicate by this
   * stronger correlation (including the durable dispatch attempt). */
  turnId?: string;
  dispatchAttempt?: number;
  /** Earlier inputs proven by the transcript queue to have been folded into
   * this same native execution. Only their explicit final receipts may stand
   * in for this execution's final; neighbouring independent turns never do. */
  supersededTurns?: ReadonlyArray<{ turnId: string; dispatchAttempt?: number }>;
  /** When the user message was queued — defines the lower bound of the
   *  send window. Undefined for legacy turns; the gate degrades to
   *  "never suppress" in that case. */
  markTimeMs: number | undefined;
  /** Whether the queue synthesised this turn from a local-terminal event
   *  (no fingerprint match for a Lark message). */
  isLocal: boolean | undefined;
  /** Zero-injection sessions forward real terminal answers through the same
   * delivery channel. Keep local attribution for failure/empty-turn filtering. */
  forwardLocalFinal?: boolean;
  /** A Claude Code built-in scheduled turn (CronCreate fire). It is attributed
   *  as a local turn (no Lark fingerprint) but its final is auto-forwarded
   *  into the originating Lark thread, so it must bypass the ambient
   *  local-typing suppression — while the NOTHING_TO_SEND check above and the
   *  send-marker dedup below still apply exactly as for ordinary turns. */
  isScheduled?: boolean;
  /** Claude bridge queue only (Codex callers never set it): a headless turn
   *  opened by a live background-task `<task-notification>` launched inside a
   *  Lark turn. Under replyDelivery 'transcript' the final is the session's
   *  only reply channel, so it bypasses the local-typing suppression exactly
   *  like {@link isScheduled}; under 'send' it stays an ordinary local turn
   *  (the model `botmux send`s what matters itself). */
  isBackgroundWake?: boolean;
  /** Transcript final text for this turn, when available. Lets structured
   *  send markers distinguish final-answer sends from earlier progress sends. */
  finalText?: string;
  /** Explicit transcript terminal semantics. Undefined preserves the
   * historical "assistant_final means completed" behavior. */
  terminalStatus?: 'completed' | 'failed' | 'ambiguous';
}

/** Build one gate input from the worker's exact source-turn identity.
 *
 * Both transcript queues and managed Codex App finals already own this tuple;
 * centralising the projection keeps those production paths from accidentally
 * falling back to timestamp-only attribution when their marker carries a
 * turnId. Identity fields are applied last so caller payloads cannot override
 * the source turn. */
export function bridgeGateInputForTurn<
  T extends Omit<BridgeGateInput,
    'sessionId' | 'turnId' | 'dispatchAttempt' | 'supersededTurns' | 'chatId' | 'rootMessageId'>,
>(
  sessionId: string | undefined,
  turn: {
    turnId: string;
    dispatchAttempt?: number;
    supersededTurns?: ReadonlyArray<{ turnId: string; dispatchAttempt?: number }>;
  },
  input: T,
  chatId?: string,
  rootMessageId?: string,
): BridgeGateInput & T {
  return {
    ...input,
    ...(sessionId ? { sessionId } : {}),
    ...(chatId ? { chatId } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    turnId: turn.turnId,
    ...(turn.dispatchAttempt !== undefined
      ? { dispatchAttempt: turn.dispatchAttempt }
      : {}),
    // Like the source identity above, merge evidence comes from the queue,
    // never from the fallback payload spread into this projection.
    supersededTurns: turn.supersededTurns?.map(identity => ({ ...identity })),
  };
}

const BRIDGE_SEND_PREVIEW_MAX_CHARS = 4_000;

/** Bounded, newline-preserving copy of a `botmux send` body for dashboard
 *  previews. Unlike the fingerprint normaliser (which collapses ALL whitespace
 *  incl. newlines into single spaces — right for dedup, wrong for display), this
 *  keeps line breaks so the dashboard can render the reply's Markdown structure
 *  (paragraphs / lists / code blocks). Horizontal runs of spaces/tabs within a
 *  line are collapsed and trailing spaces trimmed to keep the stored copy tidy;
 *  blank-line runs are capped at one to bound size without flattening structure. */
export function buildBridgeSendPreviewText(content: string): string | undefined {
  const tidy = String(content ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+/, '')
    .replace(/\s+$/, '');
  if (!tidy) return undefined;
  return tidy.length > BRIDGE_SEND_PREVIEW_MAX_CHARS
    ? `${tidy.slice(0, BRIDGE_SEND_PREVIEW_MAX_CHARS - 1)}…`
    : tidy;
}

export function buildBridgeSendMarkerContent(
  content: string,
): Pick<BridgeSendMarker, 'contentLength' | 'contentHash' | 'previewText'> | undefined {
  const visibleContent = stripTrailingOaiMemoryCitation(content);
  const normalized = normaliseForFingerprint(visibleContent);
  if (!normalized) return undefined;
  return {
    // Length stays fingerprint-normalized: the fallback gate compares it against
    // normalise(finalText).length, so it must not count preview-only newlines.
    contentLength: normalized.length,
    contentHash: createHash('sha256').update(normalized).digest('hex'),
    // Preview keeps newlines — derive it from the raw body, NOT `normalized`.
    previewText: buildBridgeSendPreviewText(visibleContent),
  };
}

type StructuredBridgeSendMarker = BridgeSendMarker & {
  contentLength: number;
};

function hasStructuredContentMarker(marker: BridgeSendMarker): marker is StructuredBridgeSendMarker {
  return typeof marker.contentLength === 'number';
}

function finalIsMateriallyLongerThanSends(finalLength: number, markers: readonly StructuredBridgeSendMarker[]): boolean {
  const maxSentLength = markers.reduce((max, marker) => Math.max(max, marker.contentLength), 0);
  return finalLength >= maxSentLength * MATERIAL_FINAL_LENGTH_RATIO
    && finalLength - maxSentLength >= MATERIAL_FINAL_MIN_EXTRA_CHARS;
}

function markerSetCoversFinal(markers: readonly BridgeSendMarker[], finalText: string | undefined): boolean {
  if (markers.length === 0) return false;

  // Back-compat: old marker files only have sentAtMs/messageId. Keep the old
  // conservative behavior for those entries instead of risking duplicates.
  if (markers.some(m => !hasStructuredContentMarker(m))) return true;

  const finalNormalized = normaliseForFingerprint(finalText ?? '');
  if (!finalNormalized) return true;

  const structuredMarkers = markers.filter(hasStructuredContentMarker);
  return !finalIsMateriallyLongerThanSends(finalNormalized.length, structuredMarkers);
}

/** A bounded preview is a prefix of the send body, with a trailing「…」when it
 *  was cut. Compare it against the final on that basis. */
function previewMatchesFinal(previewText: string, finalNormalized: string): boolean {
  const body = previewText.endsWith('…') ? previewText.slice(0, -1) : previewText;
  const normalizedPreview = normaliseForFingerprint(body);
  if (!normalizedPreview) return true;
  return finalNormalized.startsWith(normalizedPreview);
}

/**
 * transcript-mode duplicate test — the counterpart of {@link markerSetCoversFinal}.
 *
 * Under `send` the final is a FALLBACK, so "the model already sent something
 * comparable" is reason enough to drop it. Under `transcript` the final IS the
 * delivery channel, so the same reasoning would silently eat the turn's real
 * answer whenever the model also pushed something mid-turn (an attachment note,
 * a progress line) — and mid-turn sends are explicitly legitimate there.
 *
 * So the bar is inverted: suppress ONLY when the final is the same content that
 * already went out. A marker stores the fingerprint-normalized LENGTH plus a
 * bounded preview, never the full body, so "same content" is judged by exact
 * length equality confirmed by the preview prefix. Anything of a different
 * length is delivered.
 *
 * Markers with no `contentLength` (`botmux send --images` with no body, and the
 * `--voice` path, whose marker is hand-assembled) cannot establish equality at
 * all, so they never suppress HERE — a duplicate message is a far cheaper
 * failure than a silently swallowed answer. This leniency applies only to
 * progress/kind-less markers: an explicit responseKind='final' marker, body or
 * no body, is already an unconditional return-true in shouldSuppressBridgeEmit
 * before this function is reached, under every replyDelivery (an image-only or
 * voice `--response-kind final` IS the declared final delivery; letting the
 * transcript final through would double-post).
 */
function markerSetDuplicatesFinal(markers: readonly BridgeSendMarker[], finalText: string | undefined): boolean {
  const finalNormalized = normaliseForFingerprint(finalText ?? '');
  // Empty final. This is NOT only "the model said nothing": emitReadyCodexTurns
  // re-runs this gate for SYNTHESISED failure cards / empty-turn diagnostics,
  // whose visible text lives in `content`, never in finalText. Suppressing them
  // unconditionally would swallow the failure reason on a turn where the model
  // sent nothing at all — and it would not even match `send`, which delivers on
  // "empty final + zero markers" (markerSetCoversFinal returns false there).
  // So mirror that: suppress only when something actually went out this turn.
  if (!finalNormalized) return markers.length > 0;
  return markers.some(marker => {
    if (marker.contentLength !== finalNormalized.length) return false;
    return marker.previewText === undefined
      || previewMatchesFinal(marker.previewText, finalNormalized);
  });
}

function markerMatchesSession(turn: BridgeGateInput, marker: BridgeSendMarker): boolean {
  return !turn.sessionId || !marker.sessionId || marker.sessionId === turn.sessionId;
}

function markerMatchesExactTurn(turn: BridgeGateInput, marker: BridgeSendMarker): boolean {
  return !!turn.turnId
    && marker.turnId === turn.turnId
    && marker.dispatchAttempt === turn.dispatchAttempt
    && markerMatchesSession(turn, marker);
}

/** Codex type-ahead can merge several IM inputs into one native execution.
 * The CLI's explicit send can still carry the first input's authority while
 * the transcript terminal belongs to its successor. The queue records this
 * relation only after matching a native turn id. Do not widen the time window
 * or accept progress credit from any of these earlier inputs. An empty normal
 * completion has no body to compare: its explicit final receipt still proves
 * delivery, provided it was sent after the latest folded input was processed. */
function markerMatchesSupersededFinal(turn: BridgeGateInput, marker: BridgeSendMarker): boolean {
  const normalizedFinal = normaliseForFingerprint(bridgePostText(turn.finalText ?? '', false));
  // Same-native evidence does not make an earlier answer cover a later human
  // request. Require a completed body sent after the successor input, and an
  // exact body proof for non-empty output. Durable attempts keep their separate recovery owner.
  if (turn.markTimeMs === undefined || !Number.isFinite(turn.markTimeMs)
    || !Number.isFinite(marker.sentAtMs) || marker.sentAtMs < turn.markTimeMs
    || turn.dispatchAttempt !== undefined) return false;
  const emptyCompletion = turn.finalText !== undefined && !normalizedFinal
    && (turn.terminalStatus === undefined || turn.terminalStatus === 'completed');
  const sameBody = !!normalizedFinal && (marker.contentHash !== undefined
    ? marker.contentHash === createHash('sha256').update(normalizedFinal).digest('hex')
    : typeof marker.previewText === 'string'
      && marker.contentLength === normalizedFinal.length
      && normaliseForFingerprint(marker.previewText) === normalizedFinal);
  return (emptyCompletion || sameBody)
    && !!turn.turnId
    && !!turn.sessionId
    && marker.sessionId === turn.sessionId
    && isFinalBridgeSendMarker(marker)
    && turn.supersededTurns?.some(identity => marker.turnId === identity.turnId
      && marker.dispatchAttempt === identity.dispatchAttempt) === true;
}

/** Whether a folded predecessor's explicit final marker explains a successor
 *  turn's terminal that is ONLY a short "already sent the final via botmux"
 *  self-report.
 *
 *  Type-ahead can fold several IM inputs into one native execution: the model
 *  delivers that execution's answer with `botmux send --response-kind final`,
 *  and the live turn identity then advances to a queued successor whose input
 *  was folded into the same execution. The transcript terminal attributed to
 *  that successor may then be merely the post-send status line — it is not the
 *  successor input's own answer, so the transcript fallback must not re-post it.
 *
 *  This is deliberately narrower than borrowing a neighbouring timestamp:
 *   - the queue must PROVE the folding relation (`turn.supersededTurns`, built
 *     only from a matched native turn id) — a headless turn without
 *     markTimeMs, or a turn with no proven predecessors, never suppresses;
 *   - the marker must be an explicit final delivery for one of those exact
 *     predecessors (turn id + dispatch attempt), in this session/thread, and
 *     must not be this turn's own exact marker;
 *   - the marker lands at/after the successor input was marked and before the
 *     next own-turn boundary.
 *  Unlike {@link markerMatchesSupersededFinal}, the terminal body need not
 *  equal the delivered final — but it must match the strict self-report shape,
 *  which keeps an arbitrary successor answer visible. */
function supersededFinalMarkerExplainsCompletionNarration(
  turn: BridgeGateInput,
  nextBoundaryMs: number | undefined,
  marker: BridgeSendMarker,
): boolean {
  if (!isBridgeSendCompletionNarration(turn.finalText)) return false;
  if (!turn.turnId || !turn.supersededTurns?.length || turn.markTimeMs === undefined) return false;
  if (marker.terminalIndependent === true
    || !isFinalBridgeSendMarker(marker)
    || !markerMatchesSession(turn, marker)
    || !bridgeSendMarkerCoversOwnThread(turn, marker)
    || (marker.replyCardResponseKind !== undefined && marker.replyCardResponseKind !== 'final')) {
    return false;
  }
  // A marker for this exact turn/attempt is the successor's own delivery, not a
  // folded predecessor's.
  if (markerMatchesExactTurn(turn, marker)) return false;
  // Only a proven predecessor (exact turn + dispatch-attempt identity) can
  // explain the narration — never an unrelated neighbouring turn.
  if (!marker.turnId
    || turn.supersededTurns.some(identity => marker.turnId === identity.turnId
      && marker.dispatchAttempt === identity.dispatchAttempt) !== true) {
    return false;
  }
  const upper = nextBoundaryMs ?? Number.POSITIVE_INFINITY;
  return marker.sentAtMs >= turn.markTimeMs && marker.sentAtMs < upper;
}

/** Explicit final send markers from a proven superseded predecessor that
 *  already delivered this completed merged turn's final answer into its own
 *  conversation (Codex/TraeX steer). Non-completed turns, detoured sends, and
 *  terminal-independent reports are rejected fail-closed. */
export function attributableSupersededFinalMarkers(
  turn: BridgeGateInput,
  nextBoundaryMs: number | undefined,
  markers: readonly BridgeSendMarker[],
): BridgeSendMarker[] {
  if (!turn.turnId || !turn.supersededTurns?.length) return [];
  if (turn.terminalStatus !== undefined && turn.terminalStatus !== 'completed') return [];
  return markers.filter(marker =>
    marker.terminalIndependent !== true
    && bridgeSendMarkerCoversOwnThread(turn, marker)
    && (markerMatchesSupersededFinal(turn, marker)
      || supersededFinalMarkerExplainsCompletionNarration(turn, nextBoundaryMs, marker)));
}

/** Whether this delivery can replace the non-empty answer expected here.
 *
 * A cross-chat delivery or a dispatch report still explains an EMPTY terminal,
 * but it must not consume this conversation's non-empty final or failure
 * notice. A same-chat detour into another topic is handled separately: an
 * explicit final there already answered this turn. Legacy markers predate
 * routing metadata and retain their historical credit. */
export function bridgeSendMarkerCoversOwnThread(
  turn: Pick<BridgeGateInput, 'sessionId' | 'chatId' | 'rootMessageId'> & { turnId?: string },
  marker: BridgeSendMarker,
): boolean {
  if (marker.deliveryKind === undefined) return true;
  if (turn.chatId && marker.targetChatId && marker.targetChatId !== turn.chatId) {
    return false;
  }
  const rootedTurn = !!turn.rootMessageId && turn.rootMessageId.startsWith('om_');
  if (turn.rootMessageId && marker.targetRootMessageId
    && marker.targetRootMessageId !== turn.rootMessageId
    && (marker.deliveryKind !== 'current_session_send' || rootedTurn)) {
    return false;
  }
  if (marker.deliveryKind === 'current_session_send') {
    // A rooted topic turn (`om_*`) must not borrow a rootless or top-level
    // `current_session_send` (e.g. a chat-scope plain send whose
    // `targetRootMessageId` is omitted or `oc_*`); same-turn receipts
    // (`marker.turnId === turn.turnId`) and legacy `deliveryKind === undefined`
    // markers retain their historical credit.
    if (rootedTurn && !marker.targetRootMessageId) {
      return !!turn.turnId && marker.turnId === turn.turnId;
    }
    return true;
  }
  // A relay into this exact source session is this conversation's answer even
  // when it has no independently-addressable Lark target.
  if (!marker.targetChatId && marker.targetSessionId
    && marker.targetSessionId === turn.sessionId) {
    return true;
  }
  // Detours/reports elsewhere need positive same-chat proof. A supplied root
  // was already checked above; an omitted root is the same chat's top level.
  if (turn.chatId) return marker.targetChatId === turn.chatId;
  return !marker.targetChatId
    && !!marker.targetSessionId
    && marker.targetSessionId === turn.sessionId;
}

/** This turn's own `--response-kind final` landed in the same chat, on a
 * different topic. That delivery retires the transcript fallback on the
 * current anchor. Progress detours, cross-chat sends, dispatch reports, and a
 * predecessor turn's final do not. */
function sameChatOtherRootExplicitFinal(turn: BridgeGateInput, marker: BridgeSendMarker): boolean {
  if (!markerMatchesExactTurn(turn, marker) || !isFinalBridgeSendMarker(marker)) return false;
  if (marker.terminalIndependent === true) return false;
  if (marker.replyCardResponseKind !== undefined && marker.replyCardResponseKind !== 'final') return false;
  return marker.deliveryKind === 'detoured_send'
    && !!turn.chatId && marker.targetChatId === turn.chatId
    && !!turn.rootMessageId && !!marker.targetRootMessageId
    && marker.targetRootMessageId !== turn.rootMessageId;
}

/**
 * Successful reply markers attributable to one structured turn.
 *
 * New-schema markers with a turn id must match the exact turn/attempt, or an
 * explicit final from a proven same-execution predecessor. They may not
 * borrow timestamp credit from a neighbouring turn. Exact identity is
 * stronger than clock ordering, which covers provider/relay completion after a
 * successor window opened. Legacy markers without a turn id retain the bounded
 * time-window fallback for rolling-upgrade compatibility.
 */
export function attributableBridgeReplyMarkers(
  turn: BridgeGateInput,
  nextBoundaryMs: number | undefined,
  markers: readonly BridgeSendMarker[],
): BridgeSendMarker[] {
  const lower = turn.markTimeMs;
  const upper = nextBoundaryMs ?? Number.POSITIVE_INFINITY;
  return markers.filter(marker => {
    if (marker.terminalIndependent === true || !markerMatchesSession(turn, marker)) return false;
    // Use exact identity only when BOTH sides carry a turn. A rolling-upgrade
    // marker or an unmigrated caller keeps the bounded legacy time window.
    if (marker.turnId !== undefined && turn.turnId !== undefined) {
      return markerMatchesExactTurn(turn, marker) || markerMatchesSupersededFinal(turn, marker);
    }
    return lower !== undefined && marker.sentAtMs >= lower && marker.sentAtMs < upper;
  });
}

export function shouldSuppressBridgeEmit(
  turn: BridgeGateInput,
  nextBoundaryMs: number | undefined,
  markers: readonly BridgeSendMarker[],
  adoptMode: boolean,
  /** How this session's final reply reaches Lark. Under 'transcript' the final
   *  is the delivery channel rather than a fallback, which inverts two of the
   *  rules below. Defaults to the historical 'send' semantics. */
  replyDelivery: 'send' | 'transcript' = 'send',
): boolean {
  if (adoptMode) return false;
  if (isBridgeNothingToSendFinal(turn.finalText)) return true;
  // Built-in scheduled turns are isLocal but user-scheduled: their final
  // belongs in the Lark thread. The marker rules below still dedup an explicit
  // `botmux send` and the NOTHING_TO_SEND check above already ran.
  const forwardedWake = turn.isBackgroundWake === true && replyDelivery === 'transcript';
  if (turn.isLocal && !turn.forwardLocalFinal && !turn.isScheduled && !forwardedWake) return true;
  if (turn.isLocal && turn.forwardLocalFinal && turn.terminalStatus
    && turn.terminalStatus !== 'completed') return true;
  // Headless backends (notably Remote Runner) do not always own a transcript
  // mark window. An exact delivered final marker is stronger than timestamp
  // attribution and survives provider completion latency / host recovery.
  // Keep the dispatch attempt in the identity so a stale durable retry cannot
  // suppress a later attempt of the same logical turn.
  if (turn.turnId && markers.some(marker => (markerMatchesExactTurn(turn, marker)
      || markerMatchesSupersededFinal(turn, marker))
      && (bridgeSendMarkerCoversOwnThread(turn, marker) || sameChatOtherRootExplicitFinal(turn, marker))
      && marker.terminalIndependent !== true
      && isFinalBridgeSendMarker(marker)
      && (marker.replyCardResponseKind === undefined
        || marker.replyCardResponseKind === 'final'))) {
    return true;
  }
  // A folded predecessor's explicit final already delivered the merged
  // execution's answer; a short post-send self-report attributed to the queued
  // successor is not a new answer. Requires the queue-proven supersededTurns
  // folding relation — neighbouring timestamps alone never qualify.
  if (turn.turnId
    && markers.some(marker => supersededFinalMarkerExplainsCompletionNarration(turn, nextBoundaryMs, marker))) {
    return true;
  }
  const attributable = attributableBridgeReplyMarkers(turn, nextBoundaryMs, markers);
  // A successful detour still explains an EMPTY terminal. Only non-empty
  // duplicate delivery is restricted to markers that reached this chat/root.
  const hasVisibleFinal = turn.finalText !== undefined
    && normaliseForFingerprint(turn.finalText).length > 0;
  const inWindow = hasVisibleFinal
    ? attributable.filter(marker => bridgeSendMarkerCoversOwnThread(turn, marker)
      || sameChatOtherRootExplicitFinal(turn, marker))
    : attributable;
  if (turn.markTimeMs === undefined) {
    if (inWindow.length === 0) return false;
    // Without a clock window, an exact unclassified/progress delivery proves
    // only that an EMPTY completion already produced visible output. It must
    // not swallow a later non-empty final. Explicit responseKind='final' was
    // handled above and remains the sole headless non-empty dedup proof.
    if (turn.finalText === undefined || normaliseForFingerprint(turn.finalText).length > 0) {
      return false;
    }
  }
  // An explicit `botmux send --response-kind final` already delivered this
  // turn's final answer to Lark. The unified-reply path also writes
  // replyCardResponseKind='final'; the plain (non-unified) path writes only
  // responseKind='final' (replyCardResponseKind is absent). Suppress the
  // terminal-transcription fallback in both cases, otherwise the same answer
  // is double-posted (e.g. Chinese answer sent, then an English summary).
  // Managed-card progress/auxiliary markers are not final deliveries.
  if (inWindow.some(m => isFinalBridgeSendMarker(m)
      && (m.replyCardResponseKind === undefined || m.replyCardResponseKind === 'final'))) {
    return true;
  }
  const markersInWindow = inWindow.filter(m => m.replyCardResponseKind === undefined
    || m.replyCardResponseKind === 'final');
  // Explicit non-final sends (responseKind='progress'/'auxiliary' on non-streaming
  // bots where replyCardResponseKind is absent) may only dedup an exact copy of
  // the same text, never cover a different (even shorter) final via length ratio.
  const explicitNonFinalMarkers = markersInWindow.filter(
    m => m.responseKind !== undefined && m.responseKind !== 'final',
  );
  const legacyOrFinalMarkers = markersInWindow.filter(
    m => m.responseKind === undefined || m.responseKind === 'final',
  );
  // A built-in scheduled turn whose final text hasn't been read yet must not be
  // declared "already delivered" on a progress/legacy marker alone: that marker
  // may be a short progress note followed by the real (materially longer)
  // final, and suppressing here would swallow it before the length comparison
  // can run. Defer — the caller re-evaluates WITH finalText. An explicit
  // responseKind:'final' marker above already returned true, so a declared
  // final send still dedups even pre-text.
  if ((turn.isScheduled || forwardedWake) && turn.finalText === undefined) return false;
  // A trailing sentinel line is the model's explicit "I have nothing more to
  // send" signal. Split the two prose+sentinel cases by whether the model
  // ALREADY sent this turn:
  //   · sent ≥1 in-window + trailing sentinel → the trailing prose is narration
  //     / thinking the model deliberately kept out of chat (it explicitly ended
  //     with the sentinel after sending). SUPPRESS — do NOT let the length
  //     heuristic below mistake longer narration for a new substantive answer
  //     and re-post it. This is the "already sent, then narrated, ended with
  //     sentinel" leak.
  //   · zero sends in-window + trailing sentinel → the prose is a real answer
  //     the model produced but never sent (ghosting). Fall through: the
  //     stripped prose is forwarded by the length check below (markers empty →
  //     markerSetCoversFinal=false → not suppressed → caller posts it).
  // A final WITHOUT a trailing sentinel keeps the pure length-based behavior.
  const visibleFinalText = turn.finalText === undefined
    ? undefined
    : stripTrailingOaiMemoryCitation(turn.finalText);
  // transcript 例外：那里 prose 就是本轮答案，模型习惯性在末尾补 sentinel
  // （提示词仍教它）不该让整轮答案消失。剥掉 sentinel 后交给下面的重复判定。
  if (replyDelivery !== 'transcript'
      && visibleFinalText !== undefined
      && hasTrailingBridgeSentinelLine(visibleFinalText)
      && markersInWindow.length > 0) {
    return true;
  }
  // Compare the SENTINEL-STRIPPED final against send markers: a prose+sentinel
  // final is delivered as the stripped prose (callers strip before send), so the
  // length used for the material-longer check must match what actually posts —
  // otherwise the trailing sentinel line inflates the final past a same-content
  // `botmux send` and defeats dedup.
  const gatedFinal = visibleFinalText === undefined
    ? undefined
    : stripTrailingMemoryCitationAndSentinel(visibleFinalText);
  if (replyDelivery === 'transcript') {
    return markerSetDuplicatesFinal(markersInWindow, gatedFinal);
  }
  return markerSetCoversFinal(legacyOrFinalMarkers, gatedFinal)
    || (gatedFinal !== undefined
      && normaliseForFingerprint(gatedFinal).length > 0
      && markerSetDuplicatesFinal(explicitNonFinalMarkers, gatedFinal));
}

/** Preserve legacy unclassified deliveries, but never treat an explicitly
 * classified progress/supplement (including a managed-card snapshot) as final.
 * Attribution and delivery-mode checks still belong to shouldSuppressBridgeEmit. */
function completedDeliveryMarkers(markers: readonly BridgeSendMarker[]): BridgeSendMarker[] {
  return markers.filter(marker =>
    marker.responseKind !== 'progress' && marker.responseKind !== 'auxiliary'
    && marker.replyCardResponseKind !== 'progress' && marker.replyCardResponseKind !== 'auxiliary');
}

/** Some structured CLIs can report a durable completed turn while their
 * terminal event carries no final text. If there was no attributable successful
 * `botmux send` / `botmux report`, silently completing leaves the Lark thread with no
 * visible outcome. Emit a diagnostic fallback only for that narrow case.
 *
 * Scope note (shared path): this gate feeds worker.ts:emitReadyCodexTurns,
 * which is shared by every structured-bridge CLI (Codex / Traex / Cursor /
 * Antigravity / Pi / Grok / Hermes / Mtr / Coco). In practice these structured
 * producers can emit an empty-finalText `assistant_final` that reaches here:
 *   - Traex — `task_complete` with an empty `last_agent_message`
 *     (terminalStatus undefined → treated as completed below);
 *   - Pi — a completed stop/length terminal with empty text;
 *   - Grok  — `turn_completed` + stop_reason `end_turn` where the post-tool
 *     buffer is empty (terminalStatus 'completed').
 * The other drainers drop empty text before enqueue (`if (!text) continue`),
 * so the fallback is unreachable for them.
 *
 * terminalStatus dependency: `undefined` is admitted as "completed" for
 * back-compat with legacy assistant_final events. This relies on Traex encoding
 * a cancel/abort as `turn_aborted` (terminalStatus 'ambiguous', excluded here)
 * rather than as an empty `task_complete`. If that fork contract ever changes,
 * a cancelled turn could surface a spurious "completed but empty" diagnostic.
 *
 * Successful current-session sends, exact-turn detours, and dispatch reports
 * share the same marker journal. Unattributed manual detours intentionally do
 * not earn suppression credit; a real worker turn remains fail-open when no
 * exact identity or bounded legacy window proves the delivery. */
export function shouldEmitEmptyCompletedBridgeFallback(
  turn: BridgeGateInput,
  nextBoundaryMs: number | undefined,
  markers: readonly BridgeSendMarker[],
  adoptMode: boolean,
  replyDelivery: 'send' | 'transcript' = 'send',
): boolean {
  if (adoptMode) return false;
  if (turn.isLocal) return false;
  if (turn.terminalStatus !== undefined && turn.terminalStatus !== 'completed') return false;
  if ((turn.finalText ?? '').trim().length > 0) return false;
  return !shouldSuppressBridgeEmit(turn, nextBoundaryMs, completedDeliveryMarkers(markers), adoptMode, replyDelivery);
}

/** 结构化失败回合补发可见错误；进度回复不能替代失败原因。 */
export function shouldEmitFailedBridgeFallback(
  turn: BridgeGateInput,
  nextBoundaryMs: number | undefined,
  markers: readonly BridgeSendMarker[],
  adoptMode: boolean,
): boolean {
  if (adoptMode) return false;
  if (turn.isLocal) return false;
  if (turn.terminalStatus !== 'failed') return false;
  // A bare sentinel is an explicit request for silence, even when the provider
  // also reports a failed terminal. Never turn that internal token into visible
  // failure content.
  if (isBridgeNothingToSendFinal(turn.finalText)) return false;
  // Keep the structured failure as an execution fact. The opt-in delivery gate
  // below may suppress its notification after an exact explicit final, but
  // progress and legacy sends must never replace the terminal failure reason.
  return true;
}

/** Shared exact-identity predicate for a confirmed `responseKind === 'final'`
 * delivery to the current thread. Used by both the experimental local
 * structured-bridge gate (`shouldSuppressStructuredFallback`, with a bounded
 * transcript window) and Remote Runner post-final failure suppression. */
export function hasDeliveredFinalBridgeMarker(
  turn: BridgeGateInput,
  markers: readonly BridgeSendMarker[],
  window?: { lowerMs: number; upperMs: number },
): boolean {
  if (!turn.turnId) return false;
  return markers.some(marker => isFinalBridgeSendMarker(marker)
    && markerMatchesExactTurn(turn, marker)
    && bridgeSendMarkerCoversOwnThread(turn, marker)
    && typeof marker.messageId === 'string' && marker.messageId.trim().length > 0
    && (window === undefined || (marker.sentAtMs >= window.lowerMs && marker.sentAtMs < window.upperMs))
    && marker.terminalIndependent !== true
    && (marker.replyCardResponseKind === undefined || marker.replyCardResponseKind === 'final'));
}

/** Failure codes that mean a turn's outbound delivery itself did not settle or
 * could not be verified, so an earlier final receipt does not prove the full
 * intended output reached the user.
 * Note: any new unconfirmed-delivery failure code must be added here so a
 * turn with uncertain outbound delivery is never suppressed. */
export const UNCONFIRMED_OUTBOUND_FAILURE_CODES: ReadonlySet<string> = new Set([
  'remote_host_delivery_unconfirmed',
  'outbound_delivery_unknown',
  'outbound_result_invalid',
  'outbound_result_oversized',
  'outbound_child_failed',
]);

const DIAGNOSTIC_CODE_RE = /(?:^|[\s`（(])([A-Za-z][A-Za-z0-9_.-]{2,63})(?:$|[\s`）)])/g;

function diagnosticMentionsUnconfirmedCode(diagnosticMessage: string | undefined): boolean {
  if (!diagnosticMessage) return false;
  for (const match of diagnosticMessage.matchAll(DIAGNOSTIC_CODE_RE)) {
    const token = match[1];
    if (token && UNCONFIRMED_OUTBOUND_FAILURE_CODES.has(token)) return true;
  }
  return false;
}

export function isUnconfirmedOutboundDeliveryFailure(
  code: string | undefined,
  diagnosticMessage?: string,
): boolean {
  if (code && UNCONFIRMED_OUTBOUND_FAILURE_CODES.has(code)) return true;
  return diagnosticMentionsUnconfirmedCode(diagnosticMessage);
}

export function shouldSuppressRemoteRunnerFailureNotice(input: {
  status: 'failed' | 'ambiguous' | 'cancelled';
  code?: string;
  message?: string;
  finalOutboundDelivered?: boolean;
}): boolean {
  if (input.status === 'cancelled') return false;
  if (input.finalOutboundDelivered !== true) return false;
  return !isUnconfirmedOutboundDeliveryFailure(input.code, input.message);
}

/** Failure fallbacks are terminal diagnostics, not another model answer. Do not
 * apply the ordinary length/preview heuristic to them. By default only the
 * adopt / isLocal / bare-sentinel gates apply. The experimental opt-in
 * additionally treats an acknowledged, explicit final for this exact
 * turn/attempt as making the notice redundant; it trusts that final and does
 * not compare it with later transcript text.
 * Execution status and retry accounting remain independent of notification. */
export function shouldSuppressStructuredFallback(
  fallbackKind: StructuredFallbackKind,
  turn: BridgeGateInput,
  nextBoundaryMs: number | undefined,
  markers: readonly BridgeSendMarker[],
  adoptMode: boolean,
  /** failed 走下面的 mode-agnostic 门禁，用不到它；non-failed 必须透传，
   *  否则 transcript 下的重复判定会退回 send 缺省的「明显更长才放行」。 */
  replyDelivery: 'send' | 'transcript' = 'send',
  /** 实验性、默认关闭（per-bot `suppressDeliveredFinalFailureNotice`）。只有显式
   *  true 才启用下面的「已送达 final」门禁；缺省与旧行为逐字一致。 */
  suppressDeliveredFinalFailureNotice = false,
): boolean {
  if (fallbackKind === 'empty_completed') {
    return shouldSuppressBridgeEmit(turn, nextBoundaryMs, completedDeliveryMarkers(markers), adoptMode, replyDelivery);
  }
  if (fallbackKind !== 'failed') {
    return shouldSuppressBridgeEmit(turn, nextBoundaryMs, markers, adoptMode, replyDelivery);
  }
  if (adoptMode || turn.isLocal || isBridgeNothingToSendFinal(turn.finalText)) return true;
  if (suppressDeliveredFinalFailureNotice !== true) return false;
  if (!turn.turnId || turn.markTimeMs === undefined) return false;
  return hasDeliveredFinalBridgeMarker(turn, markers, {
    lowerMs: turn.markTimeMs,
    upperMs: nextBoundaryMs ?? Number.POSITIVE_INFINITY,
  });
}

/** Compose a failed-turn diagnostic without replaying partial text that the
 * ordinary marker gate already classifies as delivered or deliberately kept
 * out of chat. Any retained partial text is sentinel-cleaned before the
 * diagnostic is appended, so the protocol token can never become body text. */
export function composeFailedBridgeFallbackContent(
  failureText: string,
  turn: BridgeGateInput,
  nextBoundaryMs: number | undefined,
  markers: readonly BridgeSendMarker[],
  adoptMode: boolean,
  replyDelivery: 'send' | 'transcript' = 'send',
): string {
  if (shouldSuppressBridgeEmit(turn, nextBoundaryMs, markers, adoptMode, replyDelivery)) {
    return failureText;
  }
  const visiblePartialText = bridgePostText(turn.finalText ?? '', adoptMode).trim();
  return visiblePartialText ? `${visiblePartialText}\n\n${failureText}` : failureText;
}

/** Which fallback content the worker should post for a ready structured turn.
 *  Extracted from emitReadyCodexTurns so the rate-limit skip — which depends
 *  on whether the CLI owns a dedicated structured rate-limit notification
 *  chain (Codex only today) — is testable without a live worker.
 *
 *  Rate-limit contract: a `codex_rate_limited` terminal is handed to the
 *  CLI's dedicated chain when one exists, so the generic failed fallback is
 *  skipped to avoid double-posting. A CLI WITHOUT the chain (e.g. TRAE) must
 *  fall through to the generic failed fallback — otherwise a 429 turn posts
 *  nothing at all, regressing "misleading but visible" into "silent". */
export type StructuredFallbackKind = 'failed' | 'final' | 'empty_completed' | 'none';

export function structuredFallbackKind(
  turn: BridgeGateInput & { terminalErrorCode?: string },
  nextBoundaryMs: number | undefined,
  markers: readonly BridgeSendMarker[],
  adoptMode: boolean,
  hasDedicatedRateLimitChain: boolean,
  replyDelivery: 'send' | 'transcript' = 'send',
): StructuredFallbackKind {
  const rateLimitHandled = hasDedicatedRateLimitChain
    && turn.terminalErrorCode === CODEX_RATE_LIMIT_ERROR_CODE;
  // Failure classification is mode-agnostic. Delivery suppression is a separate
  // decision below the caller's composition step; do not erase failure facts.
  if (!rateLimitHandled
    && shouldEmitFailedBridgeFallback(turn, nextBoundaryMs, markers, adoptMode)) {
    return 'failed';
  }
  if (turn.finalText && turn.finalText.trim()) return 'final';
  if (shouldEmitEmptyCompletedBridgeFallback(turn, nextBoundaryMs, markers, adoptMode, replyDelivery)) {
    return 'empty_completed';
  }
  return 'none';
}

/**
 * Explicit `botmux send --response-kind final` markers proving that THIS exact
 * `(sessionId, turnId, dispatchAttempt)` delivered its own final answer into
 * this conversation with a concrete provider `messageId` receipt.
 *
 * Deliberately unbounded on the upper clock edge: a folded follow-up's
 * `USER_INPUT` can open a successor window before this host turn's background
 * work finishes and executes `botmux send --response-kind final` under the
 * host turn's own preserved identity. Every other dimension stays fail-closed:
 * progress/auxiliary/unclassified sends, other turns, other dispatch attempts,
 * other sessions, cross-chat/other-topic detours, `terminalIndependent` sends,
 * missing `messageId` receipts, and markers before `turn.markTimeMs` never
 * qualify.
 */
export function exactDeliveredFinalBridgeSendMarkers(
  turn: BridgeGateInput,
  markers: readonly BridgeSendMarker[],
): BridgeSendMarker[] {
  if (turn.isLocal || !turn.turnId) return [];
  if (turn.markTimeMs === undefined || !Number.isFinite(turn.markTimeMs)) return [];
  const lower = turn.markTimeMs;
  return markers.filter(marker =>
    markerMatchesExactTurn(turn, marker)
    && (!turn.sessionId || marker.sessionId === turn.sessionId)
    && isFinalBridgeSendMarker(marker)
    && marker.terminalIndependent !== true
    && (marker.replyCardResponseKind === undefined || marker.replyCardResponseKind === 'final')
    && typeof marker.messageId === 'string' && marker.messageId.trim().length > 0
    && bridgeSendMarkerCoversOwnThread(turn, marker)
    && Number.isFinite(marker.sentAtMs) && marker.sentAtMs >= lower,
  );
}

/**
 * Resolve exact delivered final markers for an Antigravity host turn whose
 * `turn_aborted` came solely from a newer explicit `USER_INPUT` arriving while
 * background work was pending (`antigravity_turn_superseded`).
 *
 * When a folded follow-up arrives during background tasks, Antigravity's
 * transcript parser closes the old collecting owner with
 * `antigravity_turn_superseded`, yet the host keeps running its background
 * tasks and delivers its final answer via `botmux send --response-kind final`
 * under the host's own `(turnId, dispatchAttempt)`. Returning a non-empty
 * marker list allows the worker to settle the host as `completed`
 * (`explicit_final_delivered`) instead of falsely reporting `ambiguous` /
 * `interrupted`.
 *
 * Fail-closed on every real interruption or failure:
 *  - non-Antigravity CLIs, adopt mode, and local turns return `[]`;
 *  - any unrecovered transcript error (`endedWithError: true`) returns `[]`;
 *  - any other terminal status/code (`failed`, `structured_turn_aborted`,
 *    `antigravity_interrupted`, `cli_exit`, etc.) returns `[]`;
 *  - progress-only sends, foreign turn/attempt finals, or missing receipts
 *    return `[]`.
 */
export function resolveAntigravityFoldedHostDeliveredFinalMarkers(input: {
  cliId: string | undefined;
  adoptMode: boolean;
  endedWithError?: boolean;
  turn: BridgeGateInput & { terminalErrorCode?: string };
  markers: readonly BridgeSendMarker[];
}): BridgeSendMarker[] {
  if (input.cliId !== 'antigravity' || input.adoptMode || input.turn.isLocal) return [];
  if (input.endedWithError === true) return [];
  if (input.turn.terminalStatus !== 'ambiguous') return [];
  if (input.turn.terminalErrorCode !== ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE) return [];
  return exactDeliveredFinalBridgeSendMarkers(input.turn, input.markers);
}

/**
 * Index of the earliest managed Antigravity `antigravity_turn_superseded`
 * host turn in `ready` that must still be held in `CodexBridgeQueue` rather
 * than emitted as `ambiguous` prematurely while a folded successor is open,
 * or `-1` when the entire `ready` prefix may emit.
 *
 * Checking every entry (not only `ready[0]`) preserves strict FIFO ordering
 * when an earlier completed turn `A` sits ahead of a superseded host `B` while
 * a managed successor `C` is still running: `A` can emit immediately
 * (`ready.slice(0, deferIndex)`), while `B` and everything after it stay queued
 * until `B`'s exact final receipt lands or `C` ends.
 */
export function antigravitySupersededHostDeferIndex(input: {
  cliId: string | undefined;
  adoptMode: boolean;
  endedWithError?: boolean;
  ready: ReadonlyArray<BridgeGateInput & { terminalErrorCode?: string }>;
  remaining: ReadonlyArray<{ started: boolean; finalText?: string; isLocal?: boolean }>;
  markers: readonly BridgeSendMarker[];
}): number {
  if (input.cliId !== 'antigravity' || input.adoptMode) return -1;
  if (input.endedWithError === true) return -1;
  if (!input.remaining.some(turn => turn.started && turn.finalText === undefined && !turn.isLocal)) {
    return -1;
  }
  for (let i = 0; i < input.ready.length; i++) {
    const turn = input.ready[i];
    if (!turn || turn.isLocal) continue;
    if (turn.terminalStatus !== 'ambiguous' || turn.terminalErrorCode !== ANTIGRAVITY_TURN_SUPERSEDED_ERROR_CODE) {
      continue;
    }
    const successorFailed = input.ready.slice(i + 1).some(next => !next.isLocal
      && (next.terminalStatus === 'failed'
        || (next.terminalStatus === 'ambiguous' && next.terminalErrorCode === 'structured_turn_aborted')));
    if (successorFailed) continue;
    if (exactDeliveredFinalBridgeSendMarkers(turn, input.markers).length === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Whether `emitReadyCodexTurns` should keep a leading managed Antigravity
 * `antigravity_turn_superseded` host turn in `CodexBridgeQueue` rather than
 * emitting `ambiguous` prematurely while a folded successor is still open.
 *
 * Premature drains (`drainBridges()` at a folded follow-up's prompt_ready or
 * during the synthesis window after background tasks wake before `botmux send
 * --response-kind final` lands) would otherwise close the host as `ambiguous`
 * before its own final receipt exists. Holding only while the head lacks an
 * exact final receipt, no unrecovered error is latched, and a managed started
 * successor remains open preserves strict FIFO ordering and immediately
 * releases as soon as the final receipt lands or the folded execution ends.
 */
export function shouldDeferAntigravitySupersededHostEmit(input: {
  cliId: string | undefined;
  adoptMode: boolean;
  endedWithError?: boolean;
  ready: ReadonlyArray<BridgeGateInput & { terminalErrorCode?: string }>;
  remaining: ReadonlyArray<{ started: boolean; finalText?: string; isLocal?: boolean }>;
  markers: readonly BridgeSendMarker[];
}): boolean {
  return antigravitySupersededHostDeferIndex(input) === 0;
}
