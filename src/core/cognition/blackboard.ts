import { sanitizeWikiSingleLine } from '../wiki/inbox-format.js';
import { truncateUtf8Bytes } from '../wiki/types.js';
import type {
  AttentionBudgetSnapshot,
  CognitionPresenceMode,
  OpenLoop,
  TrustLevel,
} from './types.js';

/** Hard byte ceiling for Hot World Blackboard snapshots (<= 6 KiB, per Meta-Kernel / Cortex RFC). */
export const COGNITION_BLACKBOARD_DEFAULT_MAX_BYTES = 6 * 1024;
export const COGNITION_BLACKBOARD_HARD_MAX_BYTES = 6 * 1024;
export const COGNITION_BLACKBOARD_MIN_MAX_BYTES = 256;
export const COGNITION_BLACKBOARD_MAX_RECENT_SIGNALS = 24;

export interface BlackboardSignal {
  signalId: string;
  observedAt: string;
  source: string;
  kind: string;
  state: string;
  summary: string;
  groundedEntities: string[];
}

export interface BlackboardSnapshot {
  revision: number;
  updatedAt: string;
  trustLevel: TrustLevel;
  presenceMode: CognitionPresenceMode;
  activeLoops: number;
  overdueLoops: number;
  content: string;
  bytes: number;
  truncated: boolean;
}

export interface RenderBlackboardInput {
  revision: number;
  updatedAt: string;
  trustLevel: TrustLevel;
  presenceMode: CognitionPresenceMode;
  budget: AttentionBudgetSnapshot;
  openLoops: readonly OpenLoop[];
  recentSignals: readonly BlackboardSignal[];
  ontologyAnchors?: readonly string[];
  maxBytes?: number;
}

function clampBytes(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return COGNITION_BLACKBOARD_DEFAULT_MAX_BYTES;
  }
  return Math.min(
    COGNITION_BLACKBOARD_HARD_MAX_BYTES,
    Math.max(COGNITION_BLACKBOARD_MIN_MAX_BYTES, Math.floor(raw)),
  );
}

/**
 * Deterministically renders the L3 Hot World Blackboard strictly bounded to
 * `<= 6 KiB` UTF-8 bytes so System 1 / System 2 wakeups always receive high-SNR
 * active open loops, recent cross-source signals, and ontology anchors without
 * dumping raw conversation logs into Compiled Wiki.
 */
export function renderHotBlackboard(input: RenderBlackboardInput): BlackboardSnapshot {
  const maxBytes = clampBytes(input.maxBytes);
  const activeLoops = input.openLoops.filter(
    (loop) => loop.status !== 'resolved' && loop.status !== 'dismissed',
  );
  const nowMs = Date.parse(input.updatedAt);
  const overdueLoops = activeLoops.filter(
    (loop) => loop.dueAt !== undefined && Number.isFinite(nowMs) && Date.parse(loop.dueAt) < nowMs,
  );

  const lines: string[] = [
    `# World Blackboard (rev=${input.revision})`,
    `- updated: ${sanitizeWikiSingleLine(input.updatedAt)} | trust: ${input.trustLevel} | presence: ${input.presenceMode}`,
    `- attention_budget: ${input.budget.nudgesUsedToday}/${input.budget.dailyNudgeCap} used (remaining=${input.budget.remainingNudges}, quiet=${input.budget.inQuietHours})`,
    `- open_loops: active=${activeLoops.length}, overdue=${overdueLoops.length}`,
  ];

  if (activeLoops.length > 0) {
    lines.push('', '## Active Open Loops');
    for (const loop of activeLoops.slice(0, 12)) {
      const dueStr = loop.dueAt ? ` due=${sanitizeWikiSingleLine(loop.dueAt)}` : '';
      const entStr =
        loop.entities.length > 0
          ? ` entities=[${loop.entities.slice(0, 4).map(sanitizeWikiSingleLine).join(', ')}]`
          : '';
      lines.push(
        `- [${loop.kind}/${loop.status}] ${sanitizeWikiSingleLine(loop.loopId)}: ${sanitizeWikiSingleLine(loop.title)}${dueStr}${entStr}`,
      );
    }
  }

  if (input.ontologyAnchors && input.ontologyAnchors.length > 0) {
    lines.push('', '## Ontology Grounding Anchors');
    for (const anchor of input.ontologyAnchors.slice(0, 12)) {
      lines.push(`- ${sanitizeWikiSingleLine(anchor)}`);
    }
  }

  if (input.recentSignals.length > 0) {
    lines.push('', '## Recent Signals');
    for (const sig of input.recentSignals.slice(0, 12)) {
      const entPart =
        sig.groundedEntities.length > 0
          ? ` -> [${sig.groundedEntities.slice(0, 3).map(sanitizeWikiSingleLine).join(', ')}]`
          : '';
      lines.push(
        `- [${sanitizeWikiSingleLine(sig.source)}:${sanitizeWikiSingleLine(sig.state)}] ${sanitizeWikiSingleLine(sig.summary)}${entPart}`,
      );
    }
  }

  const rawText = `${lines.join('\n')}\n`;
  const clipped = truncateUtf8Bytes(rawText, maxBytes);
  const content = clipped.text;
  const bytes = Buffer.byteLength(content, 'utf8');

  return {
    revision: input.revision,
    updatedAt: input.updatedAt,
    trustLevel: input.trustLevel,
    presenceMode: input.presenceMode,
    activeLoops: activeLoops.length,
    overdueLoops: overdueLoops.length,
    content,
    bytes,
    truncated: clipped.truncated,
  };
}
