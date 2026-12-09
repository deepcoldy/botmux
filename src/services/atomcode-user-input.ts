import { bridgeCodexUserInput, CodexAskAnswerInvalidError, type CodexUserInputContext } from './codex-user-input.js';

export interface AtomcodeOptionChoice {
  value: string;
  label: string;
  description?: string;
}

export interface AtomcodeFormField {
  id: string;
  prompt: string;
  multi: boolean;
  required: boolean;
  options?: AtomcodeOptionChoice[];
  minItems?: number;
  maxItems?: number;
}

export interface ParsedAtomcodeForm {
  message: string;
  fields: AtomcodeFormField[];
}

export type AtomcodeElicitationResult =
  | { action: 'accept'; content: Record<string, string | string[]> }
  | { action: 'decline' }
  | { action: 'cancel' };

export type AtomcodePermissionResult =
  | { outcome: { outcome: 'selected'; optionId: string } }
  | { outcome: { outcome: 'cancelled' } };

const FORBIDDEN_FIELD_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SUBJECT_CHARS = 240;
const MAX_DIFF_PREVIEW_CHARS = 600;
const MAX_DIFF_LINES_PER_SIDE = 6;
const MAX_DIFF_LINE_CHARS = 120;
const MAX_CONTENT_PREVIEW_CHARS = 300;
const MAX_RAW_INPUT_CHARS = 300;

const isObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const unsupported = () => new Error('atomcode ACP 表单包含不支持或不完整的字段');

function isAskCancellationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // `bridgeCodexUserInput` throws `ask not answered (<AskResult.kind>)` where
  // the real broker terminal kinds are `timedOut` and `invalidated` (see
  // src/core/ask-types.ts). `cancelled`/`expired` are kept for test doubles and
  // alternate ask bridges. `card_delivery_failed` surfaces as a distinct
  // "Confirmation card could not be delivered" error and must propagate.
  return /ask not answered \((?:timedOut|invalidated|cancelled|expired)\b/i.test(error.message);
}

function parseChoices(rawEnum: unknown, rawTitled: unknown): AtomcodeOptionChoice[] | undefined {
  if (rawEnum !== undefined && rawTitled !== undefined) throw unsupported();
  if (rawEnum !== undefined) {
    if (!Array.isArray(rawEnum) || !rawEnum.length || rawEnum.length > 20) throw unsupported();
    const seen = new Set<string>();
    return rawEnum.map(item => {
      if (typeof item !== 'string' || !item.trim() || seen.has(item)) throw unsupported();
      seen.add(item);
      return { value: item, label: item };
    });
  }
  if (rawTitled !== undefined) {
    if (!Array.isArray(rawTitled) || !rawTitled.length || rawTitled.length > 20) throw unsupported();
    const seen = new Set<string>();
    return rawTitled.map(item => {
      if (!isObject(item) || typeof item.const !== 'string' || !item.const || seen.has(item.const)) {
        throw unsupported();
      }
      seen.add(item.const);
      const label = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : item.const;
      const description = typeof item.description === 'string' && item.description.trim()
        ? item.description.trim()
        : undefined;
      return { value: item.const, label, description };
    });
  }
  return undefined;
}

function disambiguateLabels<T extends { label: string }>(options: T[]): T[] {
  // Reserve every raw label first: a raw option may already carry a
  // suffix-style name such as `Allow (1)`, and generated suffixes must never
  // collide with a raw label or with another assigned label (R3 P2, review
  // 6229041722: Allow / Allow / `Allow (1)` used to yield Allow (1) /
  // Allow (2) / Allow (1) and trip the uniqueness guard).
  const rawCounts = new Map<string, number>();
  for (const o of options) rawCounts.set(o.label, (rawCounts.get(o.label) ?? 0) + 1);
  const usedLabels = new Set<string>(options.map(o => o.label));
  const groupOccurrence = new Map<string, number>();
  const disambiguated = options.map(o => {
    if ((rawCounts.get(o.label) ?? 1) === 1) return { ...o };
    const occurrence = (groupOccurrence.get(o.label) ?? 0) + 1;
    groupOccurrence.set(o.label, occurrence);
    let candidate = `${o.label} (${occurrence})`;
    let suffix = occurrence + 1;
    while (usedLabels.has(candidate)) {
      candidate = `${o.label} (${suffix})`;
      suffix += 1;
    }
    usedLabels.add(candidate);
    return { ...o, label: candidate };
  });
  if (new Set(disambiguated.map(o => o.label)).size !== disambiguated.length) throw unsupported();
  return disambiguated;
}

/** Parse AtomCode's ACP form elicitation schema (JSON Schema enum/items.enum as
 *  well as titled oneOf/anyOf). Fail closed on unsupported shapes. */
export function parseAtomcodeForm(params: unknown): ParsedAtomcodeForm {
  if (!isObject(params) || params.mode !== 'form' || !isObject(params.requestedSchema)) {
    throw unsupported();
  }
  const schema = params.requestedSchema;
  if (schema.type !== 'object' || !isObject(schema.properties)) throw unsupported();
  const entries = Object.entries(schema.properties);
  if (
    !entries.length
    || entries.length > 24
    || (schema.required !== undefined && (
      !Array.isArray(schema.required)
      || schema.required.some((id: unknown) => typeof id !== 'string' || !Object.hasOwn(schema.properties, id))
    ))
  ) {
    throw unsupported();
  }

  // Reject schema keywords we cannot validate (e.g. pattern/minLength) rather than returning values that violate them.
  const allowedPropKeys = new Set([
    'type',
    'title',
    'description',
    'enum',
    'oneOf',
    'items',
    'default',
    'uniqueItems',
    'minItems',
    'maxItems',
  ]);
  const allowedItemKeys = new Set(['type', 'enum', 'anyOf']);

  const fields: AtomcodeFormField[] = entries.map(([id, value]) => {
    if (!id || FORBIDDEN_FIELD_IDS.has(id) || !isObject(value) || !['string', 'array'].includes(value.type)) {
      throw unsupported();
    }
    if (Object.keys(value).some(key => !allowedPropKeys.has(key))) throw unsupported();
    const multi = value.type === 'array';
    let options: AtomcodeOptionChoice[] | undefined;
    let minItems: number | undefined;
    let maxItems: number | undefined;
    if (multi) {
      if (value.enum !== undefined || value.oneOf !== undefined) throw unsupported();
      if (!isObject(value.items) || Object.keys(value.items).some(key => !allowedItemKeys.has(key))) {
        throw unsupported();
      }
      if (value.items.type !== undefined && value.items.type !== 'string') throw unsupported();
      options = parseChoices(value.items.enum, value.items.anyOf);
      if (!options) throw unsupported();
      if (value.minItems !== undefined) {
        if (!Number.isSafeInteger(value.minItems) || value.minItems < 0 || value.minItems > options.length) {
          throw unsupported();
        }
        minItems = value.minItems;
      }
      if (value.maxItems !== undefined) {
        if (!Number.isSafeInteger(value.maxItems) || value.maxItems < 1) throw unsupported();
        maxItems = value.maxItems;
      }
      if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
        throw unsupported();
      }
    } else {
      if (
        value.items !== undefined
        || value.uniqueItems !== undefined
        || value.minItems !== undefined
        || value.maxItems !== undefined
      ) {
        throw unsupported();
      }
      options = parseChoices(value.enum, value.oneOf);
    }
    if (options) options = disambiguateLabels(options);
    const details = (options ?? [])
      .filter(o => o.description)
      .map(o => `${o.label}: ${o.description}`);
    const prompt = [value.title ?? id, value.description, ...details]
      .filter(part => typeof part === 'string' && part.trim())
      .join('\n\n');
    return {
      id,
      multi,
      options,
      required: schema.required?.includes(id) === true,
      prompt,
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
    };
  });

  return {
    message: typeof params.message === 'string' && params.message.trim()
      ? params.message.trim()
      : 'AtomCode 需要你的选择',
    fields,
  };
}

type Ask = typeof bridgeCodexUserInput;

export async function bridgeAtomcodeForm(
  context: CodexUserInputContext,
  params: unknown,
  signal: AbortSignal,
  ask: Ask = bridgeCodexUserInput,
): Promise<AtomcodeElicitationResult> {
  signal.throwIfAborted();
  const { message, fields } = parseAtomcodeForm(params);
  const content: Record<string, string | string[]> = Object.create(null);
  const choiceFields = fields.filter(f => f.options);
  const meta = choiceFields.map(field => {
    const labels = field.options!.map(o => o.label);
    const unique = (label: string) => {
      let candidate = label;
      let suffix = 2;
      while (labels.includes(candidate)) candidate = `${label}（${suffix++}）`;
      labels.push(candidate);
      return candidate;
    };
    const skip = !field.required && !field.multi ? unique('跳过此项（可选）') : undefined;
    // The Ask card broker requires >= 2 options per choice question.
    const cancel = labels.length < 2 ? unique('取消本次提问') : undefined;
    return { field, skip, cancel, labels };
  });

  if (meta.length) {
    let result;
    try {
      result = await ask(context, {
        questions: meta.map(m => ({
          id: m.field.id,
          question: [message, m.field.prompt].filter(Boolean).join('\n\n'),
          multiSelect: m.field.multi,
          options: m.labels.map(label => ({ label })),
        })),
      }, signal);
    } catch (error) {
      if (!signal.aborted && isAskCancellationError(error)) {
        return { action: 'cancel' };
      }
      throw error;
    }
    signal.throwIfAborted();
    for (const m of meta) {
      const values = result.answers[m.field.id]?.answers;
      if (!Array.isArray(values) || values.some(v => !m.labels.includes(v))) {
        throw new Error('atomcode ACP 提问未获得有效选择；多题请在卡片中逐项作答');
      }
      if (m.cancel && values.includes(m.cancel)) {
        return { action: 'cancel' };
      }
      if (m.skip && values.includes(m.skip)) continue;
      const selected = values.flatMap(label => m.field.options!.filter(o => o.label === label).map(o => o.value));
      if (m.field.required && !selected.length) {
        throw new Error('atomcode ACP 必填问题没有答案');
      }
      if (m.field.multi) {
        if (m.field.minItems !== undefined && selected.length < m.field.minItems) {
          throw new Error(`atomcode ACP 多选题至少需要选择 ${m.field.minItems} 项`);
        }
        if (m.field.maxItems !== undefined && selected.length > m.field.maxItems) {
          throw new Error(`atomcode ACP 多选题最多只能选择 ${m.field.maxItems} 项`);
        }
        content[m.field.id] = selected;
      } else if (selected.length) {
        content[m.field.id] = selected[0];
      }
    }
  }

  // Ask free-text fields individually: the Ask broker captures one free-text reply per card, not per field.
  for (const field of fields.filter(f => !f.options)) {
    if (!field.required) {
      let choice;
      try {
        choice = await ask(context, {
          questions: [{
            id: field.id,
            question: `${message}\n\n${field.prompt}（可选）`,
            options: [{ label: '填写' }, { label: '跳过' }],
          }],
        }, signal);
      } catch (error) {
        if (!signal.aborted && isAskCancellationError(error)) {
          return { action: 'cancel' };
        }
        throw error;
      }
      signal.throwIfAborted();
      if (choice.answers[field.id]?.answers[0] === '跳过') continue;
      if (choice.answers[field.id]?.answers[0] !== '填写') {
        throw new Error('atomcode ACP 可选字段未获得有效选择');
      }
    }
    let result;
    try {
      result = await ask(context, {
        questions: [{ id: field.id, question: `${message}\n\n${field.prompt}` }],
      }, signal);
    } catch (error) {
      if (!signal.aborted && isAskCancellationError(error)) {
        return { action: 'cancel' };
      }
      throw error;
    }
    signal.throwIfAborted();
    const values = result.answers[field.id]?.answers;
    if (!Array.isArray(values) || values.length !== 1 || typeof values[0] !== 'string' || !values[0].trim()) {
      throw new Error('atomcode ACP 文本问题没有答案');
    }
    content[field.id] = values[0];
  }

  return { action: 'accept', content };
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

function summarizeRawInput(rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) return '';
  try {
    const text = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
    const trimmed = text.trim();
    if (!trimmed || trimmed === '{}') return '';
    return truncateText(trimmed, MAX_RAW_INPUT_CHARS);
  } catch {
    return '';
  }
}

function previewLines(text: string, prefix: string): string[] {
  const out: string[] = [];
  let start = 0;
  while (start <= text.length && out.length < MAX_DIFF_LINES_PER_SIDE) {
    const nl = text.indexOf('\n', start);
    const end = nl < 0 ? text.length : nl;
    const rawLine = end - start > MAX_DIFF_LINE_CHARS
      ? `${text.slice(start, start + MAX_DIFF_LINE_CHARS)}…`
      : text.slice(start, end);
    out.push(`${prefix}${rawLine}`);
    if (nl < 0) break;
    start = nl + 1;
  }
  return out;
}

function summarizeDiffEntry(entry: Record<string, any>): string {
  const path = typeof entry.path === 'string' && entry.path.trim()
    ? truncateText(entry.path, 160)
    : '(file)';
  const oldText = typeof entry.oldText === 'string' ? entry.oldText : '';
  const newText = typeof entry.newText === 'string' ? entry.newText : '';
  const lines: string[] = [`文件：${path}`];
  if (oldText) {
    lines.push(...previewLines(oldText, '- '));
  }
  if (newText) {
    lines.push(...previewLines(newText, '+ '));
  }
  return lines.join('\n');
}

function summarizeToolCallContent(content: unknown): string {
  if (!Array.isArray(content) || !content.length) return '';
  const diffParts: string[] = [];
  const textParts: string[] = [];
  let diffChars = 0;
  let textChars = 0;
  for (const entry of content) {
    if (!isObject(entry)) continue;
    if (entry.type === 'diff') {
      if (diffChars > MAX_DIFF_PREVIEW_CHARS) continue;
      const summary = summarizeDiffEntry(entry);
      diffParts.push(summary);
      diffChars += summary.length + 2;
    } else if (entry.type === 'content' && isObject(entry.content) && entry.content.type === 'text' && typeof entry.content.text === 'string') {
      if (textChars > MAX_CONTENT_PREVIEW_CHARS) continue;
      const snippet = truncateText(entry.content.text, MAX_CONTENT_PREVIEW_CHARS);
      if (snippet) {
        textParts.push(snippet);
        textChars += snippet.length + 1;
      }
    }
  }
  const sections: string[] = [];
  if (diffParts.length) {
    sections.push(`变更预览：\n${truncateText(diffParts.join('\n\n'), MAX_DIFF_PREVIEW_CHARS)}`);
  }
  if (textParts.length) {
    sections.push(truncateText(textParts.join('\n'), MAX_CONTENT_PREVIEW_CHARS));
  }
  return sections.join('\n\n');
}

/** Format a rich, bounded human-readable permission prompt from AtomCode's
 *  `session/request_permission` toolCall metadata (`title`, `kind`, diff `content`,
 *  and `rawInput`). */
export function formatAtomcodePermissionPrompt(params: Record<string, any>): string {
  const toolCall = isObject(params.toolCall) ? params.toolCall : {};
  const toolName = typeof toolCall._meta?.atomcode?.toolName === 'string' && toolCall._meta.atomcode.toolName.trim()
    ? toolCall._meta.atomcode.toolName.trim()
    : undefined;
  const title = typeof toolCall.title === 'string' && toolCall.title.trim()
    ? toolCall.title.trim()
    : undefined;
  const kind = typeof toolCall.kind === 'string' && toolCall.kind.trim()
    ? toolCall.kind.trim()
    : undefined;

  let subject: string;
  if (toolName && title) {
    subject = title.toLowerCase().includes(toolName.toLowerCase()) ? title : `[${toolName}] ${title}`;
  } else {
    subject = title ?? toolName ?? kind ?? '执行工具';
  }
  if (kind && !subject.toLowerCase().includes(kind.toLowerCase()) && !toolName) {
    subject = `[${kind}] ${subject}`;
  }
  subject = truncateText(subject, MAX_SUBJECT_CHARS);

  const sections: string[] = [`AtomCode 请求权限：${subject}`];
  const contentSummary = summarizeToolCallContent(toolCall.content);
  if (contentSummary) {
    sections.push(contentSummary);
  }
  const inputSummary = summarizeRawInput(toolCall.rawInput);
  if (inputSummary) {
    sections.push(`参数：${inputSummary}`);
  }
  return sections.join('\n\n');
}

export async function bridgeAtomcodePermission(
  context: CodexUserInputContext,
  params: unknown,
  signal: AbortSignal,
  ask: Ask = bridgeCodexUserInput,
): Promise<AtomcodePermissionResult> {
  signal.throwIfAborted();
  if (!isObject(params) || !Array.isArray(params.options) || params.options.length < 1 || params.options.length > 10) {
    throw unsupported();
  }
  const ids = new Set<string>();
  const parsedOptions = params.options.map((option: unknown) => {
    if (!isObject(option) || typeof option.optionId !== 'string' || !option.optionId.trim() || ids.has(option.optionId)) {
      throw unsupported();
    }
    ids.add(option.optionId);
    const label = typeof option.name === 'string' && option.name.trim()
      ? option.name.trim()
      : option.optionId;
    return { id: option.optionId, label };
  });

  const options = disambiguateLabels(parsedOptions);
  const labels = options.map(o => o.label);
  let syntheticCancelLabel: string | undefined;
  if (labels.length < 2) {
    let candidate = '取消';
    let suffix = 2;
    while (labels.includes(candidate)) candidate = `取消（${suffix++}）`;
    syntheticCancelLabel = candidate;
    labels.push(candidate);
  }

  const question = formatAtomcodePermissionPrompt(params);
  let result;
  try {
    result = await ask({ ...context, permission: true }, {
      questions: [{ id: 'permission', question, allowCustom: false, options: labels.map(label => ({ label })) }],
    }, signal);
  } catch (error) {
    if (!signal.aborted && (isAskCancellationError(error) || error instanceof CodexAskAnswerInvalidError)) {
      return { outcome: { outcome: 'cancelled' } };
    }
    throw error;
  }
  signal.throwIfAborted();

  const answers = result.answers.permission?.answers;
  if (!Array.isArray(answers) || answers.length !== 1) {
    return { outcome: { outcome: 'cancelled' } };
  }
  const answer = answers[0];
  if (typeof answer !== 'string' || (syntheticCancelLabel && answer === syntheticCancelLabel)) {
    return { outcome: { outcome: 'cancelled' } };
  }
  const selected = options.find(o => o.label === answer);
  if (!selected) {
    return { outcome: { outcome: 'cancelled' } };
  }
  return { outcome: { outcome: 'selected', optionId: selected.id } };
}
