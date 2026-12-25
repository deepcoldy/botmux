import React, { useCallback, useEffect, useState } from 'react';
import type { GuidanceView } from '../../services/private-guidance.js';
import { ModalDialog } from './modal-dialog.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { useT } from './react-hooks.js';

interface PanelProps {
  sessionId: string;
  group: string;
  close(): void;
  /** Whether this identity may publish a draft to the original group/topic. Platform co-managers may not. */
  canPublish?: boolean;
}

export function PrivateGuidancePanel({ sessionId, group, close, canPublish = true }: PanelProps): React.JSX.Element {
  const tr = useT();
  const [view, setView] = useState<GuidanceView>();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useCallback(async (op: 'inspect' | 'open' | 'ask' | 'publish', revision?: string, note?: string) => {
    setLoading(true);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/private-guidance`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...controlCsrfHeaders() },
        body: JSON.stringify({ op, revision, text: note }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || tr('privateGuidance.loadFailed'));
      setView(previous => op === 'inspect' ? result : {
        ...result, conversation: previous?.conversation, conversationError: previous?.conversationError,
      });
      if (op === 'ask') setText('');
      setError('');
    } catch (err) { setError(err instanceof Error ? err.message : tr('privateGuidance.requestFailed')); }
    finally { setLoading(false); }
  }, [sessionId, tr]);

  useEffect(() => { void request('inspect'); }, [request]);
  useEffect(() => {
    if (!view?.busy || loading || error) return;
    const timer = window.setTimeout(() => void request('open'), 1500);
    return () => window.clearTimeout(timer);
  }, [view, loading, error, request]);

  const last = view?.turns.at(-1);
  const canAsk = !!view && !loading && !view.busy && !!text.trim();
  const ask = () => { if (canAsk) void request('ask', view.revision, text); };
  return <ModalDialog open onClose={close} className="wb-private-guidance" aria-label={tr('dutySessions.title')}>
    <div className="wg-pinned"><header><div><small>{tr('dutySessions.title')}</small><h2>{group || view?.title || tr('privateGuidance.loading')}</h2></div>
      <button type="button" onClick={close} aria-label={tr('privateGuidance.closeAria')}>{tr('privateGuidance.close')}</button></header>
      {view && <section className="wg-question"><small>{tr('privateGuidance.originalQuestion')}</small><p>{view.question}</p></section>}
    </div>
    {error && <p role="alert">{error}</p>}
    {view && <>
      <details open><summary>{tr('privateGuidance.recentConversation')}</summary>
        {view.conversationError && <p role="status">{view.conversationError}</p>}
        {view.conversation?.length === 0 && <p>{tr('privateGuidance.noConversation')}</p>}
        <div className="wg-history">{view.conversation?.map((m, i) => <p key={i}><b>{m.role === 'user' ? tr('privateGuidance.role.user') : tr('privateGuidance.role.ai')}</b>{m.text}</p>)}</div>
      </details>
      <section><h3>{tr('privateGuidance.internalChat')}</h3>
        {view.turns.map(t => <div className="wg-turn" key={t.id}><p><b>{tr('privateGuidance.role.duty')}</b>{t.input}</p>{t.state === 'failed' ? <p>{tr('privateGuidance.noReply')}</p> : t.state === 'running' ? <p role="status">{tr('privateGuidance.stillProcessing')}</p> : t.answer && <p><b>{tr('privateGuidance.role.ai')}</b>{t.answer}</p>}</div>)}
        {view.error && <p role="alert">{view.error}</p>}
        <label><textarea aria-label={tr('privateGuidance.inputAria')} placeholder={tr('privateGuidance.inputPlaceholder')} value={text} maxLength={8000}
          onChange={e => setText(e.target.value)} onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
              e.preventDefault(); ask();
            }
          }} /></label>
        <div className="wg-actions"><small>{view.busy ? tr('privateGuidance.aiReplying') : tr('privateGuidance.sendHint')}</small>
          <button disabled={!canAsk} onClick={ask}>{tr('privateGuidance.sendPrivate')}</button></div>
      </section>
      {last && !last.draft && !view.busy && <button disabled={loading || !!text.trim()} onClick={() =>
        void request('ask', view.revision, tr('privateGuidance.prepareDraftPrompt'))}>{tr('privateGuidance.prepareDraft')}</button>}
      {last?.draft && <section className="wg-draft"><h3>{tr('privateGuidance.publicDraft')}</h3><p>{last.draft}</p>
        {last.published ? <strong role="status">{tr('privateGuidance.published')}</strong> :
          canPublish ?
            <button disabled={loading || view.busy || !!view.error || !!text.trim()} onClick={() => void request('publish', view.revision)}>{tr('privateGuidance.publishReply')}</button>
            : <small className="wg-publish-hint">{tr('privateGuidance.coManagerPublishHint')}</small>}
        {last.published && view.topicUrl && <a href={view.topicUrl} target="_blank" rel="noreferrer">{tr('privateGuidance.viewReply')}</a>}
      </section>}
    </>}
    <button disabled={loading} onClick={() => void request('inspect')}>{tr('privateGuidance.refresh')}</button>
  </ModalDialog>;
}
