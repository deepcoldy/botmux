import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { confirm } from './confirm-modal.js';
import { fetchGroupsNamesSnapshot } from './groups-api.js';
import { previewMarkdownHtml } from './preview-markdown.js';
import { copyText } from './clipboard.js';
import type { TraceDetail, TraceList, TraceRow } from '../../services/oncall-trace-view.js';
import type { TraceDisplayMode, TraceScope } from '../../utils/trace-group-regex.js';
import { tracePromptKeys, tracePromptLimit, type TracePromptKey, type TracePrompts } from '../../utils/oncall-trace-prompts.js';
import { suggestOncallTraceDir } from '../../utils/oncall-trace-path.js';
import type { BotDefaultsRow } from './bot-defaults.js';
import { useOncallWrite } from './oncall-request.js';
import { DropdownField } from './field-controls.js';
import { OncallSheet } from './oncall-workbench.js';
import { useT } from './react-hooks.js';
import { formatBytes } from './update-action.js';

type Settings = NonNullable<BotDefaultsRow['defaultOncall']>;
type Props = { bot: BotDefaultsRow };
const DEFAULT_TRACE_GROUP_NAME_REGEX = 'oncall|p0|p1|告警|报警|值班|故障|应急|incident';
const TRACE_SCOPE_VALUES: readonly TraceScope[] = ['oncall_only', 'group_regex', 'all_chats'];

// The server also checks regex safety. Never run the pattern against group names here.
function validGroupRegex(pattern: string): boolean {
  if (!pattern || pattern.length > 256) return false;
  try { new RegExp(pattern, 'i'); return true; }
  catch { return false; }
}

function isTraceScopeValue(value: unknown): value is TraceScope {
  return value === 'oncall_only' || value === 'group_regex' || value === 'all_chats';
}

function effectiveTraceScope(settings?: Settings): TraceScope {
  if (settings?.traceScopeInvalid === true) return 'oncall_only';
  if (settings?.traceScope !== undefined) {
    return isTraceScopeValue(settings.traceScope) ? settings.traceScope : 'oncall_only';
  }
  return settings?.traceGroupNameRegexEnabled === true ? 'group_regex' : 'oncall_only';
}

export function recordingConfigured(settings?: Settings): boolean {
  if (!settings?.traceDir?.trim()) return false;
  if (settings.enabled === true) return true;
  const scope = effectiveTraceScope(settings);
  if (scope === 'all_chats') return true;
  if (scope === 'group_regex') {
    return validGroupRegex(settings.traceGroupNameRegex?.trim() ?? '');
  }
  return false;
}

/**
 * TraceSettings 的本地草稿只在挂载时从 bot.defaultOncall 初始化，靠 key 重挂来同步外部保存。
 * Oncall 工作台与「高级」页现在各挂一个编辑器（LazyTabPanel 保留挂载），两处必须用同一份
 * 完整字段签名：漏掉 traceBytedcli / 跟进补采等字段时，一处保存后另一处不重挂，旧草稿会在
 * 下次保存时把新值回写覆盖。新增可编辑字段时要一并加进这里。
 */
export function traceSettingsRemountKey(bot: Pick<BotDefaultsRow, 'larkAppId' | 'defaultOncall'>): string {
  const d = bot.defaultOncall ?? {};
  return JSON.stringify([
    bot.larkAppId,
    d.enabled,
    d.traceDir,
    d.traceRetentionDays,
    d.traceGroupNameRegex,
    d.traceGroupNameRegexEnabled,
    d.traceScope,
    d.traceScopeInvalid,
    d.traceIncludePrivate,
    d.traceBytedcli,
    d.traceThreadFollowup,
    d.traceChatFollowup,
  ]);
}

const endpoint = (bot: BotDefaultsRow) => '/api/bots/' + encodeURIComponent(bot.larkAppId) + '/oncall-self-improvement/traces';

// Keep every dynamic label reachable as a complete literal key so the
// dashboard i18n guard can verify it and a new enum value fails loudly.
const PROMPT_LABEL_KEY: Record<TracePromptKey, string> = {
  initial: 'ocTrace.prompts.initial',
  followUp: 'ocTrace.prompts.followUp',
  guidance: 'ocTrace.prompts.guidance',
};
const PROMPT_HINT_KEY: Record<TracePromptKey, string> = {
  initial: 'ocTrace.prompts.initialHint',
  followUp: 'ocTrace.prompts.followUpHint',
  guidance: 'ocTrace.prompts.guidanceHint',
};
const SIGNAL_KIND_KEY: Record<'trigger' | 'root' | 'parent' | 'forward', string> = {
  trigger: 'ocTrace.signal.trigger',
  root: 'ocTrace.signal.root',
  parent: 'ocTrace.signal.parent',
  forward: 'ocTrace.signal.forward',
};
const RANGE_KEY = {
  '0': 'ocTrace.range0', '1': 'ocTrace.range1', '7': 'ocTrace.range7', '30': 'ocTrace.range30',
} as const;
const TRACE_SCOPE_LABEL_KEY: Record<TraceScope, string> = {
  oncall_only: 'ocTrace.scopeOncallOnly',
  group_regex: 'ocTrace.scopeGroupRegex',
  all_chats: 'ocTrace.scopeAllChats',
};
const TRACE_SCOPE_HELP_KEY: Record<TraceScope, string> = {
  oncall_only: 'ocTrace.scopeHelpOncallOnly',
  group_regex: 'ocTrace.scopeHelpGroupRegex',
  all_chats: 'ocTrace.scopeHelpAllChats',
};
const MODE_LABEL_KEY: Record<TraceDisplayMode, string> = {
  oncall: 'ocTrace.modeOncall',
  general: 'ocTrace.modeGeneral',
  unknown: 'ocTrace.modeUnknown',
};
const MODE_FILTER_KEY = {
  all: 'ocTrace.modeAll',
  oncall: 'ocTrace.modeOncall',
  general: 'ocTrace.modeGeneral',
  unknown: 'ocTrace.modeUnknown',
} as const;
const STATUS_FILTER_KEY = {
  '': 'ocTrace.statusAll',
  active: 'ocTrace.statusActive',
  closed: 'ocTrace.statusClosed',
  unknown: 'ocTrace.statusUnknown',
} as const;
type TraceError = 'owner' | 'unavailable';
const TRACE_ERROR_KEY: Record<TraceError, string> = { owner: 'ocTrace.owner', unavailable: 'ocTrace.unavailable' };
const EMPTY_KEY = { empty: 'ocTrace.empty', off: 'ocTrace.off' } as const;
const EMPTY_HINT_KEY = { empty: 'ocTrace.emptyHint', off: 'ocTrace.offHint' } as const;

function useTraceRead<T>({ bot }: Props, active: boolean, query = '') {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<'' | TraceError>('');
  const [revision, setRevision] = useState(0);
  const url = endpoint(bot) + query;
  const dir = bot.defaultOncall?.traceDir?.trim();
  useEffect(() => {
    setData(undefined);
    setError('');
    if (!active || !dir) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetch(url, { signal }).then(async res => {
      if (!res.ok) {
        if (!signal.aborted) setError(res.status === 401 || res.status === 403 ? 'owner' : 'unavailable');
        return;
      }
      const value = await res.json();
      if (!signal.aborted) setData(value);
    }).catch(() => { if (!signal.aborted) setError('unavailable'); });
    return () => controller.abort();
  }, [active, url, dir, revision]);
  return { data, error, refresh: () => setRevision(r => r + 1) };
}

type PromptSnapshot = {
  prompts: TracePrompts;
  defaults: TracePrompts;
  revision: string;
  command: string;
};

function TracePromptEditor(props: Props & { initial: PromptSnapshot; reload(): void }) {
  const tr = useT();
  const write = useOncallWrite();
  const [saved, setSaved] = useState(props.initial);
  const [draft, setDraft] = useState(saved.prompts);
  const [field, setField] = useState<TracePromptKey>('initial');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);
  const changed = tracePromptKeys.some(key => draft[key].trim() !== saved.prompts[key]);
  const invalid = (key: TracePromptKey) => !draft[key].trim() || draft[key].length > tracePromptLimit;
  function edit(value: string) {
    setDraft(prev => ({ ...prev, [field]: value }));
    if (!conflict) setNotice('');
  }
  async function save() {
    if (busy || !changed || conflict || tracePromptKeys.some(invalid)) return;
    setBusy(true);
    setNotice('');
    try {
      const { ok, body } = await write('PUT', endpoint(props.bot), { prompts: draft, revision: saved.revision });
      if (body?.error === 'configuration_changed') {
        setConflict(true);
        setNotice('ocTrace.prompts.conflict');
      } else if (!ok || !body?.ok || !body.prompts || !body.revision) {
        setNotice(body?.error === 'owner_required' ? 'ocTrace.owner' : 'ocTrace.saveError');
      } else {
        setSaved(body);
        setDraft(body.prompts);
        setNotice('ocTrace.prompts.saved');
      }
    } catch { setNotice('ocTrace.saveError'); }
    finally { setBusy(false); }
  }
  return <div className="oc-prompt-editor">
    <div className="oc-prompt-select" role="group" aria-label={tr('ocTrace.prompts.title')}>
      {tracePromptKeys.map(key => <button type="button" key={key} aria-pressed={field === key}
        data-prompt={key} onClick={() => setField(key)}>
        {tr(PROMPT_LABEL_KEY[key])}
        {draft[key].trim() !== saved.prompts[key] && <i aria-label={tr('ocTrace.prompts.dirty')} />}
      </button>)}
    </div>
    <div className="oc-prompt-caption">
      <span>{tr(PROMPT_HINT_KEY[field])}</span>
      <button type="button" className="oc-link" data-action="reset-trace-prompt"
        disabled={busy || draft[field] === saved.defaults[field]} onClick={() => edit(saved.defaults[field])}>
        {tr('ocTrace.prompts.reset')}
      </button>
    </div>
    {field === 'guidance' && <pre>{saved.command}</pre>}
    <textarea key={field} value={draft[field]} aria-label={tr(PROMPT_LABEL_KEY[field])}
      data-input="tracePrompt" disabled={busy} spellCheck={false} rows={field === 'followUp' ? 3 : 6}
      aria-invalid={invalid(field)} onChange={e => edit(e.target.value)} />
    <div className="oc-prompt-help">
      <span>{tr('ocTrace.prompts.help')}</span>
      <span>{draft[field].length} / {tracePromptLimit}</span>
    </div>
    <div className="oc-prompt-footer">
      <div aria-live="polite">
        {notice && <span role={notice === 'ocTrace.prompts.saved' ? 'status' : 'alert'}>{tr(notice)}</span>}
        {!notice && tracePromptKeys.some(invalid) && <span role="alert">{tr('ocTrace.prompts.invalid', { limit: tracePromptLimit })}</span>}
        {!notice && !tracePromptKeys.some(invalid) && <span>{tr(draft[field].trim() === saved.defaults[field] ? 'ocTrace.prompts.default' : 'ocTrace.prompts.custom')}</span>}
      </div>
      {conflict ? <button type="button" className="btn-sm" onClick={props.reload}>{tr('ocTrace.prompts.reload')}</button>
        : <button type="button" className="btn-sm btn-primary" data-action="save-trace-prompts"
          disabled={!changed || busy || tracePromptKeys.some(invalid)} onClick={() => void save()}>{tr('ocTrace.prompts.save')}</button>}
    </div>
  </div>;
}

function TracePromptSettings(props: Props) {
  const tr = useT();
  const [opened, setOpened] = useState(false);
  const { data, error, refresh } = useTraceRead<PromptSnapshot>(props, opened, '?prompts=1');
  return <details className="oc-prompts" onToggle={e => { if (e.currentTarget.open) setOpened(true); }}>
    <summary>{tr('ocTrace.prompts.advanced')}<span>{tr('ocTrace.prompts.title')}</span></summary>
    {error ? <button type="button" className="oc-link" onClick={refresh}>{tr(TRACE_ERROR_KEY[error])} · {tr('oncallBoard.refresh')}</button>
      : data?.prompts && data.defaults && data.revision
        ? <TracePromptEditor {...props} initial={data} reload={refresh} />
        : <small role="status">{tr(data ? 'ocTrace.unavailable' : 'ocTrace.loading')}</small>}
  </details>;
}

type FollowupSettings = NonNullable<Settings['traceThreadFollowup']>;

function useFollowupForm(raw: FollowupSettings | undefined) {
  const [enabled, setEnabled] = useState(raw?.enabled === true);
  const [delay, setDelay] = useState(String(raw?.delayHours ?? 24));
  const [messages, setMessages] = useState(String(raw?.maxMessages ?? 50));
  // Hand-edited byte limits need not be whole KiB. Keep the exact value
  // when saving another field, even within the same follow-up settings.
  const initialKib = (raw?.maxBytes ?? 128 * 1024) / 1024;
  const [kib, setKib] = useState(String(initialKib));
  const dirty = enabled !== (raw?.enabled === true)
    || (enabled && (Number(delay) !== (raw?.delayHours ?? 24)
      || Number(messages) !== (raw?.maxMessages ?? 50)
      || Number(kib) !== initialKib));
  function payload(): FollowupSettings | { enabled: false } | undefined | 'invalid' {
    if (!dirty) return undefined;
    if (!enabled) return { enabled: false };
    const delayHours = Number(delay);
    const maxMessages = Number(messages);
    const maxKib = Number(kib);
    if (!Number.isInteger(delayHours) || delayHours < 1 || delayHours > 72
      || !Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 200
      || (maxKib !== initialKib && !Number.isInteger(maxKib)) || maxKib < 1 || maxKib > 1024) return 'invalid';
    return { enabled: true, delayHours, maxMessages, maxBytes: maxKib * 1024 };
  }
  const kibStep = Number(kib) === initialKib && !Number.isInteger(initialKib) ? 'any' : 1;
  return { enabled, setEnabled, delay, setDelay, messages, setMessages, kib, setKib, kibStep, dirty, payload };
}

type FollowupForm = ReturnType<typeof useFollowupForm>;

function FollowupBlock({ prefix, titleKey, helpKey, form, busy }: {
  prefix: string; titleKey: string; helpKey: string; form: FollowupForm; busy: boolean;
}) {
  const tr = useT();
  return <>
    <label className="toggle-row" data-input={`${prefix}Row`}>
      <input type="checkbox" data-input={`${prefix}Enabled`} checked={form.enabled} disabled={busy}
        onChange={event => form.setEnabled(event.currentTarget.checked)} />
      <span className="switch" aria-hidden="true" />
      <span className="toggle-tx"><strong>{tr(titleKey)}</strong>
        <small>{tr(helpKey)}</small></span>
    </label>
    {form.enabled && <div className="oc-followup" data-input={`${prefix}Fields`}>
      <label><span>{tr('ocTrace.followup.delay')}</span>
        <input type="number" data-input={`${prefix}Delay`} min={1} max={72} step={1} value={form.delay}
          disabled={busy} onChange={event => form.setDelay(event.target.value)} /></label>
      <label><span>{tr('ocTrace.followup.messages')}</span>
        <input type="number" data-input={`${prefix}Messages`} min={1} max={200} step={1} value={form.messages}
          disabled={busy} onChange={event => form.setMessages(event.target.value)} /></label>
      <label><span>{tr('ocTrace.followup.bytes')}</span>
        <input type="number" data-input={`${prefix}Kib`} min={1} max={1024} step={form.kibStep} value={form.kib}
          disabled={busy} onChange={event => form.setKib(event.target.value)} /></label>
    </div>}
  </>;
}

export function TraceSettings(props: Props & { usage?: TraceList; saved(value: Settings): void }) {
  const tr = useT();
  const { bot } = props;
  const write = useOncallWrite();
  const settings = bot.defaultOncall ?? {};
  const data = props.usage;
  const [enabled, setEnabled] = useState(!!settings.traceDir?.trim());
  const suggestedWorkingDir = settings.workingDir || bot.defaultWorkingDir || '';
  const suggestedBotName = bot.botName || bot.larkAppId;
  const [dir, setDir] = useState(settings.traceDir || suggestOncallTraceDir(suggestedWorkingDir, suggestedBotName));
  // Only a fresh recording defaults to group_regex. A dormant Oncall directory alone must not expand capture.
  const initialRef = useRef({
    scope: (settings.traceScopeInvalid === true
      ? 'oncall_only'
      : isTraceScopeValue(settings.traceScope)
        ? settings.traceScope
        : settings.traceScope !== undefined
          ? 'oncall_only'
          : settings.traceGroupNameRegexEnabled !== undefined
            ? (settings.traceGroupNameRegexEnabled ? 'group_regex' : 'oncall_only')
            : (!settings.enabled && !settings.traceDir?.trim() ? 'group_regex' : 'oncall_only')) as TraceScope,
    regex: settings.traceGroupNameRegex
      ?? (effectiveTraceScope(settings) === 'group_regex' ? '' : DEFAULT_TRACE_GROUP_NAME_REGEX),
    includePrivate: settings.traceIncludePrivate === true,
    scopeInvalid: settings.traceScopeInvalid === true,
    hadTraceDir: !!settings.traceDir?.trim(),
  });
  const {
    scope: initialScope,
    regex: initialRegex,
    includePrivate: initialIncludePrivate,
    scopeInvalid: initialScopeInvalid,
    hadTraceDir,
  } = initialRef.current;
  const [scope, setScope] = useState<TraceScope>(initialScope);
  const [regex, setRegex] = useState(initialRegex);
  const [includePrivate, setIncludePrivate] = useState(initialIncludePrivate);
  const regexEnabled = scope === 'group_regex';
  const invalidRegex = enabled && regexEnabled && !validGroupRegex(regex.trim());
  const scopeChanged = (enabled && !hadTraceDir)
    || initialScopeInvalid
    || scope !== initialScope
    || (regexEnabled && regex.trim() !== initialRegex)
    || (scope !== 'oncall_only' && includePrivate !== initialIncludePrivate);
  const [bytedcli, setBytedcli] = useState(settings.traceBytedcli === true);
  const [days, setDays] = useState(settings.traceRetentionDays || 0);
  const threadFf = useFollowupForm(settings.traceThreadFollowup);
  const chatFf = useFollowupForm(settings.traceChatFollowup);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const confirmAbortRef = useRef<AbortController | null>(null);
  const confirmGenRef = useRef(0);
  useEffect(() => {
    confirmGenRef.current += 1;
    confirmAbortRef.current?.abort();
    confirmAbortRef.current = null;
    return () => {
      confirmGenRef.current += 1;
      confirmAbortRef.current?.abort();
      confirmAbortRef.current = null;
    };
  }, [bot.larkAppId]);
  const ffDirty = threadFf.dirty || chatFf.dirty;
  const changed = (enabled && bytedcli !== (settings.traceBytedcli === true)) ||
    (enabled ? dir.trim() : '') !== (settings.traceDir || '') || (enabled ? days : 0) !== (settings.traceRetentionDays || 0)
    || (enabled && (ffDirty || scopeChanged));
  const cannotSave = busy || (enabled && !dir.trim()) || invalidRegex;
  async function save() {
    if (cannotSave) return;
    const generation = confirmGenRef.current;
    if (enabled && days) {
      confirmAbortRef.current?.abort();
      const controller = new AbortController();
      confirmAbortRef.current = controller;
      const accepted = await confirm({
        title: tr('ocTrace.confirmTitle'),
        message: tr('ocTrace.confirm', { days }),
        danger: true,
        signal: controller.signal,
      });
      if (confirmAbortRef.current === controller) confirmAbortRef.current = null;
      if (!accepted || controller.signal.aborted || confirmGenRef.current !== generation) return;
    }
    const threadPayload = threadFf.payload();
    const chatPayload = chatFf.payload();
    if (threadPayload === 'invalid' || chatPayload === 'invalid') {
      setNotice(tr('ocTrace.followup.invalid'));
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const { ok, body } = await write('PUT', endpoint(bot), {
        ...(enabled && bytedcli !== (settings.traceBytedcli === true) ? { traceBytedcli: bytedcli } : {}),
        ...(threadPayload ? { traceThreadFollowup: threadPayload } : {}),
        ...(chatPayload ? { traceChatFollowup: chatPayload } : {}),
        // Leave the saved rule intact when stopping recording, even if the draft is invalid.
        ...(enabled && scopeChanged ? {
          traceScope: scope,
          traceIncludePrivate: scope === 'oncall_only' ? false : includePrivate,
          traceGroupNameRegexEnabled: regexEnabled,
          traceGroupNameRegex: regexEnabled ? regex.trim() : settings.traceGroupNameRegex ?? '',
        } : {}),
        traceDir: enabled ? dir.trim() : '', days: enabled ? days : 0, confirmExpiry: enabled && !!days,
      });
      if (!ok || !body?.ok || !body.defaultOncall) {
        setNotice(tr(body?.error === 'control_csrf_invalid' ? 'workspaceAgents.error.control_csrf_invalid'
          : body?.error === 'invalid_trace_group_regex' ? 'ocTrace.groupRegexInvalid'
          : body?.error === 'invalid_trace_scope' || body?.error === 'conflicting_trace_scope' ? 'ocTrace.scopeInvalid'
          : body?.error === 'owner_required' ? 'ocTrace.owner' : 'ocTrace.saveError'));
        return;
      }
      if (enabled && bytedcli !== (settings.traceBytedcli === true) && body.traceBytedcli !== bytedcli) {
        setNotice(tr('botDefaults.oncallTraceBytedcliUnconfirmed'));
        return;
      }
      const expectedIncludePrivate = scope === 'oncall_only' ? false : includePrivate;
      if (enabled && scopeChanged && (body.defaultOncall.traceScope !== scope
        || body.defaultOncall.traceIncludePrivate !== expectedIncludePrivate)) {
        setNotice(tr('botDefaults.oncallTraceScopeUnconfirmed'));
        return;
      }
      props.saved(body.defaultOncall);
    } catch { setNotice(tr('ocTrace.saveError')); }
    finally { setBusy(false); }
  }
  return <section className="oc-trace-settings" data-oc-section="traces">
    <div className="oc-trace-settings-group">
      <div className="oc-trace-settings-group-title">{tr('ocTrace.settingsBasic')}</div>
      <label className="toggle-row">
        <input type="checkbox" data-input="traceEnabled" checked={enabled} disabled={busy} onChange={e => { setEnabled(e.target.checked); setNotice(''); }} />
        <span className="switch" aria-hidden="true" /><span className="toggle-tx"><strong>{tr('ocTrace.record')}</strong>
          <small>{!settings.enabled && !enabled ? tr('ocTrace.entryHelp') : tr('ocTrace.hint')}</small></span>
      </label>
      {enabled && <>
        <div className="oc-path">
          <label><span>{tr('botDefaults.oncallTraceDirField')}</span>
            <input type="text" value={dir} data-input="oncallTraceDir" disabled={busy} onChange={e => setDir(e.target.value)} />
          </label>
          <button type="button" className="btn-sm" data-action="suggest-oncall-trace-dir" disabled={busy}
            onClick={() => setDir(suggestOncallTraceDir(suggestedWorkingDir, suggestedBotName))}>{tr('botDefaults.oncallTraceDirSuggest')}</button>
        </div>
        <div className="oc-storage">
          <span>{tr('ocTrace.scope')}</span>
          <DropdownField dataInput="oncallTraceScope" ariaLabel={tr('ocTrace.scope')} value={scope} disabled={busy}
            options={TRACE_SCOPE_VALUES.map(value => ({ value, label: tr(TRACE_SCOPE_LABEL_KEY[value]) }))}
            onChange={value => { setScope(value); setNotice(''); }} />
        </div>
        <small>{tr(TRACE_SCOPE_HELP_KEY[scope])}</small>
        {regexEnabled && <div className="oc-path">
          <label><span>{tr('ocTrace.groupRegex')}</span>
            <input type="text" data-input="oncallTraceGroupRegex" value={regex} disabled={busy} spellCheck={false}
              aria-invalid={invalidRegex} onChange={event => { setRegex(event.target.value); setNotice(''); }} />
          </label>
          <button type="button" className="btn-sm" data-action="reset-trace-group-regex" disabled={busy}
            onClick={() => { setRegex(DEFAULT_TRACE_GROUP_NAME_REGEX); setNotice(''); }}>{tr('ocTrace.groupRegexReset')}</button>
        </div>}
        {scope !== 'oncall_only' && <label className="toggle-row">
          <input type="checkbox" data-input="oncallTraceIncludePrivate" checked={includePrivate} disabled={busy}
            onChange={event => { setIncludePrivate(event.currentTarget.checked); setNotice(''); }} />
          <span className="switch" aria-hidden="true" />
          <span className="toggle-tx"><strong>{tr('ocTrace.includePrivate')}</strong>
            <small>{tr('ocTrace.includePrivateHelp')}</small></span>
        </label>}
        <div className="oc-storage">
          <span>{tr('ocTrace.retention')}</span>
          <DropdownField dataInput="traceDays" ariaLabel={tr('ocTrace.retention')} value={String(days)} disabled={busy}
            options={[0,7,30,90].map(value => ({ value: String(value), label: value ? tr('ocTrace.days', { days: value }) : tr('ocTrace.forever') }))}
            onChange={value => setDays(Number(value))} />
          {data && <small>{tr('ocTrace.usage')} {data.sizePartial ? '≥ ' : ''}{formatBytes(data.bytes)}</small>}
        </div>
        {days > 0 && <small>{tr('ocTrace.expiry', { days })}</small>}
      </>}
    </div>
    {enabled && <div className="oc-trace-settings-group oc-trace-settings-advanced">
      <div className="oc-trace-settings-group-title">{tr('ocTrace.settingsAdvanced')}</div>
      <label className="toggle-row" data-input="oncallTraceBytedcliRow">
        <input type="checkbox" data-input="oncallTraceBytedcli" checked={bytedcli} disabled={busy}
          onChange={event => setBytedcli(event.currentTarget.checked)} />
        <span className="switch" aria-hidden="true" />
        <span className="toggle-tx"><strong>{tr('botDefaults.oncallTraceBytedcli')}</strong>
          <small>{tr('botDefaults.oncallTraceBytedcliHelp')}</small></span>
      </label>
      <FollowupBlock prefix="traceThreadFollowup" titleKey="ocTrace.followup.threadTitle"
        helpKey="ocTrace.followup.threadHelp" form={threadFf} busy={busy} />
      <FollowupBlock prefix="traceChatFollowup" titleKey="ocTrace.followup.chatTitle"
        helpKey="ocTrace.followup.chatHelp" form={chatFf} busy={busy} />
      {settings.enabled && settings.traceDir && <TracePromptSettings bot={bot} />}
    </div>}
    {(changed || invalidRegex) && <div className="oc-actions">
      <span role="alert">{invalidRegex ? tr('ocTrace.groupRegexInvalid') : notice}</span>
      <button type="button" className="btn-sm btn-primary" disabled={cannotSave} data-action="save-traces"
        onClick={() => void save()}>{tr('botDefaults.save')}</button>
    </div>}
  </section>;
}

function timestamp(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '—';
  const pad = (value: number) => String(value).padStart(2, '0');
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-') + ' ' +
    [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
}

function CopyValue({ value, short, path }: { value: string; short?: boolean; path?: boolean }) {
  const tr = useT();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = tr(copied ? 'ocTrace.copied' : path ? 'ocTrace.copyPath' : 'ocTrace.copy');
  return <span className="oc-copy-value">
    <code title={value}>{short ? value.slice(0, 12) : value}</code>
    <button type="button" aria-label={label} title={label} className="oc-link"
      onClick={async e => setCopied(await copyText(value, label, e.currentTarget))}>
      {path ? label : <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d={copied ? 'M3 10l5 5L17 5' : 'M7 7h10v10H7z M13 5V3H3v10h2'} strokeLinejoin="round" strokeLinecap="round" />
      </svg>}
    </button>
  </span>;
}

function TraceText({ text }: { text: string }) {
  // Add breathing room to long, unformatted paragraphs. Leave structured Markdown alone.
  let display = text;
  if (text.length > 180 && !/[\n\r`*#<>_\[\]]/.test(text)) {
    const split = text.search(/。(?=.{42})/u);
    if (split > 60) display = text.slice(0, split + 1) + '\n\n' + text.slice(split + 1);
  }
  if (!/^[ \t]*(?:```|~~~)/m.test(text)) {
    display = display.replace(/^([-+*] )([\p{L}\p{N}.\- ]{2,28})(：|: )/gmu, '$1**$2**$3');
  }
  // Keep links opt-in and block remote image loads, including in model-generated notes.
  return <div className="oc-trace-text" dangerouslySetInnerHTML={{ __html: previewMarkdownHtml(display) }} />;
}

const glyphs = {
  back: 'M20 12H4m7-7-7 7 7 7',
  prev: 'm14 6-6 6 6 6', next: 'm10 6 6 6-6 6',
  chat: 'M21 11.5a9 9 0 0 1-9 9 10 10 0 0 1-4-.85L3 21l1.4-4.7A9 9 0 1 1 21 11.5Z M8 10h8 M8 14h5',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
  spark: 'M10 4c1 6 2 7 8 8-6 1-7 2-8 8-1-6-2-7-8-8 6-1 7-2 8-8Zm9-2v6m-3-3h6m-3 11v4m-2-2h4',
  note: 'M5 3h14a1 1 0 0 1 1 1v12l-5 5H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm10 18v-5h5M8 8h8M8 12h5',
  box: 'M3 7 12 2l9 5v10l-9 5-9-5V7Zm0 0 9 5 9-5m-9 5v10M8 5l9 5',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 11v5m0-9v.5',
};

function Glyph({ name }: { name: keyof typeof glyphs }) {
  return <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" stroke="currentColor" fill="none"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={glyphs[name]} /></svg>;
}

function OriginalInput({ origin, quote }: { origin: NonNullable<TraceDetail['origin']>; quote?: string }) {
  const tr = useT();
  const [expanded, setExpanded] = useState(!quote);
  return <section className="oc-origin">
    <h4><Glyph name="chat" />{tr('ocTrace.signal.origin')}<small>{tr('ocTrace.messages', { n: origin.length })}</small></h4>
    {quote && !expanded && <blockquote>{quote}</blockquote>}
    {expanded && origin.map(signal => <div className="oc-source" key={signal.messageId}>
      <div className="oc-source-heading">
        <strong>{tr(SIGNAL_KIND_KEY[signal.kind])}</strong>
        {signal.time && <time>{timestamp(new Date(Number(signal.time) * (signal.time.length === 10 ? 1000 : 1)).toISOString())}</time>}
      </div>
      {(signal.text || !signal.attachments?.length) &&
        <div className="oc-source-body">{signal.text
          ? signal.text.split(/^```(?:PLAIN_TEXT|text)\r?\n([\s\S]*?)\r?\n```[ \t]*\r?$/gim)
              .map((part, i) => i % 2 ? <span key={i}>{part}</span> : part)
          : tr('ocTrace.signal.gap')}</div>}
      {signal.truncated && <small>{tr('ocTrace.signal.cut')}</small>}
      {signal.attachments?.map((name, index) => <small key={index}>{name}</small>)}
      <CopyValue value={signal.messageId} />
    </div>)}
    {quote && <button type="button" aria-expanded={expanded} className="oc-link" onClick={() => setExpanded(!expanded)}>
      {tr(expanded ? 'ocTrace.collapse' : 'ocTrace.expand')}<Glyph name="next" />
    </button>}
  </section>;
}

function SessionFacts({ data, group }: { data: TraceDetail; group: string }) {
  const tr = useT();
  const { row } = data;
  return <section className="oc-facts">
    <h4><Glyph name="info" />{tr('ocTrace.context')}</h4>
    <dl>
      {row.topic && <div><dt>{tr('ocTrace.group')}</dt><dd>{group}</dd></div>}
      <div><dt>{tr('ocTrace.started')}</dt><dd>{timestamp(row.createdAt)}</dd></div>
      {data.closedAt && <div><dt>{tr('ocTrace.ended')}</dt><dd>{timestamp(data.closedAt)}</dd></div>}
      <div><dt>CLI</dt><dd>{data.cli || '—'}</dd></div>
      {data.model && <div><dt>{tr('ocTrace.model')}</dt><dd>{data.model}</dd></div>}
      {row.bytes != null && <div><dt>{tr('ocTrace.usage')}</dt><dd>{formatBytes(row.bytes)}</dd></div>}
    </dl>
    <details className="oc-context">
      <summary>{tr('ocTrace.directories')}</summary>
      <h5>{tr('ocTrace.groupId')}</h5><CopyValue value={row.chatId} />
      <h5>{tr('ocTrace.id')}</h5><CopyValue value={row.sessionId} />
      <h5>{tr('oncallBoard.directory')}</h5><code>{data.workingDir || '—'}</code>
      <h5>{tr('ocTrace.path')}</h5><CopyValue value={data.path} path />
    </details>
  </section>;
}

function Environment({ data }: { data: TraceDetail }) {
  const tr = useT();
  const skills = (entries: TraceDetail['skills']) => <dl className="oc-versions">{entries.map((item, i) =>
    <div key={i}><dt>{item.name}</dt><dd>{item.hash ? <CopyValue value={item.hash} short /> : '—'}</dd></div>)}</dl>;
  return <details className="oc-environment">
    <summary><Glyph name="box" />{tr('ocTrace.environment')}</summary>
    {data.snapshotAt && <small>{tr('ocTrace.launch')} · {timestamp(data.snapshotAt)}</small>}
    {data.partial && <small>{tr('ocTrace.partial')}</small>}
    <h5>{tr('ocTrace.git')}</h5>
    {!data.repos.length && <small>{tr('ocTrace.noGit')}</small>}
    {data.repos.map((repo, i) => <div className="oc-repo" key={i}>
      <strong>{repo.root.split('/').pop()}</strong>
      <dl>
        <div><dt>{tr('ocTrace.remote')}</dt><dd>{repo.remote ? <CopyValue value={repo.remote} /> : '—'}</dd></div>
        <div><dt>{tr('ocTrace.branch')}</dt><dd>{repo.branch || '—'}</dd></div>
        <div><dt>Commit</dt><dd>{repo.head ? <CopyValue value={repo.head} short /> : '—'}</dd></div>
        <div><dt>{tr('ocTrace.tree')}</dt><dd>{repo.dirty == null ? '—' : tr(repo.dirty ? 'ocTrace.dirty' : 'ocTrace.clean')}</dd></div>
      </dl>
    </div>)}
    <h5>{tr('ocTrace.skills')}</h5>
    {!!data.skills.length && skills(data.skills)}
    {!data.skills.length && !data.userSkills.length && <small>{tr('ocTrace.noSkills')}</small>}
    {!!data.userSkills.length && <details>
      <summary>{tr('ocTrace.userSkills', { count: data.userSkills.length })}</summary>
      {skills(data.userSkills)}
    </details>}
  </details>;
}

function TraceMetadata(props: Props & {
  row: TraceRow; group: string; inline: boolean; close(): void;
  index: number; count: number; move(offset: number): void;
}) {
  const tr = useT();
  const { row, group, index, count, move } = props;
  const { data, error } = useTraceRead<TraceDetail>(props, true, '?' + new URLSearchParams({ session: row.sessionId }));
  const { summary, origin } = data ?? {};
  const title = row.topic || group;
  const source = !!origin?.length && <OriginalInput origin={origin} quote={summary?.quote} />;
  const body = <div className="oc-trace-info">
    {error && <p role="alert">{tr(TRACE_ERROR_KEY[error])}</p>}
    {!data && !error && <p role="status">{tr('ocTrace.loading')}</p>}
    {data && <>
      <div className="oc-report">
        {summary || source ? <>
          <section className="oc-observation">
            <h4><Glyph name="pulse" />{tr('ocTrace.signal.observation')}</h4>
            {summary?.signal ? <TraceText text={summary.signal} /> : <small>{tr('ocTrace.signal.noObservation')}</small>}
          </section>
          <section className="oc-diagnosis">
            <h4><Glyph name="spark" />{tr('ocTrace.signal.finding')}</h4>
            {summary?.finding ? <TraceText text={summary.finding} /> : <small>{tr('ocTrace.signal.noFinding')}</small>}
          </section>
          {summary?.problem && <details className="oc-findings" open={!summary.finding || undefined}>
            <summary><Glyph name="note" />{tr('ocTrace.signal.legacy')}</summary>
            <TraceText text={summary.problem} />
          </details>}
        </> : <SessionFacts data={data} group={group} />}
        {summary?.notes && <details className="oc-notes" open={props.inline || undefined}>
          <summary><Glyph name="note" />{tr('ocTrace.signal.notes')}</summary>
          <TraceText text={summary.notes} />
        </details>}
      </div>
      <aside>
        {source}
        {(summary || source) && <SessionFacts data={data} group={group} />}
        <Environment data={data} />
      </aside>
    </>}
  </div>;
  if (!props.inline) return <OncallSheet title={title} close={props.close}>{body}</OncallSheet>;
  return <article className="oc-reading" aria-label={title}>
    <header>
      <button type="button" className="oc-link oc-back" title={tr('ocTrace.back')} aria-label={tr('ocTrace.back')} onClick={props.close}>
        <Glyph name="back" />
      </button>
      <div className="oc-subject">
        <h3>{title}</h3>
        <div>{row.topic && group + ' · '}<time dateTime={row.createdAt}>{timestamp(row.createdAt).slice(0,16)}</time>
          {' · '}{tr('ocTrace.turns', { n: row.turnCount })}</div>
      </div>
      <div className="oc-pager">
        <span aria-live="polite">{index + 1} / {count}</span>
        <button type="button" className="oc-link" disabled={!index} aria-label={tr('ocTrace.prev')} title={tr('ocTrace.prev')} onClick={() => move(-1)}>
          <Glyph name="prev" />
        </button>
        <button type="button" className="oc-link" disabled={index >= count - 1} aria-label={tr('ocTrace.next')} title={tr('ocTrace.next')} onClick={() => move(1)}>
          <Glyph name="next" />
        </button>
      </div>
    </header>
    {body}
  </article>;
}

export function TraceViewer(props: Props & {
  active: boolean; expand: boolean;
  children(usage?: TraceList): ReactNode;
}) {
  const tr = useT();
  const { bot } = props;
  const enabled = recordingConfigured(bot.defaultOncall);
  const { data, error, refresh } = useTraceRead<TraceList>(props, props.active && enabled);
  const [expanded, setExpanded] = useState(props.expand || !enabled);
  // 同一页可能挂载两个 TraceViewer（Oncall 工作台 + 高级页），面板 id 必须实例唯一，
  // 否则两个 tab 的 aria-controls 指向同一个 id，关联不唯一。
  const settingsPanelId = useId();
  useEffect(() => { if (props.expand) setExpanded(true); }, [props.expand]);
  const card = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  const [selected, select] = useState<string>();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  useEffect(() => { select(undefined); }, [props.active, bot.larkAppId]);
  useEffect(() => { setPage(1); }, [bot.larkAppId]);
  useEffect(() => {
    const el = card.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 780));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const [group, setGroup] = useState('');
  const [range, setRange] = useState('0');
  const [modeFilter, setModeFilter] = useState<'all' | TraceDisplayMode>('all');
  const [statusFilter, setStatusFilter] = useState<'' | 'active' | 'closed' | 'unknown'>('');
  const [skillFilter, setSkillFilter] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    setModeFilter('all');
    setStatusFilter('');
    setSkillFilter('');
    setSearch('');
  }, [bot.larkAppId]);
  const rows = data?.rows ?? [];
  const [resolved, setResolved] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (!props.active || !data?.rows.some(r => !r.restricted && r.chatType !== 'p2p' && (!r.chatName || r.chatName === r.chatId))) return;
    let current = true;
    void fetchGroupsNamesSnapshot().then(snapshot => {
      if (current) setResolved(new Map(snapshot.chats.flatMap(c => c.name ? [[c.chatId, c.name] as const] : [])));
    }, () => { /* The local archive remains usable when the group directory is offline. */ });
    return () => { current = false; };
  }, [props.active, data]);
  const names = new Map<string, string>();
  for (const r of rows) {
    if (r.chatName && r.chatName !== r.chatId) names.set(r.chatId, r.chatName);
    else if (!names.has(r.chatId)) names.set(r.chatId, r.chatType === 'p2p'
      ? tr('ocTrace.privateChat', { id: r.chatId.slice(-4) })
      : (!r.restricted && resolved.get(r.chatId)) || tr('ocTrace.unnamedGroup', { id: r.chatId.slice(-4) }));
  }
  const skills = Array.from(new Set(rows.flatMap(r => r.restricted ? [] : r.skills ?? []))).sort((a, b) => a.localeCompare(b));
  const groupName = (r: TraceRow) => names.get(r.chatId) || tr('oncallBoard.traces');
  const cutoff = Number(range) ? Date.now() - Number(range) * 86400000 : 0;
  const query = search.trim().toLowerCase();
  const filtered = rows.filter(r => {
    if (group && r.chatId !== group) return false;
    const createdMs = Date.parse(r.createdAt);
    if (cutoff && (!Number.isFinite(createdMs) || createdMs < cutoff)) return false;
    if (modeFilter !== 'all' && (r.traceMode ?? 'unknown') !== modeFilter) return false;
    if (statusFilter && (r.status ?? 'unknown') !== statusFilter) return false;
    if (skillFilter && (r.restricted || !(r.skills ?? []).includes(skillFilter))) return false;
    if (query) {
      const haystack = [
        groupName(r), r.sessionId, r.chatId,
        ...(r.restricted ? [] : [r.topic, r.signal, r.problem, ...(r.skills ?? [])]),
      ].filter(Boolean).join('\n').toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const startIndex = (safePage - 1) * pageSize;
  const visibleRows = filtered.slice(startIndex, startIndex + pageSize);
  const pageNumbers = totalPages <= 5
    ? Array.from({ length: totalPages }, (_, i) => i + 1)
    : [...new Set([1, safePage - 1, safePage, safePage + 1, totalPages].filter(p => p >= 1 && p <= totalPages))];
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);
  const empty = enabled ? 'empty' : 'off';
  const readable = filtered.filter(r => !r.restricted);
  const index = readable.findIndex(r => r.sessionId === selected);
  const row = readable[index];
  const inline = !!row && wide;
  function resetPage() {
    select(undefined);
    setPage(1);
  }
  function goToPage(next: number) {
    if (next === safePage) return;
    setPage(next);
    const el = card.current;
    if (el && el.getBoundingClientRect().top < 120) el.scrollIntoView({ block: 'start' });
  }
  function openReader(target: TraceRow) {
    if (target.restricted) return;
    select(target.sessionId);
    if (!wide) return;
    requestAnimationFrame(() => {
      const el = card.current;
      if (!el) return;
      el.querySelector<HTMLElement>('.oc-back')?.focus({ preventScroll: true });
      if (el.getBoundingClientRect().top < 120) el.scrollIntoView({ block: 'start' });
    });
  }
  function closeReader() {
    select(undefined);
    const i = filtered.indexOf(row);
    if (i < 0) return;
    setPage(Math.floor(i / pageSize) + 1);
    requestAnimationFrame(() => {
      const button = card.current?.querySelectorAll<HTMLButtonElement>('.oc-session')[i % pageSize];
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: 'nearest' });
    });
  }
  const effectiveScope = effectiveTraceScope(bot.defaultOncall);
  const showRecords = !inline && !expanded;
  const reader = props.active && row && <TraceMetadata {...props} key={row.sessionId} row={row} inline={inline}
    group={groupName(row)} close={closeReader} index={index} count={readable.length}
    move={offset => openReader(readable[index + offset])} />;
  return <section ref={card} className="oc-card oc-traces" data-reading={inline || undefined} onKeyDown={e => {
    if (inline && e.key === 'Escape' && !e.defaultPrevented) closeReader();
  }}>
    <header hidden={inline} className="oc-trace-head">
      <div className="oc-trace-head-left">
        <h3>{tr('oncallBoard.traces')}</h3>
        <div className="oc-trace-tabs" role="tablist" aria-label={tr('oncallBoard.traces')}>
          <button type="button" role="tab" className="oc-trace-tab" data-trace-tab="records"
            aria-selected={!expanded} onClick={() => setExpanded(false)}>
            <span>{tr('ocTrace.tabRecords')}</span>
            {data && <span className="oc-badge">{filtered.length}</span>}
          </button>
          <button type="button" role="tab" className="oc-trace-tab" data-trace-tab="settings"
            aria-selected={expanded} aria-controls={settingsPanelId} onClick={() => setExpanded(true)}>
            <span className="oc-trace-dot" data-on={enabled || undefined} aria-hidden="true" />
            <span>{tr('ocTrace.tabSettings')}</span>
          </button>
        </div>
      </div>
      <div className="oc-actions">
        {enabled && !expanded && <button type="button" className="btn-sm" onClick={refresh}>{tr('oncallBoard.refresh')}</button>}
      </div>
    </header>
    <div id={settingsPanelId} data-oc-record-settings="panel" role="tabpanel" hidden={inline || !expanded}>{props.children(data)}</div>
    {showRecords && <div className="oc-trace-records-panel" role="tabpanel">
      <div className="oc-trace-summary-bar" data-on={enabled || undefined}>
        <div className="oc-trace-summary-info">
          <span className="oc-trace-status-pill" data-on={enabled || undefined}>
            <span className="oc-trace-dot" data-on={enabled || undefined} aria-hidden="true" />
            {tr(enabled ? 'ocTrace.statusOn' : 'ocTrace.statusOff')}
          </span>
          {enabled && <>
            <span className="oc-trace-summary-sep" aria-hidden="true">·</span>
            <span>{tr(TRACE_SCOPE_LABEL_KEY[effectiveScope])}{effectiveScope !== 'oncall_only' && bot.defaultOncall?.traceIncludePrivate ? ` + ${tr('ocTrace.withPrivate')}` : ''}</span>
            {data && <>
              <span className="oc-trace-summary-sep" aria-hidden="true">·</span>
              <span>{tr('ocTrace.usage')} {data.sizePartial ? '≥ ' : ''}{formatBytes(data.bytes)}</span>
            </>}
          </>}
        </div>
        <button type="button" className="oc-link" data-action="open-trace-settings-tab" onClick={() => setExpanded(true)}>
          {tr('ocTrace.editSettings')}
        </button>
      </div>
      {!!rows.length && (<div className="oc-filters oc-trace-toolbar">
        <DropdownField dataInput="traceMode" ariaLabel={tr('ocTrace.mode')} value={modeFilter}
          options={(['all', 'oncall', 'general', 'unknown'] as const).map(value => ({ value, label: tr(MODE_FILTER_KEY[value]) }))}
          onChange={value => { setModeFilter(value); resetPage(); }} />
        <DropdownField dataInput="traceStatus" ariaLabel={tr('ocTrace.status')} value={statusFilter}
          options={(['', 'active', 'closed', 'unknown'] as const).map(value => ({ value, label: tr(STATUS_FILTER_KEY[value]) }))}
          onChange={value => { setStatusFilter(value); resetPage(); }} />
        <DropdownField dataInput="traceSkill" ariaLabel={tr('ocTrace.skill')} value={skillFilter} searchable={skills.length > 6}
          options={[{ value: '', label: tr('ocTrace.skillsAll') }, ...skills.map(value => ({ value, label: value }))]}
          onChange={value => { setSkillFilter(value); resetPage(); }} />
        <DropdownField dataInput="traceGroup" ariaLabel={tr('ocTrace.groups')} value={group} searchable={names.size > 6}
          options={[{ value: '', label: tr('ocTrace.groups') }, ...Array.from(names, ([value, label]) => ({ value, label }))]} onChange={id => { setGroup(id); resetPage(); }} />
        <DropdownField dataInput="traceTime" ariaLabel={tr('ocTrace.time')} value={range}
          options={(['0','1','7','30'] as const).map(value => ({ value, label: tr(RANGE_KEY[value]) }))} onChange={days => { setRange(days); resetPage(); }} />
        <input type="search" className="oc-trace-search" data-input="traceSearch" value={search}
          aria-label={tr('ocTrace.search')} placeholder={tr('ocTrace.search')}
          onChange={event => { setSearch(event.currentTarget.value); resetPage(); }} />
      </div>)}
      {error && <p role="alert">{tr(TRACE_ERROR_KEY[error])}</p>}
      {!data && enabled && !error && <p role="status">{tr('ocTrace.loading')}</p>}
      {(!enabled || (data && !rows.length)) && <div className="oc-blank">
        <span className="oc-symbol"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="M2 12h5l3-8 4 16 3-8h5" strokeLinejoin="round" strokeLinecap="round" /></svg></span>
        <strong>{tr(EMPTY_KEY[empty])}</strong><small>{tr(EMPTY_HINT_KEY[empty])}</small>
        {!enabled && <button type="button" className="btn-sm btn-primary" onClick={() => setExpanded(true)}>{tr('ocTrace.tabSettings')}</button>}
      </div>}
      {!!rows.length && <div className="oc-trace-list">
        {!filtered.length && <div className="oc-blank">{tr('ocTrace.noMatch')}<button type="button" className="oc-link"
          onClick={() => { setGroup(''); setRange('0'); setModeFilter('all'); setStatusFilter(''); setSkillFilter(''); setSearch(''); resetPage(); }}>{tr('ocTrace.clear')}</button></div>}
        {visibleRows.map(r => {
          const visibleTopic = r.restricted ? undefined : r.topic;
          const visibleDetail = r.restricted ? undefined : (r.signal || r.problem);
          return <button type="button" className="oc-session" key={r.sessionId}
            disabled={r.restricted} title={r.restricted ? tr('ocTrace.protected') : undefined} onClick={() => openReader(r)}>
            <span className="oc-session-icon"><Glyph name="chat" /></span>
            <span className="oc-session-name">
              <strong>{visibleTopic || groupName(r)}</strong>
              {visibleDetail && <small className="oc-problem">{visibleDetail}</small>}
              <small>{r.traceMode && <span className="oc-session-mode" data-mode={r.traceMode}>{tr(MODE_LABEL_KEY[r.traceMode] ?? 'ocTrace.modeUnknown')}</span>}{r.traceMode ? ' · ' : ''}{visibleTopic && groupName(r) + ' · '}<time dateTime={r.createdAt}>{timestamp(r.createdAt)}</time></small>
            </span>
            <span className="oc-session-stats">{tr('ocTrace.turns', { n: r.turnCount })}
              <span>{r.bytes == null ? '—' : formatBytes(r.bytes)}</span>
            </span>
            {r.restricted ? <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
              role="img" aria-label={tr('ocTrace.protected')}>
              <rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5 7V5a3 3 0 0 1 6 0v2" />
            </svg> : <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
            </svg>}
          </button>;
        })}
        {filtered.length > 0 && <nav className="oc-trace-pagination" aria-label={tr('ocTrace.pagination.label')}>
          <span className="oc-trace-page-status" aria-live="polite">
            {tr('ocTrace.pagination.summary', {
              from: startIndex + 1, to: Math.min(startIndex + pageSize, filtered.length), total: filtered.length,
            })}
          </span>
          <div className="oc-trace-page-controls">
            <DropdownField dataInput="tracePageSize" ariaLabel={tr('ocTrace.pagination.pageSize')}
              value={String(pageSize)}
              options={[10, 20, 50].map(n => ({ value: String(n), label: tr('ocTrace.pagination.perPage', { n }) }))}
              onChange={value => { setPageSize(Number(value)); resetPage(); }} />
            <div className="oc-trace-page-buttons">
              <button type="button" className="oc-page-btn" data-action="trace-page-prev" disabled={safePage <= 1}
                aria-label={tr('ocTrace.pagination.prev')} title={tr('ocTrace.pagination.prev')} onClick={() => goToPage(safePage - 1)}>
                <Glyph name="prev" />
              </button>
              {pageNumbers.map((p, i) => <Fragment key={p}>
                {i > 0 && p - pageNumbers[i - 1] > 1 && <span className="oc-page-ellipsis" aria-hidden="true">…</span>}
                <button type="button" className="oc-page-btn oc-page-num" aria-label={tr('ocTrace.pagination.page', { page: p })}
                  aria-current={p === safePage ? 'page' : undefined} onClick={() => goToPage(p)}>{p}</button>
              </Fragment>)}
              <span className="oc-trace-page-compact">{safePage} / {totalPages}</span>
              <button type="button" className="oc-page-btn" data-action="trace-page-next" disabled={safePage >= totalPages}
                aria-label={tr('ocTrace.pagination.next')} title={tr('ocTrace.pagination.next')} onClick={() => goToPage(safePage + 1)}>
                <Glyph name="next" />
              </button>
            </div>
          </div>
        </nav>}
      </div>}
      {data?.partial && <small>{tr('ocTrace.limited')}</small>}
    </div>}
    {reader}
  </section>;
}
