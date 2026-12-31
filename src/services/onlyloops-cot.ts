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

/** Extract clean display text from OnlyLoops ACP's structured `rawOutput` object
 *  (`{ exitCode, output, blocked?, reason?, ... }`) so Feishu renders readable
 *  stdout/stderr rather than raw JSON envelopes. */
function extractOnlyLoopsRawOutputText(rawOutput: unknown): string | undefined {
  if (typeof rawOutput === 'string') return rawOutput;
  if (!isRecord(rawOutput)) return undefined;
  if (typeof rawOutput.output === 'string') {
    if (rawOutput.output.length > 0) return rawOutput.output;
    if (rawOutput.blocked === true && typeof rawOutput.reason === 'string' && rawOutput.reason.trim()) {
      return rawOutput.reason.trim();
    }
    return '';
  }
  if (rawOutput.blocked === true && typeof rawOutput.reason === 'string' && rawOutput.reason.trim()) {
    return rawOutput.reason.trim();
  }
  return undefined;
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
    // Keep the local shared-card policy for tool_call inputs: OnlyLoops uses
    // the complete shell command as its title when there is no human-readable
    // description, so keep rawInput stripped, fix tool name to 'bash' (avoiding
    // toolMeta misclassification on descriptions with keywords like "fetch"/
    // "read"/"task"), and pass safeTitle as subject.
    // Forward tool output (`content` / `rawOutput`) so Feishu CoT can render
    // expandable tool results under BotMux's per-bot `thinkingCardToolResult`
    // switch and `sanitizeLocalAddressText` / length limits.
    if (isRecord(update) && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
      const command = isRecord(update.rawInput) ? update.rawInput.command : undefined;
      const title = typeof update.title === 'string' ? update.title.trim() : '';
      const safeTitle = typeof command === 'string' && command.trim() && !title.includes(command.trim())
        && title.length <= 200 && !/[\x00-\x1f\x7f]/.test(title) && title.toLowerCase() !== 'bash'
        ? collapseSubject(title) : '';
      const forwarded: Record<string, unknown> = {
        sessionUpdate: update.sessionUpdate,
        toolCallId: update.toolCallId,
        title: 'bash',
        status: update.status,
      };
      const terminalStatus = update.status === 'completed' || update.status === 'failed';
      if (Object.hasOwn(update, 'rawOutput')) {
        const normalizedOutput = extractOnlyLoopsRawOutputText(update.rawOutput);
        // AtomcodeCotCollector stringifies empty string "" into '""'; use null to
        // clear cached rawOutput and represent genuinely empty tool output.
        forwarded.rawOutput = normalizedOutput !== undefined ? (normalizedOutput || null) : update.rawOutput;
      }
      if (Object.hasOwn(update, 'content')) {
        forwarded.content = update.content;
      } else if (terminalStatus && Object.hasOwn(forwarded, 'rawOutput')) {
        // Clear any incremental tool_delta chunk cached in inner so the
        // complete terminal rawOutput.output is never shadowed by a partial delta.
        forwarded.content = [];
      }
      const entries = this.inner.observe(forwarded);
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
