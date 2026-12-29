import type React from 'react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  isSenderOpenId,
  normalizeSenderOpenIds,
  parseSenderIdentityQuery,
  resolveSenderIdentity,
  senderIdentityNeedsContactScopeGuidance,
  type SenderIdentityQuery,
  type SenderIdentityResolution,
  type SenderIdentityResolveResult,
} from './personal-substitute-sender-identity-api.js';
import { useT } from './react-hooks.js';

export type SenderIdentityFieldKey = 'trustedSenderOpenIds' | 'ignoredSenderOpenIds';

export interface PersonalSubstituteSenderIdentitiesProps {
  targetBotAppId: string | null;
  values: string[];
  disabled?: boolean;
  onChange(values: string[]): void;
  /** Stable field key used for data-input and the default test-id prefix. */
  field: SenderIdentityFieldKey;
  /** Defaults to personal-substitute-<field>. */
  testId?: string;
  label: React.ReactNode;
  help?: React.ReactNode;
}

type SenderIdentityProfile = {
  name?: string;
  email?: string;
  mobile?: string;
  avatarUrl?: string;
};

type Notice = {
  message: string;
  detail?: string;
  permission?: boolean;
};

type ChipLookup = {
  status: 'idle' | 'loading' | 'resolved' | 'failed';
  profile?: SenderIdentityProfile;
  permission?: boolean;
};

type Translate = ReturnType<typeof useT>;

const chipListStyle: React.CSSProperties = {
  display: 'flex', flexWrap: 'wrap', gap: 8, minWidth: 0,
};
const chipStyle: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 7, maxWidth: '100%',
  boxSizing: 'border-box', padding: '5px 7px', border: '1px solid var(--border-soft)',
  borderRadius: 'var(--radius-full)', background: 'var(--surface)',
};
const avatarStyle: React.CSSProperties = {
  width: 28, height: 28, flex: '0 0 28px', borderRadius: '50%', objectFit: 'cover',
};
const identityTextStyle: React.CSSProperties = {
  display: 'grid', minWidth: 0, lineHeight: 1.25, overflowWrap: 'anywhere',
};
const inputRowStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, minWidth: 0, width: '100%',
};

function failureText(result: SenderIdentityResolveResult, tr: Translate): string {
  if (!result.ok) return tr('settings.personalSubstituteResolveFailed');
  switch (result.resolution.reason) {
    case 'cross_app_open_id': return tr('settings.personalSubstituteResolveCrossApp');
    case 'not_visible': return tr('settings.personalSubstituteResolveNotVisible');
    case 'resolve_failed':
    case 'permission_denied': return tr('settings.personalSubstituteResolveFailed');
    case 'ambiguous': return tr('settings.personalSubstituteSenderResolveAmbiguous');
    default: return tr('settings.personalSubstituteResolveUnresolvable');
  }
}

function profileFromResolution(
  resolution: SenderIdentityResolution,
): SenderIdentityProfile {
  return {
    ...(resolution.name ? { name: resolution.name } : {}),
    ...(resolution.email ? { email: resolution.email } : {}),
    ...(resolution.mobile ? { mobile: resolution.mobile } : {}),
    ...(resolution.avatarUrl ? { avatarUrl: resolution.avatarUrl } : {}),
  };
}

function profileKey(targetBotAppId: string, openId: string): string {
  return `${targetBotAppId}\0${openId}`;
}

function SenderIdentityChip(props: {
  targetBotAppId: string;
  openId: string;
  testId: string;
  disabled: boolean;
  initialProfile?: SenderIdentityProfile;
  onRemove(openId: string): void;
}): React.JSX.Element {
  const tr = useT();
  const [lookup, setLookup] = useState<ChipLookup>(() => props.initialProfile
    ? { status: 'resolved', profile: props.initialProfile }
    : { status: 'idle' });

  useEffect(() => {
    let active = true;
    if (props.initialProfile) {
      setLookup({ status: 'resolved', profile: props.initialProfile });
      return () => { active = false; };
    }
    if (!props.targetBotAppId || !isSenderOpenId(props.openId)) {
      setLookup({ status: 'idle' });
      return () => { active = false; };
    }
    const query: SenderIdentityQuery = { kind: 'openId', value: props.openId };
    setLookup({ status: 'loading' });
    void resolveSenderIdentity(props.targetBotAppId, query).then(result => {
      if (!active) return;
      if (result.ok && result.resolution.ok === true && result.resolution.openId === props.openId) {
        setLookup({ status: 'resolved', profile: profileFromResolution(result.resolution) });
        return;
      }
      setLookup({
        status: 'failed',
        permission: senderIdentityNeedsContactScopeGuidance(result, query),
      });
    });
    return () => { active = false; };
  }, [props.targetBotAppId, props.openId, props.initialProfile]);

  const profile = lookup.profile;
  const displayName = profile?.name || props.openId;
  const contact = profile?.email || profile?.mobile;
  return (
    <span
      className="personal-substitute-sender-chip"
      style={chipStyle}
      data-testid={props.testId}
      data-open-id={props.openId}
      data-profile-state={lookup.status}
    >
      {profile?.avatarUrl
        ? <img src={profile.avatarUrl} alt="" style={avatarStyle} data-testid={`${props.testId}-avatar`} />
        : null}
      <span style={identityTextStyle}>
        <strong>{displayName}</strong>
        {contact ? <span>{contact}</span> : null}
        <code>{props.openId}</code>
        {lookup.status === 'loading' ? <span>{tr('settings.personalSubstituteSenderResolving')}</span> : null}
        {lookup.status === 'failed' ? (
          <span className="hint-warn-inline" role="alert" data-testid={`${props.testId}-profile-error`}>
            {tr('settings.personalSubstituteSenderProfileFailed')}
            {lookup.permission ? ` ${tr('settings.personalSubstituteSenderPermissionHelp')}` : ''}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        className="secondary"
        data-testid={`${props.testId}-remove`}
        aria-label={tr('settings.personalSubstituteSenderRemove', { identity: displayName })}
        disabled={props.disabled}
        onClick={() => props.onRemove(props.openId)}
      >
        &times;
      </button>
    </span>
  );
}

/** Controlled editor for either trustedSenderOpenIds or ignoredSenderOpenIds.
 * Exact lookup is an addition-only operation: failures never remove persisted
 * values or erase the query, and literal OU entry never depends on profile API
 * permission. */
export function PersonalSubstituteSenderIdentities(
  props: PersonalSubstituteSenderIdentitiesProps,
): React.JSX.Element {
  const tr = useT();
  const inputId = useId();
  const testId = props.testId ?? `personal-substitute-${props.field}`;
  const targetBotAppId = props.targetBotAppId?.trim() ?? '';
  const values = useMemo(() => normalizeSenderOpenIds(props.values), [props.values]);
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const targetRef = useRef(targetBotAppId);
  targetRef.current = targetBotAppId;
  const requestEpoch = useRef(0);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [profiles, setProfiles] = useState<Record<string, SenderIdentityProfile>>({});

  useEffect(() => {
    // A late response from the previously selected app must not add its OU to
    // the current app. Keep the typed input and values: retargeting is not an
    // instruction to discard user work.
    requestEpoch.current += 1;
    setBusy(false);
    setNotice(null);
  }, [targetBotAppId]);
  useEffect(() => () => { requestEpoch.current += 1; }, []);

  function rememberProfile(openId: string, profile: SenderIdentityProfile): void {
    setProfiles(current => ({ ...current, [profileKey(targetBotAppId, openId)]: profile }));
  }

  function commitOpenId(openId: string, profile?: SenderIdentityProfile): boolean {
    if (profile) rememberProfile(openId, profile);
    const current = normalizeSenderOpenIds(valuesRef.current);
    if (current.includes(openId)) {
      setNotice({ message: tr('settings.personalSubstituteSenderDuplicate', { openId }) });
      return false;
    }
    const next = [...current, openId];
    valuesRef.current = next;
    setInput('');
    setNotice(null);
    props.onChange(next);
    return true;
  }

  function removeOpenId(openId: string): void {
    if (props.disabled) return;
    const next = normalizeSenderOpenIds(valuesRef.current).filter(value => value !== openId);
    valuesRef.current = next;
    props.onChange(next);
  }

  function submit(): void {
    if (props.disabled || busy) return;
    const query = parseSenderIdentityQuery(input);
    if (!query) return;
    if (query.kind === 'openId') {
      commitOpenId(query.value);
      return;
    }
    if (!targetBotAppId) {
      setNotice({ message: tr('settings.personalSubstituteSenderTargetRequired') });
      return;
    }
    const target = targetBotAppId;
    const epoch = ++requestEpoch.current;
    setBusy(true);
    setNotice(null);
    void resolveSenderIdentity(target, query).then(result => {
      if (requestEpoch.current !== epoch || targetRef.current !== target) return;
      setBusy(false);
      if (result.ok && result.resolution.ok === true && result.resolution.openId
          && isSenderOpenId(result.resolution.openId)) {
        commitOpenId(result.resolution.openId, profileFromResolution(result.resolution));
        return;
      }
      // Keep the exact input for correction/retry/OU fallback. In particular,
      // an old daemon's resolve_failed can mean missing batch_get_id scope.
      setNotice({
        message: failureText(result, tr),
        ...(!result.ok ? { detail: result.error } : result.resolution.detail ? { detail: result.resolution.detail } : {}),
        permission: senderIdentityNeedsContactScopeGuidance(result, query),
      });
    });
  }

  return (
    <div className="personal-substitute-field personal-substitute-sender-identities" data-testid={testId}>
      <label htmlFor={inputId}>{props.label}</label>
      {props.help ? <div className="settings-help">{props.help}</div> : null}
      {values.length ? (
        <div style={chipListStyle} data-testid={`${testId}-chips`}>
          {values.map(openId => (
            <SenderIdentityChip
              key={openId}
              targetBotAppId={targetBotAppId}
              openId={openId}
              testId={`${testId}-chip-${openId}`}
              disabled={props.disabled === true}
              initialProfile={profiles[profileKey(targetBotAppId, openId)]}
              onRemove={removeOpenId}
            />
          ))}
        </div>
      ) : null}
      <div style={inputRowStyle}>
        <input
          id={inputId}
          style={{ flex: '1 1 220px', minWidth: 0 }}
          data-testid={`${testId}-input`}
          data-input={`personalSubstitute.${props.field}`}
          value={input}
          placeholder={tr('settings.personalSubstituteSenderInputPlaceholder')}
          disabled={props.disabled === true || busy}
          aria-busy={busy || undefined}
          onChange={event => {
            setInput(event.currentTarget.value);
            setNotice(null);
          }}
          onKeyDown={event => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            submit();
          }}
        />
        <button
          type="button"
          className="secondary"
          data-testid={`${testId}-add`}
          disabled={props.disabled === true || busy || !input.trim()}
          onClick={submit}
        >
          {tr(busy ? 'settings.personalSubstituteSenderResolving' : 'settings.personalSubstituteSenderAdd')}
        </button>
      </div>
      {notice ? (
        <div className="hint-warn-inline" role="alert" data-testid={`${testId}-notice`}>
          <span>{notice.message}</span>
          {notice.detail ? <code title={notice.detail}>{notice.detail}</code> : null}
          {notice.permission ? (
            <p data-testid={`${testId}-permission`}>{tr('settings.personalSubstituteSenderPermissionHelp')}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
