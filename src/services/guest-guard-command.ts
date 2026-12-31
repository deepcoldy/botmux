import type { AskOwner, GuestHookFormat, GuestVerdict } from '../core/guest-guard/hook.js';

/** Longer than the owner's answer window, shorter than the timeout the CLIs are
 * given: several of them run the tool when a hook times out. */
const HARD_DEADLINE_MS = 31 * 60_000;
export const GUEST_GUARD_HOOK_TIMEOUT_SECONDS = 35 * 60;
/** A daemon restart drops the wait; ask again once it is back. */
const RECONNECT_WINDOW_MS = 90_000;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
/** Exit status every supported pre-tool hook contract reads as "do not run". */
const BLOCK_EXIT_CODE = 2;

const askDaemon: AskOwner = async request => {
  const sessionId = process.env.BOTMUX_SESSION_ID;
  const appId = process.env.BOTMUX_LARK_APP_ID;
  if (!sessionId || !appId) return 'unreachable';
  const [{ findOnlineDaemon, resolveDaemonIpcPort }, { fetchDaemonIpc, loadDaemonIpcSecret }, { readManagedOriginCapability }, { loopbackFetch }, { resolveBotmuxDataDir }] = await Promise.all([
    import('../utils/daemon-discovery.js'), import('../core/daemon-ipc-auth.js'),
    import('../core/managed-origin-capability.js'), import('../core/loopback-fetch.js'), import('../core/data-dir.js'),
  ]);
  const dataDir = resolveBotmuxDataDir();
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/guest-approval`;
  let lostSince: number | undefined;
  for (;;) {
    const startedAt = Date.now();
    try {
      const port = resolveDaemonIpcPort(findOnlineDaemon(appId, dataDir)?.ipcPort, process.env.BOTMUX_DAEMON_IPC_PORT);
      if (!port) throw new Error('no daemon');
      let secret: string | undefined;
      if (!process.env.BOTMUX_SEND_RELAY) { try { secret = loadDaemonIpcSecret(); } catch { /* an isolated CLI proves itself with its session capability */ } }
      const claim = readManagedOriginCapability(dataDir, sessionId, process.env.BOTMUX_SEND_RELAY, process.env.BOTMUX_ORIGIN_CHANNEL_ID);
      const body = JSON.stringify({
        ...request,
        ...(claim ? { originCapability: claim.capability } : {}),
        ...(claim?.turnId ? { originTurnId: claim.turnId } : {}),
        ...(claim?.dispatchAttempt !== undefined ? { originDispatchAttempt: claim.dispatchAttempt } : {}),
      });
      const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body };
      const response = secret ? await fetchDaemonIpc(port, path, init, secret) : await loopbackFetch(`http://127.0.0.1:${port}${path}`, init);
      if (response.ok) {
        const { outcome } = await response.json() as { outcome?: unknown };
        return typeof outcome === 'string' ? outcome as Awaited<ReturnType<AskOwner>> : 'unreachable';
      }
      // Right after a daemon restart the session is not re-attached yet.
      if (response.status < 500 && lostSince === undefined) return response.status === 409 ? 'stale' : 'unreachable';
    } catch { /* daemon away or restarting */ }
    // A wait that lasted was a working connection: this is another restart.
    if (lostSince === undefined || Date.now() - startedAt > RECONNECT_WINDOW_MS / 3) lostSince = Date.now();
    if (Date.now() - lostSince > RECONNECT_WINDOW_MS) return 'unreachable';
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
};

async function readPayload(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += bytes.length;
    if (size > MAX_PAYLOAD_BYTES) throw new Error('payload too large');
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * `botmux guest-guard <format> [if-guarded]`: the pre-tool hook of a guarded
 * session. Every failure ends with exit status 2, which refuses the call.
 * `if-guarded` is for CLIs whose hooks live in a user-wide file: sessions the
 * worker did not mark as guarded pass through untouched.
 */
export async function runGuestGuardCommand(args: readonly string[]): Promise<never> {
  const deadline = setTimeout(() => process.exit(BLOCK_EXIT_CODE), HARD_DEADLINE_MS);
  // An interrupted CLI kills the process it started, which may only be the shell
  // around this one. Leaving closes the connection and with it the owner's card.
  const parent = process.ppid;
  setInterval(() => { if (process.ppid !== parent) process.exit(BLOCK_EXIT_CODE); }, 1_000).unref();
  let failure = 'Botmux guest guard could not check this call, so it was not run.';
  try {
    const { formatGuestVerdict, GUEST_GUARD_ENV, guestHookHomes, judgeGuestCall, parseGuestGuardLaunch, parseGuestHookPayload } = await import('../core/guest-guard/hook.js');
    const raw = process.env[GUEST_GUARD_ENV];
    if (raw === undefined && args[1] === 'if-guarded') process.exit(0);
    const launch = parseGuestGuardLaunch(raw);
    if (!launch) throw new Error('missing launch policy');
    const call = parseGuestHookPayload(await readPayload());
    if (!call) throw new Error('unknown payload');
    const verdict: GuestVerdict = await judgeGuestCall(call, launch, guestHookHomes(), askDaemon);
    failure = verdict.message ?? failure;
    const format: GuestHookFormat = args[0] === 'antigravity' || args[0] === 'plain' ? args[0] : 'pre-tool-use';
    const output = formatGuestVerdict(verdict, format);
    if (output) {
      const { writeAndFlush } = await import('../cli/stdout-flush.js');
      await writeAndFlush(process.stdout, `${output}\n`);
    }
    clearTimeout(deadline);
    process.exit(0);
  } catch {
    process.stderr.write(`${failure}\n`);
    process.exit(BLOCK_EXIT_CODE);
  }
}
