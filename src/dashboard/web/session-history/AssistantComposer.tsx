import { useEffect, useState } from 'react';
import { isDutyOwnerTurn } from '../../../utils/duty-turn.js';
import { controlCsrfHeaders } from '../control-csrf.js';
import type { HistoryMessageItem } from './types.js';

interface Turn {
  turnId: string;
  at: number;
  inbound: { text: string }[];
  replies: { responseKind: string; messageId: string }[];
}

export function useAssistantNotes(sessionId: string | undefined, refreshHistory: (id: string) => Promise<void>) {
  const [state, setState] = useState<{ id: string; notes: HistoryMessageItem[]; error?: string }>();
  useEffect(() => {
    if (!sessionId) return;
    const id = sessionId;
    const notes = new Map<string, HistoryMessageItem>();
    let since = '0';
    let initial = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        let more = true;
        let delivered = false;
        while (more) {
          const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/turns?since=${since}&limit=100`, { signal: controller.signal, cache: 'no-store' });
          if (!response.ok) throw new Error('无法加载后台补充记录');
          const page: { turns: Turn[]; next: string } = await response.json();
          for (const turn of page.turns) {
            if (turn.replies.some(r => r.responseKind === 'final' && r.messageId.startsWith('om_'))) delivered = true;
            if (!isDutyOwnerTurn(turn.turnId)) continue;
            notes.set(turn.turnId, {
              messageId: turn.turnId, createTime: turn.at, senderType: 'user', senderName: '值班人员 · 后台补充',
              msgType: 'text', parts: turn.inbound.map(m => ({ type: 'text', text: m.text })),
            });
          }
          more = page.turns.length === 100 && page.next !== since;
          since = page.next;
        }
        if (controller.signal.aborted) return;
        setState({ id, notes: [...notes.values()] });
        if (!initial && delivered) await refreshHistory(id);
        initial = false;
      } catch {
        if (!controller.signal.aborted) setState({ id, notes: [...notes.values()], error: '后台补充记录暂时无法读取' });
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(read, 4000);
      }
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, refreshHistory]);
  return state?.id === sessionId ? state : undefined;
}

export function AssistantComposer({ sessionId }: { sessionId: string }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState('');
  async function send() {
    if (sending || !text.trim()) return;
    setSending(true);
    setStatus('');
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/private-guidance`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...controlCsrfHeaders() },
        body: JSON.stringify({ op: 'append', text: text.trim() }),
      });
      const result = await response.json();
      if (!response.ok || !result.turnId) throw new Error(result.error || '发送失败');
      setText('');
      setStatus('已提交给原会话');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '发送失败');
    } finally { setSending(false); }
  }
  return <div className="user-bridge-composer">
    <label className="user-bridge-header" htmlFor="history-assistant-input">补充给 AI · 助手将回复原群或话题</label>
    <div className="user-bridge-input-row">
      <textarea id="history-assistant-input" className="user-bridge-textarea" rows={2} maxLength={8000}
        placeholder="给当前 AI 会话补充…" value={text} disabled={sending}
        onChange={e => setText(e.target.value)} onKeyDown={e => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
            e.preventDefault();
            void send();
          }
        }} />
      <button type="button" className="user-bridge-send-btn" disabled={sending || !text.trim()}
        onClick={() => void send()}>{sending ? '发送中…' : '发送给助手'}</button>
    </div>
    {status && <span role="status">{status}</span>}
  </div>;
}
