import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncBunTsEvalWithRepoImports } from './helpers/ts-runner.js';

describe('dashboard background update HTTP contract', () => {
  it('acknowledges before installation, deduplicates requests and retains the final result', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-update-async-'));
    const home = join(root, 'home');
    const config = join(home, '.botmux');
    const data = join(config, 'data');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(config, 'bots.json'), '[]');
    writeFileSync(join(config, '.data-dir'), data, { mode: 0o600 });
    try {
      const child = spawnSyncBunTsEvalWithRepoImports(`
        import { mock } from 'bun:test';
        import { readFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { homedir } from 'node:os';
        import { loopbackFetch } from './src/core/loopback-fetch.js';
        import { loadOrCreatePersistedToken } from './src/dashboard/auth.js';
        const config = join(homedir(), '.botmux');
        let finish;
        const gate = new Promise(resolve => { finish = resolve; });
        let installs = 0;
        let fail = false;
        const installInfo = { ...await import('./src/utils/install-info.js') };
        mock.module('./src/utils/install-info.js', () => ({ ...installInfo, isLocalDevInstall: () => false }));
        const binaryUpdate = { ...await import('./src/core/binary-self-update.js') };
        mock.module('./src/core/binary-self-update.js', () => ({
          ...binaryUpdate,
          currentUpdateStrategy: () => ({ kind: 'self-replace', target: join(config, 'candidate') }),
          applyStandaloneUpdate: async () => {
            installs++;
            await gate;
            if (fail) throw new Error('checksum mismatch');
            return { skipped: false, source: 'registry-package' };
          },
        }));
        const updateCheck = { ...await import('./src/core/update-check.js') };
        mock.module('./src/core/update-check.js', () => ({
          ...updateCheck,
          fetchReleaseLatestVersion: async () => ({ version: '3.94.0', source: 'public' }),
        }));
        const token = loadOrCreatePersistedToken(join(config, '.dashboard-token'));
        await import('./src/index-dashboard.js');
        let port;
        while (!port) {
          try { port = Number(readFileSync(join(config, '.dashboard-port'), 'utf8')); }
          catch { await new Promise(resolve => setTimeout(resolve, 10)); }
        }
        const request = async (path, method = 'GET', authed = true) => {
          const res = await loopbackFetch('http://127.0.0.1:' + port + path, {
            method, headers: authed ? { cookie: 'botmux_dashboard_token=' + token } : {},
            signal: AbortSignal.timeout(5000),
          });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        };
        const id = '77af2138-1c57-4a47-92f4-102793a6fbe1';
        const path = '/api/update/run?async=1&operationId=' + id;
        const unauthorized = await request(path, 'POST', false);
        const pending = request(path, 'POST');
        const ack = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve(null), 250))]);
        const running = await request('/api/update/operations/' + id);
        const privateResult = await request('/api/update/operations/' + id, 'GET', false);
        let duplicate, busy;
        if (ack) {
          duplicate = await request(path, 'POST');
          busy = await request('/api/update/run?async=1&operationId=44af2138-1c57-4a47-92f4-102793a6fbe1', 'POST');
        }
        finish();
        await pending;
        let completed;
        for (let n = 0; n < 100; n++) {
          completed = await request('/api/update/operations/' + id);
          if (completed.body.state !== 'running') break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        const replay = ack ? await request(path, 'POST') : null;
        fail = true;
        const failedId = '99af2138-1c57-4a47-92f4-102793a6fbe1';
        const failedAck = await request('/api/update/run?async=1&operationId=' + failedId, 'POST');
        let failed;
        for (let n = 0; n < 100; n++) {
          failed = await request('/api/update/operations/' + failedId);
          if (failed.body.state !== 'running') break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        console.log('ASYNC_RESULTS=' + JSON.stringify({ ack, unauthorized, running, privateResult,
          duplicate, busy, completed, replay, installs, failedAck, failed }));
        process.exit(0);
      `, { cwd: process.cwd(), encoding: 'utf8', timeout: 25_000, killSignal: 'SIGKILL', env: {
        ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data,
        BOTS_CONFIG: join(config, 'bots.json'), BOTMUX_DASHBOARD_PORT: '7891',
        BOTMUX_DASHBOARD_HOST: '127.0.0.1', BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      } });
      expect(child.status, String(child.stderr)).toBe(0);
      const line = String(child.stdout).split('\n').find(value => value.startsWith('ASYNC_RESULTS='));
      expect(line, String(child.stdout)).toBeDefined();
      const result = JSON.parse(line!.slice('ASYNC_RESULTS='.length));
      expect(result).toMatchObject({
        ack: { status: 202, body: { ok: true, operationId: '77af2138-1c57-4a47-92f4-102793a6fbe1' } },
        unauthorized: { status: 401 }, privateResult: { status: 401 },
        running: { status: 200, body: { state: 'running' } },
        duplicate: { status: 202 }, busy: { status: 409, body: { error: 'update_in_flight' } },
        completed: { status: 200, body: { state: 'completed', result: {
          status: 200, body: { ok: true, newVersion: '3.94.0', restartRequired: true },
        } } },
        replay: { status: 202 }, installs: 2,
        failedAck: { status: 202 }, failed: { status: 200, body: { state: 'completed', result: {
          status: 500, body: { ok: false, error: 'install_failed', detail: 'checksum mismatch' },
        } } },
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
