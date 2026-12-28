import type { OncallFormDraft } from '../../services/oncall-form-store.js';
import { isOncallCategory, oncallRegionLabel, type OncallCategory } from '../../services/oncall-platform.js';
import { ONCALL_FIELD_LIMIT, oncallFieldName, oncallOptionValue } from '../../services/oncall-custom-form.js';
import { escapeLarkMd } from './dash-card-common.js';
import { buildOncallGroupColumn } from './oncall-card-actions.js';

// Leave room for the outbound callback stamp and request envelope, as other pickers do.
export const ONCALL_FORM_CARD_MAX_BYTES = 80_000;

function readRegionChoices(regions: unknown, region: unknown): { keys: string[]; categories: OncallCategory[]; activeRegion: string } {
  if (!regions || typeof regions !== 'object' || Array.isArray(regions)) {
    return { keys: [], categories: [], activeRegion: '' };
  }
  const record = regions as Record<string, unknown>;
  const keys = Object.keys(record).filter(key => Array.isArray(record[key]));
  const activeRegion = typeof region === 'string' && keys.includes(region) ? region : '';
  const selected = activeRegion ? record[activeRegion] : undefined;
  const categories = Array.isArray(selected) ? selected.filter(isOncallCategory) : [];
  return { keys, categories, activeRegion };
}

/**
 * Check the complete lifecycle before publishing an inline form. Retained input
 * is added only after the user submits, so measuring just the initial card can
 * strand submitting/failed recovery in permanently oversized PATCH attempts.
 */
export function oncallFormCardFitsLifecycle(draft: OncallFormDraft): boolean {
  const base: OncallFormDraft = {
    ...draft,
    nativeEntry: undefined,
    submittingAttemptId: undefined,
    submitError: undefined,
    formValues: undefined,
  };
  const fields = draft.botmuxFields ?? [];
  const formValues = Object.fromEntries(fields.map((field, index) => [
    oncallFieldName(index),
    field.type === 'radio' || field.type === 'select'
      ? oncallOptionValue(Math.max(0, (field.options?.length ?? 1) - 1))
      // JSON turns a legal U+0001 control character into six ASCII bytes.
      : '\u0001'.repeat(ONCALL_FIELD_LIMIT),
  ]));
  const submitting: OncallFormDraft = { ...base, submittingAttemptId: 'capacity-check', formValues };
  // Creation errors use bounded, known UI messages. Keep a generous reserve for
  // the message and its markdown envelope instead of sizing only today's copy.
  const failed: OncallFormDraft = { ...base, submitError: '错'.repeat(512), formValues };
  return [base, submitting, failed].every(state =>
    Buffer.byteLength(buildOncallFormCard(state), 'utf8') <= ONCALL_FORM_CARD_MAX_BYTES);
}

export function buildOncallFormCard(draft: OncallFormDraft): string {
  const privateIntake = !!draft.source.privateIntake;
  const submitting = Boolean(draft.submittingAttemptId);
  const value = (action: string) => ({ action, draftId: draft.id, version: draft.version });
  const sidebar = (link: string) => draft.nativeSubmission?.attempts.find(item => item.sidebarLink?.href === link)?.sidebarLink?.hostedHref ?? link;
  if (draft.nativeEntry) return JSON.stringify({ schema: '2.0', config: { update_multi: true, width_mode: 'fill' },
    header: { title: { tag: 'plain_text', content: '发起人工 Oncall' }, template: 'blue' }, body: { elements: [
      ...(draft.description ? [{ tag: 'markdown', content: draft.description }] : []),
      { tag: 'markdown', content: `已选：${oncallRegionLabel(draft.region)} · ${draft.nativeEntry.categoryName} · ${draft.priority}\n${draft.nativeFormReason ?? '此分类需要补充信息，请在飞书侧栏填写表单并确认提单。'}\n${privateIntake ? '仅提交你在侧栏填写的内容。' : draft.nativeSubmission ? '提单成功后，原回答卡将显示进群入口，并按交接设置同步当前会话。' : '平台提单暂不自动关联人工群或转交当前对话。'}` },
      { tag: 'column_set', columns: [
        buildOncallGroupColumn({ href: sidebar(draft.nativeEntry.href), status: '填写人工 Oncall 表单' }),
        { tag: 'column', width: 'auto', elements: [{ tag: 'button', type: 'default', size: 'small',
          text: { tag: 'plain_text', content: '收起入口' }, behaviors: [{ type: 'callback', value: value('oncall_group_form_cancel') }] }] },
      ] },
    ] } });
  const fields = draft.botmuxFields ?? [];
  const select = (name: string, label: string, choices: { value: string; label: string }[], selected?: string) => ({
    tag: 'select_static', width: 'fill', placeholder: { tag: 'plain_text', content: label },
    ...(selected ? { initial_option: selected } : {}),
    ...(submitting ? { disabled: true } : {}),
    options: choices.map(item => ({ text: { tag: 'plain_text', content: item.label }, value: item.value })),
    behaviors: [{ type: 'callback', value: value(`oncall_group_form_${name}`) }],
  });
  const regionChoices = readRegionChoices(draft.choices?.regions, draft.region);
  const categories = regionChoices.categories;
  const activeRegion = regionChoices.activeRegion;
  if (regionChoices.keys.length > 100 || categories.length > 100) throw new Error('当前分类数量超出卡片展示范围，请选择原生侧栏');
  const plainText = (content: string) => ({ tag: 'plain_text', content });
  const cancelBehaviors = [{ type: 'callback', value: value('oncall_group_form_cancel') }];
  const cancel = { tag: 'button', text: plainText('取消'),
    ...(submitting ? { disabled: true } : { behaviors: cancelBehaviors }) };
  const actionRow = (primary: Record<string, unknown>, secondary: Record<string, unknown>) => ({
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small',
    columns: [primary, secondary].map(button => ({ tag: 'column', width: 'auto', elements: [button] })),
  });
  const confirmText = plainText(submitting ? '正在发起人工 Oncall…' : '确认发起人工 Oncall');
  const errorNotice = !submitting && draft.submitError
    ? [{ tag: 'markdown', content: `<font color='red'>${escapeLarkMd(draft.submitError)}</font>`, text_size: 'notation' }]
    : [];
  const formName = `botmux_oncall_custom_form_${draft.formVersion ?? draft.version}`;
  // Keep selectors outside the form so their callbacks run before submission.
  const submission = fields.length ? [
    { tag: 'markdown', content: submitting
      ? '正在发起人工 Oncall，请稍候，无需重复点击。'
      : privateIntake ? '建群后按交接设置处理本次私聊。切换区域或分类会清空未提交内容。' : '切换区域或分类会清空未提交内容。',
    text_size: 'notation' },
    ...errorNotice,
    { tag: 'form', name: formName, elements: [
      ...fields.flatMap((field, index): Record<string, unknown>[] => {
        const fieldName = oncallFieldName(index);
        const savedValue = draft.formValues && Object.hasOwn(draft.formValues, fieldName)
          ? draft.formValues[fieldName] : undefined;
        const placeholder = field.placeholder ?? field.requiredMessage;
        const help = field.help
          ? [{ tag: 'markdown', content: `<font color='grey'>${escapeLarkMd(field.help)}</font>`, text_size: 'notation' }]
          : [];
        if (field.type === 'radio' || field.type === 'select') {
          let initialOption: string | undefined;
          if (savedValue !== undefined) {
            if (field.options!.some((_, optionIndex) => oncallOptionValue(optionIndex) === savedValue)) {
              initialOption = savedValue;
            }
          } else if (field.defaultValue !== undefined) {
            const defaultIndex = field.options!.findIndex(option => option.value === field.defaultValue);
            if (defaultIndex >= 0) initialOption = oncallOptionValue(defaultIndex);
          }
          return [
            { tag: 'markdown', content: escapeLarkMd(field.label) + (field.required ? " <font color='red'>*</font>" : '') },
            ...help,
            {
              tag: 'select_static', name: fieldName, required: !submitting && field.required, width: 'fill',
              placeholder: plainText(placeholder ?? '请选择'),
              ...(initialOption ? { initial_option: initialOption } : {}),
              ...(submitting ? { disabled: true } : {}),
              options: field.options!.map((option, optionIndex) => ({
                text: plainText(option.label), value: oncallOptionValue(optionIndex),
              })),
            },
          ];
        }
        const defaultValue = savedValue !== undefined
          ? savedValue
          : (typeof field.defaultValue === 'string' ? field.defaultValue : '');
        return [
          {
            tag: 'input', name: fieldName, required: !submitting && field.required, label: plainText(field.label), label_position: 'top',
            max_length: ONCALL_FIELD_LIMIT,
            ...(placeholder ? { placeholder: plainText(placeholder) } : {}),
            ...(defaultValue ? { default_value: defaultValue } : {}),
            ...(submitting ? { disabled: true } : {}),
            ...(field.type === 'textArea' ? { input_type: 'multiline_text', rows: 3, auto_resize: true, max_rows: 8 } : {}),
          },
          ...help,
        ];
      }),
      // Cancel has its own callback so only confirmation triggers native form validation.
      // Feishu Card Schema 2.0 requires a form container to retain at least one submit button even while disabled.
      actionRow(
        {
          tag: 'button', name: 'botmux_oncall_submit', type: 'primary', text: confirmText,
          form_action_type: 'submit',
          ...(submitting
            ? { disabled: true }
            : { behaviors: [{ type: 'callback', value: value('oncall_group_form_botmux_submit') }] }),
        },
        {
          tag: 'interactive_container', has_border: true, border_color: 'grey', corner_radius: '6px',
          padding: '4px 12px 4px 12px',
          ...(submitting ? { disabled: true, behaviors: [] } : { behaviors: cancelBehaviors }),
          elements: [{ tag: 'div', text: cancel.text }],
        },
      ),
    ] },
  ] : [
    { tag: 'markdown', text_size: 'notation', content: submitting
      ? '正在发起人工 Oncall，请稍候，无需重复点击。'
      : draft.nativeFormLink
        ? [draft.nativeFormReason, '请在侧栏补充自定义信息并确认提单，成功后将按交接设置同步当前会话。'].filter(Boolean).join('\n')
        : '建群后将按当前交接设置处理对话和附件。' },
    ...errorNotice,
    actionRow({ tag: 'button', text: confirmText, type: 'primary',
      disabled: submitting || !draft.region || !draft.typeId,
      ...(submitting ? {} : { behaviors: [draft.nativeFormLink
        ? { type: 'open_url', default_url: sidebar(draft.nativeFormLink) }
        : { type: 'callback', value: value('oncall_group_form_submit') }] }) }, cancel),
  ];
  const elements = [
      { tag: 'div', text: { tag: 'plain_text', content: privateIntake ? '请选择问题区域、分类和等级。' : draft.description || '使用当前问题的公开对话作为问题描述' } },
      { tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'default', columns: [
        select('region', '选择问题区域', regionChoices.keys.map(region => ({ value: region, label: oncallRegionLabel(region) })), activeRegion),
        categories.length
          ? select('category', '请选择问题分类', categories.map(category => ({ value: String(category.id), label: category.name })), draft.typeId ? String(draft.typeId) : undefined)
          : { tag: 'div', text: { tag: 'plain_text', content: activeRegion ? '此区域暂无分类，请重新选择' : '请先选择问题区域' } },
        select('priority', '问题等级', [{ value: 'P2', label: 'P2 一般问题' },
          { value: 'P1', label: 'P1 阻塞离线业务／有潜在重大影响' }, { value: 'P0', label: 'P0 用户可感知／阻塞在线业务（谨慎选择）' }], draft.priority),
      ].map(element => ({ tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [element] })) },
      ...submission,
    ];
  const header = { title: plainText('发起人工 Oncall'), template: 'blue' };
  return JSON.stringify({ schema: '2.0', config: { width_mode: 'fill', update_multi: true }, header, body: { elements } });
}
