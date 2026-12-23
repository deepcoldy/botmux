import { config } from '../config.js';
import { fetchDaemonIpc, loadDaemonIpcSecret } from '../core/daemon-ipc-auth.js';
import { loopbackFetch } from '../core/loopback-fetch.js';
import { readManagedOriginCapability } from '../core/managed-origin-capability.js';
import { findOnlineDaemon, resolveDaemonIpcPort } from '../utils/daemon-discovery.js';
import type { SessionTagReadSnapshot } from './session-tag-config.js';

export interface SessionTagReadbackResult {
  sessionId: string;
  sessionTag: SessionTagReadSnapshot | null;
}

export interface SessionTagReadbackDeps {
  discover?: typeof findOnlineDaemon;
  loadSecret?: () => string | undefined;
  readOrigin?: typeof readManagedOriginCapability;
  fetchIpc?: typeof fetchDaemonIpc;
  loopback?: typeof loopbackFetch;
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  timeoutMs?: number;
}

function parseSnapshot(raw: unknown): SessionTagReadSnapshot | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('malformed sessionTag readback');
  const rec = raw as Record<string, unknown>;
  const selection = rec.selection as Record<string, unknown> | undefined;
  if (!selection || !Array.isArray(selection.path)
    || !selection.path.every(value => typeof value === 'string')) throw new Error('malformed sessionTag selection');
  if (!selection.toggles || typeof selection.toggles !== 'object' || Array.isArray(selection.toggles)
    || !Object.values(selection.toggles).every(value => typeof value === 'boolean')) {
    throw new Error('malformed sessionTag toggles');
  }
  if (!Number.isSafeInteger(rec.seq) || !Number.isSafeInteger(rec.submittedSeq)
    || (rec.seq as number) < 0 || (rec.submittedSeq as number) < 0
    || !['none', 'pending', 'ok', 'failed'].includes(String(rec.sync))
    || typeof rec.cardExpired !== 'boolean' || typeof rec.sentAt !== 'string') {
    throw new Error('malformed sessionTag metadata');
  }
  return {
    selection: {
      path: [...selection.path] as string[],
      toggles: Object.fromEntries(Object.entries(selection.toggles)) as Record<string, boolean>,
    },
    seq: rec.seq as number,
    submittedSeq: rec.submittedSeq as number,
    sync: rec.sync as SessionTagReadSnapshot['sync'],
    cardExpired: rec.cardExpired,
    sentAt: rec.sentAt,
  };
}

/** Live daemon read only. Never substitutes a direct session-store read when
 * the probe fails, and reconstructs the public shape to drop private fields. */
export async function fetchSessionTagReadback(
  sessionId: string,
  larkAppId: string,
  overrides: SessionTagReadbackDeps = {},
): Promise<SessionTagReadbackResult> {
  const env = overrides.env ?? process.env;
  const discover = overrides.discover ?? findOnlineDaemon;
  const fetchIpc = overrides.fetchIpc ?? fetchDaemonIpc;
  const loopback = overrides.loopback ?? loopbackFetch;
  const readOrigin = overrides.readOrigin ?? readManagedOriginCapability;
  const loadSecret = overrides.loadSecret ?? (() => { try { return loadDaemonIpcSecret(); } catch { return undefined; } });

  // Read the rotating origin claim first: in read-isolated sessions (e.g. macOS
  // Seatbelt) the daemon registry directory may be unreadable even though the
  // capability marker or the injected BOTMUX_DAEMON_IPC_PORT still names the
  // loopback port. The port is only a loopback marker; every route authenticates
  // its own requests.
  let origin: ReturnType<typeof readManagedOriginCapability> | undefined;
  try {
    origin = readOrigin(overrides.dataDir ?? config.session.dataDir, sessionId,
      env.BOTMUX_SEND_RELAY, env.BOTMUX_ORIGIN_CHANNEL_ID);
  } catch { /* trusted-host callers do not need the rotating claim */ }

  let discoveredPort: number | undefined;
  try { discoveredPort = discover(larkAppId)?.ipcPort; } catch { /* unreadable registry: fall through to origin/env */ }
  const ipcPort = resolveDaemonIpcPort(discoveredPort ?? origin?.ipcPort, env.BOTMUX_DAEMON_IPC_PORT);
  if (!ipcPort) throw new Error(`daemon offline for ${larkAppId}`);

  const attempt = origin?.dispatchAttempt ?? Number(env.BOTMUX_DISPATCH_ATTEMPT);
  const turnId = origin?.turnId ?? env.BOTMUX_TURN_ID;
  const headers: Record<string, string> = {};
  if (origin?.capability) {
    headers['x-botmux-origin-capability'] = origin.capability;
    if (turnId) headers['x-botmux-origin-turn-id'] = turnId;
    if (Number.isSafeInteger(attempt) && attempt > 0) headers['x-botmux-origin-attempt'] = String(attempt);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), overrides.timeoutMs ?? 2_000);
  timer.unref();
  try {
    const path = `/api/session-tag?sessionId=${encodeURIComponent(sessionId)}`;
    const init = { method: 'GET', headers, signal: ctrl.signal } satisfies RequestInit;
    const secret = loadSecret();
    const response = secret
      ? await fetchIpc(ipcPort, path, init, secret)
      : await loopback(`http://127.0.0.1:${ipcPort}${path}`, init);
    if (!response.ok) throw new Error(`session tag read failed: HTTP ${response.status}`);
    const body = await response.json() as unknown;
    if (!body || typeof body !== 'object' || (body as any).ok !== true
      || (body as any).sessionId !== sessionId) throw new Error('malformed session tag readback');
    return { sessionId, sessionTag: parseSnapshot((body as any).sessionTag) };
  } finally {
    clearTimeout(timer);
  }
}
