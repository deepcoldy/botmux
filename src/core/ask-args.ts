/**
 * Pure helpers for `botmux ask` argument parsing.
 *
 * Kept in its own file (no I/O, no env reads) so the CSV / timeout parsing can
 * be unit-tested without spinning up a daemon. The actual CLI dispatch
 * (`cmdAsk`) lives in cli.ts and calls these helpers.
 */

import { parseAskQuestions } from './ask-questions.js';
import type { AskCardShell, AskCardTemplate, AskOption } from './ask-types.js';
import { ASK_CARD_TEMPLATES, ASK_TITLE_MAX_CHARS, MAX_ASK_BODY_MARKDOWN_BYTES, isAskCardTemplate } from './ask-types.js';

export class AskArgsError extends Error {
  constructor(
    public readonly code:
      | 'questions_invalid'
      | 'options_missing'
      | 'options_too_few'
      | 'options_empty_key'
      | 'options_duplicate_key'
      | 'timeout_out_of_range'
      | 'timeout_not_number'
      | 'mention_not_open_id'
      | 'answerer_label_invalid'
      | 'title_invalid'
      | 'template_invalid'
      | 'body_invalid'
      | 'layout_invalid'
      | 'timeout_default_invalid'
      | 'into_invalid',
    message: string,
  ) {
    super(message);
    this.name = 'AskArgsError';
  }
}

export function parseAskRequestId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(raw)) throw new AskArgsError('questions_invalid', '--request-id 需要1至256位字母数字或_-');
  return raw;
}

/** Parse `--options` CSV. Each item is either `key` (key==label) or `key=label`.
 *
 *  Rules:
 *   - Trims whitespace around each item and around `key=label` halves.
 *   - Drops empty items (trailing commas / `"a,,b"`); does not count them.
 *   - Requires ≥ 2 distinct keys after parsing.
 *   - Empty `key` (e.g. `"=label"`) is rejected.
 *   - Duplicate keys are rejected — let the caller surface a clear error rather
 *     than silently de-duping (which would change observable button count).
 *   - The first `=` splits key/label; subsequent `=` are part of the label, so
 *     `"go=继续=右"` → key=`go`, label=`继续=右`. */
export function parseAskOptions(raw: string | undefined): AskOption[] {
  if (raw === undefined || raw.trim() === '') {
    throw new AskArgsError('options_missing', '缺少 --options（需要 ≥ 2 项，例如 --options "yes,no" 或 --options "yes=继续,no=回滚"）');
  }
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const out: AskOption[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const eq = item.indexOf('=');
    let key: string;
    let label: string;
    if (eq < 0) {
      key = item;
      label = item;
    } else {
      key = item.slice(0, eq).trim();
      label = item.slice(eq + 1).trim();
      if (label === '') label = key; // `"yes="` → label falls back to key
    }
    if (key === '') {
      throw new AskArgsError(
        'options_empty_key',
        `--options 项的 key 不能为空（"${item}"）`,
      );
    }
    if (seen.has(key)) {
      throw new AskArgsError(
        'options_duplicate_key',
        `--options 出现重复 key: ${key}`,
      );
    }
    seen.add(key);
    out.push({ key, label });
  }

  if (out.length < 2) {
    throw new AskArgsError(
      'options_too_few',
      `--options 至少需要 2 项，收到 ${out.length}`,
    );
  }
  return out;
}

/** Parse `--timeout <seconds>` → milliseconds. Bounds match §7:
 *   - lower bound: 10s (sub-10s asks are almost always a bug)
 *   - upper bound: 3600s (1h)
 *   - explicit 0: no deadline for a managed explicit Ask
 *   - default: 300s (caller passes `undefined` to use it) */
export function parseAskTimeoutSeconds(
  raw: string | undefined,
  defaults: { default: number; min: number; max: number } = {
    default: 300,
    min: 10,
    max: 3600,
  },
): number {
  if (raw === undefined) return defaults.default * 1000;
  const trimmed = raw.trim();
  if (trimmed === '') return defaults.default * 1000;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new AskArgsError(
      'timeout_not_number',
      `--timeout 必须是整数秒数，收到 "${raw}"`,
    );
  }
  if (n !== 0 && (n < defaults.min || n > defaults.max)) {
    throw new AskArgsError(
      'timeout_out_of_range',
      `--timeout 范围 [${defaults.min}, ${defaults.max}] 秒，或 0 表示无限等待，收到 ${n}`,
    );
  }
  return n * 1000;
}

/** Parse `--mention <value>` → a human open_id.
 *
 *  与 `botmux send --mention` 的入参形态对齐：接受裸 open_id（`ou_xxx`）或
 *  `open_id:显示名`（显示名仅为可读性，卡片里直接渲染真实 at，不需要它）。
 *  其它 ID 形态（union_id `on_*`、user_id、邮箱）进了卡片 `<at>` 会被飞书
 *  整卡拒收，这里直接 fail loud。 */
export function parseAskMention(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === '') {
    throw new AskArgsError('mention_not_open_id', '--mention 需要一个 open_id（ou_ 开头）');
  }
  // 第一个冒号前是 open_id（与 send 的 "open_id:Display Name" 约定一致）。
  const openId = (value.includes(':') ? value.slice(0, value.indexOf(':')) : value).trim();
  if (!/^ou_[A-Za-z0-9_-]{1,128}$/.test(openId)) {
    throw new AskArgsError(
      'mention_not_open_id',
      `--mention 只接受成员的 open_id（ou_ 开头），收到 "${value}"`,
    );
  }
  return openId;
}

/** Parse `--into <om_xxx>` → a Feishu message_id (`om_` prefix) for the target topic root
 *  in the current group. Cross-chat ownership is enforced by the daemon. */
export function parseAskInto(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!/^om_[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new AskArgsError(
      'into_invalid',
      `--into 需要本群话题根消息的 message_id（om_ 开头），收到 "${raw}"`,
    );
  }
  return value;
}

/** Resolve the `(sub, rest)` pair for `botmux ask`'s top-level dispatch.
 *
 *  Input: positional args *after* the `ask` token. So for the user typing
 *  `botmux ask buttons --options yes,no "prompt"` we get
 *  `['buttons', '--options', 'yes,no', 'prompt']`; for the bare alias
 *  `botmux ask --options yes,no "prompt"` we get
 *  `['--options', 'yes,no', 'prompt']`.
 *
 *  The first positional starting with `--` means the user skipped the
 *  subcommand and went straight to flags — that's the bare-alias path; we
 *  return `sub=''` and let `cmdAsk` apply its v0.1.7 `buttons` default.
 *  Otherwise the first positional is the subcommand. */
export function normalizeAskDispatch(
  tail: ReadonlyArray<string>,
): { sub: string; rest: string[] } {
  const next = tail[0] ?? '';
  if (next.startsWith('--')) {
    return { sub: '', rest: tail.slice(0) };
  }
  return { sub: next, rest: tail.slice(1) };
}

/** Required env vars on the CLI side (§5). Returns the first missing one so
 *  the caller can produce a single, specific error message. */
export function findMissingAskEnv(
  env: NodeJS.ProcessEnv,
): string | null {
  const required = [
    'BOTMUX_SESSION_ID',
    'BOTMUX_CHAT_ID',
    'BOTMUX_LARK_APP_ID',
  ];
  for (const k of required) {
    if (!env[k] || !env[k]!.trim()) return k;
  }
  // Chat sessions have no message root; worker intentionally omits it.
  if (env.BOTMUX_SESSION_SCOPE !== 'chat' && !env.BOTMUX_ROOT_MESSAGE_ID?.trim()) {
    return 'BOTMUX_ROOT_MESSAGE_ID';
  }
  return null;
}

export const ASK_ANSWERER_LABEL_MAX_CHARS = 64;

function cleanAskLine(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Sanitize and bound a human-readable responder display label for toast copy.
 *  Replaces CR/LF/TAB with space, strips ASCII/C1 control characters and
 *  Unicode bidi overrides, collapses whitespace, trims, and caps to 64 code points. */
export function sanitizeAskAnswererLabel(raw: string): string | undefined {
  const cleaned = cleanAskLine(raw);
  if (!cleaned) return undefined;
  const chars = [...cleaned];
  return chars.length <= ASK_ANSWERER_LABEL_MAX_CHARS
    ? cleaned
    : chars.slice(0, ASK_ANSWERER_LABEL_MAX_CHARS).join('').trim();
}

/** Parse `--answerer-label <text>` → sanitized bounded display label. */
export function parseAskAnswererLabel(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const sanitized = sanitizeAskAnswererLabel(raw);
  if (!sanitized) {
    throw new AskArgsError('answerer_label_invalid', '--answerer-label 不能为空或仅包含控制字符');
  }
  return sanitized;
}

/** Shared with the daemon validator so file input preserves omitted defaults without coercing to []. */
export function parseAskQuestionsFile(raw: string) {
  let input: unknown;
  try { input = JSON.parse(raw); }
  catch { throw new AskArgsError('questions_invalid', '--questions-file 必须是有效 JSON 问题数组'); }
  const questions = parseAskQuestions(input);
  if (typeof questions === 'string') throw new AskArgsError('questions_invalid', `--questions-file: ${questions}`);
  return questions;
}

/** Sanitize a card title: one line of plain text (same cleaning as the answerer label,
 *  without its length cap). Returns undefined when nothing printable is left. */
export function sanitizeAskTitle(raw: string): string | undefined {
  return cleanAskLine(raw) || undefined;
}

/** Parse `--title <text>` → sanitized title of at most 60 code points. */
export function parseAskTitle(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const title = sanitizeAskTitle(raw);
  if (!title) throw new AskArgsError('title_invalid', '--title 不能为空或仅包含控制字符');
  if ([...title].length > ASK_TITLE_MAX_CHARS) {
    throw new AskArgsError('title_invalid', `--title 最多 ${ASK_TITLE_MAX_CHARS} 字，收到 ${[...title].length}`);
  }
  return title;
}

/** Parse `--template <color>` against the Feishu header colour list. */
export function parseAskTemplate(raw: string | undefined): AskCardTemplate | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!isAskCardTemplate(value)) {
    throw new AskArgsError('template_invalid', `--template 只接受 ${ASK_CARD_TEMPLATES.join('/')}，收到 "${raw}"`);
  }
  return value;
}

/** Remove every `<at …>` mention (and its closing tag) from caller Markdown: only `--mention`
 *  may notify anyone, so a body file can never @ a person or the whole group by accident. */
export function stripAskBodyMentions(markdown: string): string {
  // Repeat until stable: removing an inner tag can splice the outer text into a
  // new one (`<a<at>t id=all>` → `<at id=all>`), so a single pass is bypassable.
  let prev: string;
  let out = markdown;
  do {
    prev = out;
    out = out.replace(/<at\b[^>]*>[^<]*<\/at\s*>/gi, '').replace(/<\/?at\b[^>]*>/gi, '');
  } while (out !== prev);
  return out;
}

/** Validate `--body-file` content (already read as UTF-8): ≤ 8 KiB, mentions removed,
 *  not blank. Shared with the daemon validator so both sides store the same bytes. */
export function parseAskBodyMarkdown(raw: string): string {
  if (Buffer.byteLength(raw, 'utf8') > MAX_ASK_BODY_MARKDOWN_BYTES) {
    throw new AskArgsError('body_invalid', `--body-file 不能超过 ${MAX_ASK_BODY_MARKDOWN_BYTES / 1024} KiB`);
  }
  const body = stripAskBodyMentions(raw).replace(/\r\n?/g, '\n').trim();
  if (!body) throw new AskArgsError('body_invalid', '--body-file 内容为空');
  return body;
}

/** Parse `--layout <value>`. */
export function parseAskLayout(raw: string | undefined): AskCardShell['layout'] {
  if (raw === undefined) return undefined;
  const layout = raw.trim();
  if (layout !== 'row' && layout !== 'dropdown') {
    throw new AskArgsError('layout_invalid', `--layout 只支持 row 或 dropdown，收到 "${raw}"`);
  }
  return layout;
}

/** Check `--timeout-default <key>`: a key of `--options`, single choice, and a real deadline. */
export function parseAskTimeoutDefault(
  raw: string | undefined,
  context: { options: ReadonlyArray<AskOption> | undefined; multiSelect: boolean; timeoutMs: number },
): string | undefined {
  if (raw === undefined) return undefined;
  const key = raw.trim();
  if (!context.options) {
    throw new AskArgsError('timeout_default_invalid', '--timeout-default 只能配合 --options 使用（不支持 --questions-file）');
  }
  if (context.multiSelect) throw new AskArgsError('timeout_default_invalid', '--timeout-default 不能与 --multi 混用');
  if (context.timeoutMs === 0) throw new AskArgsError('timeout_default_invalid', '--timeout-default 需要有限的 --timeout，不能配 --timeout 0');
  if (!context.options.some(option => option.key === key)) {
    throw new AskArgsError('timeout_default_invalid', `--timeout-default 的 key 必须在 --options 里，收到 "${raw}"`);
  }
  return key;
}
