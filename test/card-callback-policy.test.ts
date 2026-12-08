import { describe, expect, it } from 'vitest';
import { findDisallowedCardCallback, type InteractiveCardCallbackPolicy } from '../src/core/card-callback-policy.js';

const policy: InteractiveCardCallbackPolicy = {
  allowsAction: action => ['example.approve', 'example.reject'].includes(action),
};
const callback = (action = 'example.approve', extra = {}) => ({ type: 'callback', value: { action, ...extra } });
const button = (behaviors: unknown[]) => ({ tag: 'button', behaviors });

describe('Card 2.0 plugin callback admission', () => {
  it('admits registered callback behaviors in a nested Card 2.0 layout', () => {
    const card = { schema: '2.0', body: { elements: [{ tag: 'column_set', columns: [
      { tag: 'column', elements: [button([callback()]), button([callback('example.reject')])] },
    ] }] } };
    expect(findDisallowedCardCallback(card, 'card', policy)).toBeNull();
  });

  it('still requires an explicit plugin policy', () => {
    expect(findDisallowedCardCallback(button([callback()]))).toBe('card.tag(button)');
  });

  it.each([
    ['unknown action', button([callback('other.submit')])],
    ['mixed callbacks', button([callback(), callback('other.submit')])],
    ['missing action', button([callback(), { type: 'callback', value: {} }])],
    ['URL with unknown callback', button([{ type: 'open_url', url: 'https://example.com' }, callback('other.submit')])],
    ['legacy unknown value', { ...button([callback()]), value: { action: 'other.submit' } }],
    ['legacy empty value', { ...button([callback()]), value: {} }],
    ['reserved key', button([callback('example.approve', { key: 'core' })])],
    ['reserved root_id', button([callback('example.approve', { root_id: 'core' })])],
    ['sibling input', { ...button([callback()]), children: [{ tag: 'input' }] }],
    ['non-callback behavior', button([{ type: 'unknown', value: { action: 'example.approve' } }])],
    ['nested fake behavior', button([{ nested: callback() }])],
    ['callback elsewhere', { tag: 'button', nested: callback() }],
  ])('rejects %s without weakening recursive validation', (_name, card) => {
    expect(findDisallowedCardCallback(card, 'card', policy)).not.toBeNull();
  });

  it('reports the offending callback even after an allowed one', () => {
    expect(findDisallowedCardCallback(button([callback(), callback('other.submit')]), 'card', policy))
      .toBe('card.behaviors[1].type');
  });

  it('allows multiple registered behaviors and URL behavior together', () => {
    expect(findDisallowedCardCallback(button([
      callback(), callback('example.reject'), { type: 'open_url', url: 'https://example.com' },
    ]), 'card', policy)).toBeNull();
  });

  it('preserves legacy buttons, URL-only cards and plugin forms', () => {
    expect(findDisallowedCardCallback({ tag: 'button', value: { action: 'example.approve' } }, 'card', policy)).toBeNull();
    expect(findDisallowedCardCallback(button([{ type: 'open_url', url: 'https://example.com' }]))).toBeNull();
    expect(findDisallowedCardCallback({ tag: 'button', url: 'https://example.com' })).toBeNull();
    expect(findDisallowedCardCallback({ tag: 'form', elements: [
      { tag: 'input', name: 'note' },
      { tag: 'button', form_action_type: 'submit', value: { action: 'example.approve' } },
    ] }, 'card', policy)).toBeNull();
  });
});

describe('Card 2.0 forms with behaviors-based submit and reset', () => {
  // Generic plugin prefix standing in for one enabled plugin's action route;
  // fixtures stay free of any real product or namespace.
  const pluginPolicy: InteractiveCardCallbackPolicy = {
    allowsAction: action => action.startsWith('demo.'),
  };

  const multilineInput = (name = 'note'): Record<string, unknown> => ({
    tag: 'input',
    name,
    required: true,
    input_type: 'multiline_text',
    rows: 3,
    placeholder: { tag: 'plain_text', content: 'please input' },
  });

  const selectControl = (): Record<string, unknown> => ({
    tag: 'select_static',
    name: 'channel',
    options: [
      { text: { tag: 'plain_text', content: 'email' }, value: 'email' },
      { text: { tag: 'plain_text', content: 'chat' }, value: 'chat' },
    ],
  });

  const behaviorsSubmit = (options: {
    marker?: 'v2' | 'v1';
    action?: string;
    behaviors?: unknown[];
  } = {}): Record<string, unknown> => {
    const { marker = 'v2', action = 'demo.form_submit', behaviors } = options;
    return {
      tag: 'button',
      name: 'submit',
      type: 'primary',
      ...(marker === 'v2' ? { form_action_type: 'submit' } : { action_type: 'form_submit' }),
      text: { tag: 'plain_text', content: 'submit' },
      behaviors: behaviors ?? [{ type: 'callback', value: { action } }],
    };
  };

  // A native reset button carries no callback and no selector `name`; the
  // click is handled by the form's reset semantics and never reaches the
  // plugin action router via `action.name`.
  const nativeReset = (marker: 'v2' | 'v1' = 'v2'): Record<string, unknown> => (
    marker === 'v2'
      ? { tag: 'button', form_action_type: 'reset', text: { tag: 'plain_text', content: 'reset' } }
      : { tag: 'button', action_type: 'form_reset', text: { tag: 'plain_text', content: 'reset' } }
  );

  const namedNativeReset = (marker: 'v2' | 'v1', name: string): Record<string, unknown> => (
    marker === 'v2'
      ? { tag: 'button', name, form_action_type: 'reset', text: { tag: 'plain_text', content: 'reset' } }
      : { tag: 'button', name, action_type: 'form_reset', text: { tag: 'plain_text', content: 'reset' } }
  );

  const formCard = (elements: unknown[]): Record<string, unknown> => ({
    schema: '2.0',
    config: { width_mode: 'fill' },
    body: { elements: [{ tag: 'form', name: 'demo_form', elements }] },
  });

  it('admits a form with multiline input, select and a behaviors submit', () => {
    const card = formCard([multilineInput(), selectControl(), behaviorsSubmit()]);
    expect(findDisallowedCardCallback(card, 'card', pluginPolicy)).toBeNull();
  });

  it('admits a behaviors submit carrying the v1 action_type form_submit marker', () => {
    const card = formCard([multilineInput(), selectControl(), behaviorsSubmit({ marker: 'v1' })]);
    expect(findDisallowedCardCallback(card, 'card', pluginPolicy)).toBeNull();
  });

  it('finds a behaviors submit nested inside layout columns', () => {
    const card = formCard([
      multilineInput(),
      {
        tag: 'column_set',
        flex_mode: 'none',
        columns: [{
          tag: 'column',
          width: 'weighted',
          weight: 1,
          elements: [behaviorsSubmit()],
        }],
      },
    ]);
    expect(findDisallowedCardCallback(card, 'card', pluginPolicy)).toBeNull();
  });

  it.each(['v2', 'v1'] as const)(
    'admits a callback-less native %s reset button inside the admitted form',
    marker => {
      const card = formCard([multilineInput(), selectControl(), behaviorsSubmit(), nativeReset(marker)]);
      expect(findDisallowedCardCallback(card, 'card', pluginPolicy)).toBeNull();
    },
  );

  it('admits reset buttons whose own callbacks are whitelisted via behaviors or top-level value', () => {
    const resetViaBehavior = {
      tag: 'button',
      name: 'reset-behavior',
      form_action_type: 'reset',
      behaviors: [{ type: 'callback', value: { action: 'demo.form_reset' } }],
    };
    const resetViaValue = {
      tag: 'button',
      name: 'reset-value',
      form_action_type: 'reset',
      value: { action: 'demo.reset' },
    };
    const card = formCard([multilineInput(), behaviorsSubmit(), resetViaBehavior, resetViaValue]);
    expect(findDisallowedCardCallback(card, 'card', pluginPolicy)).toBeNull();
  });

  it('keeps the legacy top-level value.action form submit shape admitted', () => {
    const legacySubmit = {
      tag: 'button',
      name: 'submit',
      form_action_type: 'submit',
      value: { action: 'demo.legacy_submit', request_id: 'req-1' },
    };
    const card = formCard([multilineInput(), selectControl(), legacySubmit]);
    expect(findDisallowedCardCallback(card, 'card', pluginPolicy)).toBeNull();
  });

  it('keeps open_url behaviors alongside the whitelisted submit callback', () => {
    const submit = behaviorsSubmit({
      behaviors: [
        { type: 'callback', value: { action: 'demo.form_submit' } },
        { type: 'open_url', default_url: 'https://example.com/form-help' },
      ],
    });
    expect(findDisallowedCardCallback(formCard([multilineInput(), submit]), 'card', pluginPolicy)).toBeNull();
  });

  it('still defaults to deny when no plugin policy is supplied', () => {
    expect(findDisallowedCardCallback(formCard([multilineInput(), behaviorsSubmit()]))).not.toBeNull();
  });

  it('keeps the form-admission flag internal to the recursive walk', () => {
    // The recursion accumulator is not part of the public entry: passing an
    // extra fourth argument must not force a standalone reset/control into an
    // admitted-form context.
    const callRoot = findDisallowedCardCallback as unknown as (
      value: unknown,
      path?: string,
      policy?: InteractiveCardCallbackPolicy,
      forceForm?: boolean,
    ) => string | null;
    expect(callRoot(nativeReset('v2'), 'card', pluginPolicy, true)).not.toBeNull();
    expect(callRoot({ tag: 'input', name: 'note' }, 'card', pluginPolicy, true)).not.toBeNull();
  });

  it.each(['v2', 'v1'] as const)('rejects a native %s reset outside an admitted form', marker => {
    expect(findDisallowedCardCallback(nativeReset(marker), 'card', pluginPolicy)).not.toBeNull();
  });

  it('rejects a native reset inside a form whose submit callback is not whitelisted', () => {
    const unauthorizedSubmit = behaviorsSubmit({ action: 'other.submit' });
    const card = formCard([nativeReset('v2'), unauthorizedSubmit]);
    expect(findDisallowedCardCallback(card, 'card', pluginPolicy)).not.toBeNull();
  });

  it('rejects a form submit whose behaviors action is outside the plugin prefix', () => {
    const card = formCard([multilineInput(), selectControl(), behaviorsSubmit({ action: 'other.submit' })]);
    expect(findDisallowedCardCallback(card, 'card', pluginPolicy)).not.toBeNull();
    expect(findDisallowedCardCallback(behaviorsSubmit({ action: 'other.submit' }), 'card', pluginPolicy))
      .toBe('card.form_action_type');
  });

  it('rejects every sibling behavior when one callback is unauthorized, in either order', () => {
    const allowed = { type: 'callback', value: { action: 'demo.form_submit' } };
    const denied = { type: 'callback', value: { action: 'other.evil' } };
    expect(findDisallowedCardCallback(
      { tag: 'button', form_action_type: 'submit', behaviors: [allowed, denied] },
      'card',
      pluginPolicy,
    )).toBe('card.behaviors[1].type');
    expect(findDisallowedCardCallback(
      { tag: 'button', form_action_type: 'submit', behaviors: [denied, allowed] },
      'card',
      pluginPolicy,
    )).toBe('card.behaviors[0].type');
  });

  it('rejects an illegal behavior type mixed next to an allowed callback', () => {
    const mixedButton = {
      tag: 'button',
      form_action_type: 'submit',
      behaviors: [
        { type: 'callback', value: { action: 'demo.form_submit' } },
        { type: 'unknown_interaction', value: { action: 'demo.form_submit' } },
      ],
    };
    expect(findDisallowedCardCallback(mixedButton, 'card', pluginPolicy))
      .toBe('card.behaviors[1].type');
    // The admitted-form flag must not rescue a malformed sibling inside a form.
    expect(findDisallowedCardCallback(formCard([multilineInput(), mixedButton]), 'card', pluginPolicy))
      .not.toBeNull();
  });

  it.each([
    ['null', null],
    ['a string', 'junk'],
    ['a number', 42],
    ['a boolean', true],
    ['an array', ['nested']],
  ] as const)('rejects a non-object behavior sibling (%s) at its own index', (_label, junk) => {
    const allowed = { type: 'callback', value: { action: 'demo.form_submit' } };
    const buttonAt = (behaviors: unknown[]): Record<string, unknown> => ({
      tag: 'button',
      form_action_type: 'submit',
      behaviors,
    });
    // A non-object sibling after an allowed callback must not be masked.
    expect(findDisallowedCardCallback(buttonAt([allowed, junk]), 'card', pluginPolicy))
      .toBe('card.behaviors[1]');
    // The same malformed item at index 0 is reported at its own index.
    expect(findDisallowedCardCallback(buttonAt([junk, allowed]), 'card', pluginPolicy))
      .toBe('card.behaviors[0]');
    // Form admission does not rescue a non-object sibling inside the form.
    expect(findDisallowedCardCallback(formCard([buttonAt([allowed, null])]), 'card', pluginPolicy))
      .toBe('card.body.elements[0].elements[0].behaviors[1]');
  });

  it.each(['key', 'root_id'] as const)(
    'seals reserved %s inside a behaviors submit even when the action is allowed',
    field => {
      const submit = behaviorsSubmit({
        behaviors: [{ type: 'callback', value: { action: 'demo.form_submit', [field]: 'core' } }],
      });
      const result = findDisallowedCardCallback(formCard([multilineInput(), submit]), 'card', pluginPolicy);
      expect(result).not.toBeNull();
      expect(result).toContain(`.value.${field}`);
    },
  );

  it('rejects a reset button inside an admitted form that carries a non-whitelisted callback', () => {
    const badResetBehavior = {
      tag: 'button',
      // An admitted same-plugin name keeps the reset exception open so the
      // non-whitelisted callback sibling is what gets reported.
      name: 'demo.reset',
      form_action_type: 'reset',
      behaviors: [{ type: 'callback', value: { action: 'other.reset' } }],
    };
    const badResetValue = {
      tag: 'button',
      name: 'demo.reset',
      form_action_type: 'reset',
      value: { action: 'other.reset' },
    };
    const viaBehavior = formCard([behaviorsSubmit(), badResetBehavior]);
    expect(findDisallowedCardCallback(viaBehavior, 'card', pluginPolicy))
      .toBe('card.body.elements[0].elements[1].behaviors[0].type');
    const viaValue = formCard([behaviorsSubmit(), badResetValue]);
    expect(findDisallowedCardCallback(viaValue, 'card', pluginPolicy)).not.toBeNull();
  });

  it.each(['v2', 'v1'] as const)(
    'binds a name-bearing native %s reset to the sending plugin policy',
    marker => {
      // A reset button whose `name` is another plugin's action selector must
      // not ride the reset exception: the click gateway falls back from
      // `value.action` to `action.name` and would dispatch cross-plugin.
      const foreignReset = formCard([
        multilineInput(),
        behaviorsSubmit(),
        namedNativeReset(marker, 'victim.reboot'),
      ]);
      expect(findDisallowedCardCallback(foreignReset, 'card', pluginPolicy))
        .toBe(marker === 'v2'
          ? 'card.body.elements[0].elements[2].form_action_type'
          : 'card.body.elements[0].elements[2].action_type');

      // A name owned by the same plugin is admitted: the click routes back to
      // the plugin that sent the card, preserving the card-to-plugin boundary.
      const ownReset = formCard([
        multilineInput(),
        behaviorsSubmit(),
        namedNativeReset(marker, 'demo.reset'),
      ]);
      expect(findDisallowedCardCallback(ownReset, 'card', pluginPolicy)).toBeNull();

      // Without a policy even a same-prefix name cannot be admitted.
      expect(findDisallowedCardCallback(
        formCard([multilineInput(), behaviorsSubmit(), namedNativeReset(marker, 'demo.reset')]),
        'card',
      )).not.toBeNull();
    },
  );

  it('keeps opaque component data with a behaviors field on the accepted path', () => {
    // R2/R3 P2-2: `chart_spec` is free-form display data; a nested field named
    // `behaviors` holding plain strings is not a Card 2.0 interaction array.
    // The data rows may themselves carry a string `tag` (e.g. `tag: 'prod'`),
    // so the component/opaque boundary cannot be inferred from `tag` alone.
    const chartCard = {
      schema: '2.0',
      body: { elements: [{
        tag: 'chart',
        chart_spec: { data: { values: [
          { category: 'A', value: 1, behaviors: ['hover'] },
          { tag: 'prod', category: 'B', value: 2, behaviors: ['hover'] },
        ] } },
      }] },
    };
    expect(findDisallowedCardCallback(chartCard, 'card', pluginPolicy)).toBeNull();

    // Callback-shaped content nested inside opaque data is still caught by the
    // unconditional recursive callback/action checks.
    const maliciousChart = {
      schema: '2.0',
      body: { elements: [{
        tag: 'chart',
        chart_spec: { data: { values: [{ behaviors: [{ type: 'callback', value: { action: 'other.evil' } }] }] } },
      }] },
    };
    expect(findDisallowedCardCallback(maliciousChart, 'card', pluginPolicy)).not.toBeNull();
  });

  // Classifier-aware policy mirroring the real per-sending-plugin closures:
  // `demo.*` belongs to the card's sending plugin; `victim.*` and Botmux
  // selectors are owned by others; bare field names are not routable.
  const routingPolicy: InteractiveCardCallbackPolicy = {
    allowsAction: action => action.startsWith('demo.'),
    classifyName: name => {
      if (name.startsWith('victim.') || name.startsWith('oncall_group_form_')) return 'other';
      if (name.startsWith('demo.')) return 'self';
      return undefined;
    },
  };

  it.each(['input', 'select_static', 'date_picker'] as const)(
    'binds a form control %s name that is another plugin selector',
    tag => {
      const control: Record<string, unknown> = tag === 'select_static'
        ? { tag, name: 'victim.reboot', options: [{ text: { tag: 'plain_text', content: 'x' }, value: 'x' }] }
        : tag === 'input'
          ? { tag, name: 'victim.reboot', input_type: 'multiline_text' }
          : { tag, name: 'victim.reboot' };
      // form elements: behaviors submit at index 0, the control at index 1.
      const foreignCard = formCard([behaviorsSubmit(), control]);
      expect(findDisallowedCardCallback(foreignCard, 'card', routingPolicy))
        .toBe('card.body.elements[0].elements[1].name');

      // A plain form field name is not a selector and stays accepted.
      const plainField = formCard([behaviorsSubmit(), { tag, name: 'note' }]);
      expect(findDisallowedCardCallback(plainField, 'card', routingPolicy)).toBeNull();

      // A name owned by the sending plugin is accepted.
      const selfNamed = formCard([behaviorsSubmit(), { tag, name: 'demo.field' }]);
      expect(findDisallowedCardCallback(selfNamed, 'card', routingPolicy)).toBeNull();
    },
  );

  it('rejects malformed-only behaviors arrays admitted by another parent attribute', () => {
    // R4 P2-B: the parent button may be admitted via top-level value.action
    // or URL; the behaviors array itself still gets every-item validation even
    // when it contains no known callback/open_url item.
    const malformedItems = [
      null, 'junk', 42, true, ['nested'],
      { type: 'unknown_interaction' },
      { type: 'unknown_interaction', value: { action: 'demo.submit' } },
    ];
    for (const item of malformedItems) {
      const card = { tag: 'button', value: { action: 'demo.submit' }, behaviors: [item] };
      expect(
        findDisallowedCardCallback(card, 'card', pluginPolicy),
        `item=${JSON.stringify(item)}`,
      ).not.toBeNull();
    }
    // URL-admitted button with a malformed behaviors sibling is checked too.
    expect(findDisallowedCardCallback(
      { tag: 'button', url: 'https://example.com', behaviors: [null] },
      'card', pluginPolicy,
    )).not.toBeNull();

    // Positive controls: well-formed self/foreign behavior siblings.
    expect(findDisallowedCardCallback(
      { tag: 'button', value: { action: 'demo.submit' },
        behaviors: [{ type: 'callback', value: { action: 'demo.other' } }] },
      'card', pluginPolicy,
    )).toBeNull();
    expect(findDisallowedCardCallback(
      { tag: 'button', value: { action: 'demo.submit' },
        behaviors: [{ type: 'callback', value: { action: 'other.evil' } }] },
      'card', pluginPolicy,
    )).not.toBeNull();
  });

  it('does not strict-check behavior-shaped arrays inside opaque chart data', () => {
    // R4 P2-C: an allowed callback/open_url object plus a plain-string sibling
    // inside chart_spec is free-form data; the generic walk verifies the
    // callback ownership, so the card is accepted with baseline semantics.
    const callbackSibling = {
      schema: '2.0',
      body: { elements: [{
        tag: 'chart',
        chart_spec: { data: { values: [{
          tag: 'prod',
          behaviors: [
            { type: 'callback', value: { action: 'demo.hover' } },
            'hover',
          ],
        }] } },
      }] },
    };
    expect(findDisallowedCardCallback(callbackSibling, 'card', pluginPolicy)).toBeNull();

    const openUrlSibling = {
      schema: '2.0',
      body: { elements: [{
        tag: 'chart',
        chart_spec: { data: { values: [{
          tag: 'prod',
          behaviors: [{ type: 'open_url', label: 'hover', default_url: 'https://x' }, 'hover'],
        }] } },
      }] },
    };
    expect(findDisallowedCardCallback(openUrlSibling, 'card', pluginPolicy)).toBeNull();

    // A foreign callback inside the same opaque data is still rejected.
    const foreignCallback = {
      schema: '2.0',
      body: { elements: [{
        tag: 'chart',
        chart_spec: { data: { values: [{
          behaviors: [{ type: 'callback', value: { action: 'other.evil' } }, 'hover'],
        }] } },
      }] },
    };
    expect(findDisallowedCardCallback(foreignCallback, 'card', pluginPolicy)).not.toBeNull();
  });

  it.each(['v2', 'v1'] as const)(
    'accepts the schema-required plain unique name on a native %s reset under a classifier policy',
    marker => {
      // Card 2.0 requires form buttons (submit/reset) to have a globally unique
      // `name`; `reset` is a plain label, not a routable plugin selector
      // (classifyName -> undefined; gateway resolves unmatched -> builtin).
      const canonical = formCard([multilineInput(), behaviorsSubmit(), namedNativeReset(marker, 'reset')]);
      expect(findDisallowedCardCallback(canonical, 'card', routingPolicy)).toBeNull();

      // A name that classifies as another plugin's selector is still blocked.
      const foreign = formCard([multilineInput(), behaviorsSubmit(), namedNativeReset(marker, 'victim.reboot')]);
      expect(findDisallowedCardCallback(foreign, 'card', routingPolicy)).not.toBeNull();

      // A self-owned reset name remains admitted.
      const self = formCard([multilineInput(), behaviorsSubmit(), namedNativeReset(marker, 'demo.reset')]);
      expect(findDisallowedCardCallback(self, 'card', routingPolicy)).toBeNull();

      // Policies without classifyName keep the conservative allowsAction rule:
      // the plain `reset` name is not a self action and stays rejected.
      expect(findDisallowedCardCallback(canonical, 'card', pluginPolicy)).not.toBeNull();
    },
  );

  it('treats a behaviors field inside a callback value payload as data', () => {
    // R5 P2-2: `value` is developer-defined callback data; `value.behaviors`
    // (and deeper `value.metadata.behaviors`) is not the component's behaviors
    // list. The payload action/key fences and the generic callback walk remain.
    const flatPayload = {
      tag: 'button',
      value: { action: 'demo.submit', behaviors: ['hover'] },
    };
    expect(findDisallowedCardCallback(flatPayload, 'card', pluginPolicy)).toBeNull();

    const nestedPayload = {
      tag: 'button',
      value: { action: 'demo.submit', metadata: { behaviors: ['hover'] } },
    };
    expect(findDisallowedCardCallback(nestedPayload, 'card', pluginPolicy)).toBeNull();

    // A foreign callback nested inside the payload data is still caught.
    const foreignInPayload = {
      tag: 'button',
      value: { action: 'demo.submit', extra: { type: 'callback', value: { action: 'other.evil' } } },
    };
    expect(findDisallowedCardCallback(foreignInPayload, 'card', pluginPolicy)).not.toBeNull();

    // The component's OWN behaviors array is still strictly validated even when
    // the top-level value carries a self action.
    const componentBehaviors = {
      tag: 'button',
      value: { action: 'demo.submit' },
      behaviors: ['hover'],
    };
    expect(findDisallowedCardCallback(componentBehaviors, 'card', pluginPolicy)).not.toBeNull();
  });
});
