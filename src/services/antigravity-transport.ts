/** Host-owned transport identity prevents writing ACP frames into a surviving native TUI. */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resolve only this bot's explicit opt-in; never inherit another bot's transport. */
export function antigravityTransport(env: Readonly<Record<string, string>> | undefined): 'terminal' | 'acp' {
  const value = env?.AGY_BOTMUX_TRANSPORT;
  if (value === undefined || value === 'terminal') return 'terminal';
  if (value === 'acp') return 'acp';
  throw new Error('AGY_BOTMUX_TRANSPORT must be terminal or acp');
}

function antigravityTransportMarkerPath(dataDir: string, sessionId: string): string {
  return join(dataDir, 'antigravity-transport', `${encodeURIComponent(sessionId)}.txt`);
}

/** Read the host-owned durable transport record for a session. Returns
 *  `undefined` when the marker is absent or unreadable (pre-marker sessions,
 *  lost file); the default transport is terminal. */
export function readAntigravityTransportMarker(
  dataDir: string,
  sessionId: string,
): 'terminal' | 'acp' | undefined {
  try {
    const path = antigravityTransportMarkerPath(dataDir, sessionId);
    if (!existsSync(path)) return undefined;
    const value = readFileSync(path, 'utf8').trim();
    return value === 'acp' || value === 'terminal' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A topic keeps its native transport across cold restarts too: terminal and
 * ACP have different authoritative stores and cannot share a conversation. */
export function verifyAntigravityTransport(opts: {
  dataDir: string;
  sessionId: string;
  transport: 'terminal' | 'acp';
  reattach: boolean;
  nativeSessionId?: string;
}): void {
  const path = antigravityTransportMarkerPath(opts.dataDir, opts.sessionId);
  if (opts.reattach || opts.nativeSessionId || existsSync(path)) {
    const stored = existsSync(path) ? readFileSync(path, 'utf8').trim() : 'terminal';
    if (stored !== opts.transport) throw new Error('Antigravity transport differs from the surviving session; restore its transport setting or start a new session.');
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, opts.transport + '\n', { mode: 0o600 });
}

function antigravityCliVersionFile(dataDir: string, sessionId: string): string {
  return join(dataDir, 'sessions', `${sessionId}.antigravity-cli-version`);
}

/** Delete the launch-version record of a generation being replaced. The worker
 *  calls this before a fresh spawn and again before committing the new
 *  version, so a crash or a failed write in the transition leaves NO record:
 *  the next reattach then fails closed to the legacy input path instead of
 *  trusting the previous generation's version for a replaced pane. */
export function invalidateAntigravityPersistentCliVersion(dataDir: string, sessionId: string): void {
  if (!SESSION_UUID_RE.test(sessionId)) return;
  rmSync(antigravityCliVersionFile(dataDir, sessionId), { force: true });
}

/** Persist the probed Antigravity CLI version that actually launched this
 *  session's persistent pane so warm reattaches can retain verified capabilities
 *  (such as bracketed paste on agy >= 1.5.4) without assuming a newer on-disk
 *  upgrade applies to an older surviving process. Missing/corrupt records fail
 *  closed to undefined. */
export function antigravityPersistentCliVersion(
  dataDir: string,
  sessionId: string,
  cliVersion: string | undefined,
  reattach: boolean,
): string | undefined {
  if (!SESSION_UUID_RE.test(sessionId)) return reattach ? undefined : cliVersion?.trim() || undefined;
  const file = antigravityCliVersionFile(dataDir, sessionId);
  if (reattach) {
    try {
      const saved: unknown = JSON.parse(readFileSync(file, 'utf8'));
      return typeof saved === 'string' && saved.trim() ? saved.trim() : undefined;
    } catch {
      return undefined;
    }
  }
  const normalized = cliVersion?.trim();
  if (!normalized || normalized.toLowerCase() === 'unknown') {
    rmSync(file, { force: true });
    return undefined;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(file, JSON.stringify(normalized), { mode: 0o600 });
  return normalized;
}
