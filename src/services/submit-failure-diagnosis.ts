/**
 * Pure classification of the terminal state seen right before a
 * submit_unconfirmed card is sent.
 *
 * Screen-gate evidence (login page / blocking menu / draft parked in the
 * composer) wins over the activity clock: a gate screen does not advance on
 * its own, so "the CLI was recently printing" cannot explain it away.
 * `still_active` is deliberately weak — it only justifies a bounded number of
 * extra silences, never a conclusion about what happened to the message.
 */
import { stripAnsiScreenText } from '../utils/idle-detector.js';
import { doubaoComposerState } from '../adapters/cli/doubao-screen.js';
import { extractMessageContentForFingerprint, sanitizeClaudeInput } from '../adapters/cli/claude-code.js';
import { classifyStuckPage } from '../utils/stuck-detector.js';
import { CLAUDE_STRIPPED_INVISIBLE_RE } from './claude-transcript.js';
import { parseTestMsEnv } from '../utils/timing.js';

export type SubmitFailureDiagnosisReason =
  | 'logged_out'        // 登录/鉴权门
  | 'interactive_menu'  // 菜单/迁移/hooks review/确认框等键盘选择界面
  | 'session_locked'
  | 'draft_parked'      // 正文停在 composer，尚未提交
  | 'unknown_command'    // Claude Code 本地拒绝了本轮斜杠命令
  | 'still_active'      // CLI 仍有持续活动证据（弱证据，只用于有限度静默，不用于下结论）
  | 'unknown';

export interface SubmitFailureDiagnosis {
  reason: SubmitFailureDiagnosisReason;
  /** 命中证据来自屏幕文本还是活跃度时钟；unknown 为 none */
  evidence: 'screen' | 'activity' | 'none';
  /** 命中的规则稳定 id（用于日志，禁止回传屏幕原文） */
  matched?: string;
  /** unknown_command 命中的命令名，例如 `/help` */
  command?: string;
  /** Exact rejection block plus its occurrence, used to distinguish a stale
   *  block from a later identical command rejection. */
  rejectionKey?: string;
}

export interface SubmitFailureDiagnosisInput {
  /** renderer/backend 当前可见屏幕原文（可含 ANSI，内部清洗）；ZMX 等拿不到时传 '' */
  screenText?: string;
  /** 最近一次 PTY/结构化活动的 epoch ms；0/undefined 表示无 */
  lastActivityAtMs?: number;
  /** Claude-only composer parsing; avoid interpreting other CLI prompts as drafts. */
  cliId?: string;
  /** Exact input text submitted to the CLI, used to detect plain hook-mode drafts parked in Claude's composer. */
  submittedInput?: string;
  /**
   * Screen text captured immediately before this write. Only a rejection not
   * already present in that baseline is attributable to this attempt.
   * `null` means the baseline could not be established and the caller must fail
   * closed (never classify an old same-name rejection as this submission).
   * `undefined` leaves the check out for pure/classifier callers without a
   * write baseline.
   */
  baselineScreen?: string | null;
  /** Viewport geometry at baseline/current capture. Occurrence-only growth is
   * trusted only when both are present and identical; missing sizes fail closed. */
  baselineViewportSize?: { cols: number; rows: number } | null;
  currentViewportSize?: { cols: number; rows: number } | null;
  nowMs?: number;                       // 测试注入
  activeWindowMs?: number;              // 默认 SUBMIT_FAILURE_ACTIVE_WINDOW_MS
}

export const SUBMIT_FAILURE_ACTIVE_WINDOW_MS = 20_000;

interface ScreenRule {
  id: string;
  re: RegExp;
}

const LOGGED_OUT_RULES: readonly ScreenRule[] = [
  { id: 'logged_out:waiting_for_login', re: /waiting for login\b/i },
  { id: 'logged_out:please_run_login', re: /please run\s+\/login\b/i },
  { id: 'logged_out:run_login', re: /\brun\s+\/login\b/i },
  { id: 'logged_out:not_logged_in', re: /not logged in\b/i },
  { id: 'logged_out:please_login', re: /please log[ -]?in\b/i },
  // traex 真机登录页原文 "Sign in to TraeCode CLI"
  { id: 'logged_out:sign_in_to', re: /sign in to\b/i },
  { id: 'logged_out:unauthorized', re: /\bunauthorized\b/i },
  // 401/403 必须与登录/鉴权词共现，裸数字不匹配
  { id: 'logged_out:http_401_403', re: /\b40[13]\b[^]{0,60}(?:login|auth|sign in|forbidden)/i },
];

const INTERACTIVE_MENU_RULES: readonly ScreenRule[] = [
  // 启动页 "Hooks need review"、浏览页 "2 hooks need review before they can run."、
  // 详情页单数 "1 hook needs review before it can run."（Codex 0.162+ / traex）
  { id: 'interactive_menu:hooks_need_review', re: /\bhooks?\s+needs?\s+review\b/i },
  // 真机迁移菜单 "Legacy TraeCode … migrate"
  { id: 'interactive_menu:legacy_trae_migrate', re: /legacy\s*trae(?:code)?[^\n]{0,40}migrat/i },
  { id: 'interactive_menu:migration_target', re: /\bmigrat(?:e|ion)[^\n]{0,30}(?:data|session|legacy)/i },
  { id: 'interactive_menu:replace_goal', re: /replace goal\s*\?/i },
  { id: 'interactive_menu:press_enter', re: /press enter to continue/i },
  { id: 'interactive_menu:update_now', re: /update now/i },
  { id: 'interactive_menu:trust_files', re: /trust the files/i },
  { id: 'interactive_menu:trust_this_folder', re: /trust this folder/i },
  { id: 'interactive_menu:trust_and_continue', re: /trust and continue/i },
  // 行首编号选择光标（» 是 codex ≥0.154 画的选中光标）
  { id: 'interactive_menu:numbered_cursor', re: /(?:^|[\n\r])\s*[›❯»]\s*\d+\s*[.)]/ },
];

const DRAFT_PARKED_RULES: readonly ScreenRule[] = [
  // 真机反馈：3882 字停在 [Pasted Content N chars]
  { id: 'draft_parked:pasted_content', re: /\[\s*pasted content\s+\d+\s+chars?\s*\]/i },
];

const CLAUDE_SUBMITTED_SLASH_COMMAND_RE = /^(\/[A-Za-z0-9][A-Za-z0-9_:.-]*)(?=\s|$)/;
const CLAUDE_LEADING_MENTION_RE = /^(?:@[^\s@]+(?:\s+|$))+/;
// Real rejection rows are either the column-0 bare `Unknown command:` line or
// a TUI marker block (`∷`/`⎿`) which may itself be indented (real captures use
// `  ⎿  Unknown command: /btw ...`), optionally followed by inline arguments.
// A bare message with leading whitespace is assistant/prose indentation and
// must not match; only marker rows may be indented.
const CLAUDE_UNKNOWN_COMMAND_RE = /^(?:\s*(?:∷|⎿)\s*)?Unknown command:\s*(\/[A-Za-z0-9][A-Za-z0-9_:.-]*)(?=\s|$).*$/i;
// A composer top rule may carry the session title between horizontal runs.
// Requiring both runs and at least three characters on the left keeps ordinary
// prose from becoming a boundary; the bottom rule remains deliberately plain.
const CLAUDE_SCREEN_RULE_RE = /^\s*(?:[─━═╌-]{3,}|[─━═╌-]{3,}[ \t]+\S[^\r\n]*?[ \t]+[─━═╌-]+)\s*$/;
const CLAUDE_COMPOSER_CLOSING_RULE_RE = /^\s*[─━═╌-]{3,}\s*$/;
// Claude Code 2.1 right-aligns this static context hint above the composer.
// Require indentation and an exact numeric token shape: a column-0 assistant
// quotation, or prose that merely contains the hint, is not UI chrome.
const CLAUDE_CONTEXT_CHROME_ROW_RE = /^[ \t]{2,}new task\? \/clear to save \d+(?:\.\d+)?[kKmM]? tokens[ \t]*$/;
// Claude Code status/footer rows rendered below the composer's closing rule.
// Anchored to the full row so a draft shaped like "bypass permissions on my
// files" is not accepted as UI chrome.
const CLAUDE_FOOTER_ROW_RE = /^\s*(?:[⏵⏵⏶⏷]+\s*)?(?:bypass permissions|auto mode|accept edits|plan mode|default|normal mode)\s+on(?:\s*\([^)]*\))?(?:\s*·\s*(?:← for agents|\d+\s+shells?))?\s*$|^\s*\?\s*for shortcuts\s*$|^\s*←\s*for agents\s*$|^\s*[⚠ⓘ◐◆✻✱✧].*$|^\s*(?:update|plugin|cache-keeper|mcp)\b.*$|^\s*git:[^\s]+(?:\s|$)/i;
// The rejection is painted in the transcript region immediately above the
// composer. Searching only the viewport tail prevents a command from an older
// scrolled-up turn from being attributed to the current submission.
const CLAUDE_UNKNOWN_COMMAND_TAIL_LINES = 24;

function firstSubmittedClaudeSlashCommand(submittedInput: string): string | undefined {
  // Use the same sanitized bytes the adapter writes (U+200B etc. are stripped
  // from the edges), so invisible prefix characters cannot hide the command.
  const content = sanitizeClaudeInput(
    extractMessageContentForFingerprint(submittedInput, { unwrapPastedContent: false }),
  );
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    // Foreign-bot handoffs can place an @mention on its own line or directly
    // before the real slash command.
    line = line.replace(CLAUDE_LEADING_MENTION_RE, '').trim();
    if (!line) continue;
    const match = CLAUDE_SUBMITTED_SLASH_COMMAND_RE.exec(line);
    return match?.[1];
  }
  return undefined;
}

/** The latest rejection must still be the last transcript block above the
 *  final, empty composer. The composer is the last `❯` prompt in the viewport:
 *  transcript echoes of submitted commands appear earlier and carry text. A
 *  missing composer, a non-empty prompt/draft continuation, or any later
 *  transcript output fails closed instead of being mistaken for the tail. */
function rejectionIsAtComposerTail(rows: readonly string[], matchIndex: number, viewportCols?: number): boolean {
  let promptIndex = -1;
  for (let i = rows.length - 1; i > matchIndex; i -= 1) {
    if (/^❯/.test(rows[i].trim())) {
      promptIndex = i;
      break;
    }
  }
  // The composer is not visible in the capture; it cannot be confirmed as the
  // tail, so do not attribute the rejection to this attempt.
  if (promptIndex < 0) return false;

  let blockClosed = false;
  for (let i = matchIndex + 1; i < promptIndex; i += 1) {
    const row = rows[i].trim();
    if (!row) continue;
    if (CLAUDE_SCREEN_RULE_RE.test(row)) {
      blockClosed = true;
      continue;
    }
    // This static hint belongs to the composer chrome above its top rule. It
    // is never accepted after the rejection block closes, where it could be a
    // newer assistant response instead.
    if (!blockClosed && CLAUDE_CONTEXT_CHROME_ROW_RE.test(rows[i])) continue;
    // `∷`/`⎿` lines are the rejection block's own continuations only before its
    // closing rule; after a separator they would be a newer output block.
    // An unmarked indented row is a wrap candidate only when the previous visual
    // row reaches the viewport width. Ordinary indented output is not a wrap.
    if (!blockClosed && /^❯/.test(row)) return false;
    const previousRow = rows[i - 1] ?? '';
    const wrappedAtViewport = typeof viewportCols === 'number' && viewportCols > 0
      && previousRow.length >= viewportCols;
    if (!blockClosed && (row.startsWith('∷') || row.startsWith('⎿')
      || row.startsWith('Args from unknown skill:')
      || (/^[ \t]/.test(rows[i]) && wrappedAtViewport))) continue;
    // Any other row is later transcript output or a non-empty ❯ echo.
    return false;
  }

  // The composer prompt itself must be empty.
  if (!/^❯\s*$/.test(rows[promptIndex].trim())) return false;

  // Lines after the prompt are the multi-line composer body until its single
  // closing rule, then the footer. Any non-empty body line is draft
  // continuation; footer rows are accepted only after that rule and must match
  // a known status shape. More than one rule after the prompt means a rule-shaped
  // draft line is indistinguishable from the box boundary — fail closed.
  let closingRules = 0;
  for (let i = promptIndex + 1; i < rows.length; i += 1) {
    const row = rows[i].trim();
    if (!row) continue;
    if (CLAUDE_COMPOSER_CLOSING_RULE_RE.test(row)) {
      closingRules += 1;
      continue;
    }
    if (closingRules === 0) return false;
    if (CLAUDE_FOOTER_ROW_RE.test(row)) continue;
    return false;
  }
  // The composer box must be closed by exactly one rule after the prompt;
  // without it the capture cannot prove the following lines are footer rather
  // than draft body.
  return closingRules === 1;
}

/** Exact command names and occurrence counts rejected in a screen. */
function rejectedCommandCounts(rows: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const match = CLAUDE_UNKNOWN_COMMAND_RE.exec(row);
    if (match) counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
  }
  return counts;
}

function rejectedCommandCount(rows: readonly string[], command: string): number {
  return rejectedCommandCounts(rows).get(command) ?? 0;
}

function latestRejectedCommandIndex(rows: readonly string[], command: string): number {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const match = CLAUDE_UNKNOWN_COMMAND_RE.exec(rows[i]);
    if (match && match[1] === command) return i;
  }
  return -1;
}

/** Stable identity of one rejection block, including args/continuation text.
 * The occurrence distinguishes a later identical block from the one already
 * observed; the body distinguishes a new rejection with different arguments. */
function rejectionBlockContentKey(rows: readonly string[], matchIndex: number): string {
  const parts = [rows[matchIndex].trim()];
  for (let i = matchIndex + 1; i < rows.length; i += 1) {
    const row = rows[i].trim();
    if (CLAUDE_SCREEN_RULE_RE.test(row)) break;
    if (!row) continue;
    if (/^❯/.test(row)) break;
    // Token counts and the presence of this static hint change while the TUI
    // repaints; they are not part of the rejection's logical identity.
    if (CLAUDE_CONTEXT_CHROME_ROW_RE.test(rows[i])) continue;
    parts.push(row);
  }
  // Compare the logical block, not viewport rows: a terminal resize may join or
  // split the same text. Whitespace-only differences are deliberately not new
  // evidence, while changed argument content still changes the key.
  return parts.join('\n').replace(/\s+/g, '');
}

function rejectionBlockKey(rows: readonly string[], matchIndex: number, occurrence: number): string {
  return `${occurrence}:${rejectionBlockContentKey(rows, matchIndex)}`;
}

/** Claude Code rejects an unknown slash command locally without adding the
 *  normal user record. Match only the latest rejection in the visible tail,
 *  require it to name the command actually submitted, and prove an additional
 *  occurrence relative to the pre-write screen baseline. Without a baseline the
 *  worker fails closed; pure callers may omit it. */
function claudeUnknownCommandMatch(
  screen: string,
  submittedInput: string | undefined,
  baselineScreen: string | null | undefined,
  occurrenceEvidenceAllowed: boolean,
  viewportCols?: number,
): { command: string; rejectionKey: string } | undefined {
  if (!submittedInput) return undefined;
  const command = firstSubmittedClaudeSlashCommand(submittedInput);
  if (!command) return undefined;
  const rows = screen.split(/\r?\n/);
  const tailStart = Math.max(0, rows.length - CLAUDE_UNKNOWN_COMMAND_TAIL_LINES);
  let latestIndex = -1;
  let latestCommand: string | undefined;
  for (let i = tailStart; i < rows.length; i += 1) {
    const match = CLAUDE_UNKNOWN_COMMAND_RE.exec(rows[i]);
    if (match) {
      latestIndex = i;
      latestCommand = match[1];
    }
  }
  if (latestCommand !== command || latestIndex < 0) return undefined;
  // No usable pre-write baseline: a same-name rejection already on screen may
  // belong to an earlier attempt whose identical retry was actually accepted.
  if (baselineScreen === null) return undefined;
  const now = rejectedCommandCount(rows, command);
  const rejectionKey = rejectionBlockKey(rows, latestIndex, now);
  const contentKey = rejectionBlockContentKey(rows, latestIndex);
  if (typeof baselineScreen === 'string') {
    const baselineRows = stripAnsiScreenText(baselineScreen).split(/\r?\n/);
    const before = rejectedCommandCount(baselineRows, command);
    if (now < before) return undefined;
    const baselineIndex = latestRejectedCommandIndex(baselineRows, command);
    const baselineContentKey = baselineIndex >= 0
      ? rejectionBlockContentKey(baselineRows, baselineIndex)
      : undefined;
    const unchangedLogicalBlock = baselineContentKey === contentKey;
    // Equal count and equal logical content is old history, even if its row moved.
    // A row change alone can be scrolling, so it cannot manufacture new evidence.
    if (now === before && unchangedLogicalBlock) return undefined;
    // Occurrence-only growth is not proof after a viewport geometry change:
    // older history may simply have become visible. Require a stable viewport
    // before treating an otherwise unchanged block as a new occurrence.
    if (now > before && unchangedLogicalBlock && !occurrenceEvidenceAllowed) return undefined;
  }
  if (!rejectionIsAtComposerTail(rows, latestIndex, viewportCols)) return undefined;
  return { command, rejectionKey };
}

function matchScreenRule(rules: readonly ScreenRule[], screen: string): string | undefined {
  for (const rule of rules) {
    if (rule.re.test(screen)) return rule.id;
  }
  return undefined;
}

// Claude Code ≥2.1 renders a multi-line bracketed paste that is parked in the
// composer as a collapsed chip ("[Pasted text #2 +3 lines]") until pasted
// again. BotMux delivers exactly one bracketed frame, so the expanded
// `<user_message>` shape never appears on its own — the chip is the only
// on-screen evidence the payload is stuck unsubmitted.
const CLAUDE_PASTED_TEXT_CHIP = /\[\s*pasted text\s+#\d+(?:\s*\+\d+\s+lines?)?\s*\]/i;

// A long draft scrolls inside the composer: its border becomes "─── ↑ 18 more ───"
// and the ❯ row with the head of the draft is no longer visible.
const CLAUDE_COMPOSER_SCROLL_RULE = /^\s*[─━═╌-]{3,}\s*[↑↓]\s*\d+\s+more\s*[─━═╌-]*\s*$/;

/** Bodies of the ❯ input boxes on screen, bottom-most first. */
function* claudeComposerBodies(screen: string): Generator<{ body: string; scrolled: boolean }> {
  const rows = screen.split(/\r?\n/);
  const separator = (line: string) => /^\s*[─━═╌-]{10,}\s*$/.test(line) || CLAUDE_COMPOSER_SCROLL_RULE.test(line);
  for (let bottom = rows.length - 1; bottom >= 0; bottom--) {
    if (!separator(rows[bottom])) continue;
    let top = bottom - 1;
    while (top >= 0 && !separator(rows[top])) top--;
    if (top < 0) continue;
    const body = rows.slice(top + 1, bottom);
    const scrolled = CLAUDE_COMPOSER_SCROLL_RULE.test(rows[top]);
    if (!/^\s*❯/.test(body[0] ?? '') && !scrolled) continue;
    yield { body: body.join('\n'), scrolled };
  }
}

function claudeComposerDraftMatch(screen: string): string | undefined {
  // Only the last input box, bounded by two full-width rules, is evidence.
  // Assistant transcript text or an idle suggestion outside it is not a draft.
  for (const { body } of claudeComposerBodies(screen)) {
    if (/<\/?(?:user_message|role|attachments|substitute_trigger|chat_context|chat_context_policy|shared_group_context|project_group_mode|available_bots|summary_memory|botmux_(?:group_join|skills|skills_refresh|link_refs|steward|credentials|reminder|formatting|response_style|task|headless_session|http_response_mode|silent_schedule|lead_dispatch|collab))(?:\s|>)/.test(body)) {
      return 'draft_parked:claude_composer';
    }
    if (CLAUDE_PASTED_TEXT_CHIP.test(body)) return 'draft_parked:claude_pasted_chip';
    return undefined;
  }
  return undefined;
}

/** Whether Claude's last input box still holds `input`: the chip of a multi-line
 *  paste, or the opening or closing text of its `<user_message>` body, else of the whole input (compared without whitespace, Claude-stripped invisible chars, and the `\` of typed
 *  soft newlines, so wrapped or multi-line drafts still match). */
export function claudeComposerHoldsInput(screenText: string, input: string): boolean {
  const compact = (text: string) => text.replace(CLAUDE_STRIPPED_INVISIBLE_RE, '').replace(/[\s\\]+/g, '');
  const open = input.indexOf('<user_message>');
  const close = input.lastIndexOf('</user_message>');
  const compactInput = compact(open >= 0 && close > open ? input.slice(open + '<user_message>'.length, close) : input);
  const head = compactInput.slice(0, 40);
  const tail = compactInput.slice(-40);
  for (const { body: bodyText, scrolled } of claudeComposerBodies(stripAnsiScreenText(screenText))) {
    if (CLAUDE_PASTED_TEXT_CHIP.test(bodyText)) return true;
    const body = compact(bodyText.replace(/^\s*❯/, ''));
    // Tail evidence is meaningful only when the head has scrolled out. In an
    // unscrolled composer a different draft can share a fixed suffix; its visible
    // head must disprove the match instead of being overridden by that suffix.
    return head.length > 0 && (body.includes(head) || (scrolled && body.includes(tail)));
  }
  return false;
}

export function diagnoseSubmitFailure(input: SubmitFailureDiagnosisInput): SubmitFailureDiagnosis {
  // 优先级（高到低）：logged_out > interactive_menu > draft_parked >
  // still_active > unknown。屏幕门证据优先于活跃度。
  const screen = stripAnsiScreenText(input.screenText ?? '');
  const loggedOut = matchScreenRule(LOGGED_OUT_RULES, screen);
  if (loggedOut) return { reason: 'logged_out', evidence: 'screen', matched: loggedOut };
  if (classifyStuckPage(screen) === 'session lock') {
    return { reason: 'session_locked', evidence: 'screen', matched: 'session_locked:writer_lock' };
  }
  const interactiveMenu = matchScreenRule(INTERACTIVE_MENU_RULES, screen);
  if (interactiveMenu) return { reason: 'interactive_menu', evidence: 'screen', matched: interactiveMenu };
  const draftParked = matchScreenRule(DRAFT_PARKED_RULES, screen);
  if (draftParked) return { reason: 'draft_parked', evidence: 'screen', matched: draftParked };
  if (input.cliId === 'claude-code') {
    const composerDraft = claudeComposerDraftMatch(screen);
    if (composerDraft) return { reason: 'draft_parked', evidence: 'screen', matched: composerDraft };
    if (screen && input.submittedInput && claudeComposerHoldsInput(screen, input.submittedInput)) {
      return { reason: 'draft_parked', evidence: 'screen', matched: 'draft_parked:claude_composer_input' };
    }
  }
  // Doubao keeps a draft whose Enter it refused in its `❯` composer box.
  if (input.cliId === 'doubao' && doubaoComposerState(screen) === 'draft') {
    return { reason: 'draft_parked', evidence: 'screen', matched: 'draft_parked:doubao_composer' };
  }
  if (input.cliId === 'claude-code') {
    const occurrenceEvidenceAllowed = !!input.baselineViewportSize && !!input.currentViewportSize
      && input.baselineViewportSize.cols === input.currentViewportSize.cols
      && input.baselineViewportSize.rows === input.currentViewportSize.rows;
    const unknownCommand = claudeUnknownCommandMatch(
      screen, input.submittedInput, input.baselineScreen, occurrenceEvidenceAllowed,
      input.currentViewportSize?.cols,
    );
    if (unknownCommand) {
      return {
        reason: 'unknown_command',
        evidence: 'screen',
        matched: 'unknown_command:claude_code',
        command: unknownCommand.command,
        rejectionKey: unknownCommand.rejectionKey,
      };
    }
  }

  const nowMs = input.nowMs ?? Date.now();
  const activeWindowMs = input.activeWindowMs ?? SUBMIT_FAILURE_ACTIVE_WINDOW_MS;
  if (
    typeof input.lastActivityAtMs === 'number'
    && input.lastActivityAtMs > 0
    && nowMs - input.lastActivityAtMs <= activeWindowMs
  ) {
    return { reason: 'still_active', evidence: 'activity' };
  }
  return { reason: 'unknown', evidence: 'none' };
}

/**
 * Whether OSC 7501 program status already shows that a write made at `sinceMs`
 * was never taken, so plain PTY output must not count as "the CLI is still
 * active" for it.
 *
 * A CLI whose every accepted input reports `working`/`blocked` (adapter
 * `programStatusProvesSubmitStart`) keeps repainting while idle: status line
 * refreshes, cursor/footer redraws and the OSC reports themselves all land as
 * PTY bytes. On 2026-12-14 a paste swallowed by Antigravity's feedback survey
 * produced only an `idle` report, yet those repaints held the warning for
 * ~100s as `still_active` and told the user it was "still processing".
 *
 * Only rules out activity when the CLI has proven it reports status this spawn
 * (a reattached pane that has not reported yet keeps the old behaviour) and is
 * not still holding a busy report from before the write (type-ahead into a
 * running turn).
 */
export function programStatusRulesOutPtyActivity(state: {
  /** Adapter declares `programStatusProvesSubmitStart`. */
  provesSubmitStart: boolean;
  /** At least one program-status report was accepted this spawn. */
  reportedThisSpawn: boolean;
  /** Program status is still holding working/blocked right now. */
  heldBusyNow: boolean;
  /** Epoch ms of the latest working/blocked report this spawn; 0 = none. */
  lastBusyAtMs: number;
  /** When the submit being checked was written. */
  sinceMs: number;
}): boolean {
  if (!state.provesSubmitStart || !state.reportedThisSpawn) return false;
  if (state.heldBusyNow) return false;
  return state.lastBusyAtMs <= state.sinceMs;
}

/** Worker-side inputs: the backend decides whether a captured screen is even
 *  authoritative. ZMX pane history is not a live view, so its text must never
 *  trip a screen gate (logged-out / menu / parked draft). */
export interface BackendSubmitFailureInput {
  backendType?: string;
  /** Current viewport/backend screen (may contain ANSI). Ignored for ZMX. */
  capturedScreenText?: string;
  /** Session CLI id — the Claude composer rules are claude-code-only. */
  cliId?: string;
  /** Submitted CLI input text for plain hook-mode composer draft detection. */
  submittedInput?: string;
  /** Pre-write screen baseline; see SubmitFailureDiagnosisInput. */
  baselineScreen?: string | null;
  baselineViewportSize?: { cols: number; rows: number } | null;
  currentViewportSize?: { cols: number; rows: number } | null;
  lastActivityAtMs?: number;
  nowMs?: number;
  activeWindowMs?: number;
}

/** Assemble the worker's pre-card diagnosis in one testable place: blanks the
 *  screen for backends whose history is non-authoritative, then delegates to
 *  the pure classifier. */
export function diagnoseBackendSubmitFailure(input: BackendSubmitFailureInput): SubmitFailureDiagnosis {
  return diagnoseSubmitFailure({
    cliId: input.cliId,
    screenText: input.backendType === 'zmx' ? '' : input.capturedScreenText,
    submittedInput: input.submittedInput,
    baselineScreen: input.baselineScreen,
    baselineViewportSize: input.baselineViewportSize,
    currentViewportSize: input.currentViewportSize,
    lastActivityAtMs: input.lastActivityAtMs,
    nowMs: input.nowMs,
    activeWindowMs: input.activeWindowMs,
  });
}

/** Claude Code writes the first prompt's transcript record only after all of
 *  its SessionStart hooks finish. On a loaded host that took minutes
 *  (2026-10-20: prompt submitted 17:46:26, hooks reported 17:49:00, record
 *  17:49:01), so a missing record before botmux's own SessionStart hook has
 *  reported is expected, not a failed submit. This bounds the wait in case the
 *  hook never reports at all. */
export const SUBMIT_SESSION_START_WAIT_MAX_MS = 10 * 60_000;
/** The record followed the SessionStart report within ~1s in the sample above;
 *  leave a loaded disk an order of magnitude before concluding. */
export const SUBMIT_POST_SESSION_START_GRACE_MS = 10_000;
/** Floor for any verdict, independent of PTY activity: slow UserPromptSubmit
 *  hooks defer the record by 5–15s, and two 20s rechecks is the budget the
 *  weak-activity path granted before PTY activity stopped counting. */
export const SUBMIT_GATED_MIN_WAIT_MS = 40_000;

/**
 * Verdict for a deferred submit recheck that still finds no transcript record,
 * for a spawn whose CLI reports a deterministic SessionStart signal (Claude
 * family with botmux's hook installed). Only that signal and the transcript
 * decide; PTY activity counts for nothing either way, because a CLI waiting on
 * its hooks and a composer holding an unsubmitted paste both keep redrawing:
 * on 2026-10-20 "pty-output shows the CLI is active" postponed the warning for
 * a prompt stuck in the composer three times, and still let a false warning
 * through for a prompt that Claude was merely holding until its hooks finished.
 */
export function decideSessionStartGatedSubmitWarning(state: {
  /** When the SessionStart signal arrived for this spawn; undefined = not yet. */
  sessionStartAtMs: number | undefined;
  /** When this submission's confirmation chain started. */
  waitingSinceMs: number;
  nowMs: number;
  graceMs?: number;
  minWaitMs?: number;
  maxWaitMs?: number;
}): { warn: false; reason: 'session-start-pending' | 'post-session-start-grace' | 'min-wait' }
  | { warn: true; reason: 'record-missing-after-session-start' | 'session-start-never-reported' } {
  const waitedMs = state.nowMs - state.waitingSinceMs;
  if (state.sessionStartAtMs === undefined) {
    return waitedMs >= (state.maxWaitMs ?? SUBMIT_SESSION_START_WAIT_MAX_MS)
      ? { warn: true, reason: 'session-start-never-reported' }
      : { warn: false, reason: 'session-start-pending' };
  }
  const graceMs = state.graceMs
    ?? parseTestMsEnv('BOTMUX_TEST_SUBMIT_POST_SESSION_START_GRACE_MS')
    ?? SUBMIT_POST_SESSION_START_GRACE_MS;
  const minWaitMs = state.minWaitMs
    ?? parseTestMsEnv('BOTMUX_TEST_SUBMIT_GATED_MIN_WAIT_MS')
    ?? SUBMIT_GATED_MIN_WAIT_MS;
  if (state.nowMs - state.sessionStartAtMs < graceMs) {
    return { warn: false, reason: 'post-session-start-grace' };
  }
  if (waitedMs < minWaitMs) return { warn: false, reason: 'min-wait' };
  return { warn: true, reason: 'record-missing-after-session-start' };
}

/** Hard ceiling for the busy-turn wait. See `shouldWaitThroughBusyTurn`. */
export const SUBMIT_BUSY_TURN_MAX_WAITS = 12;

/**
 * Whether a missing transcript record should be attributed to "the CLI is still
 * running this turn" instead of a failed submit.
 *
 * Evidence used: the adapter's own `busyPattern` on the live screen (e.g. ZCode's
 * `esc to interrupt`). That is a POSITIVE signal, unlike the weak "the PTY
 * repainted recently" clock that `still_active` represents: a draft parked in the
 * composer renders the IDLE footer, so a busy footer can only be drawn while some
 * accepted input is executing. A composer holding text cannot fake it — which is
 * exactly the case the SessionStart gate exists to catch.
 *
 * Why this is needed: on several CLIs the submit receipt is written when the turn
 * DEQUEUES, not when Enter lands. Measured 2026-10-25 on ZCode: receipt landed
 * 291s after the write, while a long tool call ran; botmux's budget was ~100s
 * (20s × 2 rechecks + 3 weak-activity silences), so it warned mid-turn while the
 * message had in fact executed. A fixed chain can never cover a turn longer than
 * the chain, so positive busy evidence must extend the wait.
 *
 * Bounded on purpose: the ceiling keeps a CLI that never finishes from muting the
 * warning forever, and once the footer clears the next recheck falls straight
 * through to the ordinary verdict.
 */
export function shouldWaitThroughBusyTurn(state: {
  /** Adapter busyPattern matched the live screen (positive mid-turn evidence). */
  busy: boolean;
  /** Screen-gate verdict already computed for this recheck. */
  diagnosisReason: SubmitFailureDiagnosisReason;
  /** How many times busy evidence has already extended this chain. */
  waitsSoFar: number;
  maxWaits?: number;
}): boolean {
  if (!state.busy) return false;
  // A gate screen means the CLI is parked on a question; it is not executing.
  if (state.diagnosisReason === 'logged_out') return false;
  if (state.diagnosisReason === 'interactive_menu') return false;
  if (state.diagnosisReason === 'session_locked') return false;
  if (state.diagnosisReason === 'unknown_command') return false;
  return state.waitsSoFar < (state.maxWaits ?? SUBMIT_BUSY_TURN_MAX_WAITS);
}

/**
 * Whether an input the CLI may still hold in its own queue (`maybeQueued`)
 * deserves more time before the missing record counts as a failure. Unlike the
 * busy-turn wait this needs no busy screen, and it lasts as long as the queue
 * evidence does: the record can only appear once the running turn ends. The
 * queued input may be someone else's, so a screen that explains the missing
 * record wins, and `maxWaitMs` keeps a lost message from staying silent.
 */
export function shouldWaitForCliQueue(state: {
  diagnosisReason: SubmitFailureDiagnosisReason;
  waitedMs: number;
  maxWaitMs: number;
}): boolean {
  if (state.waitedMs >= state.maxWaitMs) return false;
  return state.diagnosisReason === 'still_active' || state.diagnosisReason === 'unknown';
}
