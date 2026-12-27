import { useEffect, useState } from 'react';
import {
  BOT_ROUND_DEFAULT_MAX_ROUNDS,
  BOT_ROUND_MAX_MAX_ROUNDS,
  BOT_ROUND_MIN_MAX_ROUNDS,
  resolveGroupChatPolicy,
  type BotRoundMode,
  type GroupAccessSetting,
  type GroupChatPolicyConfig,
} from '../../core/group-chat-policy.js';
import type { BotDefaultsRow } from './bot-defaults.js';
import { sendJson } from './dashboard-api.js';
import { useT } from './react-hooks.js';

export type PatchGroupChatPolicyBot = (
  appId: string,
  patch: Partial<Pick<BotDefaultsRow, 'groupChatPolicy'>>,
) => void;

export function GroupChatPolicyBotSection(props: {
  bot: BotDefaultsRow;
  patchBot: PatchGroupChatPolicyBot;
}) {
  const tr = useT();
  const saved = props.bot.groupChatPolicy ?? null;
  const resolved = resolveGroupChatPolicy({ groupChatPolicy: saved ?? undefined }, undefined);

  const [humans, setHumans] = useState<GroupAccessSetting>(resolved.humans.effective);
  const [bots, setBots] = useState<GroupAccessSetting>(resolved.bots.effective);
  const [roundMode, setRoundMode] = useState<BotRoundMode>(resolved.botRounds.effective.mode);
  const [maxRoundsDraft, setMaxRoundsDraft] = useState<string>(
    String(resolved.botRounds.effective.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS),
  );
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; ok: boolean } | null>(null);

  useEffect(() => {
    const next = resolveGroupChatPolicy({ groupChatPolicy: props.bot.groupChatPolicy ?? undefined }, undefined);
    setHumans(next.humans.effective);
    setBots(next.bots.effective);
    setRoundMode(next.botRounds.effective.mode);
    setMaxRoundsDraft(String(next.botRounds.effective.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS));
  }, [props.bot.groupChatPolicy]);

  const parsedRounds = Number(maxRoundsDraft.trim());
  const roundsValid = roundMode === 'unlimited'
    || (Number.isInteger(parsedRounds)
      && parsedRounds >= BOT_ROUND_MIN_MAX_ROUNDS
      && parsedRounds <= BOT_ROUND_MAX_MAX_ROUNDS);

  async function persist(next: {
    humans: GroupAccessSetting;
    bots: GroupAccessSetting;
    roundMode: BotRoundMode;
    maxRoundsRaw: string;
  }): Promise<void> {
    const rollback = () => {
      const cur = resolveGroupChatPolicy({ groupChatPolicy: props.bot.groupChatPolicy ?? undefined }, undefined);
      setHumans(cur.humans.effective);
      setBots(cur.bots.effective);
      setRoundMode(cur.botRounds.effective.mode);
      setMaxRoundsDraft(String(cur.botRounds.effective.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS));
    };
    if (next.roundMode !== 'unlimited') {
      const n = Number(next.maxRoundsRaw.trim());
      if (!Number.isInteger(n) || n < BOT_ROUND_MIN_MAX_ROUNDS || n > BOT_ROUND_MAX_MAX_ROUNDS) {
        rollback();
        setStatus({
          text: tr('botDefaults.groupChatPolicyInvalidRounds', {
            min: BOT_ROUND_MIN_MAX_ROUNDS,
            max: BOT_ROUND_MAX_MAX_ROUNDS,
          }),
          ok: false,
        });
        return;
      }
    }
    const maxRounds = next.roundMode === 'unlimited'
      ? undefined
      : Number(next.maxRoundsRaw.trim());
    const policyBody: GroupChatPolicyConfig = {
      humans: next.humans,
      bots: next.bots,
      botRounds: next.roundMode === 'unlimited'
        ? { mode: 'unlimited' }
        : { mode: next.roundMode, maxRounds },
    };
    setBusy(true);
    setStatus(null);
    try {
      const res = await sendJson(
        'PUT',
        `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/group-chat-policy`,
        { groupChatPolicy: policyBody },
      );
      const body = res.body as { ok?: boolean; error?: string; groupChatPolicy?: GroupChatPolicyConfig | null };
      if (!res.ok || body?.ok !== true) {
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      props.patchBot(props.bot.larkAppId, { groupChatPolicy: body.groupChatPolicy ?? null });
      setStatus({ text: tr('botDefaults.groupChatPolicySaved'), ok: true });
    } catch (err) {
      rollback();
      const rawErr = err instanceof Error ? err.message : String(err);
      const displayErr = rawErr === 'would_open_bot' ? tr('groups.chatPolicyWouldOpenBot') : rawErr;
      setStatus({
        text: tr('botDefaults.groupChatPolicySaveFailed', {
          error: displayErr,
        }),
        ok: false,
      });
    } finally {
      setBusy(false);
    }
  }

  async function clearAll(): Promise<void> {
    setBusy(true);
    setStatus(null);
    try {
      const res = await sendJson(
        'PUT',
        `/api/bots/${encodeURIComponent(props.bot.larkAppId)}/group-chat-policy`,
        { groupChatPolicy: null },
      );
      const body = res.body as { ok?: boolean; error?: string; groupChatPolicy?: GroupChatPolicyConfig | null };
      if (!res.ok || body?.ok !== true) {
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      props.patchBot(props.bot.larkAppId, { groupChatPolicy: null });
      setStatus({ text: tr('botDefaults.groupChatPolicyCleared'), ok: true });
    } catch (err) {
      const rawErr = err instanceof Error ? err.message : String(err);
      const displayErr = rawErr === 'would_open_bot' ? tr('groups.chatPolicyWouldOpenBot') : rawErr;
      setStatus({
        text: tr('botDefaults.groupChatPolicySaveFailed', {
          error: displayErr,
        }),
        ok: false,
      });
    } finally {
      setBusy(false);
    }
  }

  const breakerEffective = {
    enabled: props.bot.botLoopBreaker?.enabled ?? props.bot.botLoopBreakerDefault?.enabled ?? true,
    limit: props.bot.botLoopBreaker?.limit ?? props.bot.botLoopBreakerDefault?.limit ?? 100,
  };
  const accessLabel = (mode: GroupAccessSetting) => tr(
    mode === 'open' ? 'botDefaults.groupChatPolicyAccessOpen' : 'botDefaults.groupChatPolicyAccessRestricted',
  );
  const roundLabel = (mode: BotRoundMode, n: number) => (
    mode === 'confirm'
      ? tr('botDefaults.groupChatPolicyRoundConfirmSummary', { n })
      : mode === 'pause'
        ? tr('botDefaults.groupChatPolicyRoundPauseSummary', { n })
        : tr('botDefaults.groupChatPolicyRoundUnlimited')
  );
  const sourceLabel = (src: 'bot' | 'default' | 'chat') => tr(
    src === 'bot' ? 'botDefaults.groupChatPolicySourceBot' : 'botDefaults.groupChatPolicySourceDefault',
  );

  const hasSavedOverride = saved !== null;
  const appId = props.bot.larkAppId;

  return (
    <section className="bd-section" data-group-chat-policy-bot={appId}>
      <h3 className="bd-section-title">{tr('botDefaults.sectionGroupChatPolicy')}</h3>
      <p className="bd-section-note">{tr('botDefaults.groupChatPolicyIntro')}</p>

      <div className="bd-row" style={{ marginTop: 10 }}>
        <div className="bd-field">
          <label htmlFor={`gcp-humans-${appId}`}><strong>{tr('botDefaults.groupChatPolicyHumans')}</strong></label>
          <select
            id={`gcp-humans-${appId}`}
            data-gcp-field="humans"
            className="settings-select"
            value={humans}
            disabled={busy}
            onChange={e => {
              const nextHumans = e.currentTarget.value as GroupAccessSetting;
              setHumans(nextHumans);
              void persist({ humans: nextHumans, bots, roundMode, maxRoundsRaw: maxRoundsDraft });
            }}
          >
            <option value="restricted">{tr('botDefaults.groupChatPolicyAccessRestricted')}</option>
            <option value="open">{tr('botDefaults.groupChatPolicyAccessOpen')}</option>
          </select>
          <small className="bd-section-note" data-gcp-effective="humans">
            {tr('botDefaults.groupChatPolicyEffectiveLine', {
              value: accessLabel(resolved.humans.effective),
              source: sourceLabel(resolved.humans.source),
            })}
          </small>
        </div>
      </div>

      <div className="bd-row" style={{ marginTop: 10 }}>
        <div className="bd-field">
          <label htmlFor={`gcp-bots-${appId}`}><strong>{tr('botDefaults.groupChatPolicyBots')}</strong></label>
          <select
            id={`gcp-bots-${appId}`}
            data-gcp-field="bots"
            className="settings-select"
            value={bots}
            disabled={busy}
            onChange={e => {
              const nextBots = e.currentTarget.value as GroupAccessSetting;
              setBots(nextBots);
              void persist({ humans, bots: nextBots, roundMode, maxRoundsRaw: maxRoundsDraft });
            }}
          >
            <option value="restricted">{tr('botDefaults.groupChatPolicyAccessRestricted')}</option>
            <option value="open">{tr('botDefaults.groupChatPolicyAccessOpen')}</option>
          </select>
          <small className="bd-section-note" data-gcp-effective="bots">
            {tr('botDefaults.groupChatPolicyEffectiveLine', {
              value: accessLabel(resolved.bots.effective),
              source: sourceLabel(resolved.bots.source),
            })}
          </small>
        </div>
      </div>

      <div className="bd-row" style={{ marginTop: 10 }}>
        <div className="bd-field">
          <label htmlFor={`gcp-rounds-mode-${appId}`}><strong>{tr('botDefaults.groupChatPolicyBotRounds')}</strong></label>
          <select
            id={`gcp-rounds-mode-${appId}`}
            data-gcp-field="botRoundsMode"
            className="settings-select"
            value={roundMode}
            disabled={busy}
            onChange={e => {
              const nextMode = e.currentTarget.value as BotRoundMode;
              setRoundMode(nextMode);
              const nextDraft = nextMode !== 'unlimited' && !maxRoundsDraft.trim()
                ? String(BOT_ROUND_DEFAULT_MAX_ROUNDS)
                : maxRoundsDraft;
              setMaxRoundsDraft(nextDraft);
              void persist({ humans, bots, roundMode: nextMode, maxRoundsRaw: nextDraft });
            }}
          >
            <option value="unlimited">{tr('botDefaults.groupChatPolicyRoundUnlimited')}</option>
            <option value="confirm">{tr('botDefaults.groupChatPolicyRoundConfirm')}</option>
            <option value="pause">{tr('botDefaults.groupChatPolicyRoundPause')}</option>
          </select>

          {roundMode !== 'unlimited' ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
              <label htmlFor={`gcp-rounds-max-${appId}`}>{tr('botDefaults.groupChatPolicyMaxRounds')}</label>
              <input
                id={`gcp-rounds-max-${appId}`}
                data-gcp-field="botRoundsMax"
                type="number"
                min={BOT_ROUND_MIN_MAX_ROUNDS}
                max={BOT_ROUND_MAX_MAX_ROUNDS}
                step={1}
                inputMode="numeric"
                className="settings-text-input"
                style={{ width: 96 }}
                value={maxRoundsDraft}
                disabled={busy}
                onChange={e => setMaxRoundsDraft(e.currentTarget.value)}
                onBlur={() => {
                  const persistedMax = String(resolved.botRounds.effective.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS);
                  if (roundsValid && maxRoundsDraft.trim() !== persistedMax) {
                    void persist({ humans, bots, roundMode, maxRoundsRaw: maxRoundsDraft });
                  }
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    void persist({ humans, bots, roundMode, maxRoundsRaw: maxRoundsDraft });
                  }
                }}
              />
              <span className="bd-section-note">{tr('botDefaults.groupChatPolicyMaxRoundsUnit')}</span>
              <button
                type="button"
                className="bd-btn"
                data-gcp-action="save-rounds"
                disabled={busy || !roundsValid}
                onClick={() => { void persist({ humans, bots, roundMode, maxRoundsRaw: maxRoundsDraft }); }}
              >
                {tr('groups.save')}
              </button>
            </div>
          ) : null}

          <small className="bd-section-note" data-gcp-effective="botRounds">
            {tr('botDefaults.groupChatPolicyEffectiveLine', {
              value: roundLabel(resolved.botRounds.effective.mode, resolved.botRounds.effective.maxRounds),
              source: sourceLabel(resolved.botRounds.source),
            })}
          </small>
        </div>
      </div>

      <p className="bd-section-note" style={{ marginTop: 10 }}>
        {tr('botDefaults.groupChatPolicyBoundaries', {
          breaker: breakerEffective.enabled
            ? tr('botDefaults.groupChatPolicyBreakerOn', { limit: breakerEffective.limit })
            : tr('botDefaults.groupChatPolicyBreakerOff'),
        })}
      </p>

      <div className="actions" style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 10 }}>
        {hasSavedOverride ? (
          <button
            type="button"
            className="bd-btn"
            data-gcp-action="clear"
            disabled={busy}
            onClick={() => { void clearAll(); }}
          >
            {tr('botDefaults.groupChatPolicyReset')}
          </button>
        ) : null}
        {status ? (
          <span
            role="status"
            aria-live="polite"
            data-gcp-status={status.ok ? 'ok' : 'error'}
            className={status.ok ? 'bd-status-ok' : 'bd-status-err'}
          >
            {status.text}
          </span>
        ) : null}
      </div>
    </section>
  );
}
