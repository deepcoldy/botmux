import { useState } from 'react';
import {
  mermaidLimitKeys, mermaidLimits, mermaidSettings, validMermaidLimit,
  type MermaidLimit, type MermaidSettings,
} from '../../services/reply-mermaid-settings.js';
import type { BotDefaultsRow } from './bot-defaults.js';
import { saveBotField, type StatusMessage } from './bot-defaults-save.js';
import { sendJson, type DashboardJsonResponse } from './dashboard-api.js';
import { ToggleRow } from './dashboard-components.js';
import { useT } from './react-hooks.js';

const results = {
  ready: 'botDefaults.mermaidReady', missing: 'botDefaults.mermaidMissing',
  unsupported: 'botDefaults.mermaidUnsupported', busy: 'botDefaults.mermaidBusy',
  failed: 'botDefaults.mermaidFailed', timeout: 'botDefaults.mermaidTimeout',
  unavailable: 'botDefaults.mermaidUnavailable',
} as const;

export function MermaidSettingsGroup({ bot, blocked, disabled, putCardPref }: {
  bot: BotDefaultsRow;
  blocked: boolean;
  disabled: boolean;
  putCardPref(patch: Partial<MermaidSettings>): Promise<DashboardJsonResponse>;
}) {
  const tr = useT();
  const saved = mermaidSettings(bot);
  const [draft, setDraft] = useState<Partial<Record<MermaidLimit, string>>>({});
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<StatusMessage>(null);
  const [checking, setChecking] = useState(false);
  const [probe, setProbe] = useState<{ status: keyof typeof results; missing?: string[] }>();
  const edits: Partial<MermaidSettings> = {};
  const invalid = new Set<MermaidLimit>();
  for (const key of mermaidLimitKeys) {
    const value = draft[key];
    if (value === undefined) continue;
    if (!value.trim() || !validMermaidLimit(key, Number(value))) invalid.add(key);
    else if (saved[key] !== Number(value)) edits[key] = Number(value);
  }

  async function save(patch: Partial<MermaidSettings>) {
    const ok = await saveBotField({
      request: () => putCardPref(patch), setBusy: setSaving, setStatus,
      saved: tr('botDefaults.cardPrefSaved'),
      errorText: () => tr('botDefaults.mermaidSaveError'),
    });
    if (ok && patch.replyCardMermaid === undefined) setDraft({});
  }

  async function check() {
    setChecking(true);
    try {
      const res = await sendJson('POST', '/api/bots/' + encodeURIComponent(bot.larkAppId) + '/mermaid-check');
      setProbe(res.ok && Object.hasOwn(results, res.body?.status) ? res.body : { status: 'unavailable' });
    } catch {
      setProbe({ status: 'unavailable' });
    } finally { setChecking(false); }
  }

  return <section className="bd-card-setting-group bd-mermaid" data-card-mermaid-group>
    <h4 className="bd-card-setting-heading">{tr('botDefaults.replyCardMermaid')}</h4>
    <ToggleRow checked={saved.replyCardMermaid} disabled={disabled || saving}
      title={tr('botDefaults.replyCardMermaidTitle')} help={tr('botDefaults.replyCardMermaidHelp')} dataAction="toggle-reply-card-mermaid"
      description={tr('botDefaults.replyCardMermaidDescription')}
      onChange={replyCardMermaid => void save({ replyCardMermaid })} />
    {blocked && <p className="bd-card-setting-copy">{tr('botDefaults.mermaidBlocked')}</p>}
    <div className="bd-mermaid-check">
      <button type="button" data-action="check-mermaid" disabled={checking}
        onClick={() => void check()}>{tr(checking ? 'botDefaults.mermaidChecking' : 'botDefaults.mermaidCheck')}</button>
      <span role="status" data-result={checking ? undefined : probe?.status}>
        {checking || !probe ? tr('botDefaults.mermaidLocal') : tr(results[probe.status])}
        {!checking && probe?.status === 'missing' && ' ' + probe.missing?.join(', ')}
      </span>
    </div>
    <div className="bd-mermaid-inputs">
      <label>
        <span>{tr('botDefaults.mermaidCount')}</span>
        <input type="number" min={mermaidLimits.replyCardMermaidMaxDiagrams.min}
          max={mermaidLimits.replyCardMermaidMaxDiagrams.max} step={1} required
          data-input="replyCardMermaidMaxDiagrams"
          disabled={saving || disabled} aria-invalid={invalid.has('replyCardMermaidMaxDiagrams')}
          value={draft.replyCardMermaidMaxDiagrams ?? saved.replyCardMermaidMaxDiagrams}
          onChange={event => {
            setDraft({ ...draft, replyCardMermaidMaxDiagrams: event.currentTarget.value });
            setStatus(null);
          }} />
        <small>{mermaidLimits.replyCardMermaidMaxDiagrams.min}–{mermaidLimits.replyCardMermaidMaxDiagrams.max} · {tr('botDefaults.mermaidDistinct')}</small>
      </label>
      <label>
        <span>{tr('botDefaults.mermaidSeconds')}</span>
        <input type="number" min={mermaidLimits.replyCardMermaidTimeoutSeconds.min}
          max={mermaidLimits.replyCardMermaidTimeoutSeconds.max} step={1} required
          data-input="replyCardMermaidTimeoutSeconds"
          disabled={saving || disabled} aria-invalid={invalid.has('replyCardMermaidTimeoutSeconds')}
          value={draft.replyCardMermaidTimeoutSeconds ?? saved.replyCardMermaidTimeoutSeconds}
          onChange={event => {
            setDraft({ ...draft, replyCardMermaidTimeoutSeconds: event.currentTarget.value });
            setStatus(null);
          }} />
        <small>{mermaidLimits.replyCardMermaidTimeoutSeconds.min}–{mermaidLimits.replyCardMermaidTimeoutSeconds.max} · {tr('botDefaults.mermaidTotal')}</small>
      </label>
      <label>
        <span>{tr('botDefaults.mermaidHours')}</span>
        <input type="number" min={mermaidLimits.replyCardMermaidCacheHours.min}
          max={mermaidLimits.replyCardMermaidCacheHours.max} step={1} required
          data-input="replyCardMermaidCacheHours"
          disabled={saving || disabled} aria-invalid={invalid.has('replyCardMermaidCacheHours')}
          value={draft.replyCardMermaidCacheHours ?? saved.replyCardMermaidCacheHours}
          onChange={event => {
            setDraft({ ...draft, replyCardMermaidCacheHours: event.currentTarget.value });
            setStatus(null);
          }} />
        <small>{mermaidLimits.replyCardMermaidCacheHours.min}–{mermaidLimits.replyCardMermaidCacheHours.max} · {tr('botDefaults.mermaidZero')}</small>
      </label>
      <label>
        <span>{tr('botDefaults.mermaidWidth')}</span>
        <input type="number" min={0}
          max={mermaidLimits.replyCardMermaidMaxWidth.max} step={1} required
          data-input="replyCardMermaidMaxWidth"
          disabled={saving || disabled} aria-invalid={invalid.has('replyCardMermaidMaxWidth')}
          value={draft.replyCardMermaidMaxWidth ?? saved.replyCardMermaidMaxWidth}
          onChange={event => {
            setDraft({ ...draft, replyCardMermaidMaxWidth: event.currentTarget.value });
            setStatus(null);
          }} />
        <small>{mermaidLimits.replyCardMermaidMaxWidth.min}–{mermaidLimits.replyCardMermaidMaxWidth.max} · {tr('botDefaults.mermaidFullWidth')}</small>
      </label>
    </div>
    <div className="bd-mermaid-actions">
      <button type="button" className="primary" data-action="save-mermaid"
        disabled={disabled || saving || invalid.size > 0 || !Object.keys(edits).length}
        onClick={() => void save(edits)}>{tr('botDefaults.mermaidSave')}</button>
      <span role="status" data-error={invalid.size > 0 || status?.ok === false}>
        {invalid.size ? tr('botDefaults.mermaidInvalid') : status?.text}
      </span>
    </div>
  </section>;
}
