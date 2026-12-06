import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { controlCsrfHeaders } from '../control-csrf.js';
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

function reactionErrorText(status: number, body: Record<string, any>): string {
  const detail = typeof body?.message === 'string' && body.message.trim()
    ? body.message.trim()
    : typeof body?.error === 'string' && body.error.trim()
      ? body.error.trim()
      : typeof body?.code === 'string' && body.code.trim()
        ? body.code.trim()
        : `HTTP ${status}`;
  return `表情回复失败：${detail}`;
}

interface ReactionOperator {
  id: string;
  type: string;
  name?: string;
}

function reactionOperatorOpenId(bridge: UserBridgeInfo | null | undefined): string | null {
  const id = bridge?.user?.id;
  // History reactions are fetched with user_id_type=open_id. A generic plugin
  // user id (or a synthetic fallback) is not evidence of reaction ownership.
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

export function FeishuReactionBar(props: {
  reactions?: readonly HistoryReaction[];
  sessionId?: string;
  messageId?: string;
  bridge?: UserBridgeInfo | null;
  onReactionsChange?: (reactions: HistoryReaction[]) => void;
  onRefreshHistory?: () => Promise<void> | void;
}): React.JSX.Element | null {
  const enhancedReact = props.bridge?.features?.react === true;
  const operatorOpenId = reactionOperatorOpenId(props.bridge);
  const canReact = Boolean(
    props.sessionId
    && props.messageId
    && props.bridge
    && userBridgeFeatureEnabled(props.bridge, 'react')
    // Enhanced react is a toggle: without a same-namespace open_id, choosing
    // add versus remove would be a guess. Keep the list read-only instead.
    && (!enhancedReact || operatorOpenId !== null)
  );
  const canRemove = enhancedReact && operatorOpenId !== null;
  const [localReactions, setLocalReactions] = useState<HistoryReaction[]>(() => [...(props.reactions ?? [])]);
  const localReactionsRef = useRef<HistoryReaction[]>(localReactions);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [pendingEmoji, setPendingEmoji] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const pendingRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    // /history and /history/reactions are separate requests. Undefined means
    // "not hydrated yet", not an authoritative empty list; preserve the
    // current/optimistic state until an actual reactions array arrives.
    if (props.reactions === undefined) return;
    const next = [...props.reactions];
    localReactionsRef.current = next;
    setLocalReactions(next);
  }, [props.reactions]);
  useEffect(() => {
    // React may reuse this component instance for another message. Only that
    // identity transition resets the list; a same-message refresh must not.
    const next = [...(props.reactions ?? [])];
    localReactionsRef.current = next;
    setLocalReactions(next);
  }, [props.sessionId, props.messageId]);
  useEffect(() => {
    requestSeqRef.current += 1;
    pendingRef.current = null;
    setPendingEmoji(null);
    setPaletteOpen(false);
    setErrorText(null);
  }, [props.sessionId, props.messageId, props.bridge?.pluginId]);
  useEffect(() => () => {
    requestSeqRef.current += 1;
  }, []);

  const applyReactions = (next: HistoryReaction[]): void => {
    localReactionsRef.current = next;
    setLocalReactions(next);
    props.onReactionsChange?.(next);
  };

  const handleReaction = async (emojiType: string): Promise<void> => {
    if (!canReact || pendingRef.current || !props.sessionId || !props.messageId || !props.bridge) return;
    const bridge = props.bridge;
    const trustedOperatorId = reactionOperatorOpenId(bridge);
    if (enhancedReact && !trustedOperatorId) return;
    const operator = {
      // The synthetic id is only a token for reconciling a legacy add's local
      // optimistic delta. It is never used to infer remote ownership.
      id: trustedOperatorId ?? `bridge:${bridge.pluginId}`,
      type: 'user',
      ...(bridge.user?.name ? { name: bridge.user.name } : {}),
    };
    const previous = localReactionsRef.current;
    const alreadyOwns = trustedOperatorId !== null && (
      previous.find(reaction => reaction.emojiType === emojiType)
        ?.operators?.some(item => item.id === trustedOperatorId) ?? false
    );
    // v1 only guarantees add. Removing requires the enhanced runtime feature;
    // never let a legacy plugin interpret an unknown remove operation as add.
    if (alreadyOwns && !canRemove) return;
    const action: 'add' | 'remove' = alreadyOwns ? 'remove' : 'add';
    const restoreOperatorIndex = action === 'remove'
      ? previous.find(reaction => reaction.emojiType === emojiType)
        ?.operators?.findIndex(item => item.id === operator.id)
      : undefined;
    const previousOperator = action === 'remove'
      ? previous.find(reaction => reaction.emojiType === emojiType)
        ?.operators?.find(item => item.id === operator.id)
      : undefined;
    const next = applyReactionAction(previous, emojiType, operator, action);
    const rollback = (): void => {
      const latest = localReactionsRef.current;
      applyReactions(applyReactionAction(
        latest,
        emojiType,
        previousOperator ?? operator,
        action === 'add' ? 'remove' : 'add',
        restoreOperatorIndex !== undefined && restoreOperatorIndex >= 0 ? restoreOperatorIndex : undefined,
      ));
    };
    const seq = ++requestSeqRef.current;
    pendingRef.current = emojiType;
    setPendingEmoji(emojiType);
    setErrorText(null);
    applyReactions(next);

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
        rollback();
        setErrorText(reactionErrorText(response.status, body));
        return;
      }
      if (Array.isArray(body.reactions)) applyReactions(body.reactions as HistoryReaction[]);
      void props.onRefreshHistory?.();
    } catch (error) {
      if (requestSeqRef.current !== seq) return;
      rollback();
      setErrorText(`表情回复失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (requestSeqRef.current === seq) {
        pendingRef.current = null;
        setPendingEmoji(null);
      }
    }
  };

  const list = localReactions;
  if (!canReact) {
    if (!list || list.length === 0) return null;
    return (
      <div className="fh-reactions" role="list" aria-label="Reactions">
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
  const owns = (emojiType: string): boolean => actorId !== null && Boolean(
    list.find(reaction => reaction.emojiType === emojiType)?.operators?.some(item => item.id === actorId),
  );
  const renderButton = (emojiType: string, count?: number): React.JSX.Element => {
    const own = owns(emojiType);
    const removeUnsupported = own && !canRemove;
    return (
      <button
        key={emojiType}
        type="button"
        className={`fh-reaction-pill${own ? ' is-own' : ''}`}
        aria-label={removeUnsupported
          ? `已添加 ${emojiType} 表情回复，当前桥接不支持取消${count !== undefined ? `，当前 ${count} 次` : ''}`
          : `${own ? '移除' : '添加'} ${emojiType} 表情回复${count !== undefined ? `，当前 ${count} 次` : ''}`}
        aria-pressed={own}
        disabled={pendingEmoji !== null || removeUnsupported}
        title={removeUnsupported ? `${emojiType}：当前桥接不支持取消` : `${emojiType}${count !== undefined ? ` × ${count}` : ''}`}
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
        <div className="fh-reactions" role="group" aria-label="Reactions">
          {list.map(reaction => renderButton(reaction.emojiType, reaction.count))}
        </div>
      ) : null}
      <div className="fh-reaction-picker">
        <button
          type="button"
          className="fh-reaction-tool"
          aria-label="添加表情回复"
          aria-expanded={paletteOpen}
          disabled={pendingEmoji !== null}
          onClick={() => setPaletteOpen(open => !open)}
        >
          <span aria-hidden="true">☺</span>
        </button>
        {paletteOpen ? (
          <div className="fh-reaction-palette" role="group" aria-label="常用表情">
            {COMMON_HISTORY_EMOJIS.map(emojiType => renderButton(emojiType))}
          </div>
        ) : null}
      </div>
      {errorText ? <div className="fh-reaction-error" role="alert">{errorText}</div> : null}
    </div>
  );
}
