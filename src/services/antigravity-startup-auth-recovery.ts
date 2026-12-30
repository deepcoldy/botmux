/**
 * Bounded cold-start recovery for Antigravity (`agy`) sessions that fall into
 * the interactive login page because the startup `keyringAuth` token refresh
 * hit a transient network failure.
 *
 * On an idle session the cached OAuth access token has expired; agy's startup
 * `keyringAuth` refreshes it synchronously. A brief proxy/egress blip (EOF,
 * timeout, connection reset) makes that single attempt fail, and agy drops to
 * the interactive login screen instead of retrying (its runtime refresh path
 * does retry). BotMux only needs to terminate that cold start and respawn the
 * session with backoff; the replacement process performs a fresh refresh.
 *
 * Fail-closed boundary: only a startup log segment that proves both a cached
 * credential was loaded and the failure was a transient network error may
 * trigger a retry. `invalid_grant` / invalid credentials, absent credentials,
 * explicit logout and an interactive login already in progress must surface
 * the login page as before.
 */
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';

/** Hard cap on automatic cold-start retries per startup episode. */
export const ANTIGRAVITY_STARTUP_AUTH_MAX_RETRIES = 2;
/** Per-attempt backoff delays (ms) before terminating and respawning the CLI. */
export const ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS: readonly number[] = [1_500, 3_000];
/** Cap on how much of one launch's native log is scanned for startup auth evidence. */
const MAX_STARTUP_AUTH_LOG_BYTES = 256 * 1024;
const MAX_EVIDENCE_CHARS = 300;

const LOADED_CREDENTIAL_RE = /keyringAuth:\s*loaded (?:unified )?token\b/i;
const TRANSIENT_NETWORK_AUTH_RE = /\b(?:keyringAuth:\s*token validation failed due to network error|token refresh failed due to network error)\b/i;
const AUTH_FAILURE_LINE_RE = /\b(?:keyringAuth:\s*token validation failed|token refresh failed)\b/i;
const NETWORK_ERROR_DETAIL_RE = /\b(?:unexpected eof|eof|i\/o timeout|tls handshake timeout|context deadline exceeded|client\.timeout exceeded|timed? ?out|connection reset(?: by peer)?|connection refused|broken pipe|econnreset|econnrefused|epipe|network is unreachable|no such host|temporary failure in name resolution)\b/i;
const INVALID_CREDENTIALS_RE = /\b(?:invalid_grant|invalid_client|unauthorized_client|invalid_token|authentication expired; please sign in again)\b/i;
const ACTIVE_LOGOUT_RE = /\b(?:signed out(?: from server)?|logged out)\b/i;
const ACTIVE_LOGIN_RE = /(?:Starting unified (?:Google )?OAuth authentication flow|unifiedOAuth:\s*starting unified Google sign-in flow|agy-accounts\s+login)/i;
const NO_CREDENTIAL_RE = /\b(?:failed to load stored token|stored credentials are invalid or expired|no credentials(?: or token source found)?|not logged into Antigravity|not signed in)\b/i;

export type AntigravityStartupAuthLogReason =
  | 'transient_network'
  | 'invalid_credentials'
  | 'no_credentials'
  | 'active_login'
  | 'logged_out'
  | 'no_evidence';

export interface AntigravityStartupAuthLogVerdict {
  readonly retryable: boolean;
  readonly reason: AntigravityStartupAuthLogReason;
  readonly evidence?: string;
}

function trimEvidence(line: string): string {
  const normalized = line.replace(/\s+/g, ' ').trim();
  return normalized.length > MAX_EVIDENCE_CHARS ? `${normalized.slice(0, MAX_EVIDENCE_CHARS)}…` : normalized;
}

/** Classify one launch's `agy --log-file` segment. Pure; unknown evidence is
 *  never retryable. */
export function classifyAntigravityStartupAuthLog(logText: string): AntigravityStartupAuthLogVerdict {
  const text = logText ?? '';
  if (!text.trim()) return { retryable: false, reason: 'no_evidence' };
  const lines = text.split(/\r?\n/).filter(line => line.trim());

  const activeLogin = lines.find(line => ACTIVE_LOGIN_RE.test(line));
  if (activeLogin) return { retryable: false, reason: 'active_login', evidence: trimEvidence(activeLogin) };

  const loggedOut = lines.find(line => ACTIVE_LOGOUT_RE.test(line));
  if (loggedOut) return { retryable: false, reason: 'logged_out', evidence: trimEvidence(loggedOut) };

  const invalidCredentials = lines.find(line => INVALID_CREDENTIALS_RE.test(line));
  if (invalidCredentials) {
    return { retryable: false, reason: 'invalid_credentials', evidence: trimEvidence(invalidCredentials) };
  }

  const hasLoadedCredential = lines.some(line => LOADED_CREDENTIAL_RE.test(line));
  const transientLine = lines.find(line =>
    TRANSIENT_NETWORK_AUTH_RE.test(line)
    || (AUTH_FAILURE_LINE_RE.test(line) && NETWORK_ERROR_DETAIL_RE.test(line)));
  if (!hasLoadedCredential) {
    const noCredentials = lines.find(line => NO_CREDENTIAL_RE.test(line));
    return {
      retryable: false,
      reason: 'no_credentials',
      ...(noCredentials ? { evidence: trimEvidence(noCredentials) } : {}),
    };
  }
  if (transientLine) {
    return { retryable: true, reason: 'transient_network', evidence: trimEvidence(transientLine) };
  }
  return { retryable: false, reason: 'no_evidence' };
}

export interface AntigravityStartupAuthLogBaseline {
  readonly path: string;
  readonly inode?: string;
  readonly offset: number;
  /** Base64 of the bytes immediately before `offset`; detects an in-place
   *  truncate/rewrite that reuses the same inode. */
  readonly frontier?: string;
  /** The file existed but its boundary could not be verified (e.g. the
   *  frontier read failed): readers must fail closed instead of scanning
   *  pre-existing content. */
  readonly unsafe?: boolean;
}

const LOG_FRONTIER_BYTES = 64;

/** Capture the native log position before a fresh spawn so prior launches in
 *  the same append-only file never count as this launch's evidence. A missing
 *  file is safe: it can only be created by the new launch. Any failure after
 *  the file was known to exist is marked unsafe and never falls back to
 *  scanning from offset 0. */
export function captureAntigravityStartupAuthLogBaseline(path: string): AntigravityStartupAuthLogBaseline {
  let fd: number | undefined;
  let stat: ReturnType<typeof statSync> | undefined;
  try {
    stat = statSync(path);
    if (!stat.isFile()) return { path, offset: 0 };
    let frontier: string | undefined;
    if (stat.size > 0) {
      const length = Math.min(LOG_FRONTIER_BYTES, stat.size);
      const buffer = Buffer.allocUnsafe(length);
      fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      const count = readSync(fd, buffer, 0, length, stat.size - length);
      if (count !== length) {
        return { path, inode: `${stat.dev}:${stat.ino}`, offset: stat.size, unsafe: true };
      }
      frontier = buffer.toString('base64');
    }
    return {
      path,
      inode: `${stat.dev}:${stat.ino}`,
      offset: stat.size,
      ...(frontier ? { frontier } : {}),
    };
  } catch (error) {
    // A missing file cannot hold prior-launch evidence; anything else (EACCES,
    // EMFILE, ...) after a possible successful stat must fail closed.
    if (error && typeof error === 'object' && (error as { code?: string }).code === 'ENOENT' && !stat) {
      return { path, offset: 0 };
    }
    return {
      path,
      offset: stat ? Number(stat.size) : 0,
      ...(stat ? { inode: `${stat.dev}:${stat.ino}` } : {}),
      unsafe: true,
    };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function logFrontierMatches(fd: number, offset: number, frontier: string | undefined): boolean {
  if (offset === 0) return frontier === undefined;
  if (!frontier) return false;
  const expected = Buffer.from(frontier, 'base64');
  if (expected.length === 0 || offset < expected.length) return false;
  const actual = Buffer.allocUnsafe(expected.length);
  const count = readSync(fd, actual, 0, expected.length, offset - expected.length);
  return count === expected.length && actual.equals(expected);
}

/** Read only this launch's log segment (bounded, rotation/truncation safe). */
export function readAntigravityStartupAuthLogSegment(
  baseline: AntigravityStartupAuthLogBaseline,
  maxBytes = MAX_STARTUP_AUTH_LOG_BYTES,
): string {
  let fd: number | undefined;
  try {
    if (baseline.unsafe) return '';
    fd = openSync(baseline.path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return '';
    const size = stat.size;
    const inode = `${stat.dev}:${stat.ino}`;
    let start: number;
    if (baseline.inode === undefined) {
      // The file did not exist (or was not a regular file) at capture time, so
      // anything readable now was created by this launch.
      start = 0;
    } else if (baseline.inode !== inode) {
      // Rotation/replacement: the current inode is a fresh file for this launch.
      start = 0;
    } else if (size < baseline.offset) {
      // Same inode but truncated below the baseline: old bytes are gone.
      start = 0;
    } else if (logFrontierMatches(fd, baseline.offset, baseline.frontier)) {
      // Ordinary append: only bytes after the baseline belong to this launch.
      start = baseline.offset;
    } else if (baseline.frontier === undefined) {
      // Same inode grew but continuity could not be verified (e.g. the frontier
      // capture failed): never fall back to scanning pre-existing content.
      return '';
    } else {
      // Frontier mismatch with a known frontier: in-place rewrite. The whole
      // current file is this launch's new content.
      start = 0;
    }
    if (size <= start) return '';
    const length = Math.min(maxBytes, size - start);
    const buffer = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
      const count = readSync(fd, buffer, filled, length - filled, start + filled);
      if (count <= 0) break;
      filled += count;
    }
    return buffer.subarray(0, filled).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export type AntigravityStartupAuthRetryDecision =
  | {
    readonly action: 'retry';
    readonly attempt: number;
    readonly maxAttempts: number;
    readonly delayMs: number;
    readonly evidence?: string;
  }
  | { readonly action: 'hold_scheduled' }
  | {
    readonly action: 'allow_blocker';
    readonly reason: Exclude<AntigravityStartupAuthLogReason, 'transient_network'> | 'exhausted' | 'already_decided';
    readonly first: boolean;
    readonly attempts?: number;
    readonly evidence?: string;
  };

/** Pure per-worker retry budget for cold-start login pages. One startup
 *  episode spans the retry respawns until a replacement reaches prompt-ready. */
export class AntigravityStartupAuthRetryController {
  private attempts = 0;
  private pendingGeneration: number | undefined;
  private terminalGeneration: number | undefined;

  /** Accept a login page in `generation` with this launch's log segment. */
  evaluate(input: { generation: number; logText: string }): AntigravityStartupAuthRetryDecision {
    if (this.pendingGeneration === input.generation) return { action: 'hold_scheduled' };
    if (this.terminalGeneration === input.generation) {
      return { action: 'allow_blocker', reason: 'already_decided', first: false };
    }
    const verdict = classifyAntigravityStartupAuthLog(input.logText);
    if (!verdict.retryable) {
      // `no_evidence` is unknown, not a terminal negative: the log may lag the
      // screen, so leave the generation open for later probes to reclassify.
      // Only explicit credential/logout/interactive-login verdicts latch.
      if (verdict.reason !== 'no_evidence') this.terminalGeneration = input.generation;
      return {
        action: 'allow_blocker',
        reason: verdict.reason as Exclude<AntigravityStartupAuthLogReason, 'transient_network'>,
        first: true,
        ...(verdict.evidence ? { evidence: verdict.evidence } : {}),
      };
    }
    if (this.attempts >= ANTIGRAVITY_STARTUP_AUTH_MAX_RETRIES) {
      this.terminalGeneration = input.generation;
      return {
        action: 'allow_blocker',
        reason: 'exhausted',
        first: true,
        attempts: this.attempts,
        ...(verdict.evidence ? { evidence: verdict.evidence } : {}),
      };
    }
    this.attempts += 1;
    const delayMs = ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS[Math.min(this.attempts - 1, ANTIGRAVITY_STARTUP_AUTH_RETRY_BACKOFF_MS.length - 1)]!;
    this.pendingGeneration = input.generation;
    return {
      action: 'retry',
      attempt: this.attempts,
      maxAttempts: ANTIGRAVITY_STARTUP_AUTH_MAX_RETRIES,
      delayMs,
      ...(verdict.evidence ? { evidence: verdict.evidence } : {}),
    };
  }

  /** Cancel a scheduled retry for `generation` after timer-time revalidation
   *  found the situation changed. `terminal` latches the generation so later
   *  probes surface the blocker instead of re-evaluating. */
  cancelPending(generation: number, terminal: boolean): void {
    if (this.pendingGeneration !== generation) return;
    this.pendingGeneration = undefined;
    if (terminal) this.terminalGeneration = generation;
  }

  /** The CLI reached a real prompt: end the episode and report retries spent. */
  notePromptReady(): number {
    const used = this.attempts;
    this.attempts = 0;
    this.pendingGeneration = undefined;
    this.terminalGeneration = undefined;
    return used;
  }
}
