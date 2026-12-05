export interface OncallCardField {
  key: string;
  label: string;
  required: boolean;
  requiredMessage?: string;
  /** Static placeholder text from Oncall's base/custom placeholder config. */
  placeholder?: string;
  /** Static guidance from Oncall's helper.tooltip / helper.help. */
  help?: string;
  /** Static prefilled default value (text or matching static choice value). */
  defaultValue?: string | number | boolean;
  /** Missing on persisted single-line fields from older versions. */
  type?: 'input' | 'textArea' | 'radio' | 'select';
  options?: { value: string | number | boolean; label: string }[];
}

export interface BotmuxFormFallbackInfo {
  fieldKey?: string;
  code: string;
}

export const ONCALL_FIELD_LIMIT = 1000;
const ONCALL_HELP_LIMIT = 500;
const ONCALL_PLACEHOLDER_LIMIT = 200;

const ALLOWED_INLINE_HELP_TAGS = new Set(['span', 'b', 'strong', 'i', 'em', 'u', 'code', 'small']);
const ALLOWED_BLOCK_HELP_TAGS = new Set(['p', 'div', 'li', 'ul', 'ol']);

function object(value: unknown, keys: string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).every(key => keys.includes(key))) return record;
}

function literal(value: unknown): unknown {
  const wrapped = object(value, ['sourceType', 'value']);
  return wrapped?.sourceType === 'value' ? wrapped.value : value;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

/**
 * Normalize static helper guidance to plain text for Feishu card notation markdown.
 * Converts simple safe formatting HTML (<br>, <p>, <div>, inline emphasis, https/http <a>)
 * and rejects complex, unsafe, or malformed HTML so those forms stay on the native sidebar.
 */
function normalizeStaticHelpText(raw: string): string | undefined {
  if (!/<(?:\/?[a-z]|!)/i.test(raw)) {
    const plain = raw.trim();
    if (!plain) return '';
    return [...plain].length <= ONCALL_HELP_LIMIT ? plain : undefined;
  }
  const tagPattern = /<(\/?)([a-z][a-z0-9]*)(?:\s+([^>]*)|\/?)>/gi;
  let output = '';
  let lastIndex = 0;
  let activeLinkHref: string | undefined;
  let activeLinkText = '';
  const appendText = (chunk: string) => {
    const decoded = decodeHtmlEntities(chunk);
    if (activeLinkHref !== undefined) activeLinkText += decoded;
    else output += decoded;
  };
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(raw)) !== null) {
    const before = raw.slice(lastIndex, match.index);
    if (/<(?:\/?[a-z]|!)/i.test(before)) return undefined;
    appendText(before);
    lastIndex = match.index + match[0].length;
    const closing = match[1] === '/';
    const tag = match[2]!.toLowerCase();
    const attrs = match[3] ?? '';
    if (closing && attrs.trim()) return undefined;
    if (/(?:^|\s)on[a-z]+\s*=/i.test(attrs)) return undefined;
    if (tag === 'br') {
      if (closing) return undefined;
      appendText('\n');
      continue;
    }
    if (ALLOWED_INLINE_HELP_TAGS.has(tag)) continue;
    if (ALLOWED_BLOCK_HELP_TAGS.has(tag)) {
      if (activeLinkHref !== undefined) return undefined;
      if (output && !output.endsWith('\n')) output += '\n';
      continue;
    }
    if (tag === 'a') {
      if (!closing) {
        if (activeLinkHref !== undefined) return undefined;
        const hrefMatch = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
        const rawHref = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim();
        if (rawHref) {
          let parsed: URL;
          try { parsed = new URL(decodeHtmlEntities(rawHref)); }
          catch { return undefined; }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
          activeLinkHref = parsed.href;
        } else {
          activeLinkHref = '';
        }
        activeLinkText = '';
      } else {
        if (activeLinkHref === undefined) return undefined;
        const label = activeLinkText.trim();
        const href = activeLinkHref;
        activeLinkHref = undefined;
        activeLinkText = '';
        if (href) {
          if (!label || label === href) output += href;
          else if (label.includes(href)) output += label;
          else output += `${label} (${href})`;
        } else {
          output += label;
        }
      }
      continue;
    }
    return undefined;
  }
  const trailing = raw.slice(lastIndex);
  if (/<(?:\/?[a-z]|!)/i.test(trailing) || activeLinkHref !== undefined) return undefined;
  appendText(trailing);
  const normalized = output
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return '';
  return [...normalized].length <= ONCALL_HELP_LIMIT ? normalized : undefined;
}

/** Only map fields whose behavior can be reproduced in a Feishu card. */
export function botmuxOncallFields(
  workflow: unknown[] | undefined,
  onUnsupported?: (reason: string, info?: BotmuxFormFallbackInfo) => void,
): OncallCardField[] | undefined {
  const unsupported = (reason: string, info?: BotmuxFormFallbackInfo): undefined => {
    onUnsupported?.(reason, info);
    return undefined;
  };
  if (!workflow) return unsupported('未取得完整表单定义，需要在 Oncall 侧栏填写。', { code: 'missing_workflow' });
  if (!workflow.length) return;
  if (workflow.length > 20) return unsupported('表单超过 20 个字段，需要在 Oncall 侧栏填写。', { code: 'too_many_fields' });
  const fields: OncallCardField[] = [];
  const keys = new Set<string>();
  for (const item of workflow) {
    const field = object(item, ['base', 'custom', 'shown', 'helper', 'validate', 'validations']);
    const base = object(field?.base, ['key', 'label', 'type', 'disabled', 'ignoreReadonly', 'defaultValue', 'required', 'placeholder']);
    if (!base || typeof base.key !== 'string' || !base.key || keys.has(base.key)
      || typeof base.label !== 'string' || !base.label.trim() || base.label.length > 80) {
      return unsupported('表单含无法识别的字段配置，需要在 Oncall 侧栏填写。', {
        fieldKey: typeof (item as any)?.base?.key === 'string' ? (item as any).base.key : undefined,
        code: 'unrecognized_field',
      });
    }
    const fieldKey = base.key;
    const type = base.type;
    const fail = (detail: string, code: string) => unsupported(`「${base.label}」${detail}，需要在 Oncall 侧栏填写。`, { fieldKey, code });
    if (!['input', 'textArea', 'radio', 'select'].includes(type as string)) {
      const names: Record<string, string> = { imageUpload: '图片上传', fileUpload: '文件上传', subForm: '子表单' };
      return fail(`使用了分类卡暂不支持的${names[String(type)] ?? '字段类型'}`, `unsupported_type_${String(type)}`);
    }
    if ([base.disabled, base.ignoreReadonly].some(value => value !== undefined && literal(value) !== false)) {
      return fail('含只读配置', 'readonly_field');
    }
    const rawDefault = base.defaultValue === undefined ? undefined : literal(base.defaultValue);
    const hasNonEmptyDefault = rawDefault !== undefined && rawDefault !== null && rawDefault !== '';
    const choice = type === 'radio' || type === 'select';
    const custom = object(field?.custom, choice
      ? ['valueType', 'isRemoteOptions', 'customOptions', 'selectFirst', 'itemStyle', 'valueTrigger', 'placeholder',
        ...(type === 'select' ? ['isMultiple', 'allowCreate', 'checkValueInOptions', 'complete'] : [])]
      : ['valueTrigger', 'placeholder']);
    if (field?.custom !== undefined && (!custom || (custom.valueTrigger !== undefined && custom.valueTrigger !== 'onChange'))) {
      return fail('含未支持的控件配置', 'unsupported_custom');
    }
    let placeholder: string | undefined;
    for (const rawPlaceholder of [base.placeholder, custom?.placeholder]) {
      if (rawPlaceholder === undefined) continue;
      const value = literal(rawPlaceholder);
      if (value === undefined || value === null || value === '') continue;
      if (typeof value !== 'string' || [...value.trim()].length > ONCALL_PLACEHOLDER_LIMIT) {
        return fail('含未支持的占位提示配置', 'unsupported_placeholder');
      }
      const trimmed = value.trim();
      if (trimmed) placeholder ??= trimmed;
    }
    const shown = object(field?.shown, ['exist', 'untouchable']);
    if (field?.shown !== undefined && (!shown || (shown.exist !== undefined && literal(shown.exist) !== true)
      || (shown.untouchable !== undefined && literal(shown.untouchable) !== false))) {
      return fail('含条件显隐', 'conditional_shown');
    }
    const helper = object(field?.helper, ['tooltip', 'help']);
    let help: string | undefined;
    if (field?.helper !== undefined) {
      if (!helper) return fail('含附加帮助配置', 'unsupported_helper');
      const notes: string[] = [];
      for (const raw of [helper.tooltip, helper.help]) {
        if (raw === undefined) continue;
        const value = literal(raw);
        if (value === undefined || value === null || value === '') continue;
        if (typeof value !== 'string') return fail('含动态帮助配置', 'dynamic_helper');
        const text = normalizeStaticHelpText(value);
        if (text === undefined) return fail('含附加帮助配置', 'complex_helper');
        if (!text) continue;
        if (!notes.includes(text)) notes.push(text);
      }
      if (notes.length) {
        const joined = notes.join('\n');
        if ([...joined].length > ONCALL_HELP_LIMIT) return fail('含附加帮助配置', 'helper_too_long');
        help = joined;
      }
    }
    const validate = object(field?.validate, ['required']);
    if (field?.validate !== undefined && !validate) return fail('含未支持的校验规则', 'unsupported_validate');
    const required = [base.required, validate?.required].filter(value => value !== undefined).map(literal);
    let requiredMessage: string | undefined;
    if (field?.validations !== undefined) {
      if (!Array.isArray(field.validations)) return fail('含无法识别的校验规则', 'invalid_validations');
      for (const rule of field.validations) {
        const validation = object(rule, ['type', 'message']);
        if (!validation || validation.type !== 'required'
          || (validation.message !== undefined && typeof validation.message !== 'string')) {
          return fail('含未支持的校验规则', 'unsupported_validation');
        }
        required.push(true);
        if (typeof validation.message === 'string' && validation.message.trim()) requiredMessage ??= validation.message;
      }
    }
    if (required.some(value => typeof value !== 'boolean') || new Set(required).size > 1) {
      return fail('含不一致的必填规则', 'inconsistent_required');
    }
    let options: OncallCardField['options'];
    let defaultValue: OncallCardField['defaultValue'];
    if (choice) {
      if (!custom || (custom.isRemoteOptions !== undefined && custom.isRemoteOptions !== false)
        || (custom.valueType !== undefined && custom.valueType !== 'unset')
        || (custom.selectFirst !== undefined && typeof custom.selectFirst !== 'boolean')
        || (custom.itemStyle !== undefined && typeof custom.itemStyle !== 'string')
        || [custom.isMultiple, custom.allowCreate, custom.complete].some(value => value !== undefined && value !== false)
        || (custom.checkValueInOptions !== undefined && typeof custom.checkValueInOptions !== 'boolean')
        || !Array.isArray(custom.customOptions) || !custom.customOptions.length || custom.customOptions.length > 100) {
        return fail('含动态选项或未支持的选择配置', 'unsupported_choice');
      }
      options = [];
      const values = new Set<string>();
      for (const item of custom.customOptions) {
        const option = object(item, ['value', 'displayName']);
        if (!option || !['string', 'number', 'boolean'].includes(typeof option.value)
          || (typeof option.value === 'string' && !option.value.trim())
          || (typeof option.value === 'number' && !Number.isFinite(option.value))
          || typeof option.displayName !== 'string' || !option.displayName.trim() || option.displayName.length > 80
          || values.has(JSON.stringify(option.value))) return fail('含重复、动态或无效选项', 'invalid_options');
        values.add(JSON.stringify(option.value));
        options.push({ value: option.value as string | number | boolean, label: option.displayName });
      }
      if (hasNonEmptyDefault) {
        if (!['string', 'number', 'boolean'].includes(typeof rawDefault)
          || !options.some(option => option.value === rawDefault)) {
          return fail('含未支持的预填配置', 'unsupported_default');
        }
        defaultValue = rawDefault as string | number | boolean;
      } else if (custom.selectFirst === true) {
        defaultValue = options[0]!.value;
      }
    } else if (hasNonEmptyDefault) {
      if (typeof rawDefault !== 'string' || [...rawDefault].length > ONCALL_FIELD_LIMIT) {
        return fail('含未支持的预填配置', 'unsupported_default');
      }
      defaultValue = rawDefault;
    }
    keys.add(base.key);
    fields.push({
      key: base.key,
      label: base.label,
      required: required.includes(true),
      ...(requiredMessage ? { requiredMessage } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(help ? { help } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(type !== 'input' ? { type: type as OncallCardField['type'] } : {}),
      ...(options ? { options } : {}),
    });
  }
  return fields;
}

/**
 * Structural equality for Botmux card fields. Ignores pure display changes
 * (help copy, placeholder, requiredMessage, defaultValue, label wording) while
 * catching any change that alters field identity, input type, requiredness, or option values.
 */
export function botmuxOncallFieldsStructureEqual(
  left: readonly OncallCardField[] | undefined,
  right: readonly OncallCardField[] | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((a, index) => {
    const b = right[index]!;
    if (a.key !== b.key || (a.type ?? 'input') !== (b.type ?? 'input') || a.required !== b.required) return false;
    const aOptions = a.options ?? [];
    const bOptions = b.options ?? [];
    if (aOptions.length !== bOptions.length) return false;
    return aOptions.every((option, optionIndex) => option.value === bOptions[optionIndex]!.value);
  });
}

export function oncallFieldName(index: number): string {
  return `oncall_field_${index}`;
}

export function oncallOptionValue(index: number): string { return `oncall_option_${index}`; }

export function extractBotmuxOncallFormValues(
  fields: readonly OncallCardField[],
  values: Record<string, unknown> = {},
): Record<string, string> {
  const extracted: Record<string, string> = {};
  if (!values || typeof values !== 'object' || Array.isArray(values)) return extracted;
  for (let index = 0; index < fields.length; index++) {
    const name = oncallFieldName(index);
    if (!Object.hasOwn(values, name)) continue;
    const raw = values[name];
    if (typeof raw === 'string') extracted[name] = raw;
  }
  return extracted;
}

export function serializeBotmuxOncallForm(fields: OncallCardField[], values: Record<string, unknown> = {}): string {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('未收到有效的附加信息，请从表单重新提交');
  return JSON.stringify(Object.fromEntries(fields.map((field, index) => {
    const name = oncallFieldName(index);
    let value = Object.hasOwn(values, name) ? values[name] : '';
    if (field.type === 'radio' || field.type === 'select') {
      if (value === undefined || value === null || value === '') {
        if (field.required) throw new Error(field.requiredMessage ?? `请选择「${field.label}」`);
        return [field.key, { name: field.key, type: field.type }];
      }
      const option = field.options?.find((_, index) => oncallOptionValue(index) === value);
      if (!option) throw new Error(`请重新选择「${field.label}」`);
      value = option.value;
    } else {
      if (typeof value !== 'string' || [...value].length > ONCALL_FIELD_LIMIT) throw new Error(`请检查「${field.label}」的内容长度`);
      if (field.required && !value.trim()) throw new Error(field.requiredMessage ?? `请填写「${field.label}」`);
    }
    return [field.key, { value, name: field.key, type: field.type ?? 'input' }];
  })));
}
