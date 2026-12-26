/**
 * End-to-end CLI entrypoint regression for OpenCode 2 shared-service session
 * inference (`botmux send`) when the shell runs under `opencode serve --service`
 * outside BotMux's tmux pane ancestry, carrying `OPENCODE_SESSION_ID`.
 */
import { openCodeServiceFixture } from './helpers/opencode2-service.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnTsEval, spawnTsScript } from './helpers/ts-runner.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';

const CLI_PATH = join(__dirname, '..', 'src', 'cli.ts');
const OPENCODE_SID = 'ses_0123456789abcdef0123456789';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function isRootHealthProbe(req: { method?: string; url?: string }): boolean {
  return req.method === 'GET' && req.url === '/';
}

function runCliCleanEnv(
  dataDir: string,
  args: string[],
  extraEnv: Record<string, string | undefined>,
  service?: ReturnType<typeof openCodeServiceFixture>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (k.startsWith('BOTMUX_') || k.startsWith('ANTIGRAVITY_') || k.startsWith('OPENCODE_')) continue;
      cleanEnv[k] = v;
    }
    cleanEnv.SESSION_DATA_DIR = dataDir;
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete cleanEnv[k];
      else cleanEnv[k] = v;
    }
    const tool = service?.tool(CLI_PATH, args, cleanEnv);
    const child = (tool ? spawn(tool.command, tool.args, { ...tool.options, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawnTsScript(CLI_PATH, args, { env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] })) as ChildProcessWithoutNullStreams;

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

describe('CLI entrypoint inference under OpenCode 2 shared service', () => {
  it('routes `botmux continuation start` and `botmux send` with the live thin-client turnId via OPENCODE_SESSION_ID', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-oc2-cli-entry-'));
    tempDirs.push(dataDir);

    const service = process.platform === 'linux' ? openCodeServiceFixture(join(dataDir, 'home'), dataDir) : undefined;
    const thinClient = service?.thinClient('sid-oc2-shared') ?? spawnTsEval('setInterval(() => {}, 60000)', {
      stdio: 'ignore',
    });
    const wrongDaemonReqs: Array<{ method?: string; url?: string; body: unknown }> = [];
    const targetDaemonReqs: Array<{ method?: string; url?: string; body: unknown }> = [];

    const wrongDaemon = createServer(async (req, res) => {
      const body = await readRequestBodyJson(req, { strict: false }).catch(() => null);
      if (!isRootHealthProbe(req)) wrongDaemonReqs.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const targetDaemon = createServer(async (req, res) => {
      const body = await readRequestBodyJson(req, { strict: false }).catch(() => null);
      if (!isRootHealthProbe(req)) targetDaemonReqs.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/sessions/sid-oc2-shared/continuation') {
        res.end(JSON.stringify({ ok: true, state: { leaseId: 'lease-oc2', status: 'active' } }));
        return;
      }
      if (req.url === '/api/sessions/sid-oc2-shared/link-refs/resolve') {
        res.end(JSON.stringify({ ok: false, error: 'link_ref_ledger_unavailable' }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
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
      writeFileSync(join(registryDir, 'cli_a_other.json'), JSON.stringify({
        larkAppId: 'cli_a_other',
        ipcPort: (wrongDaemon.address() as AddressInfo).port,
        lastHeartbeat: Date.now(),
      }));
      writeFileSync(join(registryDir, 'cli_z_oc2_target.json'), JSON.stringify({
        larkAppId: 'cli_z_oc2_target',
        ipcPort: (targetDaemon.address() as AddressInfo).port,
        lastHeartbeat: Date.now(),
      }));

      seedPersistedSessionRows(dataDir, 'cli_a_other', {
        'sid-ambient': {
          sessionId: 'sid-ambient',
          larkAppId: 'cli_a_other',
          chatId: 'oc_ambient',
          rootMessageId: 'om_root_ambient',
          chatType: 'group',
          scope: 'thread',
          status: 'active',
          cliId: 'opencode2',
          cliSessionId: 'ses_ambientAAAAAAAAAAAAAAAA',
        },
      });
      seedPersistedSessionRows(dataDir, 'cli_z_oc2_target', {
        'sid-oc2-shared': {
          sessionId: 'sid-oc2-shared',
          larkAppId: 'cli_z_oc2_target',
          chatId: 'oc_real_chat',
          rootMessageId: 'om_root_oc2',
          chatType: 'group',
          scope: 'thread',
          status: 'active',
          cliId: 'opencode2',
          cliSessionId: OPENCODE_SID,
        },
      });

      const markersDir = join(dataDir, '.botmux-cli-pids');
      mkdirSync(markersDir, { recursive: true });
      writeFileSync(join(markersDir, String(thinClient.pid!)), JSON.stringify({
        sessionId: 'sid-oc2-shared',
        turnId: 'om_live_oc2_turn',
        dispatchAttempt: 3,
        linkRefMode: 'enabled',
        procStart,
      }));

      // 1) Zero BOTMUX_* env: resolves session, daemon, turnId, and dispatchAttempt.
      const cont = await runCliCleanEnv(dataDir, ['continuation', 'start'], {
        OPENCODE_SESSION_ID: OPENCODE_SID,
      }, service);
      expect(cont.status, cont.stderr).toBe(0);
      expect(JSON.parse(cont.stdout)).toMatchObject({ ok: true, leaseId: 'lease-oc2', status: 'active' });
      expect(wrongDaemonReqs).toEqual([]);
      expect(targetDaemonReqs).toContainEqual({
        method: 'POST',
        url: '/api/sessions/sid-oc2-shared/continuation',
        body: {
          action: 'start',
          originTurnId: 'om_live_oc2_turn',
          originDispatchAttempt: 3,
        },
      });

      // 2) A stale service-start BOTMUX_SESSION_ID must not veto the current
      // per-invocation native identity or its live thin-client turnId.
      targetDaemonReqs.length = 0;
      const contWithStaleTurn = await runCliCleanEnv(dataDir, ['continuation', 'start'], {
        OPENCODE_SESSION_ID: OPENCODE_SID,
        BOTMUX_SESSION_ID: 'sid-ambient',
        BOTMUX_LARK_APP_ID: 'cli_a_other',
        BOTMUX_TURN_ID: 'om_stale_turn_0',
      }, service);
      expect(contWithStaleTurn.status, contWithStaleTurn.stderr).toBe(0);
      expect(wrongDaemonReqs).toEqual([]);
      expect(targetDaemonReqs).toContainEqual({
        method: 'POST',
        url: '/api/sessions/sid-oc2-shared/continuation',
        body: {
          action: 'start',
          originTurnId: 'om_live_oc2_turn',
          originDispatchAttempt: 3,
        },
      });

      // 3) `botmux send` with the same stale ambient env still resolves the
      // current native session, daemon, and live marker (`linkRefMode: enabled`).
      writeFileSync(join(markersDir, String(thinClient.pid!)), JSON.stringify({
        sessionId: 'sid-oc2-shared',
        turnId: 'om_live_oc2_turn',
        linkRefMode: 'enabled',
        procStart,
      }));
      targetDaemonReqs.length = 0;
      const send = await runCliCleanEnv(dataDir, [
        'send',
        'hello from opencode2 shared service',
        '--response-kind',
        'final',
        '--no-mention',
      ], {
        OPENCODE_SESSION_ID: OPENCODE_SID,
        BOTMUX_SESSION_ID: 'sid-ambient',
        BOTMUX_LARK_APP_ID: 'cli_a_other',
        BOTMUX_TURN_ID: 'om_stale_turn_0',
      }, service);
      expect(send.stderr).not.toContain('无法推断 session-id');
      expect(wrongDaemonReqs).toEqual([]);
      expect(targetDaemonReqs, `status=${send.status} stdout=${send.stdout} stderr=${send.stderr}`).toContainEqual(expect.objectContaining({
        method: 'POST',
        url: '/api/sessions/sid-oc2-shared/link-refs/resolve',
        body: expect.objectContaining({ responseKind: 'final' }),
      }));
    } finally {
      thinClient.kill('SIGKILL');
      await Promise.all([
        new Promise<void>(resolve => wrongDaemon.close(() => resolve())),
        new Promise<void>(resolve => targetDaemon.close(() => resolve())),
      ]);
    }
  }, 60_000);
});
