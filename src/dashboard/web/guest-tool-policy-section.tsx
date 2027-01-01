import { useContext, useEffect, useState } from 'react';
import type { BotDefaultsRow } from './bot-defaults.js';
import type { PatchBot } from './bot-defaults-payload.js';
import { BotProfileRequestContext } from './wecom-bot-config.js';
import { providerBotKey } from './providers/registry.js';
import { useT } from './react-hooks.js';
import { confirm } from './confirm-modal.js';
import { configErrorText, saveBotField, type StatusMessage } from './bot-defaults-save.js';
import { readOnlyToolSupportForCli } from './bot-defaults-model.js';
import {
  READ_ONLY_TOOL_KEYS,
  effectiveReadOnlyToolOptions,
  type ReadOnlyToolKey,
  type ReadOnlyToolOptions,
} from '../../core/read-only-tool-options.js';
import {
  GUEST_TOOL_POLICIES,
  guestToolPolicyChangeRequiresConfirmation,
  type GuestToolPolicy,
  type ResolvedGuestToolPolicy,
} from '../../core/guest-tool-policy.js';
import { guestGuardSupport } from '../../core/guest-guard/support.js';

const GUEST_POLICY_LABEL_KEYS: Record<GuestToolPolicy, string> = {
  off: 'botDefaults.guestToolPolicyOff',
  guarded: 'botDefaults.guestToolPolicyGuarded',
  readonly: 'botDefaults.guestToolPolicyReadonly',
};

const READ_ONLY_TOOL_LABEL_KEYS: Record<ReadOnlyToolKey, string> = {
  workspaceCode: 'botDefaults.readOnlyTool.workspaceCode',
  chatHistory: 'botDefaults.readOnlyTool.chatHistory',
  larkRead: 'botDefaults.readOnlyTool.larkRead',
  ghRead: 'botDefaults.readOnlyTool.ghRead',
  extensionsRead: 'botDefaults.readOnlyTool.extensionsRead',
  webRead: 'botDefaults.readOnlyTool.webRead',
};

function effectivePolicy(bot: BotDefaultsRow): ResolvedGuestToolPolicy {
  if (bot.guestToolPolicy) return bot.guestToolPolicy;
  return bot.sandboxMode === 'readonly'
    ? { mode: 'readonly', source: 'legacy-sandbox' }
    : { mode: 'off', source: 'default' };
}

/** The only editable visitor-permission entry. File-sandbox modes deliberately
 * live in a separate section and never silently change this field. */
export function GuestToolPolicySection(props: { bot: BotDefaultsRow; patchBot: PatchBot }) {
  const { bot, patchBot } = props;
  const sendJson = useContext(BotProfileRequestContext);
  const tr = useT();
  const savedPolicy = effectivePolicy(bot);
  const [selected, setSelected] = useState<GuestToolPolicy>(savedPolicy.mode);
  const [readOnlyTools, setReadOnlyTools] = useState<ReadOnlyToolOptions>(() => effectiveReadOnlyToolOptions(bot.readOnlyTools));
  const [status, setStatus] = useState<StatusMessage>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSelected(savedPolicy.mode);
    setReadOnlyTools(effectiveReadOnlyToolOptions(bot.readOnlyTools));
  }, [bot.larkAppId, bot.guestToolPolicy?.mode, bot.guestToolPolicy?.source, bot.sandboxMode, bot.readOnlyTools]);

  const readOnlySupport = readOnlyToolSupportForCli(bot.cliId);
  const guardSupport = bot.guestGuard ?? guestGuardSupport({
    cliId: bot.cliId ?? undefined, wrapperCli: bot.wrapperCli, cliLaunchMode: bot.cliLaunchMode,
    backendType: bot.backendType ?? bot.defaultBackendType ?? undefined,
  });
  const unavailable = (mode: GuestToolPolicy) => (mode === 'readonly' && readOnlySupport === 'unknown')
    || (mode === 'guarded' && !guardSupport.ok);

  async function save(next: GuestToolPolicy, nextTools: ReadOnlyToolOptions = readOnlyTools): Promise<void> {
    if (busy || unavailable(next)) return;
    const previous = selected;
    const previousTools = readOnlyTools;
    const replacesFileSandbox = next === 'readonly'
      && (bot.readIsolation === true
        || bot.sandboxMode === 'oncall'
        || bot.sandboxMode === 'scratch'
        || bot.sandbox === true);
    const requiresConfirmation = guestToolPolicyChangeRequiresConfirmation(previous, next)
      || replacesFileSandbox;
    if (requiresConfirmation) {
      const message = replacesFileSandbox
        ? tr('botDefaults.guestToolPolicyConfirmReadonlySandbox')
        : tr(next === 'guarded' ? 'botDefaults.guestToolPolicyConfirmGuarded' : 'botDefaults.guestToolPolicyConfirmOff');
      const ok = await confirm({
        title: tr('botDefaults.guestToolPolicyConfirmTitle', { mode: tr(GUEST_POLICY_LABEL_KEYS[next]) }),
        message,
        confirmLabel: tr('botDefaults.guestToolPolicyConfirmOk'),
      });
      if (!ok) return;
    }
    setSelected(next);
    if (next === 'readonly') setReadOnlyTools(nextTools);
    await saveBotField({
      request: () => sendJson('PUT', `/api/bots/${encodeURIComponent(providerBotKey(bot))}/guest-tool-policy`, {
        mode: next,
        ...(next === 'readonly' ? { readOnlyTools: nextTools } : {}),
        ...(requiresConfirmation ? { confirmAccessExpansion: true } : {}),
      }),
      setStatus,
      setBusy,
      saved: tr('botDefaults.guestToolPolicySaved'),
      errorText: res => configErrorText(res, tr),
      onSaved: body => {
        const policy = body.guestToolPolicy as ResolvedGuestToolPolicy | undefined;
        const tools = effectiveReadOnlyToolOptions(body.readOnlyTools ?? nextTools);
        setSelected(policy?.mode ?? next);
        setReadOnlyTools(tools);
        patchBot(providerBotKey(bot), {
          guestToolPolicy: policy ?? { mode: next, source: 'configured' },
          sandbox: body.sandbox === true,
          sandboxMode: body.sandboxMode ?? (next === 'readonly' ? 'readonly' : bot.sandboxMode),
          readOnlyTools: tools,
          effectiveSandboxMode: null,
        });
      },
      rollback: () => { setSelected(previous); setReadOnlyTools(previousTools); },
    });
  }

  const modeButton = (mode: GuestToolPolicy) => (
    <button
      key={mode}
      type="button"
      className={`bd-seg-btn${selected === mode ? ' bd-seg-btn-active' : ''}`}
      data-action={`guest-tool-policy-${mode}`}
      aria-pressed={selected === mode}
      disabled={busy || unavailable(mode)}
      onClick={() => void save(mode)}
    >
      {tr(GUEST_POLICY_LABEL_KEYS[mode])}
    </button>
  );
  const readOnlySupportKey = readOnlySupport === 'full' ? 'botDefaults.readOnlyToolsSupportFull'
    : readOnlySupport === 'partial' ? 'botDefaults.readOnlyToolsSupportPartial' : 'botDefaults.readOnlyToolsSupportUnknown';
  const guardSupportKey = !guardSupport.ok
    ? guardSupport.reason === 'remote_backend' ? 'botDefaults.guestToolPolicyGuardedRemote' : 'botDefaults.guestToolPolicyGuardedShared'
    : guardSupport.enforcement === 'hook' ? 'botDefaults.guestToolPolicyGuardedHook' : 'botDefaults.guestToolPolicyGuardedSandbox';

  const guardedByHook = guardSupport.ok && guardSupport.enforcement === 'hook';

  return (
    <section className="bd-section" data-guest-tool-policy={selected} data-policy-source={savedPolicy.source}>
      <h3 className="bd-section-title">{tr('botDefaults.guestToolPolicy')}</h3>
      <p className="bd-section-note">{tr('botDefaults.guestToolPolicyHelp')}</p>
      <div className="bd-seg" role="group" aria-label={tr('botDefaults.guestToolPolicy')}>
        {GUEST_TOOL_POLICIES.map(modeButton)}
      </div>
      {savedPolicy.source !== 'configured' ? (
        <p className="bd-section-note" data-guest-policy-legacy="">{tr('botDefaults.guestToolPolicyLegacy')}</p>
      ) : null}
      {selected === 'off' ? (
        <p className="bd-section-note bd-warn" data-guest-policy-risk="off">{tr('botDefaults.guestToolPolicyOffWarning')}</p>
      ) : null}
      {selected === 'guarded' && guardedByHook ? (
        <p className="bd-section-note" data-guest-policy-guarded="">{tr('botDefaults.guestToolPolicyGuardedHelp')}</p>
      ) : null}
      {selected === 'guarded' || !guardSupport.ok ? (
        <p className={`bd-section-note${selected === 'guarded' && !guardedByHook ? ' bd-warn' : ''}`} data-guest-guard-support={guardSupport.ok ? guardSupport.enforcement : guardSupport.reason}>
          {tr(guardSupportKey)}
        </p>
      ) : null}
      {selected !== 'readonly' && readOnlySupport === 'unknown' ? (
        <p className="bd-section-note" data-readonly-support="unknown">{tr(readOnlySupportKey)}</p>
      ) : null}
      {selected === 'readonly' ? (
        <div className="bd-readonly-tools" data-readonly-tools>
          <p className="bd-section-note">{tr('botDefaults.readOnlyToolsOwnerNote')}</p>
          <p className="bd-section-note" data-readonly-support={readOnlySupport}>{tr(readOnlySupportKey)}</p>
          <div className="bd-readonly-tool-grid" role="group" aria-label={tr('botDefaults.readOnlyToolsGroup')}>
            {READ_ONLY_TOOL_KEYS.map(key => (
              <label className="bd-readonly-tool-option" key={key}>
                <input
                  type="checkbox"
                  data-readonly-tool={key}
                  checked={readOnlyTools[key]}
                  disabled={busy || readOnlySupport === 'unknown'}
                  onChange={event => void save('readonly', { ...readOnlyTools, [key]: event.currentTarget.checked })}
                />
                <span>{tr(READ_ONLY_TOOL_LABEL_KEYS[key])}</span>
              </label>
            ))}
          </div>
        </div>
      ) : null}
      <div className="actions">
        <span key={status?.text ?? ''} role="status" aria-live="polite" data-guest-policy-status="">{status?.text ?? ''}</span>
      </div>
    </section>
  );
}
