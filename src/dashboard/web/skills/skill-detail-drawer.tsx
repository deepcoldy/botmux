import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LoadingState, RefreshIconButton } from '../dashboard-components.js';
import { requestJson } from '../dashboard-api.js';
import { ModalDialog } from '../modal-dialog.js';
import { useT } from '../react-hooks.js';
import { toast } from '../toast.js';
import { sourceLabel } from './shared.js';
import { renderSkillMarkdownHtml, splitSkillMarkdown } from './skill-markdown.js';
import type { SkillContentDocument, SkillRow } from './types.js';

const MAX_SKILL_CONTENT_BYTES = 256 * 1024;

interface SkillDetailDrawerProps {
  skill: SkillRow | null;
  onClose(): void;
  onSkillUpdated?(skill: SkillRow): void;
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return text.length;
}

function formatSizeKb(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function mapContentError(
  err: any,
  tr: (key: string, params?: Record<string, string | number>) => string,
  skillName: string,
): string {
  const code = typeof err?.body?.error === 'string'
    ? err.body.error
    : typeof err?.message === 'string'
      ? err.message
      : '';
  switch (code) {
    case 'skill_not_installed':
      return tr('skills.drawerErrorNotInstalled');
    case 'skill_root_missing':
    case 'skill_entrypoint_missing':
      return tr('skills.drawerErrorMissingFile');
    case 'skill_entrypoint_outside_root':
    case 'skill_entrypoint_not_file':
    case 'invalid_entrypoint':
      return tr('skills.drawerErrorUnsafePath');
    case 'skill_content_too_large':
      return tr('skills.drawerErrorTooLarge', { maxKb: Math.round(MAX_SKILL_CONTENT_BYTES / 1024) });
    case 'skill_content_empty':
      return tr('skills.drawerErrorEmpty');
    case 'skill_name_immutable':
      return tr('skills.drawerErrorNameImmutable', {
        expected: typeof err?.body?.expectedName === 'string' ? err.body.expectedName : skillName,
        actual: typeof err?.body?.actualName === 'string' ? err.body.actualName : '',
      });
    case 'bundled_read_only':
      return tr('skills.drawerReadOnlyBundled');
    case 'file_not_writable':
      return tr('skills.drawerReadOnlyFile');
    case 'skill_content_conflict':
      return tr('skills.drawerConflictMessage');
    default:
      return err?.message ? String(err.message) : tr('skills.drawerErrorUnknown');
  }
}

export function SkillDetailDrawer(props: SkillDetailDrawerProps): React.JSX.Element {
  const tr = useT();
  const skill = props.skill;
  const skillName = skill?.name ?? null;

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const savingRef = useRef(false);

  const [mode, setMode] = useState<'preview' | 'edit'>('preview');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [doc, setDoc] = useState<SkillContentDocument | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictDoc, setConflictDoc] = useState<{
    revision: string;
    content: string;
    skill?: SkillRow;
  } | null>(null);
  // A dirty draft must be confirmed before it is discarded by close or reload.
  // The intent tells the shared confirm banner which action to run after confirm.
  const [discardIntent, setDiscardIntent] = useState<'close' | 'reload' | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const fetchContent = useCallback(async (targetName: string, opts?: { resetMode?: boolean }) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setConflictDoc(null);
    setDiscardIntent(null);
    if (opts?.resetMode) setMode('preview');
    try {
      const body = await requestJson(`/api/skills/${encodeURIComponent(targetName)}/content`, {
        method: 'GET',
      });
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      const loaded: SkillContentDocument = {
        skill: body.skill ?? { name: targetName },
        entrypoint: typeof body.entrypoint === 'string' ? body.entrypoint : 'SKILL.md',
        content: typeof body.content === 'string' ? body.content : '',
        revision: typeof body.revision === 'string' ? body.revision : '',
        sizeBytes: typeof body.sizeBytes === 'number' ? body.sizeBytes : utf8ByteLength(String(body.content ?? '')),
        updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : '',
        editable: body.editable !== false,
        ...(body.readOnlyReason ? { readOnlyReason: body.readOnlyReason } : {}),
        sourceType: typeof body.sourceType === 'string' ? body.sourceType : String(body.skill?.source?.type ?? 'unknown'),
        overwriteWarning: body.overwriteWarning ?? null,
      };
      setDoc(loaded);
      setDraft(loaded.content);
      if (!loaded.editable) setMode('preview');
    } catch (err: any) {
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setDoc(null);
      setDraft('');
      setLoadError(mapContentError(err, tr, targetName));
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [tr]);

  useEffect(() => {
    if (!skillName) {
      loadSeqRef.current += 1;
      setDoc(null);
      setDraft('');
      setLoadError(null);
      setSaveError(null);
      setConflictDoc(null);
      setDiscardIntent(null);
      setMode('preview');
      return;
    }
    void fetchContent(skillName, { resetMode: true });
  }, [skillName, fetchContent]);

  const savedContent = doc?.content ?? '';
  const isDirty = doc !== null && draft !== savedContent;
  const draftBytes = useMemo(() => utf8ByteLength(draft), [draft]);
  const draftTooLarge = draftBytes > MAX_SKILL_CONTENT_BYTES;
  const draftEmpty = !draft.trim();
  const canEdit = doc?.editable === true;
  // A reload GET in flight will replace doc/draft when it resolves, so saving
  // the pre-reload draft then would race the write-back (and can be clobbered
  // by the late GET). Block save both in the UI and at the handler entry.
  const canSave = Boolean(doc && canEdit && isDirty && !draftEmpty && !draftTooLarge && !saving && !loading);

  const activeSkill = doc?.skill ?? skill;
  const parsedMarkdown = useMemo(() => splitSkillMarkdown(draft), [draft]);
  const renderedHtml = useMemo(
    () => (mode === 'preview' ? renderSkillMarkdownHtml(parsedMarkdown.body) : ''),
    [mode, parsedMarkdown.body],
  );

  const handleRequestClose = useCallback(() => {
    if (savingRef.current) return;
    if (isDirty) {
      setDiscardIntent('close');
      return;
    }
    props.onClose();
  }, [isDirty, props]);

  // Re-fetching overwrites the draft, so a dirty draft needs the same confirm
  // gate as closing; otherwise the edit is lost with no way to recover it.
  const handleRequestReload = useCallback(() => {
    if (!skillName || savingRef.current) return;
    if (isDirty) {
      setDiscardIntent('reload');
      return;
    }
    void fetchContent(skillName);
  }, [skillName, isDirty, fetchContent]);

  const handleConfirmDiscard = useCallback(() => {
    const intent = discardIntent;
    setDiscardIntent(null);
    if (intent === 'close') {
      props.onClose();
    } else if (intent === 'reload' && skillName) {
      void fetchContent(skillName);
    }
  }, [discardIntent, skillName, fetchContent, props]);

  const handleSave = useCallback(async () => {
    if (!skillName || !doc || !canEdit || savingRef.current || loading) return;
    if (!draft.trim()) {
      setSaveError(tr('skills.drawerErrorEmpty'));
      return;
    }
    if (utf8ByteLength(draft) > MAX_SKILL_CONTENT_BYTES) {
      setSaveError(tr('skills.drawerErrorTooLarge', { maxKb: Math.round(MAX_SKILL_CONTENT_BYTES / 1024) }));
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setConflictDoc(null);
    setDiscardIntent(null);
    try {
      const body = await requestJson(`/api/skills/${encodeURIComponent(skillName)}/content`, {
        method: 'PUT',
        body: JSON.stringify({
          content: draft,
          expectedRevision: doc.revision,
        }),
      });
      if (!mountedRef.current) return;
      const saved: SkillContentDocument = {
        skill: body.skill ?? doc.skill,
        entrypoint: typeof body.entrypoint === 'string' ? body.entrypoint : doc.entrypoint,
        content: typeof body.content === 'string' ? body.content : draft,
        revision: typeof body.revision === 'string' ? body.revision : doc.revision,
        sizeBytes: typeof body.sizeBytes === 'number' ? body.sizeBytes : utf8ByteLength(draft),
        updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : new Date().toISOString(),
        editable: body.editable !== false,
        ...(body.readOnlyReason ? { readOnlyReason: body.readOnlyReason } : {}),
        sourceType: typeof body.sourceType === 'string' ? body.sourceType : doc.sourceType,
        overwriteWarning: body.overwriteWarning ?? doc.overwriteWarning,
      };
      setDoc(saved);
      setDraft(saved.content);
      props.onSkillUpdated?.(saved.skill);
      toast(`${tr('skills.drawerSaved')} ${tr('skills.updateRestartHint')}`, { kind: 'success' });
    } catch (err: any) {
      if (!mountedRef.current) return;
      if (err?.status === 409 && err?.body?.error === 'skill_content_conflict') {
        setConflictDoc({
          revision: typeof err.body.currentRevision === 'string' ? err.body.currentRevision : '',
          content: typeof err.body.content === 'string' ? err.body.content : '',
          skill: err.body.skill,
        });
        setSaveError(tr('skills.drawerConflictMessage'));
      } else {
        setSaveError(mapContentError(err, tr, skillName));
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [canEdit, doc, draft, loading, props, skillName, tr]);

  const applyLatestConflict = useCallback(() => {
    if (!conflictDoc || !doc) return;
    const nextSkill = conflictDoc.skill ?? doc.skill;
    setDoc({
      ...doc,
      skill: nextSkill,
      content: conflictDoc.content,
      revision: conflictDoc.revision,
      sizeBytes: utf8ByteLength(conflictDoc.content),
    });
    setDraft(conflictDoc.content);
    setConflictDoc(null);
    setSaveError(null);
    props.onSkillUpdated?.(nextSkill);
  }, [conflictDoc, doc, props]);

  const overwriteNotice = doc?.overwriteWarning === 'remote'
    ? tr('skills.drawerOverwriteRemote')
    : doc?.overwriteWarning === 'local-copy'
      ? tr('skills.drawerOverwriteLocalCopy')
      : doc?.overwriteWarning === 'local-link'
        ? tr('skills.drawerOverwriteLocalLink')
        : null;

  const readOnlyNotice = doc && !doc.editable
    ? (doc.readOnlyReason === 'bundled_read_only'
      ? tr('skills.drawerReadOnlyBundled')
      : tr('skills.drawerReadOnlyFile'))
    : null;

  const hasMetaChips = parsedMarkdown.hasFrontmatter && Boolean(
    parsedMarkdown.frontmatter.name
    || parsedMarkdown.frontmatter.displayName
    || parsedMarkdown.frontmatter.description
    || parsedMarkdown.frontmatter.version
    || (parsedMarkdown.frontmatter.tags && parsedMarkdown.frontmatter.tags.length > 0),
  );

  return (
    <ModalDialog
      className="skills-detail-drawer"
      data-skill-detail-drawer
      open={Boolean(skill)}
      aria-label={activeSkill ? tr('skills.drawerAriaLabel', { skill: activeSkill.displayName ?? activeSkill.name }) : undefined}
      onRequestClose={handleRequestClose}
    >
      {activeSkill ? (
        <article className="skills-detail-drawer-shell">
          <header className="skills-detail-drawer-head">
            <div className="skills-detail-drawer-title-row">
              <div className="skills-detail-drawer-heading">
                <h3>{activeSkill.displayName ?? activeSkill.name}</h3>
                <div className="skills-detail-drawer-meta">
                  {activeSkill.displayName && activeSkill.displayName !== activeSkill.name ? (
                    <code className="skills-detail-code-pill">{activeSkill.name}</code>
                  ) : null}
                  <code className="skills-detail-code-pill">{doc?.entrypoint ?? 'SKILL.md'}</code>
                  <span className="skills-source-badge">{sourceLabel(activeSkill, tr)}</span>
                  {isDirty ? (
                    <span className="skills-detail-dirty-pill" data-skill-dirty>{tr('skills.drawerUnsaved')}</span>
                  ) : null}
                  {doc && !doc.editable ? (
                    <span className="skills-detail-readonly-pill" data-skill-readonly>{tr('skills.drawerReadOnlyBadge')}</span>
                  ) : null}
                </div>
              </div>
              <div className="skills-detail-drawer-head-actions">
                <RefreshIconButton
                  label={tr('skills.drawerReload')}
                  data-action="skill-drawer-reload"
                  busy={loading}
                  disabled={loading || saving}
                  onClick={handleRequestReload}
                />
                <button
                  type="button"
                  className="skills-detail-close-btn"
                  data-action="close-skill-drawer"
                  aria-label={tr('skills.drawerClose')}
                  title={tr('skills.drawerClose')}
                  disabled={saving}
                  onClick={handleRequestClose}
                >×</button>
              </div>
            </div>

            {doc ? (
              <div className="skills-detail-toolbar">
                <div className="segmented skills-segmented" role="tablist" aria-label={tr('skills.drawerModeLabel')}>
                  <button
                    type="button"
                    role="tab"
                    data-action="skill-drawer-mode-preview"
                    aria-selected={mode === 'preview' ? 'true' : 'false'}
                    className={mode === 'preview' ? 'active' : ''}
                    onClick={() => setMode('preview')}
                  >{tr('skills.drawerTabPreview')}</button>
                  <button
                    type="button"
                    role="tab"
                    data-action="skill-drawer-mode-edit"
                    aria-selected={mode === 'edit' ? 'true' : 'false'}
                    className={mode === 'edit' ? 'active' : ''}
                    disabled={!canEdit}
                    title={readOnlyNotice ?? undefined}
                    onClick={() => { if (canEdit) setMode('edit'); }}
                  >{tr('skills.drawerTabEdit')}</button>
                </div>
                <span className={`skills-detail-size${draftTooLarge ? ' is-error' : ''}`} data-skill-size>
                  {formatSizeKb(draftBytes)} / {Math.round(MAX_SKILL_CONTENT_BYTES / 1024)} KB
                </span>
              </div>
            ) : null}
          </header>

          {discardIntent ? (
            <div
              className="skills-detail-banner is-warn"
              data-skill-discard-confirm
              data-skill-discard-intent={discardIntent}
              role="alert"
            >
              <span>{discardIntent === 'reload'
                ? tr('skills.drawerDiscardReloadConfirm')
                : tr('skills.drawerDiscardConfirm')}</span>
              <div className="skills-detail-banner-actions">
                <button
                  type="button"
                  data-action="skill-drawer-keep-editing"
                  onClick={() => setDiscardIntent(null)}
                >{tr('skills.drawerKeepEditing')}</button>
                <button
                  type="button"
                  className="danger"
                  data-action="skill-drawer-confirm-discard"
                  onClick={handleConfirmDiscard}
                >{discardIntent === 'reload'
                  ? tr('skills.drawerDiscardAndReload')
                  : tr('skills.drawerDiscardAndClose')}</button>
              </div>
            </div>
          ) : null}

          {saveError ? (
            <div className="skills-detail-banner is-error" data-skill-save-error role="alert">
              <span>{saveError}</span>
              {conflictDoc ? (
                <div className="skills-detail-banner-actions">
                  <button
                    type="button"
                    data-action="skill-drawer-reload-latest"
                    onClick={applyLatestConflict}
                  >{tr('skills.drawerConflictReload')}</button>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="skills-detail-drawer-body">
            {loading ? (
              <LoadingState label={tr('common.loading')} />
            ) : loadError ? (
              <div className="skills-detail-error-state" data-skill-load-error role="alert">
                <p>{loadError}</p>
                <button
                  type="button"
                  data-action="retry-skill-content"
                  onClick={() => { if (skillName) void fetchContent(skillName); }}
                >{tr('skills.drawerRetry')}</button>
              </div>
            ) : doc ? (
              mode === 'preview' ? (
                <div className="skills-detail-preview-wrap" data-skill-preview>
                  {hasMetaChips ? (
                    <section className="skills-detail-frontmatter" data-skill-frontmatter>
                      {parsedMarkdown.frontmatter.description ? (
                        <p className="skills-detail-fm-desc">{parsedMarkdown.frontmatter.description}</p>
                      ) : null}
                      <div className="skills-detail-fm-chips">
                        {parsedMarkdown.frontmatter.name ? (
                          <span><small>name</small><code>{parsedMarkdown.frontmatter.name}</code></span>
                        ) : null}
                        {parsedMarkdown.frontmatter.version ? (
                          <span><small>version</small><code>{parsedMarkdown.frontmatter.version}</code></span>
                        ) : null}
                        {(parsedMarkdown.frontmatter.tags ?? []).map(tag => (
                          <span key={tag} className="skills-detail-fm-tag">{tag}</span>
                        ))}
                      </div>
                    </section>
                  ) : null}
                  {renderedHtml ? (
                    <div
                      className="skills-md-preview"
                      data-skill-markdown-html
                      dangerouslySetInnerHTML={{ __html: renderedHtml }}
                    />
                  ) : (
                    <p className="skills-detail-empty-body">{tr('skills.drawerEmptyBody')}</p>
                  )}
                </div>
              ) : (
                <div className="skills-detail-edit-wrap" data-skill-editor>
                  {overwriteNotice ? (
                    <div className="skills-detail-source-note" data-skill-overwrite-note>
                      {overwriteNotice}
                    </div>
                  ) : null}
                  <textarea
                    className="skills-detail-textarea"
                    data-skill-content-input
                    aria-label={tr('skills.drawerEditorAriaLabel')}
                    spellCheck={false}
                    disabled={saving}
                    value={draft}
                    onChange={event => {
                      setDraft(event.currentTarget.value);
                      if (saveError) setSaveError(null);
                      if (discardIntent) setDiscardIntent(null);
                    }}
                    onKeyDown={event => {
                      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                        event.preventDefault();
                        if (canSave) void handleSave();
                      }
                    }}
                  />
                </div>
              )
            ) : null}
          </div>

          <footer className="skills-detail-drawer-foot">
            <span className="skills-detail-foot-hint">
              {readOnlyNotice ?? tr('skills.updateRestartHint')}
            </span>
            <div className="skills-detail-foot-actions">
              {mode === 'preview' && canEdit && !isDirty ? (
                <button
                  type="button"
                  className="primary"
                  data-action="skill-drawer-start-edit"
                  disabled={loading}
                  onClick={() => setMode('edit')}
                >{tr('skills.drawerEditButton')}</button>
              ) : null}
              {(mode === 'edit' || isDirty) && canEdit ? (
                <>
                  <button
                    type="button"
                    data-action="skill-drawer-revert"
                    disabled={!isDirty || saving}
                    onClick={() => {
                      setDraft(savedContent);
                      setSaveError(null);
                      setConflictDoc(null);
                      setDiscardIntent(null);
                    }}
                  >{tr('skills.drawerRevert')}</button>
                  <button
                    type="button"
                    className="primary"
                    data-action="skill-drawer-save"
                    disabled={!canSave}
                    onClick={() => void handleSave()}
                  >{saving ? tr('skills.saving') : tr('skills.drawerSave')}</button>
                </>
              ) : null}
            </div>
          </footer>
        </article>
      ) : null}
    </ModalDialog>
  );
}
