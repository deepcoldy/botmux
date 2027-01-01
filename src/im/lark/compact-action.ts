/**
 * A borderless clickable cell for the signature row of a reply card: a small
 * icon, a short word, or both. Several of them fit next to the signature on a
 * phone, where bordered buttons would wrap onto their own lines.
 */
/** Kept short: CardKit refuses to update an element whose id is longer than 20 characters. */
export const COMPACT_ACTION_ID_PREFIX = 'botmux_act_';

export interface CompactActionCell {
  /** Unique within the card; prefixed with {@link COMPACT_ACTION_ID_PREFIX}. */
  id: string;
  label?: string;
  icon?: string;
  iconColor?: string;
  labelColor?: string;
  /** Shown on hover; needed when the cell has no label. */
  tip?: string;
  /** Callback payload. Omitted: the cell stays visible but cannot be clicked. */
  value?: Record<string, unknown>;
}

const plain = (content: string) => ({ tag: 'plain_text', content });

export function buildCompactActionCell(cell: CompactActionCell): Record<string, unknown> {
  const { label, icon, iconColor, labelColor, tip, value } = cell;
  const text = { ...plain(label ?? ''), text_size: 'notation', text_color: labelColor ?? 'grey-700' };
  return {
    tag: 'interactive_container', element_id: `${COMPACT_ACTION_ID_PREFIX}${cell.id}`,
    width: 'auto', direction: 'horizontal', horizontal_spacing: '0px', vertical_align: 'center', padding: '7px 5px',
    ...(tip ? { hover_tips: plain(tip) } : {}),
    // Not `disabled`: clients draw a grey block over a disabled container.
    behaviors: value ? [{ type: 'callback', value }] : [],
    elements: [
      // A div's own icon leaves a wide gap before its text, so the icon gets its own div.
      ...(icon ? [{
        tag: 'div', width: label ? '22px' : '16px', ...(label ? { margin: '0px -8px 0px 0px' } : {}), text: plain(''),
        icon: { tag: 'standard_icon', token: icon, color: iconColor ?? 'grey', size: label ? '12px 12px' : '14px 14px' },
      }] : []),
      ...(label ? [{ tag: 'div', width: 'auto', text }] : []),
    ],
  };
}

type CardElement = {
  tag?: unknown;
  element_id?: unknown;
  columns?: unknown;
  elements?: unknown;
};

function isFeedbackControl(element: unknown): boolean {
  const control = element as CardElement | null | undefined;
  if (!control || typeof control !== 'object') return false;
  if (control.tag === 'button') return true;
  if (control.tag !== 'interactive_container' || typeof control.element_id !== 'string') return false;
  const prefix = `${COMPACT_ACTION_ID_PREFIX}fb_`;
  return control.element_id.startsWith(prefix) && /^\d+$/.test(control.element_id.slice(prefix.length));
}

/**
 * Ownership proof for text projections: a public element id alone is not enough.
 * Require the exact feedback column_set and only known bordered/plain controls,
 * so third-party markdown, containers and lookalike mixed columns keep their text.
 */
export function isBotmuxFeedbackElement(element: unknown): boolean {
  const node = element as CardElement | null | undefined;
  if (!node || typeof node !== 'object' || node.tag !== 'column_set'
    || node.element_id !== 'botmux_feedback' || !Array.isArray(node.columns) || node.columns.length === 0) return false;
  const controls: unknown[] = [];
  for (const column of node.columns) {
    const value = column as CardElement | null | undefined;
    if (!value || typeof value !== 'object' || value.tag !== 'column' || !Array.isArray(value.elements)) return false;
    controls.push(...value.elements);
  }
  return controls.length > 0 && controls.every(isFeedbackControl);
}
