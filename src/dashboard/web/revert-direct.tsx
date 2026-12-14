import { useEffect, useState } from 'react';
import { controlCsrfHeaders } from './control-csrf.js';
import { ModalDialog } from './modal-dialog.js';
import { useT } from './react-hooks.js';
import { openPlatformBaseinfoUrl } from './revert-direct-model.js';

export interface RevertDirectBot {
  larkAppId: string;
  botName?: string;
  brand?: string;
}

interface RevertDirectResult {
  platformUnbindConfirmed: boolean;
}

interface RevertDirectError {
  code?: string;
  message: string;
}

export function RevertDirectDialog(props: {
  open: boolean;
  bot: RevertDirectBot;
  onClose(): void;
  onReverted?(): void;
}): React.JSX.Element {
  const tr = useT();
  const [appSecret, setAppSecret] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [forceLocal, setForceLocal] = useState(false);
  const [forceAvailable, setForceAvailable] = useState(false);
  const [error, setError] = useState<RevertDirectError | null>(null);
  const [result, setResult] = useState<RevertDirectResult | null>(null);

  useEffect(() => {
    // A password field must never survive another bot, a close/reopen cycle or
    // a successful submission. Nothing is mirrored to storage or the URL.
    setAppSecret('');
    setSubmitting(false);
    setForceLocal(false);
    setForceAvailable(false);
    setError(null);
    setResult(null);
  }, [props.open, props.bot.larkAppId]);

  const close = () => {
    if (submitting) return;
    setAppSecret('');
    props.onClose();
  };

  const submit = async (event: { preventDefault(): void }) => {
    event.preventDefault();
    if (submitting) return;
    const secret = appSecret.trim();
    if (!secret) {
      setError({ message: tr('revertDirect.secretRequired') });
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch(`/api/bots/${encodeURIComponent(props.bot.larkAppId)}/revert-direct`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...controlCsrfHeaders() },
        body: JSON.stringify({ appSecret: secret, ...(forceLocal ? { forceLocal: true } : {}) }),
      });
      const body = await response.json().catch(() => ({})) as Record<string, unknown>;
      if (!response.ok || body.ok === false) {
        const code = typeof body.error === 'string' ? body.error : undefined;
        setError({
          code,
          message: typeof body.message === 'string' ? body.message : tr('revertDirect.failed'),
        });
        if (code === 'revert_platform_unbind_failed') setForceAvailable(true);
        return;
      }
      setAppSecret('');
      setForceLocal(false);
      setResult({ platformUnbindConfirmed: body.platformUnbindConfirmed !== false });
      props.onReverted?.();
    } catch {
      setError({ message: tr('revertDirect.networkFailed') });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalDialog
      className="onboarding-dialog revert-direct-dialog"
      open={props.open}
      onRequestClose={close}
      backdropClose={!submitting}
      aria-labelledby="revert-direct-title"
    >
      <article className="onboarding-card">
        <header className="onboarding-header">
          <h3 id="revert-direct-title">{tr('revertDirect.title')}</h3>
          <p>{tr('revertDirect.subtitle', { bot: props.bot.botName ?? props.bot.larkAppId })}</p>
        </header>
        {result ? (
          <div
            className="revert-direct-result"
            data-platform-unbind-confirmed={result.platformUnbindConfirmed ? 'true' : 'false'}
          >
            <p className="onboarding-status status-completed" role="status">{tr('revertDirect.success')}</p>
            {result.platformUnbindConfirmed ? (
              <p className="onboarding-meta">{tr('revertDirect.successUnbound')}</p>
            ) : (
              <p className="hint-warn" role="alert">{tr('revertDirect.successForceLocal')}</p>
            )}
            <div className="onboarding-actions">
              <button type="button" className="primary" data-action="close-revert-direct" onClick={close}>
                {tr('revertDirect.done')}
              </button>
            </div>
          </div>
        ) : (
          <form className="onboarding-form" id="revert-direct-form" onSubmit={submit}>
            <p className="onboarding-meta">{tr('revertDirect.explanation')}</p>
            <a
              className="onboarding-link revert-direct-console-link"
              href={openPlatformBaseinfoUrl(props.bot.larkAppId, props.bot.brand)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {tr(props.bot.brand === 'lark' ? 'revertDirect.copySecretLark' : 'revertDirect.copySecretFeishu')}
            </a>
            <label className="onboarding-field" htmlFor="revert-direct-secret">
              <span>{tr('revertDirect.secretLabel')}</span>
              <input
                id="revert-direct-secret"
                type="password"
                value={appSecret}
                disabled={submitting}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                onChange={event => setAppSecret(event.currentTarget.value)}
              />
            </label>
            {error ? <p className="form-error" role="alert" data-revert-error={error.code ?? 'local'}>{error.message}</p> : null}
            {forceAvailable ? (
              <label className="revert-direct-force">
                <input
                  type="checkbox"
                  checked={forceLocal}
                  disabled={submitting}
                  onChange={event => setForceLocal(event.currentTarget.checked)}
                />
                <span>{tr('revertDirect.forceLocal')}</span>
              </label>
            ) : null}
            <div className="onboarding-actions">
              <button type="button" data-action="cancel-revert-direct" disabled={submitting} onClick={close}>
                {tr('revertDirect.cancel')}
              </button>
              <button type="submit" className="primary" data-action="confirm-revert-direct" disabled={submitting}>
                {submitting ? tr('revertDirect.submitting') : tr('revertDirect.confirm')}
              </button>
            </div>
          </form>
        )}
      </article>
    </ModalDialog>
  );
}
