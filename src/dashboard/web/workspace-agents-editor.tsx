import { createContext, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import type { WorkspaceAgentsSnapshot } from '../../services/bot-workspace-agents.js';
import { workspaceAgentsSaveContent } from '../../services/workspace-agents-format.js';
import { FieldTitle, Html, InfoTip, LoadingState, OverflowText, RefreshIconButton } from './dashboard-components.js';
import { sendJson } from './dashboard-api.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { confirm } from './confirm-modal.js';
import { setLeaveGuard } from './leave-guard.js';
import { ModalDialog } from './modal-dialog.js';
import { previewMarkdownHtml } from './preview-markdown.js';
import { useT } from './react-hooks.js';

// The server decodes UTF-8 with BOM preserved, so the snapshot content starts
// with U+FEFF. The textarea must edit BOM-free text: otherwise typing before
// the invisible BOM leaves it mid-draft and the save-time BOM restore prepends
// a second one. The shared format helper re-adds exactly the original BOM.
const editableText = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
type EditorTarget = { appId: string; autoWorktree?: boolean };
const OpenWorkspaceAgentsContext = createContext<((target: EditorTarget) => void) | null>(null);

/** Keep the file draft outside the profile: roster refreshes may temporarily
 * replace or remount that profile while the operator is editing. */
export function WorkspaceAgentsDialogHost(props: { children: ReactNode }) {
  const [target, setTarget] = useState<EditorTarget | null>(null);
  return <OpenWorkspaceAgentsContext.Provider value={setTarget}>
    {props.children}
    {target && <WorkspaceAgentsDialog key={target.appId} {...target} onClose={() => setTarget(null)} />}
  </OpenWorkspaceAgentsContext.Provider>;
}

function validSnapshot(value: unknown): value is WorkspaceAgentsSnapshot {
  if (!value || typeof value !== 'object') return false;
  const file = value as Partial<WorkspaceAgentsSnapshot>;
  return typeof file.path === 'string' && /[\\/]AGENTS\.md$/.test(file.path)
    && typeof file.directoryRevision === 'string' && file.directoryRevision.length > 0
    && typeof file.revision === 'string' && file.revision.length > 0
    && typeof file.exists === 'boolean' && typeof file.content === 'string'
    && (file.exists || file.content === '')
    && typeof file.maxBytes === 'number' && Number.isSafeInteger(file.maxBytes) && file.maxBytes > 0;
}

export function WorkspaceAgentsEditor(props: { appId: string; autoWorktree?: boolean }) {
  const tr = useT();
  const openHosted = useContext(OpenWorkspaceAgentsContext);
  const [open, setOpen] = useState(false);
  return <section className="bd-section">
    <h3 className="bd-section-title"><FieldTitle help={tr('workspaceAgents.help')}>{tr('workspaceAgents.title')}</FieldTitle></h3>
    <div className="workspace-agents-entry">
    <button type="button" data-action="open-workspace-agents"
      onClick={() => { if (openHosted) openHosted({ appId: props.appId, autoWorktree: props.autoWorktree }); else setOpen(true); }}>{tr('workspaceAgents.open')}</button>
    </div>
    {open && <WorkspaceAgentsDialog appId={props.appId} autoWorktree={props.autoWorktree} onClose={() => setOpen(false)} />}
  </section>;
}

export function WorkspaceAgentsDialog(props: { appId: string; autoWorktree?: boolean; onClose(): void }) {
  const tr = useT();
  const titleId = useId();
  const [file, setFile] = useState<WorkspaceAgentsSnapshot | null>(null);
  const [draft, setDraft] = useState('');
  const [view, setView] = useState<'source' | 'preview'>('preview');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ key: string; ok?: boolean } | null>(null);
  const url = `/api/bots/${encodeURIComponent(props.appId)}/workspace-agents`;
  const dirty = file !== null && draft !== editableText(file.content);
  const canSave = file !== null && (dirty || !file.exists);
  const saveContent = workspaceAgentsSaveContent(file?.content ?? null, draft);
  const byteCount = new TextEncoder().encode(saveContent).length;
  const oversized = file !== null && byteCount > file.maxBytes;

  function errorKey(code: unknown): string {
    const known = ['host_admin_required', 'workspace_unconfigured', 'workspace_ambiguous', 'workspace_unavailable',
      'workspace_changed', 'agents_changed', 'agents_busy', 'agents_too_large', 'agents_not_utf8',
      'agents_unreadable', 'agents_unsafe', 'control_csrf_invalid', 'control_origin_forbidden', 'bot_not_found'];
    return known.includes(String(code)) ? `workspaceAgents.error.${code}` : 'workspaceAgents.error.unavailable';
  }

  function responseError(body: unknown): string {
    return errorKey(body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined);
  }

  useEffect(() => {
    let active = true;
    void sendJson<unknown>('GET', url).then(result => {
      if (!active) return;
      if (result.ok && validSnapshot(result.body)) {
        setFile(result.body);
        setDraft(editableText(result.body.content));
        if (!result.body.exists) setView('source');
      } else setNotice({ key: responseError(result.body) });
    }).catch(() => { if (active) setNotice({ key: 'workspaceAgents.error.unavailable' }); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [url]);

  useEffect(() => {
    if (!dirty && !busy) return;
    const cleanup = setLeaveGuard(() => ({ title: tr('workspaceAgents.discardTitle'), message: tr('workspaceAgents.discard'), confirmLabel: tr('workspaceAgents.discardConfirm') }));
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', beforeUnload);
    return () => { cleanup(); window.removeEventListener('beforeunload', beforeUnload); };
  }, [dirty, busy, tr]);

  async function canDiscard(): Promise<boolean> {
    return !dirty || await confirm({ title: tr('workspaceAgents.discardTitle'), message: tr('workspaceAgents.discard'),
      confirmLabel: tr('workspaceAgents.discardConfirm'), danger: true });
  }

  async function reload(): Promise<void> {
    if (busy || loading || !await canDiscard()) return;
    setLoading(true);
    setNotice(null);
    try {
      const result = await sendJson<unknown>('GET', url);
      if (result.ok && validSnapshot(result.body)) {
        setFile(result.body);
        setDraft(editableText(result.body.content));
        if (!result.body.exists) setView('source');
      } else setNotice({ key: responseError(result.body) });
    } catch { setNotice({ key: 'workspaceAgents.error.unavailable' }); }
    finally { setLoading(false); }
  }

  async function save(): Promise<void> {
    if (!file || busy || loading || oversized || !canSave) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await sendJson<unknown>('PUT', url,
        { content: draft, revision: file.revision, directoryRevision: file.directoryRevision, expectedContent: saveContent }, controlCsrfHeaders());
      if (result.ok && validSnapshot(result.body) && result.body.exists
        && result.body.path === file.path && result.body.directoryRevision === file.directoryRevision
        && result.body.content === saveContent) {
        setFile(result.body);
        setDraft(editableText(result.body.content));
        setNotice({ key: 'workspaceAgents.saved', ok: true });
      } else setNotice({ key: responseError(result.body) });
    } catch { setNotice({ key: 'workspaceAgents.error.unavailable' }); }
    finally { setBusy(false); }
  }

  return <ModalDialog open className="workspace-agents-dialog" aria-labelledby={titleId} backdropClose={false}
    onRequestClose={() => { if (!busy) void canDiscard().then(ok => { if (ok) props.onClose(); }); }}>
    <header className="workspace-agents-header">
      <h3 id={titleId}>AGENTS.md <InfoTip>{tr('workspaceAgents.help')}</InfoTip></h3>
      <RefreshIconButton label={tr('workspaceAgents.reload')} disabled={busy || loading} onClick={() => void reload()} />
    </header>
    {file && <div className="workspace-agents-meta">
      <OverflowText text={file.path} textClassName="workspace-agents-path" />
      <span>{tr(file.exists ? 'workspaceAgents.exists' : 'workspaceAgents.missing')}</span>
      {props.autoWorktree && <span>{tr('workspaceAgents.worktree')}</span>}
    </div>}
    <div className="workspace-agents-tabs" role="group" aria-label={tr('workspaceAgents.view')}>
      <button type="button" aria-pressed={view === 'preview'} disabled={!file || loading} onClick={() => setView('preview')}>{tr('workspaceAgents.preview')}</button>
      <button type="button" aria-pressed={view === 'source'} disabled={!file || loading} onClick={() => setView('source')}>{tr('workspaceAgents.source')}</button>
    </div>
    <div className="workspace-agents-body">
      {loading ? <LoadingState compact label={tr('common.loading')} /> : file ? view === 'source'
        ? <textarea data-workspace-agents-source aria-label={tr('workspaceAgents.source')} spellCheck={false} value={draft} disabled={busy}
          onChange={event => { setDraft(event.currentTarget.value); setNotice(null); }}
          onKeyDown={event => { if ((event.ctrlKey || event.metaKey) && event.key === 's') { event.preventDefault(); void save(); } }} />
        : <div className="workspace-agents-preview" data-workspace-agents-preview>
          {draft.trim() ? <Html html={previewMarkdownHtml(draft)} /> : <p>{tr('workspaceAgents.empty')}</p>}
        </div>
        : null}
    </div>
    <div className="workspace-agents-status" aria-live="polite">
      {notice && <span role={notice.ok ? 'status' : 'alert'} className={notice.ok ? 'hint-ok' : 'hint-warn-inline'}>{tr(notice.key)}</span>}
      {oversized && <span role="alert" className="hint-warn-inline">{tr('workspaceAgents.error.agents_too_large')}</span>}
      {file && <span className="workspace-agents-count">{tr('workspaceAgents.bytes', { count: byteCount, max: file.maxBytes })}</span>}
    </div>
    <footer className="workspace-agents-actions">
      <button type="button" disabled={busy} onClick={() => { void canDiscard().then(ok => { if (ok) props.onClose(); }); }}>{tr('workspaceAgents.close')}</button>
      <button type="button" className="primary" data-action="save-workspace-agents" disabled={!canSave || loading || busy || oversized}
        onClick={() => void save()}>{tr(busy ? 'workspaceAgents.saving' : file?.exists ? 'workspaceAgents.save' : 'workspaceAgents.create')}</button>
    </footer>
  </ModalDialog>;
}
