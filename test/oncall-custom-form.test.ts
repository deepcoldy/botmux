import { describe, expect, it } from 'vitest';
import { botmuxOncallFields, botmuxOncallFieldsStructureEqual, ONCALL_FIELD_LIMIT, oncallOptionValue, serializeBotmuxOncallForm } from '../src/services/oncall-custom-form.js';
import { buildOncallFormCard, oncallFormCardFitsLifecycle, ONCALL_FORM_CARD_MAX_BYTES } from '../src/im/lark/oncall-form-card.js';
import type { OncallFormDraft } from '../src/services/oncall-form-store.js';

const text = (key = 'reference', type = 'input') => ({
  base: { key, label: key, type, disabled: { sourceType: 'value', value: false }, ignoreReadonly: false,
    defaultValue: { sourceType: 'value', value: '' } },
  custom: {}, shown: { exist: { sourceType: 'value', value: true }, untouchable: { sourceType: 'value', value: false } },
});
const choice = (type = 'radio') => ({
  base: { key: 'category', label: '问题方向', type, defaultValue: { sourceType: 'value' } },
  custom: { valueType: 'unset', isRemoteOptions: false, ...(type === 'select'
    ? { isMultiple: false, allowCreate: false, checkValueInOptions: false, complete: false } : {}), customOptions: [
    { value: 'accounting', displayName: '账务咨询' }, { value: 'payment', displayName: '付款咨询' },
  ], selectFirst: false, itemStyle: 'default' },
  validations: [{ type: 'required' }],
});
function draft(workflow: unknown[]): OncallFormDraft {
  return { id: 'test', version: 0, appId: 'app', ownerOpenId: 'ou_owner', source: {
    appId: 'app', chatId: 'oc_test', questionId: 'om_question', messageId: 'om_reply', answer: '',
  }, choices: { regions: { cn: [{ id: 1, tenant_id: 1, name: 'form', type_action: 'create_chat' }] } },
  region: 'cn', typeId: 1, priority: 'P2', description: 'question', createdAtMs: Date.now(),
  botmuxFields: botmuxOncallFields(workflow), visibility: 'thread' };
}

describe('Oncall card field mapping', () => {
  it('displays the region name while keeping the routing key selected', () => {
    const d = draft([]);
    d.choices.regions = { cn_all: d.choices.regions.cn, custom: [] };
    d.region = 'cn_all';
    const card = JSON.parse(buildOncallFormCard(d));
    const region = card.body.elements.find((item: any) => item.tag === 'column_set').columns[0].elements[0];
    expect(region.initial_option).toBe('cn_all');
    expect(region.options.map((item: any) => [item.value, item.text.content])).toEqual([
      ['cn_all', 'CN/所有区域'], ['custom', 'custom'],
    ]);
  });
  it.each([
    { validations: [{ type: 'required' }] },
    { validations: [{ type: 'required', message: '' }] },
    { validate: { required: true } },
  ])('enforces platform required rules: %j', rules => {
    const fields = botmuxOncallFields([{ ...text(), ...rules }])!;
    expect(fields[0].required).toBe(true);
    expect(() => serializeBotmuxOncallForm(fields, {})).toThrow();
    expect(() => serializeBotmuxOncallForm(fields, { oncall_field_0: '  ' })).toThrow();
    expect(JSON.parse(serializeBotmuxOncallForm(fields, { oncall_field_0: 'R001' })).reference.value).toBe('R001');
  });
  it('preserves persisted legacy text fields and optional blanks', () => {
    const legacy = [{ key: 'reference', label: 'reference', required: false }];
    expect(botmuxOncallFields([text()])).toEqual(legacy);
    expect(JSON.parse(serializeBotmuxOncallForm(legacy))).toEqual({ reference: { name: 'reference', type: 'input', value: '' } });
    expect(botmuxOncallFields([{ ...text(), validations: [] }])).toEqual(legacy);
  });
  it.each([text(), choice()])('keeps the configured required message on the field and on empty submission', field => {
    const message = '请补充业务流水号';
    const d = draft([{ ...field, validations: [{ type: 'required', message }] }]);
    const card = JSON.parse(buildOncallFormCard(d));
    const form = card.body.elements.find((item: any) => item.tag === 'form');
    expect(form.elements.find((item: any) => item.name === 'oncall_field_0')).toMatchObject({
      required: true, placeholder: { tag: 'plain_text', content: message },
    });
    expect(() => serializeBotmuxOncallForm(d.botmuxFields!, {})).toThrow(message);
  });
  it('renders multiline text using card 2.0 and preserves newlines in the platform value', () => {
    const d = draft([text('scope', 'textArea')]);
    const card = JSON.parse(buildOncallFormCard(d));
    expect(card.schema).toBe('2.0');
    const form = card.body.elements.find((item: any) => item.tag === 'form');
    expect(form.elements[0]).toMatchObject({ tag: 'input', input_type: 'multiline_text' });
    expect(JSON.parse(serializeBotmuxOncallForm(d.botmuxFields!, { oncall_field_0: 'line 1\nline 2' }))).toEqual({
      scope: { value: 'line 1\nline 2', name: 'scope', type: 'textArea' },
    });
    const row = form.elements.at(-1);
    expect(row.columns[0].elements[0].text.content).toBe('确认发起人工 Oncall');
    const cancel = row.columns[1].elements[0];
    expect(cancel).toMatchObject({ tag: 'interactive_container', elements: [{ text: { content: '取消' } }], behaviors: [{ type: 'callback', value: { action: 'oncall_group_form_cancel' } }] });
    expect(form.elements.at(-1).columns[0].elements[0].form_action_type).toBe('submit');
    expect(form.elements.some((item: any) => item.action_type === 'request')).toBe(false);
  });
  it.each(['radio', 'select'])('renders static %s with display names but submits the original values', type => {
    const d = draft([choice(type)]);
    expect(d.botmuxFields).toBeDefined();
    const form = JSON.parse(buildOncallFormCard(d)).body.elements.find((item: any) => item.tag === 'form');
    const select = form.elements.find((item: any) => item.tag === 'select_static');
    expect(select).toMatchObject({ name: 'oncall_field_0', required: true, options: [
      { text: { content: '账务咨询' }, value: oncallOptionValue(0) },
      { text: { content: '付款咨询' }, value: oncallOptionValue(1) },
    ] });
    expect(() => serializeBotmuxOncallForm(d.botmuxFields!, {})).toThrow();
    expect(() => serializeBotmuxOncallForm(d.botmuxFields!, { oncall_field_0: 'payment' })).toThrow();
    expect(() => serializeBotmuxOncallForm(d.botmuxFields!, { oncall_field_0: ['oncall_option_0'] })).toThrow();
    expect(JSON.parse(serializeBotmuxOncallForm(d.botmuxFields!, { oncall_field_0: select.options[1].value }))).toEqual({
      category: { value: 'payment', name: 'category', type },
    });
  });
  it.each([0, false, '0'])('keeps scalar option types intact: %j', value => {
    const workflow = choice('select');
    const fields = botmuxOncallFields([{ ...workflow, custom: { ...workflow.custom,
      customOptions: [{ value, displayName: '选项' }] } }])!;
    expect(JSON.parse(serializeBotmuxOncallForm(fields, { oncall_field_0: oncallOptionValue(0) })).category.value).toBe(value);
  });
  it('allows an empty optional selection without inventing a platform option', () => {
    const fields = botmuxOncallFields([{ ...choice(), validations: [] }])!;
    expect(JSON.parse(serializeBotmuxOncallForm(fields))).toEqual({ category: { name: 'category', type: 'radio' } });
  });
  it('maps static helper.tooltip and helper.help onto the card without falling back to native sidebar', () => {
    const workflow = [
      {
        ...text('biz_id1', 'input'),
        base: { ...text('biz_id1', 'input').base, label: '流程节点名称' },
        custom: { valueTrigger: 'onChange' },
        helper: {
          tooltip: { sourceType: 'value', value: '请提供任务节点完整名称，*示例*：<路径>' },
          help: { sourceType: 'value', value: '' },
        },
      },
      {
        ...choice('select'),
        helper: {
          tooltip: { sourceType: 'value', value: '按实际业务线选择' },
          help: { sourceType: 'value', value: '按实际业务线选择' },
        },
      },
      {
        ...text('nullable_default', 'input'),
        base: { ...text('nullable_default', 'input').base, defaultValue: { sourceType: 'value', value: null } },
        helper: { tooltip: { sourceType: 'value', value: '提示1' }, help: { sourceType: 'value', value: '提示2' } },
      },
    ];
    let reason: string | undefined;
    const fields = botmuxOncallFields(workflow, detail => { reason = detail; });
    expect(reason).toBeUndefined();
    expect(fields).toBeDefined();
    expect(fields![0].help).toBe('请提供任务节点完整名称，*示例*：<路径>');
    expect(fields![1].help).toBe('按实际业务线选择');
    expect(fields![2].help).toBe('提示1\n提示2');
    const card = JSON.parse(buildOncallFormCard(draft(workflow)));
    const form = card.body.elements.find((item: any) => item.tag === 'form');
    const helpNotes = form.elements.filter((item: any) => item.tag === 'markdown' && item.text_size === 'notation');
    expect(helpNotes).toHaveLength(3);
    expect(helpNotes[0].content).toContain('&lt;路径&gt;');
    expect(helpNotes[0].content).toContain('\\*示例\\*');
    expect(helpNotes[1].content).toContain('按实际业务线选择');
    expect(JSON.parse(serializeBotmuxOncallForm(fields!, {
      oncall_field_0: '节点A',
      oncall_field_1: oncallOptionValue(0),
      oncall_field_2: '',
    }))).toEqual({
      biz_id1: { value: '节点A', name: 'biz_id1', type: 'input' },
      category: { value: 'accounting', name: 'category', type: 'select' },
      nullable_default: { value: '', name: 'nullable_default', type: 'input' },
    });
  });
  it.each([
    { ...text(), base: { ...text().base, type: 'imageUpload' } },
    { ...text(), validations: [{ type: 'regexp', value: '^A' }] },
    { ...text(), linkages: [{ key: 'other' }] },
    { ...text(), shown: { exist: { sourceType: 'expression', value: 'other == 1' } } },
    { ...choice(), custom: { ...choice().custom, isRemoteOptions: true } },
    { ...choice(), custom: { ...choice().custom, customOptions: [{ value: 'a', displayName: 'A', existCondition: 'other == 1' }] } },
    { ...choice(), custom: { ...choice().custom, customOptions: [{ value: 'a', displayName: 'A' }, { value: 'a', displayName: 'B' }] } },
    { ...text(), base: { ...text().base, required: false }, validations: [{ type: 'required' }] },
    { ...text(), helper: { tooltip: { sourceType: 'expression', value: 'ctx.tip' } } },
    { ...text(), helper: { help: { sourceType: 'value', value: '<script>alert(1)</script>' } } },
    { ...text(), helper: { help: { sourceType: 'value', value: '<img src="https://example.test/a.png">' } } },
    { ...text(), helper: { help: { sourceType: 'value', value: '<a href="javascript:alert(1)">说明</a>' } } },
    { ...text(), helper: { help: { sourceType: 'value', value: '<span onclick="x()">说明</span>' } } },
    { ...text(), helper: { help: { sourceType: 'value', value: '<!-- hidden -->说明' } } },
    { ...text(), helper: { help: { sourceType: 'value', value: '<a href="https://example.test">未闭合' } } },
    { ...text(), base: { ...text().base, defaultValue: { sourceType: 'expression', value: 'ctx.x' } } },
    { ...choice(), base: { ...choice().base, defaultValue: { sourceType: 'value', value: 'missing_option' } } },
    { ...text(), helper: { tooltip: { sourceType: 'value', value: '长'.repeat(501) } } },
    { ...text(), helper: { extra: 'unsupported' } },
  ])('keeps the complete form native rather than dropping unsupported behavior: %j', field => {
    let reason: string | undefined;
    expect(botmuxOncallFields([text('supported'), field], detail => { reason = detail; })).toBeUndefined();
    expect(reason).toBeTruthy();
    const d = { ...draft([]), nativeFormLink: 'https://example.test/form', nativeFormReason: reason };
    const card = JSON.parse(buildOncallFormCard(d));
    expect(card.body.elements.find((item: any) => item.tag === 'markdown').content).toContain(reason);
    expect(card.body.elements.at(-1).columns[0].elements[0].behaviors[0].default_url).toBe(d.nativeFormLink);
  });

  it('supports static placeholder, defaultValue, selectFirst, and simple safe HTML helper copy', () => {
    const workflow = [
      {
        ...text('node_name', 'input'),
        base: {
          ...text('node_name', 'input').base,
          label: '流程节点',
          placeholder: { sourceType: 'value', value: '请输入节点全称' },
          defaultValue: { sourceType: 'value', value: '默认节点' },
        },
        helper: {
          tooltip: { sourceType: 'value', value: '<p>第一行<br/><b>重点</b>见 <a href="https://example.test/doc">操作手册</a></p>' },
        },
      },
      {
        ...choice('radio'),
        base: { ...choice('radio').base, defaultValue: { sourceType: 'value', value: 'payment' } },
        custom: { ...choice('radio').custom, placeholder: '请选择问题方向' },
      },
      {
        ...choice('select'),
        base: { key: 'first_choice', label: '首项默认', type: 'select', defaultValue: { sourceType: 'value', value: '' } },
        custom: {
          ...choice('select').custom,
          selectFirst: true,
          customOptions: [{ value: 0, displayName: '默认零' }, { value: false, displayName: '否' }],
        },
      },
    ];
    let reason: string | undefined;
    const fields = botmuxOncallFields(workflow, detail => { reason = detail; })!;
    expect(reason).toBeUndefined();
    expect(fields[0]).toMatchObject({
      placeholder: '请输入节点全称',
      defaultValue: '默认节点',
      help: '第一行\n重点见 操作手册 (https://example.test/doc)',
    });
    expect(fields[1]).toMatchObject({ placeholder: '请选择问题方向', defaultValue: 'payment' });
    expect(fields[2]).toMatchObject({ defaultValue: 0 });

    const card = JSON.parse(buildOncallFormCard(draft(workflow)));
    const form = card.body.elements.find((item: any) => item.tag === 'form');
    expect(form.elements.find((item: any) => item.name === 'oncall_field_0')).toMatchObject({
      placeholder: { tag: 'plain_text', content: '请输入节点全称' },
      default_value: '默认节点',
    });
    expect(form.elements.find((item: any) => item.name === 'oncall_field_1')).toMatchObject({
      placeholder: { tag: 'plain_text', content: '请选择问题方向' },
      initial_option: oncallOptionValue(1),
    });
    expect(form.elements.find((item: any) => item.name === 'oncall_field_2')).toMatchObject({
      initial_option: oncallOptionValue(0),
    });
  });

  it('compares card field structure ignoring pure display copy changes', () => {
    const baseFields = botmuxOncallFields([
      { ...text('a'), base: { ...text('a').base, label: '旧标题' }, helper: { tooltip: { sourceType: 'value', value: '旧提示' } } },
      choice('select'),
    ])!;
    const wordingOnly = botmuxOncallFields([
      { ...text('a'), base: { ...text('a').base, label: '新标题', placeholder: '新占位' }, helper: { tooltip: { sourceType: 'value', value: '新提示' } } },
      { ...choice('select'), custom: { ...choice('select').custom, customOptions: [
        { value: 'accounting', displayName: '账务新名' }, { value: 'payment', displayName: '付款新名' },
      ] } },
    ])!;
    const requiredChanged = botmuxOncallFields([
      { ...text('a'), validations: [{ type: 'required' }] },
      choice('select'),
    ])!;
    const optionValueChanged = botmuxOncallFields([
      text('a'),
      { ...choice('select'), custom: { ...choice('select').custom, customOptions: [
        { value: 'payment', displayName: '付款咨询' }, { value: 'accounting', displayName: '账务咨询' },
      ] } },
    ])!;
    expect(botmuxOncallFieldsStructureEqual(baseFields, wordingOnly)).toBe(true);
    expect(botmuxOncallFieldsStructureEqual(baseFields, requiredChanged)).toBe(false);
    expect(botmuxOncallFieldsStructureEqual(baseFields, optionValueChanged)).toBe(false);
    expect(botmuxOncallFieldsStructureEqual(undefined, undefined)).toBe(true);
    expect(botmuxOncallFieldsStructureEqual(baseFields, undefined)).toBe(false);
  });

  it('renders disabled submitting state, error banner, stable formVersion, and preserved formValues', () => {
    const baseDraft = draft([{ ...text('node'), validations: [{ type: 'required' }] }, choice('select')]);
    baseDraft.version = 3;
    baseDraft.formVersion = 1;
    baseDraft.submittingAttemptId = 'attempt-1';
    baseDraft.formValues = { oncall_field_0: '已填写内容', oncall_field_1: oncallOptionValue(1) };

    const submittingCard = JSON.parse(buildOncallFormCard(baseDraft));
    const submittingForm = submittingCard.body.elements.find((item: any) => item.tag === 'form');
    expect(submittingForm.name).toBe('botmux_oncall_custom_form_1');
    // Feishu Card Schema 2.0 rejects disabled+required fields (10002) and forms without a submit button (300123).
    expect(submittingForm.elements.find((item: any) => item.name === 'oncall_field_0')).toMatchObject({
      default_value: '已填写内容',
      required: false,
      disabled: true,
    });
    expect(submittingForm.elements.find((item: any) => item.name === 'oncall_field_1')).toMatchObject({
      initial_option: oncallOptionValue(1),
      required: false,
      disabled: true,
    });
    expect(submittingForm.elements.at(-1).columns[0].elements[0]).toMatchObject({
      form_action_type: 'submit',
      disabled: true,
      text: { content: '正在发起人工 Oncall…' },
    });
    expect(submittingForm.elements.at(-1).columns[0].elements[0].behaviors).toBeUndefined();
    expect(submittingForm.elements.at(-1).columns[1].elements[0]).toMatchObject({
      disabled: true,
      behaviors: [],
    });

    delete baseDraft.submittingAttemptId;
    baseDraft.submitError = '建群失败，请检查表单内容后重试或联系管理员';
    const retryCard = JSON.parse(buildOncallFormCard(baseDraft));
    expect(JSON.stringify(retryCard)).toContain('建群失败，请检查表单内容后重试或联系管理员');
    const retryForm = retryCard.body.elements.find((item: any) => item.tag === 'form');
    expect(retryForm.name).toBe('botmux_oncall_custom_form_1');
    expect(retryForm.elements.find((item: any) => item.name === 'oncall_field_0')).toMatchObject({
      default_value: '已填写内容',
      required: true,
    });
    expect(retryForm.elements.find((item: any) => item.name === 'oncall_field_1')).toMatchObject({
      initial_option: oncallOptionValue(1),
      required: true,
    });
    expect(retryForm.elements.find((item: any) => item.name === 'oncall_field_0').disabled).toBeUndefined();
    expect(retryForm.elements.at(-1).columns[0].elements[0]).toMatchObject({
      form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: { action: 'oncall_group_form_botmux_submit', draftId: baseDraft.id, version: 3 } }],
    });
    expect(retryForm.elements.at(-1).columns[0].elements[0].disabled).toBeUndefined();
  });

  it('checks escaped control input and failure restoration independently of the submitting size', () => {
    const values = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [
      `oncall_field_${index}`, '\u0001'.repeat(ONCALL_FIELD_LIMIT),
    ]));
    const withPadding = (padding: number) => {
      const d = draft(Array.from({ length: 12 }, (_, index) => ({
        ...text(`field_${index}`),
        ...(index === 0 ? { validations: [{ type: 'required', message: 'p'.repeat(padding) }] } : {}),
      })));
      d.submittingAttemptId = 'attempt';
      d.formValues = values;
      return d;
    };
    const submittingBytes = (padding: number) => Buffer.byteLength(buildOncallFormCard(withPadding(padding)), 'utf8');
    let low = 0;
    let high = 5_000;
    expect(submittingBytes(high)).toBeGreaterThan(ONCALL_FORM_CARD_MAX_BYTES);
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (submittingBytes(middle) <= ONCALL_FORM_CARD_MAX_BYTES) low = middle;
      else high = middle;
    }
    const boundary = withPadding(low);
    expect(submittingBytes(low)).toBeLessThanOrEqual(ONCALL_FORM_CARD_MAX_BYTES);
    const failed = { ...boundary, submittingAttemptId: undefined, submitError: '错'.repeat(512) };
    expect(Buffer.byteLength(buildOncallFormCard(failed), 'utf8')).toBeGreaterThan(ONCALL_FORM_CARD_MAX_BYTES);
    // The real lifecycle guard must reject this even though its submitting card
    // fits; using an emoji-only estimate would also miss the JSON escape growth.
    expect(oncallFormCardFitsLifecycle(boundary)).toBe(false);
  });
});
