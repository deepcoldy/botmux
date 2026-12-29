import { useEffect, useRef, useState } from 'react';
import {
  BOT_ROUND_DEFAULT_MAX_ROUNDS,
  BOT_ROUND_MAX_MAX_ROUNDS,
  BOT_ROUND_MIN_MAX_ROUNDS,
  type BotRoundMode,
  type GroupAccessSetting,
  type PolicyFieldSource,
} from '../../core/group-chat-policy.js';
import type { ChatGroupChatPolicyState } from '../../services/group-chat-policy-store.js';
import { useT } from './react-hooks.js';

type AccessChoice = 'inherit' | GroupAccessSetting;
type RoundChoice = 'inherit' | BotRoundMode;

type Props = {
  chatId: string;
  appId: string;
  botName: string;
  state?: ChatGroupChatPolicyState;
  sessionGroup?: boolean;
  disabled?: boolean;
  onSaved(): Promise<unknown>;
};

function accessChoiceFromState(state?: ChatGroupChatPolicyState, field: 'humans' | 'bots' = 'humans'): AccessChoice {
  const override = state?.override?.[field];
  return override === 'open' || override === 'restricted' ? override : 'inherit';
}

function roundChoiceFromState(state?: ChatGroupChatPolicyState): RoundChoice {
  const mode = state?.override?.botRounds?.mode;
  return mode === 'unlimited' || mode === 'confirm' || mode === 'pause' ? mode : 'inherit';
}

function maxRoundsFromState(state?: ChatGroupChatPolicyState): string {
  const overrideMax = state?.override?.botRounds?.maxRounds;
  if (typeof overrideMax === 'number') return String(overrideMax);
  const effMax = state?.resolved?.botRounds?.effective?.maxRounds;
  return String(typeof effMax === 'number' ? effMax : BOT_ROUND_DEFAULT_MAX_ROUNDS);
}

export function GroupChatPolicyRow(props: Props) {
  const tr = useT();
  const [savedState, setSavedState] = useState<ChatGroupChatPolicyState | null>(null);
  const shown = savedState ?? props.state;

  const [humans, setHumans] = useState<AccessChoice>(accessChoiceFromState(props.state, 'humans'));
  const [bots, setBots] = useState<AccessChoice>(accessChoiceFromState(props.state, 'bots'));
  const [roundChoice, setRoundChoice] = useState<RoundChoice>(roundChoiceFromState(props.state));
  const [maxRoundsDraft, setMaxRoundsDraft] = useState<string>(maxRoundsFromState(props.state));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const savingRef = useRef(false);

  useEffect(() => {
    if (savingRef.current) return;
    setSavedState(null);
    setHumans(accessChoiceFromState(props.state, 'humans'));
    setBots(accessChoiceFromState(props.state, 'bots'));
    setRoundChoice(roundChoiceFromState(props.state));
    setMaxRoundsDraft(maxRoundsFromState(props.state));
  }, [props.state]);

  const isSessionGroup = props.sessionGroup === true || shown?.isSessionGroup === true;
  const parsedRounds = Number(maxRoundsDraft.trim());
  const roundsValid = roundChoice === 'inherit' || roundChoice === 'unlimited'
    || (Number.isInteger(parsedRounds)
      && parsedRounds >= BOT_ROUND_MIN_MAX_ROUNDS
      && parsedRounds <= BOT_ROUND_MAX_MAX_ROUNDS);

  async function sendPatch(patch: Record<string, unknown>, onRollback?: () => void): Promise<void> {
    if (savingRef.current || props.disabled || isSessionGroup) return;
    savingRef.current = true;
    setSaving(true);
    setStatus(tr('groups.serialInputSaving'));
    try {
      const response = await fetch(
        `/api/groups/${encodeURIComponent(props.chatId)}/chat-policy/${encodeURIComponent(props.appId)}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        },
      );
      const body = await response.json();
      if (!response.ok || body?.ok !== true) {
        throw new Error(body?.error || body?.reason || `HTTP ${response.status}`);
      }
      const nextState: ChatGroupChatPolicyState | null = body?.resolved
        ? {
            chatId: props.chatId,
            override: body.override ?? null,
            botDefault: body.botDefault ?? null,
            resolved: body.resolved,
            isSessionGroup: body.isSessionGroup === true,
            legacyWholeChatGranted: body.legacyWholeChatGranted === true,
            isOncallChat: body.isOncallChat === true,
            botLoopBreaker: body.botLoopBreaker ?? shown?.botLoopBreaker ?? { enabled: true, limit: 100 },
          }
        : null;
      if (nextState) {
        setSavedState(nextState);
        setHumans(accessChoiceFromState(nextState, 'humans'));
        setBots(accessChoiceFromState(nextState, 'bots'));
        setRoundChoice(roundChoiceFromState(nextState));
        setMaxRoundsDraft(maxRoundsFromState(nextState));
      }
      setStatus(patch.clear ? tr('groups.chatPolicyCleared') : tr('groups.chatPolicySaved'));
      try { await props.onSaved(); }
      catch { setStatus(tr('groups.serialInputRefreshFailed')); }
    } catch (error) {
      onRollback?.();
      const raw = error instanceof Error ? error.message : String(error);
      const known: Record<string, string> = {
        session_group_not_configurable: tr('groups.chatPolicySessionGroupBlocked'),
        would_open_bot: tr('groups.chatPolicyWouldOpenBot'),
        invalid_bot_rounds_max: tr('botDefaults.groupChatPolicyInvalidRounds', {
          min: BOT_ROUND_MIN_MAX_ROUNDS,
          max: BOT_ROUND_MAX_MAX_ROUNDS,
        }),
      };
      setStatus(tr('groups.serialInputFailed', { error: known[raw] ?? raw }));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const accessLabel = (mode: GroupAccessSetting) => tr(
    mode === 'open' ? 'groups.chatPolicyAccessOpen' : 'groups.chatPolicyAccessRestricted',
  );
  const roundLabel = (mode: BotRoundMode, n: number) => (
    mode === 'confirm'
      ? tr('botDefaults.groupChatPolicyRoundConfirmSummary', { n })
      : mode === 'pause'
        ? tr('botDefaults.groupChatPolicyRoundPauseSummary', { n })
        : tr('botDefaults.groupChatPolicyRoundUnlimited')
  );
  const sourceLabel = (src: PolicyFieldSource) => tr(
    src === 'chat'
      ? 'groups.chatPolicySourceChat'
      : src === 'bot'
        ? 'groups.chatPolicySourceBot'
        : 'groups.chatPolicySourceDefault',
  );

  if (isSessionGroup) {
    return (
      <div className="group-chat-policy-row" data-group-chat-policy-row={props.appId} data-session-group="true">
        <small>{tr('groups.chatPolicySessionGroupBlocked')}</small>
      </div>
    );
  }

  const resolved = shown?.resolved;
  const botDefaultHumans: GroupAccessSetting = shown?.botDefault?.humans ?? 'restricted';
  const botDefaultBots: GroupAccessSetting = shown?.botDefault?.bots ?? 'restricted';
  const botDefaultRounds = shown?.botDefault?.botRounds ?? { mode: 'unlimited' as const };
  const botDefaultRoundText = roundLabel(
    botDefaultRounds.mode,
    botDefaultRounds.maxRounds ?? BOT_ROUND_DEFAULT_MAX_ROUNDS,
  );
  const hasAnyOverride = shown?.override !== null && shown?.override !== undefined;
  const prefix = `chat-policy-${props.chatId}-${props.appId}`;

  return (
    <div className="group-chat-policy-row" data-group-chat-policy-row={props.appId}>
      <div className="g-policy-item" style={{ marginBottom: 8 }}>
        <label htmlFor={`${prefix}-humans`}><strong>{tr('groups.chatPolicyHumans')}</strong></label>
        <select
          id={`${prefix}-humans`}
          data-chat-policy-field="humans"
          value={humans}
          disabled={props.disabled || saving}
          onChange={e => {
            const prev = humans;
            const next = e.currentTarget.value as AccessChoice;
            setHumans(next);
            void sendPatch({ humans: next }, () => setHumans(prev));
          }}
        >
          <option value="inherit">{tr('groups.chatPolicyInherit', { value: accessLabel(botDefaultHumans) })}</option>
          <option value="open">{tr('groups.chatPolicyAccessOpen')}</option>
          <option value="restricted">{tr('groups.chatPolicyAccessRestricted')}</option>
        </select>
        {resolved ? (
          <small data-chat-policy-effective="humans" style={{ display: 'block' }}>
            {tr('groups.chatPolicyEffectiveLine', {
              value: accessLabel(resolved.humans.effective),
              source: sourceLabel(resolved.humans.source),
            })}
          </small>
        ) : null}
      </div>

      <div className="g-policy-item" style={{ marginBottom: 8 }}>
        <label htmlFor={`${prefix}-bots`}><strong>{tr('groups.chatPolicyBots')}</strong></label>
        <select
          id={`${prefix}-bots`}
          data-chat-policy-field="bots"
          value={bots}
          disabled={props.disabled || saving}
          onChange={e => {
            const prev = bots;
            const next = e.currentTarget.value as AccessChoice;
            setBots(next);
            void sendPatch({ bots: next }, () => setBots(prev));
          }}
        >
          <option value="inherit">{tr('groups.chatPolicyInherit', { value: accessLabel(botDefaultBots) })}</option>
          <option value="open">{tr('groups.chatPolicyAccessOpen')}</option>
          <option value="restricted">{tr('groups.chatPolicyAccessRestricted')}</option>
        </select>
        {resolved ? (
          <small data-chat-policy-effective="bots" style={{ display: 'block' }}>
            {tr('groups.chatPolicyEffectiveLine', {
              value: accessLabel(resolved.bots.effective),
              source: sourceLabel(resolved.bots.source),
            })}
          </small>
        ) : null}
      </div>

      <div className="g-policy-item" style={{ marginBottom: 8 }}>
        <label htmlFor={`${prefix}-rounds`}><strong>{tr('groups.chatPolicyBotRounds')}</strong></label>
        <select
          id={`${prefix}-rounds`}
          data-chat-policy-field="botRoundsMode"
          value={roundChoice}
          disabled={props.disabled || saving}
          onChange={e => {
            const prev = roundChoice;
            const next = e.currentTarget.value as RoundChoice;
            setRoundChoice(next);
            if (next === 'inherit') {
              void sendPatch({ botRounds: 'inherit' }, () => setRoundChoice(prev));
            } else if (next === 'unlimited') {
              void sendPatch({ botRounds: { mode: 'unlimited' } }, () => setRoundChoice(prev));
            } else {
              const n = Number(maxRoundsDraft.trim());
              const safeN = Number.isInteger(n) && n >= BOT_ROUND_MIN_MAX_ROUNDS && n <= BOT_ROUND_MAX_MAX_ROUNDS
                ? n
                : BOT_ROUND_DEFAULT_MAX_ROUNDS;
              setMaxRoundsDraft(String(safeN));
              void sendPatch({ botRounds: { mode: next, maxRounds: safeN } }, () => setRoundChoice(prev));
            }
          }}
        >
          <option value="inherit">{tr('groups.chatPolicyInherit', { value: botDefaultRoundText })}</option>
          <option value="unlimited">{tr('botDefaults.groupChatPolicyRoundUnlimited')}</option>
          <option value="confirm">{tr('botDefaults.groupChatPolicyRoundConfirm')}</option>
          <option value="pause">{tr('botDefaults.groupChatPolicyRoundPause')}</option>
        </select>

        {roundChoice === 'confirm' || roundChoice === 'pause' ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
            <label htmlFor={`${prefix}-rounds-max`}>{tr('botDefaults.groupChatPolicyMaxRounds')}</label>
            <input
              id={`${prefix}-rounds-max`}
              data-chat-policy-field="botRoundsMax"
              type="number"
              min={BOT_ROUND_MIN_MAX_ROUNDS}
              max={BOT_ROUND_MAX_MAX_ROUNDS}
              step={1}
              inputMode="numeric"
              style={{ width: 84 }}
              value={maxRoundsDraft}
              disabled={props.disabled || saving}
              onChange={e => setMaxRoundsDraft(e.currentTarget.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && roundsValid) {
                  void sendPatch({ botRounds: { mode: roundChoice, maxRounds: Number(maxRoundsDraft.trim()) } });
                }
              }}
            />
            <span>{tr('botDefaults.groupChatPolicyMaxRoundsUnit')}</span>
            <button
              type="button"
              data-chat-policy-action="save-rounds"
              disabled={props.disabled || saving || !roundsValid}
              onClick={() => {
                if (!roundsValid) return;
                void sendPatch({ botRounds: { mode: roundChoice, maxRounds: Number(maxRoundsDraft.trim()) } });
              }}
            >
              {tr('groups.save')}
            </button>
          </div>
        ) : null}

        {resolved ? (
          <small data-chat-policy-effective="botRounds" style={{ display: 'block' }}>
            {tr('groups.chatPolicyEffectiveLine', {
              value: roundLabel(resolved.botRounds.effective.mode, resolved.botRounds.effective.maxRounds),
              source: sourceLabel(resolved.botRounds.source),
            })}
          </small>
        ) : null}
      </div>

      {shown ? (
        <div className="g-policy-meta" style={{ marginBottom: 6 }}>
          {shown.legacyWholeChatGranted ? (
            <small data-chat-policy-legacy="allowedChatGroups" style={{ display: 'block' }}>
              {tr('groups.chatPolicyLegacyWholeChatNote')}
            </small>
          ) : null}
          {shown.isOncallChat ? (
            <small data-chat-policy-legacy="oncall" style={{ display: 'block' }}>
              {tr('groups.chatPolicyOncallNote')}
            </small>
          ) : null}
          <small data-chat-policy-breaker="" style={{ display: 'block' }}>
            {tr('groups.chatPolicyBreakerNote', {
              breaker: shown.botLoopBreaker.enabled
                ? tr('botDefaults.groupChatPolicyBreakerOn', { limit: shown.botLoopBreaker.limit })
                : tr('botDefaults.groupChatPolicyBreakerOff'),
            })}
          </small>
        </div>
      ) : null}

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {hasAnyOverride ? (
          <button
            type="button"
            data-chat-policy-action="clear"
            disabled={props.disabled || saving}
            onClick={() => { void sendPatch({ clear: true }); }}
          >
            {tr('groups.chatPolicyClear')}
          </button>
        ) : null}
        <small role="status" aria-live="polite" data-chat-policy-status="">{status}</small>
      </div>
    </div>
  );
}
