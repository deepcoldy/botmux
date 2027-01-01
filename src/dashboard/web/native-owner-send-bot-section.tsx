import { useCallback, useEffect, useRef, useState } from 'react';
import type { NativeOwnerSendProbeSnapshot } from '../../core/native-owner-send-probe.js';
import type { BotDefaultsRow } from './bot-defaults.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { requestJson, sendJson } from './dashboard-api.js';
import { useT } from './react-hooks.js';

export type PatchNativeOwnerSendBot = (
  appId: string,
  patch: Partial<Pick<BotDefaultsRow, 'nativeOwnerSendEnabled'>>,
) => void;

type BadgeTone = 'ok' | 'warn' | 'err' | 'muted';

function appSupportBadge(
  probe: NativeOwnerSendProbeSnapshot | null,
  tr: ReturnType<typeof useT>,
): { label: string; detail: string; tone: BadgeTone } {
  if (!probe) {
    return { label: tr('botDefaults.nativeOwnerSendStateChecking'), detail: '', tone: 'muted' };
  }
  switch (probe.appSupport.state) {
    case 'supported':
      return {
        label: tr('botDefaults.nativeOwnerSendAppSupported'),
        detail: tr('botDefaults.nativeOwnerSendAppSupportedDetail'),
        tone: 'ok',
      };
    case 'pending_review':
      return {
        label: tr('botDefaults.nativeOwnerSendAppPendingReview'),
        detail: probe.appSupport.reviewVersion
          ? tr('botDefaults.nativeOwnerSendAppPendingReviewVersion', { version: probe.appSupport.reviewVersion })
          : tr('botDefaults.nativeOwnerSendAppPendingReviewDetail'),
        tone: 'warn',
      };
    case 'unsupported':
      return {
        label: tr('botDefaults.nativeOwnerSendAppUnsupported'),
        detail: tr('botDefaults.nativeOwnerSendAppUnsupportedDetail'),
        tone: 'err',
      };
    case 'probe_failed':
      return {
        label: tr('botDefaults.nativeOwnerSendStateProbeFailed'),
        detail: tr('botDefaults.nativeOwnerSendAppProbeFailedDetail'),
        tone: 'err',
      };
    default:
      return {
        label: tr('botDefaults.nativeOwnerSendStateUnknown'),
        detail: probe.appSupport.reason === 'missing_self_manage'
          ? tr('botDefaults.nativeOwnerSendAppUnknownSelfManage')
          : tr('botDefaults.nativeOwnerSendAppUnknownDetail'),
        tone: 'warn',
      };
  }
}

function userAuthBadge(
  probe: NativeOwnerSendProbeSnapshot | null,
  tr: ReturnType<typeof useT>,
): { label: string; detail: string; tone: BadgeTone } {
  if (!probe) {
    return { label: tr('botDefaults.nativeOwnerSendStateChecking'), detail: '', tone: 'muted' };
  }
  switch (probe.userAuth.state) {
    case 'authorized':
      return {
        label: tr('botDefaults.nativeOwnerSendUserAuthorized'),
        detail: probe.userAuth.authorizedUserName
          ? tr('botDefaults.nativeOwnerSendUserAuthorizedNamed', { name: probe.userAuth.authorizedUserName })
          : tr('botDefaults.nativeOwnerSendUserAuthorizedDetail'),
        tone: 'ok',
      };
    case 'missing_scope':
      return {
        label: tr('botDefaults.nativeOwnerSendUserMissingScope'),
        detail: tr('botDefaults.nativeOwnerSendUserMissingScopeDetail'),
        tone: 'warn',
      };
    case 'not_authorized':
      return {
        label: tr('botDefaults.nativeOwnerSendUserNotAuthorized'),
        detail: tr('botDefaults.nativeOwnerSendUserNotAuthorizedDetail'),
        tone: 'warn',
      };
    case 'expired':
      return {
        label: tr('botDefaults.nativeOwnerSendUserExpired'),
        detail: tr('botDefaults.nativeOwnerSendUserExpiredDetail'),
        tone: 'err',
      };
    case 'revoked':
      return {
        label: tr('botDefaults.nativeOwnerSendUserRevoked'),
        detail: tr('botDefaults.nativeOwnerSendUserRevokedDetail'),
        tone: 'err',
      };
    case 'identity_mismatch':
      return {
        label: tr('botDefaults.nativeOwnerSendUserMismatch'),
        detail: tr('botDefaults.nativeOwnerSendUserMismatchDetail'),
        tone: 'err',
      };
    case 'owner_ambiguous':
      return {
        label: tr('botDefaults.nativeOwnerSendOwnerAmbiguous'),
        detail: tr('botDefaults.nativeOwnerSendOwnerAmbiguousDetail'),
        tone: 'warn',
      };
    case 'owner_unresolved':
      return {
        label: tr('botDefaults.nativeOwnerSendOwnerUnresolved'),
        detail: tr('botDefaults.nativeOwnerSendOwnerUnresolvedDetail'),
        tone: 'warn',
      };
    case 'probe_failed':
      return {
        label: tr('botDefaults.nativeOwnerSendStateProbeFailed'),
        detail: tr('botDefaults.nativeOwnerSendUserProbeFailedDetail'),
        tone: 'err',
      };
    default:
      return {
        label: tr('botDefaults.nativeOwnerSendStateUnknown'),
        detail: tr('botDefaults.nativeOwnerSendUserUnknownDetail'),
        tone: 'warn',
      };
  }
}

function platformBadge(
  probe: NativeOwnerSendProbeSnapshot | null,
  tr: ReturnType<typeof useT>,
): { label: string; detail: string; tone: BadgeTone } | null {
  if (!probe || !probe.platformChannel.bound) return null;
  switch (probe.platformChannel.state) {
    case 'ready':
      return {
        label: tr('botDefaults.nativeOwnerSendPlatformReady'),
        detail: tr('botDefaults.nativeOwnerSendPlatformReadyDetail'),
        tone: 'ok',
      };
    case 'needs_authorization':
      return {
        label: tr('botDefaults.nativeOwnerSendPlatformNeedsAuth'),
        detail: tr('botDefaults.nativeOwnerSendPlatformNeedsAuthDetail'),
        tone: 'warn',
      };
    case 'unsupported':
      return {
        label: tr('botDefaults.nativeOwnerSendPlatformUnsupported'),
        detail: tr('botDefaults.nativeOwnerSendPlatformUnsupportedDetail'),
        tone: 'muted',
      };
    case 'owner_union_missing':
      return {
        label: tr('botDefaults.nativeOwnerSendOwnerUnresolved'),
        detail: tr('botDefaults.nativeOwnerSendPlatformUnionMissing'),
        tone: 'warn',
      };
    case 'probe_failed':
      return {
        label: tr('botDefaults.nativeOwnerSendStateProbeFailed'),
        detail: tr('botDefaults.nativeOwnerSendPlatformProbeFailedDetail'),
        tone: 'err',
      };
    default:
      return {
        label: tr('botDefaults.nativeOwnerSendStateUnknown'),
        detail: tr('botDefaults.nativeOwnerSendPlatformUnknownDetail'),
        tone: 'warn',
      };
  }
}

function overallBadge(
  probe: NativeOwnerSendProbeSnapshot | null,
  switchState: 'enabled' | 'disabled' | 'unset',
  tr: ReturnType<typeof useT>,
): { label: string; tone: BadgeTone } {
  if (switchState === 'disabled') {
    return { label: tr('botDefaults.nativeOwnerSendOverallDisabled'), tone: 'muted' };
  }
  if (!probe) {
    return { label: tr('botDefaults.nativeOwnerSendStateChecking'), tone: 'muted' };
  }
  switch (probe.overall) {
    case 'ready':
      return { label: tr('botDefaults.nativeOwnerSendOverallReady'), tone: 'ok' };
    case 'switch_not_enabled':
      return { label: tr('botDefaults.nativeOwnerSendOverallSwitchOff'), tone: 'warn' };
    case 'needs_authorization':
      return { label: tr('botDefaults.nativeOwnerSendOverallNeedsAuth'), tone: 'warn' };
    case 'app_unsupported':
      return { label: tr('botDefaults.nativeOwnerSendOverallAppUnsupported'), tone: 'err' };
    case 'app_pending_review':
      return { label: tr('botDefaults.nativeOwnerSendOverallPendingReview'), tone: 'warn' };
    case 'app_support_unknown':
      return { label: tr('botDefaults.nativeOwnerSendOverallAppUnknown'), tone: 'warn' };
    case 'owner_unresolved':
      return { label: tr('botDefaults.nativeOwnerSendOwnerUnresolved'), tone: 'warn' };
    case 'probe_failed':
      return { label: tr('botDefaults.nativeOwnerSendStateProbeFailed'), tone: 'err' };
    default:
      return { label: tr('botDefaults.nativeOwnerSendStateUnknown'), tone: 'warn' };
  }
}

export function NativeOwnerSendBotSection(props: {
  bot: BotDefaultsRow;
  patchBot: PatchNativeOwnerSendBot;
}) {
  const tr = useT();
  const appId = props.bot.larkAppId;
  const persisted = props.bot.nativeOwnerSendEnabled;
  const switchState: 'enabled' | 'disabled' | 'unset' = persisted === true
    ? 'enabled'
    : persisted === false
      ? 'disabled'
      : 'unset';

  const [probe, setProbe] = useState<NativeOwnerSendProbeSnapshot | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<{ text: string; ok: boolean } | null>(null);
  const [authorizing, setAuthorizing] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [awaitingAuthReturn, setAwaitingAuthReturn] = useState(false);

  const persistedRef = useRef<boolean | null>(persisted ?? null);
  persistedRef.current = persisted ?? null;
  const patchBotRef = useRef(props.patchBot);
  patchBotRef.current = props.patchBot;
  const requestSeqRef = useRef(0);
  const appSessionRef = useRef(0);
  const saveSeqRef = useRef(0);
  const authSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const saveAbortRef = useRef<AbortController | null>(null);
  const authAbortRef = useRef<AbortController | null>(null);
  const currentAppRef = useRef(appId);
  const lastFocusRefreshAtRef = useRef(0);

  const runProbe = useCallback(async (refresh: boolean): Promise<void> => {
    const targetAppId = appId;
    const seq = ++requestSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setProbing(true);
    setProbeError(null);
    try {
      const url = `/api/bots/${encodeURIComponent(targetAppId)}/native-owner-send/status${refresh ? '?refresh=1' : ''}`;
      const body = await requestJson<{ ok?: boolean; error?: string; probe?: NativeOwnerSendProbeSnapshot }>(
        url,
        { signal: controller.signal },
      );
      if (controller.signal.aborted || seq !== requestSeqRef.current || currentAppRef.current !== targetAppId) {
        return;
      }
      if (body?.ok !== true || !body.probe) {
        setProbeError(body?.error ?? 'probe_failed');
        return;
      }
      setProbe(body.probe);
      // Reconcile parent Bot row if server-side switch state diverged (e.g. an
      // earlier aborted save committed server-side before returning to this Bot).
      const livePersisted: boolean | null = body.probe.switchState === 'enabled'
        ? true
        : body.probe.switchState === 'disabled'
          ? false
          : null;
      if (livePersisted !== persistedRef.current) {
        patchBotRef.current(targetAppId, { nativeOwnerSendEnabled: livePersisted });
      }
      if (body.probe.userAuth.state === 'authorized') {
        setAwaitingAuthReturn(false);
      }
    } catch (error) {
      if (controller.signal.aborted || seq !== requestSeqRef.current || currentAppRef.current !== targetAppId) {
        return;
      }
      setProbeError(error instanceof Error ? error.message : String(error));
    } finally {
      if (seq === requestSeqRef.current && currentAppRef.current === targetAppId) {
        setProbing(false);
      }
    }
  }, [appId]);

  useEffect(() => {
    currentAppRef.current = appId;
    appSessionRef.current += 1;
    requestSeqRef.current += 1;
    saveSeqRef.current += 1;
    authSeqRef.current += 1;
    lastFocusRefreshAtRef.current = 0;
    abortRef.current?.abort();
    saveAbortRef.current?.abort();
    saveAbortRef.current = null;
    authAbortRef.current?.abort();
    authAbortRef.current = null;
    setProbe(null);
    setProbeError(null);
    setSaving(false);
    setSaveStatus(null);
    setAuthorizing(false);
    setAuthUrl(null);
    setAwaitingAuthReturn(false);
    void runProbe(false);
    return () => {
      appSessionRef.current += 1;
      saveSeqRef.current += 1;
      authSeqRef.current += 1;
      abortRef.current?.abort();
      saveAbortRef.current?.abort();
      saveAbortRef.current = null;
      authAbortRef.current?.abort();
      authAbortRef.current = null;
    };
  }, [appId, runProbe]);

  // Refresh ONLY after the user explicitly clicked the on-demand authorize button.
  useEffect(() => {
    if (!awaitingAuthReturn) return undefined;
    const maybeRefresh = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastFocusRefreshAtRef.current < 1_500) return;
      lastFocusRefreshAtRef.current = now;
      void runProbe(true);
    };
    window.addEventListener('focus', maybeRefresh);
    document.addEventListener('visibilitychange', maybeRefresh);
    return () => {
      window.removeEventListener('focus', maybeRefresh);
      document.removeEventListener('visibilitychange', maybeRefresh);
    };
  }, [awaitingAuthReturn, runProbe]);

  async function persistToggle(nextEnabled: boolean): Promise<void> {
    const targetAppId = appId;
    const session = appSessionRef.current;
    const seq = ++saveSeqRef.current;
    saveAbortRef.current?.abort();
    const controller = new AbortController();
    saveAbortRef.current = controller;
    setSaving(true);
    setSaveStatus(null);
    try {
      const res = await sendJson(
        'PUT',
        `/api/bots/${encodeURIComponent(targetAppId)}/native-owner-send`,
        { enabled: nextEnabled },
        controlCsrfHeaders(),
        controller.signal,
      );
      if (
        controller.signal.aborted
        || session !== appSessionRef.current
        || seq !== saveSeqRef.current
        || currentAppRef.current !== targetAppId
      ) {
        return;
      }
      const body = res.body as { ok?: boolean; error?: string; nativeOwnerSendEnabled?: boolean } | null;
      if (!res.ok || body?.ok !== true || typeof body.nativeOwnerSendEnabled !== 'boolean') {
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      props.patchBot(targetAppId, { nativeOwnerSendEnabled: body.nativeOwnerSendEnabled });
      if (!body.nativeOwnerSendEnabled) {
        setAwaitingAuthReturn(false);
        setAuthUrl(null);
      }
      setSaveStatus({
        text: body.nativeOwnerSendEnabled
          ? tr('botDefaults.nativeOwnerSendSavedOn')
          : tr('botDefaults.nativeOwnerSendSavedOff'),
        ok: true,
      });
      void runProbe(false);
    } catch (error) {
      if (
        controller.signal.aborted
        || session !== appSessionRef.current
        || seq !== saveSeqRef.current
        || currentAppRef.current !== targetAppId
      ) {
        return;
      }
      setSaveStatus({
        text: tr('botDefaults.nativeOwnerSendSaveFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
        ok: false,
      });
    } finally {
      if (saveAbortRef.current === controller) saveAbortRef.current = null;
      if (
        session === appSessionRef.current
        && seq === saveSeqRef.current
        && currentAppRef.current === targetAppId
      ) {
        setSaving(false);
      }
    }
  }

  async function handleAuthorize(): Promise<void> {
    const targetAppId = appId;
    const session = appSessionRef.current;
    const seq = ++authSeqRef.current;
    authAbortRef.current?.abort();
    const controller = new AbortController();
    authAbortRef.current = controller;
    setAuthorizing(true);
    setSaveStatus(null);
    try {
      const res = await sendJson(
        'POST',
        `/api/bots/${encodeURIComponent(targetAppId)}/native-owner-send/authorize`,
        {},
        controlCsrfHeaders(),
        controller.signal,
      );
      if (
        controller.signal.aborted
        || session !== appSessionRef.current
        || seq !== authSeqRef.current
        || currentAppRef.current !== targetAppId
      ) {
        return;
      }
      const body = res.body as { ok?: boolean; error?: string; authUrl?: string } | null;
      if (!res.ok || body?.ok !== true || typeof body.authUrl !== 'string' || !body.authUrl) {
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      setAuthUrl(body.authUrl);
      setAwaitingAuthReturn(true);
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(body.authUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (error) {
      if (
        controller.signal.aborted
        || session !== appSessionRef.current
        || seq !== authSeqRef.current
        || currentAppRef.current !== targetAppId
      ) {
        return;
      }
      setSaveStatus({
        text: tr('botDefaults.nativeOwnerSendAuthFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
        ok: false,
      });
    } finally {
      if (authAbortRef.current === controller) authAbortRef.current = null;
      if (
        session === appSessionRef.current
        && seq === authSeqRef.current
        && currentAppRef.current === targetAppId
      ) {
        setAuthorizing(false);
      }
    }
  }

  const appState = appSupportBadge(probe, tr);
  const userState = userAuthBadge(probe, tr);
  const platState = platformBadge(probe, tr);
  const overall = overallBadge(probe, switchState, tr);
  const needsUserAuth = probe !== null
    && probe.owner.state === 'resolved'
    && probe.userAuth.state !== 'authorized'
    && probe.appSupport.state !== 'unsupported'
    && probe.appSupport.state !== 'pending_review';
  const showLegacyCompat = switchState === 'unset' && probe?.legacyCompat.hasLegacyNativeFeatures === true;

  return (
    <section
      className="bd-section nos-bot-section"
      data-native-owner-send-bot={appId}
      data-native-owner-send-overall={probe?.overall ?? 'loading'}
    >
      <div className="nos-bot-head">
        <h3 className="bd-section-title">{tr('botDefaults.sectionNativeOwnerSend')}</h3>
        <span className={`nos-pill nos-pill-${overall.tone}`} data-nos-overall-badge>
          {overall.label}
        </span>
      </div>
      <p className="bd-section-note">{tr('botDefaults.nativeOwnerSendIntro')}</p>

      <div className="nos-toggle-row">
        <label className="nos-toggle-label" htmlFor={`nos-enabled-${appId}`}>
          <input
            id={`nos-enabled-${appId}`}
            type="checkbox"
            data-input="nativeOwnerSendEnabled"
            checked={switchState === 'enabled'}
            disabled={saving}
            onChange={event => {
              void persistToggle(event.currentTarget.checked);
            }}
          />
          <strong>{tr('botDefaults.nativeOwnerSendToggle')}</strong>
        </label>
        <p className="bd-section-note nos-toggle-desc">
          {switchState === 'enabled'
            ? tr('botDefaults.nativeOwnerSendScopeEnabled')
            : switchState === 'disabled'
              ? tr('botDefaults.nativeOwnerSendScopeDisabled')
              : tr('botDefaults.nativeOwnerSendScopeUnset')}
        </p>
        {showLegacyCompat ? (
          <div className="nos-compat-banner" data-nos-legacy-compat>
            <span>{tr('botDefaults.nativeOwnerSendLegacyCompatNote')}</span>
            <button
              type="button"
              className="bd-btn"
              data-action="native-owner-send-force-disable"
              disabled={saving}
              onClick={() => { void persistToggle(false); }}
            >
              {tr('botDefaults.nativeOwnerSendDisableAll')}
            </button>
          </div>
        ) : null}
      </div>

      <dl className="nos-probe-grid" data-nos-probe-grid>
        <div className="nos-probe-item" data-nos-check="app">
          <dt className="nos-probe-term">
            <span>{tr('botDefaults.nativeOwnerSendCheckApp')}</span>
            <span className={`nos-pill nos-pill-${appState.tone}`}>{appState.label}</span>
          </dt>
          <dd className="nos-probe-desc">
            {appState.detail}
            {probe && (probe.appSupport.state === 'unsupported' || probe.appSupport.state === 'pending_review') ? (
              <div className="nos-inline-links">
                <a href={probe.appSupport.scopeConsoleUrl} target="_blank" rel="noopener noreferrer">
                  {tr('botDefaults.nativeOwnerSendOpenScopeConsole')}
                </a>
              </div>
            ) : null}
            {probe && probe.appSupport.state === 'unknown' && probe.appSupport.selfManageConsoleUrl ? (
              <div className="nos-inline-links">
                <a href={probe.appSupport.selfManageConsoleUrl} target="_blank" rel="noopener noreferrer">
                  {tr('botDefaults.nativeOwnerSendOpenSelfManageConsole')}
                </a>
              </div>
            ) : null}
          </dd>
        </div>

        <div className="nos-probe-item" data-nos-check="user">
          <dt className="nos-probe-term">
            <span>{tr('botDefaults.nativeOwnerSendCheckUser')}</span>
            <span className={`nos-pill nos-pill-${userState.tone}`}>{userState.label}</span>
          </dt>
          <dd className="nos-probe-desc">
            {userState.detail}
            {probe?.owner.state === 'resolved' && probe.owner.openId ? (
              <div className="nos-probe-meta">
                <code>{probe.owner.openId}</code>
                <span> · {probe.brand === 'lark' ? 'Lark' : 'Feishu'}</span>
                {probe.userAuth.liveVerified ? <span> · {tr('botDefaults.nativeOwnerSendLiveVerified')}</span> : null}
              </div>
            ) : null}
          </dd>
        </div>

        {platState ? (
          <div className="nos-probe-item" data-nos-check="platform">
            <dt className="nos-probe-term">
              <span>{tr('botDefaults.nativeOwnerSendCheckPlatform')}</span>
              <span className={`nos-pill nos-pill-${platState.tone}`}>{platState.label}</span>
            </dt>
            <dd className="nos-probe-desc">
              {platState.detail}
              {probe?.platformChannel.authorizeUrl && probe.platformChannel.state === 'needs_authorization' ? (
                <div className="nos-inline-links">
                  <a href={probe.platformChannel.authorizeUrl} target="_blank" rel="noopener noreferrer">
                    {tr('botDefaults.nativeOwnerSendOpenPlatformAuth')}
                  </a>
                </div>
              ) : null}
            </dd>
          </div>
        ) : null}
      </dl>

      {probeError ? (
        <p className="bd-status-err" role="alert" data-nos-probe-error>
          {tr('botDefaults.nativeOwnerSendProbeError', { error: probeError })}
        </p>
      ) : null}

      <div className="nos-actions">
        <button
          type="button"
          className="bd-btn"
          data-action="native-owner-send-recheck"
          disabled={probing}
          onClick={() => { void runProbe(true); }}
        >
          {probing ? tr('botDefaults.nativeOwnerSendCheckingBtn') : tr('botDefaults.nativeOwnerSendRecheckBtn')}
        </button>
        {needsUserAuth ? (
          <button
            type="button"
            className="bd-btn bd-btn-primary"
            data-action="native-owner-send-authorize"
            disabled={authorizing}
            onClick={() => { void handleAuthorize(); }}
          >
            {authorizing ? tr('botDefaults.nativeOwnerSendAuthorizingBtn') : tr('botDefaults.nativeOwnerSendAuthorizeBtn')}
          </button>
        ) : null}
        {authUrl ? (
          <a
            className="nos-auth-fallback-link"
            href={authUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-nos-auth-link
          >
            {tr('botDefaults.nativeOwnerSendOpenAuthLink')}
          </a>
        ) : null}
      </div>

      {awaitingAuthReturn ? (
        <p className="bd-section-note" role="status" data-nos-auth-waiting>
          {tr('botDefaults.nativeOwnerSendAuthReturnHint')}
        </p>
      ) : null}

      {saveStatus ? (
        <p
          role="status"
          aria-live="polite"
          data-nos-save-status={saveStatus.ok ? 'ok' : 'error'}
          className={saveStatus.ok ? 'bd-status-ok' : 'bd-status-err'}
        >
          {saveStatus.text}
        </p>
      ) : null}
    </section>
  );
}
