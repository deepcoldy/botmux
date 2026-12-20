import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from './react-hooks.js';
import { caughtErrorText } from './bot-defaults-save.js';

/** Shared machine-level Feishu console login. Callers decide what to resume after
 * the manager has written the shared ~/.botmux/feishu-session.json session. */
export function FeishuLoginModal(props: { onClose(): void; onSuccess(): void }) {
  const tr = useT();
  const { onClose, onSuccess } = props;
  const timerRef = useRef<number | null>(null);
  const successTimerRef = useRef<number | null>(null);
  const generationRef = useRef(0);
  const [hint, setHint] = useState(tr('feishuLogin.starting'));
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [retry, setRetry] = useState(false);

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const clearSuccessTimer = useCallback(() => {
    if (successTimerRef.current !== null) {
      window.clearTimeout(successTimerRef.current);
      successTimerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    // Invalidate synchronously in the click handler, before React has committed
    // the unmount. A late start response must not recreate timers or resume work.
    generationRef.current += 1;
    stopTimer();
    clearSuccessTimer();
    onClose();
  }, [clearSuccessTimer, onClose, stopTimer]);

  const renderLogin = useCallback((login: any, generation: number): 'active' | 'done' => {
    if (generationRef.current !== generation) return 'done';
    if (!login) return 'active';
    if (login.status === 'awaiting_scan' && login.qrDataUrl) {
      setQrDataUrl(login.qrDataUrl);
      setHint(login.message || tr('feishuLogin.scanHint'));
      setRetry(false);
      return 'active';
    }
    if (login.status === 'starting') {
      setHint(login.message || tr('feishuLogin.starting'));
      setQrDataUrl(null);
      setRetry(false);
      return 'active';
    }
    if (login.status === 'success') {
      stopTimer();
      setQrDataUrl(null);
      setRetry(false);
      setHint(tr('feishuLogin.success'));
      successTimerRef.current = window.setTimeout(() => {
        if (generationRef.current === generation) onSuccess();
      }, 900);
      return 'done';
    }
    stopTimer();
    setQrDataUrl(null);
    setHint(tr('feishuLogin.failed', { reason: login.message || login.reason || '' }));
    setRetry(true);
    return 'done';
  }, [onSuccess, stopTimer, tr]);

  const poll = useCallback(async (generation: number) => {
    try {
      const r = await fetch('/api/feishu-login/status');
      const body = await r.json().catch(() => ({}));
      if (generationRef.current !== generation) return;
      renderLogin(body.login, generation);
    } catch {
      // transient; keep polling while this generation is still active
    }
  }, [renderLogin]);

  const begin = useCallback(async (generation: number) => {
    if (generationRef.current !== generation) return;
    stopTimer();
    setHint(tr('feishuLogin.starting'));
    setQrDataUrl(null);
    setRetry(false);
    let phase: 'active' | 'done' = 'active';
    try {
      const r = await fetch('/api/feishu-login/start', { method: 'POST' });
      const body = await r.json().catch(() => ({}));
      if (generationRef.current !== generation) return;
      phase = renderLogin(body.login, generation);
    } catch (e: any) {
      if (generationRef.current !== generation) return;
      setHint(tr('feishuLogin.failed', { reason: caughtErrorText(e) }));
      setRetry(true);
      return;
    }
    if (phase === 'active' && generationRef.current === generation && timerRef.current === null) {
      timerRef.current = window.setInterval(() => void poll(generation), 1500);
    }
  }, [poll, renderLogin, stopTimer, tr]);

  useEffect(() => {
    const generation = ++generationRef.current;
    void begin(generation);
    return () => {
      generationRef.current += 1;
      stopTimer();
      clearSuccessTimer();
    };
  }, [begin, clearSuccessTimer, stopTimer]);

  if (typeof document === 'undefined') return null;

  // Portal to body so an animated/transformed page cannot trap the fixed modal.
  return createPortal(
    <div
      className="feishu-login-overlay"
      onClick={event => {
        if (event.currentTarget === event.target) close();
      }}
    >
      <div className="feishu-login-modal" role="dialog" aria-modal="true">
        <button type="button" className="feishu-login-close" data-close aria-label={tr('feishuLogin.close')} onClick={close}>x</button>
        <h3 className="feishu-login-title">{tr('feishuLogin.title')}</h3>
        <p className="feishu-login-hint" data-hint>{hint}</p>
        <div className="feishu-login-qr" data-qr>
          {qrDataUrl ? <img className="qr-image" src={qrDataUrl} alt={tr('feishuLogin.qrAlt')} /> : null}
        </div>
        <div className="feishu-login-actions">
          <button
            type="button"
            className="primary"
            data-retry
            hidden={!retry}
            onClick={() => {
              clearSuccessTimer();
              const generation = ++generationRef.current;
              void begin(generation);
            }}
          >
            {tr('feishuLogin.retry')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
