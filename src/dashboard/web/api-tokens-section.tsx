import type React from 'react';
import { useCallback, useEffect, useState } from 'react';
import { confirm } from './confirm-modal.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { sendJson } from './dashboard-api.js';
import { ModalDialog } from './modal-dialog.js';
import { useT } from './react-hooks.js';

export type UiApiTokenScope = 'status:read' | 'sessions:read' | 'trigger' | 'trigger:host';
export type UiApiTokenStatus = 'active' | 'revoked' | 'expired';

export interface UiApiTokenRecord {
  id: string;
  name: string;
  tokenHint: string;
  scopes: UiApiTokenScope[];
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  status: UiApiTokenStatus;
}

const ALL_SCOPES: readonly UiApiTokenScope[] = [
  'status:read',
  'sessions:read',
  'trigger',
  'trigger:host',
];

const DEFAULT_SCOPES: readonly UiApiTokenScope[] = ['status:read', 'trigger'];

const TTL_OPTIONS = ['30d', '90d', '180d', '365d', 'never'] as const;
type TtlOption = typeof TTL_OPTIONS[number];

function formatTimestamp(ms: number | null, neverLabel: string): string {
  if (ms === null) return neverLabel;
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return new Date(ms).toISOString();
  }
}

/** Choose a read example the NEW token can actually call. Every trigger scope
 * can poll trigger-result; SESSION_ID is a literal placeholder to replace. */
export function apiTokenCurlExample(
  origin: string,
  token: string,
  scopes: readonly UiApiTokenScope[],
): string | null {
  const path = scopes.includes('status:read')
    ? '/api/bots'
    : scopes.includes('sessions:read')
      ? '/api/sessions'
      : scopes.includes('trigger') || scopes.includes('trigger:host')
        ? '/api/sessions/SESSION_ID/trigger-result'
        : null;
  if (!path) return null;
  return `curl -sS "${origin}${path}" \\\n  -H "Authorization: Bearer ${token}"`;
}

interface CreatedTokenBannerState {
  token: string;
  record: UiApiTokenRecord;
}

function CreateTokenDialog(props: {
  open: boolean;
  busy: boolean;
  error: string | null;
  onCancel(): void;
  onSubmit(payload: { name: string; scopes: UiApiTokenScope[]; ttl: TtlOption }): void;
}): React.JSX.Element {
  const tr = useT();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<Set<UiApiTokenScope>>(() => new Set(DEFAULT_SCOPES));
  const [ttl, setTtl] = useState<TtlOption>('90d');

  useEffect(() => {
    if (props.open) {
      setName('');
      setScopes(new Set(DEFAULT_SCOPES));
      setTtl('90d');
    }
  }, [props.open]);

  const toggleScope = (scope: UiApiTokenScope) => {
    setScopes((prev) => {
      const next = new Set(prev);
      if (next.has(scope)) next.delete(scope);
      else next.add(scope);
      return next;
    });
  };

  const trimmedName = name.trim();
  const selectedScopes = ALL_SCOPES.filter(s => scopes.has(s));
  const canSubmit = !props.busy && trimmedName.length > 0 && selectedScopes.length > 0;

  return (
    <ModalDialog
      open={props.open}
      className="se-dialog at-dialog"
      onRequestClose={props.onCancel}
      backdropClose={false}
    >
      <form
        method="dialog"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) {
            props.onSubmit({ name: trimmedName, scopes: selectedScopes, ttl });
          }
        }}
      >
        <h3>{tr('apiTokens.createTitle')}</h3>
        <label className="se-field">
          <span>{tr('apiTokens.nameLabel')}</span>
          <input
            type="text"
            maxLength={64}
            data-input="api-token-name"
            placeholder={tr('apiTokens.namePlaceholder')}
            value={name}
            disabled={props.busy}
            onChange={e => setName(e.currentTarget.value)}
            autoFocus
          />
        </label>

        <fieldset className="at-scopes-fieldset">
          <legend>{tr('apiTokens.scopesLabel')}</legend>
          <div className="at-scopes-list">
            {ALL_SCOPES.map((scope) => (
              <label key={scope} className={`at-scope-option${scope === 'trigger:host' ? ' is-elevated' : ''}`}>
                <input
                  type="checkbox"
                  data-scope-checkbox={scope}
                  checked={scopes.has(scope)}
                  disabled={props.busy}
                  onChange={() => toggleScope(scope)}
                />
                <span className="at-scope-body">
                  <code>{scope}</code>
                  <span className="muted">{tr(`apiTokens.scopeDesc.${scope}`)}</span>
                </span>
              </label>
            ))}
          </div>
          {selectedScopes.length === 0 && (
            <p className="is-warning at-field-error">{tr('apiTokens.scopesRequired')}</p>
          )}
        </fieldset>

        <label className="se-field">
          <span>{tr('apiTokens.ttlLabel')}</span>
          <select
            data-input="api-token-ttl"
            value={ttl}
            disabled={props.busy}
            onChange={e => setTtl(e.currentTarget.value as TtlOption)}
          >
            {TTL_OPTIONS.map(option => (
              <option key={option} value={option}>{tr(`apiTokens.ttl.${option}`)}</option>
            ))}
          </select>
        </label>

        {props.error && <p className="is-warning at-field-error" data-api-token-form-error="">{props.error}</p>}

        <div className="se-dialog-actions">
          <button type="button" disabled={props.busy} onClick={props.onCancel}>
            {tr('apiTokens.cancel')}
          </button>
          <button type="submit" className="btn-primary" data-action="submit-api-token" disabled={!canSubmit}>
            {props.busy ? tr('apiTokens.creating') : tr('apiTokens.createSubmit')}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

export function formatApiTokenError(
  body: { error?: string; message?: string } | undefined,
  status: number,
  tr: (key: string) => string,
): string {
  if (body?.error === 'revocation_sync_unavailable') {
    return tr('apiTokens.error.revocationSyncUnavailable');
  }
  if (body?.error === 'token_store_unavailable' || status === 503) {
    return tr('apiTokens.error.storeUnavailable');
  }
  return body?.message ?? body?.error ?? `HTTP ${status}`;
}

export function ApiTokensSection(): React.JSX.Element {
  const tr = useT();
  const [tokens, setTokens] = useState<UiApiTokenRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [ownerOnly, setOwnerOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creatingOpen, setCreatingOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [createdBanner, setCreatedBanner] = useState<CreatedTokenBannerState | null>(null);
  const [copied, setCopied] = useState(false);
  const [pendingSyncIds, setPendingSyncIds] = useState<ReadonlySet<string>>(() => new Set());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await sendJson<{ ok?: boolean; tokens?: UiApiTokenRecord[]; error?: string; message?: string }>('GET', '/api/tokens');
      if (res.status === 403) {
        setOwnerOnly(true);
        setTokens([]);
        return;
      }
      if (!res.ok) {
        setError(formatApiTokenError(res.body, res.status, tr));
        return;
      }
      setOwnerOnly(false);
      setTokens(Array.isArray(res.body?.tokens) ? res.body.tokens : []);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setLoading(false);
    }
  }, [tr]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (payload: { name: string; scopes: UiApiTokenScope[]; ttl: TtlOption }) => {
    setBusy(true);
    setFormError(null);
    try {
      const res = await sendJson<{
        ok?: boolean;
        token?: string;
        record?: UiApiTokenRecord;
        error?: string;
        message?: string;
      }>('POST', '/api/tokens', payload, controlCsrfHeaders());
      if (!res.ok || !res.body?.token || !res.body?.record) {
        setFormError(formatApiTokenError(res.body, res.status, tr));
        return;
      }
      setCreatingOpen(false);
      setCopied(false);
      setCreatedBanner({ token: res.body.token, record: res.body.record });
      await load();
    } catch (e: any) {
      setFormError(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (record: UiApiTokenRecord, options?: { skipConfirm?: boolean }) => {
    if (!options?.skipConfirm) {
      const ok = await confirm({
        title: tr('apiTokens.revokeConfirmTitle'),
        message: tr('apiTokens.revokeConfirmBody', { name: record.name, id: record.id }),
        confirmLabel: tr('apiTokens.revoke'),
        cancelLabel: tr('apiTokens.cancel'),
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await sendJson<{ ok?: boolean; error?: string; message?: string }>(
        'DELETE',
        `/api/tokens/${encodeURIComponent(record.id)}`,
        undefined,
        controlCsrfHeaders(),
      );
      if (!res.ok) {
        if (res.body?.error === 'revocation_sync_unavailable') {
          setPendingSyncIds(prev => new Set(prev).add(record.id));
        }
        setError(formatApiTokenError(res.body, res.status, tr));
        return;
      }
      setPendingSyncIds((prev) => {
        if (!prev.has(record.id)) return prev;
        const next = new Set(prev);
        next.delete(record.id);
        return next;
      });
      if (createdBanner?.record.id === record.id) {
        setCreatedBanner(null);
      }
      await load();
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyToken = async () => {
    if (!createdBanner) return;
    try {
      await navigator.clipboard.writeText(createdBanner.token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  if (ownerOnly) {
    return (
      <div className="at-root" data-api-tokens-owner-only="">
        <p className="muted se-intro">{tr('apiTokens.ownerOnlyNote')}</p>
      </div>
    );
  }

  const origin = typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : 'http://127.0.0.1:7891';
  const curlExample = createdBanner
    ? apiTokenCurlExample(origin, createdBanner.token, createdBanner.record.scopes)
    : null;

  return (
    <div className="at-root" data-api-tokens-section="">
      <p className="muted se-intro">{tr('apiTokens.intro')}</p>

      <div className="se-toolbar at-toolbar">
        <button
          type="button"
          className="btn-primary"
          data-action="create-api-token"
          disabled={busy}
          onClick={() => { setFormError(null); setCreatingOpen(true); }}
        >
          {tr('apiTokens.createButton')}
        </button>
        <button
          type="button"
          data-action="refresh-api-tokens"
          disabled={loading || busy}
          onClick={() => void load()}
        >
          {tr('apiTokens.refresh')}
        </button>
        <span className="se-toolbar-spacer" />
      </div>

      {error && <p className="is-warning at-error" data-api-tokens-error="">{error}</p>}

      {createdBanner && (
        <div className="at-created-banner" data-api-token-created="">
          <div className="at-created-head">
            <strong>{tr('apiTokens.createdBannerTitle', { name: createdBanner.record.name })}</strong>
            <button type="button" onClick={() => setCreatedBanner(null)}>{tr('apiTokens.dismiss')}</button>
          </div>
          <p className="at-created-warning">{tr('apiTokens.createdBannerWarning')}</p>
          <div className="at-secret-row">
            <code data-api-token-secret="">{createdBanner.token}</code>
            <button type="button" data-action="copy-api-token" onClick={() => void handleCopyToken()}>
              {copied ? tr('apiTokens.copied') : tr('apiTokens.copy')}
            </button>
          </div>
          {curlExample && <pre className="at-curl-example"><code>{curlExample}</code></pre>}
        </div>
      )}

      {loading && tokens.length === 0 ? (
        <p className="muted">{tr('apiTokens.loading')}</p>
      ) : tokens.length === 0 ? (
        <p className="muted" data-api-tokens-empty="">{tr('apiTokens.empty')}</p>
      ) : (
        <table className="se-table at-table" data-api-tokens-table="">
          <thead>
            <tr>
              <th>{tr('apiTokens.colName')}</th>
              <th>{tr('apiTokens.colScopes')}</th>
              <th>{tr('apiTokens.colStatus')}</th>
              <th className="se-actions">{tr('apiTokens.colActions')}</th>
            </tr>
          </thead>
          <tbody>
            {tokens.map((rec) => (
              <tr key={rec.id} data-api-token-row={rec.id} data-api-token-status={rec.status}>
                <td>
                  <div className="at-name">{rec.name}</div>
                  <div className="at-meta muted">
                    <code>{rec.id}</code>
                    {rec.tokenHint ? ` · …${rec.tokenHint}` : ''}
                  </div>
                </td>
                <td>
                  <div className="at-scope-chips">
                    {rec.scopes.map((scope) => (
                      <span
                        key={scope}
                        className={`se-badge${scope === 'trigger:host' ? ' is-other' : ' is-global'}`}
                      >
                        {scope}
                      </span>
                    ))}
                  </div>
                </td>
                <td>
                  <span
                    className={`se-badge ${
                      rec.status === 'active'
                        ? 'is-bot'
                        : rec.status === 'revoked'
                          ? 'is-unset'
                          : 'is-other'
                    }`}
                  >
                    {tr(`apiTokens.status.${rec.status}`)}
                  </span>
                  <div className="at-meta muted">
                    {tr('apiTokens.expiresPrefix')} {formatTimestamp(rec.expiresAt, tr('apiTokens.ttl.never'))}
                  </div>
                </td>
                <td className="se-actions">
                  <div className="se-actions-inner">
                    {pendingSyncIds.has(rec.id) ? (
                      <button
                        type="button"
                        className="btn-link danger"
                        data-action="retry-revoke-sync"
                        data-token-id={rec.id}
                        disabled={busy}
                        onClick={() => void handleRevoke(rec, { skipConfirm: true })}
                      >
                        {tr('apiTokens.retrySync')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn-link danger"
                        data-action="revoke-api-token"
                        data-token-id={rec.id}
                        disabled={busy || rec.status === 'revoked'}
                        onClick={() => void handleRevoke(rec)}
                      >
                        {rec.status === 'revoked' ? tr('apiTokens.status.revoked') : tr('apiTokens.revoke')}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="muted se-intro">ⓘ {tr('apiTokens.cliHint')}</p>

      <CreateTokenDialog
        open={creatingOpen}
        busy={busy}
        error={formError}
        onCancel={() => { if (!busy) setCreatingOpen(false); }}
        onSubmit={payload => void handleCreate(payload)}
      />
    </div>
  );
}
