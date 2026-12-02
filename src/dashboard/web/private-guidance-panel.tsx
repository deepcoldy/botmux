import React, { useCallback, useEffect, useState } from 'react';
import type { GuidanceView } from '../../services/private-guidance.js';
import { ModalDialog } from './modal-dialog.js';
import { controlCsrfHeaders } from './control-csrf.js';

export function PrivateGuidancePanel({ sessionId, initialTopic, close }: { sessionId: string; initialTopic?: string | null; close(): void }): React.JSX.Element {

  const [view, setView] = useState<GuidanceView>();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useCallback(async (op: string, topic?: string, revision?: string, note?: string) => {
    setLoading(true);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/private-guidance`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...controlCsrfHeaders() },
        body: JSON.stringify({ op, topic, revision, text: note }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '未能读取会话');
      setView(result);
      if (op === 'ask') setText('');
      setError('');
    } catch (err) { setError(err instanceof Error ? err.message : '请求失败'); }
    finally { setLoading(false); }
  }, [sessionId]);
  useEffect(() => { void request('open', initialTopic ?? undefined); }, [request, initialTopic]);
  useEffect(() => {
    if (!view?.busy || loading || error) return;
    const timer = window.setTimeout(() => void request('open', view.topic), 1500);
    return () => window.clearTimeout(timer);
  }, [view, loading, error, request]);
  const last = view?.turns.at(-1);
  return <ModalDialog open onClose={close} className="wb-private-guidance" aria-label="私下纠偏">
    <header><strong>私下纠偏 · {view?.title || '加载中'}</strong><button onClick={close}>关闭</button></header>
    <div>
      {error && <p role="alert">{error}</p>}
      {view && <>
        {view.topics.length > 1 && <label>原话题 <select value={view.topic} disabled={loading} onChange={e => void request('open', e.target.value)}>
          {view.topics.map(t => <option key={t}>{t}</option>)}</select></label>}
        <p><strong>原问题</strong> {view.question}</p>
        <details><summary>查看原话题对话</summary>{view.history.map((h, i) => <p key={i}>{h}</p>)}</details>
        {view.turns.map(t => <div key={t.id}><p><strong>值班同学</strong> {t.input}</p><p><strong>AI</strong> {t.answer}</p></div>)}
        {view.error && <p role="alert">{view.error}</p>}
        <label>内部补充<textarea value={text} maxLength={8000} onChange={e => setText(e.target.value)} /></label>
        <button disabled={loading || view.busy || !text.trim()} onClick={() => void request('ask', view.topic, view.revision, text)}>私下发送</button>
        {view.busy && <span role="status">AI 正在处理…</span>}
        {last && <div><p><strong>将发回原话题</strong></p><p>{last.draft}</p>
          <button disabled={loading || view.busy || !!last.published || !!view.error} onClick={() => void request('publish', view.topic, view.revision)}>
            {last.published ? '已发回原话题' : '让 AI 回原话题'}</button></div>}
      </>}
      <button disabled={loading} onClick={() => void request('open', view?.topic)}>刷新</button>
    </div>
  </ModalDialog>;
}
