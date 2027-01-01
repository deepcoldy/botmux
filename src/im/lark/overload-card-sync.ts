/**
 * Makes an overload alert card converge on its saved state.
 *
 * Each click returns its own card and the dispatcher delivers it, dropping a result
 * once a newer click has answered. Clicks here take seconds, so they overlap with
 * each other and with the daemon's patches, and whichever update lands last may be
 * the oldest one. Whenever work on a card overlapped, the newest saved state is
 * therefore pushed once more after everything has settled.
 */
import { buildOverloadAlertCard } from '../../core/host-overload-alert.js';
import { logger } from '../../utils/logger.js';
import { updateMessage } from './client.js';
import { latestOverloadCardState } from './overload-nonce.js';

/** Covers the delivery of a finished click, including the dispatcher's one retry
 *  while Feishu still holds the clicked card locked. */
const SETTLE_MS = 2_500;
const MAX_PUSHES = 3;

interface CardWork { active: number; overlapped: boolean; messageId?: string; timer?: ReturnType<typeof setTimeout> }
const works = new Map<string, CardWork>();

export interface OverloadCardRef { nonce: string; larkAppId: string; messageId?: string }

export function _resetOverloadCardWorkForTest(): void {
  for (const work of works.values()) clearTimeout(work.timer);
  works.clear();
}

async function pushLatest({ nonce, larkAppId }: OverloadCardRef, messageId: string): Promise<void> {
  for (let i = 0; i < MAX_PUSHES; i++) {
    const card = latestOverloadCardState(nonce);
    if (!card) return;
    try {
      await updateMessage(larkAppId, messageId, buildOverloadAlertCard(card));
    } catch (err) {
      logger.warn(`[overload] alert card sync failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // States are replaced, never mutated: same object ⇒ nothing changed meanwhile.
    if (latestOverloadCardState(nonce) === card) return;
  }
}

/** Run one piece of work that ends in an update of this card. */
export async function withOverloadCardWork<T>(ref: OverloadCardRef, run: () => Promise<T>): Promise<T> {
  const work = works.get(ref.nonce) ?? { active: 0, overlapped: false };
  works.set(ref.nonce, work);
  // A pending timer means the previous result may still be on its way.
  if (work.active > 0 || work.timer) work.overlapped = true;
  clearTimeout(work.timer);
  work.timer = undefined;
  work.messageId = ref.messageId ?? work.messageId;
  work.active++;
  try {
    return await run();
  } finally {
    work.active--;
    if (work.active === 0) {
      work.timer = setTimeout(() => {
        works.delete(ref.nonce);
        if (work.overlapped && work.messageId) void pushLatest(ref, work.messageId);
      }, SETTLE_MS);
      work.timer.unref?.();
    }
  }
}
