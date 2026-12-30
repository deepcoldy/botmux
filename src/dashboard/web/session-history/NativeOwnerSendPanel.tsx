import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  NativeOwnerSendConfirmResult,
  NativeOwnerSendMode,
  NativeOwnerSendPreview,
  NativeOwnerSendSessionContext,
} from '../../../core/native-owner-send.js';
import type { StewardAckResult } from '../../../core/steward/service.js';
import { copyText } from '../clipboard.js';
import { controlCsrfHeaders } from '../control-csrf.js';
import { requestJson, sendJson } from '../dashboard-api.js';
import { botDefaultsHref } from '../bot-defaults.js';
import { useT } from '../react-hooks.js';
import type { NativeOwnerDraftSource } from './native-owner-draft.js';

export interface NativeOwnerSendPanelProps {
  sessionId: string;
  appId?: string;
  draft: NativeOwnerDraftSource;
  onClose: () => void;
  onNavigateSettings?: () => void;
  onSent?: () => Promise<void> | void;
}

function errorLabel(code: string, tr: ReturnType<typeof useT>): string {
  switch (code) {
    case 'native_owner_send_disabled':
      return tr('nativeOwnerSend.err.disabled');
    case 'native_owner_send_not_enabled':
      return tr('nativeOwnerSend.err.notEnabled');
    case 'owner_not_authorized':
    case 'missing_bot_user_scope':
      return tr('nativeOwnerSend.err.notAuthorized');
    case 'app_unsupported':
      return tr('nativeOwnerSend.err.appUnsupported');
    case 'app_pending_review':
      return tr('nativeOwnerSend.err.appPendingReview');
    case 'owner_changed':
      return tr('nativeOwnerSend.err.ownerChanged');
    case 'authorization_revoked':
      return tr('nativeOwnerSend.err.revoked');
    case 'confirmation_expired':
    case 'confirmation_not_found':
    case 'confirmation_mismatch':
    case 'confirmation_repreview_required':
      return tr('nativeOwnerSend.err.confirmationStale');
    case 'send_in_progress':
      return tr('nativeOwnerSend.err.inProgress');
    case 'confirmation_capacity_exceeded':
      return tr('nativeOwnerSend.err.confirmationCapacity');
    case 'channel_switch_blocked_uncertain_operation':
      return tr('nativeOwnerSend.err.channelSwitchBlocked');
    case 'target_bot_not_in_chat':
      return tr('nativeOwnerSend.err.targetBotMissing');
    case 'self_bot_identity_unknown':
      return tr('nativeOwnerSend.err.selfBotIdentityUnknown');
    case 'platform_cross_app_bot_dispatch_unsupported':
      return tr('nativeOwnerSend.err.platformCrossAppDispatchUnsupported');
    case 'target_bot_binding_unavailable':
    case 'mention_bot_identity_mismatch':
      return tr('nativeOwnerSend.err.targetBotBindingUnavailable');
    case 'mention_bot_ambiguous':
      return tr('nativeOwnerSend.err.targetBotAmbiguous');
    case 'echo_evidence_unavailable':
    case 'provenance_unavailable':
    case 'native_owner_send_ledger_unavailable':
      return tr('nativeOwnerSend.err.storageUnavailable');
    case 'native_owner_send_ledger_full':
      return tr('nativeOwnerSend.err.ledgerFull');
    case 'dispatch_regular_group_only':
      return tr('nativeOwnerSend.err.regularGroupOnly');
    case 'private_chat_unsupported':
      return tr('nativeOwnerSend.err.privateChatUnsupported');
    case 'origin_topic_missing':
      return tr('nativeOwnerSend.err.originTopicMissing');
    case 'empty_text':
      return tr('nativeOwnerSend.err.emptyText');
    case 'text_too_large':
      return tr('nativeOwnerSend.err.textTooLarge');
    default:
      return tr('nativeOwnerSend.err.generic', { code });
  }
}

function ackSummary(ack: StewardAckResult | null, tr: ReturnType<typeof useT>): {
  tone: 'ok' | 'warn' | 'err' | 'muted';
  text: string;
} | null {
  if (!ack) return null;
  switch (ack.status) {
    case 'consumed':
      return {
        tone: 'ok',
        text: ack.stage
          ? tr('nativeOwnerSend.ack.consumedStage', { stage: ack.stage })
          : tr('nativeOwnerSend.ack.consumed'),
      };
    case 'buffered':
      return {
        tone: 'warn',
        text: ack.reason
          ? tr('nativeOwnerSend.ack.bufferedReason', { reason: ack.reason })
          : tr('nativeOwnerSend.ack.buffered'),
      };
    case 'rejected':
    case 'ignored':
      return {
        tone: 'err',
        text: ack.reason
          ? tr('nativeOwnerSend.ack.notAcceptedReason', { reason: ack.reason })
          : tr('nativeOwnerSend.ack.notAccepted'),
      };
    case 'no_local_daemon':
      return {
        tone: 'muted',
        text: tr('nativeOwnerSend.ack.noLocalDaemon'),
      };
    default:
      return {
        tone: 'warn',
        text: tr('nativeOwnerSend.ack.unconfirmed'),
      };
  }
}

export function NativeOwnerSendPanel(props: NativeOwnerSendPanelProps): React.JSX.Element {
  const tr = useT();
  const [text, setText] = useState(props.draft.text);
  const [mode, setMode] = useState<NativeOwnerSendMode>('reply_origin_topic');
  const [targetBotId, setTargetBotId] = useState('');
  const [context, setContext] = useState<NativeOwnerSendSessionContext | null>(null);
  const [loadingContext, setLoadingContext] = useState(true);
  const [contextError, setContextError] = useState<string | null>(null);

  const [preview, setPreview] = useState<NativeOwnerSendPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [uncertainPreview, setUncertainPreview] = useState<NativeOwnerSendPreview | null>(null);
  const [result, setResult] = useState<NativeOwnerSendConfirmResult | null>(null);
  const [refreshingAck, setRefreshingAck] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const confirmingRef = useRef(false);
  const contextAbortRef = useRef<AbortController | null>(null);
  const contextSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewSeqRef = useRef(0);
  const draftEpochRef = useRef(0);

  // Reset draft when a new source AI message or session is chosen.
  useEffect(() => {
    draftEpochRef.current += 1;
    previewSeqRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    confirmingRef.current = false;
    setText(props.draft.text);
    setPreview(null);
    setUncertainPreview(null);
    setResult(null);
    setErrorText(null);
    setErrorCode(null);
    setCopied(false);
    setPreviewing(false);
    setConfirming(false);
    setRefreshingAck(false);
    return () => {
      draftEpochRef.current += 1;
      previewSeqRef.current += 1;
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
    };
  }, [props.sessionId, props.draft.messageId, props.draft.text]);

  const loadContext = useCallback(async (refresh = false): Promise<void> => {
    const seq = ++contextSeqRef.current;
    contextAbortRef.current?.abort();
    const controller = new AbortController();
    contextAbortRef.current = controller;
    setLoadingContext(true);
    setContextError(null);
    setContext(prev => (prev && prev.sessionId === props.sessionId ? prev : null));
    if (refresh) {
      draftEpochRef.current += 1;
      previewSeqRef.current += 1;
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
      setPreviewing(false);
      setPreview(null);
      setUncertainPreview(null);
    }
    try {
      const url = `/api/sessions/${encodeURIComponent(props.sessionId)}/native-owner-send/context${refresh ? '?refresh=1' : ''}`;
      const body = await requestJson<{ ok?: boolean; error?: string; context?: NativeOwnerSendSessionContext }>(
        url,
        { signal: controller.signal },
      );
      if (controller.signal.aborted || seq !== contextSeqRef.current) return;
      if (body?.ok !== true || !body.context) {
        setContextError(body?.error ?? 'context_failed');
        setContext(null);
        return;
      }
      const nextCtx = body.context;
      setContext(nextCtx);
      setMode(prev => {
        const nextMode = prev === 'reply_origin_topic' && !nextCtx.capabilities.replyOriginTopic.supported && nextCtx.capabilities.dispatchGroupBot.supported
          ? 'dispatch_group_bot'
          : prev === 'dispatch_group_bot' && !nextCtx.capabilities.dispatchGroupBot.supported && nextCtx.capabilities.replyOriginTopic.supported
            ? 'reply_origin_topic'
            : prev;
        if (nextMode !== prev) {
          draftEpochRef.current += 1;
          previewSeqRef.current += 1;
          previewAbortRef.current?.abort();
          previewAbortRef.current = null;
          setPreviewing(false);
          setPreview(null);
          setUncertainPreview(null);
        }
        return nextMode;
      });
      setTargetBotId(prev => {
        const nextBotId = prev && nextCtx.targetBots.some(bot => bot.targetBotId === prev)
          ? prev
          : (nextCtx.targetBots[0]?.targetBotId ?? '');
        if (nextBotId !== prev) {
          draftEpochRef.current += 1;
          previewSeqRef.current += 1;
          previewAbortRef.current?.abort();
          previewAbortRef.current = null;
          setPreviewing(false);
          setPreview(null);
          setUncertainPreview(null);
        }
        return nextBotId;
      });
    } catch (error) {
      if (controller.signal.aborted || seq !== contextSeqRef.current) return;
      setContext(null);
      setContextError(error instanceof Error ? error.message : String(error));
    } finally {
      if (seq === contextSeqRef.current) setLoadingContext(false);
    }
  }, [props.sessionId]);

  useEffect(() => {
    void loadContext(false);
    return () => {
      contextAbortRef.current?.abort();
    };
  }, [loadContext]);

  const invalidateDraftPreview = () => {
    draftEpochRef.current += 1;
    previewSeqRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPreviewing(false);
    if (preview) setPreview(null);
    if (uncertainPreview) setUncertainPreview(null);
    if (errorText) setErrorText(null);
    if (errorCode) setErrorCode(null);
  };

  async function handleCopyDraft(): Promise<void> {
    const ok = await copyText(text);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_600);
    }
  }

  async function handlePreview(): Promise<void> {
    if (!text.trim()) {
      setErrorText(tr('nativeOwnerSend.err.emptyText'));
      return;
    }
    const epoch = draftEpochRef.current;
    const seq = ++previewSeqRef.current;
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setPreviewing(true);
    setErrorText(null);
    setErrorCode(null);
    setResult(null);
    setUncertainPreview(null);
    try {
      const selectedBot = context?.targetBots.find(bot => bot.targetBotId === targetBotId);
      const payload: Record<string, unknown> = {
        mode,
        text,
        sourceMessageId: props.draft.messageId,
      };
      if (mode === 'dispatch_group_bot') {
        if (!selectedBot) {
          setErrorText(tr('nativeOwnerSend.err.targetBotRequired'));
          return;
        }
        payload.targetBotId = selectedBot.targetBotId;
        payload.targetBotName = selectedBot.displayName;
      }
      const res = await sendJson(
        'POST',
        `/api/sessions/${encodeURIComponent(props.sessionId)}/native-owner-send/preview`,
        payload,
        controlCsrfHeaders(),
        controller.signal,
      );
      if (controller.signal.aborted || epoch !== draftEpochRef.current || seq !== previewSeqRef.current) return;
      const body = res.body as { ok?: boolean; error?: string; preview?: NativeOwnerSendPreview } | null;
      if (!res.ok || body?.ok !== true || !body.preview) {
        const code = body?.error ?? `HTTP_${res.status}`;
        setErrorCode(code);
        setErrorText(errorLabel(code, tr));
        return;
      }
      setPreview(body.preview);
    } catch (error) {
      if (controller.signal.aborted || epoch !== draftEpochRef.current || seq !== previewSeqRef.current) return;
      setErrorCode(null);
      setErrorText(error instanceof Error ? error.message : String(error));
    } finally {
      if (previewAbortRef.current === controller) previewAbortRef.current = null;
      if (epoch === draftEpochRef.current && seq === previewSeqRef.current) setPreviewing(false);
    }
  }

  async function handleConfirm(activePreview: NativeOwnerSendPreview): Promise<void> {
    if (confirmingRef.current) return;
    const epoch = draftEpochRef.current;
    confirmingRef.current = true;
    setConfirming(true);
    setErrorText(null);
    setErrorCode(null);
    try {
      const res = await sendJson(
        'POST',
        `/api/sessions/${encodeURIComponent(props.sessionId)}/native-owner-send/confirm`,
        {
          confirmationToken: activePreview.confirmationToken,
          clientRequestId: activePreview.clientRequestId,
          payloadDigest: activePreview.payloadDigest,
          bodyText: activePreview.bodyText,
        },
        controlCsrfHeaders(),
      );
      if (epoch !== draftEpochRef.current) return;
      const body = res.body as (NativeOwnerSendConfirmResult & {
        ok?: boolean;
        error?: string;
        outcomeUnknown?: boolean;
      }) | null;
      if (!res.ok || body?.ok !== true) {
        const isUncertain = (
          body?.outcomeUnknown === true
          && body?.error !== 'confirmation_repreview_required'
          && body?.error !== 'channel_switch_blocked_uncertain_operation'
        )
          || res.status === 502
          || res.status === 504;
        if (isUncertain) {
          // Clear preview so the dedicated same-request-key retry button surfaces immediately.
          setPreview(null);
          setUncertainPreview(activePreview);
          setErrorCode(body?.error ?? 'outcome_unknown');
          setErrorText(tr('nativeOwnerSend.err.outcomeUnknown'));
        } else {
          setPreview(null);
          setUncertainPreview(null);
          const code = body?.error ?? `HTTP_${res.status}`;
          setErrorCode(code);
          setErrorText(errorLabel(code, tr));
        }
        return;
      }
      setResult(body);
      setPreview(null);
      setUncertainPreview(null);
      void props.onSent?.();
    } catch {
      if (epoch !== draftEpochRef.current) return;
      // Network interruption after clicking confirm is provider-uncertain:
      // retain the exact confirmation ticket so retry reuses the same uuid.
      setPreview(null);
      setUncertainPreview(activePreview);
      setErrorText(tr('nativeOwnerSend.err.outcomeUnknown'));
    } finally {
      if (epoch === draftEpochRef.current) {
        confirmingRef.current = false;
        setConfirming(false);
      }
    }
  }

  async function handleRefreshAck(): Promise<void> {
    if (!result?.messageId || refreshingAck) return;
    const epoch = draftEpochRef.current;
    setRefreshingAck(true);
    try {
      const url = `/api/sessions/${encodeURIComponent(props.sessionId)}/native-owner-send/ack?messageId=${encodeURIComponent(result.messageId)}`;
      const body = await requestJson<{ ok?: boolean; ack?: StewardAckResult }>(url);
      if (epoch === draftEpochRef.current && body?.ok === true && body.ack) {
        setResult(prev => (prev ? { ...prev, ack: body.ack! } : prev));
      }
    } catch {
      // Keep the last known ACK state on transient refresh failure.
    } finally {
      if (epoch === draftEpochRef.current) setRefreshingAck(false);
    }
  }

  const effectiveAppId = context?.appId ?? props.appId;
  const settingsHref = effectiveAppId
    ? botDefaultsHref({ bot: effectiveAppId, tab: 'security', section: 'native-owner-send' })
    : botDefaultsHref({ tab: 'security', section: 'native-owner-send' });

  const replySupported = context?.capabilities.replyOriginTopic.supported === true;
  const dispatchSupported = context?.capabilities.dispatchGroupBot.supported === true;
  const currentModeSupported = mode === 'reply_origin_topic' ? replySupported : dispatchSupported;
  const currentModeReason = mode === 'reply_origin_topic'
    ? context?.capabilities.replyOriginTopic.reason
    : context?.capabilities.dispatchGroupBot.reason;
  const probeCanSend = context?.probe.canSend === true;
  const canRequestPreview = !loadingContext
    && !contextError
    && context?.sessionId === props.sessionId
    && !previewing
    && !confirming
    && Boolean(text.trim())
    && probeCanSend
    && currentModeSupported
    && (mode === 'reply_origin_topic' || Boolean(targetBotId));

  const ackView = result ? ackSummary(result.ack, tr) : null;

  return (
    <section
      className="nos-draft-panel"
      data-testid="native-owner-send-panel"
      data-nos-session={props.sessionId}
      aria-label={tr('nativeOwnerSend.panelTitle')}
    >
      <div className="nos-draft-head">
        <div className="nos-draft-title-group">
          <strong>{tr('nativeOwnerSend.panelTitle')}</strong>
          <span className="nos-draft-source" title={props.draft.excerpt}>
            {tr('nativeOwnerSend.sourceReplyBadge', { sender: props.draft.senderName })}
          </span>
        </div>
        <button
          type="button"
          className="nos-close-btn"
          data-action="nos-close"
          onClick={props.onClose}
        >
          {tr('nativeOwnerSend.close')}
        </button>
      </div>

      {loadingContext ? (
        <div className="nos-status-line" role="status">{tr('nativeOwnerSend.loadingContext')}</div>
      ) : contextError ? (
        <div className="nos-banner nos-banner-err" role="alert">
          <span>{errorLabel(contextError, tr)}</span>
          <button type="button" className="nos-link-btn" onClick={() => { void loadContext(true); }}>
            {tr('nativeOwnerSend.retryCheck')}
          </button>
        </div>
      ) : context ? (
        <>
          <div className="nos-target-summary" data-nos-target-summary>
            <span>
              {tr('nativeOwnerSend.groupLabel')}: <strong>{context.chatName || context.chatId || '-'}</strong>
              {context.chatId && context.chatName ? <code> ({context.chatId})</code> : null}
            </span>
            {context.rootMessageId ? (
              <span>
                {' · '}
                {tr('nativeOwnerSend.originTopicLabel')}: <code>{context.rootMessageId}</code>
              </span>
            ) : null}
          </div>

          {!probeCanSend ? (
            <div className="nos-banner nos-banner-warn" data-nos-capability-notice>
              <span>
                {context.probe.switchState === 'disabled'
                  ? tr('nativeOwnerSend.noticeSwitchDisabled')
                  : context.probe.switchState === 'unset'
                    ? tr('nativeOwnerSend.noticeSwitchUnset')
                    : context.probe.overall === 'app_unsupported'
                      ? tr('nativeOwnerSend.noticeAppUnsupported')
                      : context.probe.overall === 'app_pending_review'
                        ? tr('nativeOwnerSend.noticeAppPendingReview')
                        : tr('nativeOwnerSend.noticeNeedsAuth')}
              </span>
              <a
                href={settingsHref}
                className="nos-settings-link"
                onClick={() => props.onNavigateSettings?.()}
              >
                {tr('nativeOwnerSend.openBotSettings')}
              </a>
            </div>
          ) : null}

          <div className="nos-mode-row" role="radiogroup" aria-label={tr('nativeOwnerSend.modeGroupLabel')}>
            <label className={`nos-mode-option${mode === 'reply_origin_topic' ? ' is-active' : ''}${!replySupported ? ' is-disabled' : ''}`}>
              <input
                type="radio"
                name={`nos-mode-${props.sessionId}`}
                value="reply_origin_topic"
                checked={mode === 'reply_origin_topic'}
                disabled={!replySupported || confirming}
                onChange={() => {
                  setMode('reply_origin_topic');
                  invalidateDraftPreview();
                }}
              />
              <span>{tr('nativeOwnerSend.modeReplyTopic')}</span>
            </label>
            <label className={`nos-mode-option${mode === 'dispatch_group_bot' ? ' is-active' : ''}${!dispatchSupported ? ' is-disabled' : ''}`}>
              <input
                type="radio"
                name={`nos-mode-${props.sessionId}`}
                value="dispatch_group_bot"
                checked={mode === 'dispatch_group_bot'}
                disabled={!dispatchSupported || confirming}
                onChange={() => {
                  setMode('dispatch_group_bot');
                  invalidateDraftPreview();
                }}
              />
              <span>{tr('nativeOwnerSend.modeDispatchBot')}</span>
            </label>
          </div>

          {!currentModeSupported && currentModeReason ? (
            <div className="nos-banner nos-banner-muted" data-nos-mode-limit>
              {errorLabel(currentModeReason, tr)}
            </div>
          ) : null}

          {mode === 'dispatch_group_bot' && dispatchSupported ? (
            <div className="nos-bot-picker">
              <label htmlFor={`nos-target-bot-${props.sessionId}`}>
                {tr('nativeOwnerSend.targetBotLabel')}
              </label>
              <select
                id={`nos-target-bot-${props.sessionId}`}
                data-input="nos-target-bot"
                value={targetBotId}
                disabled={confirming}
                onChange={event => {
                  setTargetBotId(event.currentTarget.value);
                  invalidateDraftPreview();
                }}
              >
                {context.targetBots.map(bot => (
                  <option key={bot.targetBotId} value={bot.targetBotId}>
                    {bot.displayName} ({bot.targetBotId})
                    {bot.sameMachineAckSupported ? ` · ${tr('nativeOwnerSend.ackSupportedTag')}` : ''}
                  </option>
                ))}
              </select>
              <small className="nos-hint">
                {tr('nativeOwnerSend.dispatchTopLevelHint')}
              </small>
            </div>
          ) : null}
        </>
      ) : null}

      <div className="nos-editor-wrap">
        <textarea
          className="nos-draft-textarea"
          data-input="nos-draft-text"
          rows={4}
          value={text}
          disabled={confirming}
          aria-label={tr('nativeOwnerSend.draftTextareaLabel')}
          onChange={event => {
            setText(event.currentTarget.value);
            invalidateDraftPreview();
          }}
        />
        <small className="nos-hint">{tr('nativeOwnerSend.visibleBodyOnlyHint')}</small>
      </div>

      {errorText ? (
        <div className="nos-banner nos-banner-err" role="alert" data-nos-error data-nos-error-code={errorCode ?? undefined}>
          <span>{errorText}</span>
          {errorCode === 'platform_cross_app_bot_dispatch_unsupported' ? (
            <a
              href={settingsHref}
              className="nos-settings-link"
              data-action="nos-open-settings-from-error"
              onClick={() => props.onNavigateSettings?.()}
            >
              {tr('nativeOwnerSend.openBotSettings')}
            </a>
          ) : null}
        </div>
      ) : null}

      {preview ? (
        <div className="nos-preview-card" data-testid="native-owner-send-preview">
          <div className="nos-preview-title">{tr('nativeOwnerSend.previewTitle')}</div>
          <dl className="nos-preview-meta">
            <div>
              <dt>{tr('nativeOwnerSend.previewSender')}</dt>
              <dd data-nos-preview-sender>
                {preview.sender.name ? `${preview.sender.name} (${preview.sender.openId})` : preview.sender.openId}
                {' · '}
                {preview.channel === 'platform'
                  ? tr('nativeOwnerSend.channelPlatform')
                  : tr('nativeOwnerSend.channelPrivateBot')}
              </dd>
            </div>
            <div>
              <dt>{tr('nativeOwnerSend.previewTarget')}</dt>
              <dd data-nos-preview-target>
                {preview.target.chatName || preview.target.chatId}
                {' · '}
                {preview.target.deliveryScope === 'thread'
                  ? tr('nativeOwnerSend.previewScopeThread', { root: preview.target.originRootMessageId ?? '-' })
                  : preview.target.originRootMessageId
                    ? tr('nativeOwnerSend.previewScopeTopWithOrigin', { root: preview.target.originRootMessageId })
                    : tr('nativeOwnerSend.previewScopeTop')}
              </dd>
            </div>
            <div>
              <dt>{tr('nativeOwnerSend.previewMention')}</dt>
              <dd data-nos-preview-mention>
                {preview.target.targetBot ? (
                  <>
                    {preview.explicitMentionText ?? `@${preview.target.targetBot.displayName}`}
                    {' '}
                    <code>({preview.target.targetBot.targetBotId})</code>
                    {preview.target.targetBot.localBotAppId ? (
                      <>
                        {' · '}
                        <code>{preview.target.targetBot.localBotAppId}</code>
                      </>
                    ) : null}
                  </>
                ) : (preview.explicitMentionText ?? tr('nativeOwnerSend.previewMentionNone'))}
              </dd>
            </div>
          </dl>
          <pre className="nos-preview-body" data-nos-preview-body>{preview.bodyText}</pre>
          <div className="nos-preview-actions">
            <button
              type="button"
              className="bd-btn bd-btn-primary"
              data-action="nos-confirm-send"
              disabled={confirming}
              onClick={() => { void handleConfirm(preview); }}
            >
              {confirming ? tr('nativeOwnerSend.sending') : tr('nativeOwnerSend.confirmSendBtn')}
            </button>
            <button
              type="button"
              className="bd-btn"
              data-action="nos-back-edit"
              disabled={confirming}
              onClick={() => setPreview(null)}
            >
              {tr('nativeOwnerSend.backToEdit')}
            </button>
            <button
              type="button"
              className="bd-btn"
              data-action="nos-cancel-preview"
              disabled={confirming}
              onClick={props.onClose}
            >
              {tr('nativeOwnerSend.cancel')}
            </button>
          </div>
        </div>
      ) : null}

      {uncertainPreview && !preview ? (
        <div className="nos-preview-actions" data-nos-uncertain-retry>
          <button
            type="button"
            className="bd-btn bd-btn-primary"
            data-action="nos-retry-same-request"
            disabled={confirming}
            onClick={() => { void handleConfirm(uncertainPreview); }}
          >
            {confirming ? tr('nativeOwnerSend.sending') : tr('nativeOwnerSend.retrySameRequestBtn')}
          </button>
        </div>
      ) : null}

      {result ? (
        <div className="nos-result-card" role="status" data-testid="native-owner-send-result">
          <div className="nos-result-main">
            <strong>
              {result.mode === 'dispatch_group_bot'
                ? tr('nativeOwnerSend.sentDispatchHeadline', { bot: result.targetBot?.displayName ?? '' })
                : tr('nativeOwnerSend.sentTopicHeadline')}
              {result.mode === 'dispatch_group_bot' && result.targetBot?.targetBotId ? (
                <>
                  {' '}
                  <code>({result.targetBot.targetBotId})</code>
                </>
              ) : null}
            </strong>
            <span className="nos-result-id">
              {tr('nativeOwnerSend.feishuMessageIdLabel')}: <code>{result.messageId}</code>
              {result.replayed ? ` (${tr('nativeOwnerSend.replayedTag')})` : ''}
            </span>
          </div>
          {ackView ? (
            <div className={`nos-ack-line nos-ack-${ackView.tone}`} data-nos-ack-status={result.ack?.status}>
              <span>{ackView.text}</span>
              {result.ack && result.ack.status !== 'consumed' && result.ack.status !== 'no_local_daemon' ? (
                <button
                  type="button"
                  className="nos-link-btn"
                  data-action="nos-refresh-ack"
                  disabled={refreshingAck}
                  onClick={() => { void handleRefreshAck(); }}
                >
                  {refreshingAck ? tr('nativeOwnerSend.refreshingAck') : tr('nativeOwnerSend.refreshAckBtn')}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="nos-footer-actions">
        <button
          type="button"
          className="bd-btn"
          data-action="nos-copy-draft"
          onClick={() => { void handleCopyDraft(); }}
        >
          {copied ? tr('nativeOwnerSend.copiedDraft') : tr('nativeOwnerSend.copyDraft')}
        </button>
        {!preview && !uncertainPreview ? (
          <button
            type="button"
            className="bd-btn bd-btn-primary"
            data-action="nos-preview-send"
            disabled={!canRequestPreview}
            onClick={() => { void handlePreview(); }}
          >
            {previewing ? tr('nativeOwnerSend.previewing') : tr('nativeOwnerSend.previewBtn')}
          </button>
        ) : null}
      </div>
    </section>
  );
}
