export interface InteractiveCardCallbackPolicy {
  /** True only when this callback action belongs to the selected plugin. */
  allowsAction(action: string): boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Interactive inputs fire card.action.trigger even when no value payload is
// present. Buttons are handled separately because open_url buttons are safe.
const CALLBACK_CONTROL_TAGS = new Set([
  'select_static', 'multi_select_static',
  'select_person', 'multi_select_person',
  'select_img', 'multi_select_img',
  'overflow', 'input',
  'date_picker', 'picker_time', 'picker_datetime',
]);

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
    return !!action && policy.allowsAction(action);
  });
}

function hasAllowedFormSubmit(value: unknown, policy: InteractiveCardCallbackPolicy): boolean {
  if (Array.isArray(value)) return value.some(child => hasAllowedFormSubmit(child, policy));
  if (!isRecord(value)) return false;
  const isSubmit = value.form_action_type === 'submit' || value.action_type === 'form_submit';
  if (isSubmit) {
    const action = pluginActionFor(value);
    // Card 2.0 stores the callback on the button's `behaviors`; the legacy
    // shape stores it on the button's top-level `value.action`.
    if ((!!action && policy.allowsAction(action)) || hasAllowedCallbackBehavior(value, policy)) {
      return true;
    }
  }
  return Object.values(value).some(child => hasAllowedFormSubmit(child, policy));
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
    if (!action || !policy?.allowsAction(action)) return `${itemPath}.type`;
    if (isRecord(behavior.value)) {
      for (const field of ['key', 'root_id'] as const) {
        if (typeof behavior.value[field] === 'string') return `${itemPath}.value.${field}`;
      }
    }
  }
  return null;
}

// Card 2.0 `behaviors` interaction arrays are lists of behavior objects
// discriminated by `type` (`callback` / `open_url`). Opaque component data
// (for example a chart's `chart_spec`) may reuse the field name `behaviors` for
// arbitrary values — plain strings, tagged data rows, etc. — so the strict
// per-item schema check below only applies to arrays that actually look like a
// behavior list. Every callback-shaped record anywhere in the tree is still
// validated unconditionally by the recursive walk (action whitelist and
// key/root_id fences), so this scope narrowing does not weaken the callback
// security boundary; the mixed-sibling masking closure still triggers because
// every masked attack array contains the allowed `callback` item.
const BEHAVIOR_LIST_ITEM_TYPES = new Set(['callback', 'open_url']);
function isBehaviorList(value: unknown): value is unknown[] {
  return Array.isArray(value)
    && value.some(item => isRecord(item)
      && typeof item.type === 'string'
      && BEHAVIOR_LIST_ITEM_TYPES.has(item.type));
}

function walkCardCallback(
  value: unknown,
  path: string,
  policy: InteractiveCardCallbackPolicy | undefined,
  inAllowedPluginForm: boolean,
): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = walkCardCallback(value[i], `${path}[${i}]`, policy, inAllowedPluginForm);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;

  const allowedPluginForm = inAllowedPluginForm
    || (value.tag === 'form' && !!policy && hasAllowedFormSubmit(value, policy));
  const action = pluginActionFor(value);
  const allowedPluginAction = !!action && !!policy && policy.allowsAction(action);
  const admittedByBehavior = hasAllowedCallbackBehavior(value, policy);
  const callbackAdmitted = allowedPluginAction || admittedByBehavior;
  // A native reset button (v2 `form_action_type: 'reset'` or v1
  // `action_type: 'form_reset'`) carries no callback of its own. Inside a form
  // whose submit is policy-admitted it is a safe form control; any callback it
  // does carry is still validated by the behaviors pass and the recursive walk.
  // A name-only reset is still a routable selector: the click gateway falls
  // back from `value.action` to the button's top-level `name`
  // (`pluginCardActionName`), so a reset named with another plugin's action must
  // be admitted by this card's policy too. A nameless native reset has no
  // selector and the click falls through to the built-in handler.
  const resetSelectorName = typeof value.name === 'string' && value.name.trim()
    ? value.name.trim()
    : undefined;
  const nativeResetInAllowedForm =
    (value.form_action_type === 'reset' || value.action_type === 'form_reset')
    && allowedPluginForm
    && (!resetSelectorName || (!!policy && policy.allowsAction(resetSelectorName)));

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
    if (CALLBACK_CONTROL_TAGS.has(value.tag) && !allowedPluginAction && !allowedPluginForm) {
      return `${path}.tag(${value.tag})`;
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
    // Strict per-item validation only for genuine Card 2.0 behavior arrays;
    // opaque data subtrees that happen to use a `behaviors` field are left to
    // the generic recursive checks (see isBehaviorList).
    if (key === 'behaviors' && isBehaviorList(child)) {
      const behaviorViolation = findDisallowedBehavior(child, `${path}.behaviors`, policy);
      if (behaviorViolation) return behaviorViolation;
    }
    const found = walkCardCallback(child, `${path}.${key}`, policy, allowedPluginForm);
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
  return walkCardCallback(value, path, policy, false);
}
