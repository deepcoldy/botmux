import { closeSync, existsSync, openSync, readSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import type { DashboardLocateResult, DesktopPaths, DesktopRuntimeState, LogTail } from './types.js';
import { listLogTargets, tailLogText } from './log-service.js';
import { validateDashboardCompat, type DashboardCompatResult } from './dashboard-compat.js';
import type { createRuntimeService } from './runtime-service.js';

// Runtime actions shared by the native Swift shell through `botmux __desktop-host`.
// Keep this module independent of any windowing toolkit.
type RuntimeService = ReturnType<typeof createRuntimeService>;
type DashboardLocateFailureReason = Extract<DashboardLocateResult, { ok: false }>['reason'];
type DashboardCompatFailure = Extract<DashboardCompatResult, { ok: false }>;
type DashboardCompatFailureReason = DashboardCompatFailure['reason'];

export interface RuntimeStateMonitor {
  start(): void;
  stop(): void;
  refresh(): Promise<void>;
}

const WATCHED_RUNTIME_FILES = new Set(['bots.json', 'fleet-state.json']);
const WATCH_DEBOUNCE_MS = 150;

export function createRuntimeStateMonitor(args: {
  runtime: Pick<RuntimeService, 'getState'>;
  sendState: (state: DesktopRuntimeState) => void;
  intervalMs?: number;
  /** Optional `~/.botmux` directory to watch for `bots.json` / `fleet-state.json`
   *  updates so 0->1 bot transitions reflect in <250ms without waiting for the 5s poll. */
  watchDir?: string;
}): RuntimeStateMonitor {
  const intervalMs = args.intervalMs ?? 5000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<void> | null = null;
  let watcher: FSWatcher | null = null;
  let watchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  // Separate from `running` so pre-start `refresh()` (e.g. during launch
  // auto-start) still works, while any refresh settling after `stop()` never
  // invokes `sendState`.
  let stopped = false;
  let pendingWatchRefresh = false;

  function scheduleWatchRefresh(): void {
    if (!running || stopped || watchDebounceTimer || pendingWatchRefresh) return;
    watchDebounceTimer = setTimeout(() => {
      watchDebounceTimer = null;
      if (!running || stopped) return;
      if (inFlight) {
        pendingWatchRefresh = true;
        return;
      }
      void refresh();
    }, WATCH_DEBOUNCE_MS);
    watchDebounceTimer.unref?.();
  }

  function ensureWatcher(): void {
    if (!running || stopped || watcher || !args.watchDir || !existsSync(args.watchDir)) return;
    try {
      watcher = watch(args.watchDir, (_eventType, filename) => {
        if (!filename || WATCHED_RUNTIME_FILES.has(String(filename))) {
          scheduleWatchRefresh();
        }
      });
      watcher.on('error', () => {
        closeWatcher();
      });
      watcher.unref?.();
    } catch {
      // Best-effort acceleration: 5s interval polling always stays active.
      watcher = null;
    }
  }

  function closeWatcher(): void {
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer);
      watchDebounceTimer = null;
    }
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      watcher = null;
    }
  }

  async function refresh(): Promise<void> {
    if (stopped) return;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        ensureWatcher();
        const state = await args.runtime.getState();
        if (stopped) return;
        // Push complete state snapshots; the native host validates the response
        // before trusting it to drive controls or dashboard navigation.
        args.sendState(state);
      } catch (error) {
        console.warn('[desktop] runtime state refresh failed', error);
      } finally {
        inFlight = null;
        if (pendingWatchRefresh && running && !stopped) {
          pendingWatchRefresh = false;
          void refresh();
        }
      }
    })();
    return inFlight;
  }

  return {
    start() {
      if (timer) return;
      stopped = false;
      running = true;
      ensureWatcher();
      void refresh();
      timer = setInterval(() => {
        void refresh();
      }, intervalMs);
    },
    stop() {
      stopped = true;
      running = false;
      pendingWatchRefresh = false;
      closeWatcher();
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
    refresh,
  };
}

export async function runRuntimeAction(
  action: () => ReturnType<RuntimeService['start']>,
  monitor: Pick<RuntimeStateMonitor, 'refresh'> | undefined,
) {
  const result = await action();
  // Action output returns immediately; the monitor refresh runs beside it so a
  // slow PM2/dashboard status path cannot keep native controls disabled.
  void monitor?.refresh();
  return result;
}

export async function locateDashboard(runtime: RuntimeService): Promise<DashboardLocateResult> {
  const state = await runtime.getState();
  if (state.status !== 'running') {
    const message = state.message ?? 'Runtime is not running';
    const reason = state.status === 'degraded' ? classifyDashboardLocateFailure(message) : 'not_running';
    return {
      ok: false,
      reason: reason === 'unknown' ? 'not_running' : reason,
      message,
    };
  }

  const current = await runtime.currentDashboard();
  if (current.code === 0) {
    const candidates = dashboardCandidates(current);
    if (candidates.length > 0) return validateDashboardCandidates(candidates, 'current');
  }
  if (!isNoActiveDashboardToken(current)) {
    const message = current.stderr.trim() || current.stdout.trim() || `Dashboard lookup failed with exit code ${current.code}`;
    return {
      ok: false,
      reason: classifyDashboardLocateFailure(message),
      message,
    };
  }

  const result = await runtime.dashboard();
  if (result.code === 0) {
    // The human-facing `botmux dashboard` output hides the token-bearing local
    // link unless an explicit owner flag is passed. After ensure the token is
    // persisted, so re-read the structured `/__cli/current` payload to recover
    // `localUrl`; fall back to parsing stdout for older CLIs without it.
    const refreshed = await runtime.currentDashboard();
    const refreshedCandidates = refreshed.code === 0 ? dashboardCandidates(refreshed) : [];
    if (refreshedCandidates.length > 0) {
      return validateDashboardCandidates(refreshedCandidates, 'ensured');
    }
    const candidates = dashboardCandidates(result);
    if (candidates.length > 0) return validateDashboardCandidates(candidates, 'ensured');
  }

  const message = result.stderr.trim() || result.stdout.trim() || `Dashboard lookup failed with exit code ${result.code}`;
  return {
    ok: false,
    reason: classifyDashboardLocateFailure(message),
    message,
  };
}

/**
 * All dashboard URLs we can probe from a `currentDashboard` / `dashboard`
 * result, in local-direct preference order. The loopback `/__cli/current`
 * call carries structured `url` / `localUrl` fields; prefer those when present
 * and fall back to parsing the human-readable CLI output (which is the only
 * source for the `botmux dashboard` subprocess path).
 */
function dashboardCandidates(result: {
  stdout?: string;
  dashboardUrls?: { url?: string; localUrl?: string } | null;
}): string[] {
  const structured = [result.dashboardUrls?.url, result.dashboardUrls?.localUrl]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const fromOutput = selectDesktopDashboardUrls(result.stdout ?? '');
  return orderDashboardUrls([...structured, ...fromOutput]);
}

/**
 * Ordered fallback across candidate URLs. A platform edge can answer 401/403
 * with an SSO gate while the local direct URL (often printed after it) is
 * fully usable; network errors / timeouts similarly do not prove the CLI is
 * incompatible. Probe each candidate until one passes; definitive protocol
 * failures (404, malformed manifest, version too new) stop the chain because
 * every candidate fronts the same runtime.
 */
async function validateDashboardCandidates(
  urls: string[],
  source: Extract<DashboardLocateResult, { ok: true }>['source'],
): Promise<DashboardLocateResult> {
  const retryableFailures: DashboardCompatFailure[] = [];
  for (const url of urls) {
    const compat = await validateDashboardCompat(url);
    if (compat.ok) return { ok: true, url, source };
    if (!isRetryableCompatFailure(compat.reason)) {
      return { ok: false, reason: compat.reason, message: compat.message };
    }
    retryableFailures.push(compat);
  }

  const authFailure = retryableFailures.find(failure => failure.reason === 'unauthorized');
  const failure = authFailure ?? retryableFailures[retryableFailures.length - 1];
  if (!failure) {
    return {
      ok: false,
      reason: 'unreachable',
      message: 'Dashboard 兼容协议请求失败。',
    };
  }
  return { ok: false, reason: failure.reason, message: failure.message };
}

function isRetryableCompatFailure(reason: DashboardCompatFailureReason): boolean {
  return reason === 'unauthorized' || reason === 'unreachable';
}

export function selectDesktopDashboardUrl(output: string): string {
  return selectDesktopDashboardUrls(output)[0] ?? output.trim();
}

/**
 * Every HTTP(S) URL found in CLI output, ordered so the most likely local
 * direct address comes first: loopback > private/CGNAT/link-local IPv4 >
 * remote/public URLs. Ties keep output order; duplicates collapse.
 *
 * The old implementation only accepted RFC1918 ranges, so Tailscale/CGNAT
 * addresses (100.64.0.0/10) were treated as remote and the platform link
 * printed first became the only probed URL — its SSO 401 was then misreported
 * as "CLI incompatible".
 */
export function selectDesktopDashboardUrls(output: string): string[] {
  const urls = extractHttpUrls(output);
  if (urls.length === 0) {
    const trimmed = output.trim();
    return trimmed ? [trimmed] : [];
  }
  return orderDashboardUrls(urls);
}

function extractHttpUrls(output: string): string[] {
  return output
    .split(/\r?\n/)
    .flatMap(line => [...line.matchAll(/https?:\/\/[^\s]+/g)].map(match => trimUrlSuffix(match[0])))
    .filter(Boolean);
}

function trimUrlSuffix(url: string): string {
  return url.replace(/[),.;，。；）]+$/u, '');
}

function orderDashboardUrls(urls: string[]): string[] {
  const seen = new Set<string>();
  return urls
    .map((url, index) => ({ url, index, tier: dashboardUrlTier(url) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .filter(entry => {
      if (seen.has(entry.url)) return false;
      seen.add(entry.url);
      return true;
    })
    .map(entry => entry.url);
}

function dashboardUrlTier(url: string): number {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return DASHBOARD_URL_TIER.invalid;
  }
  host = unwrapIpv6Brackets(host);
  const mappedIpv4 = extractMappedIpv4(host);
  if (mappedIpv4) {
    if (isLoopbackIpv4(mappedIpv4)) return DASHBOARD_URL_TIER.loopback;
    if (isLocalIpv4(mappedIpv4)) return DASHBOARD_URL_TIER.local;
    return DASHBOARD_URL_TIER.remote;
  }
  if (isLoopbackHost(host)) return DASHBOARD_URL_TIER.loopback;
  if (isLocalIpv4(host) || isLocalIpv6(host)) return DASHBOARD_URL_TIER.local;
  return DASHBOARD_URL_TIER.remote;
}

const DASHBOARD_URL_TIER = {
  loopback: 0,
  local: 1,
  remote: 2,
  invalid: 3,
} as const;

function unwrapIpv6Brackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host;
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost'
    || host === '::1'
    || isLoopbackIpv4(host);
}

function isLoopbackIpv4(host: string): boolean {
  return parseIpv4(host)?.[0] === 127;
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map(part => Number(part));
  if (octets.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return octets as [number, number, number, number];
}

function isLocalIpv4(host: string): boolean {
  const octets = parseIpv4(host);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    // RFC 6598 shared address space / CGNAT, used by Tailscale and friends.
    || (a === 100 && b >= 64 && b <= 127)
    // RFC 3927 link-local (APIPA / 169.254.0.0/16).
    || (a === 169 && b === 254);
}

function extractMappedIpv4(host: string): string | null {
  if (!host.includes(':')) return null;
  // IPv4-mapped literals: WHATWG URL normalizes `[::ffff:100.64.0.1]` to
  // `[::ffff:6440:1]` and `[::ffff:127.0.0.1]` to `[::ffff:7f00:1]`, so
  // decode both the hex-group and dotted forms.
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1]!, 16);
    const lo = Number.parseInt(mappedHex[2]!, 16);
    return [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.');
  }
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
  if (mappedDotted?.[1]) return mappedDotted[1];
  return null;
}

function isLocalIpv6(host: string): boolean {
  if (!host.includes(':')) return false;
  const firstGroup = Number.parseInt(host.split(':')[0]!.replace(/^0+/, '') || '0', 16);
  if (!Number.isInteger(firstGroup)) return false;
  // fe80::/10 link-local or fc00::/7 unique-local (Tailscale ULA included).
  return (firstGroup & 0xffc0) === 0xfe80
    || (firstGroup & 0xfe00) === 0xfc00;
}

function isNoActiveDashboardToken(result: { stderr: string; stdout: string }): boolean {
  const message = `${result.stderr}\n${result.stdout}`.toLowerCase();
  return message.includes('no-active-token') || message.includes('no_active_token');
}

function classifyDashboardLocateFailure(message: string): DashboardLocateFailureReason {
  const normalized = message.toLowerCase();
  if (
    normalized.includes('desktop 兼容') ||
    normalized.includes('兼容')
  ) return 'incompatible';
  if (normalized.includes('no-secret') || normalized.includes('.dashboard-secret') || normalized.includes('not initialised')) {
    return 'no_secret';
  }
  if (normalized.includes('wrong-service') || normalized.includes('不是 dashboard') || normalized.includes('not dashboard')) {
    return 'wrong_service';
  }
  if (
    normalized.includes('unreachable') ||
    normalized.includes('not reachable') ||
    normalized.includes('econnrefused') ||
    normalized.includes('timed out')
  ) {
    return 'unreachable';
  }
  return 'unknown';
}

export function listTargets(paths: DesktopPaths) {
  if (!existsSync(paths.logsDir)) return listLogTargets(paths.logsDir, []);
  try {
    const filenames = readdirSync(paths.logsDir, { withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => entry.name);
    return listLogTargets(paths.logsDir, filenames);
  } catch {
    return listLogTargets(paths.logsDir, []);
  }
}

export function tailLogTarget(paths: DesktopPaths, targetId: unknown): LogTail {
  // targetId is selected from a generated list, but validate again at the
  // host bridge boundary because shell input is not trusted.
  if (typeof targetId !== 'string') return { targetId: '', text: '', truncated: false };
  const target = listTargets(paths).find(candidate => candidate.id === targetId);
  if (!target) return { targetId, text: '', truncated: false };

  const text = target.files
    .flatMap(file => {
      try {
        return [`==> ${file}\n${readFileTail(file, 200_000)}`];
      } catch {
        return [];
      }
    })
    .join('\n');
  return { ...tailLogText(text, 200_000), targetId };
}

function readFileTail(file: string, maxBytes: number): string {
  const size = statSync(file).size;
  const length = Math.min(size, maxBytes);
  const fd = openSync(file, 'r');
  try {
    // Read from the end of the file to keep large daemon logs responsive.
    const buffer = Buffer.alloc(length);
    const bytesRead = readSync(fd, buffer, 0, length, size - length);
    const actual = buffer.subarray(0, bytesRead);
    let start = 0;
    // Match log-service tailing and avoid returning invalid UTF-8 fragments.
    while (start < actual.length && (actual[start] & 0xc0) === 0x80) start += 1;
    return actual.subarray(start).toString('utf-8');
  } finally {
    closeSync(fd);
  }
}
