import { execFile, spawnSync } from 'node:child_process';
import { createLarkRequestExecutor, larkRequestIdentityFromBot } from '../im/lark/hosted/request-executor.js';
import { normalizeVcMeetingEvents } from './normalizer.js';
import type { NormalizedVcMeetingBatch } from './types.js';

/** Minimum lark-cli version that supports `--as bot` for VC meeting commands. */
export const MIN_LARK_CLI_VERSION_FOR_VC_BOT = '1.0.66';

export interface LarkCliVersionInfo {
  /** Raw version string, e.g. "1.0.66". */
  version: string;
  /** True when `version >= MIN_LARK_CLI_VERSION_FOR_VC_BOT`. */
  meetsVcBotRequirement: boolean;
}

async function runLarkCliVersionProbe(): Promise<string | null> {
  return new Promise(resolve => {
    execFile('lark-cli', ['--version'], {
      encoding: 'utf-8',
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    }, (error, stdout) => resolve(error || typeof stdout !== 'string' ? null : stdout));
  });
}

function parseLarkCliVersion(stdout: string | null): LarkCliVersionInfo | null {
  const match = stdout?.trim().match(/(\d+\.\d+\.\d+)/);
  if (!match) return null;
  const version = match[1];
  return {
    version,
    meetsVcBotRequirement: compareSemver(version, MIN_LARK_CLI_VERSION_FOR_VC_BOT) >= 0,
  };
}

/** Async, single-flight version probe with a stale-while-revalidate snapshot for
 * request-serving readers. The child is spawned with execFile (never spawnSync),
 * so a cold Dashboard settings request cannot freeze the process event loop. */
export function createLarkCliVersionCache(options: {
  ttlMs?: number;
  /** Defer only the initial, speculative background probe; explicit checks run now. */
  backgroundDelayMs?: number;
  now?: () => number;
  probe?: () => Promise<string | null>;
} = {}) {
  const ttlMs = options.ttlMs ?? 60_000;
  const backgroundDelayMs = options.backgroundDelayMs ?? 0;
  const now = options.now ?? Date.now;
  const probe = options.probe ?? runLarkCliVersionProbe;
  let snapshot: { value: LarkCliVersionInfo | null; expiresAt: number } | undefined;
  let inFlight: Promise<LarkCliVersionInfo | null> | undefined;
  let forcedRefresh: Promise<LarkCliVersionInfo | null> | undefined;
  let backgroundTimer: ReturnType<typeof setTimeout> | undefined;

  const start = (): Promise<LarkCliVersionInfo | null> => {
    inFlight = Promise.resolve()
      .then(probe)
      .then(stdout => parseLarkCliVersion(stdout), () => null)
      .then(value => {
        snapshot = { value, expiresAt: now() + ttlMs };
        return value;
      })
      .finally(() => { inFlight = undefined; });
    return inFlight;
  };

  const check = (force = false): Promise<LarkCliVersionInfo | null> => {
    if (backgroundTimer) {
      clearTimeout(backgroundTimer);
      backgroundTimer = undefined;
    }
    if (force && forcedRefresh) return forcedRefresh;
    if (!force && snapshot && now() < snapshot.expiresAt) return Promise.resolve(snapshot.value);
    if (inFlight) {
      if (!force) return inFlight;
      // The old child may have started before the operator installed/upgraded.
      // Chain exactly one new probe after it; concurrent force callers share this
      // follow-up instead of all receiving the pre-install result.
      const previous = inFlight;
      forcedRefresh = previous
        .then(() => start())
        .finally(() => { forcedRefresh = undefined; });
      return forcedRefresh;
    }
    const started = start();
    if (force) {
      // An idle forced check is itself the shared forced generation. Later
      // force callers must join it, not mistake it for an old background probe
      // and queue a redundant second child.
      forcedRefresh = started;
      void started.finally(() => {
        if (forcedRefresh === started) forcedRefresh = undefined;
      });
    }
    return started;
  };

  const cached = (): LarkCliVersionInfo | null => {
    if (!snapshot || now() >= snapshot.expiresAt) {
      if (snapshot || backgroundDelayMs <= 0) {
        void check();
      } else if (!backgroundTimer && !inFlight) {
        backgroundTimer = setTimeout(() => {
          backgroundTimer = undefined;
          void check();
        }, backgroundDelayMs);
        backgroundTimer.unref?.();
      }
    }
    return snapshot?.value ?? null;
  };

  return {
    /** Explicit operator actions use force=true; ordinary callers share TTL data. */
    check,
    /** Never waits for a process probe. Cold/stale reads refresh in background. */
    cached,
    snapshot(): { value: LarkCliVersionInfo | null; pending: boolean } {
      const value = cached();
      return { value, pending: !!(backgroundTimer || inFlight || forcedRefresh) };
    },
  };
}

const larkCliVersionCache = createLarkCliVersionCache({ backgroundDelayMs: 1_000 });

/** Fresh-enough async probe for VC operator actions. */
export function checkLarkCliVersion(options: { force?: boolean } = {}): Promise<LarkCliVersionInfo | null> {
  return larkCliVersionCache.check(options.force === true);
}

/** Non-blocking snapshot + pending marker for GET /api/settings. */
export function getLarkCliVersionSnapshot(): { value: LarkCliVersionInfo | null; pending: boolean } {
  return larkCliVersionCache.snapshot();
}

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export interface LarkCliRunOptions {
  profile?: string;
  /** Bound synchronous lark-cli execution so daemon restore cannot hang the
   * event loop forever when the child process or network stalls. */
  timeoutMs?: number;
}

export interface FetchMeetingEventsOptions extends LarkCliRunOptions {
  meetingId: string;
  pageToken?: string;
  pageSize?: number;
  pageAll?: boolean;
  start?: string;
  end?: string;
}

export interface JoinMeetingOptions extends LarkCliRunOptions {
  meetingNumber: string;
  password?: string;
  /** Correlation ID forwarded from the invite event (lark-cli >= 1.0.66). */
  callId?: string;
}

export interface SendMeetingMessageOptions extends LarkCliRunOptions {
  meetingId: string;
  text: string;
  uuid?: string;
}

function parseCliJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    const objectStart = trimmed.search(/[\[{]/);
    if (objectStart >= 0) return JSON.parse(trimmed.slice(objectStart));
    throw new Error('lark-cli returned non-JSON output');
  }
}

export function runLarkCliJson(args: string[], opts: { timeoutMs?: number } = {}): unknown {
  const timeoutMs = typeof opts.timeoutMs === 'number'
    && Number.isFinite(opts.timeoutMs)
    && opts.timeoutMs > 0
    ? Math.floor(opts.timeoutMs)
    : undefined;
  const result = spawnSync('lark-cli', args, {
    encoding: 'utf-8',
    maxBuffer: 10 * 1024 * 1024,
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === 'ETIMEDOUT') {
      throw new Error(`lark-cli ${args.join(' ')} timed out after ${timeoutMs}ms`);
    }
    throw new Error(`lark-cli ${args.join(' ')} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = result.stderr?.trim();
    const stdout = result.stdout?.trim();
    throw new Error(`lark-cli ${args.join(' ')} failed: ${stderr || stdout || `exit ${result.status}`}`);
  }
  return parseCliJson(result.stdout ?? '');
}

function firstErrorString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

/** One entry from `lark-cli profile list --format json` (extra fields ignored). */
interface LarkCliProfileEntry {
  name: string;
  appId?: string;
  brand?: string;
  active?: boolean;
}

/** Injectable lark-cli surface so provisioning can be unit-tested without a
 *  real lark-cli or `node:child_process` module mock. Production uses spawnSync. */
export interface LarkCliProfileDeps {
  /** Return the names lark-cli currently knows, or null when it can't be
   *  enumerated (missing binary / non-zero exit / unparseable output). */
  listProfileNames(timeoutMs?: number): string[] | null;
  /** Run `profile add` from the secret (stdin). Returns the raw outcome. */
  addProfile(input: {
    profileName: string;
    appId: string;
    appSecret: string;
    brand: string;
    timeoutMs?: number;
  }): { status: number | null; stderr?: string; stdout?: string };
}

const defaultLarkCliProfileDeps: LarkCliProfileDeps = {
  listProfileNames(timeoutMs) {
    // NB: `profile list` outputs JSON by default and REJECTS `--format json`
    // ("unknown flag", exit 2). Do not add an output-format flag here.
    const result = spawnSync('lark-cli', ['profile', 'list'], {
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
      timeout: timeoutMs ?? 10_000,
    });
    if (result.status !== 0) return null;
    let parsed: unknown;
    try {
      parsed = parseCliJson(result.stdout ?? '');
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    const out: string[] = [];
    for (const entry of parsed) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const name = (entry as Record<string, unknown>).name;
        if (typeof name === 'string' && name.trim()) out.push(name.trim());
      }
    }
    return out;
  },
  addProfile({ profileName, appId, appSecret, brand, timeoutMs }) {
    const result = spawnSync('lark-cli', [
      'profile', 'add',
      '--app-id', appId,
      '--name', profileName,
      '--brand', brand,
      '--app-secret-stdin',
    ], {
      encoding: 'utf-8',
      input: appSecret,
      maxBuffer: 10 * 1024 * 1024,
      timeout: timeoutMs ?? 30_000,
    });
    return { status: result.status, stderr: result.stderr, stdout: result.stdout };
  },
};

/**
 * List the profiles lark-cli currently knows about. Returns [] when lark-cli
 * is missing/errors — callers treat "cannot enumerate" the same as "profile
 * absent" and fall through to a provisioning attempt (which surfaces the real
 * error) rather than guessing a profile exists.
 */
export function listLarkCliProfiles(
  opts: { timeoutMs?: number } = {},
  deps: LarkCliProfileDeps = defaultLarkCliProfileDeps,
): LarkCliProfileEntry[] {
  const names = deps.listProfileNames(opts.timeoutMs);
  return (names ?? []).map((name) => ({ name }));
}

/** Does lark-cli already have a profile with this exact name? */
export function larkCliProfileExists(
  profileName: string,
  opts: { timeoutMs?: number } = {},
  deps: LarkCliProfileDeps = defaultLarkCliProfileDeps,
): boolean {
  const target = profileName.trim();
  if (!target) return false;
  return listLarkCliProfiles(opts, deps).some((p) => p.name === target);
}

export interface EnsureLarkCliBotProfileOptions {
  profileName: string;
  appId: string;
  appSecret: string;
  brand?: string;
  timeoutMs?: number;
}

export type EnsureLarkCliBotProfileResult =
  | { ok: true; created: boolean }
  | { ok: false; reason: 'missing_secret' | 'add_failed'; error: string };

/**
 * Idempotently ensure a lark-cli bot profile exists for VC meeting join.
 *
 * botmux stores each bot's appSecret in its own config, but nothing ever
 * registered a matching lark-cli profile — so `--as bot --profile <appId>`
 * failed with "profile not found" and the bot was stuck ringing. This bridges
 * that gap: when the profile is absent we create it non-interactively from the
 * stored secret.
 *
 * SECRET HANDLING: the secret is passed via `--app-secret-stdin` (never argv,
 * so it can't leak into `ps`/process listings) and lands only in lark-cli's own
 * encrypted credential store. This must run in the trusted daemon process, not
 * inside a sandboxed worker.
 */
export function ensureLarkCliBotProfile(
  opts: EnsureLarkCliBotProfileOptions,
  deps: LarkCliProfileDeps = defaultLarkCliProfileDeps,
): EnsureLarkCliBotProfileResult {
  const profileName = opts.profileName.trim();
  const appId = opts.appId.trim();
  if (larkCliProfileExists(profileName, { timeoutMs: opts.timeoutMs }, deps)) {
    return { ok: true, created: false };
  }
  const appSecret = opts.appSecret?.trim();
  if (!appSecret) {
    return { ok: false, reason: 'missing_secret', error: `no stored appSecret for ${appId}` };
  }
  const result = deps.addProfile({
    profileName,
    appId,
    appSecret,
    brand: opts.brand?.trim() || 'feishu',
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  if (result.status === 0) return { ok: true, created: true };
  // A concurrent provisioner may have created it between our list and add
  // ("already exists" → exit 2); treat a now-present profile as success.
  if (larkCliProfileExists(profileName, { timeoutMs: opts.timeoutMs }, deps)) {
    return { ok: true, created: false };
  }
  const stderr = result.stderr?.trim();
  const stdout = result.stdout?.trim();
  // Defense-in-depth: even if the existence re-check can't confirm (lark-cli
  // enumeration unavailable), an explicit "already exists" from add means the
  // profile is present — the join can proceed, so this is not a failure.
  if (/already exists/i.test(`${stderr ?? ''}${stdout ?? ''}`)) {
    return { ok: true, created: false };
  }
  return {
    ok: false,
    reason: 'add_failed',
    error: stderr || stdout || `lark-cli profile add exited ${result.status ?? 'null'}`,
  };
}

/** Check both lark-cli convenience-command format ({ok:false}) and raw API format ({code:!0}). */
export function assertLarkCliJsonOk(raw: unknown, context: string): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const obj = raw as Record<string, unknown>;
  if (obj.ok === false) {
    const message = firstErrorString(
      obj.error,
      obj.message,
      obj.msg,
      obj.error_msg,
      obj.code,
      obj.error_code,
    );
    throw new Error(`${context} failed: ${message ?? 'lark-cli returned ok=false'}`);
  }
  if (typeof obj.code === 'number' && obj.code !== 0) {
    const message = firstErrorString(obj.msg, obj.message, obj.error);
    throw new Error(`${context} failed: ${message ?? `code=${obj.code}`}`);
  }
}

function withProfile(args: string[], profile?: string): string[] {
  return profile ? [...args, '--profile', profile] : args;
}

function getPath(obj: unknown, path: string): unknown {
  let cur = obj;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

export function extractMeetingIdFromJoin(raw: unknown): string | undefined {
  return firstString(
    getPath(raw, 'meeting.id'),
    getPath(raw, 'data.meeting.id'),
    getPath(raw, 'data.id'),
    getPath(raw, 'id'),
    getPath(raw, 'meeting_id'),
  );
}

/**
 * Join a VC meeting as a bot via `lark-cli vc +meeting-join --as bot`.
 * Requires lark-cli >= 1.0.66.
 */
export function joinMeetingAsBot(opts: JoinMeetingOptions): { meetingId: string; raw: unknown } {
  const args = withProfile([
    'vc',
    '+meeting-join',
    '--as',
    'bot',
    '--meeting-number',
    opts.meetingNumber,
    ...(opts.callId ? ['--call-id', opts.callId] : []),
    ...(opts.password ? ['--password', opts.password] : []),
    '--format',
    'json',
  ], opts.profile);
  const raw = runLarkCliJson(args, { timeoutMs: opts.timeoutMs });
  assertLarkCliJsonOk(raw, 'meeting join');
  const meetingId = extractMeetingIdFromJoin(raw);
  if (!meetingId) throw new Error('meeting join succeeded but response did not contain meeting.id');
  return { meetingId, raw };
}

/**
 * Fetch VC meeting events via `lark-cli vc +meeting-events --as bot`.
 * Requires lark-cli >= 1.0.66.
 */
export function fetchMeetingEventsAsBot(opts: FetchMeetingEventsOptions): { raw: unknown; batch: NormalizedVcMeetingBatch } {
  const args = withProfile([
    'vc',
    '+meeting-events',
    '--as',
    'bot',
    '--meeting-id',
    opts.meetingId,
    '--page-size',
    String(opts.pageSize ?? 100),
    ...(opts.pageToken ? ['--page-token', opts.pageToken] : []),
    ...(opts.start ? ['--start', opts.start] : []),
    ...(opts.end ? ['--end', opts.end] : []),
    ...(opts.pageAll ?? true ? ['--page-all'] : []),
    '--format',
    'json',
  ], opts.profile);
  const raw = runLarkCliJson(args, { timeoutMs: opts.timeoutMs });
  assertLarkCliJsonOk(raw, 'meeting events fetch');
  return { raw, batch: normalizeVcMeetingEvents(raw, { meetingId: opts.meetingId, source: 'polling' }) };
}

/**
 * Send a text message to a VC meeting via `lark-cli vc +meeting-message-send --as bot`.
 * Requires lark-cli >= 1.0.66.
 */
export function sendMeetingTextMessageAsBot(opts: SendMeetingMessageOptions): { raw: unknown } {
  const args = withProfile([
    'vc',
    '+meeting-message-send',
    '--as',
    'bot',
    '--meeting-id',
    opts.meetingId,
    '--msg-type',
    'text',
    '--text',
    opts.text,
    ...(opts.uuid ? ['--uuid', opts.uuid] : []),
    '--format',
    'json',
  ], opts.profile);
  const raw = runLarkCliJson(args, { timeoutMs: opts.timeoutMs });
  assertLarkCliJsonOk(raw, 'meeting text message send');
  return { raw };
}

type VcRequestIdentity = Parameters<typeof larkRequestIdentityFromBot>[0];
type VcExecutorFactory = typeof createLarkRequestExecutor;

/** Hosted VC operations use the same Bot OpenAPI wire format as lark-cli,
 * without provisioning or exposing an AppSecret profile. Direct callers keep
 * the synchronous native functions above. */
export async function joinMeetingAsBotHosted(
  bot: VcRequestIdentity, opts: JoinMeetingOptions, createExecutor: VcExecutorFactory = createLarkRequestExecutor,
): Promise<{ meetingId: string; raw: unknown }> {
  const raw = await createExecutor(larkRequestIdentityFromBot(bot)).requestJson({
    method: 'POST', path: '/open-apis/vc/v1/bots/join',
    data: {
      join_type: 1, join_identify: { meeting_no: opts.meetingNumber },
      ...(opts.password ? { password: opts.password } : {}),
      ...(opts.callId ? { call_id: opts.callId } : {}),
    },
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  assertLarkCliJsonOk(raw, 'meeting join');
  const meetingId = extractMeetingIdFromJoin(raw);
  if (!meetingId) throw new Error('meeting join succeeded but response did not contain meeting.id');
  return { meetingId, raw };
}

function meetingEventItems(raw: unknown): unknown[] {
  for (const value of [getPath(raw, 'data.events'), getPath(raw, 'events'), getPath(raw, 'data.items'), getPath(raw, 'items')]) {
    if (Array.isArray(value)) return value;
  }
  return [];
}

function mergeMeetingEventPages(pages: unknown[]): unknown {
  if (pages.length === 1) return pages[0];
  const events = pages.flatMap(meetingEventItems);
  const last = pages.at(-1) as Record<string, unknown>;
  const data = getPath(last, 'data');
  return {
    ...last, events,
    ...(data && typeof data === 'object' && !Array.isArray(data)
      ? { data: { ...data as Record<string, unknown>, events, items: events } }
      : {}),
  };
}

/**
 * The Bot events OpenAPI expects start_time/end_time as 10-digit Unix-second
 * strings. Native callers pass ISO 8601 (or YYYY-MM-DD) via lark-cli `--start`,
 * which normalizes before the raw request; the direct hosted executor bypasses
 * lark-cli, so it must normalize the same way instead of forwarding ISO verbatim.
 * Numeric input is treated as seconds; 13-digit values are milliseconds.
 */
export function normalizeVcEventsTimeSeconds(value: string): string {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return trimmed.length > 11 ? String(Math.floor(Number(trimmed) / 1000)) : trimmed;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) throw new Error(`invalid VC events time: ${value}`);
  return String(Math.floor(ms / 1000));
}

export async function fetchMeetingEventsAsBotHosted(
  bot: VcRequestIdentity, opts: FetchMeetingEventsOptions, createExecutor: VcExecutorFactory = createLarkRequestExecutor,
): Promise<{ raw: unknown; batch: NormalizedVcMeetingBatch }> {
  const executor = createExecutor(larkRequestIdentityFromBot(bot));
  const pages: unknown[] = [];
  const seenTokens = new Set<string>();
  let pageToken = opts.pageToken;
  do {
    const raw = await executor.requestJson({
      path: '/open-apis/vc/v1/bots/events',
      params: {
        meeting_id: opts.meetingId, page_size: opts.pageSize ?? 100,
        ...(pageToken ? { page_token: pageToken } : {}),
        ...(opts.start ? { start_time: normalizeVcEventsTimeSeconds(opts.start) } : {}),
        ...(opts.end ? { end_time: normalizeVcEventsTimeSeconds(opts.end) } : {}),
      },
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
    assertLarkCliJsonOk(raw, 'meeting events fetch');
    pages.push(raw);
    if (!(opts.pageAll ?? true)) break;
    const data = getPath(raw, 'data') ?? raw;
    const next = firstString(getPath(data, 'page_token'), getPath(data, 'next_page_token'));
    if (!next || getPath(data, 'has_more') === false) break;
    if (seenTokens.has(next) || pages.length >= 1000) throw new Error('meeting events pagination did not converge');
    seenTokens.add(next);
    pageToken = next;
  } while (pageToken);
  const raw = mergeMeetingEventPages(pages);
  return { raw, batch: normalizeVcMeetingEvents(raw, { meetingId: opts.meetingId, source: 'polling' }) };
}

export async function sendMeetingTextMessageAsBotHosted(
  bot: VcRequestIdentity, opts: SendMeetingMessageOptions, createExecutor: VcExecutorFactory = createLarkRequestExecutor,
): Promise<{ raw: unknown }> {
  const raw = await createExecutor(larkRequestIdentityFromBot(bot)).requestJson({
    method: 'POST', path: '/open-apis/vc/v1/bots/message',
    data: {
      meeting_id: opts.meetingId, msg_type: 'text', content: opts.text,
      ...(opts.uuid ? { uuid: opts.uuid } : {}),
    },
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  assertLarkCliJsonOk(raw, 'meeting text message send');
  return { raw };
}
