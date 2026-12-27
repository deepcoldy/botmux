import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { LoadingState } from './dashboard-components.js';
import { requestJson } from './dashboard-api.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { confirm } from './confirm-modal.js';
import { setLeaveGuard } from './leave-guard.js';
import { copyText } from './clipboard.js';
import { useProviderRoster } from './provider-roster.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { useT, useDashboardLocale } from './react-hooks.js';
import {
  CUSTOMIZATION_BLOCK_LABEL_EN,
  CUSTOMIZATION_BLOCK_HINT_EN,
  CUSTOMIZATION_FRAGMENT_LABEL_EN,
  CUSTOMIZATION_GATE_NOTE_EN,
  CUSTOMIZATION_CHANNEL_TITLE_EN,
  CUSTOMIZATION_WECOM_STAGE_BLURB_EN,
  CUSTOMIZATION_SKILL_DESCRIPTION_EN,
  customizationMetaText,
} from './customization-meta-en.js';
import {
  CustomizationScenarioSelector,
  DEFAULT_CUSTOMIZATION_SCENARIO,
  scenarioFromBot,
  scenarioPatchForFragment,
  type CustomizationBotOption,
  type CustomizationScenario,
} from './customization-scenario.js';
import { CustomizationPreviewPanel, channelBadge, type CustomizationPreviewPayload } from './customization-preview-panel.js';

// ─── Types (mirror src/dashboard/customization-api.ts payloads) ──────────────

type FragmentKind = 'editable' | 'placeholder' | 'conditional';
type StageId = 'new' | 'followup' | 'send';
type TabId = StageId | 'skills';
/** Which store the page edits (services/customization-scope.ts). The WeCom one
 *  only exists on the page while the deployment has a WeCom connection. */
type Scope = 'feishu' | 'wecom';

interface StageMeta { id: StageId; label: string; blurb: string }
interface BlockMeta { id: string; label: string; hint?: string }
interface FragmentLocaleState { factory: string; override: string | null }
interface Fragment {
  key: string;
  block: string;
  stage: StageId;
  stages?: StageId[];
  label: string;
  kind: FragmentKind;
  placeholders?: string[];
  gate?: string;
  gateLabel?: string;
  locales: Record<string, FragmentLocaleState>;
  conditionForced?: boolean | null;
  /** Rendered only in this locale (WeCom gateway lines): edited there whatever tab is open. */
  fixedLocale?: string;
}
interface SkillRow {
  name: string;
  description: string;
  factory: string;
  override: string | null;
  disabled: boolean;
}
interface Snapshot {
  id: string;
  at: string;
  label: string;
  summary: { promptKeys: number; skills: number; enabled: boolean };
}
interface CustomizationSnapshotPayload {
  enabled: boolean;
  stages?: StageMeta[];
  blocks?: BlockMeta[];
  fragments: Fragment[];
  skills: SkillRow[];
  history: Snapshot[];
}

function fallbackStages(tr: ReturnType<typeof useT>): StageMeta[] {
  return [
    { id: 'new', label: tr('customization.stage.new.label'), blurb: tr('customization.stage.new.blurb') },
    { id: 'followup', label: tr('customization.stage.followup.label'), blurb: tr('customization.stage.followup.blurb') },
    { id: 'send', label: tr('customization.stage.send.label'), blurb: tr('customization.stage.send.blurb') },
  ];
}

const STAGE_I18N_KEYS: Record<StageId, { label: string; blurb: string }> = {
  new: { label: 'customization.stage.new.label', blurb: 'customization.stage.new.blurb' },
  followup: { label: 'customization.stage.followup.label', blurb: 'customization.stage.followup.blurb' },
  send: { label: 'customization.stage.send.label', blurb: 'customization.stage.send.blurb' },
};

/** The API serves canonical zh stage metadata; re-localize by stable id only
 *  for the English UI so the normal (non-fallback) path is translated while zh
 *  keeps the server values verbatim (and any test/custom metadata). WeCom stage
 *  blurbs differ from Feishu and are translated per scope. Unknown ids pass
 *  through. */
export function localizeStages(stages: StageMeta[], tr: ReturnType<typeof useT>, uiLocale: string, scope: Scope): StageMeta[] {
  if (uiLocale !== 'en') return stages;
  return stages.map((s) => {
    if (!Object.hasOwn(STAGE_I18N_KEYS, s.id)) return s;
    const keys = STAGE_I18N_KEYS[s.id];
    const blurb = scope === 'wecom'
      ? customizationMetaText(CUSTOMIZATION_WECOM_STAGE_BLURB_EN, s.id, tr(keys.blurb), uiLocale)
      : tr(keys.blurb);
    return { ...s, label: tr(keys.label), blurb };
  });
}

function belongsToStage(frag: Fragment, stage: StageId): boolean {
  return frag.stage === stage || (frag.stages ?? []).includes(stage);
}

/** API path for `scope`: the Feishu store keeps the scope-less legacy URLs. */
function czPath(path: string, scope: Scope): string {
  return scope === 'feishu' ? path : `${path}${path.includes('?') ? '&' : '?'}scope=${scope}`;
}

/** JSON write headers for `scope`: the WeCom store is a WeCom surface and its
 *  writes carry the control CSRF token; Feishu writes stay exactly as before. */
function czJsonHeaders(scope: Scope): Record<string, string> {
  return scope === 'feishu'
    ? { 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json', ...controlCsrfHeaders() };
}

/**
 * The tab a scope may show: the built-in Skill section exists only for Feishu,
 * and a stage tab only when the scope lists that stage. Anything else falls back
 * to the first stage.
 */
export function resolveCustomizationTab(tab: TabId, scope: Scope, stageIds: readonly StageId[]): TabId {
  if (tab === 'skills') return scope === 'feishu' ? 'skills' : (stageIds[0] ?? 'new');
  return stageIds.includes(tab) ? tab : (stageIds[0] ?? 'new');
}

/** The locale a fragment row shows and saves. */
function rowLocale(frag: Fragment, locale: string): string {
  return frag.fixedLocale ?? locale;
}

export function formatCustomizationRelTime(
  ts: string,
  tr: ReturnType<typeof useT>,
  nowMs: number = Date.now(),
): string {
  const t = Date.parse(ts);
  if (!t) return ts || '-';
  const sec = Math.max(0, Math.floor((nowMs - t) / 1000));
  if (sec < 60) return tr('customization.rel.seconds', { n: sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return tr('customization.rel.minutes', { n: min });
  const h = Math.floor(min / 60);
  if (h < 24) return tr('customization.rel.hours', { n: h });
  return tr('customization.rel.days', { n: Math.floor(h / 24) });
}

// ─── Fragment editor ─────────────────────────────────────────────────────────

function FragmentRow(props: {
  frag: Fragment;
  locale: string;
  scope: Scope;
  onSaved: (snap: CustomizationSnapshotPayload) => void;
  onError: (msg: string) => void;
  onDirtyChange?: (id: string, dirty: boolean) => void;
  /** In search-results mode show which stage/block the row lives in. */
  stageTag?: string;
  active?: boolean;
  inactiveReason?: string;
  previewDraft?: string;
  onDraftChange?: (key: string, value: string | undefined) => void;
  onConditionDraftChange?: (key: string, value: boolean | null | undefined) => void;
  onScenarioPreview?: (frag: Fragment) => void;
  onActivate?: (key: string) => void;
}) {
  const { frag, scope, onDirtyChange } = props;
  const tr = useT();
  const uiLocale = useDashboardLocale();
  const locale = rowLocale(frag, props.locale);
  // Catalog metadata names follow the Dashboard UI language, not the body
  // editing locale tab (which defaults to zh).
  const fragLabel = customizationMetaText(CUSTOMIZATION_FRAGMENT_LABEL_EN, frag.key, frag.label, uiLocale);
  const gateLabel = frag.gateLabel
    ? customizationMetaText(CUSTOMIZATION_GATE_NOTE_EN, frag.key, frag.gateLabel, uiLocale)
    : undefined;
  const ls = frag.locales[locale] ?? { factory: '', override: null };
  const savedValue = ls.override ?? ls.factory;
  const modified = ls.override !== null;
  const [editing, setEditing] = useState(props.previewDraft !== undefined);
  const [draft, setDraft] = useState(props.previewDraft ?? savedValue);
  const [conditionDraft, setConditionDraft] = useState<boolean | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const taRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setDraft(props.previewDraft ?? ls.override ?? ls.factory);
    setEditing(props.previewDraft !== undefined);
    setConditionDraft(undefined);
  }, [ls.override, ls.factory, locale]);

  const dirtyId = `frag:${frag.key}`;
  const isDirty = editing && draft !== savedValue;
  useEffect(() => {
    onDirtyChange?.(dirtyId, isDirty);
  }, [dirtyId, isDirty, onDirtyChange]);
  useEffect(() => () => { onDirtyChange?.(dirtyId, false); }, [dirtyId, onDirtyChange]);

  const save = async (value: string | null) => {
    setBusy(true);
    try {
      const res = await requestJson(czPath('/api/customization/prompt', scope), {
        method: 'PUT',
        headers: czJsonHeaders(scope),
        body: JSON.stringify({ locale, key: frag.key, value }),
      });
      props.onSaved(res.snapshot);
      props.onDraftChange?.(frag.key, undefined);
      setEditing(false);
    } catch (e: any) {
      props.onError(e?.message ?? tr('customization.error.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const toggleCond = async (value: boolean | null) => {
    setBusy(true);
    setConditionDraft(value);
    props.onConditionDraftChange?.(frag.key, value);
    try {
      const res = await requestJson(czPath('/api/customization/condition', scope), {
        method: 'PUT',
        headers: czJsonHeaders(scope),
        body: JSON.stringify({ key: frag.key, value }),
      });
      props.onSaved(res.snapshot);
    } catch (e: any) { props.onError(e?.message ?? tr('customization.error.saveFailed')); }
    finally {
      props.onConditionDraftChange?.(frag.key, undefined);
      setConditionDraft(undefined);
      setBusy(false);
    }
  };

  // Mirror every local edit into the parent's request-local draft so the live
  // preview sees it and the draft survives the row unmounting (scenario/search
  // filtering). Same convention as the textarea onChange.
  const commitDraft = (next: string) => {
    setDraft(next);
    props.onDraftChange?.(frag.key, next === savedValue ? undefined : next);
  };

  // Insert a {token} at the textarea caret (append when not focused).
  const insertToken = (token: string) => {
    const ta = taRef.current;
    const piece = `{${token}}`;
    if (!ta) { commitDraft(draft + piece); return; }
    const start = ta.selectionStart ?? draft.length;
    const end = ta.selectionEnd ?? draft.length;
    const next = draft.slice(0, start) + piece + draft.slice(end);
    commitDraft(next);
    requestAnimationFrame(() => {
      ta.focus();
      const pos = start + piece.length;
      ta.setSelectionRange(pos, pos);
    });
  };

  const conditionValue = conditionDraft === undefined
    ? (frag.conditionForced === null || frag.conditionForced === undefined ? 'default' : frag.conditionForced ? 'on' : 'off')
    : conditionDraft === null ? 'default' : conditionDraft ? 'on' : 'off';

  return (
    <div
      className={`cz-frag cz-frag-${frag.kind}${modified ? ' cz-mod' : ''}${props.active === false ? ' cz-frag-inactive' : ''}`}
      data-fragment-key={frag.key}
      data-scenario-active={props.active === undefined ? undefined : String(props.active)}
      onMouseEnter={() => props.onActivate?.(frag.key)}
      onFocus={() => props.onActivate?.(frag.key)}
    >
      <div className="cz-frag-bar" />
      <div className="cz-frag-inner">
        <div className="cz-frag-top">
          {props.stageTag ? <span className="cz-stage-tag">{props.stageTag}</span> : null}
          <span className="cz-frag-label">{fragLabel}</span>
          <code className="cz-frag-key">{frag.key}</code>
          <span className="cz-frag-badges">
            {props.active !== undefined ? <span className={`cz-chip ${props.active ? 'cz-chip-active' : 'cz-chip-inactive'}`}>{props.active ? tr('customization.fragment.active') : tr('customization.fragment.inactive')}</span> : null}
            {modified ? <span className="cz-chip cz-chip-mod">{tr('customization.fragment.modified')}</span> : null}
            {frag.fixedLocale ? <span className="cz-chip cz-chip-ph" title={tr('customization.fragment.fixedLocaleTitle')}>{tr('customization.fragment.fixedLocaleBadge', { locale: frag.fixedLocale.toUpperCase() })}</span> : null}
            {frag.kind === 'placeholder' ? <span className="cz-chip cz-chip-ph">{tr('customization.fragment.placeholderBadge', { tokens: (frag.placeholders ?? []).map(p => `{${p}}`).join(' ') })}</span> : null}
            {frag.kind === 'conditional' ? (
              <span className="cz-chip cz-chip-cond">
                {tr('customization.fragment.conditionalLabel')}
                <select
                  className="cz-cond-select"
                  disabled={busy}
                  value={conditionValue}
                  onChange={e => {
                    const v = e.target.value;
                    void toggleCond(v === 'default' ? null : v === 'on');
                  }}
                >
                  <option value="default">{tr('customization.fragment.condDefault')}</option>
                  <option value="on">{tr('customization.fragment.condForceOn')}</option>
                  <option value="off">{tr('customization.fragment.condForceOff')}</option>
                </select>
              </span>
            ) : null}
            {modified ? <button className="cz-link cz-link-reset" disabled={busy} onClick={() => void save(null)}>{tr('customization.fragment.resetFactory')}</button> : null}
          </span>
        </div>
        {gateLabel ? <div className="cz-gate">{tr('customization.fragment.gatePrefix', { gate: gateLabel })}</div> : null}
        {props.active === false && props.inactiveReason ? <div className="cz-inactive-reason"><span>{props.inactiveReason}</span>
          {props.onScenarioPreview && scenarioPatchForFragment(frag.key, frag.block) ? <button type="button" className="cz-link" onClick={() => props.onScenarioPreview?.(frag)}>{tr('customization.fragment.jumpScenario')}</button> : null}
        </div> : null}
        {editing ? (
          <div className="cz-edit">
            {frag.kind === 'placeholder' && (frag.placeholders ?? []).length > 0 ? (
              <div className="cz-tokens">
                <span className="cz-tokens-cap">{tr('customization.fragment.tokensLabel')}</span>
                {(frag.placeholders ?? []).map(p => (
                  <button
                    key={p}
                    type="button"
                    className="cz-token"
                    title={tr('customization.fragment.tokenCopyTitle')}
                    onClick={() => void insertToken(p)}
                    onContextMenu={e => { e.preventDefault(); void copyText(`{${p}}`); }}
                  >
                    {`{${p}}`}
                  </button>
                ))}
              </div>
            ) : null}
            <textarea ref={taRef} className="cz-textarea" value={draft} rows={Math.max(2, Math.ceil(draft.length / 52))} onChange={e => {
              commitDraft(e.target.value);
            }} autoFocus />
            <div className="cz-edit-actions">
              <button className="cz-btn cz-btn-primary" disabled={busy} onClick={() => void save(draft)}>{tr('customization.action.save')}</button>
              <button className="cz-btn cz-btn-ghost" disabled={busy} onClick={() => { setDraft(ls.override ?? ls.factory); props.onDraftChange?.(frag.key, undefined); setEditing(false); }}>{tr('customization.action.cancel')}</button>
              {frag.kind === 'placeholder' ? <span className="cz-hint">{tr('customization.fragment.placeholderHint', { tokens: (frag.placeholders ?? []).map(p => `{${p}}`).join(tr('customization.fragment.placeholderSep')) })}</span> : null}
            </div>
          </div>
        ) : (
          <div className="cz-frag-text" onClick={() => setEditing(true)} title={tr('customization.fragment.clickToEdit')}>
            {ls.override ?? ls.factory}
            <span className="cz-edit-hint">✎</span>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Block group ─────────────────────────────────────────────────────────────

function BlockGroup(props: {
  blockId: string;
  meta?: BlockMeta;
  fragments: Fragment[];
  locale: string;
  scope: Scope;
  onSaved: (snap: CustomizationSnapshotPayload) => void;
  onError: (msg: string) => void;
  onDirtyChange?: (id: string, dirty: boolean) => void;
  stageTagFor?: (f: Fragment) => string | undefined;
  activityFor?: (f: Fragment) => { active?: boolean; reason?: string };
  draftOverrides?: Record<string, string>;
  onDraftChange?: (key: string, value: string | undefined) => void;
  onConditionDraftChange?: (key: string, value: boolean | null | undefined) => void;
  onScenarioPreview?: (frag: Fragment) => void;
  onActivate?: (key: string) => void;
}) {
  const uiLocale = useDashboardLocale();
  const blockLabel = props.meta
    ? customizationMetaText(CUSTOMIZATION_BLOCK_LABEL_EN, props.blockId, props.meta.label, uiLocale)
    : props.blockId;
  const blockHint = props.meta?.hint
    ? customizationMetaText(CUSTOMIZATION_BLOCK_HINT_EN, props.blockId, props.meta.hint, uiLocale)
    : undefined;
  return (
    <div className="cz-block">
      <div className="cz-block-label">
        <span className="cz-block-tag">{blockLabel}</span>
        {blockHint ? <span className="cz-block-hint">{blockHint}</span> : null}
        <span className="cz-block-line" />
      </div>
      {props.fragments.map(f => (
        <FragmentRow
          key={f.key}
          frag={f}
          locale={props.locale}
          scope={props.scope}
          onSaved={props.onSaved}
          onError={props.onError}
          onDirtyChange={props.onDirtyChange}
          stageTag={props.stageTagFor?.(f)}
          active={props.activityFor?.(f).active}
          inactiveReason={props.activityFor?.(f).reason}
          previewDraft={props.draftOverrides?.[f.key]}
          onDraftChange={props.onDraftChange}
          onConditionDraftChange={props.onConditionDraftChange}
          onScenarioPreview={props.onScenarioPreview}
          onActivate={props.onActivate}
        />
      ))}
    </div>
  );
}

// ─── Shared fragment grouping + inactive drawer ─────────────────────────────

interface FragmentListProps {
  fragments: Fragment[];
  blockMeta: Map<string, BlockMeta>;
  locale: string;
  scope: Scope;
  onSaved: (snap: CustomizationSnapshotPayload) => void;
  onError: (msg: string) => void;
  onDirtyChange?: (id: string, dirty: boolean) => void;
  stageTagFor?: (f: Fragment) => string | undefined;
  activityFor?: (f: Fragment) => { active?: boolean; reason?: string };
  draftOverrides?: Record<string, string>;
  onDraftChange?: (key: string, value: string | undefined) => void;
  onConditionDraftChange?: (key: string, value: boolean | null | undefined) => void;
  onScenarioPreview?: (frag: Fragment) => void;
  onActivate?: (key: string) => void;
}

function FragmentBlockList(props: FragmentListProps) {
  const blockIds = Array.from(new Set(props.fragments.map(fragment => fragment.block)));
  return <>{blockIds.map(blockId => <BlockGroup
    key={blockId}
    blockId={blockId}
    meta={props.blockMeta.get(blockId)}
    fragments={props.fragments.filter(fragment => fragment.block === blockId)}
    locale={props.locale}
    scope={props.scope}
    onSaved={props.onSaved}
    onError={props.onError}
    onDirtyChange={props.onDirtyChange}
    stageTagFor={props.stageTagFor}
    activityFor={props.activityFor}
    draftOverrides={props.draftOverrides}
    onDraftChange={props.onDraftChange}
    onConditionDraftChange={props.onConditionDraftChange}
    onScenarioPreview={props.onScenarioPreview}
    onActivate={props.onActivate}
  />)}</>;
}

function InactiveFragmentDrawer(props: FragmentListProps & { scenarioKey: string }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [props.scenarioKey]);
  return (
    <div className="cz-inactive-drawer">
      <button type="button" className="cz-inactive-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <span className={`cz-caret${open ? ' cz-caret-open' : ''}`}>▶</span>
        {tr('customization.inactive.toggle', { count: props.fragments.length })}
        <span>{tr('customization.inactive.collapsedHint')}</span>
      </button>
      {open ? <div className="cz-inactive-body"><FragmentBlockList {...props} /></div> : null}
    </div>
  );
}

// ─── Skill editor ──────────────────────────────────────────────────────────

function SkillRowView(props: {
  skill: SkillRow;
  onSaved: (snap: CustomizationSnapshotPayload) => void;
  onError: (msg: string) => void;
  onDirtyChange?: (id: string, dirty: boolean) => void;
}) {
  const { skill, onDirtyChange } = props;
  const tr = useT();
  const uiLocale = useDashboardLocale();
  const skillDescription = customizationMetaText(CUSTOMIZATION_SKILL_DESCRIPTION_EN, skill.name, skill.description, uiLocale);
  const savedValue = skill.override ?? skill.factory;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(savedValue);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setDraft(skill.override ?? skill.factory); }, [skill.override, skill.factory]);

  const dirtyId = `skill:${skill.name}`;
  const isDirty = draft !== savedValue;
  useEffect(() => {
    onDirtyChange?.(dirtyId, isDirty);
  }, [dirtyId, isDirty, onDirtyChange]);
  useEffect(() => () => { onDirtyChange?.(dirtyId, false); }, [dirtyId, onDirtyChange]);

  const put = async (payload: Record<string, unknown>) => {
    setBusy(true);
    try {
      const { snapshot } = await requestJson<{ snapshot: CustomizationSnapshotPayload }>('/api/customization/skill', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: skill.name, ...payload }),
      });
      if ('body' in payload) {
        // Saving a blank draft on a factory skill leaves the effect's inputs unchanged.
        const row = snapshot.skills.find(s => s.name === skill.name);
        if (row) setDraft(row.override ?? row.factory);
      }
      props.onSaved(snapshot);
    } catch (e: any) { props.onError(e?.message ?? tr('customization.error.saveFailed')); }
    finally { setBusy(false); }
  };

  return (
    <div className={`cz-skill${skill.disabled ? ' cz-skill-off' : ''}`}>
      <div className="cz-skill-head" onClick={() => setOpen(o => !o)}>
        <span className={`cz-caret${open ? ' cz-caret-open' : ''}`}>▶</span>
        <code className="cz-skill-name">{skill.name}</code>
        <span className="cz-skill-desc">{skillDescription}</span>
        <span className="cz-skill-badges">
          {skill.disabled ? <span className="cz-chip cz-chip-off">{tr('customization.skill.disabled')}</span>
            : skill.override !== null ? <span className="cz-chip cz-chip-mod">{tr('customization.skill.modified')}</span>
              : <span className="cz-chip cz-chip-factory">{tr('customization.skill.factory')}</span>}
          {skill.override !== null ? <button className="cz-link cz-link-reset" disabled={busy} onClick={e => { e.stopPropagation(); void put({ body: null }); }}>{tr('customization.skill.resetBody')}</button> : null}
          <button className={`cz-link${skill.disabled ? '' : ' cz-link-danger'}`} disabled={busy} onClick={e => { e.stopPropagation(); void put({ disabled: !skill.disabled }); }}>
            {skill.disabled ? tr('customization.skill.enable') : tr('customization.skill.disable')}
          </button>
        </span>
      </div>
      {open ? (
        <div className="cz-skill-body">
          <textarea className="cz-textarea cz-skill-textarea" value={draft} onChange={e => setDraft(e.target.value)} readOnly={busy} disabled={skill.disabled} rows={12} />
          <div className="cz-edit-actions">
            <button className="cz-btn cz-btn-primary" disabled={busy || skill.disabled} onClick={() => void put({ body: draft })}>{tr('customization.skill.saveBody')}</button>
            <span className="cz-hint">{tr('customization.skill.bodyHint')}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ─── Import modal ────────────────────────────────────────────────────────────

function ImportModal(props: { scope: Scope; onClose: () => void; onApplied: (snap: CustomizationSnapshotPayload) => void; onError: (m: string) => void }) {
  const tr = useT();
  const [json, setJson] = useState('');
  const [preview, setPreview] = useState<any>(null);
  const [pending, setPending] = useState<'preview' | 'apply' | 'file' | null>(null);
  const revision = useRef(0);
  const fileReadSeq = useRef(0);
  useEffect(() => () => { revision.current += 1; }, []);
  const edit = (value: string) => {
    revision.current += 1;
    setJson(value);
    setPreview(null);
    setPending(null);
  };

  const doPreview = async (apply: boolean) => {
    if (pending || (apply && !preview)) return;
    const version = revision.current;
    setPending(apply ? 'apply' : 'preview');
    try {
      const res = await requestJson(czPath('/api/customization/import', props.scope), {
        method: 'POST', headers: czJsonHeaders(props.scope),
        body: JSON.stringify({ json, apply }),
      });
      if (apply) {
        if (res?.applied !== true) throw new Error(tr('customization.import.unconfirmed'));
        props.onApplied(res.snapshot);
        if (version === revision.current) props.onClose();
      } else if (version === revision.current) {
        setPreview(res.preview);
      }
    } catch (e: any) {
      // 过期预览响应属于已被替换的输入，必须静默；确认导入是已发出的写操作，
      // 弹窗即使已关闭（卸载 cleanup 会递增 revision），失败结果也要交给页面提示。
      if (apply || version === revision.current) props.onError(e?.message ?? tr('customization.import.failed'));
    } finally {
      if (version === revision.current) setPending(null);
    }
  };

  const onFile = (f: File) => {
    if (pending === 'apply') return;
    const seq = ++fileReadSeq.current;
    const baseRevision = revision.current + 1;
    // 选择文件的瞬间作废旧差异与在途预览代际；输入文本暂留，读取成功后才替换，
    // 读取失败时恢复已审差异并提示，不清空用户已粘贴的内容。
    revision.current = baseRevision;
    const previousPreview = preview;
    // file-read pending 是写请求 single-flight 的一部分：读取结束前预览/确认按钮
    // 与 doPreview 入口都被 pending 锁住；读取成功经 edit()、失败经 onerror 结束本状态。
    // 选择文件时若 apply 在途已在函数开头早退，因此迟到的 onload 不会清掉在途 apply。
    setPreview(null);
    setPending('file');
    const reader = new FileReader();
    reader.onload = () => {
      if (seq !== fileReadSeq.current || revision.current !== baseRevision) return;
      edit(String(reader.result ?? ''));
    };
    reader.onerror = () => {
      if (seq !== fileReadSeq.current || revision.current !== baseRevision) return;
      setPreview(previousPreview);
      setPending(null);
      props.onError(tr('customization.import.fileReadFailed'));
    };
    reader.readAsText(f);
  };

  return (
    <div className="cz-mask" onClick={e => { if (e.target === e.currentTarget) props.onClose(); }}>
      <div className="cz-modal">
        <header><h3>{tr('customization.import.title')}</h3><button className="cz-x" onClick={props.onClose}>×</button></header>
        <div className="cz-modal-body">
          <label
            className="cz-drop"
            onDragOver={e => e.preventDefault()}
            onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) onFile(f); }}
          >
            {tr('customization.import.dropHint')}
            <input type="file" disabled={pending === 'apply'} accept=".json,application/json" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f); }} />
          </label>
          <textarea className="cz-textarea" placeholder={tr('customization.import.pastePlaceholder')} value={json} rows={6} disabled={pending === 'apply'} onChange={e => edit(e.target.value)} />
          {preview ? (
            <div className="cz-diff">
              <div className="cz-diff-sum">{tr('customization.import.diffSummary', {
                adds: preview.summary.adds,
                replaces: preview.summary.replaces,
                disables: preview.summary.disables,
                removes: preview.summary.removes,
                unchanged: preview.summary.unchanged,
              })}</div>
              {preview.diff.map((d: any, i: number) => (
                <div key={i} className={`cz-diff-row cz-diff-${d.action}`}>
                  <span className="cz-diff-mark">{d.action === 'add' ? '＋' : d.action === 'replace' ? '↻' : d.action === 'disable' ? '⊘' : d.action === 'remove' ? '－' : '＝'}</span>
                  <span className="cz-diff-id">{d.kind}:{d.id}{d.locale ? ` (${d.locale})` : ''}</span>
                  {d.action === 'remove'
                    ? (d.before ? <span className="cz-diff-after">{d.before}</span> : null)
                    : (d.after ? <span className="cz-diff-after">{d.after}</span> : null)}
                </div>
              ))}
            </div>
          ) : null}
        </div>
        <footer>
          <button className="cz-btn cz-btn-ghost" onClick={props.onClose}>{tr('customization.action.cancel')}</button>
          {preview
            ? <button className="cz-btn cz-btn-primary" disabled={!!pending} onClick={() => void doPreview(true)}>{tr('customization.import.confirmBtn')}</button>
            : <button className="cz-btn cz-btn-primary" disabled={!!pending || !json.trim()} onClick={() => void doPreview(false)}>{tr('customization.import.previewBtn')}</button>}
        </footer>
      </div>
    </div>
  );
}

// ─── Page ──────────────────────────────────────────────────────────────────

export function CustomizationPage() {
  const tr = useT();
  // The platform switch exists only while the deployment has a WeCom connection;
  // without one the page is the Feishu page, request for request.
  const { hasWecomBots } = useProviderRoster();
  const [scopeChoice, setScopeChoice] = useState<Scope>('feishu');
  const scope: Scope = hasWecomBots ? scopeChoice : 'feishu';
  // Per scope: the last snapshot (shown at once when switching back), the last
  // load error, and a count of applied mutations — a load that started before
  // the latest mutation landed answers with older state and is dropped.
  const [dataByScope, setDataByScope] = useState<Partial<Record<Scope, CustomizationSnapshotPayload>>>({});
  const [errorByScope, setErrorByScope] = useState<Partial<Record<Scope, string>>>({});
  const mutations = useRef<Record<Scope, number>>({ feishu: 0, wecom: 0 });

  const load = useCallback(async (target: Scope) => {
    const seen = mutations.current[target];
    try {
      const snap = await requestJson(czPath('/api/customization', target));
      if (mutations.current[target] !== seen) return;
      setDataByScope(prev => ({ ...prev, [target]: snap }));
      setErrorByScope(prev => { const next = { ...prev }; delete next[target]; return next; });
    } catch (e: any) {
      if (mutations.current[target] !== seen) return;
      setErrorByScope(prev => ({ ...prev, [target]: e?.message ?? tr('customization.error.loadFailed') }));
    }
  }, [tr]);
  useEffect(() => { void load(scope); }, [load, scope]);

  const commit = useCallback((target: Scope, snap: CustomizationSnapshotPayload) => {
    mutations.current[target] += 1;
    setDataByScope(prev => ({ ...prev, [target]: snap }));
  }, []);

  // Keyed by scope: everything typed, opened or selected under one scope
  // (editors and drafts, dialogs, tab, search) is discarded whenever the
  // effective scope changes — by the switch or by the WeCom roster — so nothing
  // can be saved into the other store.
  return (
    <ScopedCustomization
      key={scope}
      scope={scope}
      hasWecomBots={hasWecomBots}
      data={dataByScope[scope] ?? null}
      loadErr={errorByScope[scope] ?? null}
      commit={commit}
      onScope={setScopeChoice}
    />
  );
}

function ScopedCustomization(props: {
  scope: Scope;
  hasWecomBots: boolean;
  data: CustomizationSnapshotPayload | null;
  loadErr: string | null;
  commit: (scope: Scope, snap: CustomizationSnapshotPayload) => void;
  onScope: (scope: Scope) => void;
}) {
  const { scope, hasWecomBots, data, loadErr } = props;
  const tr = useT();
  const uiLocale = useDashboardLocale();
  const [toast, setToast] = useState<string | null>(null);
  const [locale, setLocale] = useState<string>('zh');
  const [tab, setTab] = useState<TabId>('new');
  const [query, setQuery] = useState('');
  const [showImport, setShowImport] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [scenario, setScenario] = useState<CustomizationScenario>(DEFAULT_CUSTOMIZATION_SCENARIO);
  const [previewByStage, setPreviewByStage] = useState<Partial<Record<StageId, CustomizationPreviewPayload>>>({});
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [draftOverrides, setDraftOverrides] = useState<Record<string, string>>({});
  const [draftConditions, setDraftConditions] = useState<Record<string, boolean | null>>({});
  const [bots, setBots] = useState<CustomizationBotOption[]>([]);
  const [selectedBot, setSelectedBot] = useState('');
  const [activeFragment, setActiveFragment] = useState<string | null>(null);
  const [mobilePane, setMobilePane] = useState<'edit' | 'preview'>('edit');
  const previewRevision = useRef(0);
  const previewStarted = useRef(false);
  const dirtyKeysRef = useRef<Set<string>>(new Set());
  const [dirtyCount, setDirtyCount] = useState(0);
  const discardConfirmingRef = useRef(false);
  const reportDirty = useCallback((id: string, dirty: boolean) => {
    const set = dirtyKeysRef.current;
    const had = set.has(id);
    if (dirty === had) return;
    if (dirty) set.add(id);
    else set.delete(id);
    setDirtyCount(set.size);
  }, []);
  // Confirm dialogs opened under this scope are withdrawn when it goes away.
  const dialogs = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    dialogs.current = controller;
    return () => controller.abort();
  }, []);
  // Parent drafts are authoritative for unsaved text and outlive row unmount.
  const hasUnsavedDrafts = dirtyCount > 0 || Object.keys(draftOverrides).length > 0;
  useEffect(() => {
    if (!hasUnsavedDrafts) return;
    const cleanup = setLeaveGuard(() => ({
      title: tr('workspaceAgents.discardTitle'),
      message: tr('workspaceAgents.discard'),
      confirmLabel: tr('workspaceAgents.discardConfirm'),
    }));
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const hasWindowEvents = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    if (hasWindowEvents) window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      cleanup();
      if (hasWindowEvents) window.removeEventListener?.('beforeunload', onBeforeUnload);
    };
  }, [hasUnsavedDrafts, tr]);
  const ask = async (options: Parameters<typeof confirm>[0]): Promise<boolean> => {
    const signal = dialogs.current?.signal;
    return await confirm({ ...options, signal }) && !signal?.aborted;
  };
  const clearDrafts = useCallback(() => {
    setDraftOverrides({});
    setDraftConditions({});
  }, []);
  const changeDraft = useCallback((key: string, value: string | undefined) => {
    setDraftOverrides(previous => {
      const next = { ...previous };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return next;
    });
  }, []);
  const changeConditionDraft = useCallback((key: string, value: boolean | null | undefined) => {
    setDraftConditions(previous => {
      const next = { ...previous };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return next;
    });
  }, []);
  const switchWithGuard = (apply: () => void) => {
    // Parent-held drafts survive a row unmount (scenario/search filtering), so
    // the guard must also consider them rather than only mounted-row dirty ids.
    if (dirtyKeysRef.current.size === 0 && Object.keys(draftOverrides).length === 0) {
      apply();
      return;
    }
    if (discardConfirmingRef.current) return;
    discardConfirmingRef.current = true;
    void ask({
      title: tr('workspaceAgents.discardTitle'),
      message: tr('workspaceAgents.discard'),
      confirmLabel: tr('workspaceAgents.discardConfirm'),
      danger: true,
    }).then(ok => {
      discardConfirmingRef.current = false;
      if (ok) { clearDrafts(); apply(); }
    });
  };

  const { commit } = props;
  const setData = useCallback((snap: CustomizationSnapshotPayload) => commit(scope, snap), [commit, scope]);
  const flash = useCallback((m: string) => { setToast(m); window.setTimeout(() => setToast(null), 2400); }, []);
  const onError = useCallback((m: string) => flash(`⚠ ${m}`), [flash]);
  const onSaved = useCallback((snap: CustomizationSnapshotPayload) => {
    setData(snap);
    flash(scope === 'wecom' ? tr('customization.toast.savedWecom') : tr('customization.toast.savedFeishu'));
  }, [flash, setData, scope, tr]);

  const post = async (path: string, body?: unknown) => {
    try {
      const res = await requestJson(czPath(path, scope), { method: 'POST', headers: czJsonHeaders(scope), body: body ? JSON.stringify(body) : undefined });
      if (res.snapshot) setData(res.snapshot);
      return res;
    } catch (e: any) { onError(e?.message ?? tr('customization.error.operationFailed')); }
  };

  const setEnabled = async (enabled: boolean) => {
    try {
      const res = await requestJson(czPath('/api/customization/enabled', scope), { method: 'PUT', headers: czJsonHeaders(scope), body: JSON.stringify({ enabled }) });
      setData(res.snapshot);
      flash(enabled ? tr('customization.toast.enabled') : tr('customization.toast.disabled'));
    } catch (e: any) { onError(e?.message ?? tr('customization.error.operationFailed')); }
  };

  const stages = data?.stages?.length ? localizeStages(data.stages, tr, uiLocale, scope) : fallbackStages(tr);
  const blockMeta = useMemo(() => new Map((data?.blocks ?? []).map(b => [b.id, b])), [data]);
  const stageLabel = useMemo(() => new Map(stages.map(s => [s.id, s.label])), [stages]);

  // Number of modified fragments per stage (counts cross-listed in each), for
  // tab badges.
  const modifiedCountByStage = useMemo(() => {
    const m: Record<StageId, number> = { new: 0, followup: 0, send: 0 };
    for (const f of data?.fragments ?? []) {
      if (f.locales[rowLocale(f, locale)]?.override == null) continue;
      if (belongsToStage(f, 'new')) m.new += 1;
      if (belongsToStage(f, 'followup')) m.followup += 1;
      if (belongsToStage(f, 'send')) m.send += 1;
    }
    return m;
  }, [data, locale]);
  const skillsModified = (data?.skills ?? []).filter(s => s.override !== null || s.disabled).length;

  // Global search across every stage: match label / key / current text.
  const searchResults = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    return (data?.fragments ?? []).filter(f => {
      const ls = f.locales[rowLocale(f, locale)] ?? { factory: '', override: null };
      const enLabel = customizationMetaText(CUSTOMIZATION_FRAGMENT_LABEL_EN, f.key, '', 'en');
      return f.label.toLowerCase().includes(q)
        || enLabel.toLowerCase().includes(q)
        || f.key.toLowerCase().includes(q)
        || (ls.override ?? ls.factory).toLowerCase().includes(q);
    });
  }, [query, data, locale]);

  const searching = query.trim().length > 0;
  const wecom = scope === 'wecom';
  const activeTab = resolveCustomizationTab(tab, scope, stages.map(st => st.id));

  useEffect(() => {
    if (wecom) return;
    let alive = true;
    void requestJson<{ bots?: any[] }>('/api/bots').then(result => {
      if (!alive) return;
      const rows = Array.isArray(result.bots) ? result.bots : [];
      setBots(rows.map(bot => ({
        larkAppId: String(bot.larkAppId), botName: String(bot.botName ?? bot.larkAppId),
        displayName: typeof bot.displayName === 'string' ? bot.displayName : null,
        cliId: typeof bot.cliId === 'string' ? bot.cliId : undefined,
        replyDelivery: bot.replyDelivery === 'transcript' || bot.replyDelivery === 'send' ? bot.replyDelivery : null,
        replyDeliveryDefault: bot.replyDeliveryDefault === 'transcript' || bot.replyDeliveryDefault === 'send' ? bot.replyDeliveryDefault : null,
        promptInjection: bot.promptInjection === 'none' || bot.promptInjection === 'default' ? bot.promptInjection : undefined,
        triggerUserAuth: bot.triggerUserAuth && typeof bot.triggerUserAuth === 'object'
          ? { enabled: bot.triggerUserAuth.enabled === true, tools: Array.isArray(bot.triggerUserAuth.tools) ? bot.triggerUserAuth.tools.filter((tool: unknown) => typeof tool === 'string') : [] }
          : null,
        larkToolBinding: typeof bot.larkToolBinding === 'boolean' ? bot.larkToolBinding : undefined,
        summaryMemory: bot.summaryMemory === true,
        summaryMemoryPath: typeof bot.summaryMemoryPath === 'string' ? bot.summaryMemoryPath : undefined,
      })));
    }).catch(() => { /* The selector remains usable without the optional roster. */ });
    return () => { alive = false; };
  }, [wecom]);

  const stageIdsKey = stages.map(stage => stage.id).join(',');
  useEffect(() => {
    if (!data || activeTab === 'skills') return;
    const revision = ++previewRevision.current;
    const controller = new AbortController();
    const targetStages = (searching ? stages.map(stage => stage.id) : [activeTab]) as StageId[];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      setPreviewLoading(true);
      try {
        const results = await Promise.all(targetStages.map(stage => requestJson<CustomizationPreviewPayload>(czPath('/api/customization/preview', scope), {
          method: 'POST',
          headers: czJsonHeaders(scope),
          signal: controller.signal,
          body: JSON.stringify({ stage, locale, scenario, draftOverrides, draftConditions }),
        })));
        if (revision !== previewRevision.current) return;
        setPreviewByStage(previous => {
          const next = { ...previous };
          results.forEach(result => { next[result.stage] = result; });
          return next;
        });
        setPreviewError(null);
      } catch (error: any) {
        if (revision !== previewRevision.current || controller.signal.aborted) return;
        setPreviewError(error?.message ?? tr('customization.error.previewFailed'));
      } finally {
        if (revision === previewRevision.current) setPreviewLoading(false);
      }
    };
    if (previewStarted.current) timer = setTimeout(() => { void run(); }, 200);
    else { previewStarted.current = true; void run(); }
    return () => {
      if (timer) clearTimeout(timer);
      controller.abort();
    };
  }, [data, activeTab, scope, locale, scenario, draftOverrides, draftConditions, searching, stageIdsKey]);

  const currentPreview = activeTab === 'skills' ? null : (previewByStage[activeTab] ?? null);
  const activityFor = useCallback((fragment: Fragment): { active?: boolean; reason?: string } => {
    const relevant = [fragment.stage, ...(fragment.stages ?? [])];
    if (!searching && activeTab !== 'skills') {
      const preview = previewByStage[activeTab];
      if (!preview || !relevant.includes(activeTab)) return {};
      return preview.activeKeys.includes(fragment.key)
        ? { active: true }
        : { active: false, reason: preview.inactiveReasons[fragment.key] };
    }
    const evaluations = relevant.map(stage => previewByStage[stage]);
    if (evaluations.some(preview => preview?.activeKeys.includes(fragment.key))) return { active: true };
    const current = activeTab !== 'skills' ? previewByStage[activeTab] : null;
    const fallback = current && activeTab !== 'skills' && relevant.includes(activeTab) ? current : evaluations.find(Boolean);
    if (!fallback) return {};
    return { active: false, reason: fallback.inactiveReasons[fragment.key] };
  }, [activeTab, previewByStage, searching]);

  const onScenarioPreview = useCallback((fragment: Fragment) => {
    const patch = scenarioPatchForFragment(fragment.key, fragment.block);
    if (!patch) return;
    setScenario(previous => ({ ...previous, ...patch }));
    setSelectedBot('');
    setTab(fragment.stage);
  }, []);

  // Only with a WeCom connection: the switch (and its own style block, so the
  // Feishu-only page keeps exactly its markup).
  const scopeTabs = hasWecomBots ? (
    <>
      <style>{SCOPE_CSS}</style>
      <div className="cz-scope-tabs" role="tablist" aria-label={tr('customization.scope.ariaLabel')}>
        {([['feishu', tr('customization.scope.feishu')], ['wecom', tr('customization.scope.wecom')]] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={scope === id}
            className={`cz-scope-tab${scope === id ? ' cz-scope-tab-on' : ''}`}
            onClick={() => { if (id !== scope) switchWithGuard(() => props.onScope(id)); }}
          >
            {label}
          </button>
        ))}
      </div>
    </>
  ) : null;

  if (loadErr) return <div className="cz-page">{scopeTabs}<div className="cz-error">{tr('customization.error.loadFailedDetail', { error: loadErr })}</div></div>;
  if (!data) {
    return hasWecomBots
      ? <section className="cz-page">{scopeTabs}<LoadingState label={tr('customization.loading')} /></section>
      : <LoadingState label={tr('customization.loading')} />;
  }

  const activeStage = stages.find(s => s.id === activeTab);
  const stageFragments = activeTab === 'skills' ? [] : data.fragments.filter(fragment => belongsToStage(fragment, activeTab));
  const fragmentByKey = new Map(data.fragments.map(fragment => [fragment.key, fragment]));
  const activeFragments = currentPreview
    ? currentPreview.activeKeys.map(key => fragmentByKey.get(key)).filter((fragment): fragment is Fragment => !!fragment)
    : stageFragments;
  const activeKeySet = new Set(activeFragments.map(fragment => fragment.key));
  const inactiveFragments = currentPreview ? stageFragments.filter(fragment => !activeKeySet.has(fragment.key)) : [];
  const activeChannelGroups: Array<{ id: string; label: string; kind: 'system-prompt' | 'hook-additional-context' | 'pty-inline' | 'terminal-echo'; fragments: Fragment[] }> = currentPreview
    ? currentPreview.channels.map(item => ({
      id: item.id,
      label: customizationMetaText(CUSTOMIZATION_CHANNEL_TITLE_EN, item.label, item.label, uiLocale),
      kind: item.channelKind,
      fragments: item.fragmentKeys.map(key => fragmentByKey.get(key)).filter((fragment): fragment is Fragment => !!fragment),
    })).filter(group => group.fragments.length > 0)
    : [{ id: 'all', label: tr('customization.channel.allPending'), kind: 'pty-inline', fragments: activeFragments }];
  const groupedActiveKeys = new Set(activeChannelGroups.flatMap(group => group.fragments.map(fragment => fragment.key)));
  const ungrouped = activeFragments.filter(fragment => !groupedActiveKeys.has(fragment.key));
  if (ungrouped.length) activeChannelGroups.push({ id: 'other', label: tr('customization.channel.otherActive'), kind: 'pty-inline', fragments: ungrouped });
  const fragmentListShared: Omit<FragmentListProps, 'fragments' | 'stageTagFor'> = {
    blockMeta, locale, scope, onSaved, onError, onDirtyChange: reportDirty,
    activityFor, draftOverrides, onDraftChange: changeDraft, onConditionDraftChange: changeConditionDraft,
    onScenarioPreview, onActivate: setActiveFragment,
  };
  const hasPreviewDrafts = Object.keys(draftOverrides).length + Object.keys(draftConditions).length > 0;
  const scenarioKey = JSON.stringify(scenario);

  return (
    <section className="cz-page">
      <style>{PAGE_CSS}</style>

      <div className="cz-head">
        <div>
          <h1>{tr('customization.title')}</h1>
          {wecom
            ? <p>{tr('customization.subtitleWecomPrefix')}<b>{tr('customization.subtitleWecomStrong')}</b>{tr('customization.subtitleWecomSuffix')}</p>
            : <p>{tr('customization.subtitleFeishuPrefix')}<b>{tr('customization.subtitleFeishuStrong')}</b>{tr('customization.subtitleFeishuSuffix')}</p>}
        </div>
      </div>

      {scopeTabs}
      {wecom ? <p className="cz-scope-note">{tr('customization.scopeNoteWecom')}</p> : null}

      {/* master switch */}
      <div className="cz-master">
        <div className="cz-master-txt">
          <b>{wecom ? tr('customization.master.enableWecom') : tr('customization.master.enableFeishu')}</b>
          <span>{wecom
            ? tr('customization.master.descWecom')
            : tr('customization.master.descFeishu')}</span>
        </div>
        <label className="toggle-row cz-master-switch">
          <input type="checkbox" checked={data.enabled} onChange={e => void setEnabled(e.currentTarget.checked)} />
          <span className="switch" aria-hidden="true" />
        </label>
      </div>

      <div className={`cz-dim${data.enabled ? '' : ' cz-dim-off'}`}>

        {/* primary stage tabs + skills */}
        <div className="cz-tabs" role="tablist">
          {stages.map(s => (
            <button
              key={s.id}
              role="tab"
              className={`cz-stage-tab${activeTab === s.id ? ' cz-stage-tab-on' : ''}`}
              onClick={() => { if (s.id !== activeTab) switchWithGuard(() => setTab(s.id)); }}
            >
              {s.label}
              {modifiedCountByStage[s.id] > 0 ? <span className="cz-tab-badge">{modifiedCountByStage[s.id]}</span> : null}
            </button>
          ))}
          {wecom ? null : (
            <>
              <span className="cz-tabs-sep" />
              <button
                role="tab"
                className={`cz-stage-tab${activeTab === 'skills' ? ' cz-stage-tab-on' : ''}`}
                onClick={() => { if (activeTab !== 'skills') switchWithGuard(() => setTab('skills')); }}
              >
                {tr('customization.tab.skills')}
                {skillsModified > 0 ? <span className="cz-tab-badge">{skillsModified}</span> : null}
              </button>
            </>
          )}
        </div>

        {/* secondary row: locale + search + actions */}
        <div className="cz-toolbar">
          {activeTab !== 'skills' ? (
            <>
              <div className="cz-locale-tabs">
                {Object.keys(data.fragments[0]?.locales ?? { zh: 0, en: 0 }).map(loc => (
                  <button key={loc} className={`cz-tab${locale === loc ? ' cz-tab-on' : ''}`} onClick={() => { if (loc !== locale) switchWithGuard(() => setLocale(loc)); }}>{loc.toUpperCase()}</button>
                ))}
              </div>
              <input
                className="cz-search"
                type="search"
                placeholder={tr('customization.search.placeholder')}
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
            </>
          ) : <div className="cz-toolbar-spacer" />}
          <div className="cz-toolbar-spacer" />
          <button className="cz-btn cz-btn-ghost" onClick={() => setShowHistory(h => !h)}>{tr('customization.toolbar.history', { count: data.history.length })}</button>
          <a className="cz-btn cz-btn-ghost" href={czPath('/api/customization/export', scope)} download>{tr('customization.toolbar.export')}</a>
          <button className="cz-btn cz-btn-ghost" onClick={() => setShowImport(true)}>{tr('customization.toolbar.import')}</button>
          <button className="cz-btn cz-btn-danger" onClick={async () => { if (await ask({ title: tr('customization.toolbar.resetAll'), message: wecom ? tr('customization.resetAll.messageWecom') : tr('customization.resetAll.messageFeishu'), danger: true, confirmLabel: tr('customization.fragment.resetFactory') })) { await post('/api/customization/reset-all'); flash(tr('customization.toast.resetAllDone')); } }}>{tr('customization.toolbar.resetAll')}</button>
        </div>

        {showHistory ? (
          <div className="cz-section">
            <header><span className="cz-dot" /><h2>{tr('customization.history.title')}</h2><span className="cz-sub">{tr('customization.history.sub')}</span></header>
            <div className="cz-section-body">
              {data.history.length === 0 ? <div className="cz-hint">{tr('customization.history.empty')}</div> : data.history.map(s => (
                <div key={s.id} className="cz-hist-row">
                  <span className="cz-hist-when">{formatCustomizationRelTime(s.at, tr)}</span>
                  <span className="cz-hist-label">{s.label}</span>
                  <span className="cz-hist-sum">{tr('customization.history.summary', { prompts: s.summary.promptKeys, skills: s.summary.skills, state: s.summary.enabled ? 'on' : 'off' })}</span>
                  <button className="cz-link" onClick={async () => { if (await ask({ title: tr('customization.history.rollbackTitle'), message: tr('customization.history.rollbackMessage'), confirmLabel: tr('customization.history.rollbackConfirm') })) { await post('/api/customization/rollback', { id: s.id }); flash(tr('customization.toast.rolledBack')); } }}>{tr('customization.history.rollbackBtn')}</button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {activeTab !== 'skills' ? (
          <>
            <CustomizationScenarioSelector
              value={scenario}
              onChange={next => { setSelectedBot(''); setScenario(next); }}
              stage={activeTab}
              scope={scope}
              bots={bots}
              selectedBot={selectedBot}
              onBot={bot => { setScenario(current => scenarioFromBot(current, bot)); setSelectedBot(bot.larkAppId); }}
              pathSummary={currentPreview?.pathSummary}
              loading={previewLoading}
            />
            <div className="cz-mobile-workbench-tabs" role="tablist" aria-label={tr('customization.workbench.ariaLabel')}>
              <button type="button" role="tab" aria-selected={mobilePane === 'edit'} onClick={() => setMobilePane('edit')}>{tr('customization.workbench.editTab')}</button>
              <button type="button" role="tab" aria-selected={mobilePane === 'preview'} onClick={() => setMobilePane('preview')}>{tr('customization.workbench.previewTab')}</button>
            </div>
            <div className="cz-workbench">
              <div className={`cz-editor-pane${mobilePane === 'preview' ? ' cz-narrow-hidden' : ''}`}>
                {!searching && activeStage ? <p className="cz-stage-blurb">{activeStage.blurb}</p> : null}
                {searching ? (
                  <div className="cz-section">
                    <header><span className="cz-dot" /><h2>{tr('customization.search.title')}</h2><span className="cz-sub">{tr('customization.search.sub', { count: searchResults!.length, locale: locale.toUpperCase() })}</span></header>
                    <div className="cz-section-body">
                      {searchResults!.length === 0 ? <div className="cz-hint">{tr('customization.search.empty')}</div> : <FragmentBlockList
                        {...fragmentListShared}
                        fragments={searchResults!}
                        stageTagFor={fragment => stageLabel.get(fragment.stage) ?? fragment.stage}
                      />}
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="cz-section cz-active-section">
                      <header><span className="cz-dot" /><h2>{tr('customization.active.title', { count: activeFragments.length })}</h2><span className="cz-sub">{tr('customization.active.sub')}</span></header>
                      <div className="cz-section-body">
                        {activeFragments.length === 0 ? <div className="cz-hint">{tr('customization.active.empty')}</div> : activeChannelGroups.map(group => (
                          <div className="cz-active-channel" key={group.id} data-active-channel={group.id}>
                            <div className="cz-active-channel-head">
                              {group.id !== 'all' ? <span className={`cz-channel-badge cz-channel-${group.kind}`}>{channelBadge(group.kind, tr)}</span> : null}
                              <b>{group.label}</b><span>{tr('customization.active.count', { count: group.fragments.length })}</span>
                            </div>
                            <FragmentBlockList {...fragmentListShared} fragments={group.fragments} />
                          </div>
                        ))}
                      </div>
                    </div>
                    <InactiveFragmentDrawer
                      key={`${activeTab}:${scenarioKey}`}
                      {...fragmentListShared}
                      fragments={inactiveFragments}
                      scenarioKey={scenarioKey}
                    />
                  </>
                )}
                <div className="cz-legend">
                  <span><i className="cz-sq cz-sq-editable" />{tr('customization.legend.editable')}</span>
                  <span><i className="cz-sq cz-sq-conditional" />{tr('customization.legend.conditional')}</span>
                  <span className="cz-chip cz-chip-ph" style={{ fontSize: 10 }}>{tr('customization.legend.placeholderChip')}</span> {tr('customization.legend.placeholderDesc')}
                  <span className="cz-hint">{tr('customization.legend.gateHint')}</span>
                </div>
                {wecom
                  ? <div className="cz-callout">{tr('customization.callout.wecom')}</div>
                  : <div className="cz-callout">{tr('customization.callout.feishuPrefix')}<code>botmux send</code>{tr('customization.callout.feishuSuffix')}</div>}
              </div>
              <CustomizationPreviewPanel
                preview={currentPreview}
                loading={previewLoading}
                error={previewError}
                hasDrafts={hasPreviewDrafts}
                activeFragment={activeFragment}
                narrowHidden={mobilePane !== 'preview'}
              />
            </div>
          </>
        ) : (
          /* skills tab */
          <div className="cz-section">
            <header>
              <span className="cz-dot" /><h2>{tr('customization.skills.title')}</h2>
              <span className="cz-sub">{tr('customization.skills.sub', { total: data.skills.length, modified: skillsModified })}</span>
            </header>
            <div className="cz-section-body">
              {data.skills.map(s => <SkillRowView key={s.name} skill={s} onSaved={onSaved} onError={onError} onDirtyChange={reportDirty} />)}
            </div>
          </div>
        )}

      </div>

      {toast ? <div className="cz-toast">{toast}</div> : null}
      {showImport ? <ImportModal scope={scope} onClose={() => setShowImport(false)} onApplied={onSaved} onError={onError} /> : null}
    </section>
  );
}

export function renderCustomizationPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <CustomizationPage />);
}

// ─── Scoped CSS (uses shared design tokens; cz- prefix avoids collisions) ────

/** Platform switch styles; rendered only with the switch itself. */
const SCOPE_CSS = `
.cz-scope-tabs{display:inline-flex;gap:2px;margin:16px 0 0;background:var(--surface-muted);border:1px solid var(--border-soft);border-radius:12px;padding:3px;}
.cz-scope-tab{border:none;background:none;color:var(--muted);padding:7px 18px;border-radius:9px;cursor:pointer;font-size:13.5px;font-weight:600;font-family:inherit;min-height:0;}
.cz-scope-tab:hover{color:var(--accent-strong);}
.cz-scope-tab-on{background:var(--surface);color:var(--fg);box-shadow:var(--shadow);}
.cz-scope-note{margin:10px 2px 0;color:var(--muted);font-size:12.5px;}
@media (max-width:640px){
  .cz-scope-tabs{display:flex;}
  .cz-scope-tab{flex:1;}
}
`;

const PAGE_CSS = `
.cz-page{max-width:1560px;padding:20px 22px 0;}
.cz-head h1{font-size:22px;margin:0 0 4px;font-weight:680;}
.cz-head p{margin:0;color:var(--muted);font-size:13.5px;max-width:72ch;}
.cz-error{color:var(--danger);padding:20px;}
.cz-master{margin:18px 0 16px;display:flex;align-items:center;gap:16px;padding:14px 18px;border:1px solid var(--border-soft);border-radius:var(--radius);background:linear-gradient(100deg,var(--accent-soft),transparent 70%);}
.cz-master-txt{flex:1;min-width:0;}
.cz-master-txt b{font-size:14.5px;}
.cz-master-txt span{display:block;color:var(--muted);font-size:12.5px;margin-top:2px;}
.cz-master-switch{flex:none;padding:0;margin:0;align-items:center;}
.cz-dim{transition:opacity .2s,filter .2s;}
.cz-dim-off{opacity:.45;filter:grayscale(.5);pointer-events:none;}

/* primary stage tabs */
.cz-tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:12px;}
.cz-stage-tab{border:1px solid var(--border-soft);background:var(--surface);color:var(--muted);border-radius:12px;padding:9px 18px;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;gap:8px;min-height:0;transition:all .15s;}
.cz-stage-tab:hover{border-color:var(--accent);color:var(--accent-strong);}
.cz-stage-tab-on{background:var(--accent-fill,var(--accent));border-color:var(--accent);color:var(--on-accent);box-shadow:var(--shadow);}
.cz-stage-tab-on:hover{color:var(--on-accent);}
.cz-tab-badge{background:var(--warning-soft);color:var(--warning);border-radius:999px;font-size:11px;font-weight:700;min-width:18px;height:18px;line-height:18px;text-align:center;padding:0 5px;}
.cz-stage-tab-on .cz-tab-badge{background:rgba(0,0,0,.18);color:inherit;}
.cz-tabs-sep{width:1px;align-self:stretch;background:var(--border-soft);margin:2px 6px;}
.cz-stage-blurb{margin:0 2px 14px;color:var(--muted);font-size:12.5px;}

.cz-toolbar{display:flex;align-items:center;gap:8px;margin-bottom:14px;flex-wrap:wrap;}
.cz-locale-tabs{display:flex;gap:2px;background:var(--surface-muted);border:1px solid var(--border-soft);border-radius:10px;padding:2px;}
.cz-tab{border:none;background:none;color:var(--muted);padding:5px 12px;border-radius:8px;cursor:pointer;font-size:12.5px;font-family:inherit;min-height:0;}
.cz-tab-on{background:var(--surface);color:var(--fg);font-weight:600;box-shadow:var(--shadow);}
.cz-search{flex:0 1 280px;min-width:160px;height:32px;border:1px solid var(--border);background:var(--surface);border-radius:10px;padding:0 12px;font-size:12.5px;color:var(--fg);font-family:inherit;}
.cz-search:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft);}
.cz-toolbar-spacer{flex:1;}
.cz-btn{border:none;border-radius:10px;height:32px;padding:0 13px;font-size:12.5px;font-weight:600;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;gap:6px;text-decoration:none;}
.cz-btn-primary{background:var(--accent-fill,var(--accent));color:var(--on-accent);}
.cz-btn-ghost{background:var(--surface);border:1px solid var(--border);color:var(--fg);}
.cz-btn-ghost:hover{border-color:var(--accent);color:var(--accent-strong);}
.cz-btn-danger{background:var(--danger-soft);color:var(--danger);}
.cz-btn:disabled{opacity:.5;cursor:default;}
.cz-section{background:var(--surface);border:1px solid var(--border-soft);border-radius:var(--radius);margin-bottom:18px;overflow:hidden;box-shadow:var(--shadow);}
.cz-section > header{display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid var(--border-soft);}
.cz-dot{width:7px;height:7px;border-radius:50%;background:var(--accent);flex:none;}
.cz-section > header h2{font-size:15px;margin:0;font-weight:640;}
.cz-section > header .cz-sub{color:var(--faint);font-size:12px;margin-left:auto;}
.cz-section-body{padding:10px 18px 16px;}

/* cross-stage shared blocks */
.cz-cross-head{margin:16px 0 4px;padding:6px 10px;border-left:3px solid var(--border);color:var(--faint);font-size:11.5px;}
.cz-cross:first-child .cz-cross-head{margin-top:2px;}

.cz-legend{display:flex;flex-wrap:wrap;gap:14px;align-items:center;padding:10px 2px 4px;color:var(--muted);font-size:11.5px;}
.cz-legend span{display:inline-flex;align-items:center;gap:6px;}
.cz-sq{width:10px;height:10px;border-radius:3px;display:inline-block;}
.cz-sq-editable{background:var(--accent);}
.cz-sq-conditional{background:var(--warning);}
.cz-callout{background:var(--warning-soft);border:1px solid color-mix(in srgb,var(--warning) 30%,transparent);border-radius:10px;padding:9px 13px;color:var(--warning);font-size:12px;margin:8px 0 0;}
.cz-callout code{background:rgba(0,0,0,.08);padding:0 4px;border-radius:4px;}
.cz-block{margin-bottom:12px;}
.cz-block-label{display:flex;align-items:baseline;gap:8px;margin:14px 0 6px;flex-wrap:wrap;}
.cz-block-tag{font-family:var(--mono);font-size:11.5px;color:var(--accent-strong);background:var(--accent-soft);padding:2px 9px;border-radius:6px;white-space:nowrap;}
.cz-block-hint{color:var(--faint);font-size:11.5px;}
.cz-block-line{flex:1;min-width:40px;height:1px;background:var(--border-soft);align-self:center;}
.cz-frag{border:1px solid transparent;border-radius:10px;padding:8px 10px;margin:3px 0;position:relative;}
.cz-frag-bar{position:absolute;left:0;top:8px;bottom:8px;width:3px;border-radius:3px;}
.cz-frag-editable .cz-frag-bar,.cz-frag-placeholder .cz-frag-bar{background:var(--accent);}
.cz-frag-conditional .cz-frag-bar{background:var(--warning);}
.cz-frag-inner{padding-left:12px;}
.cz-frag-top{display:flex;align-items:center;gap:8px;margin-bottom:3px;flex-wrap:wrap;}
.cz-stage-tag{font-size:10px;font-weight:700;color:var(--accent-strong);background:var(--accent-soft);border-radius:6px;padding:1px 7px;white-space:nowrap;}
.cz-frag-label{font-size:12.5px;font-weight:600;}
.cz-frag-key{font-family:var(--mono);font-size:10.5px;color:var(--faint);}
.cz-frag-badges{margin-left:auto;display:flex;gap:6px;align-items:center;}
.cz-chip{font-size:10.5px;padding:2px 8px;border-radius:999px;font-weight:600;white-space:nowrap;}
.cz-chip-mod{background:var(--warning-soft);color:var(--warning);}
.cz-chip-factory{background:var(--surface-muted);color:var(--faint);border:1px solid var(--border-soft);}
.cz-chip-off{background:var(--danger-soft);color:var(--danger);}
.cz-chip-ph{background:var(--accent-soft);color:var(--accent-strong);}
.cz-chip-cond{background:var(--accent-soft);color:var(--accent-strong);display:inline-flex;align-items:center;gap:6px;}
.cz-cond-select{border:1px solid var(--border);background:var(--surface);color:var(--fg);border-radius:6px;font-size:11px;padding:1px 4px;font-family:inherit;}
.cz-gate{font-size:11px;color:var(--faint);margin:0 0 4px;}
.cz-link{background:none;border:none;color:var(--accent);cursor:pointer;font-size:12px;font-family:inherit;padding:2px 4px;border-radius:6px;min-height:0;}
.cz-link:hover{background:var(--accent-soft);}
.cz-link-danger{color:var(--danger);}
.cz-link-reset{color:var(--warning);}
.cz-link:disabled{opacity:.5;cursor:default;}
.cz-frag-text{font-family:var(--mono);font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word;cursor:text;padding:4px 0;position:relative;}
.cz-frag-text:hover{background:var(--accent-soft);border-radius:6px;}
.cz-edit-hint{opacity:0;color:var(--accent);margin-left:6px;font-size:11px;}
.cz-frag-text:hover .cz-edit-hint{opacity:1;}
.cz-edit{margin-top:4px;}
.cz-tokens{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:7px;}
.cz-tokens-cap{font-size:11px;color:var(--faint);}
.cz-token{border:1px solid var(--border);background:var(--surface-muted);color:var(--accent-strong);font-family:var(--mono);font-size:11px;border-radius:7px;padding:2px 9px;cursor:pointer;min-height:0;}
.cz-token:hover{border-color:var(--accent);background:var(--accent-soft);}
.cz-textarea{width:100%;background:var(--surface-muted);border:1px solid var(--border);border-radius:8px;padding:9px 11px;font-family:var(--mono);font-size:12px;line-height:1.6;color:var(--fg);resize:vertical;box-sizing:border-box;}
.cz-textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft);}
.cz-edit-actions{display:flex;align-items:center;gap:10px;margin-top:8px;flex-wrap:wrap;}
.cz-hint{color:var(--faint);font-size:11.5px;}
.cz-skill{border-bottom:1px solid var(--border-soft);}
.cz-skill:last-child{border-bottom:none;}
.cz-skill-head{display:flex;align-items:center;gap:11px;padding:11px 2px;cursor:pointer;}
.cz-caret{color:var(--faint);font-size:10px;width:11px;transition:transform .15s;}
.cz-caret-open{transform:rotate(90deg);}
.cz-skill-name{font-family:var(--mono);font-size:12.5px;font-weight:500;}
.cz-skill-desc{color:var(--muted);font-size:12px;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.cz-skill-badges{display:flex;align-items:center;gap:8px;flex:none;}
.cz-skill-off .cz-skill-name{text-decoration:line-through;opacity:.6;}
.cz-skill-body{padding:2px 2px 14px;}
.cz-skill-textarea{min-height:180px;}
.cz-mask{position:fixed;inset:0;background:rgba(10,14,18,.5);display:grid;place-items:center;z-index:40;padding:20px;}
.cz-modal{background:var(--surface);border:1px solid var(--border);border-radius:14px;max-width:600px;width:100%;box-shadow:0 24px 80px rgba(0,0,0,.3);max-height:84vh;display:flex;flex-direction:column;}
.cz-modal header{padding:15px 20px;border-bottom:1px solid var(--border-soft);display:flex;align-items:center;}
.cz-modal header h3{margin:0;font-size:15px;}
.cz-x{margin-left:auto;background:none;border:none;color:var(--muted);font-size:20px;cursor:pointer;line-height:1;min-height:0;padding:0;}
.cz-modal-body{padding:16px 20px;overflow:auto;display:flex;flex-direction:column;gap:12px;}
.cz-modal footer{padding:13px 20px;border-top:1px solid var(--border-soft);display:flex;gap:10px;justify-content:flex-end;}
.cz-drop{border:1.5px dashed var(--border);border-radius:10px;padding:16px;text-align:center;color:var(--faint);font-size:12.5px;cursor:pointer;display:block;}
.cz-drop:hover{border-color:var(--accent);color:var(--accent-strong);background:var(--accent-soft);}
.cz-diff{border:1px solid var(--border-soft);border-radius:10px;padding:10px;background:var(--surface-muted);max-height:260px;overflow:auto;}
.cz-diff-sum{font-size:12px;font-weight:600;margin-bottom:8px;}
.cz-diff-row{display:flex;gap:8px;align-items:baseline;font-size:11.5px;padding:2px 0;font-family:var(--mono);}
.cz-diff-mark{flex:none;width:14px;}
.cz-diff-add .cz-diff-mark{color:var(--success);}
.cz-diff-replace .cz-diff-mark{color:var(--warning);}
.cz-diff-disable .cz-diff-mark{color:var(--danger);}
.cz-diff-remove .cz-diff-mark{color:var(--danger);}
.cz-diff-remove .cz-diff-after{text-decoration:line-through;}
.cz-diff-id{color:var(--fg);flex:none;}
.cz-diff-after{color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.cz-hist-row{display:flex;align-items:center;gap:12px;padding:8px 2px;border-bottom:1px solid var(--border-soft);font-size:12.5px;flex-wrap:wrap;}
.cz-hist-row:last-child{border-bottom:none;}
.cz-hist-when{color:var(--faint);font-size:11.5px;width:56px;flex:none;}
.cz-hist-label{flex:1;min-width:120px;}
.cz-hist-sum{color:var(--faint);font-size:11px;font-family:var(--mono);}
.cz-toast{position:fixed;bottom:22px;left:50%;transform:translateX(-50%);background:var(--fg);color:var(--bg);padding:10px 18px;border-radius:10px;font-size:13px;z-index:50;box-shadow:var(--shadow);}

/* scenario workbench */
.cz-scenario{border:1px solid var(--border-soft);border-radius:var(--radius);background:linear-gradient(135deg,var(--accent-soft),var(--surface) 42%);padding:14px 16px;margin:0 0 12px;box-shadow:var(--shadow);}
.cz-scenario-title{display:flex;align-items:flex-start;gap:10px;margin-bottom:10px;}.cz-scenario-title b{font-size:14px;flex:none;}.cz-scenario-title span{font-size:11.5px;color:var(--muted);line-height:1.55;}
.cz-bot-primary{display:flex;align-items:center;gap:16px;padding:12px 14px;margin:0 0 12px;border:1px solid var(--accent);border-radius:12px;background:var(--surface);box-shadow:0 0 0 3px var(--accent-soft);}
.cz-bot-primary>div{flex:1;min-width:0;}.cz-bot-primary b{display:block;font-size:13px;color:var(--accent-strong);}.cz-bot-primary span{display:block;color:var(--muted);font-size:11px;margin-top:2px;}.cz-bot-primary select{flex:0 1 360px;min-width:220px;border-color:var(--accent);font-weight:600;}
.cz-scenario-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:9px;}
.cz-scenario-grid>label,.cz-feature-selects>label{display:flex;flex-direction:column;gap:4px;color:var(--faint);font-size:10.5px;min-width:0;}
.cz-scenario select{border:1px solid var(--border);background:var(--surface);color:var(--fg);border-radius:8px;padding:6px 8px;font:inherit;font-size:12px;min-width:0;width:100%;min-height:31px;}
.cz-feature-details{margin-top:10px;border-top:1px solid var(--border-soft);padding-top:8px;}.cz-feature-details summary{cursor:pointer;color:var(--muted);font-size:12px;font-weight:600;}
.cz-feature-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:7px 12px;padding:11px 0 4px;}
.cz-feature-check{display:flex!important;flex-direction:row!important;align-items:center;gap:6px!important;color:var(--muted)!important;font-size:11.5px!important;cursor:pointer;}.cz-feature-check input{accent-color:var(--accent);margin:0;}
.cz-feature-selects{display:flex;gap:14px;align-items:flex-end;flex-wrap:wrap;margin-top:10px;}.cz-feature-selects>label{min-width:150px;}.cz-feature-selects>.cz-feature-check{min-width:0;padding-bottom:7px;}
.cz-path-summary{display:flex;align-items:flex-start;gap:8px;margin-top:11px;padding:8px 10px;background:var(--surface);border-radius:8px;color:var(--muted);font-size:11.5px;line-height:1.55;}.cz-path-summary b{color:var(--accent-strong);white-space:nowrap;}.cz-path-summary span{min-width:0;}.cz-path-summary i{margin-left:auto;color:var(--faint);white-space:nowrap;font-style:normal;}
.cz-zero-banner{margin-top:8px;border-radius:8px;padding:7px 10px;background:var(--warning-soft);color:var(--warning);font-size:12px;font-weight:650;}.cz-scenario-note{color:var(--faint);font-size:10.5px;margin:6px 2px 0;}
.cz-workbench{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(350px,.85fr);gap:18px;align-items:start;}.cz-editor-pane{min-width:0;}
.cz-active-section{margin-bottom:10px;}.cz-active-channel{border-bottom:1px solid var(--border-soft);padding:6px 0 10px;}.cz-active-channel:last-child{border-bottom:none;}
.cz-active-channel-head{display:flex;align-items:center;gap:8px;padding:4px 0;}.cz-active-channel-head b{font-size:12px;min-width:0;}.cz-active-channel-head>span:last-child{margin-left:auto;color:var(--faint);font-size:10.5px;white-space:nowrap;}
.cz-channel-badge{display:inline-flex;align-items:center;border-radius:999px;padding:2px 8px;font-size:10px;font-weight:700;white-space:nowrap;background:var(--accent-soft);color:var(--accent-strong);}
.cz-channel-hook-additional-context{background:var(--warning-soft);color:var(--warning);}.cz-channel-pty-inline{background:var(--surface-muted);color:var(--muted);border:1px solid var(--border-soft);}.cz-channel-terminal-echo{background:var(--danger-soft);color:var(--danger);}
.cz-chip-active{background:var(--accent-soft);color:var(--accent-strong);}.cz-chip-inactive{background:var(--surface-muted);color:var(--faint);border:1px solid var(--border-soft);}
.cz-frag-inactive{opacity:.84;}.cz-frag-inactive .cz-frag-bar{background:var(--border)!important;}.cz-frag-inactive .cz-frag-text{color:var(--muted);}
.cz-inactive-reason{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:4px 0 6px;}.cz-inactive-reason>span{display:inline-block;background:var(--surface-muted);color:var(--muted);border-radius:999px;padding:3px 9px;font-size:10.5px;line-height:1.45;}
.cz-inactive-drawer{border:1px dashed var(--border);border-radius:var(--radius);margin:4px 0 12px;background:var(--surface-muted);}.cz-inactive-toggle{width:100%;border:0;background:none;color:var(--muted);display:flex;align-items:center;gap:8px;text-align:left;padding:12px 14px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;}.cz-inactive-toggle>span:last-child{margin-left:auto;color:var(--faint);font-size:10px;font-weight:400;}.cz-inactive-body{padding:0 14px 12px;border-top:1px solid var(--border-soft);}
.cz-preview{position:sticky;top:16px;max-height:calc(100vh - 32px);overflow:auto;min-width:0;border:1px solid var(--border-soft);border-radius:var(--radius);background:var(--surface);box-shadow:var(--shadow);padding:14px;}
.cz-preview-head{display:flex;align-items:flex-start;gap:8px;border-bottom:1px solid var(--border-soft);padding-bottom:10px;}.cz-preview-head h2{font-size:15px;margin:0 0 2px;}.cz-preview-head span{display:block;color:var(--faint);font-size:10.5px;}.cz-preview-updating{margin-left:auto;color:var(--accent)!important;white-space:nowrap;}
.cz-draft-badge{display:inline-block;margin:9px 0 0;background:var(--warning-soft);color:var(--warning);border-radius:999px;padding:3px 9px;font-size:10.5px;font-weight:650;}.cz-preview-error{margin-top:8px;color:var(--danger);font-size:11px;line-height:1.5;}.cz-preview-total{color:var(--muted);font-size:11px;margin:10px 0;}.cz-preview-zero{padding:9px 10px;background:var(--warning-soft);color:var(--warning);font-size:12px;border-radius:8px;margin-bottom:10px;}.cz-preview-empty{color:var(--faint);font-size:12px;padding:22px 4px;text-align:center;}
.cz-channel{border:1px solid var(--border-soft);border-radius:10px;padding:10px;margin:0 0 10px;min-width:0;transition:border-color .15s,box-shadow .15s;}.cz-channel-highlight{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft);}
.cz-channel-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}.cz-channel-head b{font-size:11.5px;line-height:1.5;min-width:0;}.cz-channel-meta{color:var(--faint);font-size:10px;margin:5px 0 8px;}
.cz-channel-text{font:11px/1.65 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;background:var(--surface-muted);color:var(--fg);border-radius:8px;padding:9px;margin:0;max-height:520px;overflow:auto;}.cz-channel-text-closed{max-height:160px;overflow:hidden;mask-image:linear-gradient(to bottom,black 65%,transparent);}
.cz-channel-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:7px;}.cz-channel-actions button{border:0;background:none;color:var(--accent);font:inherit;font-size:11px;cursor:pointer;padding:3px 5px;min-height:0;}.cz-channel-actions button:hover{background:var(--accent-soft);border-radius:5px;}
.cz-mobile-workbench-tabs{display:none;}
@media (max-width:1100px){
  .cz-workbench{display:block;}.cz-preview{position:static;max-height:none;}.cz-mobile-workbench-tabs{display:flex;gap:4px;margin:0 0 10px;background:var(--surface-muted);padding:3px;border-radius:10px;}.cz-mobile-workbench-tabs button{flex:1;border:0;border-radius:8px;background:none;color:var(--muted);font:inherit;font-size:12px;font-weight:600;padding:7px;min-height:0;}.cz-mobile-workbench-tabs button[aria-selected=true]{background:var(--surface);color:var(--fg);box-shadow:var(--shadow);}.cz-narrow-hidden{display:none!important;}
}
@media (max-width:640px){
  .cz-page{padding:16px 14px 0;}
  .cz-scenario-title{flex-direction:column;gap:4px;}
  .cz-bot-primary{flex-direction:column;align-items:stretch;gap:9px;}
  .cz-bot-primary select{flex:auto;min-width:0;width:100%;}
  .cz-stage-tab{padding:8px 12px;font-size:13px;}
  .cz-search{flex:1 1 100%;order:3;}
  .cz-toolbar-spacer{display:none;}
  .cz-hist-sum{width:100%;}
}
`;
