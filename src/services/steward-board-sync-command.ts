import { resolveBotmuxDataDir } from '../core/data-dir.js';

/** Reuse the board CLI's host HMAC / managed-origin capability boundary. */
async function syncTarget(input: { sessionId: string; larkAppId: string; links: string[] }, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  const [{ findOnlineDaemon, resolveDaemonIpcPort }, { fetchDaemonIpc, loadDaemonIpcSecret }, { readManagedOriginCapability }, { loopbackFetch }] = await Promise.all([
    import('../utils/daemon-discovery.js'), import('../core/daemon-ipc-auth.js'),
    import('../core/managed-origin-capability.js'), import('../core/loopback-fetch.js'),
  ]);
  const dataDir = resolveBotmuxDataDir();
  const port = resolveDaemonIpcPort(findOnlineDaemon(input.larkAppId, dataDir)?.ipcPort, process.env.BOTMUX_DAEMON_IPC_PORT);
  if (!port) return false;
  const body: Record<string, unknown> = { action: 'hook-sync-target', links: input.links };
  let secret: string | undefined;
  if (!process.env.BOTMUX_SEND_RELAY) {
    try { secret = loadDaemonIpcSecret(); } catch { /* Native sandbox uses only its own session capability. */ }
  }
  if (!secret) {
    const claim = readManagedOriginCapability(dataDir, input.sessionId, process.env.BOTMUX_SEND_RELAY, process.env.BOTMUX_ORIGIN_CHANNEL_ID);
    if (claim) {
      body.originCapability = claim.capability;
      if (claim.turnId) body.originTurnId = claim.turnId;
      if (claim.dispatchAttempt !== undefined) body.originDispatchAttempt = claim.dispatchAttempt;
    }
  }
  const path = `/api/sessions/${encodeURIComponent(input.sessionId)}/decision-board`;
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal };
  const response = secret ? await fetchDaemonIpc(port, path, init, secret) : await loopbackFetch(`http://127.0.0.1:${port}${path}`, init);
  const result = await response.json() as { ok?: boolean; synced?: boolean };
  return response.ok && result.ok === true && result.synced === true;
}

export async function runStewardBoardSyncPayload(payload: unknown, cliId?: string): Promise<Record<string, unknown>> {
  if (!process.env.BOTMUX_LARK_APP_ID) return {};
  try {
    const { runStewardBoardSyncHook } = await import('./steward-board-sync-hook.js');
    let deadline: AbortSignal | undefined;
    return await runStewardBoardSyncHook(payload, process.env, {
      syncTarget: input => syncTarget(input, deadline ??= AbortSignal.timeout(3_000)),
      cliId,
    });
  } catch { return {}; }
}

/** Lightweight standalone entry: stdout always contains one fail-open JSON response. */
export async function runStewardBoardSyncCommand(cliId?: string): Promise<void> {
  let result: Record<string, unknown> = {};
  try {
    if (!process.env.BOTMUX_LARK_APP_ID) {
      const { writeAndFlush } = await import('../cli/stdout-flush.js');
      await writeAndFlush(process.stdout, '{}\n');
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > 4 * 1024 * 1024) break;
      chunks.push(bytes);
    }
    if (size <= 4 * 1024 * 1024) result = await runStewardBoardSyncPayload(JSON.parse(Buffer.concat(chunks).toString('utf8')), cliId);
  } catch { /* Malformed hook input never stops a CLI turn. */ }
  const { writeAndFlush } = await import('../cli/stdout-flush.js');
  try { await writeAndFlush(process.stdout, JSON.stringify(result) + '\n'); } catch { /* CLI may already have exited. */ }
}
