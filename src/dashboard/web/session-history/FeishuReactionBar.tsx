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

function toggleReaction(
  list: readonly HistoryReaction[],
  emojiType: string,
  operator: { id: string; type: string; name?: string },
): { action: 'add' | 'remove'; next: HistoryReaction[] } {
  const existing = list.find(reaction => reaction.emojiType === emojiType);
  const own = existing?.operators?.some(item => item.id === operator.id) ?? false;
  if (!existing) {
    return { action: 'add', next: [...list, { emojiType, count: 1, operators: [operator] }] };
  }
  if (own) {
    const count = Math.max(0, existing.count - 1);
    return {
      action: 'remove',
      next: count === 0
        ? list.filter(reaction => reaction.emojiType !== emojiType)
        : list.map(reaction => reaction.emojiType === emojiType
          ? {
              ...reaction,
              count,
              operators: reaction.operators?.filter(item => item.id !== operator.id),
            }
          : reaction),
    };
  }
  return {
    action: 'add',
    next: list.map(reaction => reaction.emojiType === emojiType
      ? { ...reaction, count: reaction.count + 1, operators: [...(reaction.operators ?? []), operator] }
      : reaction),
  };
}

export function FeishuReactionBar(props: {
  reactions?: readonly HistoryReaction[];
  sessionId?: string;
  messageId?: string;
  bridge?: UserBridgeInfo | null;
  onReactionsChange?: (reactions: HistoryReaction[]) => void;
  onRefreshHistory?: () => Promise<void> | void;
}): React.JSX.Element | null {
  const canReact = Boolean(
    props.sessionId
    && props.messageId
    && props.bridge
    && userBridgeFeatureEnabled(props.bridge, 'react'),
  );
  const canRemove = props.bridge?.features?.react === true;
  const [localReactions, setLocalReactions] = useState<HistoryReaction[]>(() => [...(props.reactions ?? [])]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [pendingEmoji, setPendingEmoji] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const pendingRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    setLocalReactions([...(props.reactions ?? [])]);
  }, [props.reactions]);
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
    setLocalReactions(next);
    props.onReactionsChange?.(next);
  };

  const handleReaction = async (emojiType: string): Promise<void> => {
    if (!canReact || pendingRef.current || !props.sessionId || !props.messageId || !props.bridge) return;
    const bridge = props.bridge;
    const operator = {
      id: bridge.user?.id || `bridge:${bridge.pluginId}`,
      type: 'user',
      ...(bridge.user?.name ? { name: bridge.user.name } : {}),
    };
    const previous = localReactions;
    const alreadyOwns = previous.find(reaction => reaction.emojiType === emojiType)
      ?.operators?.some(item => item.id === operator.id) ?? false;
    // v1 only guarantees add. Removing requires the enhanced runtime feature;
    // never let a legacy plugin interpret an unknown remove operation as add.
    if (alreadyOwns && !canRemove) return;
    const { action, next } = toggleReaction(previous, emojiType, operator);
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
        applyReactions([...previous]);
        setErrorText(reactionErrorText(response.status, body));
        return;
      }
      if (Array.isArray(body.reactions)) applyReactions(body.reactions as HistoryReaction[]);
      void props.onRefreshHistory?.();
    } catch (error) {
      if (requestSeqRef.current !== seq) return;
      applyReactions([...previous]);
      setErrorText(`表情回复失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (requestSeqRef.current === seq) {
        pendingRef.current = null;
        setPendingEmoji(null);
      }
    }
  };

  const list = canReact ? localReactions : (props.reactions ?? []);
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

  const actorId = props.bridge?.user?.id || `bridge:${props.bridge?.pluginId ?? ''}`;
  const owns = (emojiType: string): boolean => Boolean(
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
