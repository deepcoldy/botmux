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
  guestToolPolicyChangeRequiresConfirmation,
  type GuestToolPolicy,
  type ResolvedGuestToolPolicy,
} from '../../core/guest-tool-policy.js';
import { guestCredentialNotice, guestProfile } from '../../core/guest-governance/capabilities.js';

const GUEST_POLICY_LABEL_KEYS: Record<GuestToolPolicy, string> = {
  off: 'botDefaults.guestToolPolicyOff',
  readonly: 'botDefaults.guestToolPolicyReadonly',
  tiered: 'botDefaults.guestToolPolicyTiered',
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
  const profile = guestProfile(bot.cliId ?? '');
  const credentialNotice = guestCredentialNotice(bot.cliId ?? '');
  const tieredUnavailable = profile.strategy === 'unsupported' || bot.guestLaunchSupported === false;
  const capability = tr(`settings.guestCapability.${tieredUnavailable && profile.strategy !== 'unsupported' ? 'launch' : profile.reason}`)
    + (credentialNotice ? ` ${tr(`settings.guestCapability.${credentialNotice}`)}` : '');

  async function save(next: GuestToolPolicy, nextTools: ReadOnlyToolOptions = readOnlyTools): Promise<void> {
    if (busy || (next === 'readonly' && readOnlySupport === 'unknown')
        || (next === 'tiered' && tieredUnavailable)) return;
    const previous = selected;
    const previousTools = readOnlyTools;
    const replacesFileSandbox = next === 'readonly'
      && (bot.readIsolation === true
        || bot.sandboxMode === 'oncall'
        || bot.sandboxMode === 'scratch'
        || bot.sandbox === true);
    const legacyTieredMigration = next === 'tiered' && savedPolicy.source !== 'configured';
    const requiresConfirmation = guestToolPolicyChangeRequiresConfirmation(previous, next)
      || legacyTieredMigration
      || replacesFileSandbox;
    if (requiresConfirmation) {
      const message = next === 'tiered'
        ? [profile.label, capability, tr('settings.guestCapability.risk'), tr('botDefaults.guestToolPolicyConfirmTiered')].join('\n')
        : replacesFileSandbox
          ? tr('botDefaults.guestToolPolicyConfirmReadonlySandbox')
          : tr('botDefaults.guestToolPolicyConfirmOff');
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
          guestLaunchSupported: bot.guestLaunchSupported,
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
      type="button"
      className={`bd-seg-btn${selected === mode ? ' bd-seg-btn-active' : ''}`}
      data-action={`guest-tool-policy-${mode}`}
      aria-pressed={selected === mode}
      disabled={busy || (mode === 'readonly' && readOnlySupport === 'unknown') || (mode === 'tiered' && tieredUnavailable)}
      onClick={() => void save(mode)}
    >
      {tr(GUEST_POLICY_LABEL_KEYS[mode])}
    </button>
  );
  const readOnlySupportKey = readOnlySupport === 'full' ? 'botDefaults.readOnlyToolsSupportFull'
    : readOnlySupport === 'partial' ? 'botDefaults.readOnlyToolsSupportPartial' : 'botDefaults.readOnlyToolsSupportUnknown';

  return (
    <section className="bd-section" data-guest-tool-policy={selected} data-policy-source={savedPolicy.source}>
      <h3 className="bd-section-title">{tr('botDefaults.guestToolPolicy')}</h3>
      <p className="bd-section-note">{tr('botDefaults.guestToolPolicyHelp')}</p>
      <div className="bd-seg" role="group" aria-label={tr('botDefaults.guestToolPolicy')}>
        {modeButton('off')}{modeButton('readonly')}{modeButton('tiered')}
      </div>
      {savedPolicy.source !== 'configured' ? (
        <p className="bd-section-note" data-guest-policy-legacy="">{tr('botDefaults.guestToolPolicyLegacy')}</p>
      ) : null}
      {selected === 'off' ? (
        <p className="bd-section-note bd-warn" data-guest-policy-risk="off">{tr('botDefaults.guestToolPolicyOffWarning')}</p>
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
      {selected === 'tiered' ? (
        <div className="bd-section-note" data-guest-policy-risk="tiered">
          <p data-testid="bot-guest-capability" data-strategy={tieredUnavailable ? 'unsupported' : profile.strategy}>
            {profile.label} · {capability}
          </p>
          <p>{tr('botDefaults.guestToolPolicyTieredHelp')}</p>
          <p className="bd-warn">{tr('settings.guestCapability.risk')}</p>
        </div>
      ) : null}
      <div className="actions">
        <span key={status?.text ?? ''} role="status" aria-live="polite" data-guest-policy-status="">{status?.text ?? ''}</span>
      </div>
    </section>
  );
}
