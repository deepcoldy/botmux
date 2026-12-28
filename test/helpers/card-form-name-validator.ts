/**
 * Test-only validator for the Feishu Card 2.0 form name invariant behind error
 * 200530. Kept under `test/helpers` because it is the oracle for the
 * repository-wide form gate (test/card-form-name-gate.test.ts) and card render
 * tests; there is intentionally no production caller.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
