import { useCallback, useContext, useRef } from 'react';
import { controlCsrfHeaders } from './control-csrf.js';
import { BotProfileRequestContext } from './wecom-bot-config.js';

export function useOncallWrite(browser?: string) {
  const send = useContext(BotProfileRequestContext);
  const renewed = useRef<string | undefined>(undefined);
  return useCallback(async (method: 'PUT' | 'POST', url: string, body: unknown) => {
    const submit = () => send(method, url, body, {
      ...(browser ? { 'x-botmux-oncall-browser': browser } : {}),
      ...(renewed.current ? { 'x-botmux-csrf': renewed.current } : controlCsrfHeaders()),
    });
    const result = await submit();
    // Only this rejection is guaranteed to precede dispatch. Keep the same
    // payload (including a manual run's idempotency key) and retry at most once.
    const token = result.body?.renewedCsrf;
    if (result.status !== 403 || result.body?.error !== 'control_csrf_invalid'
      || typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(token)) return result;
    renewed.current = token;
    return submit();
  }, [browser, send]);
}
