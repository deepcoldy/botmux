import type { FeedbackPolicy } from './feedback-policy.js';
import { FEEDBACK_FOOTER_PLACEMENT_CAPABILITY } from './feedback-storage-types.js';

export interface FeedbackFooterPlacementGateResult {
  policy: FeedbackPolicy | undefined;
  downgraded: boolean;
  reason?: 'capability_missing' | 'capability_check_failed';
}

async function storageHasFooterPlacement(dataDir: string): Promise<boolean> {
  // Keep storage initialization out of every non-footer send. The selector's
  // existing per-dataDir cache makes repeated footer checks share one opening.
  const { getFeedbackStorage } = await import('./feedback-storage.js');
  const storage = await getFeedbackStorage(dataDir);
  return storage.capabilities?.includes(FEEDBACK_FOOTER_PLACEMENT_CAPABILITY) === true;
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
    const supported = await (input.hasFooterPlacement ?? (() => storageHasFooterPlacement(input.dataDir)))();
    if (supported) return { policy, downgraded: false };
    return { policy: standalone(), downgraded: true, reason: 'capability_missing' };
  } catch {
    return { policy: standalone(), downgraded: true, reason: 'capability_check_failed' };
  }
}
