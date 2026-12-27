import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { isDutyOwnerTurn } from '../../../utils/duty-turn.js';
import { controlCsrfHeaders } from '../control-csrf.js';
import { CREATE_IMAGE_TYPES, CREATE_IMAGE_MAX_COUNT, CREATE_IMAGE_MAX_BYTES, CREATE_IMAGE_MAX_TOTAL_BYTES, imageFileDataUrl } from '../image-upload.js';
import { useT } from '../react-hooks.js';
import { t } from '../ui.js';
import type { DashboardUpload } from '../../../core/dashboard-images.js';
import type { GuidanceView } from '../../../services/private-guidance.js';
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
          if (!response.ok) throw new Error(t('assistant.notes.loadFailed'));
          const page: { turns: Turn[]; next: string } = await response.json();
          for (const turn of page.turns) {
            if (turn.replies.some(r => r.responseKind === 'final' && r.messageId.startsWith('om_'))) delivered = true;
            if (!isDutyOwnerTurn(turn.turnId)) continue;
            notes.set(turn.turnId, {
              messageId: turn.turnId, createTime: turn.at, senderType: 'user', senderName: t('assistant.notes.senderDuty'),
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
        if (!controller.signal.aborted) setState({ id, notes: [...notes.values()], error: t('assistant.notes.temporarilyUnavailable') });
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(read, 4000);
      }
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, refreshHistory]);
  return state?.id === sessionId ? state : undefined;
}

export function usePrivateHistory(sessionId: string | undefined) {
  const tr = useT();
  const [current, setCurrent] = useState<{ sessionId: string; view: GuidanceView }>();
  const view = current && current.sessionId === sessionId ? current.view : undefined;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const request = useCallback(async (op: 'open' | 'append' | 'guide' | 'publish-answer', data?: {
    text?: string; attachments?: DashboardUpload[]; allowPublish?: true; turnId?: string; target?: string; revision?: string;
  }) => {
    if (!sessionId) return false;
    const seq = ++generation.current;
    if (op !== 'open') setSending(true);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/private-guidance`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...controlCsrfHeaders() },
        body: JSON.stringify({ op, ...data }),
      });
      const result = await response.json();
      if (seq !== generation.current) return false;
      if (!response.ok) throw new Error(result.error || tr('privateGuidance.requestFailed'));
      setCurrent({ sessionId, view: result });
      setError('');
      return true;
    } catch (e) {
      if (seq === generation.current) setError(e instanceof Error ? e.message : tr('privateGuidance.requestFailed'));
      return false;
    } finally { if (seq === generation.current) setSending(false); }
  }, [sessionId, tr]);
  useEffect(() => {
    setCurrent(undefined);
    setError('');
    void request('open');
    return () => { generation.current++; };
  }, [request]);
  useEffect(() => {
    if (!view || sending || error) return;
    const timer = setTimeout(() => void request('open'), view.busy || view.active ? 1000 : 4000);
    return () => clearTimeout(timer);
  }, [view, sending, error, request]);
  const notes: HistoryMessageItem[] = [];
  function add(id: string, text: string, at: number, assistant = false, attachments?: Array<{ name: string; mimeType: string }>) {
    notes.push({ messageId: id, createTime: at, senderType: assistant ? 'app' : 'user',
      senderName: assistant ? tr('assistant.history.senderAssistant') : tr('assistant.history.senderDuty'),
      msgType: 'text', parts: [...(text ? [{ type: 'text' as const, text }] : []),
        ...(attachments ?? []).map((file, index) => file.mimeType === 'application/octet-stream'
          ? { type: 'file' as const, fileKey: String(index), fileName: file.name }
          : { type: 'image' as const, imageKey: String(index), alt: file.name })] });
  }
  for (const turn of view?.turns ?? []) {
    if (!turn.history || !turn.askedAt) continue;
    const attachments = turn.attachments ?? turn.images;
    add(attachments?.length ? 'duty-image-' + turn.id : turn.id + '-input', turn.input, turn.askedAt, false, attachments);
    if (turn.state === 'failed') add(turn.id + '-status', tr('privateGuidance.noReply'), turn.askedAt, true);
    else if (turn.state === 'running') add(turn.id + '-status', tr('privateGuidance.stillProcessing'), turn.askedAt, true);
    else if (turn.state === 'guided') add(turn.id + '-status', tr('assistant.history.guided'), turn.answeredAt ?? turn.askedAt, true);
    else if (turn.answer && turn.answeredAt) add(turn.id, turn.answer, turn.answeredAt, true);
  }
  return { view, notes, sending, error, request };
}

function AttachmentPreview({ file, disabled, remove }: { file: File; disabled: boolean; remove: () => void }) {
  const tr = useT();
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    if (!CREATE_IMAGE_TYPES.has(file.type)) return;
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <button type="button" aria-label={tr('assistant.editor.removeAttachmentAria', { name: file.name })} disabled={disabled} onClick={remove}>
    {CREATE_IMAGE_TYPES.has(file.type) ? <img src={src} alt={file.name} /> : <strong title={file.name}>{file.name}</strong>}
    <span aria-hidden="true">×</span>
  </button>;
}

export type AssistantHistory = ReturnType<typeof usePrivateHistory>;

/**
 * Draft state for the private-assistant editor. Lifted to the unified composer
 * so the draft survives the transition between the status-loading fallback
 * `AssistantComposer` and the shell's embedded `AssistantEditor` (different
 * tree positions would otherwise remount the editor and lose unsent text).
 */
export interface AssistantDraft {
  text: string;
  setText: (value: string) => void;
  attachments: File[];
  setAttachments: Dispatch<SetStateAction<File[]>>;
  allowPublish: boolean;
  setAllowPublish: (value: boolean) => void;
  attachmentError: string;
  setAttachmentError: (value: string) => void;
}

export function useAssistantDraft(): AssistantDraft {
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<File[]>([]);
  const [allowPublish, setAllowPublish] = useState(false);
  const [attachmentError, setAttachmentError] = useState('');
  return { text, setText, attachments, setAttachments, allowPublish, setAllowPublish, attachmentError, setAttachmentError };
}

export function AssistantEditor({ history, ownerActions, embedded = false, draft }: {
  history: AssistantHistory;
  ownerActions: boolean;
  embedded?: boolean;
  draft?: AssistantDraft;
}) {
  const tr = useT();
  const internalDraft = useAssistantDraft();
  const { text, setText, attachments, setAttachments, allowPublish, setAllowPublish, attachmentError, setAttachmentError } = draft ?? internalDraft;
  const [reading, setReading] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const { view, error, sending, request } = history;
  const disabled = !view || sending || reading;
  const mayPublish = ownerActions && allowPublish && view?.canAgentPublish === true;
  const canSend = !disabled && (!!text.trim() || (!mayPublish && attachments.length > 0));
  function addFiles(files: File[]) {
    if (!files.length || sending || reading) return;
    setAttachmentError('');
    if (files.length + attachments.length > CREATE_IMAGE_MAX_COUNT) return setAttachmentError(tr('assistant.editor.maxAttachments', { max: CREATE_IMAGE_MAX_COUNT }));
    if (files.some(file => file.size > CREATE_IMAGE_MAX_BYTES)
      || [...attachments, ...files].reduce((sum, file) => sum + file.size, 0) > CREATE_IMAGE_MAX_TOTAL_BYTES) {
      return setAttachmentError(tr('assistant.editor.maxSize'));
    }
    setAttachments(prev => [...prev, ...files]);
    composer.current?.focus();
  }
  async function send() {
    if (!view || !canSend) return;
    setReading(true);
    try {
      const uploads = await Promise.all(attachments.map(async file => {
        const url = await imageFileDataUrl(file);
        return { name: file.name, mimeType: file.type, dataBase64: url.slice(url.indexOf(',') + 1) };
      }));
      if (await request('append', {
        text: text.trim(), revision: view.revision,
        ...(uploads.length ? { attachments: uploads } : {}),
        ...(mayPublish ? { allowPublish: true } : {}),
      })) {
        setText(''); setAttachments([]); setAttachmentError(''); setAllowPublish(false);
        composer.current?.focus();
      }
    } catch { setAttachmentError(tr('bridge.error.readAttachmentFailed')); }
    finally { setReading(false); }
  }
  return <>
    <div className={`guidance-editor${embedded ? ' is-embedded' : ''}`} data-testid={embedded ? 'assistant-editor' : undefined}>
      {attachments.length > 0 && <div className="guidance-image-previews">{attachments.map((file, i) =>
        <AttachmentPreview key={i} file={file} disabled={sending || reading}
          remove={() => setAttachments(prev => prev.filter((_, index) => index !== i))} />)}</div>}
      <textarea ref={composer} id="history-assistant-input" className="user-bridge-textarea" rows={embedded ? 1 : 2} maxLength={8000}
          onPaste={e => {
            if (sending || reading) return;
            const items = Array.from(e.clipboardData.items ?? []);
            const files = e.clipboardData.files.length ? Array.from(e.clipboardData.files)
              : items.flatMap(item => { const file = item.kind === 'file' ? item.getAsFile() : null; return file ? [file] : []; });
            if (files.length) { e.preventDefault(); addFiles(files); }
          }} placeholder={tr('assistant.editor.placeholder')} value={text} readOnly={sending || reading} onChange={e => setText(e.target.value)} onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
              e.preventDefault();
              void send();
            }
          }} />
      <div className="guidance-composer-actions">
        <input ref={picker} type="file" multiple hidden onChange={e => {
          const files = Array.from(e.target.files ?? []); e.target.value = ''; addFiles(files);
        }} />
        <button type="button" className="guidance-add-file" disabled={disabled} onClick={() => picker.current?.click()}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m20 11-8 8a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5l-9 9a2 2 0 0 1-3-3l8-8" /></svg>
          {tr('assistant.editor.addFiles')}
        </button>
        {ownerActions && view?.canAgentPublish && <label className="guidance-publish-permission">
          <input type="checkbox" checked={mayPublish} disabled={disabled}
            onChange={e => setAllowPublish(e.target.checked)} />
          {tr('assistant.editor.allowPublish')}
        </label>}
        <button type="button" className="user-bridge-send-btn" disabled={!canSend}
          onClick={() => void send()}>{view?.active ? tr('assistant.editor.enqueue') : tr('privateGuidance.sendPrivate')}</button>
      </div>
    </div>
    {attachmentError && <span className="user-bridge-error" role="alert">{attachmentError}</span>}
    {(error || view?.error) && <div className="user-bridge-error" role="alert">{error || view?.error}
      <button type="button" onClick={() => void request('open')}>{tr('privateGuidance.refresh')}</button></div>}
    {view?.busy && <span className="user-bridge-header" role="status">{tr('assistant.editor.waitingReply')}</span>}
  </>;
}

export function AssistantQueueStrip({ history, compact = false }: {
  history: AssistantHistory;
  compact?: boolean;
}) {
  const tr = useT();
  const { view, sending, request } = history;
  if (!view?.active) return null;
  const queuedCount = view.active.queued ?? 0;
  const queuedLabel = view.active.replyDestination === 'dashboard'
    ? tr('assistant.queue.dashboard', { count: queuedCount })
    : tr('assistant.queue.feishu', { count: queuedCount });
  const destinationLabel = view.active.replyDestination === 'dashboard'
    ? tr('assistant.queue.destDashboard')
    : view.canAgentPublish === false
      ? tr('assistant.queue.destDm')
      : tr('assistant.queue.destOriginal');
  return <div className={`guidance-queue${compact ? ' is-compact' : ''}`} role="group" aria-label={tr('assistant.queue.aria')}>
    <div className="guidance-queue-summary">
      <span>{queuedLabel}</span>
      {!compact && <span>{destinationLabel}</span>}
    </div>
    {view.active.target && <button type="button" title={tr('assistant.queue.guideAria')} aria-label={tr('assistant.queue.guideAria')} disabled={sending}
      onClick={() => void request('guide', { target: view.active!.target })}>{tr('assistant.queue.guideButton')}</button>}
  </div>;
}

export function AssistantComposer({ history, ownerActions, draft }: {
  history: AssistantHistory;
  ownerActions: boolean;
  draft?: AssistantDraft;
}) {
  const tr = useT();
  const { view, sending, request } = history;
  const queuedLabel = view?.active
    ? (view.active.replyDestination === 'dashboard'
      ? tr('assistant.queue.dashboard', { count: view.active.queued ?? 0 })
      : tr('assistant.queue.feishu', { count: view.active.queued ?? 0 }))
    : '';
  const destinationLabel = view?.active
    ? (view.active.replyDestination === 'dashboard'
      ? tr('assistant.queue.destDashboard')
      : view.canAgentPublish === false
        ? tr('assistant.queue.destDm')
        : tr('assistant.queue.destOriginal'))
    : '';
  return <div className="user-bridge-composer">
    <div className="user-bridge-header guidance-header">
      <label htmlFor="history-assistant-input" title={view?.active?.question}>{view?.active ? tr('assistant.composer.activeTitle', { question: view.active.question }) : tr('assistant.composer.privateTitle')}</label>
      {ownerActions && view?.active?.target && view.active.replyDestination && <div className="guidance-queue" role="group" aria-label={tr('assistant.queue.aria')}>
        <div className="guidance-queue-summary">
          <span>{queuedLabel}</span>
          <span>{destinationLabel}</span>
        </div>
        <button type="button" title={tr('assistant.queue.guideAria')} aria-label={tr('assistant.queue.guideAria')} disabled={sending}
          onClick={() => void request('guide', { target: view.active!.target })}>↑</button>
      </div>}
    </div>
    <AssistantEditor history={history} ownerActions={ownerActions} draft={draft} />
  </div>;
}
