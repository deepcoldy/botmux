import type { FeedbackPolicy } from './feedback-policy.js';
import { FEEDBACK_BUTTON_VARIANT_CAPABILITY, FEEDBACK_FOOTER_PLACEMENT_CAPABILITY } from './feedback-storage-types.js';

export interface FeedbackFooterPlacementGateResult {
  policy: FeedbackPolicy | undefined;
  downgraded: boolean;
  reason?: 'capability_missing' | 'capability_check_failed';
}

async function storageHas(dataDir: string, capability: string): Promise<boolean> {
  // Keep storage initialization out of every send that does not need it. The
  // selector's existing per-dataDir cache makes repeated checks share one opening.
  const { getFeedbackStorage } = await import('./feedback-storage.js');
  const storage = await getFeedbackStorage(dataDir);
  return storage.capabilities?.includes(capability) === true;
}

/**
 * Footer placement changes the persisted card-template shape. Degrade before
 * the card is sent when the active backend cannot prove that shape is supported;
 * recording first and failing later would leave a visible but unclickable card.
 */
export async function gateFeedbackFooterPlacement(input: {
  dataDir: string;
  policy: FeedbackPolicy | undefined;
  /** Test seam for backend capability negotiation; production uses the selector. */
  hasFooterPlacement?: () => Promise<boolean>;
}): Promise<FeedbackFooterPlacementGateResult> {
  const policy = input.policy;
  if (policy?.buttonPlacement !== 'footer') return { policy, downgraded: false };
  const standalone = () => {
    const next = { ...policy };
    delete next.buttonPlacement;
    return next;
  };
  try {
    const supported = await (input.hasFooterPlacement ?? (() => storageHas(input.dataDir, FEEDBACK_FOOTER_PLACEMENT_CAPABILITY)))();
    if (supported) return { policy, downgraded: false };
    return { policy: standalone(), downgraded: true, reason: 'capability_missing' };
  } catch {
    return { policy: standalone(), downgraded: true, reason: 'capability_check_failed' };
  }
}

/**
 * A backend that does not know `buttonVariant` drops it from the stored policy,
 * so the first click would redraw a plain card with bordered buttons. Send such
 * a card bordered from the start; clicks are recorded either way.
 */
export async function gateFeedbackButtonVariant(input: {
  dataDir: string;
  policy: FeedbackPolicy | undefined;
  /** Test seam for backend capability negotiation; production uses the selector. */
  hasButtonVariant?: () => Promise<boolean>;
}): Promise<FeedbackFooterPlacementGateResult> {
  const policy = input.policy;
  if (policy?.buttonVariant !== 'plain') return { policy, downgraded: false };
  let reason: FeedbackFooterPlacementGateResult['reason'] = 'capability_missing';
  try {
    if (await (input.hasButtonVariant ?? (() => storageHas(input.dataDir, FEEDBACK_BUTTON_VARIANT_CAPABILITY)))()) {
      return { policy, downgraded: false };
    }
  } catch { reason = 'capability_check_failed'; }
  const bordered = { ...policy };
  delete bordered.buttonVariant;
  return { policy: bordered, downgraded: true, reason };
}
