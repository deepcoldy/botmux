import { useCallback, useEffect, useRef, useState } from 'react';
import { sendJson } from './dashboard-api.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { useT } from './react-hooks.js';
import { ui } from './ui.js';
import { confirm } from './confirm-modal.js';

const SESSION_UPDATE_ERRORS: Record<string, Parameters<ReturnType<typeof useT>>[0]> = {
  prompt_injection_scope_changed: 'sessionInjection.scopeChanged',
  agent_managed_prompt_injection: 'sessionInjection.agentManaged',
  agent_prompt_injection_not_managed: 'sessionInjection.enableAgentFirst',
  agent_prompt_injection_not_synced: 'sessionInjection.syncFirst',
  no_linked_bots: 'sessionInjection.noLinkedBots',
  invalid_bot_scope: 'sessionInjection.scopeChanged',
  invalid_prompt_injection: 'sessionInjection.submitFailed',
};

type PromptMode = 'none' | 'default';
interface Item { sessionId: string; title: string; mode: string; status: string; error?: string }
interface Result { botId: string; ok: boolean; error?: string; items?: Item[] }
type BotRef = { larkAppId: string; botName?: string };

const ACTIVE_STATUSES = new Set(['pending', 'retiring', 'restarting']);

/**
 * Submits an update and polls per-bot progress. Shared by the scoped Bot/Agent
 * actions and the fleet/multi-bot action so the completion and retry semantics
 * stay identical.
 */
function usePromptInjectionProgress() {
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[]>([]);
  // Submit-phase errors (bad scope / network) must not read as a status-query failure.
  const [submitError, setSubmitError] = useState('');
  const [pollError, setPollError] = useState(false);
  const visibleResults = useRef<Result[]>([]);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pollErrors = useRef(0);
  // Ids still being polled and ids the server reported as permanently gone. A
  // deleted bot returns bot_not_configured; it is terminal, not a transient read.
  const pollIds = useRef<string[]>([]);
  const ghostIds = useRef<Set<string>>(new Set());

  const clearTimer = useCallback(() => { if (timer.current) clearTimeout(timer.current); }, []);
  const cancel = useCallback(() => { request.current += 1; clearTimer(); }, [clearTimer]);
  const reset = useCallback(() => {
    request.current += 1;
    clearTimer();
    visibleResults.current = [];
    pollIds.current = [];
    ghostIds.current = new Set();
    setResults([]); setSubmitError(''); setPollError(false); setBusy(false);
  }, [clearTimer]);

  useEffect(() => () => { request.current += 1; if (timer.current) clearTimeout(timer.current); }, []);

  const run = useCallback(async (postBody: unknown, mode: PromptMode) => {
    const generation = ++request.current;
    clearTimer();
    setBusy(true); setSubmitError(''); setPollError(false); pollErrors.current = 0;
    try {
      const response = await sendJson('POST', '/api/session-prompt-injection', postBody, controlCsrfHeaders());
      if (generation !== request.current) return;
      if (!response.ok) { setSubmitError(response.body.error ?? `http_${response.status}`); return; }
      const first = response.body.results as Result[];
      const statusBotIds = first.filter(result => result.ok).map(result => result.botId);
      pollIds.current = statusBotIds;
      ghostIds.current = new Set();
      visibleResults.current = first;
      setResults(first);
      const poll = async () => {
        try {
          const response = await sendJson('GET', `/api/session-prompt-injection?botIds=${encodeURIComponent(pollIds.current.join(','))}`);
          if (generation !== request.current) return;
          if (!response.ok) throw new Error(`http_${response.status}`);
          const pollResults = response.body.results as Result[];
          const transientFailures: Result[] = [];
          const next = first.map(submitted => {
            if (!submitted.ok) return submitted;
            const result = pollResults.find(result => result.botId === submitted.botId);
            if (!result) {
              // A previously confirmed ghost is no longer queried; keep its terminal view.
              if (ghostIds.current.has(submitted.botId)) {
                return visibleResults.current.find(prior => prior.botId === submitted.botId) ?? submitted;
              }
              throw new Error('missing_bot_status');
            }
            const prior = visibleResults.current.find(item => item.botId === result.botId) ?? submitted;
            if (!result.ok) {
              if (result.error === 'bot_not_configured') {
                // Permanent removal: terminalize any stale active items and stop querying it.
                ghostIds.current.add(result.botId);
                pollIds.current = pollIds.current.filter(id => id !== result.botId);
                return {
                  ...prior, ok: false, error: result.error,
                  items: (prior.items ?? []).map(item => ACTIVE_STATUSES.has(item.status)
                    ? { ...item, status: 'failed', error: 'bot_removed' }
                    : item),
                };
              }
              transientFailures.push(result);
              return { ...prior, ok: false, error: result.error };
            }
            return { ...result, items: [...(submitted?.items?.filter(item => item.status === 'unsupported') ?? []),
              ...(result.items?.filter(item => item.mode === mode) ?? [])] };
          });
          visibleResults.current = next;
          setResults(next);
          const stillActive = next.some(result => result.items?.some(item => ACTIVE_STATUSES.has(item.status)));
          // Every session reached a terminal state: stop polling even if one status
          // read failed, otherwise a transient read error would retry and surface a
          // global failure on an already-finished update. The per-bot error stays.
          if (!stillActive) { pollErrors.current = 0; return; }
          // Preserve healthy progress before retrying unavailable daemon reads.
          if (transientFailures.length) throw new Error('fanout_unavailable');
          pollErrors.current = 0;
          timer.current = setTimeout(() => void poll(), 1500);
        } catch {
          if (generation !== request.current) return;
          // A transient status-read failure must not freeze the progress view:
          // retry with bounded backoff, then surface the error after the cap.
          pollErrors.current += 1;
          if (pollErrors.current <= 5) {
            timer.current = setTimeout(() => void poll(), Math.min(1500 * pollErrors.current, 5000));
          } else {
            setPollError(true);
          }
        }
      };
      if (first.some(result => result.items?.some(item => ACTIVE_STATUSES.has(item.status)))) {
        timer.current = setTimeout(() => void poll(), 1500);
      }
    } catch {
      if (generation === request.current) setSubmitError('network_error');
    } finally {
      if (generation === request.current) setBusy(false);
    }
  }, [clearTimer]);

  const updating = results.some(result => result.items?.some(item => ACTIVE_STATUSES.has(item.status)));
  return { busy, results, submitError, pollError, updating, run, reset, cancel };
}

function InjectionResults({ results, bots }: { results: Result[]; bots: BotRef[] }) {
  const tr = useT();
  return <div aria-live="polite">
    {results.map(result => <div key={result.botId} className="session-injection-result">
      <strong>{bots.find(bot => bot.larkAppId === result.botId)?.botName ?? result.botId}</strong>
      {!result.ok && <p role="alert">{result.error}</p>}
      {result.ok && !result.items?.length && <p className="bd-section-note">{tr('sessionInjection.empty')}</p>}
      {result.items?.map(item => <p key={item.sessionId}>{item.title}: {tr(`sessionInjection.${item.status}` as Parameters<typeof tr>[0])}{item.error ? ` (${item.error})` : ''}</p>)}
    </div>)}
  </div>;
}

function SubmitError({ code }: { code: string }) {
  const tr = useT();
  return <p role="alert">{tr(SESSION_UPDATE_ERRORS[code] ?? 'sessionInjection.submitFailed')}</p>;
}

export interface SessionPromptInjectionScope {
  bots: BotRef[];
  mode: PromptMode;
  scopeName: string;
  scope: { botId: string } | { agentId: string };
  disabled?: boolean;
  disabledReason?: string;
}

export function SessionPromptInjectionBulk(props: SessionPromptInjectionScope) {
  const tr = useT();
  const { mode } = props;
  const scopeKey = JSON.stringify([props.scope, props.bots.map(bot => bot.larkAppId), mode]);
  const [confirming, setConfirming] = useState(false);
  const confirmation = useRef<AbortController | null>(null);
  const progress = usePromptInjectionProgress();

  useEffect(() => {
    progress.reset();
    setConfirming(false);
    return () => { confirmation.current?.abort(); confirmation.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  useEffect(() => {
    if (props.disabled || !ui.authed) confirmation.current?.abort();
  }, [props.disabled, ui.authed]);

  async function apply() {
    if (!ui.authed || props.disabled || !props.bots.length || confirmation.current) return;
    const controller = new AbortController();
    confirmation.current = controller;
    setConfirming(true);
    const confirmScopeKey = ('agentId' in props.scope
      ? 'sessionInjection.confirmAgentScope'
      : 'sessionInjection.confirmBotScope') as Parameters<typeof tr>[0];
    const accepted = await confirm({
      title: tr('sessionInjection.confirmTitle'),
      message: tr('sessionInjection.confirmMessage', {
        scope: tr(confirmScopeKey, {
          name: props.scopeName, count: props.bots.length,
        }),
        mode: tr(mode === 'none' ? 'sessionInjection.none' : 'sessionInjection.default'),
        help: tr('sessionInjection.help'),
      }),
      confirmLabel: tr('sessionInjection.confirmApply'),
      cancelLabel: tr('sessionInjection.confirmCancel'),
      signal: controller.signal,
    });
    if (confirmation.current === controller) confirmation.current = null;
    setConfirming(false);
    if (!accepted || controller.signal.aborted) return;
    await progress.run({ ...props.scope, expected: { mode, botIds: props.bots.map(bot => bot.larkAppId) } }, mode);
  }

  const blocked = progress.updating && !progress.submitError && !progress.pollError;
  const scopeLabelKey = ('agentId' in props.scope
    ? 'sessionInjection.agentScope'
    : 'sessionInjection.botScope') as Parameters<typeof tr>[0];
  return <div className="session-injection-update" data-session-prompt-injection-bulk>
    <p className="bd-section-note">{tr('sessionInjection.scope', {
      scope: tr(scopeLabelKey, { count: props.bots.length }),
      mode: tr(mode === 'none' ? 'sessionInjection.none' : 'sessionInjection.default'),
    })}</p>
    <p className="bd-section-note">{tr('sessionInjection.help')}</p>
    <div className="actions">
      <button type="button" disabled={!ui.authed || confirming || progress.busy || blocked || props.disabled || !props.bots.length} onClick={() => void apply()}>
        {tr(progress.busy ? 'sessionInjection.submitting' : blocked ? 'sessionInjection.updating' : 'sessionInjection.apply')}
      </button>
    </div>
    {props.disabledReason && <p className="bd-section-note">{props.disabledReason}</p>}
    {progress.submitError && <SubmitError code={progress.submitError} />}
    {progress.pollError && <p role="alert">{tr('sessionInjection.requestFailed')}</p>}
    <InjectionResults results={progress.results} bots={props.bots} />
  </div>;
}

export interface SessionPromptInjectionFleetProps {
  bots: BotRef[];
}

/**
 * Published v3.63 fleet entry: every bot or an arbitrary subset, with an explicit
 * per-operation mode that does not change each bot's saved default for new sessions.
 */
export function SessionPromptInjectionFleet({ bots }: SessionPromptInjectionFleetProps) {
  const tr = useT();
  const [all, setAll] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [mode, setMode] = useState<PromptMode>('none');
  const [confirming, setConfirming] = useState(false);
  const confirmation = useRef<AbortController | null>(null);
  const progress = usePromptInjectionProgress();

  const effectiveIds = all ? bots.map(bot => bot.larkAppId) : selected;

  useEffect(() => () => { confirmation.current?.abort(); }, []);

  function toggleBot(id: string, checked: boolean) {
    setSelected(current => checked ? [...new Set([...current, id])] : current.filter(value => value !== id));
  }

  async function apply() {
    if (!ui.authed || confirmation.current || !effectiveIds.length) return;
    // Pin the confirmed snapshot before the modal: a roster change while the
    // dialog is open must not add/remove bots from the actual update. The server
    // still accepts the legacy bare {mode} for old callers; the new UI sends ids.
    const confirmedIds = [...effectiveIds];
    const confirmedAll = all;
    const controller = new AbortController();
    confirmation.current = controller;
    setConfirming(true);
    const scopeText = confirmedAll
      ? tr('sessionInjection.confirmFleetAll', { count: confirmedIds.length })
      : tr('sessionInjection.confirmFleetSelected', { count: confirmedIds.length });
    const accepted = await confirm({
      title: tr('sessionInjection.confirmTitle'),
      message: tr('sessionInjection.confirmMessage', {
        scope: scopeText,
        mode: tr(mode === 'none' ? 'sessionInjection.none' : 'sessionInjection.default'),
        help: `${tr('sessionInjection.help')}\n${tr('sessionInjection.tempModeNote')}`,
      }),
      confirmLabel: tr('sessionInjection.confirmApply'),
      cancelLabel: tr('sessionInjection.confirmCancel'),
      signal: controller.signal,
    });
    if (confirmation.current === controller) confirmation.current = null;
    setConfirming(false);
    if (!accepted || controller.signal.aborted) return;
    // Send the pinned snapshot explicitly. The server still accepts bare {mode}
    // (every configured bot) for older Dashboard callers.
    await progress.run({ mode, botIds: confirmedIds }, mode);
  }

  const blocked = progress.updating && !progress.submitError && !progress.pollError;
  return <div className="session-injection-fleet" data-session-prompt-injection-fleet>
    <p className="bd-section-note">{tr('sessionInjection.fleetIntro')}</p>
    <label className="session-injection-fleet-all">
      <input type="checkbox" checked={all} disabled={progress.busy} onChange={event => setAll(event.target.checked)} />
      {tr('sessionInjection.allBots')}（{bots.length}）
    </label>
    {!all && <div className="session-injection-fleet-bots">
      {bots.map(bot => <label key={bot.larkAppId}>
        <input type="checkbox" checked={selected.includes(bot.larkAppId)} disabled={progress.busy}
          onChange={event => toggleBot(bot.larkAppId, event.target.checked)} />
        {bot.botName ?? bot.larkAppId}
      </label>)}
    </div>}
    <label className="session-injection-fleet-mode">
      {tr('sessionInjection.mode')}
      <select value={mode} disabled={progress.busy} onChange={event => setMode(event.target.value as PromptMode)} aria-label={tr('sessionInjection.mode')}>
        <option value="none">{tr('sessionInjection.none')}</option>
        <option value="default">{tr('sessionInjection.default')}</option>
      </select>
    </label>
    <div className="actions">
      <button type="button" disabled={!ui.authed || confirming || progress.busy || blocked || !effectiveIds.length} onClick={() => void apply()}>
        {tr(progress.busy ? 'sessionInjection.submitting' : blocked ? 'sessionInjection.updating' : 'sessionInjection.apply')}
      </button>
    </div>
    {progress.submitError && <SubmitError code={progress.submitError} />}
    {progress.pollError && <p role="alert">{tr('sessionInjection.requestFailed')}</p>}
    <InjectionResults results={progress.results} bots={bots} />
  </div>;
}
