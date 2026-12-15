import { useEffect, useRef, useState } from 'react';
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
};

interface Item { sessionId: string; title: string; mode: string; status: string; error?: string }
interface Result { botId: string; ok: boolean; error?: string; items?: Item[] }

export interface SessionPromptInjectionScope {
  bots: { larkAppId: string; botName?: string }[];
  mode: 'none' | 'default';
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
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[]>([]);
  const [error, setError] = useState('');
  const visibleResults = useRef<Result[]>([]);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pollErrors = useRef(0);
  useEffect(() => {
    visibleResults.current = []; setResults([]); setError(''); setBusy(false); setConfirming(false);
    return () => { request.current++; confirmation.current?.abort(); confirmation.current = null; if (timer.current) clearTimeout(timer.current); };
  }, [scopeKey]);

  useEffect(() => {
    if (props.disabled || !ui.authed) confirmation.current?.abort();
  }, [props.disabled, ui.authed]);

  async function apply() {
    if (!ui.authed || props.disabled || !props.bots.length || confirmation.current) return;
    const generation = ++request.current;
    const controller = new AbortController();
    confirmation.current = controller;
    setConfirming(true);
    const accepted = await confirm({
      title: tr('sessionInjection.confirmTitle'),
      message: tr('sessionInjection.confirmMessage', {
        scope: tr('agentId' in props.scope ? 'sessionInjection.confirmAgentScope' : 'sessionInjection.confirmBotScope', {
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
    if (generation !== request.current) return;
    setConfirming(false);
    if (!accepted || controller.signal.aborted) return;
    if (timer.current) clearTimeout(timer.current);
    setBusy(true); setError('');
    pollErrors.current = 0;
    try {
      const response = await sendJson('POST', '/api/session-prompt-injection', { ...props.scope, expected: { mode, botIds: props.bots.map(bot => bot.larkAppId) } }, controlCsrfHeaders());
      if (generation !== request.current) return;
      if (!response.ok) { setError(response.body.error ?? `http_${response.status}`); return; }
      const first = response.body.results as Result[];
      const statusBotIds = first.filter(result => result.ok).map(result => result.botId);
      visibleResults.current = first;
      setResults(first);
      const poll = async () => {
        try {
          const response = await sendJson('GET', `/api/session-prompt-injection?botIds=${encodeURIComponent(statusBotIds.join(','))}`);
          if (generation !== request.current) return;
          if (!response.ok) throw new Error(`http_${response.status}`);
          const pollResults = response.body.results as Result[];
          const next = first.map(submitted => {
            if (!submitted.ok) return submitted;
            const result = pollResults.find(result => result.botId === submitted.botId);
            if (!result) throw new Error('missing_bot_status');
            if (!result.ok) return { ...(visibleResults.current.find(prior => prior.botId === result.botId) ?? submitted), ok: false, error: result.error };
            return { ...result, items: [...(submitted?.items?.filter(item => item.status === 'unsupported') ?? []),
              ...(result.items?.filter(item => item.mode === mode) ?? [])] };
          });
          visibleResults.current = next;
          setResults(next);
          // Preserve healthy progress before retrying unavailable daemon reads.
          if (pollResults.some(result => result.ok === false)) throw new Error('fanout_unavailable');
          pollErrors.current = 0;
          if (next.some(result => result.items?.some(item => ['pending', 'retiring', 'restarting'].includes(item.status)))) timer.current = setTimeout(() => void poll(), 1500);
        } catch {
          if (generation !== request.current) return;
          // A transient status-read failure must not freeze the progress view:
          // retry with bounded backoff, then surface the error after the cap.
          pollErrors.current += 1;
          if (pollErrors.current <= 5) {
            timer.current = setTimeout(() => void poll(), Math.min(1500 * pollErrors.current, 5000));
          } else {
            setError(tr('sessionInjection.requestFailed'));
          }
        }
      };
      if (first.some(result => result.items?.some(item => ['pending', 'retiring', 'restarting'].includes(item.status)))) timer.current = setTimeout(() => void poll(), 1500);
    } catch { if (generation === request.current) setError(tr('sessionInjection.requestFailed')); }
    finally { if (generation === request.current) setBusy(false); }
  }

  const updating = results.some(result => result.items?.some(item => ['pending', 'retiring', 'restarting'].includes(item.status)));
  return <div className="session-injection-update" data-session-prompt-injection-bulk>
    <p className="bd-section-note">{tr('sessionInjection.scope', {
      scope: tr('agentId' in props.scope ? 'sessionInjection.agentScope' : 'sessionInjection.botScope', { count: props.bots.length }),
      mode: tr(mode === 'none' ? 'sessionInjection.none' : 'sessionInjection.default'),
    })}</p>
    <p className="bd-section-note">{tr('sessionInjection.help')}</p>
    <div className="actions">
      <button type="button" disabled={!ui.authed || confirming || busy || (updating && !error) || props.disabled || !props.bots.length} onClick={() => void apply()}>
        {tr(busy ? 'sessionInjection.submitting' : updating && !error ? 'sessionInjection.updating' : 'sessionInjection.apply')}
      </button>
    </div>
    {props.disabledReason && <p className="bd-section-note">{props.disabledReason}</p>}
    {error && <p role="alert">{tr(SESSION_UPDATE_ERRORS[error] ?? 'sessionInjection.requestFailed')}</p>}
    <div aria-live="polite">
      {results.map(result => <div key={result.botId} className="session-injection-result">
        <strong>{props.bots.find(bot => bot.larkAppId === result.botId)?.botName ?? result.botId}</strong>
        {!result.ok && <p role="alert">{result.error}</p>}
        {result.ok && !result.items?.length && <p className="bd-section-note">{tr('sessionInjection.empty')}</p>}
        {result.items?.map(item => <p key={item.sessionId}>{item.title}: {tr(`sessionInjection.${item.status}` as Parameters<typeof tr>[0])}{item.error ? ` (${item.error})` : ''}</p>)}
      </div>)}
    </div>
  </div>;
}
