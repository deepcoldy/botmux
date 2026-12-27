import { ANTIGRAVITY_HOOK_INSTALL } from '../hook-installer.js';
import { capabilitySlugs } from './model-catalog-json.js';
import { detectAntigravityModelCapabilities } from './antigravity-models.js';
import { existsSync, statSync, openSync, readSync, closeSync, fstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveCommand } from './registry.js';
import { statuslineHookCommand } from '../hook-command.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import { delay, scaleMs } from '../../utils/timing.js';
import { wrapBracketedPaste } from './tui-input.js';
import { stripAnsiScreenText, type ProgramStatusEvent } from '../../utils/idle-detector.js';
import { matchAntigravityBlockingPage } from '../../utils/antigravity-blocking-page.js';
import {
  cliUsageLimitEpisodeKey,
  isAntigravityNativeLimit,
  type CliUsageLimitState,
} from '../../utils/cli-usage-limit.js';
import type { CliAdapter, PtyHandle, SubmitRecheckResult, StructuredBridgeSpec, WriteInputContext } from './types.js';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { discoverAntigravitySessions } from '../../services/resumable-session-discovery.js';
import { findAntigravityConversationId, findAntigravityConversationIdByPid } from '../../services/antigravity-discovery.js';
import { antigravityLiveBinaryIsOnDiskReady } from '../../services/antigravity-live-binary.js';
import { AntigravitySessionLog, forkAntigravitySession } from '../../services/antigravity-session-fork.js';
import { antigravityModelDisallowsEffortFlag } from '../../services/codex-reasoning-effort.js';
import {
  drainAntigravityTranscript,
  antigravityFullTranscriptPath,
  antigravityTranscriptPath,
  resolveAntigravityTranscriptPath,
  hashAntigravitySubmittedText,
  hashAntigravitySubmittedTextWeak,
  extractBotmuxMessageLocationTurnId,
  normalizeAntigravitySubmittedText,
  type AntigravityTranscriptState,
} from '../../services/antigravity-transcript.js';
import {
  AntigravitySubmitLedger,
  snapshotAntigravityConversations,
  type AntigravitySubmitBaseline,
} from '../../services/antigravity-submit-ledger.js';
import {
  antigravityTerminalStateDir,
  antigravityTerminalStateName,
} from '../../services/antigravity-acp-state.js';

/**
 * Adapter for Google Antigravity CLI (`agy`).
 *
 *  Binary: `agy` (default install path: `~/.local/bin/agy`).
 *  State dir: `~/.gemini/antigravity-cli/` (Antigravity reuses the ~/.gemini
 *  home that Gemini CLI used, namespaced under that subdir).
 *
 *  Empirical findings (validated against agy 1.0.0 — May 2026 build):
 *
 *    - Boot flags from `agy --help`:
 *        --dangerously-skip-permissions  auto-approve tool calls
 *        --sandbox                       run in OS sandbox
 *        -i / --prompt-interactive       initial prompt baked into args
 *        --conversation <id>             resume by conversation UUID
 *        -c / --continue                 continue most recent conversation
 *        -p / --print                    one-shot non-interactive
 *      The earlier docs page omitted -i / --conversation; --help is the
 *      authoritative source.
 *
 *    - Submit log: `~/.gemini/antigravity-cli/history.jsonl` appends a
 *      line on every Enter:
 *        {"display":"<user input>","timestamp":<ms>,"workspace":"<cwd>"}
 *      Multi-line submits use a literal `\n` inside `display` (JSON-encoded).
 *      Same shape as Codex / CoCo history files → suitable for submit
 *      verification.
 *
 *    - Conversation transcript: `~/.gemini/antigravity-cli/brain/<id>/
 *      .system_generated/logs/transcript_full.jsonl` (line-delimited JSON,
 *      fields: step_index/source/type/status/created_at/content), next to a
 *      compact `transcript.jsonl` that cuts long fields (see
 *      services/antigravity-transcript.ts). The process-scoped native log
 *      supplies its conversationId, allowing the full USER_INPUT to prove
 *      submit ownership when history.jsonl cannot hold the complete display.
 *
 *    - Bracketed paste (`\e[200~...\e[201~`) does NOT work: agy treats the
 *      markers as literal text. Use sendText + Enter directly.
 *
 *    - Multi-line: alt+Enter (M-Enter / `\x1b\r`) is documented as soft
 *      newline (along with ctrl+j / shift+enter). Verified — sending
 *      "line1" + M-Enter + "line2" + Enter produces ONE history line with
 *      `display:"line1\nline2"`.
 *
 *  Skills: agy 1.5.x discovers global skills from `~/.gemini/config/skills/
 *  <name>/SKILL.md` (listed under "Available skills" in its system prompt,
 *  verified on 1.5.12; 1.0.0 only loaded plugin bundles). That is `skillsDir`,
 *  so the built-in catalog — botmux-ask included — reaches agy sessions the
 *  same way as codex/opencode (prompt mode by default, files in global mode).
 *
 *  Questions to the user (agy 1.5.12):
 *    - `ask_question` (main agent and subagents) is taken over by a
 *      PreToolUse hook in `~/.gemini/config/hooks.json` (hook-installer
 *      `antigravity-hooks`, core/ask-hook/antigravity.ts): a Lark question
 *      card, the answer back as the hook's deny reason; the picker never
 *      opens. botmux-ask stays installed as the fallback for when the hook
 *      cannot take it (it fails open to agy's own picker).
 *    - agy's own pickers that can still come up — the question picker
 *      (hook unavailable) and the tool permission dialog — are the
 *      `antigravity` stuck-page family: queued input and raw passthrough
 *      commands are held off them (utils/antigravity-blocking-page.ts).
 *    - A plan artifact with RequestFeedback does not block the composer: agy
 *      only shows "N artifact · /artifact to review" in its footer, and the
 *      next message reaches the model.
 */

const ANTIGRAVITY_NON_MODAL_ARTIFACT_REVIEW_MSG = 'Approve plan';

/**
 * Translate Antigravity CLI's non-modal artifact-review OSC 7501 report
 * (`state=blocked:kind=permission:msg="Approve plan"`) into a root-only
 * `clear-root` action so IdleDetector retracts only the root record and hands
 * turn settlement back to the authoritative screen + transcript path when no
 * child records remain busy.
 *
 * In `agy` (`termstatus.Derive`), any artifact created with
 * `RequestFeedback: true` causes the turn to end with `blocked / permission /
 * "Approve plan"` instead of `done`/`idle`, even though the CLI never opens a
 * modal dialog — it renders the idle `>` composer with a non-modal
 * `N artifact · /artifact to review` hint and accepts ordinary user replies.
 * Keeping that event as `blocked` deadlocks quiet-final delivery, idle probes,
 * `--resume` startup, and follow-up input.
 *
 * Fail-closed guards:
 * - Root reports only (`event.id === undefined`) — never normalizes child events,
 *   and `clear-root` preserves any active child records (`working`/`blocked`)
 *   and `evictedBusyIds` instead of wiping the whole status table.
 * - Exact `blocked` + `kind === 'permission'` + trimmed `msg === 'Approve plan'`
 *   (real tool approvals `"Approve ..."`, `"Approve subagent action"`,
 *   `"Trust this folder?"`, `auth`, `question`, and bare `permission` without
 *   `msg` stay `blocked`).
 * - If an authoritative screen capture shows an actual blocking modal page
 *   (`matchAntigravityBlockingPage(screen)`), keep `blocked` intact.
 * - Retracts root authority (never synthesizes `done`/`idle`), so no premature
 *   `idle` edge fires before the screen/transcript proves the turn settled.
 */
export function normalizeAntigravityProgramStatusEvent(
  event: ProgramStatusEvent,
  ctx?: { getCurrentScreen?: () => string },
): ProgramStatusEvent | { readonly action: 'clear-root'; readonly app?: string } {
  if (
    event.id !== undefined
    || event.state !== 'blocked'
    || event.kind !== 'permission'
    || event.msg?.trim() !== ANTIGRAVITY_NON_MODAL_ARTIFACT_REVIEW_MSG
  ) {
    return event;
  }
  try {
    const screen = ctx?.getCurrentScreen?.();
    if (screen && matchAntigravityBlockingPage(screen)) {
      return event;
    }
  } catch {
    // Capture failure falls through to `clear-root`, which still preserves
    // active child records and requires screen/transcript settlement.
  }
  return { action: 'clear-root', ...(event.app ? { app: event.app } : {}) };
}

/** First agy release whose OSC 7501 reports are enabled by botmux:
 *  1.4.0 introduced OSC 7501 (`AGY_CLI_OSC7501=on` / `AGY_CLI_OSC7501_MESSAGES=brief`),
 *  and 1.5.10 fixed premature `done` while waiting for background subagents/tasks
 *  (daemon tasks such as dev servers do not count). Older/unknown versions keep
 *  the screen + transcript path unchanged. */
export const ANTIGRAVITY_PROGRAM_STATUS_MIN_VERSION = '1.5.10';

/** Global passthrough commands that unconditionally open an interactive TUI
 *  modal in Antigravity (`esc Close`, never returning output to IM) and steal
 *  keyboard focus until `Esc` is pressed — wedging all subsequent IM messages
 *  behind `submit_unconfirmed`. Verified on agy 1.5.22:
 *    - `/usage`   → UsageModel ("Models & Quota")
 *    - `/context` → ContextModel
 *    - `/mcp`     → MCPModel
 *    - `/diff`    → DiffModel */
export const ANTIGRAVITY_EXCLUDED_PASSTHROUGH_COMMANDS: readonly string[] = [
  '/usage',
  '/context',
  '/mcp',
  '/diff',
];

/** Antigravity passthrough commands that open a blocking interactive selector
 *  when sent WITHOUT arguments, while executing safely inline when given
 *  arguments. Verified in a real PTY on agy 1.5.22 with the authenticated
 *  fleet HOME (the production state):
 *    - `/model`  (bare → Switch Model selector; `/model <name>` → inline switch)
 *    - `/effort` (bare → Set Effort selector; `/effort <level>` → inline set)
 *    - `/plugin` (bare → Plugins modal; `/plugin list` → inline plugin list)
 *  All three bare modals steal focus and wait for `esc`, so their content
 *  never reaches Lark and later messages wedge behind them (same failure
 *  shape as the excluded four). Note: an isolated HOME with invalid/dummy
 *  credentials runs a degraded CLI where bare `/plugin` answers
 *  `Unknown command` and bare `/effort` only prints a hint — that probe
 *  environment does not match the authenticated bots this adapter serves;
 *  do not narrow this list from degraded-session observations alone. */
export const ANTIGRAVITY_ARG_REQUIRED_PASSTHROUGH_COMMANDS: readonly string[] = [
  '/model',
  '/effort',
  '/plugin',
];

const HISTORY_PATH = join(homedir(), '.gemini', 'antigravity-cli', 'history.jsonl');

function currentFileSize(path: string): number {
  if (!existsSync(path)) return 0;
  try { return statSync(path).size; } catch { return 0; }
}

/** Size of a file known to exist, or undefined when it cannot be measured
 *  (a proof baseline must not mistake that for an empty file). */
function measuredFileSize(path: string): number | undefined {
  try { return statSync(path).size; } catch { return undefined; }
}

/** `existsSync` collapses EACCES/EIO/replace races into false. When the path
 * resolver found no transcript, only two confirmed ENOENT results prove that
 * a known conversation has no log yet; anything else is an unknown baseline. */
function antigravityTranscriptExistenceUnknown(conversationId: string, brainDir?: string): boolean {
  for (const path of [antigravityFullTranscriptPath(conversationId, brainDir), antigravityTranscriptPath(conversationId, brainDir)]) {
    if (!path) continue;
    try {
      statSync(path);
      // The resolver said missing but stat now sees an entry: a race, not proof
      // that the transcript was created after this submit.
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return true;
    }
  }
  return false;
}

/** agy's `(*History).Append` (1.5.12): `display = strings.TrimSpace(input)`;
 *  over 8192 bytes it keeps the first 8192 raw bytes plus `…`, and the JSON
 *  encoder turns the 1–3 bytes of a character cut at the boundary into U+FFFD
 *  (3 bytes each). A truncated display is therefore 8195..8201 UTF-8 bytes
 *  ending in `…` — 5 of 6 botmux writes in one 2026-12-14 session, every one of
 *  them reported "submit not confirmed" because only an exact match counted. */
const HISTORY_DISPLAY_LIMIT_BYTES = 8192;
const HISTORY_TRUNCATION_MARK = '…';
/** Bytes of the input compared against a truncated display: clear of the
 *  boundary where a split character became U+FFFD. */
const HISTORY_TRUNCATED_PREFIX_BYTES = HISTORY_DISPLAY_LIMIT_BYTES - 4;

/** The submitted content as history.jsonl's `display` records it, normalized
 *  the way submit attribution compares agy's records. */
function historyMarker(content: string): string {
  return normalizeAntigravitySubmittedText(content.trim());
}

/** The longest prefix of `text` that fits in `maxBytes` UTF-8 bytes without
 *  splitting a character. */
function utf8PrefixWithin(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/** Whether history.jsonl gained a line, after `fromByte`, recording `content`.
 *  Lines are parsed rather than substring-matched, so the encoder's escaping
 *  (`\u003c`, U+FFFD replacement) cannot defeat the comparison. A line naming
 *  a conversation other than `conversationId` (when both are known) never
 *  matches a truncated head.
 *
 *  A truncated head is only accepted from a pane-private history file
 *  (`allowTruncatedHead`, agy launched with its own `--app_data_dir`): in the
 *  shared global history, concurrent panes' inputs routinely share their first
 *  8 KiB of botmux boilerplate and chat context, so a sibling's line could
 *  confirm this write. */
interface HistoryMatchScope {
  conversationId?: string;
  allowTruncatedHead?: boolean;
}

/** `exact`: the full normalized display equals the submitted text.
 *  `truncated`: only the 8 KiB head matches an agy-truncated display; that head
 *  is not a unique fingerprint (two distinct long prompts can share it), so
 *  callers must not treat it as sole attribution evidence outside the
 *  serialization-safe in-band poll. */
type HistoryDeltaMatch = 'exact' | 'truncated';

function historyDeltaContains(
  path: string, fromByte: number, content: string, scope: HistoryMatchScope = {},
): HistoryDeltaMatch | null {
  const { conversationId } = scope;
  let size: number;
  try {
    if (!existsSync(path)) return null;
    size = statSync(path).size;
  } catch { return null; }
  if (size <= fromByte) return null;
  const len = size - fromByte;
  const buf = Buffer.alloc(len);
  let fd: number | undefined;
  try {
    // open/read are not fenced by the stat above: a rotation/replacement can
    // turn the path into a directory (EISDIR), drop permissions (EACCES) or
    // unlink it (ENOENT) between the two calls. A throw here used to escape
    // isSessionBusy() straight into the idle-probe timer and kill the worker;
    // an unreadable history is "no confirmation evidence", never a fatal error.
    fd = openSync(path, 'r');
    readSync(fd, buf, 0, len, fromByte);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* fd already closed */ }
    }
  }
  const exact = historyMarker(content);
  const trimmed = content.trim();
  const truncatedHead = scope.allowTruncatedHead && Buffer.byteLength(trimmed, 'utf8') > HISTORY_DISPLAY_LIMIT_BYTES
    ? normalizeAntigravitySubmittedText(utf8PrefixWithin(trimmed, HISTORY_TRUNCATED_PREFIX_BYTES))
    : undefined;
  let truncatedHit = false;
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.includes('"display"')) continue;
    let rec: any;
    try { rec = JSON.parse(line); } catch { continue; }
    if (typeof rec?.display !== 'string') continue;
    const display: string = rec.display;
    if (historyMarker(display) === exact) return 'exact';
    if (truncatedHead === undefined || !isTruncatedHistoryDisplay(display)) continue;
    if (conversationId && typeof rec.conversationId === 'string' && rec.conversationId
      && rec.conversationId.toLowerCase() !== conversationId.toLowerCase()) continue;
    if (normalizeAntigravitySubmittedText(display).startsWith(truncatedHead)) truncatedHit = true;
  }
  return truncatedHit ? 'truncated' : null;
}

/** A display agy cut at its byte limit: 8192 raw bytes (the last 1–3 of which
 *  may each have become a 3-byte U+FFFD) plus `…`. */
function isTruncatedHistoryDisplay(display: string): boolean {
  if (!display.endsWith(HISTORY_TRUNCATION_MARK)) return false;
  const bytes = Buffer.byteLength(display, 'utf8') - Buffer.byteLength(HISTORY_TRUNCATION_MARK, 'utf8');
  // A cut 4-byte character leaves 3 bytes → three U+FFFD = 9 bytes, +6 over.
  return bytes >= HISTORY_DISPLAY_LIMIT_BYTES && bytes <= HISTORY_DISPLAY_LIMIT_BYTES + 6;
}

const HISTORY_POLL_MS = 100;

/** Result of the in-band history poll. `ownedCid` is set when a truncated-head
 *  hit was corroborated by this submit's own full-text USER_INPUT claim. */
interface HistoryPollResult {
  kind: HistoryDeltaMatch;
  ownedCid?: string;
}

async function waitForHistoryAppend(
  path: string, fromByte: number, marker: string, timeoutMs: number, scope: HistoryMatchScope = {},
  onTruncatedOwned?: () => string | undefined,
): Promise<HistoryPollResult | null> {
  // Count poll attempts, don't use Date.now()+budget. Under load the event
  // loop slips; a wall deadline expires while `delay()` callbacks are still
  // queued, so a history line that landed in-budget is missed and the
  // worker shows a false "submit not confirmed". Same number of delay(100)
  // waits as the unscaled timeout.
  const polls = Math.max(1, Math.round(timeoutMs / HISTORY_POLL_MS));
  for (let i = 0; i < polls; i++) {
    const kind = historyDeltaContains(path, fromByte, marker, scope);
    if (kind === 'exact') return { kind };
    if (kind === 'truncated') {
      // A truncated head is not a unique fingerprint; keep polling for this
      // submit's own consumption proof before accepting it in-band.
      const ownedCid = onTruncatedOwned?.();
      if (ownedCid) return { kind, ownedCid };
    }
    await delay(HISTORY_POLL_MS);
  }
  const kind = historyDeltaContains(path, fromByte, marker, scope);
  if (kind === 'exact') return { kind };
  if (kind === 'truncated') {
    const ownedCid = onTruncatedOwned?.();
    return ownedCid ? { kind, ownedCid } : { kind };
  }
  return null;
}

/** Only the four native permission placeholders prove an empty composer.
 * Allow terminal line wrapping (including a split inside a word), but never
 * accept an arbitrary draft just because it ends with the shortcut hint. */
const COMPOSER_PLACEHOLDERS = [
  'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
  'Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
  'Plan mode: research & plan only (shift+tab to cycle)',
  'Best-of-N mode: fork into parallel arms and pick a winner (shift+tab to cycle)',
];
const wrappedPlaceholder = (text: string): string => text.split(' ').map(word =>
  [...word].map(char => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(?:[ \t]*\\r?\\n[ \t]*)?'),
).join('[ \t\\r\\n]+');
const EMPTY_COMPOSER_ROW = new RegExp(`(?:>|> (?:${COMPOSER_PLACEHOLDERS.map(wrappedPlaceholder).join('|')}))`);

function isEmptyComposerRow(row: string): boolean {
  return new RegExp(`^${EMPTY_COMPOSER_ROW.source}$`).test(row);
}

const ANTIGRAVITY_CTX_USAGE_SOURCE = 'ctx[ \\t]+(?:\\d+(?:\\.\\d+)?%|\\d+(?:\\.\\d+)?[kKmMgG]?\\/\\d+(?:\\.\\d+)?[kKmMgG]?)';
const ANTIGRAVITY_DIVIDER_ROW_RE = new RegExp(`^(?:[─━]+|[─━]{2,}[ \\t]+${ANTIGRAVITY_CTX_USAGE_SOURCE}[ \\t]+[─━]{2,})$`);
const ANTIGRAVITY_BOUNDARY_DIVIDER_ROW_RE = new RegExp(`^(?:[─━]{4,}|[─━]{2,}[ \\t]+${ANTIGRAVITY_CTX_USAGE_SOURCE}[ \\t]+[─━]{2,})$`);
const ANTIGRAVITY_STRIPPED_CTX_DIVIDER_RE = new RegExp(`^${ANTIGRAVITY_CTX_USAGE_SOURCE}$`);

/** Matches both plain box-drawing dividers (`────`) and Antigravity's bottom
 *  prompt divider with an embedded context usage indicator (e.g. `──── ctx 27% ──`
 *  or `──── ctx 420k/1M ──`). */
function isAntigravityDividerRow(row: string, opts?: { minPureRuleChars?: number }): boolean {
  return opts?.minPureRuleChars === 4
    ? ANTIGRAVITY_BOUNDARY_DIVIDER_ROW_RE.test(row)
    : ANTIGRAVITY_DIVIDER_ROW_RE.test(row);
}

/** Matches a composer/status-strip separator row in both box-drawing-preserved
 *  captures and `rawSnapshot()` captures where box-drawing bars were stripped
 *  to blanks (or bare `ctx …` when the context indicator is enabled). */
function isAntigravityComposerSeparatorRow(row: string): boolean {
  return row === '' || isAntigravityDividerRow(row) || ANTIGRAVITY_STRIPPED_CTX_DIVIDER_RE.test(row);
}

/** Hard boundary while walking INSIDE the composer block toward the `>`
 *  prompt: only an intact box rule is unambiguous. A rawSnapshot() capture has
 *  already turned the bottom rule into a blank or bare `ctx …` row, but a
 *  draft continuation can be exactly such a row too — treating those as
 *  boundaries would let a draft be swallowed and classify a non-empty composer
 *  as empty. They are therefore traversed as composer content and left to the
 *  {@link isEmptyComposerRow} check. */
function isAntigravityComposerBlockBoundaryRow(row: string): boolean {
  return isAntigravityDividerRow(row);
}

/** Rule row directly ABOVE the composer `>` (the top rule). In preserved
 *  captures it is an intact box rule; in rawSnapshot it collapses to a blank.
 *  A bare `ctx …` row is NEVER a top rule — the context indicator only rides the
 *  BOTTOM rule — so it is newer output that must stop the skip (otherwise an
 *  interrupted notice buried above a ctx line would be misread as adjacent). */
function isAntigravityTopRuleRow(row: string): boolean {
  return row === '' || isAntigravityDividerRow(row);
}

/** Skip the single bottom-rule slot directly adjacent to the ready/busy footer
 *  (or to the status strip, when invoked from the strip fallback). In preserved
 *  captures the rule is one intact box row (plain or carrying `ctx …`); several
 *  consecutive intact box rows are all safe to consume because draft text can
 *  never be pure box characters. In `rawSnapshot()` captures that rule degrades
 *  to one blank row or one bare `ctx …` token; such a degraded row is accepted
 *  AT MOST ONCE, as the unique slot, and never again — anything above it is
 *  composer/draft content (a draft can itself be a blank or `ctx 27%` line). */
function skipAntigravityBottomDividerRows(rows: readonly string[], cursor: number): number {
  let pos = cursor;
  let slotConsumed = false;
  while (pos > 0) {
    const row = rows[pos - 1]!;
    if (isAntigravityDividerRow(row)) {
      pos--;
      slotConsumed = true;
      continue;
    }
    if (!slotConsumed && (row === '' || ANTIGRAVITY_STRIPPED_CTX_DIVIDER_RE.test(row))) {
      pos--;
      slotConsumed = true;
      continue;
    }
    break;
  }
  return pos;
}

// Native agy errors end at an empty composer without the normal shortcuts
// footer. Error ID anchors this to the CLI's error layout, rather than any
// bare `>` in tool output, a draft or a permission menu.
const ERROR_COMPOSER_TAIL_ROW = `(?:[─━ \\t]*|[─━]{2,}[ \\t]+${ANTIGRAVITY_CTX_USAGE_SOURCE}[ \\t]+[─━]{2,}[ \\t]*)`;
const ERROR_COMPOSER_PATTERN = new RegExp(`(?:^|\\n)[ \\t]*Error ID:[ \\t]*([a-zA-Z0-9][a-zA-Z0-9-]*)[ \\t]*\\r?\\n[─━ \\t\\r\\n]*${EMPTY_COMPOSER_ROW.source}[ \\t]*(?:\\r?\\n${ERROR_COMPOSER_TAIL_ROW})*$`);

/** Structural fallback for the footerless native error composer after
 *  rawSnapshot() removed the box rules. The preserved regex needs visible box
 *  characters; here the bottom rule survives only as a blank row or one bare
 *  `ctx …` row.
 *
 *  The raw text is lossy and cannot always distinguish an empty composer with a
 *  ctx rule from an indented ctx draft followed by a plain rule (both collapse
 *  to the same `>` + `ctx …` tail). We therefore accept the ctx tail only when
 *  the composer row itself is a deterministic native empty-composer placeholder
 *  (the four mode hints). A bare `>` plus a bare-ctx tail stays fail-closed. A
 *  plain rule collapses to a blank tail, which is unambiguous and accepted. */
function matchRawAntigravityErrorComposer(plain: string): { id: string; index: number } | undefined {
  if (!plain.includes('Error ID:')) return undefined;
  const lines = plain.split('\n');
  const offsets: number[] = new Array(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    offsets[i] = offset;
    offset += lines[i]!.length + 1;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^[ \t]*Error ID:[ \t]*([a-zA-Z0-9][a-zA-Z0-9-]*)[ \t]*$/.exec(lines[i]!);
    if (!m) continue;
    // Locate the composer block. A native placeholder may wrap across several
    // rows on a narrow pane; join up to 3 trimmed rows and reuse the same strict
    // empty-composer matcher as the preserved path.
    let composerStart = -1;
    let composerEnd = -1;
    const searchLimit = Math.min(lines.length, i + 8);
    for (let j = i + 1; j < searchLimit && composerStart < 0; j++) {
      const first = lines[j]!.trim();
      if (first === '') continue;
      if (!isEmptyComposerRow(first)) {
        let matched = false;
        for (let span = 2; span <= 3 && j + span - 1 < lines.length; span++) {
          const block = lines.slice(j, j + span).map(line => line.trim()).join('\n');
          if (isEmptyComposerRow(block)) {
            composerStart = j;
            composerEnd = j + span - 1;
            matched = true;
            break;
          }
        }
        if (matched) break;
        // A non-blank, non-rule row that cannot start a composer block means
        // we have left the error layout; stop looking.
        if (!/^[─━\s]*$/.test(lines[j]!)) break;
      } else {
        composerStart = j;
        composerEnd = j;
      }
    }
    if (composerStart < 0) continue;
    const composerIsPlaceholder = lines[composerStart]!.trim() !== '>';
    const tail = lines.slice(composerEnd + 1).map(line => line.trim());
    let end = tail.length;
    while (end > 0 && tail[end - 1] === '') end--;
    const nonEmpty = tail.slice(0, end).filter(line => line !== '');
    if (nonEmpty.length > 1) continue;
    if (nonEmpty.length === 1) {
      if (!ANTIGRAVITY_STRIPPED_CTX_DIVIDER_RE.test(nonEmpty[0]!)) continue;
      // Bare `>` + bare ctx is the irreducible ambiguity; only a native
      // placeholder on the composer row proves the composer is empty.
      if (!composerIsPlaceholder) continue;
    }
    return { id: m[1]!, index: offsets[i]! };
  }
  return undefined;
}

function findAntigravityErrorComposer(plain: string): { id: string; index: number } | undefined {
  const match = ERROR_COMPOSER_PATTERN.exec(plain);
  if (match) return { id: match[1]!, index: match.index };
  return matchRawAntigravityErrorComposer(plain);
}

function testAntigravityErrorComposer(plain: string): boolean {
  return findAntigravityErrorComposer(plain) !== undefined;
}

const ANTIGRAVITY_BUSY_FOOTER_RE = /^[ \t]*esc to cancel(?:\s|$)/im;

/** An agy task footer is positive work evidence; unrelated PTY/syslog output
 * alone is not proof that a native quota refusal recovered. */
export function isAntigravityWorkingScreen(screen: string): boolean {
  return ANTIGRAVITY_BUSY_FOOTER_RE.test(stripAnsiScreenText(screen));
}

const PROACTIVE_FEEDBACK_HEADER_RE = /^How's the CLI experience so far\?/i;
const PROACTIVE_FEEDBACK_OPTIONS_RE = /\[1\]\s+\S+.*\[2\]\s+\S+.*\[3\]\s+\S+.*\[0\]\s+\S+/;

/** Detect agy's inline ProactiveFeedbackModel survey ("How's the CLI experience
 *  so far? Help us improve:" + `[1] ... [2] ... [3] ... [0] ...`) at the tail
 *  of the viewport. While active, agy silently drops tea.PasteMsg and consumes
 *  the trailing Enter only to dismiss itself.
 *
 *  Tail-anchored on the idle footer: the last row must be `? for shortcuts`,
 *  and walking up from it (over blank rows, separators and, for layouts that
 *  keep it, one empty composer row) the next content rows must be the options
 *  row and then the header. agy 1.5.12 replaces the `>` composer with the
 *  survey, so the header/options sit directly above the footer; requiring an
 *  empty composer there made this guard never fire on the real widget
 *  (2026-12-14). A running turn ends in `esc to cancel`, so survey-shaped text
 *  quoted by model output while busy never reads as the live widget (Escape
 *  there would cancel the turn), and survey text in upper scrollback above
 *  other output does not either. */
export function isAntigravityProactiveFeedbackScreen(screen: string): boolean {
  if (!screen) return false;
  const rows = stripAnsiScreenText(screen)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(row => row.trim());
  let end = rows.length;
  while (end > 0 && rows[end - 1] === '') end--;
  if (end === 0 || !/^\? for shortcuts(?:\s|$)/.test(rows[end - 1]!)) return false;
  // Consume the single bottom-rule slot directly above the footer first. In
  // rawSnapshot that rule can collapse to a bare `ctx …` row; this is the ONLY
  // position where a bare ctx is a legitimate separator. Above the slot, a bare
  // ctx is composer/draft or quoted output and must stop the match — otherwise
  // a quoted survey header/options in scrollback plus a ctx-shaped draft would
  // read as the live widget and trigger a spurious Escape.
  const firstCandidate = skipAntigravityBottomDividerRows(rows, end - 1) - 1;
  let sawOptions = false;
  // When a `● …` status-strip head is crossed going up, the next row above it is
  // the composer/survey-bottom rule (a SECOND rule slot in strip layouts). In
  // rawSnapshot that slot collapses to a bare ctx row; consume exactly that one
  // row. Any further bare ctx above it is composer/draft text and must stop.
  let pendingSlotAboveStrip = false;
  for (let i = firstCandidate, visited = 0; i >= 0 && visited < 12; i--, visited++) {
    const row = rows[i]!;
    if (pendingSlotAboveStrip) {
      pendingSlotAboveStrip = false;
      // Only an intact rule or its blank raw collapse is the slot divider. A
      // bare ctx row is ambiguous with a ctx draft and must block the match.
      if (isAntigravityDividerRow(row) || row === '') continue;
      // No rule slot there; evaluate this row normally below.
    }
    if (/^●\s+\S/.test(row)) {
      pendingSlotAboveStrip = true;
      continue;
    }
    if (isAntigravityTopRuleRow(row)) continue;
    // Layouts with a background task/subagent strip place a bounded `● …`
    // status row (and its wrapped continuations) between the composer/survey
    // and the footer. Skip only that native strip; arbitrary model output
    // still has to satisfy the strict header/options adjacency below.
    if (isAntigravityFooterStatusRow(row)) continue;
    if (sawOptions) return PROACTIVE_FEEDBACK_HEADER_RE.test(row);
    if (PROACTIVE_FEEDBACK_OPTIONS_RE.test(row)) {
      sawOptions = true;
      continue;
    }
    if (isEmptyComposerRow(row)) continue;
    return false;
  }
  return false;
}

/** A native footer status-strip row: the `●` task/subagent line or a wrapped
 *  continuation carrying only counts / mode tokens. Kept narrow so quoted
 *  survey text in model output is not swallowed. */
function isAntigravityFooterStatusRow(row: string): boolean {
  if (/^●\s+\S/.test(row)) return true;
  return ANTIGRAVITY_FOOTER_WRAP_CONT_RE.test(row) || ANTIGRAVITY_FOOTER_TASKS_RE.test(row)
    || ANTIGRAVITY_FOOTER_SUBAGENTS_RE.test(row);
}

const ANTIGRAVITY_FOOTER_START_RE = /^(?:\? for shortcuts|esc to cancel)(?:\s|$)/i;
const ANTIGRAVITY_FOOTER_TASKS_RE = /(?:^|·|\s)(\d+)\s+task\(s\)(?:\s|$|·)/i;
const ANTIGRAVITY_FOOTER_SUBAGENTS_RE = /(?:^|·|\s)(\d+)\s+subagent(?:\(s\)|s)?(?:\s|$|·)/i;
const ANTIGRAVITY_FOOTER_WRAP_CONT_RE = /^(?:·|\/(?:tasks|artifact)\b|\d+\s+(?:task\(s\)|subagent(?:\(s\)|s)?)(?=\s|$|·)|(?:task\(s\)|subagent(?:\(s\)|s)?)(?=\s|$|·))/i;
const ANTIGRAVITY_FOOTER_WRAP_TEXT_RE = /^(?:gemini\b|auto\b|accept-edits\b|plan\b|best-of-n\b|(?:low|medium|high|xhigh)(?=\s|$|·))/i;
const MAX_FOOTER_STATUS_STRIP_ROWS = 6;
const MAX_FOOTER_TAIL_SCAN_ROWS = 4;

/** 跳过原生输入框与页脚之间可选的 `● ...` 后台任务/子代理状态条（最多 6 行，且上方须有分隔线或空行边界）。
 *  返回状态条之前的游标位置；若当前尾部并非状态条则返回 `undefined`。 */
function skipAntigravityStatusStripBefore(rows: readonly string[], cursor: number): number | undefined {
  let stripEnd = cursor;
  while (stripEnd > 0 && isAntigravityComposerSeparatorRow(rows[stripEnd - 1]!)) stripEnd--;
  if (stripEnd === 0 || stripEnd === cursor) return undefined;
  let stripStart = stripEnd;
  while (
    stripStart > 0
    && !isAntigravityComposerSeparatorRow(rows[stripStart - 1]!)
    && stripEnd - stripStart < MAX_FOOTER_STATUS_STRIP_ROWS
  ) {
    stripStart--;
  }
  // The upper boundary must be a real rule: an intact box divider, or the blank
  // its collapse leaves in rawSnapshot. A bare `ctx …` row is NOT accepted
  // here — in raw it is indistinguishable from a ctx-shaped draft sitting
  // directly above a `●` draft, and consuming it as a slot would release the
  // write fence over a non-empty composer.
  if (stripStart === 0 || !isAntigravityTopRuleRow(rows[stripStart - 1]!)) return undefined;
  const stripRows = rows.slice(stripStart, stripEnd);
  if (stripRows.length === 0 || !/^●\s+\S/.test(stripRows[0]!)) return undefined;
  if (stripRows.some(row => /^[>⎿]/.test(row))) return undefined;
  return stripStart;
}

export interface AntigravityFooterCounts {
  tasks: number;
  subagents: number;
}

export interface AntigravityFooterEvidence {
  /** 尾部完整可分类时的权威计数；只有它可以清零显示或释放工作态。 */
  counts?: AntigravityFooterCounts;
  /** 有界原生页脚中可见的计数。遮挡帧只能用于 fail-closed，不能用于清零。 */
  visibleCounts?: AntigravityFooterCounts;
}

function extractAntigravityFooterCountFields(footerRows: readonly string[]): AntigravityFooterCounts {
  const spacedText = footerRows.join(' ');
  const compactText = footerRows.length > 1 ? footerRows.join('') : spacedText;
  const taskMatch = ANTIGRAVITY_FOOTER_TASKS_RE.exec(spacedText) ?? ANTIGRAVITY_FOOTER_TASKS_RE.exec(compactText);
  const subagentMatch = ANTIGRAVITY_FOOTER_SUBAGENTS_RE.exec(spacedText) ?? ANTIGRAVITY_FOOTER_SUBAGENTS_RE.exec(compactText);
  const rawTasks = taskMatch ? Number(taskMatch[1]) : 0;
  const rawSubagents = subagentMatch ? Number(subagentMatch[1]) : 0;
  return {
    tasks: Number.isSafeInteger(rawTasks) && rawTasks >= 0 ? rawTasks : 0,
    subagents: Number.isSafeInteger(rawSubagents) && rawSubagents >= 0 ? rawSubagents : 0,
  };
}

/** 同时返回可安全清零的权威计数与遮挡时仅供 fail-closed 的原生页脚证据。
 *  仅认带分隔线边界（或无分隔线时具空输入框正向证据）的真实页脚；任意无法
 *  完整分类的尾部都令 `counts` 保持 undefined，但不丢弃其中有界的活跃工作证据。 */
export function parseAntigravityFooterEvidence(screen: string): AntigravityFooterEvidence {
  if (!screen) return {};
  const rows = stripAnsiScreenText(screen)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(row => row.trim());
  let end = rows.length;
  while (end > 0 && rows[end - 1] === '') end--;
  if (end === 0) return {};

  const hasValidFooterBoundary = (idx: number): boolean => {
    if (idx <= 0) return false;
    const aboveFooter = rows[idx - 1]!;
    if (isAntigravityDividerRow(aboveFooter, { minPureRuleChars: 4 })) return true;
    // PTY rawSnapshot strips box-drawing dividers to blanks (or bare `ctx …`
    // when the context indicator is enabled); without visible rule characters,
    // require positive native empty-composer evidence so prose/dialogs never
    // spoof a footer boundary.
    if (aboveFooter !== '' && !ANTIGRAVITY_STRIPPED_CTX_DIVIDER_RE.test(aboveFooter)) return false;
    return readyComposerRowAbove(rows.slice(0, idx).concat('? for shortcuts').join('\n')) !== undefined;
  };

  let footerIdx = -1;
  const scanStart = Math.max(1, end - MAX_FOOTER_TAIL_SCAN_ROWS);
  for (let i = end - 1; i >= scanStart; i--) {
    if (ANTIGRAVITY_FOOTER_START_RE.test(rows[i]!) && hasValidFooterBoundary(i)) {
      footerIdx = i;
      break;
    }
  }
  if (footerIdx <= 0) return {};

  // 在既有 4 行窗口内完整消费原生折行。续行必须以明确的计数字段、/tasks、
  // Gemini 模型或 reasoning/mode 字段起头；不能再仅凭上一行 `·` 接收任意文本。
  // 一旦遇到自定义计数，本续行组即终止，后续原生形状行也不能恢复可信证据。
  const footerRows = [rows[footerIdx]!];
  let nextIdx = footerIdx + 1;
  let prevEndsWithSep = /·\s*$/.test(rows[footerIdx]!);
  let sawTextContinuation = false;
  let stoppedAtAmbiguousCount = false;
  while (nextIdx < end) {
    const nextRow = rows[nextIdx]!;
    if (isAntigravityDividerRow(nextRow) || /^[>●⎿]/.test(nextRow)) break;
    const startsWithNativeField = ANTIGRAVITY_FOOTER_WRAP_CONT_RE.test(nextRow);
    const startsWithNativeText = ANTIGRAVITY_FOOTER_WRAP_TEXT_RE.test(nextRow);
    const nextCounts = extractAntigravityFooterCountFields([nextRow]);
    const hasActiveCount = nextCounts.tasks + nextCounts.subagents > 0;
    if (!startsWithNativeField && !startsWithNativeText) {
      stoppedAtAmbiguousCount = prevEndsWithSep && hasActiveCount;
      break;
    }
    footerRows.push(nextRow);
    sawTextContinuation ||= !startsWithNativeField;
    prevEndsWithSep = /·\s*$/.test(nextRow);
    nextIdx++;
  }
  const visibleCounts = extractAntigravityFooterCountFields(footerRows);
  if (stoppedAtAmbiguousCount) return { visibleCounts };

  // 单行自定义 statusLine 是既有支持形状；原生折行后也允许一个明确的 `●`
  // 状态行。其余未消费尾行无法与正文/弹层可靠区分，必须保持 inconclusive。
  const trailingRows = rows.slice(nextIdx, end);
  if (trailingRows.length > 1) return { visibleCounts };
  if (trailingRows.length === 1) {
    const trailing = trailingRows[0]!;
    if (trailing === '' || isAntigravityDividerRow(trailing) || /^[>⎿]/.test(trailing)) return { visibleCounts };
    if (footerRows.length > 1
      && (sawTextContinuation || !/^●\s+\S/.test(trailing))) return { visibleCounts };
  }

  return { counts: extractAntigravityFooterCountFields(footerRows), visibleCounts };
}

/** 从 Antigravity 当前视口底部的原生页脚同时解析仍在运行的后台 task 数与活跃 subagent 数。
 *  尾部不完整或无法分类时返回 undefined，调用方不得据此清零。 */
export function parseAntigravityFooterCounts(screen: string): AntigravityFooterCounts | undefined {
  return parseAntigravityFooterEvidence(screen).counts;
}

/** 从 Antigravity 当前视口底部的原生页脚解析仍在运行的后台任务与子代理总数。
 *  - 识别到页脚且带 `N task(s)` / `M subagent(s)` → 返回两者之和；
 *  - 识别到页脚但不带任何计数 → 返回 `0`（用于任务/子代理完成或取消后清零）；
 *  - 未见真实页脚（采集失败、遮罩弹层、启动中或无页脚错误态）→ 返回 `undefined`，调用方保留原值。 */
export function parseAntigravityFooterBackgroundTasks(screen: string): number | undefined {
  const counts = parseAntigravityFooterCounts(screen);
  return counts ? counts.tasks + counts.subagents : undefined;
}

/** 从 Antigravity 当前视口底部的原生页脚解析仍在运行的活跃子代理数（不含常驻 daemon task）。
 *  Antigravity 仅在子代理实际执行中显示 `N subagent(s)`，空闲可复用子代理不计入；
 *  因此可用于在 `send_message` 复用已有子代理期间保持本轮工作态，且子代理静默结束时自动清零。 */
export function parseAntigravityFooterSubagents(screen: string): number | undefined {
  return parseAntigravityFooterCounts(screen)?.subagents;
}

const ANTIGRAVITY_QUOTA_BANNER_RE = /^⚠(?:️)?[ \t]*(?:[A-Za-z][A-Za-z0-9-]*[ \t]+)?quota[ \t]+(?:reached|exceeded)\./i;

/** Extract `composer:<Error ID>` iff the live viewport ends in Antigravity's
 *  own footerless quota/error/composer layout (never model/tool output). */
export function extractAntigravityErrorComposerKey(screen: string): `composer:${string}` | undefined {
  const plain = stripAnsiScreenText(screen).replace(/\r\n/g, '\n');
  const match = findAntigravityErrorComposer(plain);
  if (!match || /esc to cancel/i.test(plain)) return undefined;
  const rows = plain.slice(0, match.index).trimEnd().split('\n');
  for (let i = rows.length - 1; i >= Math.max(0, rows.length - 8); i--) {
    const row = rows[i]!;
    if (ANTIGRAVITY_QUOTA_BANNER_RE.test(row)) {
      return `composer:${match.id}`;
    }
    if (/^[ \t]*(?:⚠|Error ID:|>|●)/.test(row)) return undefined;
  }
  return undefined;
}

export const ANTIGRAVITY_QUOTA_HISTORY_LIMIT = 32;

/** 保留最近首次见到的原生拒绝，重复帧既不改截止时间，也不改变淘汰顺序 */
export function rememberAntigravityQuota(
  history: readonly CliUsageLimitState[] | undefined,
  state: CliUsageLimitState,
): readonly CliUsageLimitState[] | undefined {
  const key = cliUsageLimitEpisodeKey(state);
  if (!isAntigravityNativeLimit(state) || !key
    || history?.some(entry => cliUsageLimitEpisodeKey(entry) === key)) {
    return history;
  }
  return [...(history?.slice(1 - ANTIGRAVITY_QUOTA_HISTORY_LIMIT) ?? []), state];
}

/** Walk the tail of a viewport (ready footer → separators → composer) and
 *  decide whether agy is parked at an EMPTY composer with its ready footer —
 *  i.e. the live TUI is demonstrably waiting for input. Returns the index of
 *  the row immediately above the composer block, or undefined when the tail does not
 *  match. One walk shared by the interruption and generic idle-composer
 *  classifiers. */
function readyComposerRowAbove(plain: string): number | undefined {
  const rows = plain.split('\n').map(row => row.trim());
  let end = rows.length;
  const skipBlankRows = (): void => {
    while (end > 0 && rows[end - 1] === '') end--;
  };
  skipBlankRows();
  if (end === 0 || !/^\? for shortcuts(?:\s|$)/.test(rows[--end])) return undefined;
  const matchComposerAbove = (cursor: number): number | undefined => {
    let pos = skipAntigravityBottomDividerRows(rows, cursor);
    const composerEnd = pos;
    // A wrapped placeholder ends above the separator; walk back only within
    // that composer block, without consuming earlier output or a draft prompt.
    while (pos > 0 && !rows[pos - 1]!.startsWith('>') && !isAntigravityComposerBlockBoundaryRow(rows[pos - 1]!)) pos--;
    if (pos === 0 || !isEmptyComposerRow(rows.slice(--pos, composerEnd).join('\n'))) return undefined;
    // The empty-composer check already passed; skip the TOP rule above `>` so
    // the returned index points at the row beyond it (interruption notice).
    // Only the intact rule or its raw blank collapse is skipped — never a bare
    // ctx content line, which would hide newer output between the notice and rule.
    while (pos > 0 && isAntigravityTopRuleRow(rows[pos - 1]!)) pos--;
    return pos - 1;
  };
  const direct = matchComposerAbove(end);
  if (direct !== undefined) return direct;
  // 存在后台任务/子代理时，Antigravity 在输入框与页脚之间插入 `● ...` 状态条；
  // 跳过该有界状态条后再校验空输入框，避免人工 Esc 打断、/fork 或额度恢复判定失效。
  const aboveStrip = skipAntigravityStatusStripBefore(rows, end);
  return aboveStrip !== undefined ? matchComposerAbove(aboveStrip) : undefined;
}

/** 正常输入框及快捷键页脚证明旧额度错误已退出；原生错误输入框没有此页脚。
 * 只检查当前视口尾部，不能用历史里的输入框证明当前状态。 */
export function isAntigravityReadyComposerScreen(screen: string): boolean {
  const plain = stripAnsiScreenText(screen).replace(/\r\n/g, '\n');
  return !isAntigravityWorkingScreen(plain) && readyComposerRowAbove(plain) !== undefined;
}

/** The normal composer still accepts /btw while agy's main turn is running. */
export function hasAntigravitySideQuestionComposer(screen: string): boolean {
  const plain = stripAnsiScreenText(screen).replace(/\r\n/g, '\n')
    .replace(/^([ \t]*)esc to cancel(?=\s|$)/gim, '$1? for shortcuts');
  return readyComposerRowAbove(plain) !== undefined
    && !/^[ \t]*┃.*Enter\/Esc to cancel/im.test(plain);
}

export interface AntigravityEligibilityScreenFailure {
  readonly detail: string;
  /** Raw newline-preserving wrapped detail lines for narrow-pane fail-closed classification. */
  readonly rawDetail: string;
}

const ANTIGRAVITY_ELIGIBILITY_HEADER_RE = /^⚠(?:️)?[ \t]+Eligibility Check[ \t]*$/;
const ANTIGRAVITY_ELIGIBILITY_DETAIL_RE = /^[ \t]*⎿[ \t]+Eligibility check failed:[ \t]*(.*)$/i;
// Only short notice blocks are supported. Longer wrapped details deliberately
// fail closed: screen text no longer authorizes failure/recovery by itself, and
// the native log remains the required authority for automatic recovery.
const ANTIGRAVITY_ELIGIBILITY_SCAN_MAX_ROWS = 8;
const ANTIGRAVITY_ELIGIBILITY_FOOTER_TAIL_MAX_ROWS = 4;

/** Anchor the Eligibility Check detector on an empty ready composer, tolerating
 *  up to 4 trailing statusLine/wrap rows below `? for shortcuts` (as rendered
 *  on `agy >= 1.5.8` when `statusLine.stack_with_default: true` or narrow panes
 *  wrap the footer). */
function eligibilityComposerRowAbove(plain: string): number | undefined {
  const direct = readyComposerRowAbove(plain);
  if (direct !== undefined) return direct;
  const rawRows = plain.split('\n');
  let end = rawRows.length;
  while (end > 0 && rawRows[end - 1]!.trim() === '') end--;
  if (end === 0) return undefined;
  const minIdx = Math.max(0, end - 1 - ANTIGRAVITY_ELIGIBILITY_FOOTER_TAIL_MAX_ROWS);
  for (let i = end - 1; i >= minIdx; i--) {
    const trimmed = rawRows[i]!.trim();
    if (/^\? for shortcuts(?:\s|$)/.test(trimmed)) {
      return readyComposerRowAbove(rawRows.slice(0, i + 1).join('\n'));
    }
    if (!trimmed) continue;
    // Do not cross a composer divider or working footer when scanning past statusLine tails.
    if (/^(?:─{10,}|>)|esc to cancel/i.test(trimmed)) return undefined;
  }
  return undefined;
}

/** Detect Antigravity's native `⚠ Eligibility Check` / `⎿ Eligibility check
 *  failed: ...` block rendered immediately above an EMPTY composer and its
 *  `? for shortcuts` ready footer.
 *
 *  Strict structural guards prevent spoofing from user prompts or model/tool
 *  output:
 *    - rejects working screens via the footer-scoped `isAntigravityWorkingScreen`
 *      (without rejecting earlier conversation text mentioning "esc to cancel");
 *    - anchors via `eligibilityComposerRowAbove` (empty composer + ready footer,
 *      tolerating stacked statusLine / wrapped footer tails);
 *    - requires the header at column 0 (echoed user prompts in agy's TUI are
 *      prefixed with `> ` or 2-space indentation);
 *    - scans only the immediately preceding notice block (bounded to 8 rows). */
export function detectAntigravityEligibilityFailureScreen(
  screen: string,
): AntigravityEligibilityScreenFailure | undefined {
  const plain = stripAnsiScreenText(screen).replace(/\r\n?/g, '\n');
  const rawRows = plain.split('\n');
  const nonEmptyTail = rawRows.filter(r => r.trim() !== '').slice(-6);
  if (nonEmptyTail.some(r => ANTIGRAVITY_BUSY_FOOTER_RE.test(r))) return undefined;
  const rowAbove = eligibilityComposerRowAbove(plain);
  if (rowAbove === undefined || rowAbove < 0) return undefined;
  let tailIdx = rowAbove;
  while (tailIdx >= 0 && rawRows[tailIdx]!.trim() === '') tailIdx--;
  if (tailIdx < 1) return undefined;

  const minScanIdx = Math.max(0, tailIdx - ANTIGRAVITY_ELIGIBILITY_SCAN_MAX_ROWS);
  let headerIdx = -1;
  for (let i = tailIdx; i >= minScanIdx; i--) {
    const raw = rawRows[i]!;
    if (ANTIGRAVITY_ELIGIBILITY_HEADER_RE.test(raw)) {
      headerIdx = i;
      break;
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Stop at prompt/tool/divider boundaries so scrollback banners above an
    // unrelated turn or assistant reply can never be matched.
    if (
      /^(?:>|●|─{10,})/.test(trimmed)
      || /^⚠(?:️)?(?:\s|$)/.test(raw)
    ) {
      return undefined;
    }
  }
  if (headerIdx < 0) return undefined;

  let detailIdx = headerIdx + 1;
  while (detailIdx <= tailIdx && rawRows[detailIdx]!.trim() === '') detailIdx++;
  if (detailIdx > tailIdx) return undefined;
  const detailMatch = ANTIGRAVITY_ELIGIBILITY_DETAIL_RE.exec(rawRows[detailIdx]!);
  if (!detailMatch) return undefined;

  const parts: string[] = [];
  const first = (detailMatch[1] ?? '').trim();
  if (first) parts.push(first);
  for (let i = detailIdx + 1; i <= tailIdx; i++) {
    const line = rawRows[i]!.trim();
    if (!line) continue;
    if (/^(?:>|●|─{10,}|⚠)/.test(line)) return undefined;
    parts.push(line.replace(/^⎿[ \t]*/, ''));
  }
  const detail = parts.join(' ').trim();
  const rawDetail = parts.join('\n').trim();
  if (!detail) return undefined;
  return { detail, rawDetail };
}

export function isAntigravityEligibilityFailureScreen(screen: string): boolean {
  return detectAntigravityEligibilityFailureScreen(screen) !== undefined;
}

/** Cancellation can leave the transcript at a tool result forever. Accept only
 * the CLI's explicit interruption notice followed immediately by an EMPTY
 * composer and its ready footer at the end of the current viewport. Old notices
 * in scrollback, a newer prompt, or a running status must not release input. */
export function isAntigravityInterruptedScreen(screen: string): boolean {
  // tmux captureViewport preserves SGR colors and normalizes rows to CRLF;
  // the PTY renderer already returns plain LF rows. Accept both backends.
  const plain = stripAnsiScreenText(screen).replace(/\r\n/g, '\n');
  if (/esc to cancel/i.test(plain)) return false;
  const rowAbove = readyComposerRowAbove(plain);
  if (rowAbove === undefined || rowAbove < 0) return false;
  return /^⎿[ \t]+Interrupted · What should Antigravity CLI do instead\?$/.test(plain.split('\n').map(row => row.trim())[rowAbove]);
}

/** The live viewport ends at an empty composer + ready footer, with no
 *  in-flight generation marker — regardless of whether an explicit
 *  "Interrupted" notice was rendered. A resumed conversation (e.g. after
 *  /close) can be parked at a fresh prompt while its transcript.jsonl still
 *  ends in a dangling USER_INPUT / PLANNER_RESPONSE(tool_calls) record from
 *  the killed turn; the transcript-only heuristic would then read "busy"
 *  forever and never release queued input. A ready composer alone cannot distinguish
 *  that stale tail from a live turn accepting type-ahead. */
export function isAntigravityIdleComposerScreen(screen: string): boolean {
  const plain = stripAnsiScreenText(screen).replace(/\r\n/g, '\n');
  if (/esc to cancel/i.test(plain)) return false;
  return readyComposerRowAbove(plain) !== undefined || testAntigravityErrorComposer(plain);
}

/** Whether the visible composer input row is EMPTY in either the idle
 *  (`? for shortcuts` footer) or busy (`esc to cancel` footer) layout. The
 *  fragment fence uses this so a fresh authoritative capture proving an empty
 *  composer can release the fence even while a turn is running (type-ahead).
 *  A non-empty draft row, a picker/permission surface or an unrecognised
 *  layout returns false (fail-closed). */
export function isAntigravityEmptyComposerScreen(screen: string): boolean {
  const plain = stripAnsiScreenText(screen).replace(/\r\n/g, '\n');
  // A selection/picker surface owns the keyboard rather than the plain composer.
  if (/[┃|].*Enter\/Esc to cancel/i.test(plain)) return false;
  // Native error layout has no shortcuts footer; ERROR_COMPOSER_PATTERN anchors
  // an EMPTY composer via the Error ID + separators + bare '>' row (the same
  // evidence isAntigravityIdleComposerScreen accepts). A draft in the error
  // composer does not match the empty-row anchor.
  if (testAntigravityErrorComposer(plain)) return true;
  // Normalise the busy footer to the ready footer so the existing composer-row
  // walker can validate the empty prompt row above it (same trick as
  // hasAntigravitySideQuestionComposer).
  const normalized = plain.replace(/^([ \t]*)esc to cancel(?=\s|$)/gim, '$1? for shortcuts');
  return readyComposerRowAbove(normalized) !== undefined;
}

/** Lifecycle readers need the freshest record, not the richest content. Agy
 * writes compact first and full 0–3ms later, so compact is authoritative for
 * turn progress; full is only a fallback for builds/files without compact. */
function resolveAntigravityBusyTranscriptPath(conversationId: string, brainDir?: string): string | null {
  const compact = antigravityTranscriptPath(conversationId, brainDir);
  if (compact && existsSync(compact)) return compact;
  const full = antigravityFullTranscriptPath(conversationId, brainDir);
  return full && existsSync(full) ? full : null;
}

/** Compact keeps the first/last ~2KiB of long values. A short head+tail thus
 * identifies the same record across compact/full without embedding file
 * locations, while distinguishing same-timestamp inputs and tool calls. */
function antigravityFingerprintValue(value: unknown): unknown {
  if (value === undefined) return null;
  let normalized = value;
  if (typeof value === 'string') {
    try { normalized = JSON.parse(value); } catch { /* ordinary text */ }
  }
  const text = typeof normalized === 'string' ? normalized : JSON.stringify(normalized);
  if (text === undefined) return null;
  return [text.slice(0, 64), text.length > 64 ? text.slice(-64) : ''];
}

function antigravityRecordFingerprint(
  rec: any,
  type: string,
  transcriptPath: string,
  inode: number,
  lineStart: number,
): string {
  if (Number.isSafeInteger(rec.step_index)) {
    return JSON.stringify([rec.step_index, type, rec.status, rec.created_at]);
  }
  const hasContentIdentity = rec.content !== undefined || Array.isArray(rec.tool_calls);
  if (rec.created_at === undefined || rec.created_at === null || rec.created_at === '') {
    if (!hasContentIdentity) {
      // No stable fields at all: position is the only safe identity. Repeated
      // empty records cannot be dismissed as though they were the old one.
      return JSON.stringify([transcriptPath, inode, lineStart, type, rec.status]);
    }
  }
  const toolCalls = Array.isArray(rec.tool_calls)
    ? rec.tool_calls.map((call: any) => [
      call?.id ?? null,
      call?.name ?? call?.function?.name ?? null,
      antigravityFingerprintValue(call?.args ?? call?.function?.arguments),
    ])
    : null;
  return JSON.stringify([
    type,
    rec.status ?? null,
    rec.created_at ?? null,
    rec.source ?? null,
    antigravityFingerprintValue(rec.content),
    toolCalls,
  ]);
}

interface AntigravityBusyObservation {
  /** Undefined only for an explicit final/cancel/error or no lifecycle record. */
  step?: string;
  /** Explicit final/cancel/error. An empty file is NOT closed evidence. */
  closed: boolean;
  /** Read from the same fd as the record, so rotation cannot pair a record
   * from one file generation with the freshness of another. */
  mtimeMs: number;
}

function antigravityReadBusyStep(transcriptPath: string): AntigravityBusyObservation | undefined {
  if (!existsSync(transcriptPath)) return undefined;
  try {
    const fd = openSync(transcriptPath, 'r');
    try {
      const stats = fstatSync(fd);
      if (stats.size === 0) return { closed: false, mtimeMs: stats.mtimeMs };

      // Expand until a lifecycle record is found. A complete checkpoint or
      // notification is not enough: the preceding tool call may be truncated
      // at this window's start and still needs a larger read.
      let chunkSize = Math.min(stats.size, 64 * 1024);

      while (chunkSize <= stats.size) {
        const buf = Buffer.alloc(chunkSize);
        readSync(fd, buf, 0, chunkSize, stats.size - chunkSize);
        const text = buf.toString('utf-8');
        const rawLines = text.split('\n');
        const candidateLines = stats.size > chunkSize ? rawLines.slice(1) : rawLines;
        let lineStart = stats.size;
        let firstTailRecord = true;
        for (let i = candidateLines.length - 1; i >= 0; i--) {
          lineStart -= Buffer.byteLength(candidateLines[i]) + (i < candidateLines.length - 1 ? 1 : 0);
          const line = candidateLines[i].trim();
          if (!line) continue;
          let rec: any;
          try {
            rec = JSON.parse(line);
          } catch {
            // A non-empty malformed physical tail can be a compact-first write
            // in progress. Never roll back to an older final and call it idle.
            if (firstTailRecord) {
              return { step: JSON.stringify(['unparsed', transcriptPath, stats.ino, lineStart, stats.size]), closed: false, mtimeMs: stats.mtimeMs };
            }
            continue;
          }
          firstTailRecord = false;

          const type = rec?.type;
          if (type === 'ERROR_MESSAGE' || type === 'ERROR') {
            return { closed: true, mtimeMs: stats.mtimeMs };
          }
          if (type === 'SYSTEM_MESSAGE') {
            const content = String(rec?.content ?? '');
            // A task callback may quote "Tool execution was canceled" while
            // sibling tools still run. Only a turn-level notice ends the turn.
            const payload = (content.match(/(?:^|\n)<SYSTEM_MESSAGE>\r?\n([^\n]*)/)?.[1] ?? content).trim();
            if (/^(?:(?:the )?user |(?:the )?(?:turn|request) (?:was )?)?(?:cancell?ed|interrupted|aborted)\b/i.test(payload)
              || /^\[Notice\] All your subagents and background tasks have been stopped due to server restart\./.test(payload)) {
              return { closed: true, mtimeMs: stats.mtimeMs };
            }
            // Non-cancel notifications do not dictate lifecycle state.
            continue;
          }
          if (type === 'CHECKPOINT' || type === 'TASK_NOTIFICATION') {
            continue;
          }
          if (type === 'PLANNER_RESPONSE' && !(Array.isArray(rec.tool_calls) && rec.tool_calls.length)) {
            return { closed: true, mtimeMs: stats.mtimeMs };
          }
          if (type === 'PLANNER_RESPONSE' || type === 'GENERIC' || type === 'USER_INPUT') {
            return { step: antigravityRecordFingerprint(rec, type, transcriptPath, stats.ino, lineStart), closed: false, mtimeMs: stats.mtimeMs };
          }
        }
        if (chunkSize >= stats.size || chunkSize >= 1024 * 1024) break;
        chunkSize = Math.min(stats.size, chunkSize * 4);
      }
      return { closed: false, mtimeMs: stats.mtimeMs };
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** Merge lifecycle freshness in both directions. Agy normally writes compact
 * first, but a failed compact write must not hide a full-only new step either.
 * Empty/no-lifecycle files never outrank evidence from their sibling. Equal-
 * freshness disagreement with any busy side stays busy and cannot be released
 * by a composer until the two views agree again. */
function antigravityConversationBusyStep(conversationId: string, brainDir?: string): { step?: string; ambiguous: boolean } {
  const observations = [antigravityTranscriptPath(conversationId, brainDir), antigravityFullTranscriptPath(conversationId, brainDir)]
    .map(path => path ? antigravityReadBusyStep(path) : undefined)
    .filter((observation): observation is AntigravityBusyObservation => observation !== undefined);
  let latest: AntigravityBusyObservation | undefined;
  let ambiguous = false;
  for (const observation of observations) {
    if (observation.step === undefined && !observation.closed) continue;
    if (!latest) {
      latest = observation;
      continue;
    }
    if (latest.step !== undefined && latest.step === observation.step) continue;
    if (observation.mtimeMs > latest.mtimeMs) {
      latest = observation;
      ambiguous = false;
      continue;
    }
    if (observation.mtimeMs < latest.mtimeMs) continue;
    if (observation.step !== undefined || latest.step !== undefined) {
      latest = {
        step: JSON.stringify(['conflict', latest.step, observation.step]),
        closed: false,
        mtimeMs: observation.mtimeMs,
      };
      ambiguous = true;
    }
  }
  return { step: latest?.step, ambiguous };
}

function antigravityBusyStep(transcriptPath: string): string | undefined {
  return antigravityReadBusyStep(transcriptPath)?.step;
}

export function isAntigravityTranscriptBusy(transcriptPath: string): boolean {
  return antigravityBusyStep(transcriptPath) !== undefined;
}

/** Whether the transcript (read from its start, up to 1 MiB) records a
 *  USER_INPUT. Only asked of a transcript created after a submit, where the
 *  first record is that submit's USER_INPUT. */
function antigravityTranscriptHasUserInput(transcriptPath: string): boolean {
  try {
    const fd = openSync(transcriptPath, 'r');
    try {
      const size = Math.min(fstatSync(fd).size, 1024 * 1024);
      if (size === 0) return false;
      const buf = Buffer.alloc(size);
      readSync(fd, buf, 0, size, 0);
      return buf.toString('utf-8').split('\n').some(line => {
        if (!line.includes('USER_INPUT')) return false;
        try { return JSON.parse(line)?.type === 'USER_INPUT'; } catch { return false; }
      });
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Whether the bytes appended after `fromByte` contain a USER_INPUT record —
 *  the start of a post-baseline turn. Background CHECKPOINT/TASK_NOTIFICATION
 *  growth and the previous turn's terminal records do not count, so the
 *  confirmed-grace growth valve only drops the time bound when a new turn is
 *  actually visible in the delta. Read failures fail closed to
 *  "no new-turn evidence" so the bounded grace keeps holding. */
function transcriptDeltaStartsNewTurn(path: string, fromByte: number): boolean {
  let size: number;
  try {
    size = statSync(path).size;
  } catch { return false; }
  if (size <= fromByte) return false;
  const len = size - fromByte;
  const buf = Buffer.alloc(len);
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    readSync(fd, buf, 0, len, fromByte);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* fd already closed */ }
    }
  }
  return buf.toString('utf8').split('\n').some((line) => {
    if (!line.includes('USER_INPUT')) return false;
    try {
      return JSON.parse(line)?.type === 'USER_INPUT';
    } catch {
      // A compact-first write may leave a partial line; the raw type tag is
      // still evidence of the record being appended.
      return line.includes('"type":"USER_INPUT"');
    }
  });
}

/** Antigravity brain transcript for zero-prompt and adopted sessions. The transcript is
 *  created lazily after the first submit, so a file born after spawn is the live turn
 *  (`birth-aware`). Its provisional trailing final lives in driver state that the worker
 *  commits on the steady-state ingest tick only. Locates the full log first and the compact
 *  log only when no full log exists (the worker moves a compact bind over at a turn
 *  boundary once the full log appears). */
export const antigravityBridgeSpec: StructuredBridgeSpec = {
  drain: (path, offset, ctx) => drainAntigravityTranscript(
    path,
    offset,
    (ctx.state as AntigravityTranscriptState | undefined) ?? {},
    {
      flushTrailingFinal: ctx.flushTrailingFinal,
      expectedTrailingFinal: ctx.expectedTrailingFinal,
      adoptMode: ctx.adoptMode,
      sharedServerMode: ctx.sharedServerMode,
      ...(ctx.sharedTurnOverlapSinceMs !== undefined
        ? { sharedTurnOverlapSinceMs: ctx.sharedTurnOverlapSinceMs }
        : {}),
      ...(ctx.knownScheduledTaskIds?.size ? { knownScheduledTaskIds: ctx.knownScheduledTaskIds } : {}),
    },
  ),
  stateCommit: 'ingest',
  locate: {
    bySessionId: (sessionId, _cwd, nativeSessionDir) =>
      resolveAntigravityTranscriptPath(sessionId, nativeSessionDir ? { brainDir: join(nativeSessionDir, 'brain') } : {}) ?? undefined,
    byPid: (pid, nativeSessionDir) => {
      const conversationsDir = nativeSessionDir ? join(nativeSessionDir, 'conversations') : undefined;
      const conversationId = findAntigravityConversationIdByPid(pid, conversationsDir);
      return conversationId
        ? resolveAntigravityTranscriptPath(conversationId, nativeSessionDir ? { brainDir: join(nativeSessionDir, 'brain') } : {}) ?? undefined
        : undefined;
    },
  },
  spawn: { sessionId: 'cli', baseline: 'birth-aware', appServerShare: true },
};

function antigravityVersionAtLeast(
  version: string | undefined,
  minMajor: number,
  minMinor: number,
  minPatch: number,
): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/.exec(version?.trim() ?? '');
  if (!match) return false;
  const [major = 0, minor = 0, patch = 0] = match.slice(1, 4).map(Number);
  return major > minMajor
    || (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch)));
}

/** Only release versions with the verified paste contract opt into the fast path. */
function supportsAntigravityBracketedPaste(version: string | undefined): boolean {
  return antigravityVersionAtLeast(version, 1, 5, 4);
}

/** Verified release baseline supporting ephemeral `--settings` JSON with
 *  `statusLine.stack_with_default: true` and quota buckets on stdin
 *  (`stack_with_default` landed in 1.0.6, statusLine quota in 1.0.8 / 1.1.12,
 *  and `--settings` is documented in 1.5.8+ and verified live on 1.5.12).
 *  Older or unknown versions skip `--settings` so they never fail on an
 *  unknown flag or hide the `? for shortcuts` ready footer. */
export function supportsAntigravityStatusline(version: string | undefined): boolean {
  return antigravityVersionAtLeast(version, 1, 5, 8);
}

/** Antigravity 1.5.15+ retains `? for shortcuts` beneath individual quota
 *  banners instead of showing a footerless error composer. Older and unknown
 *  versions keep legacy footerless detection and recovery (fail closed). */
export function supportsAntigravityReadyFooterQuota(version: string | undefined): boolean {
  return antigravityVersionAtLeast(version, 1, 5, 15);
}

/** Verified release baseline supporting `showFeedbackSurvey: false` inside
 *  ephemeral `--settings` JSON. agy 1.5.12 already ships the survey and
 *  accepts the key (verified live 2026-12-14: starts normally, while an unknown
 *  key exits 1 with `unknown setting`); its survey swallowed a botmux paste. */
export function supportsAntigravityFeedbackSurveySetting(version: string | undefined): boolean {
  return antigravityVersionAtLeast(version, 1, 5, 12);
}

/** Antigravity 1.6.0+ introduced the shared local CLI server (`agy server` /
 *  `agy remote-control` publishing `daemon/cli-server.json`) and `--server`
 *  thin-client attachment. Older or unknown versions fail closed. */
export function supportsAntigravitySharedServer(version: string | undefined): boolean {
  return antigravityVersionAtLeast(version, 1, 6, 0);
}

/** 找回被进程级 `--settings` 遮蔽的用户 Antigravity statusLine 命令。
 *  读取 `~/.gemini/antigravity-cli/settings.json` 中的 `statusLine`：
 *  仅当未显式禁用（`enabled !== false`）、未指定非 command 类型、且 `command` 非空时返回。
 *  纯函数、fail-open：文件缺失或损坏返回 `{}`。 */
export function resolveShadowedAntigravityStatusLine(
  opts?: { userSettingsPath?: string },
): { command?: string } {
  const settingsPath = opts?.userSettingsPath ?? join(homedir(), '.gemini', 'antigravity-cli', 'settings.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, 'utf-8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const sl = (parsed as Record<string, unknown>).statusLine;
  if (!sl || typeof sl !== 'object' || Array.isArray(sl)) return {};
  const o = sl as Record<string, unknown>;
  if (o.enabled === false) return {};
  if (o.type !== undefined && o.type !== 'command') return {};
  if (typeof o.command !== 'string' || o.command.trim() === '') return {};
  return { command: o.command };
}

/** Bounded post-write busy grace when Antigravity's in-band history.jsonl poll
 *  times out (e.g. large prompts over legacy M-Enter paste or slow startup).
 *  Covers the worker's 20s deferred recheck window so post-submit idle probes
 *  cannot prematurely mark prompt_ready and revoke turn authority while agy is
 *  still consuming the input buffer, while still expiring cleanly if Enter was
 *  genuinely dropped. */
export const ANTIGRAVITY_UNCONFIRMED_SUBMIT_GRACE_MS = 30_000;

export function createAntigravityAdapter(pathOverride?: string): CliAdapter {
  // resolvedBin is lazy: setup constructs adapters only to read static
  // modelChoices and must not shell out (see resolveCommand); the binary path
  // is a spawn-time concern.
  const rawBin = pathOverride ?? 'agy';
  let cachedBin: string | undefined;
  const executable = (): string => (cachedBin ??= resolveCommand(rawBin));
  const detectModelCapabilities: NonNullable<CliAdapter['detectModelCapabilities']> = options =>
    detectAntigravityModelCapabilities(executable(), options?.env);
  let sessionLog: AntigravitySessionLog | undefined;
  let stateDir: string | undefined;
  let sharedServerAttached = false;
  let awaitNativeStreamLog = false;
  let writesSinceLaunch = 0;
  let bracketedPasteSupported = false;
  // A true reattach whose pane predates the persisted launch-version record:
  // the on-disk version applies only once the live executable is proven to be
  // the on-disk binary (see antigravityLiveBinaryIsOnDisk). Undefined = no
  // proof pending.
  let reattachPasteProofVersion: string | undefined;
  // A soft-newline write stopped part-way: the composer may hold the pieces
  // that landed. The fence is owned by the write that set it (its writeInput
  // sequence id); a late proof from an OLDER write must not clear a NEWER
  // write's fence. Undefined = no fence.
  let fragmentFenceWriteId: number | undefined;
  let writeInputSeq = 0;
  let knownCliSessionId: string | undefined;
  let submitSeq = 0;
  let confirmedSubmitSeq = 0;
  let lastConfirmedSubmitAtMs = 0;
  let preSubmitTranscriptSize: number | null = null;
  // The exact transcript file the baseline size was measured from. The busy
  // resolver prefers compact once it appears, so without pinning the path a
  // full-only baseline could be compared against a smaller late compact and
  // growth would never be detected.
  let preSubmitTranscriptPath: string | null = null;
  // Viewport signature captured immediately before the latest write. A
  // cancel/error screen left over from the previous turn must not cancel the
  // new submit's grace when the viewport is unchanged.
  let preWriteScreenKey: string | null = null;
  let preWriteCancelScreen = false;
  // The submitted conversation had no transcript yet, so everything agy later
  // writes there is post-submit (see transcriptCreatedAfterSubmit in writeInput).
  let submitTranscriptCreatedAfter = false;
  let lateLogGrace: { log: AntigravitySessionLog; existing: ReadonlySet<string> } | undefined;
  let pendingUnconfirmedSubmit: {
    seq: number;
    writtenAtMs: number;
    baseByte: number;
    marker: string;
    preSize: number | null;
    prePath: string | null;
    transcriptCreatedAfter: boolean;
    pty: Pick<PtyHandle, 'cliPid' | 'cliCwd'>;
    /** This submit's ledger entry, used to attribute post-baseline USER_INPUT. */
    ledgerEntry: ReturnType<AntigravitySubmitLedger['register']> | undefined;
    /** writeInput sequence id that owns the fragment fence for this submit. */
    fragmentWriteId: number;
    /** Cold-launch sole-stream evidence captured for this write (PR #4107). */
    lateLogBaseline?: typeof lateLogGrace;
  } | undefined;
  // Only a newly launched --conversation process can inherit unfinished work
  // from a dead predecessor. A reattached process can still be doing that work.
  let coldResumeTail: { conversationId: string; step: string } | undefined;
  // Launch intent captured in buildArgs() so applySpawnOutcome() can reconcile
  // reattach-dependent state when a backend downgrades a predicted reattach to
  // a fresh cold spawn (or vice versa).
  let launchIntent: {
    predictedReattach: boolean;
    resume: boolean;
    resumeSessionId?: string;
    /** Pre-spawn EOF-anchored log cursor created when buildArgs() predicted
     *  reattach so a downgrade skips stale predecessor log lines without
     *  missing anything the fresh process writes before applySpawnOutcome(). */
    coldSessionLog?: AntigravitySessionLog;
  } | undefined;
  // Claims each USER_INPUT for at most one submit (see antigravity-submit-ledger).
  let submitLedger = new AntigravitySubmitLedger();
  const stateBrainDir = (): string | undefined => (stateDir ? join(stateDir, 'brain') : undefined);
  const stateHistoryPath = (): string => (stateDir ? join(stateDir, 'history.jsonl') : HISTORY_PATH);
  const activeSessionIdObservation = (pty: Pick<PtyHandle, 'cliPid' | 'cliCwd'>): {
    sessionId: string;
    source: 'native-log' | 'process-discovery';
  } | undefined => {
    const fromLog = sessionLog?.read().currentId;
    if (fromLog) return { sessionId: fromLog.toLowerCase(), source: 'native-log' };
    // Thin `--server` clients do NOT hold `presence/<id>.lock` fds in their own
    // `/proc/<pid>/fd` (the shared server daemon owns the lock). Never probe
    // procfs or workspace summaries; anchor directly on the bound conversationId.
    if (sharedServerAttached) {
      return knownCliSessionId
        ? { sessionId: knownCliSessionId.toLowerCase(), source: 'native-log' }
        : undefined;
    }
    // On a fresh launch (`!reattach && !(resume && resumeSessionId)`), buildArgs
    // always wires a process-scoped `--log-file` and agy creates no conversation
    // until the first prompt is submitted, while startup `ListConversations` can
    // open historical/sibling conversation `.db` files before `--log-file` is
    // created or flushed. Never probe transient startup fds — wait for this
    // process's own `--log-file` to emit `Streaming conversation <uuid>`.
    if (awaitNativeStreamLog && sessionLog) return undefined;
    // Managed sessions (`buildArgs` wired `--log-file`) must never fall back to
    // workspace summaries when `cliPid` is unset — that hijacks a concurrent or
    // historical conversation sharing the same working directory.
    const cwd = sessionLog ? undefined : pty.cliCwd;
    if (!pty.cliPid && !cwd) return undefined;
    const discovered = findAntigravityConversationId({
      pid: pty.cliPid,
      cwd,
      ...(stateDir ? {
        conversationsDir: join(stateDir, 'conversations'),
        summariesDbPath: join(stateDir, 'conversation_summaries.db'),
      } : {}),
    }) ?? undefined;
    return discovered ? { sessionId: discovered.toLowerCase(), source: 'process-discovery' } : undefined;
  };
  const activeSessionId = (pty: Pick<PtyHandle, 'cliPid' | 'cliCwd'>): string | undefined =>
    activeSessionIdObservation(pty)?.sessionId;
  const recordConfirmedSubmit = (
    pty: Pick<PtyHandle, 'cliPid' | 'cliCwd'>,
    preSize: number | null,
    transcriptCreatedAfter: boolean,
    provenCliSessionId?: string,
    prePath?: string | null,
    lateLogBaseline?: typeof lateLogGrace,
  ): string | undefined => {
    const cliSessionId = provenCliSessionId ?? activeSessionId(pty);
    lastConfirmedSubmitAtMs = Date.now();
    preSubmitTranscriptSize = preSize;
    preSubmitTranscriptPath = prePath ?? null;
    submitTranscriptCreatedAfter = transcriptCreatedAfter;
    lateLogGrace = lateLogBaseline;
    if (cliSessionId) knownCliSessionId = cliSessionId;
    return cliSessionId;
  };
  return {
    id: 'antigravity',
    mcpGateway: {
      configPath: '~/.gemini/config/mcp_config.json',
      format: 'antigravity-json',
    },
    bridgeSpec: antigravityBridgeSpec,
    // Whole ~/.gemini (oauth + antigravity-cli brain transcripts + history):
    // a directory-level readWrite bind under the sandbox so the host daemon
    // drains the same transcript the CLI writes. The worker pre-creates the
    // dir at spawn (bwrap cannot bind a missing source).
    authPaths: ['~/.gemini'],
    get resolvedBin(): string { return executable(); },
    modelChoices: CLI_MODEL_CHOICES['antigravity'],
    detectModelCapabilities,
    async detectModels(options) {
      return capabilitySlugs(await detectModelCapabilities(options));
    },

    buildArgs({ sessionId, resume, resumeSessionId, disableCliBypass, model, reasoningEffort, sharedThreadDefaults, cliVersion, reattach, reattachCliVersion, antigravityStateName, antigravityStateDir, antigravitySharedServer }) {
      submitSeq += 1;
      pendingUnconfirmedSubmit = undefined;
      lastConfirmedSubmitAtMs = 0;
      preSubmitTranscriptSize = null;
      preSubmitTranscriptPath = null;
      preWriteScreenKey = null;
      preWriteCancelScreen = false;
      const effectivePasteVersion = reattach ? reattachCliVersion : cliVersion;
      bracketedPasteSupported = supportsAntigravityBracketedPaste(effectivePasteVersion);
      reattachPasteProofVersion = reattach && !reattachCliVersion ? cliVersion : undefined;
      // A fresh process starts with an empty composer; a reattached one keeps it.
      if (!reattach) fragmentFenceWriteId = undefined;
      sharedServerAttached = antigravitySharedServer === true;
      awaitNativeStreamLog = !reattach && !(resume && resumeSessionId);
      writesSinceLaunch = 0;
      lateLogGrace = undefined;
      stateDir = antigravityStateDir;
      submitLedger = new AntigravitySubmitLedger(stateBrainDir());
      if (sharedServerAttached && (!resume || !resumeSessionId)) {
        throw new Error('Antigravity shared server attachment requires an explicit conversationId');
      }
      if (sharedServerAttached && cliVersion !== undefined && !supportsAntigravitySharedServer(cliVersion)) {
        throw new Error(`Antigravity shared server attachment requires agy >= 1.6.0 (found ${cliVersion})`);
      }
      const args: string[] = [];
      if (sharedServerAttached) {
        args.push('--server');
      }
      if (!disableCliBypass) {
        args.push('--dangerously-skip-permissions');
      }
      if (!sharedServerAttached && antigravityStateName && !reattach) {
        args.push('--app_data_dir', antigravityStateName);
      }
      const predictedReattach = Boolean(reattach);
      sessionLog = new AntigravitySessionLog(sessionId, undefined, { startAtEnd: !predictedReattach });
      const coldSessionLog = predictedReattach
        ? new AntigravitySessionLog(sessionId, undefined, { startAtEnd: true })
        : undefined;
      launchIntent = {
        predictedReattach,
        resume: Boolean(resume),
        resumeSessionId,
        coldSessionLog,
      };
      args.push('--log-file', sessionLog.path);
      // Resume: only when we have agy's own conversation UUID. We never
      // map botmux's sessionId here because agy generates its own id at
      // spawn time and ignores any value we'd pass — `--conversation`
      // strictly looks up an existing one. Without a stored cliSessionId,
      // start fresh; do NOT use `-c/--continue` because "most recent" is
      // racy when multiple botmux sessions run in parallel.
      coldResumeTail = undefined;
      if (resume && resumeSessionId) {
        const observation = !reattach ? antigravityConversationBusyStep(resumeSessionId, stateBrainDir()) : undefined;
        if (observation?.step !== undefined && !observation.ambiguous) {
          coldResumeTail = { conversationId: resumeSessionId, step: observation.step };
        }
        knownCliSessionId = resumeSessionId;
        args.push('--conversation', resumeSessionId);
      } else {
        knownCliSessionId = undefined;
      }
      // Shared-server sessions never fall back to normal bot/agent defaults:
      // only an unconsumed `sharedThreadDefaults` snapshot from first-attach
      // `newTopics: "create"` may pass `--model`/`--effort`. After ACK clears
      // `sharedThreadDefaults`, restarts leave the server-side model untouched,
      // and a partial snapshot (e.g. effort-only) never mixes in bot `model`.
      const effectiveModel = sharedServerAttached ? sharedThreadDefaults?.model : model;
      const effectiveReasoningEffort = sharedServerAttached ? sharedThreadDefaults?.reasoningEffort : reasoningEffort;
      if (effectiveModel && typeof effectiveModel === 'string' && effectiveModel.trim()) {
        args.push('--model', effectiveModel.trim());
      }
      // Final wire guard: the launch resolver normally strips effort for
      // `-thinking` ids and parenthesized-tier labels (`Gemini 4 Hydrogen (Low)`),
      // but a stale worker snapshot could still carry one. agy rejects or drops
      // `--effort` for these model names, so never emit it here.
      if (effectiveReasoningEffort && (effectiveReasoningEffort === 'low' || effectiveReasoningEffort === 'medium' || effectiveReasoningEffort === 'high')
          && !antigravityModelDisallowsEffortFlag(effectiveModel)) {
        args.push('--effort', effectiveReasoningEffort);
      }
      // statusLine（agy >= 1.5.8）：通过进程级 --settings 临时注入，不修改用户
      // ~/.gemini/antigravity-cli/settings.json；stack_with_default=true 保留
      // 默认底部栏（保证 `? for shortcuts` readyPattern 与 idle 判定不受影响）。
      // 用户原有的自定义 statusLine.command 由 worker 通过 BOTMUX_STATUSLINE_CHAIN 透传。
      if (supportsAntigravityStatusline(cliVersion)) {
        const settings: Record<string, unknown> = {
          statusLine: {
            type: 'command',
            enabled: true,
            command: statuslineHookCommand(),
            stack_with_default: true,
          },
          // The worker already delivers follow-ups to the busy composer when
          // approval bypass is enabled. Let agy consume them after its current
          // step, while keeping the approval-gated session's queue policy.
          ...(!disableCliBypass ? { queuedMessages: 'send-immediately' } : {}),
          ...(supportsAntigravityFeedbackSurveySetting(cliVersion)
            ? { showFeedbackSurvey: false }
            : {}),
        };
        args.push('--settings', JSON.stringify(settings));
      }
      // agy 1.5.4 supports -i, but its startup prompt bypasses history.jsonl.
      // Keep the same verified stdin submit path for initial and later turns.
      return args;
    },

    /** Re-derive launch-dependent capabilities and reattach assumptions from
     *  the backend's ACTUAL spawn outcome. buildArgs() decides from the
     *  predicted reattach flag and persisted launch version, but a backend can
     *  downgrade a predicted reattach to a fresh spawn (e.g. Zellij's session
     *  probe finds the session gone and starts a new one): the new process then
     *  runs the on-disk cliVersion with an empty composer, no surviving stream
     *  from the dead predecessor, and fresh cold-resume tail semantics. The
     *  worker calls this immediately after it knows `isReattach`, before any
     *  input is written. */
    applySpawnOutcome({ reattach, cliVersion, reattachCliVersion }) {
      const effectivePasteVersion = reattach ? reattachCliVersion : cliVersion;
      bracketedPasteSupported = supportsAntigravityBracketedPaste(effectivePasteVersion);
      reattachPasteProofVersion = reattach && !reattachCliVersion ? cliVersion : undefined;
      if (!reattach) {
        // A fresh process starts with an empty composer: clear any fragment
        // fence carried over from the dead predecessor when buildArgs()
        // predicted reattach.
        fragmentFenceWriteId = undefined;
      }
      if (!launchIntent) return;
      const downgradedToFresh = launchIntent.predictedReattach && !reattach;
      const upgradedToReattach = !launchIntent.predictedReattach && reattach;
      const { resume, resumeSessionId, coldSessionLog } = launchIntent;
      launchIntent = {
        predictedReattach: reattach,
        resume,
        resumeSessionId,
        coldSessionLog: undefined,
      };
      if (downgradedToFresh) {
        awaitNativeStreamLog = !(resume && resumeSessionId);
        if (coldSessionLog) sessionLog = coldSessionLog;
        coldResumeTail = undefined;
        if (resume && resumeSessionId) {
          const observation = antigravityConversationBusyStep(resumeSessionId, stateBrainDir());
          if (observation?.step !== undefined && !observation.ambiguous) {
            coldResumeTail = { conversationId: resumeSessionId, step: observation.step };
          }
        }
      } else if (upgradedToReattach) {
        awaitNativeStreamLog = false;
        coldResumeTail = undefined;
      }
    },

    resolveActiveSessionId: activeSessionId,
    resolveActiveSessionIdObservation: activeSessionIdObservation,

    forkSessionAfterReady(opts) {
      if (!sessionLog) throw new Error('Antigravity fork has no process-scoped native log');
      return forkAntigravitySession({
        sourceId: opts.sourceSessionId,
        log: sessionLog,
        sendCommand: () => opts.sendCommand('/fork'),
        isCurrent: opts.isCurrent,
        isReady: () => isAntigravityIdleComposerScreen(opts.captureScreen()),
      });
    },

    buildResumeCommand({ sessionId, cliSessionId }) {
      // Antigravity's conversation id is opaque and not derivable from
      // botmux's sessionId. Without a captured cliSessionId we can't print
      // a precise one-liner, so let the closed-session card fall back to
      // its generic note. v1 does not capture cliSessionId — added in a
      // later iteration once we wire conversation-id discovery against
      // ~/.gemini/antigravity-cli/conversations/.
      if (!cliSessionId) return null;
      if (sessionId) {
        try {
          if (existsSync(join(antigravityTerminalStateDir(sessionId), '.store-ready'))) {
            return `agy --app_data_dir ${antigravityTerminalStateName(sessionId)} --conversation ${cliSessionId}`;
          }
        } catch { /* Unsafe sessionId falls back to the shared store form. */ }
      }
      return `agy --conversation ${cliSessionId}`;
    },

    /** Import path: the submit log `~/.gemini/antigravity-cli/history.jsonl`
     *  records `{display, timestamp, workspace, conversationId}` per submit —
     *  enough to discover resumable conversations (deduped by conversationId). */
    listResumableSessions({ limit, exclude }) {
      return discoverAntigravitySessions(HISTORY_PATH, limit, exclude);
    },

    writeInputDefersPreparation: true,

    async writeInput(pty: PtyHandle, content: string, context?: WriteInputContext) {
      const writeId = ++writeInputSeq;
      if (fragmentFenceWriteId !== undefined) {
        // Lifting this mutation fence requires fresh, authoritative viewport
        // evidence. The sync captureCurrentScreen on snapshot transports (ZMX)
        // is a display-only cached history snapshot that can predate the landed
        // fragment (see backendScreenEvidenceIsAuthoritativeForMutation); without
        // an async fresh capture we stay fail-closed until a new process
        // generation resets the fence in buildArgs. The empty-composer check
        // accepts both the idle (? for shortcuts) and busy (esc to cancel)
        // layouts so busy type-ahead is not hard-refused when the composer is
        // provably empty.
        let screen: string | undefined;
        try {
          if (typeof pty.captureViewportAsync === 'function') {
            screen = await pty.captureViewportAsync();
          }
        } catch { screen = undefined; }
        if (!screen || !isAntigravityEmptyComposerScreen(screen)) {
          return { submitted: false, failureReason: 'antigravity_composer_holds_partial_input' };
        }
        // The fresh screen proves the CURRENT composer is empty; release the
        // fence regardless of which write originally owned it.
        fragmentFenceWriteId = undefined;
      }
      if (!bracketedPasteSupported && reattachPasteProofVersion !== undefined && pty.cliPid) {
        // One answer per launch: the surviving process tree does not change.
        const diskVersion = reattachPasteProofVersion;
        reattachPasteProofVersion = undefined;
        if (supportsAntigravityBracketedPaste(diskVersion)) {
          // Bounded retry absorbs a transient procfs snapshot miss (a loaded
          // host can make /proc/<pid>/exe momentarily unreadable while the
          // process is in execve or being scheduled). A definitive identity
          // mismatch still answers false immediately: the security boundary
          // is unchanged and the caller keeps the conservative line path.
          const cliPid = pty.cliPid;
          bracketedPasteSupported = await antigravityLiveBinaryIsOnDiskReady(
            cliPid, executable(),
          );
        }
      }
      if (bracketedPasteSupported) {
        // ESC can terminate a paste frame and turn payload into live keys.
        if (content.includes('\x1b')) return { submitted: false, failureReason: 'antigravity_paste_control_character' };
        content = content.replace(/\r\n?/g, '\n');
      } else if (sharedServerAttached) {
        // Shared Server (`--server`, agy >= 1.6.0) must not fall back to the
        // multi-line legacy M-Enter + 300ms delay path: external WebUI/SSH
        // turns can start during those awaits before the trailing Enter and
        // trigger `antigravity_shared_turn_overlap` with partial composer text.
        // Refuse cleanly before `beforeSubmit()` so the worker keeps the item
        // untouched and respawns a fresh thin client with verified paste.
        return {
          submitted: false,
          submissionDisposition: 'untouched',
          failureReason: 'antigravity_shared_server_paste_unverified',
        };
      }
      try {
        const screen = pty.captureCurrentScreen?.();
        if (screen && isAntigravityProactiveFeedbackScreen(screen)) {
          // agy's ProactiveFeedbackModel (seen on 1.5.12+) silently drops tea.PasteMsg
          // while active and dismisses itself on the trailing Enter, losing
          // the pasted payload. Dismiss with Escape first so the composer
          // receives the upcoming submit.
          if (pty.sendSpecialKeys) pty.sendSpecialKeys('Escape');
          else pty.write('\x1b');
          await delay(50);
        }
      } catch { /* Screen probe or Escape dismiss is best-effort before normal submit. */ }
      context?.onInputPrepared?.(content);
      if (context?.beforeSubmit?.() === false) {
        return {
          submitted: false,
          submissionDisposition: 'untouched',
          failureReason: 'Antigravity input ownership changed before submission',
        };
      }
      // agy 1.5.4 accepts complete bracketed-paste frames. Older/unknown
      // versions retain the original M-Enter soft-newline contract. A write
      // acknowledgement is not submission evidence: both paths still use the
      // post-write history delta and never replay an unconfirmed input.
      const historyPath = stateHistoryPath();
      const brainDir = stateBrainDir();
      const baseByte = currentFileSize(historyPath);
      // Raw submitted text: the history comparison normalizes it itself and
      // needs the raw bytes to locate agy's truncation boundary.
      const marker = content;
      // Snapshot the pre-write viewport so a stale cancel/error screen from
      // the previous generation cannot cancel this submit's grace.
      try {
        const preWriteScreen = pty.captureCurrentScreen?.();
        if (preWriteScreen) {
          const preWritePlain = stripAnsiScreenText(preWriteScreen).replace(/\r\n?/g, '\n');
          preWriteScreenKey = preWritePlain;
          preWriteCancelScreen = isAntigravityInterruptedScreen(preWriteScreen)
            || testAntigravityErrorComposer(preWritePlain)
            || isAntigravityEligibilityFailureScreen(preWriteScreen);
        }
      } catch { /* no baseline: probe-side cancel evidence still applies */ }
      const initialCid = activeSessionId(pty) ?? knownCliSessionId;
      const historyScope: HistoryMatchScope = { conversationId: initialCid, allowTruncatedHead: !!stateDir };
      const initialTranscriptPath = initialCid ? resolveAntigravityTranscriptPath(initialCid, brainDir ? { brainDir } : {}) : null;
      const baselineSize = initialTranscriptPath ? measuredFileSize(initialTranscriptPath) : undefined;
      // Measure the same transcript file that isSessionBusy() inspects so
      // compact-vs-full size differences never mask post-submit transcript growth.
      const initialBusyTranscriptPath = initialCid ? resolveAntigravityBusyTranscriptPath(initialCid, brainDir) : null;
      const preSize = initialBusyTranscriptPath ? measuredFileSize(initialBusyTranscriptPath) ?? 0 : null;
      // No transcript exists yet for the conversation this input lands in: a
      // known id whose brain file agy creates lazily (e.g. right after /new),
      // or a fresh launch whose native log is already being written with no
      // streamed conversation yet. Later USER_INPUT records are post-write,
      // but a fresh zero-CID baseline alone cannot prove causation if a sibling
      // consumes identical text and the user then resumes that sibling: the
      // native evidence is identical whether that happens during or after this
      // write. #4478 tracks the worker-side manual-intervention fence; adapter
      // time-window guards cannot close it and also reject legitimate late own
      // streams.
      const transcriptCreatedAfterSubmit = !initialTranscriptPath
        && !(initialCid && antigravityTranscriptExistenceUnknown(initialCid, brainDir))
        && (!!initialCid || (awaitNativeStreamLog && !!sessionLog?.hasLogFile()));
      const firstWrite = ++writesSinceLaunch === 1;
      const coldFirstWrite = firstWrite && awaitNativeStreamLog && !!sessionLog;
      const preexistingConversations = (transcriptCreatedAfterSubmit || coldFirstWrite) && !initialCid
        ? snapshotAntigravityConversations(brainDir ?? join(homedir(), '.gemini', 'antigravity-cli', 'brain'))
        : undefined;
      // On a cold launch the process log can first appear *after* this write.
      // Keep this observation for busy grace only; input ownership retains
      // its existing, stricter write-time baseline.
      const lateLogBaseline = coldFirstWrite && !transcriptCreatedAfterSubmit && sessionLog && preexistingConversations
        ? { log: sessionLog, existing: new Set(Array.from(preexistingConversations, id => id.toLowerCase())) }
        : undefined;
      const submitBaseline: AntigravitySubmitBaseline = {
        ...(initialCid ? { conversationId: initialCid } : {}),
        transcriptPath: initialTranscriptPath,
        transcriptSize: initialTranscriptPath ? baselineSize : 0,
        transcriptCreatedAfter: transcriptCreatedAfterSubmit,
        ...(transcriptCreatedAfterSubmit && preexistingConversations ? { preexistingConversations } : {}),
      };
      const submittedSha = hashAntigravitySubmittedText(content);
      const submittedWeakSha = hashAntigravitySubmittedTextWeak(content);
      const submittedMessageLocationId = extractBotmuxMessageLocationTurnId(content);
      let ledgerEntry: ReturnType<AntigravitySubmitLedger['register']> | undefined;
      // Adopted panes have no process-scoped log; their conversation id comes
      // from a cwd guess that may name a sibling window, so they never prove.
      const proveOwned = (cliSessionId: string | undefined): boolean => !!sessionLog && !!ledgerEntry
        && submitLedger.tryClaim(ledgerEntry, cliSessionId);
      const settleConsumed = (): void => { if (ledgerEntry) submitLedger.settle(ledgerEntry); };
      // Read-only, never blocks the write path: agy writes USER_INPUT only once
      // it feeds the input to the model (a busy agy parks or defers it).
      const proveConsumed = (): { cliSessionId?: string } | undefined => {
        const proofCid = activeSessionId(pty) ?? knownCliSessionId;
        if (!proveOwned(proofCid)) return undefined;
        knownCliSessionId = proofCid;
        // An owned consumption record proves THIS write's ambiguous Enter
        // submitted the whole input; clear the fence only if it still belongs
        // to this write (a late proof from an older write must not clear a
        // newer write's fragment fence).
        if (fragmentFenceWriteId === writeId) fragmentFenceWriteId = undefined;
        return { cliSessionId: proofCid };
      };
      // The probe does not depend on the id being known yet: a fresh launch can
      // log the Enter before it streams its conversation id, and the entry must
      // still be watched and, at the turn's end, settled.
      // Panes without a ledger entry (adopted, no process-scoped log) keep the
      // legacy shape: no id → no result object.
      const confirmedResult = (cliSessionId: string | undefined, owned: boolean) => {
        if (owned && cliSessionId) return { submitted: true as const, cliSessionId, ownershipProven: true as const };
        if (ledgerEntry) return { submitted: true as const, ...(cliSessionId ? { cliSessionId } : {}), proveConsumed, settleConsumed };
        return cliSessionId ? { submitted: true as const, cliSessionId } : undefined;
      };

      // Outcome of the single submit Enter. A thrown call is a hard transport
      // failure (the long-standing bail contract pinned by
      // antigravity-submit tests). A `false` return from the backend only means
      // "unconfirmed": the tmux client call can fail after the server queued
      // the key, so Enter may already have reached agy. That case must fall
      // through to the read-only history receipt poll / deferred recheck
      // instead of skipping them (and never sends a second Enter).
      let enterUnconfirmed = false;
      const trySendEnter = (): 'entered' | 'rejected' | 'failed' => {
        try {
          if (pty.sendSpecialKeys) {
            return pty.sendSpecialKeys('Enter') !== false ? 'entered' : 'rejected';
          }
          pty.write('\r');
          return 'entered';
        } catch {
          // tmux session gone (CLI exited mid-write) — bail cleanly rather
          // than crashing the worker on an unhandled execFileSync error.
          return 'failed';
        }
      };

      if (bracketedPasteSupported) {
        try {
          if (pty.submitBracketedPaste) pty.submitBracketedPaste(content);
          else pty.write(wrapBracketedPaste(content) + '\r');
        } catch { /* The input may have landed; confirm it without replaying. */ }
      } else {
        // A backend reports a rejected write as `false`. Once any piece is
        // lost, stop: sending the rest and Enter would submit a truncated
        // fragment to the model (it can neither match history nor the
        // consumption proof, so the next turn resends everything again).
        const rejected = (result: unknown): boolean => result === false;
        // Even a rejected batch may have landed in part: always re-check.
        const partialWriteRejected = () => {
          fragmentFenceWriteId = writeId;
          return { submitted: false as const, failureReason: 'antigravity_input_write_rejected' };
        };
        try {
          if (pty.sendText && pty.sendSpecialKeys) {
            const lines = content.split('\n');
            if (typeof pty.sendLines === 'function') {
              const BATCH_SIZE = 40;
              for (let i = 0; i < lines.length; i += BATCH_SIZE) {
                const chunk = lines.slice(i, i + BATCH_SIZE);
                if (rejected(pty.sendLines(chunk, 'M-Enter'))) return partialWriteRejected();
                if (i + BATCH_SIZE < lines.length) {
                  if (rejected(pty.sendSpecialKeys('M-Enter'))) return partialWriteRejected();
                }
                await delay(10);
              }
            } else {
              for (let i = 0; i < lines.length; i++) {
                if (lines[i].length > 0 && rejected(pty.sendText(lines[i]))) {
                  return partialWriteRejected();
                }
                if (i < lines.length - 1) {
                  if (rejected(pty.sendSpecialKeys('M-Enter'))) return partialWriteRejected();
                }
                await delay(10);
              }
            }
          } else {
            // Raw PTY fallback (no tmux): write text directly with ESC+\r
            // for soft newlines.
            const lines = content.split('\n');
            for (let i = 0; i < lines.length; i++) {
              pty.write(lines[i]);
              if (i < lines.length - 1) pty.write('\x1b\r');
              await delay(10);
            }
          }
        } catch {
          fragmentFenceWriteId = writeId;
          return { submitted: false };
        }

        await delay(300);
        // Only a thrown Enter write is a definitive bail. A backend `false` is
        // ambiguous and continues into the receipt/recheck path below.
        const enterOutcome = trySendEnter();
        if (enterOutcome === 'failed') {
          // The whole input may sit typed in the composer, never submitted.
          fragmentFenceWriteId = writeId;
          return { submitted: false };
        }
        enterUnconfirmed = enterOutcome === 'rejected';
      }

      // The input may now reach agy: from here on it can own a USER_INPUT, so a
      // later identical submit must not take that record.
      if (sessionLog) ledgerEntry = submitLedger.register(submittedSha, submitBaseline, {
        weakSha: submittedWeakSha,
        ...(submittedMessageLocationId ? { messageLocationId: submittedMessageLocationId } : {}),
      });
      const mySeq = ++submitSeq;
      pendingUnconfirmedSubmit = undefined;

      // Single Enter only — do NOT retry it. agy's history.jsonl append can
      // lag well past a short per-attempt window (cold start, large initial
      // prompt, network-bound auth), and a retry Enter lands on the
      // already-submitted composer: the same prompt then gets submitted
      // multiple times. Poll history once for the full in-band budget; a
      // genuinely dropped Enter is recovered by the worker's deferred
      // recheck, not by a second Enter (same pattern as the grok adapter).
      // A truncated 8 KiB head is a non-unique prefix: accept it in-band only
      // once this submit's own USER_INPUT ownership claim is available (the
      // poll keeps checking for it), otherwise fall through to the deferred
      // chain whose recheck applies the same ownership gate.
      const historyProof = await waitForHistoryAppend(
        historyPath, baseByte, marker, 3_200, historyScope,
        () => proveConsumed()?.cliSessionId,
      );
      if (historyProof?.ownedCid) {
        // The ownership callback already claimed the record and cleared the
        // fence; promote the confirmed-submit baselines/grace like the exact
        // path does so post-submit busy authority is not dropped early.
        if (mySeq === submitSeq && confirmedSubmitSeq !== mySeq) {
          confirmedSubmitSeq = mySeq;
          recordConfirmedSubmit(pty, preSize, transcriptCreatedAfterSubmit, historyProof.ownedCid, initialBusyTranscriptPath, lateLogBaseline);
        }
        return confirmedResult(historyProof.ownedCid, true);
      }
      if (historyProof?.kind === 'exact') {
        const cliSessionId = mySeq === submitSeq
          ? (confirmedSubmitSeq = mySeq, recordConfirmedSubmit(pty, preSize, transcriptCreatedAfterSubmit, undefined, initialBusyTranscriptPath, lateLogBaseline))
          : activeSessionId(pty);
        if (cliSessionId) knownCliSessionId = cliSessionId;
        // The Enter landed; ownership is a separate, stricter question, checked
        // once here and otherwise left to the worker's background probe.
        const proof = proveConsumed();
        if (proof?.cliSessionId) return confirmedResult(proof.cliSessionId, true);
        return confirmedResult(cliSessionId, false);
      }

      // In-band budget exhausted. Hold a bounded post-write busy grace so
      // post-submit idle probes do not declare prompt_ready and revoke active
      // turn authority while agy is still consuming the pasted input buffer.
      if (mySeq === submitSeq) {
        pendingUnconfirmedSubmit = {
          seq: mySeq,
          writtenAtMs: Date.now(),
          baseByte,
          marker,
          preSize,
          prePath: initialBusyTranscriptPath,
          transcriptCreatedAfter: transcriptCreatedAfterSubmit,
          pty,
          ledgerEntry,
          fragmentWriteId: writeId,
          lateLogBaseline,
        };
      }

      // Hand the worker a recheck closure so a slow agy (cold start, large
      // initial prompt, network-bound auth) can still resolve the warning
      // before user-facing Lark notify.
      const recheck = (): SubmitRecheckResult => {
        // The pending busy probe may have adopted a later baseline size/path
        // while holding the grace; promote with that live baseline so a
        // finished turn is not compared against the stale write-time baseline
        // and held busy for another 10s.
        const livePending = pendingUnconfirmedSubmit?.seq === mySeq ? pendingUnconfirmedSubmit : undefined;
        const livePreSize = livePending?.preSize ?? preSize;
        const livePrePath = livePending?.prePath ?? initialBusyTranscriptPath;
        // Strongest evidence first for EVERY input length: this submit's own
        // USER_INPUT claimed in the pane transcript (idempotent). The history
        // marker can lag or be truncated at 8 KiB even when the ledger proof
        // already exists via a busy probe.
        const proof = proveConsumed();
        if (proof?.cliSessionId) {
          if (pendingUnconfirmedSubmit?.seq === mySeq) pendingUnconfirmedSubmit = undefined;
          if (mySeq === submitSeq && confirmedSubmitSeq !== mySeq) {
            confirmedSubmitSeq = mySeq;
            recordConfirmedSubmit(pty, livePreSize, transcriptCreatedAfterSubmit, proof.cliSessionId, livePrePath, lateLogBaseline);
          }
          return confirmedResult(proof.cliSessionId, true)!;
        }
        let historyMatch: HistoryDeltaMatch | null = null;
        try {
          historyMatch = historyDeltaContains(historyPath, baseByte, marker, historyScope);
        } catch {
          // An unreadable/replaced history file is not positive confirmation
          // evidence; the bounded busy grace keeps turn authority until a
          // later probe or recheck resolves it.
          historyMatch = null;
        }
        if (!historyMatch) return false;
        const observedCid = activeSessionId(pty) ?? knownCliSessionId;
        if (observedCid) knownCliSessionId = observedCid;
        const proofCid = observedCid;
        if (proveOwned(proofCid)) {
          // Owned consumption proof for this write: clear its fence only when
          // the current fence still belongs to this write.
          if (pendingUnconfirmedSubmit?.seq === mySeq) pendingUnconfirmedSubmit = undefined;
          if (mySeq === submitSeq && confirmedSubmitSeq !== mySeq) {
            confirmedSubmitSeq = mySeq;
            recordConfirmedSubmit(pty, livePreSize, transcriptCreatedAfterSubmit, proofCid, livePrePath, lateLogBaseline);
          }
          if (fragmentFenceWriteId === writeId) fragmentFenceWriteId = undefined;
          return confirmedResult(proofCid, true)!;
        }
        // An 8 KiB truncated head is not a unique fingerprint: a later distinct
        // input in the same private conversation can share it (large stable
        // group-context/envelope prefix). Without this submit's own full-text
        // USER_INPUT claim, a truncated-only hit must not acknowledge the
        // write or suppress the unconfirmed warning — that would silently lose
        // the swallowed message. Fail closed and leave the pending grace intact.
        if (historyMatch === 'truncated') return false;
        // Exact full-content match below keeps the legacy unattributed receipt
        // behaviour. Do not re-arm the 10s post-confirm grace if isSessionBusy()
        // already promoted this exact submit or a newer submit superseded it.
        const cliSessionId = mySeq === submitSeq && confirmedSubmitSeq !== mySeq
          ? (confirmedSubmitSeq = mySeq, recordConfirmedSubmit(pty, livePreSize, transcriptCreatedAfterSubmit, undefined, livePrePath, lateLogBaseline))
          : observedCid;
        if (cliSessionId) knownCliSessionId = cliSessionId;
        // Unattributed exact history is NOT enough to lift the fragment fence:
        // the shared history can hold a foreign window's record while THIS
        // pane's composer still holds the fragment. The fence is lifted only by
        // owned proof above (or by the fresh authoritative empty-composer
        // screen at the top of the next writeInput).
        if (pendingUnconfirmedSubmit?.seq === mySeq) pendingUnconfirmedSubmit = undefined;
        return confirmedResult(cliSessionId, false) ?? true;
      };
      // An unconfirmed Enter may have left the whole input in the composer.
      if (enterUnconfirmed) fragmentFenceWriteId = writeId;
      return { submitted: false, recheck, proveConsumed, settleConsumed };
    },

    completionPattern: undefined,
    readyPattern: new RegExp(`\\? for shortcuts|${ERROR_COMPOSER_PATTERN.source}`),
    busyPattern: ANTIGRAVITY_BUSY_FOOTER_RE,
    // agy records Enter in history.jsonl immediately while a turn is running:
    // Queue mode parks the message until turn end (Auto-flush), while
    // Queued Messages = send-immediately forwards it into the active
    // conversation without cancelling the in-flight tool. Without
    // --dangerously-skip-permissions (disableCliBypass: true), agy can block on
    // a permission dialog where Enter approves and digit keys jump options, so
    // runtimePtyInputPolicy suppresses type-ahead for restricted bots. Selection
    // pickers that do come up (the question picker when the ask hook could not
    // take it, the permission dialog) take digit keys + Enter: the
    // `antigravity` stuck-page family holds queued input and busy raw
    // passthrough commands (/effort, /compact, /model, …) off them.
    supportsTypeAhead: true,
    stuckPageFamily: 'antigravity',
    isSessionBusy({ cliSessionId, getCurrentScreen, isCliProcessAlive }) {
      if (isCliProcessAlive?.() === false) return false;
      if (cliSessionId) knownCliSessionId = cliSessionId;
      let effectiveCid = cliSessionId ?? knownCliSessionId;
      const brainDir = stateBrainDir();
      const graceScreenCancelled = (): boolean => {
        try {
          const screen = getCurrentScreen?.();
          if (!screen) return false;
          const plain = stripAnsiScreenText(screen).replace(/\r\n?/g, '\n');
          if (!(isAntigravityInterruptedScreen(screen)
            || testAntigravityErrorComposer(plain)
            || isAntigravityEligibilityFailureScreen(screen))) {
            return false;
          }
          // The same cancel/error viewport that was already on screen before
          // this write and is unchanged belongs to the previous generation;
          // it must not cancel the new submit's grace. When no
          // pre-write baseline exists (e.g. a test fake without capture), the
          // probe's explicit cancel evidence is accepted.
          if (preWriteScreenKey !== null && preWriteCancelScreen && plain === preWriteScreenKey) {
            return false;
          }
          return true;
        } catch {
          return false;
        }
      };
      if (pendingUnconfirmedSubmit) {
        const pending = pendingUnconfirmedSubmit;
        // Align with recheck()'s fail-closed contract: an 8 KiB truncated head
        // in pane-private history is not a unique fingerprint and must not
        // clear pendingUnconfirmedSubmit or promote busy grace without this
        // submit's own full-text USER_INPUT ledger claim below.
        if (historyDeltaContains(stateHistoryPath(), pending.baseByte, pending.marker, { conversationId: effectiveCid, allowTruncatedHead: !!stateDir }) === 'exact') {
          pendingUnconfirmedSubmit = undefined;
          if (pending.seq === submitSeq && confirmedSubmitSeq !== pending.seq) {
            confirmedSubmitSeq = pending.seq;
            recordConfirmedSubmit(pending.pty, pending.preSize, pending.transcriptCreatedAfter, undefined, pending.prePath, pending.lateLogBaseline);
            effectiveCid = cliSessionId ?? knownCliSessionId;
          }
        } else {
          const graceTranscriptPath = effectiveCid ? resolveAntigravityBusyTranscriptPath(effectiveCid, brainDir) : null;
          // Byte growth alone is not evidence for THIS submit: lifecycle reads
          // skip CHECKPOINT/TASK_NOTIFICATION records, and a type-ahead submit
          // can be preceded by the previous turn's terminal record. Attribute
          // post-baseline USER_INPUT to this exact text through the submit
          // ledger (compact/full offset alignment included) before promoting.
          let attributedToThisSubmit = false;
          if (pending.ledgerEntry && effectiveCid) {
            try {
              attributedToThisSubmit = submitLedger.tryClaim(pending.ledgerEntry, effectiveCid);
            } catch {
              // Ledger scans are best-effort read-only; a scan failure must not
              // release the grace early.
              attributedToThisSubmit = false;
            }
          }
          if (attributedToThisSubmit) {
            // This submit's own USER_INPUT is on disk. Promote to the normal
            // post-confirm grace and fall through to the authoritative
            // lifecycle reader: an open step keeps the session busy, a terminal
            // record releases on this same probe (fast-turn timely release).
            pendingUnconfirmedSubmit = undefined;
            // Owned ledger claim is strong proof this pane accepted THAT submit;
            // clear the fence only when it still belongs to the same write (a
            // newer interleaved failure may own the current fence). Unattributed
            // history-marker resolution above must NOT clear it.
            if (fragmentFenceWriteId === pending.fragmentWriteId) fragmentFenceWriteId = undefined;
            if (pending.seq === submitSeq && confirmedSubmitSeq !== pending.seq) {
              confirmedSubmitSeq = pending.seq;
              recordConfirmedSubmit(pending.pty, pending.preSize, pending.transcriptCreatedAfter, undefined, pending.prePath, pending.lateLogBaseline);
              effectiveCid = cliSessionId ?? knownCliSessionId;
            }
          } else if (Date.now() - pending.writtenAtMs >= scaleMs(ANTIGRAVITY_UNCONFIRMED_SUBMIT_GRACE_MS)) {
            // Bounded cap reached (genuinely dropped Enter or an unreadable
            // transcript): stop holding and let the authoritative transcript
            // path decide; the worker's deferred recheck owns the warning.
            pendingUnconfirmedSubmit = undefined;
          } else if (graceScreenCancelled()) {
            pendingUnconfirmedSubmit = undefined;
            return false;
          } else {
            // Adopt a first-seen baseline only when the submit had no measurable
            // transcript path (mirrors the confirmed-grace baseline adoption).
            if (graceTranscriptPath && pending.preSize === null && !pending.transcriptCreatedAfter) {
              pending.preSize = currentFileSize(graceTranscriptPath);
              pending.prePath = graceTranscriptPath;
            }
            return true;
          }
        }
      }
      if (lastConfirmedSubmitAtMs > 0) {
        const elapsed = Date.now() - lastConfirmedSubmitAtMs;
        const graceTranscriptPath = effectiveCid ? resolveAntigravityBusyTranscriptPath(effectiveCid, brainDir) : null;
        const cid = effectiveCid?.toLowerCase();
        const newlyStreamed = writesSinceLaunch === 1 && cid && lateLogGrace && lateLogGrace.log === sessionLog
          && !lateLogGrace.existing.has(cid) && lateLogGrace.log.readSoleStreamId() === cid;
        if (newlyStreamed) preSubmitTranscriptSize = null;
        // Compare growth against the exact file the baseline was measured on;
        // the compact-preferred resolver can switch files once compact appears.
        const baselinePath = preSubmitTranscriptPath ?? graceTranscriptPath;
        if (graceTranscriptPath && preSubmitTranscriptSize === null) {
          // A transcript created after the submit holds only this input's
          // records. Its USER_INPUT — even of a turn that already finished
          // before this first probe — proves agy took the input, so it must
          // not become the "pre-submit" baseline and hold a finished turn busy.
          if (isAntigravityTranscriptBusy(graceTranscriptPath)
            || ((submitTranscriptCreatedAfter || newlyStreamed) && antigravityTranscriptHasUserInput(graceTranscriptPath))) {
            lastConfirmedSubmitAtMs = 0;
          } else if (!submitTranscriptCreatedAfter && !newlyStreamed) {
            preSubmitTranscriptSize = currentFileSize(graceTranscriptPath);
            preSubmitTranscriptPath = graceTranscriptPath;
          }
        }
        if (lastConfirmedSubmitAtMs > 0) {
          const grew = !!baselinePath && preSubmitTranscriptSize !== null
            && currentFileSize(baselinePath) > preSubmitTranscriptSize;
          const newTurnInDelta = grew && baselinePath !== null && preSubmitTranscriptSize !== null
            && transcriptDeltaStartsNewTurn(baselinePath, preSubmitTranscriptSize);
          // The time cap applies independently of growth: a single burst of
          // unattributed growth must not pin the grace open forever because
          // the baseline never advances while the same growth stays visible.
          if (newTurnInDelta || elapsed >= scaleMs(10_000)) {
            // New-turn evidence defers to the authoritative lifecycle reader;
            // the cap bounds how long unrelated growth can hold the grace.
            lastConfirmedSubmitAtMs = 0;
          }
          if (lastConfirmedSubmitAtMs > 0) {
            if (graceScreenCancelled()) {
              lastConfirmedSubmitAtMs = 0;
              lateLogGrace = undefined;
              return false;
            }
            return true;
          }
        }
        lateLogGrace = undefined;
      }
      if (!effectiveCid) return false;
      const observation = antigravityConversationBusyStep(effectiveCid, brainDir);
      if (observation.ambiguous) return true;
      const step = observation.step;
      if (step === undefined) return false;
      try {
        const screen = getCurrentScreen?.();
        const plain = screen ? stripAnsiScreenText(screen).replace(/\r\n?/g, '\n') : '';
        if (screen && (isAntigravityInterruptedScreen(screen) || testAntigravityErrorComposer(plain) || isAntigravityEligibilityFailureScreen(screen))) return false;
        // The composer also accepts type-ahead between live tool calls. Only
        // use it to dismiss work already present before a cold resume.
        if (screen && coldResumeTail?.conversationId === effectiveCid && coldResumeTail.step === step
          && isAntigravityIdleComposerScreen(screen)) return false;
      } catch { /* Missing viewport is not evidence of cancellation. */ }
      return true;
    },
    // OSC 7501 (`ESC]7501;state=…:app=antigravity BEL`), verified live on agy
    // 1.5.18 (raw PTY and private tmux pipe-pane):
    //   startup  idle on ready composer (blocked kind=question on setup wizard,
    //            blocked kind=permission on folder trust);
    //   turn     [idle on first keystroke after done] → working →
    //            [blocked kind=permission|question → working] → done | error | idle (Esc);
    //   /model, /help: no report at all.
    // Under tmux pipe-pane the startup `7501;?` probe goes unanswered, so
    // `AGY_CLI_OSC7501=on` skips the handshake and `AGY_CLI_OSC7501_MESSAGES=brief`
    // keeps `msg` compact (without raw reply/command/question bodies). Startup
    // stays on the composer gates; each write cycle hands idle to the screen
    // until agy reports busy; from there working → blocked → done/idle/error is
    // authoritative, blocked holds queued input off approval dialogs, and a
    // confirmed transcript terminal still releases a lingering `working` (never
    // `blocked`). Older/unknown versions, adopted panes, and explicit
    // `AGY_CLI_OSC7501=off` keep the screen + transcript path unchanged.
    supportsProgramStatus: true,
    programStatusMinVersion: ANTIGRAVITY_PROGRAM_STATUS_MIN_VERSION,
    programStatusFollowsInputCycle: true,
    // Verified on agy 1.5.12: an accepted paste+Enter reports `working` within
    // ~200ms; a paste dropped by the feedback survey reports only `idle`.
    programStatusProvesSubmitStart: true,
    programStatusYieldsToTranscriptTerminal: true,
    programStatusBlockedHoldsInput: true,
    normalizeProgramStatusEvent: normalizeAntigravityProgramStatusEvent,
    spawnEnv: {
      AGY_CLI_OSC7501: 'on',
      AGY_CLI_OSC7501_MESSAGES: 'brief',
    },
    systemHints: BOTMUX_SHELL_HINTS,
    skillsDir: '~/.gemini/config/skills',
    hookInstall: ANTIGRAVITY_HOOK_INSTALL,
    // The hook takes ask_question over, but falls back to agy's own picker
    // when it cannot (agy without hooks, an unparseable hooks.json, botmux
    // moved): keep the botmux-ask skill as the fallback, like TRAE does next
    // to its native question bridge.
    asksViaHook: false,
    altScreen: true,
    excludedPassthroughCommands: ANTIGRAVITY_EXCLUDED_PASSTHROUGH_COMMANDS,
    passthroughCommandsRequiringArgs: ANTIGRAVITY_ARG_REQUIRED_PASSTHROUGH_COMMANDS,
  };
}
