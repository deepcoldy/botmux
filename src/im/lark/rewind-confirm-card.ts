/**
 * 回退确认卡：`/rewind <n>` 预览与「撤回的不是最后一轮」提示都用同一张卡。
 * 卡片只展示目标轮次/删除轮数/字节数，确认与取消都通过按钮回调完成，用户无需输入命令。
 */
import { t, type Locale } from '../../i18n/index.js';
import {
  REWIND_CANCEL_ACTION,
  REWIND_CONFIRM_ACTION,
  clearPendingRewindPreview,
  claudeRewindSupport,
  isRewindSessionBusy,
  runRewindConfirmation,
  type RewindConfirmKind,
  type RewindConfirmOutcome,
} from '../../core/rewind-confirm.js';
import { REWIND_CHECKPOINT_LIMIT } from '../../core/context-rewind.js';
import { REWIND_BACKUP_RETENTION, pruneRewindBackupsBeside } from '../../core/rewind-backup-retention.js';
import { sessionAnchorId, sessionKey, type DaemonSession } from '../../core/types.js';
import { logger } from '../../utils/logger.js';

export type RewindConfirmCardPhase = 'pending' | 'running' | 'done' | 'cancelled' | 'failed';

export interface RewindConfirmCardInput {
  rootId: string;
  sessionId: string;
  kind: RewindConfirmKind;
  index: number;
  /** Manual `/rewind` preview only; recall cards never carry recalled text. */
  preview?: string;
  turns: number;
  bytes: number;
  invokerOpenId?: string;
  turnId?: string;
  targetUuid?: string;
  targetOffset?: number;
  /** For recall cards: other inbound messages coalesced into the same turn. */
  mergedOthers?: number;
  phase: RewindConfirmCardPhase;
  resultText?: string;
}

const plain = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });

export function buildRewindConfirmCard(input: RewindConfirmCardInput, locale?: Locale): string {
  const { phase } = input;
  const titleKey = phase === 'done'
    ? 'card.rewind.title_done'
    : phase === 'cancelled'
      ? 'card.rewind.title_cancelled'
      : phase === 'failed'
        ? 'card.rewind.title_failed'
        : 'card.rewind.title';
  const template = phase === 'pending'
    ? 'blue'
    : phase === 'done'
      ? 'green'
      : phase === 'failed'
        ? 'orange'
        : 'grey';
  const elements: unknown[] = [];
  if (phase === 'pending') {
    if (input.kind === 'recall') {
      if ((input.mergedOthers ?? 0) > 0) {
        elements.push(plain(t('card.rewind.recall_merged_warning', {
          others: input.mergedOthers ?? 0,
        }, locale)));
      }
      if (input.turns > 1) {
        elements.push(plain(t('card.rewind.recall_warning', {
          later: Math.max(0, input.turns - 1),
          turns: input.turns,
        }, locale)));
      }
      elements.push(plain(t('card.rewind.recall_preview', {
        turns: input.turns,
        bytes: input.bytes,
      }, locale)));
    } else {
      elements.push(plain(t('card.rewind.preview', {
        index: input.index,
        preview: input.preview ?? t('cmd.rewind.no_text', undefined, locale),
        turns: input.turns,
        bytes: input.bytes,
      }, locale)));
    }
    const baseValue: Record<string, string> = {
      root_id: input.rootId,
      session_id: input.sessionId,
      index: String(input.index),
      kind: input.kind,
      invoker_open_id: input.invokerOpenId ?? '',
      target_uuid: input.targetUuid ?? '',
      target_offset: String(input.targetOffset ?? ''),
      bytes: String(input.bytes),
      ...(input.turnId ? { turn_id: input.turnId } : {}),
      ...(input.kind === 'manual' && input.preview !== undefined ? { preview: input.preview } : {}),
      ...(input.kind === 'recall' && (input.mergedOthers ?? 0) > 0
        ? { merged_others: String(input.mergedOthers) }
        : {}),
    };
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          type: 'primary',
          text: { tag: 'plain_text', content: t('card.rewind.confirm_btn', { turns: input.turns }, locale) },
          value: { ...baseValue, action: REWIND_CONFIRM_ACTION },
        },
        {
          tag: 'button',
          type: 'default',
          text: { tag: 'plain_text', content: t('card.rewind.cancel_btn', undefined, locale) },
          value: { ...baseValue, action: REWIND_CANCEL_ACTION },
        },
      ],
    });
  } else if (phase === 'running') {
    elements.push(plain(t('card.rewind.running', undefined, locale)));
  } else {
    elements.push(plain(input.resultText ?? ''));
  }
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: { template, title: { tag: 'plain_text', content: t(titleKey, undefined, locale) } },
    elements,
  });
}

export interface RewindConfirmActionDeps {
  larkAppId: string;
  operatorOpenId?: string;
  cardMessageId?: string;
  value: Record<string, unknown> | undefined;
  activeSessions: Map<string, DaemonSession>;
  canOperate: (larkAppId: string, chatId: string | undefined, openId: string | undefined) => boolean;
  updateCard: (messageId: string, card: string) => Promise<unknown>;
  reply: (rootId: string, content: string, msgType?: string) => Promise<unknown>;
  dataDir: string;
  locale: Locale;
  execute?: typeof runRewindConfirmation;
}

type Toast = { toast: { type: 'info' | 'warning' | 'error'; content: string } };
type RewindCardActionResult =
  | Toast
  | { card: { type: 'raw'; data: unknown } }
  | { card: { type: 'raw'; data: unknown }; afterAck: () => Promise<void> };

const inFlight = new Set<string>();

export function resetRewindConfirmInFlightForTest(): void {
  inFlight.clear();
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? value : undefined;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function resolveSession(
  activeSessions: Map<string, DaemonSession>,
  larkAppId: string,
  rootId: string,
  sessionId: string,
): DaemonSession | undefined {
  const primary = activeSessions.get(sessionKey(rootId, larkAppId));
  if (primary && primary.session.sessionId === sessionId) return primary;
  return [...activeSessions.values()].find(candidate =>
    candidate.larkAppId === larkAppId
    && candidate.session.sessionId === sessionId
    && sessionAnchorId(candidate) === rootId);
}

async function applyOutcome(
  outcome: RewindConfirmOutcome,
  deps: RewindConfirmActionDeps,
  base: Omit<RewindConfirmCardInput, 'phase' | 'resultText'>,
): Promise<void> {
  const { locale } = deps;
  const patchOrReply = async (phase: RewindConfirmCardPhase, resultText: string): Promise<void> => {
    if (deps.cardMessageId) {
      try {
        await deps.updateCard(deps.cardMessageId, buildRewindConfirmCard({ ...base, phase, resultText }, locale));
        return;
      } catch (err) {
        logger.warn(`[rewind-card] could not update card ${deps.cardMessageId.substring(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    try {
      await deps.reply(base.rootId, resultText, 'text');
    } catch (err) {
      logger.warn(`[rewind-card] could not send result reply: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  switch (outcome.status) {
    case 'done': {
      const backupRetention = {
        days: Math.round(REWIND_BACKUP_RETENTION.maxAgeMs / 86_400_000),
        keep: REWIND_BACKUP_RETENTION.maxPerTranscript,
      };
      const doneText = t(outcome.cleanupError ? 'cmd.rewind.done_cleanup_warn' : 'cmd.rewind.done', {
        turns: base.index,
        bytes: outcome.result.removedBytes,
        backup: outcome.result.backupPath,
        ...backupRetention,
        ...(outcome.cleanupError ? { error: outcome.cleanupError } : {}),
      }, locale);
      void pruneRewindBackupsBeside(outcome.result.backupPath, {
        dataDir: deps.dataDir,
        log: note => logger.info(`[rewind-card] ${note}`),
      });
      await patchOrReply('done', doneText);
      return;
    }
    case 'busy': {
      // Keep the buttons so the user can retry once the session is idle.
      if (deps.cardMessageId) {
        try {
          await deps.updateCard(deps.cardMessageId, buildRewindConfirmCard({ ...base, phase: 'pending' }, locale));
        } catch (err) {
          logger.warn(`[rewind-card] could not restore pending card: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      try {
        await deps.reply(base.rootId, t('cmd.rewind.busy', undefined, locale), 'text');
      } catch (err) {
        logger.warn(`[rewind-card] could not send busy notice: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    case 'moved':
      await patchOrReply('failed', t('cmd.rewind.moved', undefined, locale));
      return;
    case 'before_compaction':
      await patchOrReply('failed', t('cmd.rewind.before_compaction', { index: outcome.index }, locale));
      return;
    case 'first_turn':
      await patchOrReply('failed', t('cmd.rewind.first_turn', { index: outcome.index }, locale));
      return;
    case 'unsupported':
      await patchOrReply('failed', t('cmd.rewind.unsupported_cli', { cliName: outcome.cliName }, locale));
      return;
    case 'no_transcript':
      await patchOrReply('failed', t('cmd.rewind.no_transcript', undefined, locale));
      return;
    case 'gone':
      await patchOrReply('failed', t('card.rewind.stale', undefined, locale));
      return;
    case 'failed':
      await patchOrReply('failed', t('cmd.rewind.failed', { error: outcome.error }, locale));
      return;
  }
}

export async function handleRewindConfirmCardAction(deps: RewindConfirmActionDeps): Promise<RewindCardActionResult | undefined> {
  const { larkAppId, operatorOpenId, locale, value } = deps;
  const action = str(value?.action);
  if (action !== REWIND_CONFIRM_ACTION && action !== REWIND_CANCEL_ACTION) return undefined;

  const rootId = str(value?.root_id);
  const sessionId = str(value?.session_id);
  const index = nonNegativeInt(value?.index);
  const kind: RewindConfirmKind | undefined = value?.kind === 'recall'
    ? 'recall'
    : value?.kind === 'manual'
      ? 'manual'
      : undefined;
  const invokerOpenId = str(value?.invoker_open_id);
  const targetUuid = str(value?.target_uuid) || undefined;
  const targetOffset = nonNegativeInt(value?.target_offset);
  const turnId = str(value?.turn_id) || undefined;
  const mergedOthers = nonNegativeInt(value?.merged_others) ?? 0;
  const preview = kind === 'manual'
    ? (str(value?.preview) || t('cmd.rewind.no_text', undefined, locale))
    : undefined;
  const bytes = nonNegativeInt(value?.bytes) ?? 0;
  if (!larkAppId || !operatorOpenId || !invokerOpenId || !rootId || !sessionId
    || index === undefined || index < 1 || index > REWIND_CHECKPOINT_LIMIT || !kind) {
    return { toast: { type: 'warning', content: t('card.rewind.stale', undefined, locale) } };
  }

  const ds = resolveSession(deps.activeSessions, larkAppId, rootId, sessionId);
  if (!ds || ds.session.status !== 'active') {
    return { toast: { type: 'warning', content: t('card.rewind.stale', undefined, locale) } };
  }
  if (!deps.canOperate(larkAppId, ds.chatId, operatorOpenId)) {
    return { toast: { type: 'error', content: t('card.rewind.no_permission', undefined, locale) } };
  }
  if (invokerOpenId && invokerOpenId !== operatorOpenId) {
    return { toast: { type: 'error', content: t('card.rewind.confirm_not_invoker', undefined, locale) } };
  }

  const base: Omit<RewindConfirmCardInput, 'phase' | 'resultText'> = {
    rootId,
    sessionId,
    kind,
    index,
    ...(preview !== undefined ? { preview } : {}),
    turns: index,
    bytes,
    invokerOpenId,
    turnId,
    targetUuid,
    targetOffset,
    ...(kind === 'recall' && mergedOthers > 0 ? { mergedOthers } : {}),
  };
  const flightKey = `${larkAppId}:${sessionId}`;

  if (inFlight.has(flightKey)) {
    return { toast: { type: 'info', content: t('card.rewind.in_progress', undefined, locale) } };
  }

  if (action === REWIND_CANCEL_ACTION) {
    clearPendingRewindPreview(sessionId, {
      index,
      ...(targetUuid ? { uuid: targetUuid } : {}),
      ...(targetOffset !== undefined ? { offset: targetOffset } : {}),
    });
    return {
      card: {
        type: 'raw',
        data: JSON.parse(buildRewindConfirmCard({
          ...base,
          phase: 'cancelled',
          resultText: t('card.rewind.cancelled', undefined, locale),
        }, locale)),
      },
    };
  }

  const support = claudeRewindSupport(ds);
  if (!support.supported) {
    return { toast: { type: 'warning', content: t('cmd.rewind.unsupported_cli', { cliName: support.cliName }, locale) } };
  }
  if (isRewindSessionBusy(ds)) {
    return { toast: { type: 'warning', content: t('cmd.rewind.busy', undefined, locale) } };
  }

  // The card click consumes the preview; a later typed `/rewind n confirm`
  // must not execute the old preview (or report a misleading moved error).
  clearPendingRewindPreview(sessionId, {
    index,
    ...(targetUuid ? { uuid: targetUuid } : {}),
    ...(targetOffset !== undefined ? { offset: targetOffset } : {}),
  });
  inFlight.add(flightKey);
  const execute = deps.execute ?? runRewindConfirmation;
  return {
    card: {
      type: 'raw',
      data: JSON.parse(buildRewindConfirmCard({ ...base, phase: 'running' }, locale)),
    },
    afterAck: async () => {
      try {
        const outcome = await execute({
          activeSessions: deps.activeSessions,
          sessionId,
          expected: { index, uuid: targetUuid, offset: targetOffset },
          kind,
          dataDir: deps.dataDir,
          logTag: sessionId.substring(0, 8),
        });
        await applyOutcome(outcome, deps, base);
      } catch (err) {
        logger.warn(`[rewind-card] confirmation failed: ${err instanceof Error ? err.message : String(err)}`);
        await applyOutcome({ status: 'failed', error: err instanceof Error ? err.message : String(err) }, deps, base);
      } finally {
        inFlight.delete(flightKey);
      }
    },
  };
}
