import type { PendingAsk, AskResult } from '../../core/ask-types.js';
import { t, type Locale } from '../../i18n/index.js';
import {
  askEyebrow, askForm, askLocalizedFooter, askReplyHint, buildAskSettledBody, deadlineLine, escapeQuestion,
  larkCardText, optionControls, plainText, questionBlock, questionHeading, shellPendingFooterLine,
  shellSettledFooterLine, submitButton, submittedByLine, type AskDensity,
} from './ask-card-look.js';

// Shared by standalone and inline cards. Choice changes stay client-side inside
// ONE Card 2.0 form: no toggle callback/repaint may discard an unfinished input.
const safe = (s: string) => s.replace(/[\\`*_[\]<>!~&]/g, c => `\\${c}`);
const plain = (content: string) => ({ tag: 'plain_text', content });

export const ASK_FORM_CANCEL_ACTION = 'ask_form_cancel';

/** Feishu form callbacks can return just `action.name` and `form_value`. */
export function readDropdownFormButton(name?: string): Record<string, string> | undefined {
  if (typeof name !== 'string') return undefined;
  const match = /^af([sc])_([a-f0-9]{8})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{12})_([a-f0-9]{8})$/.exec(name);
  if (!match) return undefined;
  return { action: match[1] === 's' ? 'ask_form_submit' : ASK_FORM_CANCEL_ACTION,
    ask_id: match.slice(2, 7).join('-'), nonce: match[7]! };
}

function dropdownFormButtons(ask: Pick<PendingAsk, 'askId' | 'nonce'>, locale: Locale, includeI18n = true) {
  const identity = `${ask.askId.replaceAll('-', '')}_${ask.nonce}`;
  const button = (name: string, labelKey: string, type: string) => ({
    tag: 'button', name: `${name}_${identity}`, type, width: 'fill',
    text: plainText(larkCardText(locale, loc => t(labelKey, undefined, loc), includeI18n)), form_action_type: 'submit',
  });
  return { tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px', columns: [
    button('afs', 'card.ask.submit', 'primary_filled'),
    button('afc', 'card.ask.cancel', 'default'),
  ].map(element => ({ tag: 'column', width: 'weighted', weight: 1, elements: [element] })) };
}

export interface AskFormOptions {
  /** A ready `<at>` tag, drawn only while unsettled. */
  mention?: string;
  /** Limits each option description (the standalone card's byte budget). */
  descriptionCap?: number;
  density?: AskDensity;
  /** Formats question prompt text (defaults to preserving web links with every tag inert). */
  prompt?: (text: string) => string;
  /** Bold question line (a card with `--body-file`). */
  boldQuestion?: boolean;
  /** The Ask set a card shell field: one-line shell footers instead of the form instructions. */
  shell?: boolean;
  /** Attach Card JSON 2.0 `i18n_content` to system prompts/statuses (default true; false on tight-budget fallback). */
  includeI18n?: boolean;
}

/**
 * Body of an input form Ask (`question.input`), without header: the questions in one form
 * (inputs, and checker rows for choice questions), one submit, and the footer. Settled: each
 * question with its submitted value.
 */
export function renderAskFormBody(ask: PendingAsk, locale: Locale, result?: AskResult, valueCap = 300,
  extras: AskFormOptions = {}): { elements: Array<Record<string, any>>; descriptionsTruncated: boolean } {
  const includeI18n = extras.includeI18n ?? true;
  const descriptionCap = extras.descriptionCap ?? Infinity;
  const formatPrompt = extras.prompt ?? escapeQuestion;
  const total = ask.questions.length;
  const approvalDisclaimer = (loc: Locale) => ask.answererOpenId ? ''
    : loc === 'en' ? 'Answering does not grant business approval.' : '作答不代表具备业务批准权。';
  const now = Date.now();
  if (result) {
    // A shell card says how it ended in its footer (see shellSettledFooterLine), not in the body.
    const detail = extras.shell ? undefined
      : result.kind === 'timedOut'
        ? larkCardText(locale, loc => loc === 'en' ? 'Timed out — no approval was given.' : '等待已超时，未获得确认。', includeI18n)
        : result.kind === 'invalidated'
          ? (() => {
            const safeReason = safe(result.reason.length > valueCap ? `${result.reason.slice(0, valueCap)}…` : result.reason);
            return larkCardText(locale, loc => `${loc === 'en' ? 'Invalidated' : '已失效'}：${safeReason}`, includeI18n);
          })()
          : undefined;
    const body = buildAskSettledBody(ask, result, { locale, prompt: formatPrompt, descriptionCap, valueCap, detail, density: extras.density,
      boldQuestion: extras.boldQuestion, includeI18n });
    return { descriptionsTruncated: body.descriptionsTruncated, elements: [...body.elements, extras.shell
      ? askLocalizedFooter(locale, loc => ({ first: shellSettledFooterLine(ask, result, loc, now) }), includeI18n)
      : askLocalizedFooter(locale, loc => ({
        first: result.kind === 'answered' ? submittedByLine(result.by, ask, loc) : deadlineLine(ask, loc),
        extraLines: result.kind === 'answered' ? [] : [approvalDisclaimer(loc)],
      }), includeI18n)] };
  }
  const dropdown = ask.layout === 'dropdown';
  const density = dropdown ? 'dropdown' : extras.density ?? 'rows';
  let descriptionsTruncated = false;
  const blocks = ask.questions.flatMap((q, i) => {
    const children: Array<Record<string, any>> = [];
    if (dropdown) children.push({ tag: 'markdown', content: formatPrompt(q.prompt) });
    else {
      const hint = q.input ? q.input.required === false ? 'card.ask.how.optional' : 'card.ask.how.required'
        : q.multiSelect ? 'card.ask.how.multi' : 'card.ask.how.single';
      children.push(askEyebrow(q, locale, hint, includeI18n));
      children.push(...questionHeading(formatPrompt(q.prompt), i, total, extras.boldQuestion));
    }
    if (q.input) {
      // number uses text transport intentionally: validate decimals server-side
      // without coercion/precision loss or inventing a platform-specific widget.
      // Caller-provided placeholders stay literal (no `i18n_content`); system defaults localize.
      const placeholder = q.input.placeholder !== undefined
        ? plain(q.input.placeholder)
        : plainText(larkCardText(locale, loc => q.input!.type === 'number'
          ? (loc === 'en' ? 'Enter a number' : '请输入数值')
          : (loc === 'en' ? 'Enter your answer' : '请输入内容'), includeI18n));
      children.push({ tag: 'input', name: `q${i}`, input_type: q.input.type === 'number' ? 'text' : 'multiline_text',
        // Let Cancel work with unfinished input; submitAskForm still enforces required fields.
        width: 'fill', required: !dropdown && q.input.required !== false, max_length: q.input.maxLength ?? 1000,
        placeholder });
    } else {
      const selected = new Set(ask.selections?.[i] ?? q.defaultSelectedKeys ?? []);
      const controls = optionControls(q, i, selected, locale, density, descriptionCap, includeI18n);
      descriptionsTruncated ||= controls.truncated;
      children.push(...controls.elements);
    }
    if (dropdown) return children;
    return density === 'bare' ? children.filter(child => child.text_size !== 'notation') : [questionBlock(children)];
  });
  const submit = dropdown ? dropdownFormButtons(ask, locale, includeI18n) : submitButton(
    'ask_form_submit',
    larkCardText(locale, loc => t('card.ask.submit', undefined, loc), includeI18n),
    { action: 'ask_form_submit', ask_id: ask.askId, nonce: ask.nonce },
  );
  return { descriptionsTruncated, elements: [
    ...(extras.mention ? [{ tag: 'markdown', content: extras.mention }] : []),
    askForm(ask, [...blocks, submit]),
    extras.shell ? askLocalizedFooter(locale, loc => ({
      first: shellPendingFooterLine(ask, loc, askReplyHint(ask, loc), now),
      extraLines: [descriptionsTruncated ? t('card.ask.descriptions_truncated', undefined, loc) : ''],
    }), includeI18n) : askLocalizedFooter(locale, loc => ({
      first: deadlineLine(ask, loc),
      extraLines: [
        ask.allowTextReply === false
          ? (loc === 'en' ? 'Submit choices and inputs together; unsent defaults are not answers.'
            : '选项与输入一起提交；未提交的预选不算回答。')
          : (loc === 'en' ? 'Submit choices and inputs together. A chat reply replaces the whole form; unsent defaults are not answers.'
            : '选项与输入一起提交。也可在话题里写完整答案替代整张表单；未提交的预选不算回答。'),
        approvalDisclaimer(loc),
        descriptionsTruncated ? t('card.ask.descriptions_truncated', undefined, loc) : '',
      ],
    }), includeI18n),
  ] };
}

export function buildAskFormElements(ask: PendingAsk, locale: Locale, result?: AskResult, valueCap = 300,
  extras: AskFormOptions = {}): Array<Record<string, any>> {
  return renderAskFormBody(ask, locale, result, valueCap, extras).elements;
}
