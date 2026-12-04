import { useEffect, useRef, useState } from 'react';
import { sendJson } from './dashboard-api.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { useT } from './react-hooks.js';

interface Item { sessionId: string; title: string; mode: string; status: string; error?: string }
interface Result { botId: string; ok: boolean; error?: string; items?: Item[] }

export function SessionPromptInjectionBulk(props: { bots: { larkAppId: string; botName?: string }[] }) {
  const tr = useT();
  const [all, setAll] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [mode, setMode] = useState<'none' | 'default'>('none');
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[]>([]);
  const [error, setError] = useState('');
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pollErrors = useRef(0);
  useEffect(() => () => { request.current++; if (timer.current) clearTimeout(timer.current); }, []);

  async function apply() {
    const generation = ++request.current;
    if (timer.current) clearTimeout(timer.current);
    setBusy(true); setError('');
    const botIds = all ? undefined : selected;
    try {
      const response = await sendJson('POST', '/api/session-prompt-injection', { mode, ...(botIds ? { botIds } : {}) }, controlCsrfHeaders());
      if (generation !== request.current) return;
      if (!response.ok) { setError(response.body.error ?? `http_${response.status}`); return; }
      const first = response.body.results as Result[];
      const statusBotIds = first.map(result => result.botId);
      setResults(first);
      const poll = async () => {
        try {
          const response = await sendJson('GET', `/api/session-prompt-injection?botIds=${encodeURIComponent(statusBotIds.join(','))}`);
          if (generation !== request.current) return;
          if (!response.ok) throw new Error(`http_${response.status}`);
          const pollResults = response.body.results as Result[];
          // The dashboard fan-out answers HTTP 200 with per-bot failures
          // (e.g. a daemon briefly unavailable); treat that as a transient
          // read failure so the poll retries with backoff instead of freezing.
          if (pollResults.some(result => result.ok === false)) throw new Error('fanout_unavailable');
          pollErrors.current = 0;
          const next = pollResults.map(result => {
            const submitted = first.find(prior => prior.botId === result.botId);
            if (submitted && !submitted.ok) return submitted;
            return { ...result, items: [...(submitted?.items?.filter(item => item.status === 'unsupported') ?? []),
              ...(result.items?.filter(item => item.mode === mode) ?? [])] };
          });
          setResults(next);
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

  return <details className="bd-section" data-session-prompt-injection-bulk>
    <summary>{tr('sessionInjection.title')}</summary>
    <p>{tr('sessionInjection.help')}</p>
    <label><input type="checkbox" checked={all} disabled={busy} onChange={event => setAll(event.currentTarget.checked)} /> {tr('sessionInjection.allBots')}</label>
    {!all && <div>{props.bots.map(bot => <label key={bot.larkAppId} style={{ display: 'block' }}>
      <input type="checkbox" checked={selected.includes(bot.larkAppId)} disabled={busy} onChange={event => {
        const checked = event.currentTarget.checked;
        setSelected(ids => checked ? [...ids, bot.larkAppId] : ids.filter(id => id !== bot.larkAppId));
      }} /> {bot.botName}
    </label>)}</div>}
    <select value={mode} disabled={busy} onChange={event => setMode(event.currentTarget.value as 'none' | 'default')} aria-label={tr('sessionInjection.mode')}>
      <option value="none">{tr('sessionInjection.none')}</option><option value="default">{tr('sessionInjection.default')}</option>
    </select>
    <button disabled={busy || (!all && !selected.length)} onClick={() => void apply()}>{tr('sessionInjection.apply')}</button>
    {error && <p role="alert">{error}</p>}
    {results.map(result => <div key={result.botId}>
      <strong>{props.bots.find(bot => bot.larkAppId === result.botId)?.botName ?? result.botId}</strong>
      {!result.ok && <p role="alert">{result.error}</p>}
      {result.items?.map(item => <p key={item.sessionId}>{item.title}: {tr(`sessionInjection.${item.status}` as Parameters<typeof tr>[0])}{item.error ? ` (${item.error})` : ''}</p>)}
    </div>)}
  </details>;
}
