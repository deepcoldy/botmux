import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { sessionAccessKeyHeader } from '../core/lark-tool-binding.js';
import { loopbackFetchImpl } from '../core/loopback-fetch.js';
import { findOnlineDaemon, parseDaemonIpcPort } from '../utils/daemon-discovery.js';
import {
  darwinReadLiveProcessBsdInfo,
  darwinReadProcessArgsAndEnv,
  darwinReadProcessPath,
} from '../utils/darwin-libproc.js';

export const CURRENT_ACTOR_SCHEMA = 'botmux.current-actor.v2' as const;
export const CURRENT_ACTOR_ROUTE = '/api/current-actor';

export interface CurrentActorDocument {
  schema: typeof CURRENT_ACTOR_SCHEMA;
  status: 'verified';
  actor: {
    email: string;
  };
  /**
   * The conversation this turn is in (`chat_id`).
   *
   * Published because the gate is the one channel that reaches a client through
   * the daemon's own verification, and a consumer that must record WHICH
   * conversation a human act came from otherwise has nothing attested to record:
   * `BOTMUX_CHAT_ID` is exported into the CLI too, but the environment is
   * writable by whoever spawned the process, so a value read from it is the
   * caller's claim rather than the daemon's statement. The same value is already
   * in the CLI's environment, so publishing it here adds no new exposure — it
   * only makes it attested rather than claimed.
   */
  chatId: string;
  /**
   * The daemon's identity for this exact turn (`managedTurnOrigin.turnId`).
   *
   * On a human message turn this IS the triggering Lark `message_id`: the
   * ingress paths bind `session.quoteTargetId` to that message id, and
   * `current-turn-provenance` refuses a turn whose marker disagrees with it.
   * On a scheduled/system turn it is a daemon-minted id instead. Either way it
   * is daemon-issued, unguessable and unique per turn, which is what a consumer
   * needs in order to make one human act authorize exactly one thing.
   */
  turnId: string;
}
export interface ResolveCurrentActorOptions {
  ipcPort: number;
  sessionId: string;
  /** When set, the daemon must also prove this exact scheduled turn remains
   *  registered as in-flight before returning the actor document. */
  expectedScheduledTurnId?: string;
  /** Ancestor env port, tried once when `ipcPort` cannot verify the actor. */
  fallbackIpcPort?: number;
  fetchImpl?: typeof fetch;
}

export interface BotmuxAncestorContext {
  sessionId: string;
  larkAppId: string;
  ipcPort: number;
  /** The ancestor env port, present only when the online descriptor moved
   *  `ipcPort` elsewhere. */
  fallbackIpcPort?: number;
}

export class CurrentActorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CurrentActorError';
  }
}

export function parseCurrentActorArgs(args: string[]): { ok: true } | { ok: false; error: string } {
  return args.length === 2 && args[0] === 'current' && args[1] === '--json'
    ? { ok: true }
    : { ok: false, error: '用法: botmux actor current --json' };
}

export function normalizeActorEmail(value: unknown): string {
  if (typeof value !== 'string') {
    throw new CurrentActorError('current Lark actor has no verified email');
  }
  const email = value.trim().toLowerCase();
  const separator = email.indexOf('@');
  if (separator <= 0 || separator === email.length - 1 || email.indexOf('@', separator + 1) !== -1) {
    throw new CurrentActorError('current Lark actor email is invalid');
  }
  return email;
}

function usesDarwinLibproc(procRoot: string): boolean {
  return procRoot === '/proc' && process.platform === 'darwin';
}

function parentPid(pid: number, procRoot: string): number | undefined {
  if (usesDarwinLibproc(procRoot)) {
    const info = darwinReadLiveProcessBsdInfo(pid);
    return info && Number.isSafeInteger(info.ppid) && info.ppid > 0 ? info.ppid : undefined;
  }
  if (process.platform === 'linux' || procRoot !== '/proc') {
    try {
      const raw = readFileSync(`${procRoot}/${pid}/stat`, 'utf8');
      const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
      const value = Number(fields[1]);
      return Number.isSafeInteger(value) && value > 0 ? value : undefined;
    } catch { return undefined; }
  }
  const ps = ['/usr/bin/ps', '/bin/ps'].find(existsSync);
  if (!ps) return undefined;
  try {
    const value = Number(execFileSync(ps, ['-o', 'ppid=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    }).trim());
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch { return undefined; }
}

function processEnvironment(pid: number, procRoot: string): Record<string, string> | undefined {
  if (usesDarwinLibproc(procRoot)) {
    return darwinReadProcessArgsAndEnv(pid)?.env;
  }
  if (process.platform !== 'linux' && procRoot === '/proc') return undefined;
  try {
    const env: Record<string, string> = {};
    for (const item of readFileSync(`${procRoot}/${pid}/environ`).toString('utf8').split('\0')) {
      const separator = item.indexOf('=');
      if (separator > 0) env[item.slice(0, separator)] = item.slice(separator + 1);
    }
    return env;
  } catch { return undefined; }
}

/**
 * A pane process is parented by the long-lived tmux server, not by the tmux
 * client that created the session. The server's kernel-held environment is a
 * launch-time snapshot: `tmux set-environment -gu` can scrub tmux's global
 * table, but cannot rewrite `/proc/<server>/environ`. Treat the real server as
 * a lineage boundary so stale routing from an older BotMux session is neither
 * trusted nor compared with the current pane's fresh routing.
 *
 * Require both the kernel process name and executable basename. A process that
 * merely changes argv/comm to look like tmux must not truncate attestation.
 */
function isTmuxServerProcess(pid: number, procRoot: string): boolean {
  if (usesDarwinLibproc(procRoot)) {
    const info = darwinReadLiveProcessBsdInfo(pid);
    if (!info) return false;
    // Darwin lacks setproctitle: a daemonized tmux server keeps pbi_comm === 'tmux'
    // under launchd (ppid === 1) instead of Linux's 'tmux: server'.
    if (info.comm !== 'tmux: server' && !(info.comm === 'tmux' && info.ppid === 1)) {
      return false;
    }
    const executable = darwinReadProcessPath(pid);
    return !!executable && basename(executable) === 'tmux';
  }
  try {
    const raw = readFileSync(`${procRoot}/${pid}/stat`, 'utf8');
    const openParen = raw.indexOf('(');
    const closeParen = raw.lastIndexOf(')');
    if (openParen < 0 || closeParen <= openParen
      || raw.slice(openParen + 1, closeParen) !== 'tmux: server') return false;
    const executable = basename(readlinkSync(`${procRoot}/${pid}/exe`)).replace(/ \(deleted\)$/, '');
    return executable === 'tmux';
  } catch {
    return false;
  }
}

/** Read routing only from an already-running BotMux CLI ancestor. A child can
 * mutate its own env but cannot rewrite its parent's kernel-held environment.
 * The port in that environment is the one the daemon held when the CLI
 * started; when the bot's daemon is online in the registry named by that same
 * ancestor environment, its descriptor port is used first. */
export function resolveBotmuxAncestorContext(
  startPid = process.ppid,
  procRoot = '/proc',
): BotmuxAncestorContext {
  if (procRoot === '/proc' && process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new CurrentActorError('current actor ancestor attestation is unsupported');
  }
  type AttestedContext = BotmuxAncestorContext & { dataDir?: string };
  const contexts: AttestedContext[] = [];
  let pid = startPid;
  for (let depth = 0; depth < 32 && pid > 1; depth++) {
    if (isTmuxServerProcess(pid, procRoot)) break;
    const env = processEnvironment(pid, procRoot);
    if (!env) throw new CurrentActorError('current actor ancestor attestation failed');
    if (env.BOTMUX === '1') {
      const ipcPort = Number(env.BOTMUX_DAEMON_IPC_PORT);
      // Codex RPC tool shells intentionally inherit only a narrow BotMux env
      // (normally BOTMUX_SESSION_ID). They are descendants, not routing
      // authorities; keep walking until a complete worker/engine context is
      // found. The daemon endpoint still proves the live CLI process and turn.
      if (env.BOTMUX_SESSION_ID && env.BOTMUX_LARK_APP_ID?.startsWith('cli_')
        && Number.isSafeInteger(ipcPort) && ipcPort >= 1 && ipcPort <= 65_535) {
        contexts.push({
          sessionId: env.BOTMUX_SESSION_ID,
          larkAppId: env.BOTMUX_LARK_APP_ID,
          ipcPort,
          ...(env.SESSION_DATA_DIR?.trim() || env.HOME
            ? { dataDir: resolveBotmuxDataDir({ env }) }
            : {}),
        });
      }
    }
    const parent = parentPid(pid, procRoot);
    if (!parent) break;
    pid = parent;
  }
  if (contexts.length === 0) {
    throw new CurrentActorError('current actor ancestor attestation failed');
  }
  const nearest = contexts[0];
  const sameSession = contexts.filter(context => context.sessionId === nearest.sessionId);
  if (sameSession.some(context => (
    context.larkAppId !== nearest.larkAppId
    || context.ipcPort !== nearest.ipcPort
    || (context.dataDir !== undefined && nearest.dataDir !== undefined
      && context.dataDir !== nearest.dataDir)
  ))) {
    throw new CurrentActorError('current actor ancestor attestation failed');
  }
  // A daemon restarted from another managed session can legitimately retain
  // that outer session id above the current worker. Select the nearest complete
  // session; resolveCurrentActor then binds it to the live process marker.
  // The registry location comes from the same kernel-held ancestor env as the
  // session id; the caller's own SESSION_DATA_DIR/HOME cannot select it. Every
  // same-session ancestor must agree on that location when both have one, so a
  // poisoned wrapper cannot override the genuine CLI's registry. The descriptor
  // is a routing hint like the env port; only a valid loopback port may replace
  // the already-valid ancestor port, and the env port stays available as the
  // fallback for resolveCurrentActor.
  const { dataDir, ...inherited } = nearest;
  if (!dataDir) return inherited;
  const livePort = parseDaemonIpcPort(findOnlineDaemon(nearest.larkAppId, dataDir)?.ipcPort);
  return livePort === undefined || livePort === inherited.ipcPort
    ? inherited
    : { ...inherited, ipcPort: livePort, fallbackIpcPort: inherited.ipcPort };
}

function isCurrentActorDocument(value: unknown): value is CurrentActorDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const document = value as Record<string, unknown>;
  if (document.schema !== CURRENT_ACTOR_SCHEMA || document.status !== 'verified') return false;
  const actor = document.actor;
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)) return false;
  const fields = actor as Record<string, unknown>;
  if (Object.keys(fields).length !== 1 || typeof fields.email !== 'string'
    || fields.email !== fields.email.trim()
    || fields.email !== fields.email.toLowerCase()) return false;
  // Required, not optional: a document that omits them is the older shape, and
  // a consumer that recorded `undefined` as the conversation or the turn would
  // be recording a value nobody attested. Refusing here makes the older daemon
  // say "this actor could not be verified" rather than handing back a document
  // whose locators silently do not exist.
  if (typeof document.chatId !== 'string' || document.chatId.length === 0
    || typeof document.turnId !== 'string' || document.turnId.length === 0) return false;
  try { return normalizeActorEmail(fields.email) === fields.email; }
  catch { return false; }
}

/**
 * Ask the owning daemon for the current human actor. The daemon identifies the
 * HTTP client through the live loopback socket, proves that process belongs to
 * the exact live CLI/worker generation, and reads sender identity AND the
 * conversation/turn locators from its in-memory turn state. Environment values
 * are routing hints only.
 *
 * The returned document is all-or-nothing: a daemon that cannot attest the
 * actor, or that predates the locators, produces a `blocked` response rather
 * than a `verified` one. A caller may therefore treat a resolved document as
 * "this act belongs to this actor, in this conversation, on this turn".
 */
export async function resolveCurrentActor(
  options: ResolveCurrentActorOptions,
): Promise<CurrentActorDocument> {
  try {
    return await requestCurrentActor(options, options.ipcPort);
  } catch (error) {
    const fallback = options.fallbackIpcPort;
    if (fallback === undefined || fallback === options.ipcPort) throw error;
    // A fresh descriptor can still name a daemon that does not own this
    // session (restart overlap, duplicate publisher). Only a failed attempt
    // reaches the kernel-held env port; a verified answer is never replaced.
    return requestCurrentActor(options, fallback);
  }
}

async function requestCurrentActor(
  options: ResolveCurrentActorOptions,
  ipcPort: number,
): Promise<CurrentActorDocument> {
  if (!Number.isSafeInteger(ipcPort) || ipcPort <= 0 || ipcPort > 65_535) {
    throw new CurrentActorError('owning BotMux daemon port is unavailable');
  }
  if (!options.sessionId || options.sessionId.length > 256) {
    throw new CurrentActorError('current BotMux session is unavailable');
  }
  let response: Response;
  try {
    response = await (options.fetchImpl ?? loopbackFetchImpl)(
      `http://127.0.0.1:${ipcPort}${CURRENT_ACTOR_ROUTE}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...sessionAccessKeyHeader(options.sessionId) },
        body: JSON.stringify({
          sessionId: options.sessionId,
          ...(options.expectedScheduledTurnId
            ? { expectedScheduledTurnId: options.expectedScheduledTurnId }
            : {}),
        }),
        signal: AbortSignal.timeout(5_000),
      },
    );
  } catch (error) {
    throw new CurrentActorError(
      `owning BotMux daemon is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CurrentActorError('owning BotMux daemon returned an invalid actor response');
  }
  if (!response.ok || !isCurrentActorDocument(payload)) {
    throw new CurrentActorError('current BotMux actor could not be verified by the owning daemon');
  }
  return payload;
}
