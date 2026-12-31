import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { controlCsrfHeaders } from '../control-csrf.js';
import { useT } from '../react-hooks.js';
import { t } from '../ui.js';
import {
  emojiGlyphForType,
  userBridgeFeatureEnabled,
  type HistoryReaction,
  type UserBridgeInfo,
} from './types.js';

export const COMMON_HISTORY_EMOJIS = [
  'THUMBSUP',
  'DONE',
  'OK',
  'JIAYI',
  'HEART',
  'APPLAUSE',
  'SMILE',
  'LAUGH',
  'THANKS',
  'MUSCLE',
] as const;

const INVALID_REACTION_ERROR_CODES = new Set([
  'invalid_emoji_type',
  '231001',
  'lark_231001',
]);

export function isInvalidReactionErrorBody(body: Record<string, any> | null | undefined): boolean {
  if (!body || typeof body !== 'object') return false;
  if (body.larkCode === 231001 || body.code === 231001) return true;
  for (const field of [body.code, body.error]) {
    if (typeof field === 'string' && INVALID_REACTION_ERROR_CODES.has(field.trim().toLowerCase())) {
      return true;
    }
  }
  const message = typeof body.message === 'string' ? body.message : '';
  return /\bcode\s*[:=]\s*231001\b/i.test(message) || /\breaction\s+type\s+is\s+invalid\b/i.test(message);
}

export function reactionErrorText(status: number, body: Record<string, any>, tr: typeof t = t): string {
  if (isInvalidReactionErrorBody(body)) {
    return tr('bridge.reaction.invalidType');
  }
  const detail = typeof body?.message === 'string' && body.message.trim()
    ? body.message.trim()
    : typeof body?.error === 'string' && body.error.trim()
      ? body.error.trim()
      : typeof body?.code === 'string' && body.code.trim()
        ? body.code.trim()
        : `HTTP ${status}`;
  return tr('bridge.reaction.failed', { detail });
}

interface ReactionOperator {
  id: string;
  type: string;
  name?: string;
}

function reactionOperatorOpenId(bridge: UserBridgeInfo | null | undefined): string | null {
  const id = bridge?.user?.id;
  // History reaction operators are `ou_` open_ids scoped to the Dashboard's
  // Lark Bot App. Only an `ou_`-shaped bridge id is directly comparable; the
  // generic user-side bridge may report a numeric userId in another namespace.
  return id && /^ou_[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

function applyReactionAction(
  list: readonly HistoryReaction[],
  emojiType: string,
  operator: ReactionOperator,
  action: 'add' | 'remove',
  restoreOperatorIndex?: number,
): HistoryReaction[] {
  const existing = list.find(reaction => reaction.emojiType === emojiType);
  const own = existing?.operators?.some(item => item.id === operator.id) ?? false;
  if (action === 'add') {
    if (!existing) {
      return [...list, { emojiType, count: 1, operators: [operator] }];
    }
    if (own) return [...list];
    const operators = [...(existing.operators ?? [])];
    const insertAt = restoreOperatorIndex === undefined
      ? operators.length
      : Math.max(0, Math.min(restoreOperatorIndex, operators.length));
    operators.splice(insertAt, 0, operator);
    return list.map(reaction => reaction.emojiType === emojiType
      ? { ...reaction, count: reaction.count + 1, operators }
      : reaction);
  }
  if (!existing || !own) return [...list];
  const count = Math.max(0, existing.count - 1);
  return count === 0
    ? list.filter(reaction => reaction.emojiType !== emojiType)
    : list.map(reaction => reaction.emojiType === emojiType
      ? {
          ...reaction,
          count,
          operators: reaction.operators?.filter(item => item.id !== operator.id),
        }
      : reaction);
}

/**
 * Count-based optimistic patch for identity namespaces where the local
 * synthetic operator cannot be matched against authoritative operators after
 * hydration (e.g. the generic bridge reports a numeric userId while history
 * operators are bot-app-scoped ou_ ids). The count is adjusted directly and
 * never depends on a specific operator id surviving a refresh.
 */
function applyCountDelta(
  list: readonly HistoryReaction[],
  emojiType: string,
  delta: 1 | -1,
  localOperator?: ReactionOperator,
): HistoryReaction[] {
  const existing = list.find(reaction => reaction.emojiType === emojiType);
  if (delta === 1) {
    if (!existing) {
      return [...list, { emojiType, count: 1, operators: localOperator ? [localOperator] : [] }];
    }
    const operators = [...(existing.operators ?? [])];
    if (localOperator && !operators.some(item => item.id === localOperator.id)) {
      operators.push(localOperator);
    }
    return list.map(reaction => reaction.emojiType === emojiType
      ? { ...reaction, count: reaction.count + 1, operators }
      : reaction);
  }
  if (!existing) return [...list];
  const count = Math.max(0, existing.count - 1);
  if (count === 0) return list.filter(reaction => reaction.emojiType !== emojiType);
  const operators = [...(existing.operators ?? [])];
  const localIdx = localOperator ? operators.findIndex(item => item.id === localOperator.id) : -1;
  if (localIdx >= 0) operators.splice(localIdx, 1);
  else if (operators.length > count) operators.pop();
  return list.map(reaction => reaction.emojiType === emojiType
    ? { ...reaction, count, operators }
    : reaction);
}

/**
 * A single optimistic mutation. Pending patches render on top of the latest
 * authoritative list and are simply discarded on failure. Once accepted, the
 * exact server-confirmed view is held and further mutations stay locked until
 * a hydration snapshot confirms the operation (see acceptedSnapshotCovers).
 */
interface OverlayBase {
  emojiType: string;
  action: 'add' | 'remove';
  operator: ReactionOperator;
  mode: 'operator' | 'count';
  /** Count in the authoritative list immediately before this operation started. */
  baseCount: number;
}

interface PendingOverlay extends OverlayBase {
  phase: 'pending';
}

interface AcceptedOverlay extends OverlayBase {
  phase: 'accepted';
  /** Exact view confirmed by the server, retained while stale snapshots arrive. */
  acceptedView: HistoryReaction[];
}

type ReactionOverlay = PendingOverlay | AcceptedOverlay;

function applyOverlayPatch(base: readonly HistoryReaction[], overlay: PendingOverlay): HistoryReaction[] {
  if (overlay.mode === 'count') {
    return applyCountDelta(base, overlay.emojiType, overlay.action === 'add' ? 1 : -1, overlay.operator);
  }
  return applyReactionAction(base, overlay.emojiType, overlay.operator, overlay.action);
}

function reactionCount(list: readonly HistoryReaction[], emojiType: string): number {
  return list.find(reaction => reaction.emojiType === emojiType)?.count ?? 0;
}

function hasPartialOperators(reaction: HistoryReaction | undefined): boolean {
  return !!reaction && (reaction.operators?.length ?? 0) < reaction.count;
}

function acceptedSnapshotCovers(
  authoritative: readonly HistoryReaction[],
  overlay: AcceptedOverlay,
  source: 'at-acceptance' | 'refresh',
): boolean {
  const reaction = authoritative.find(item => item.emojiType === overlay.emojiType);
  // A peer can remove the same emoji while we add it, leaving the count
  // unchanged. Our exact open_id confirms the add even then. Never match a
  // synthetic bridge id or infer removal from a partial list of operators.
  if (overlay.action === 'add' && overlay.operator.id.startsWith('ou_')
    && reaction?.operators?.some(item => item.type === 'user' && item.id === overlay.operator.id)) {
    return true;
  }
  // The snapshot already on screen at POST success may include a peer's
  // concurrent add. Only an exact match can confirm our add that early.
  const count = reaction?.count ?? 0;
  if (overlay.action === 'remove') return count <= Math.max(0, overlay.baseCount - 1);
  if (source === 'at-acceptance') return false;
  // Even a new array may repeat a peer-only snapshot. When ids are comparable
  // and the list is complete, the match above is the only valid confirmation.
  if (overlay.operator.id.startsWith('ou_') && !hasPartialOperators(reaction)) return false;
  return count >= overlay.baseCount + 1;
}

export function FeishuReactionBar(props: {
  reactions?: readonly HistoryReaction[];
  sessionId?: string;
  messageId?: string;
  bridge?: UserBridgeInfo | null;
  onReactionsChange?: (reactions: HistoryReaction[]) => void;
  onRefreshHistory?: () => Promise<void> | void;
}): React.JSX.Element | null {
  const tr = useT();
  const enhancedReact = props.bridge?.features?.react === true;
  // Remove is a v0.2 wire capability gated by the plugin's features.react;
  // the client offers the toggle whenever the enhanced feature is advertised.
  const removeSupported = enhancedReact;
  const canReact = Boolean(
    props.sessionId
    && props.messageId
    && props.bridge
    && userBridgeFeatureEnabled(props.bridge, 'react'),
  );
  // Authoritative reactions come from props (server hydration / parent store).
  // undefined means "not hydrated yet" and must not replace a known list.
  const [authoritative, setAuthoritative] = useState<HistoryReaction[]>(() => [...(props.reactions ?? [])]);
  const authoritativeRef = useRef<HistoryReaction[]>(authoritative);
  const [overlay, setOverlay] = useState<ReactionOverlay | null>(null);
  const overlayRef = useRef<ReactionOverlay | null>(null);
  const updateOverlay = (next: ReactionOverlay | null): void => {
    overlayRef.current = next;
    setOverlay(next);
  };
  // A successful POST establishes our own add even when the bridge reports
  // a numeric id or the list of operators is truncated.
  const [selfAddedEmojis, setSelfAddedEmojis] = useState<ReadonlySet<string>>(() => new Set());
  const trackedOwn = (emojiType: string, reaction: HistoryReaction | undefined): boolean =>
    enhancedReact && selfAddedEmojis.has(emojiType)
      && (reactionOperatorOpenId(props.bridge) === null || hasPartialOperators(reaction));
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [pendingEmoji, setPendingEmoji] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const pendingRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    // /history and /history/reactions are separate requests. Undefined means
    // "not hydrated yet", not an authoritative empty list; preserve the
    // current authoritative state until an actual reactions array arrives.
    if (props.reactions === undefined) return;
    const next = [...props.reactions];
    authoritativeRef.current = next;
    setAuthoritative(next);
    // A still-pending overlay survives hydration and is re-applied on top of
    // the newest authoritative list. An accepted overlay is cleared only by a
    // snapshot that covers the accepted action. A stale snapshot keeps
    // the exact server-accepted view and leaves the controls temporarily locked.
    const currentOverlay = overlayRef.current;
    if (currentOverlay?.phase === 'accepted' && acceptedSnapshotCovers(next, currentOverlay, 'refresh')) {
      updateOverlay(null);
    }
    // NOTE: selfAddedEmojis is intentionally not pruned from a single hydrated
    // array. A refresh right after our add can still return a stale empty /
    // partial snapshot due to IM read-after-write lag; markers clear on
    // successful self-remove or session/message/plugin identity change.
  }, [props.reactions]);
  useEffect(() => {
    // React may reuse this component instance for another message. Only that
    // identity transition resets the authoritative list and any overlay.
    const next = [...(props.reactions ?? [])];
    authoritativeRef.current = next;
    setAuthoritative(next);
    updateOverlay(null);
  }, [props.sessionId, props.messageId]);
  useEffect(() => {
    requestSeqRef.current += 1;
    pendingRef.current = null;
    setPendingEmoji(null);
    setPaletteOpen(false);
    setErrorText(null);
    setSelfAddedEmojis(new Set());
    updateOverlay(null);
  }, [props.sessionId, props.messageId, props.bridge?.pluginId, props.bridge?.user?.id]);
  useEffect(() => () => {
    requestSeqRef.current += 1;
  }, []);

  const handleReaction = async (emojiType: string): Promise<void> => {
    if (!canReact || pendingRef.current || overlayRef.current || !props.sessionId || !props.messageId || !props.bridge) return;
    const bridge = props.bridge;
    const trustedOuId = reactionOperatorOpenId(bridge);
    const operator = {
      // With a non-ou bridge identity this synthetic id only labels the local
      // overlay operator bookkeeping; it is never used to infer remote ownership.
      id: trustedOuId ?? `bridge:${bridge.pluginId}`,
      type: 'user',
      ...(bridge.user?.name ? { name: bridge.user.name } : {}),
    };
    const base = authoritativeRef.current;
    const targetReaction = base.find(reaction => reaction.emojiType === emojiType);
    // Trusted namespace: history operators are bot-app ou_ ids and the bridge
    // reported the same shape, so ownership matches exactly.
    const historicalOwns = trustedOuId !== null
      && (targetReaction?.operators?.some(item => item.id === trustedOuId) ?? false);
    const selfTrackedRemove = !historicalOwns && trackedOwn(emojiType, targetReaction);
    // Legacy v1 plugins only guarantee add; an ou_-matched own capsule must not
    // send remove because the gateway rejects remove without features.react.
    if (historicalOwns && !enhancedReact) return;
    const action: 'add' | 'remove' = (historicalOwns && enhancedReact) || selfTrackedRemove
      ? 'remove'
      : 'add';
    // A local-only removal has no matching operator in the hydrated list.
    const mode: PendingOverlay['mode'] = selfTrackedRemove || (enhancedReact && trustedOuId === null) ? 'count' : 'operator';
    const pendingOverlay: PendingOverlay = {
      emojiType,
      action,
      operator,
      mode,
      baseCount: reactionCount(base, emojiType),
      phase: 'pending',
    };
    const seq = ++requestSeqRef.current;
    pendingRef.current = emojiType;
    setPendingEmoji(emojiType);
    setErrorText(null);
    updateOverlay(pendingOverlay);

    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(props.sessionId)}/react-as-user`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...controlCsrfHeaders() },
        body: JSON.stringify({
          messageId: props.messageId,
          emojiType,
          action,
          bridgePluginId: bridge.pluginId,
        }),
      });
      const body = await response.json().catch(() => ({})) as Record<string, any>;
      if (requestSeqRef.current !== seq) return;
      if (!response.ok || body?.ok === false) {
        // Discard the overlay: the rendered list settles to the latest
        // authoritative list (which hydration may have updated mid-request).
        updateOverlay(null);
        setErrorText(reactionErrorText(response.status, body, tr));
        return;
      }
      if (Array.isArray(body.reactions)) {
        const next = [...body.reactions];
        authoritativeRef.current = next;
        setAuthoritative(next);
        updateOverlay(null);
      } else {
        // Preserve the exact accepted view while stale snapshots arrive. No
        // further mutation starts until history confirms this operation.
        const accepted: AcceptedOverlay = {
          ...pendingOverlay,
          phase: 'accepted',
          acceptedView: applyOverlayPatch(authoritativeRef.current, pendingOverlay),
        };
        updateOverlay(acceptedSnapshotCovers(authoritativeRef.current, accepted, 'at-acceptance') ? null : accepted);
      }
      if (enhancedReact) {
        setSelfAddedEmojis(prev => {
          const next = new Set(prev);
          if (action === 'add') next.add(emojiType);
          else next.delete(emojiType);
          return next;
        });
      }
      void props.onRefreshHistory?.();
    } catch (error) {
      if (requestSeqRef.current !== seq) return;
      updateOverlay(null);
      setErrorText(tr('bridge.reaction.failed', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      if (requestSeqRef.current === seq) {
        pendingRef.current = null;
        setPendingEmoji(null);
      }
    }
  };

  const list = overlay
    ? overlay.phase === 'accepted'
      ? overlay.acceptedView
      : applyOverlayPatch(authoritative, overlay)
    : authoritative;
  const awaitingAcceptedHydration = overlay?.phase === 'accepted';
  if (!canReact) {
    if (!list || list.length === 0) return null;
    return (
      <div className="fh-reactions" role="list" aria-label={tr('bridge.reaction.listAria')}>
        {list.map(reaction => {
          const glyph = emojiGlyphForType(reaction.emojiType);
          const tooltip = reaction.operators?.length
            ? `${reaction.emojiType} (${reaction.count})`
            : `${reaction.emojiType} × ${reaction.count}`;
          return (
            <span key={reaction.emojiType} role="listitem" className="fh-reaction-pill" title={tooltip}>
              <span className="fh-reaction-emoji" aria-hidden="true">{glyph}</span>
              <span className="fh-reaction-count">{reaction.count}</span>
            </span>
          );
        })}
      </div>
    );
  }

  const actorId = reactionOperatorOpenId(props.bridge);
  const owns = (emojiType: string): boolean => {
    const reaction = list.find(item => item.emojiType === emojiType);
    return trackedOwn(emojiType, reaction)
      || (actorId !== null && !!reaction?.operators?.some(item => item.id === actorId));
  };
  const renderButton = (emojiType: string, count?: number): React.JSX.Element => {
    const own = owns(emojiType);
    const removeUnsupported = own && !removeSupported;
    const ariaLabel = removeUnsupported
      ? (count !== undefined
        ? tr('bridge.reaction.addedNoRemoveCountAria', { emoji: emojiType, count })
        : tr('bridge.reaction.addedNoRemoveAria', { emoji: emojiType }))
      : own
        ? (count !== undefined
          ? tr('bridge.reaction.removeCountAria', { emoji: emojiType, count })
          : tr('bridge.reaction.removeAria', { emoji: emojiType }))
        : (count !== undefined
          ? tr('bridge.reaction.addCountAria', { emoji: emojiType, count })
          : tr('bridge.reaction.addAria', { emoji: emojiType }));
    return (
      <button
        key={emojiType}
        type="button"
        className={`fh-reaction-pill${own ? ' is-own' : ''}`}
        aria-label={ariaLabel}
        aria-pressed={own}
        disabled={pendingEmoji !== null || awaitingAcceptedHydration || removeUnsupported}
        title={removeUnsupported ? tr('bridge.reaction.removeUnsupportedTitle', { emoji: emojiType }) : `${emojiType}${count !== undefined ? ` × ${count}` : ''}`}
        onClick={() => void handleReaction(emojiType)}
      >
        <span className="fh-reaction-emoji" aria-hidden="true">{emojiGlyphForType(emojiType)}</span>
        {count !== undefined ? <span className="fh-reaction-count">{count}</span> : null}
      </button>
    );
  };

  return (
    <div
      className="fh-reaction-controls"
      onKeyDown={event => {
        if (event.key === 'Escape' && paletteOpen) {
          event.preventDefault();
          event.stopPropagation();
          setPaletteOpen(false);
        }
      }}
    >
      {list.length > 0 ? (
        <div className="fh-reactions" role="group" aria-label={tr('bridge.reaction.listAria')}>
          {list.map(reaction => renderButton(reaction.emojiType, reaction.count))}
        </div>
      ) : null}
      <div className="fh-reaction-picker">
        <button
          type="button"
          className="fh-reaction-tool"
          aria-label={tr('bridge.reaction.pickerAria')}
          aria-expanded={paletteOpen}
          disabled={pendingEmoji !== null || awaitingAcceptedHydration}
          onClick={() => setPaletteOpen(open => !open)}
        >
          <span aria-hidden="true">☺</span>
        </button>
        {paletteOpen ? (
          <div className="fh-reaction-palette" role="group" aria-label={tr('bridge.reaction.paletteAria')}>
            {COMMON_HISTORY_EMOJIS.map(emojiType => renderButton(emojiType))}
          </div>
        ) : null}
      </div>
      {errorText ? <div className="fh-reaction-error" role="alert">{errorText}</div> : null}
    </div>
  );
}
