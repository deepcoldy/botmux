import React, { useCallback, useEffect, useState } from 'react';
import type { GuidanceView } from '../../services/private-guidance.js';
import { ModalDialog } from './modal-dialog.js';
import { controlCsrfHeaders } from './control-csrf.js';

interface PanelProps {
  sessionId: string;
  group: string;
  close(): void;
  /** Whether this identity may publish a draft to the original group/topic. Platform co-managers may not. */
  canPublish?: boolean;
}

export function PrivateGuidancePanel({ sessionId, group, close, canPublish = true }: PanelProps): React.JSX.Element {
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
      if (!response.ok) throw new Error(result.error || '未能读取会话');
      setView(previous => op === 'inspect' ? result : {
        ...result, conversation: previous?.conversation, conversationError: previous?.conversationError,
      });
      if (op === 'ask') setText('');
      setError('');
    } catch (err) { setError(err instanceof Error ? err.message : '请求失败'); }
    finally { setLoading(false); }
  }, [sessionId]);

  useEffect(() => { void request('inspect'); }, [request]);
  useEffect(() => {
    if (!view?.busy || loading || error) return;
    const timer = window.setTimeout(() => void request('open'), 1500);
    return () => window.clearTimeout(timer);
  }, [view, loading, error, request]);

  const last = view?.turns.at(-1);
  const canAsk = !!view && !loading && !view.busy && !!text.trim();
  const ask = () => { if (canAsk) void request('ask', view.revision, text); };
  return <ModalDialog open onClose={close} className="wb-private-guidance" aria-label="值班会话">
    <div className="wg-pinned"><header><div><small>值班会话</small><h2>{group || view?.title || '加载中…'}</h2></div>
      <button type="button" onClick={close} aria-label="关闭值班会话">关闭</button></header>
      {view && <section className="wg-question"><small>原问题</small><p>{view.question}</p></section>}
    </div>
    {error && <p role="alert">{error}</p>}
    {view && <>
      <details open><summary>最近的 AI 对话</summary>
        {view.conversationError && <p role="status">{view.conversationError}</p>}
        {view.conversation?.length === 0 && <p>暂无对话记录</p>}
        <div className="wg-history">{view.conversation?.map((m, i) => <p key={i}><b>{m.role === 'user' ? '提问' : 'AI'}</b>{m.text}</p>)}</div>
      </details>
      <section><h3>内部对话</h3>
        {view.turns.map(t => <div className="wg-turn" key={t.id}><p><b>值班</b>{t.input}</p>{t.state === 'failed' ? <p>本次未收到助手回复</p> : t.state === 'running' ? <p role="status">助手仍在处理，答复会自动回写</p> : t.answer && <p><b>AI</b>{t.answer}</p>}</div>)}
        {view.error && <p role="alert">{view.error}</p>}
        <label><textarea aria-label="私下给 AI 补充线索" placeholder="给 AI 补充线索，仅值班人员可见" value={text} maxLength={8000}
          onChange={e => setText(e.target.value)} onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
              e.preventDefault(); ask();
            }
          }} /></label>
        <div className="wg-actions"><small>{view.busy ? 'AI 正在回复…' : '回车私下发送 · Shift + 回车换行'}</small>
          <button disabled={!canAsk} onClick={ask}>私下发送</button></div>
      </section>
      {last && !last.draft && !view.busy && <button disabled={loading || !!text.trim()} onClick={() =>
        void request('ask', view.revision, '请把已核实的结论整理为供提问人阅读的公开草稿。')}>准备公开草稿</button>}
      {last?.draft && <section className="wg-draft"><h3>公开回复草稿</h3><p>{last.draft}</p>
        {last.published ? <strong role="status">已回复</strong> :
          canPublish ?
            <button disabled={loading || view.busy || !!view.error || !!text.trim()} onClick={() => void request('publish', view.revision)}>让 AI 回复</button>
            : <small className="wg-publish-hint">协管者不能代发到原群或话题，请由本机 owner 发布。</small>}
        {last.published && view.topicUrl && <a href={view.topicUrl} target="_blank" rel="noreferrer">查看回复位置</a>}
      </section>}
    </>}
    <button disabled={loading} onClick={() => void request('inspect')}>刷新</button>
  </ModalDialog>;
}
