import { hasNativeSessionWeb, nativeSessionWebAdapter } from '../adapters/cli/registry.js';
import type { DaemonSession } from './types.js';

function sessionWebCliId(ds: DaemonSession): string | undefined {
  return ds.initConfig?.cliId ?? ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
}

export function hasNativeSessionWebLink(ds: DaemonSession): boolean {
  return hasNativeSessionWeb(sessionWebCliId(ds));
}

export function nativeSessionWebLink(ds: DaemonSession):
  | { ok: true; url: string }
  | { ok: false; error: 'native_session_not_ready' | 'session_web_unavailable' }
  | undefined {
  const adapter = nativeSessionWebAdapter(sessionWebCliId(ds));
  if (!adapter?.buildSessionWebUrl) return undefined;
  try {
    const url = adapter.buildSessionWebUrl({ cliSessionId: ds.session.cliSessionId });
    return url ? { ok: true, url } : { ok: false, error: 'native_session_not_ready' };
  } catch {
    return { ok: false, error: 'session_web_unavailable' };
  }
}
