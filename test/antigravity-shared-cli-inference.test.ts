/**
 * End-to-end CLI entrypoint regressions for Antigravity shared-server
 * session inference (`botmux continuation` and `botmux send`) when all
 * `BOTMUX_*` env vars are absent and the process runs outside the BotMux
 * tmux pane ancestry.
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnTsEval, spawnTsScript } from './helpers/ts-runner.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';

const CLI_PATH = join(__dirname, '..', 'src', 'cli.ts');
const CONV_ID = '278299f3-8715-4d67-b7e6-35d28d2f4f74';
const CHILD_CONV_ID = 'f7425129-8cdf-4cd2-952a-abed5ec354fe';
const SHARED = {
  transport: 'agy-connect',
  serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json',
  home: '/home/test',
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runCliCleanEnv(
  dataDir: string,
  args: string[],
  extraEnv: Record<string, string | undefined>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (k.startsWith('BOTMUX_') || k.startsWith('ANTIGRAVITY_')) continue;
      cleanEnv[k] = v;
    }
    cleanEnv.SESSION_DATA_DIR = dataDir;
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete cleanEnv[k];
      else cleanEnv[k] = v;
    }
    const child = spawnTsScript(CLI_PATH, args, {
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

describe('CLI entrypoint inference under Antigravity shared server (no BOTMUX_* env)', () => {
  it('routes `botmux continuation start` and `botmux send` to the right daemon, session, and turn via ANTIGRAVITY_* env only', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-agy-cli-entry-'));
    tempDirs.push(dataDir);

    // Spawn an unrelated sibling process via the repo's ts-runner helper to
    // play the role of the live thin client PID so the spawned CLI CANNOT find
    // the marker via ppid ancestry.
    const thinClient = spawnTsEval('setInterval(() => {}, 60000)', {
      stdio: 'ignore',
    });
    const wrongDaemonReqs: Array<{ method?: string; url?: string; body: unknown }> = [];
    const targetDaemonReqs: Array<{ method?: string; url?: string; body: unknown }> = [];

    const wrongDaemon = createServer(async (req, res) => {
      const body = await readRequestBodyJson(req, { strict: false }).catch(() => null);
      wrongDaemonReqs.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const targetDaemon = createServer(async (req, res) => {
      const body = await readRequestBodyJson(req, { strict: false }).catch(() => null);
      targetDaemonReqs.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/sessions/sid-agy-shared/continuation') {
        res.end(JSON.stringify({ ok: true, state: { leaseId: 'lease-1', status: 'active' } }));
        return;
      }
      if (req.url === '/api/sessions/sid-agy-shared/link-refs/resolve') {
        // Return a clean deterministic error after recording the routed call so
        // cmdSend never attempts real external Lark API calls in unit tests.
        res.end(JSON.stringify({ ok: false, error: 'link_ref_ledger_unavailable' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, queued: '/compact' }));
    });

    await Promise.all([
      new Promise<void>(resolve => wrongDaemon.listen(0, '127.0.0.1', resolve)),
      new Promise<void>(resolve => targetDaemon.listen(0, '127.0.0.1', resolve)),
    ]);

    try {
      expect(thinClient.pid).toBeTruthy();
      const procStart = readProcessStartIdentity(thinClient.pid!);
      expect(procStart).toBeTruthy();

      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      // Register `cli_other` first alphabetically so a broken appId fallback
      // that picks listOnlineDaemons()[0] would hit wrongDaemon instead.
      writeFileSync(join(registryDir, 'cli_a_other.json'), JSON.stringify({
        larkAppId: 'cli_a_other',
        ipcPort: (wrongDaemon.address() as AddressInfo).port,
        lastHeartbeat: Date.now(),
      }));
      writeFileSync(join(registryDir, 'cli_z_agy_target.json'), JSON.stringify({
        larkAppId: 'cli_z_agy_target',
        ipcPort: (targetDaemon.address() as AddressInfo).port,
        lastHeartbeat: Date.now(),
      }));

      seedPersistedSessionRows(dataDir, 'cli_z_agy_target', {
        'sid-agy-shared': {
          sessionId: 'sid-agy-shared',
          larkAppId: 'cli_z_agy_target',
          chatId: 'oc_real_chat',
          rootMessageId: 'om_root_1',
          chatType: 'group',
          scope: 'thread',
          status: 'active',
          cliId: 'antigravity',
          cliSessionId: CONV_ID,
          sharedServer: SHARED,
        },
      });

      const markersDir = join(dataDir, '.botmux-cli-pids');
      mkdirSync(markersDir, { recursive: true });
      writeFileSync(join(markersDir, String(thinClient.pid!)), JSON.stringify({
        sessionId: 'sid-agy-shared',
        turnId: 'om_live_turn_99',
        dispatchAttempt: 2,
        linkRefMode: 'enabled',
        procStart,
      }));

      // 1) `botmux continuation start` with uppercase ROOT + child CONVERSATION_ID, zero BOTMUX_* env.
      const cont = await runCliCleanEnv(dataDir, ['continuation', 'start'], {
        ANTIGRAVITY_ROOT_CONVERSATION_ID: CONV_ID.toUpperCase(),
        ANTIGRAVITY_CONVERSATION_ID: CHILD_CONV_ID,
      });
      expect(cont.status, cont.stderr).toBe(0);
      expect(JSON.parse(cont.stdout)).toMatchObject({ ok: true, leaseId: 'lease-1', status: 'active' });
      expect(wrongDaemonReqs).toEqual([]);
      expect(targetDaemonReqs).toContainEqual({
        method: 'POST',
        url: '/api/sessions/sid-agy-shared/continuation',
        body: {
          action: 'start',
          originTurnId: 'om_live_turn_99',
          originDispatchAttempt: 2,
        },
      });

      // 2) `botmux send` with `dispatchAttempt: 2` proves `cmdSend` populates
      // `originDispatchAttempt` from the shared-server thin-client marker
      // (reaching VC managed-output policy instead of dropping the attempt).
      const attemptSend = await runCliCleanEnv(dataDir, [
        'send',
        'hello from dispatched turn',
        '--response-kind',
        'final',
        '--no-mention',
      ], {
        ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
      });
      expect(attemptSend.status).toBe(2);
      expect(attemptSend.stderr).toContain('VC managed-output policy');

      // 3) Ordinary IM turn (no `dispatchAttempt`): `botmux send` with only
      // ANTIGRAVITY_CONVERSATION_ID resolves the exact session, daemon
      // (`cli_z_agy_target`), and live marker (`linkRefMode: enabled`).
      writeFileSync(join(markersDir, String(thinClient.pid!)), JSON.stringify({
        sessionId: 'sid-agy-shared',
        turnId: 'om_live_turn_99',
        linkRefMode: 'enabled',
        procStart,
      }));
      targetDaemonReqs.length = 0;
      const send = await runCliCleanEnv(dataDir, [
        'send',
        'hello from shared server',
        '--response-kind',
        'final',
        '--no-mention',
      ], {
        ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
      });
      expect(send.stderr).not.toContain('无法推断 session-id');
      expect(wrongDaemonReqs).toEqual([]);
      expect(targetDaemonReqs, `status=${send.status} stdout=${send.stdout} stderr=${send.stderr}`).toContainEqual(expect.objectContaining({
        method: 'POST',
        url: '/api/sessions/sid-agy-shared/link-refs/resolve',
        body: expect.objectContaining({ responseKind: 'final' }),
      }));

      // 4) Ordinary IM turn with `linkRefMode: off` and a pre-seeded final in
      // TurnSendLedger for `om_live_turn_99`: proves `cmdSend` populates
      // `originTurnId` from the shared-server thin-client marker and enforces
      // duplicate-final protection via TurnSendLedger with zero BOTMUX_* env.
      writeFileSync(join(markersDir, String(thinClient.pid!)), JSON.stringify({
        sessionId: 'sid-agy-shared',
        turnId: 'om_live_turn_99',
        linkRefMode: 'off',
        procStart,
      }));
      const ledger = new TurnSendLedger(dataDir);
      const ledgerKey = {
        larkAppId: 'cli_z_agy_target',
        sessionId: 'sid-agy-shared',
        turnId: 'om_live_turn_99',
      };
      await ledger.execute(
        ledgerKey,
        'final',
        'already delivered final answer',
        async () => 'om_already_delivered_1',
      );
      ledger.close();

      const dupSend = await runCliCleanEnv(dataDir, [
        'send',
        'a conflicting second final answer',
        '--response-kind',
        'final',
        '--no-mention',
      ], {
        ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
      });
      expect(dupSend.status, dupSend.stderr).toBe(2);
      expect(dupSend.stderr).toContain('botmux send refused');
      expect(dupSend.stderr).toContain('本轮 final 已投递');

      // 5) An unverified `BOTMUX_HOST_RELAY_AUTHORIZED=1` env var (without a
      // parent-verified host relay) must NOT bypass shared-server marker
      // recovery or the TurnSendLedger duplicate-final gate.
      targetDaemonReqs.length = 0;
      const spoofedRelaySend = await runCliCleanEnv(dataDir, [
        'send',
        'a conflicting second final with spoofed relay env',
        '--response-kind',
        'final',
        '--no-mention',
      ], {
        ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
        BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      });
      expect(spoofedRelaySend.status, spoofedRelaySend.stderr).toBe(2);
      expect(spoofedRelaySend.stderr).toContain('botmux send refused');
      expect(spoofedRelaySend.stderr).toContain('本轮 final 已投递');
      expect(wrongDaemonReqs).toEqual([]);
      expect(targetDaemonReqs).toEqual([]);
    } finally {
      thinClient.kill('SIGKILL');
      await Promise.all([
        new Promise<void>(resolve => wrongDaemon.close(() => resolve())),
        new Promise<void>(resolve => targetDaemon.close(() => resolve())),
      ]);
    }
  }, 30_000);
});
