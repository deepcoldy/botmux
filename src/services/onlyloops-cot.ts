import type { CotEntry } from '../types.js';
import {
  AtomcodeCotCollector,
  batchAtomcodeCotEntries,
  normalizeAtomcodeCotMarker,
  type AtomcodeCotMarker,
} from './atomcode-cot.js';
import { collapseSubject } from './cot-subject.js';

export type OnlyLoopsCotMarker = AtomcodeCotMarker;
export const batchOnlyLoopsCotEntries = batchAtomcodeCotEntries;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Explicit public-event contract for OnlyLoops ACP `agent_thought_chunk` updates.
 * OnlyLoops's raw `reasoning_delta` stream can mix private reasoning with public
 * summaries; only chunks explicitly tagged `_meta: { visibility: 'public' }` may
 * be displayed on the shared-chat `cot` channel.
 */
export function isPublicOnlyLoopsThoughtUpdate(update: unknown): boolean {
  if (!isRecord(update) || update.sessionUpdate !== 'agent_thought_chunk') return false;
  return isRecord(update._meta) && update._meta.visibility === 'public';
}

/** Per-turn OnlyLoops ACP CoT collector that fail-closes unannotated/private thoughts. */
export class OnlyLoopsCotCollector {
  private readonly inner = new AtomcodeCotCollector();

  observe(update: unknown): CotEntry[] {
    if (isRecord(update) && update.sessionUpdate === 'agent_thought_chunk' && !isPublicOnlyLoopsThoughtUpdate(update)) {
      return [];
    }
    // Keep the local shared-card policy. OnlyLoops uses the complete shell
    // command as its title when there is no human-readable description.
    // Keep tool name fixed to 'bash' so cot-message.ts always renders the
    // bash/command category instead of misclassifying descriptions containing
    // keywords like "fetch"/"read"/"task", and pass safeTitle as subject.
    if (isRecord(update) && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
      const command = isRecord(update.rawInput) ? update.rawInput.command : undefined;
      const title = typeof update.title === 'string' ? update.title.trim() : '';
      const safeTitle = typeof command === 'string' && command.trim() && !title.includes(command.trim())
        && title.length <= 200 && !/[\x00-\x1f\x7f]/.test(title) && title.toLowerCase() !== 'bash'
        ? collapseSubject(title) : '';
      const entries = this.inner.observe({
        sessionUpdate: update.sessionUpdate, toolCallId: update.toolCallId,
        title: 'bash', status: update.status,
      });
      if (!safeTitle) return entries;
      return entries.map((entry) => (
        entry.kind === 'tool_call' ? { ...entry, subject: safeTitle } : entry
      ));
    }
    return this.inner.observe(update);
  }

  flush(): CotEntry[] {
    return this.inner.flush();
  }
}

/** Validate an OSC `cot` control marker emitted by `onlyloops-runner`. */
export function normalizeOnlyLoopsCotMarker(
  cliId: string | undefined,
  payload: unknown,
): OnlyLoopsCotMarker | undefined {
  if (cliId !== 'onlyloops') return undefined;
  return normalizeAtomcodeCotMarker('atomcode', payload);
}
