import {
  isPluginMicroFeedbackAction,
  parsePluginMicroFeedbackVerdict,
} from './card-action-namespace.js';

export interface InteractiveCardCallbackPolicy {
  /** True only when this callback action belongs to the selected plugin. */
  allowsAction(action: string): boolean;
}

/**
 * Compose a base plugin callback policy with host-reserved micro-feedback
 * admission. When `microFeedbackEnabled` is true, the four canonical
 * `botmux.micro_feedback.{accepted,snoozed,dismissed_noisy,corrected}` actions
 * are admitted without conflicting across plugins; any other action under the
 * reserved prefix is always rejected.
 */
export function withPluginMicroFeedbackPolicy(
  base: InteractiveCardCallbackPolicy,
  microFeedbackEnabled: boolean,
): InteractiveCardCallbackPolicy {
  return {
    allowsAction(action: string): boolean {
      if (isPluginMicroFeedbackAction(action)) {
        return microFeedbackEnabled && parsePluginMicroFeedbackVerdict(action) !== undefined;
      }
      return base.allowsAction(action);
    },
  };
}

function isActionAllowedByPolicy(
  action: string | undefined,
  policy?: InteractiveCardCallbackPolicy,
): boolean {
  if (!action || !policy) return false;
  // Defense-in-depth: never admit unknown actions under the reserved
  // micro-feedback namespace even if a caller passes a permissive predicate.
  if (isPluginMicroFeedbackAction(action) && parsePluginMicroFeedbackVerdict(action) === undefined) {
    return false;
  }
  return policy.allowsAction(action);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Interactive inputs fire card.action.trigger even when no value payload is
// present. Buttons are handled separately because open_url buttons are safe.
// These tags are form controls whose `name` is a field key, not a plugin
// action selector; the click gateway must not route their name via the
// action.name fallback.
export const CARD_CALLBACK_CONTROL_TAGS = new Set([
  'select_static', 'multi_select_static',
  'select_person', 'multi_select_person',
  'select_img', 'multi_select_img',
  'overflow', 'input',
  'date_picker', 'picker_time', 'picker_datetime',
]);

// Component data payloads that are free-form, schema-agnostic data rather than
// Card interaction elements. The strict per-item `behaviors` validation does
// not run inside these subtrees (a data field may legitimately be named
// `behaviors` with arbitrary contents); the unconditional recursive callback
// checks (action whitelist, key/root_id fences) still apply there.
// - `chart_spec`: the chart component's free-form spec.
// - `value`: the developer-defined callback payload carried by a button or
//   behavior item (and option value data); its own `behaviors` field is data,
//   not the component's interaction array. The payload's `action` and
//   `key`/`root_id` are checked by the owning element's gates.
const OPAQUE_DATA_KEYS = new Set(['chart_spec', 'value']);

function isOpenUrlButton(element: Record<string, unknown>): boolean {
  if (typeof element.url === 'string' && element.url.trim() !== '') return true;
  if (element.multi_url !== undefined && element.multi_url !== null) return true;
  return Array.isArray(element.behaviors)
    && element.behaviors.some(behavior => isRecord(behavior) && behavior.type === 'open_url');
}

function pluginActionFor(value: Record<string, unknown>): string | undefined {
  if (!isRecord(value.value)) return undefined;
  const action = value.value.action;
  return typeof action === 'string' && action.trim() ? action.trim() : undefined;
}

function hasAllowedCallbackBehavior(element: Record<string, unknown>, policy?: InteractiveCardCallbackPolicy): boolean {
  return !!policy && Array.isArray(element.behaviors) && element.behaviors.some(behavior => {
    if (!isRecord(behavior) || behavior.type !== 'callback') return false;
    const action = pluginActionFor(behavior);
    return isActionAllowedByPolicy(action, policy);
  });
}

function hasAllowedFormSubmit(value: unknown, policy: InteractiveCardCallbackPolicy): boolean {
  return findAllowedFormSubmit(value, policy, false);
}

/**
 * Search a card subtree for a policy-admitted form submit. The recursion must
 * respect the same opaque-data boundary as the main walker: a submit marker
 * embedded inside free-form data (`chart_spec` spec rows, or a callback
 * payload's nested `value` data) must NOT admit the surrounding form —
 * otherwise an ordinary field control (e.g. `input name=close_reason`) is
 * admitted by a fake submit hidden in data (Kimi R19 opaque-form bypass).
 * A real submit's canonical callback is evaluated at the submit node itself
 * (its own top-level `value.action` or `behaviors[]`), so descent into a
 * `value` key is never needed for discovery.
 */
function findAllowedFormSubmit(
  value: unknown,
  policy: InteractiveCardCallbackPolicy,
  inOpaqueData: boolean,
): boolean {
  if (Array.isArray(value)) return value.some(child => findAllowedFormSubmit(child, policy, inOpaqueData));
  if (!isRecord(value)) return false;
  if (!inOpaqueData) {
    const isSubmit = value.form_action_type === 'submit' || value.action_type === 'form_submit';
    if (isSubmit) {
      const action = pluginActionFor(value);
      // Card 2.0 stores the callback on the button's `behaviors`; the legacy
      // shape stores it on the button's top-level `value.action`.
      if (isActionAllowedByPolicy(action, policy) || hasAllowedCallbackBehavior(value, policy)) {
        return true;
      }
    }
  }
  for (const [key, child] of Object.entries(value)) {
    // Opaque free-form data subtrees cannot contain a form-admitting submit.
    if (key === 'chart_spec' || key === 'value') continue;
    if (findAllowedFormSubmit(child, policy, inOpaqueData)) return true;
  }
  return false;
}

/**
 * Interactive components that carry a form field identifier (`name`) when
 * embedded in a Card 2.0 `form` container. Layout/display nodes
 * (`column_set`, `column`, `collapsible_panel`, `interactive_container`, ...)
 * and text nodes are not form controls and are intentionally absent.
 */
export const CARD_FORM_INTERACTIVE_TAGS = new Set([
  'button',
  'input',
  'select_static',
  'multi_select_static',
  'select_person',
  'multi_select_person',
  'select_img',
  'multi_select_img',
  'date_picker',
  'picker_time',
  'picker_datetime',
  'checker',
  'overflow',
]);

/**
 * Validate the Feishu Card 2.0 form name invariant behind error 200530: every
 * `form` container and every interactive component inside a form subtree must
 * carry a non-empty string `name`, and all such names are unique within the
 * whole card (Feishu docs: "在单张卡片内不可为空、不可重复"). The walk recurses
 * through layout containers (`column_set`/`column`, panels, interactive
 * containers) and checks buttons nested at any depth.
 *
 * Callback payload subtrees (`value`, `chart_spec`) are skipped: they are
 * developer data, not card components, and may carry unrelated `name` keys.
 *
 * Returns the first offending path (with a reason suffix), or null when the
 * card is valid.
 */
export function findCardFormNameIssue(value: unknown, path = 'card'): string | null {
  const seenNames = new Map<string, string>();

  const walk = (node: unknown, nodePath: string, inForm: boolean): string | null => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const found = walk(node[i], `${nodePath}[${i}]`, inForm);
        if (found) return found;
      }
      return null;
    }
    if (!isRecord(node)) return null;

    const isForm = node.tag === 'form';
    if (isForm) {
      const name = node.name;
      const namePath = `${nodePath}.name`;
      if (typeof name !== 'string' || name.trim() === '') {
        return `${namePath}: form container requires a non-empty string name`;
      }
      const previous = seenNames.get(name);
      if (previous !== undefined) {
        return `${namePath}: duplicate form name "${name}" (first seen at ${previous})`;
      }
      seenNames.set(name, namePath);
    }

    if (inForm && typeof node.tag === 'string' && CARD_FORM_INTERACTIVE_TAGS.has(node.tag)) {
      const namePath = `${nodePath}.name`;
      const name = node.name;
      if (typeof name !== 'string' || name.trim() === '') {
        return `${namePath}: ${node.tag} inside a form requires a non-empty string name`;
      }
      const previous = seenNames.get(name);
      if (previous !== undefined) {
        return `${namePath}: duplicate form component name "${name}" (first seen at ${previous})`;
      }
      seenNames.set(name, namePath);
    }

    const childInForm = inForm || isForm;
    for (const [key, child] of Object.entries(node)) {
      // `value` is the callback payload / option value data; never component
      // structure. `chart_spec` is free-form chart data with its own schema.
      if (key === 'value' || key === 'chart_spec') continue;
      const found = walk(child, `${nodePath}.${key}`, childInForm);
      if (found) return found;
    }
    return null;
  };

  return walk(value, path, false);
}

/**
 * Validate EVERY item of a Card 2.0 `behaviors` array as an admissible
 * interaction. A `callback` item must carry an action owned by the selected
 * plugin and must not smuggle Botmux-only `key`/`root_id` discriminators;
 * `open_url` is the safe navigation behavior. Any other type, a missing
 * action, or a non-whitelisted action is reported at its own index — one
 * allowed sibling must never mask an unauthorized or malformed sibling.
 * The generic tree walk remains the backstop for callbacks nested elsewhere.
 */
function findDisallowedBehavior(
  behaviors: unknown,
  path: string,
  policy?: InteractiveCardCallbackPolicy,
): string | null {
  if (!Array.isArray(behaviors)) return null;
  for (let i = 0; i < behaviors.length; i++) {
    const itemPath = `${path}[${i}]`;
    const behavior = behaviors[i];
    if (!isRecord(behavior)) return itemPath;
    if (behavior.type === 'open_url') continue;
    if (behavior.type !== 'callback') return `${itemPath}.type`;
    const action = pluginActionFor(behavior);
    if (!isActionAllowedByPolicy(action, policy)) return `${itemPath}.type`;
    if (isRecord(behavior.value)) {
      for (const field of ['key', 'root_id'] as const) {
        if (typeof behavior.value[field] === 'string') return `${itemPath}.value.${field}`;
      }
    }
  }
  return null;
}

function walkCardCallback(
  value: unknown,
  path: string,
  policy: InteractiveCardCallbackPolicy | undefined,
  inAllowedPluginForm: boolean,
  inOpaqueData: boolean,
): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = walkCardCallback(value[i], `${path}[${i}]`, policy, inAllowedPluginForm, inOpaqueData);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;

  const allowedPluginForm = inAllowedPluginForm
    || (value.tag === 'form' && !!policy && hasAllowedFormSubmit(value, policy));
  const action = pluginActionFor(value);
  const allowedPluginAction = isActionAllowedByPolicy(action, policy);
  const admittedByBehavior = hasAllowedCallbackBehavior(value, policy);
  const callbackAdmitted = allowedPluginAction || admittedByBehavior;
  // A native reset button (v2 `form_action_type: 'reset'` or v1
  // `action_type: 'form_reset'`) carries no callback of its own. Inside a form
  // whose submit is policy-admitted it is a safe form control; its required
  // unique `name` is a schema identifier/field label, not a send-time
  // selector. Name-only click routing is bound to the card's sender via
  // provenance in the card-action gateway. Any callback the reset does carry
  // is still validated by the behaviors pass and the recursive walk.
  const nativeResetInAllowedForm =
    (value.form_action_type === 'reset' || value.action_type === 'form_reset')
    && allowedPluginForm;

  if (isRecord(value.value)) {
    for (const field of ['key', 'root_id'] as const) {
      if (typeof value.value[field] === 'string') return `${path}.value.${field}`;
    }
  }

  if (value.type === 'callback' && !allowedPluginAction) return `${path}.type`;
  if (typeof value.form_action_type === 'string'
      && !callbackAdmitted && !nativeResetInAllowedForm) {
    return `${path}.form_action_type`;
  }
  if ((value.action_type === 'form_submit' || value.action_type === 'form_reset')
      && !callbackAdmitted && !nativeResetInAllowedForm) {
    return `${path}.action_type`;
  }
  if (typeof value.tag === 'string') {
    if (CARD_CALLBACK_CONTROL_TAGS.has(value.tag)) {
      // The top-level value fence only guards STANDALONE controls admitted via
      // an allowed behavior. Inside an admitted form the submit is the trust
      // anchor and a control's non-action `value` is legitimate metadata (the
      // pre-existing behavior); a smuggled value.action is still caught by the
      // generic `value.action` check below regardless of form context.
      if (
        !allowedPluginForm
        && 'value' in value && value.value !== undefined && !allowedPluginAction
      ) {
        return `${path}.value`;
      }
      if (!callbackAdmitted && !allowedPluginForm) {
        return `${path}.tag(${value.tag})`;
      }
    }
    if (value.tag === 'button') {
      if ('value' in value && value.value !== undefined && !allowedPluginAction) return `${path}.value`;
      // Card 2.0 stores callbacks in behaviors, not on the button itself.
      // Admit the container only; the behaviors pass and recursion validate
      // EVERY behavior item, including mixed unauthorized siblings.
      if (!allowedPluginAction && !isOpenUrlButton(value) && !admittedByBehavior
          && !nativeResetInAllowedForm) {
        return `${path}.tag(button)`;
      }
    }
  }
  if (action && !allowedPluginAction) return `${path}.value.action`;

  for (const [key, child] of Object.entries(value)) {
    const childOpaqueData = inOpaqueData || OPAQUE_DATA_KEYS.has(key);
    // Strict per-item behaviors validation for Card interaction components
    // outside opaque data payloads. Inside opaque subtrees (e.g. chart_spec)
    // a field named `behaviors` is free-form data; callback ownership there is
    // still enforced by the recursive walk below.
    if (key === 'behaviors' && !inOpaqueData) {
      const behaviorViolation = findDisallowedBehavior(child, `${path}.behaviors`, policy);
      if (behaviorViolation) return behaviorViolation;
    }
    const found = walkCardCallback(child, `${path}.${key}`, policy, allowedPluginForm, childOpaqueData);
    if (found) return found;
  }
  return null;
}

/**
 * Locate the first callback-capable element that is not admitted by policy.
 * `key` and `root_id` remain Botmux-only on every path, including cards
 * returned by a plugin service after an earlier callback.
 *
 * The form-admission flag is an internal recursion accumulator only: the public
 * entry always validates a whole card from the root with the flag false, so a
 * caller cannot force an arbitrary subtree to be treated as an admitted form.
 */
export function findDisallowedCardCallback(
  value: unknown,
  path = 'card',
  policy?: InteractiveCardCallbackPolicy,
): string | null {
  return walkCardCallback(value, path, policy, false, false);
}
