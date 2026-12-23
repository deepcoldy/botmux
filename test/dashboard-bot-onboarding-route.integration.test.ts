import { randomInt } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

describe('Dashboard bot onboarding HTTP route', () => {
  it('defaults legacy requests to web, forwards explicit modes, and rejects unknown modes', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-onboarding-route-'));
    const botmuxDir = join(home, '.botmux');
    const dataDir = join(botmuxDir, 'data');
    const botsPath = join(botmuxDir, 'bots.json');
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(botsPath, '[]');
      writeFileSync(join(botmuxDir, '.data-dir'), dataDir, { mode: 0o600 });

      const child = spawnSyncTsEvalWithRepoImports(`
        import { readFileSync } from 'node:fs';
        import { homedir } from 'node:os';
        import { join } from 'node:path';
        import { loopbackFetch } from './src/core/loopback-fetch.js';
        import { loadOrCreatePersistedToken } from './src/dashboard/auth.js';
        import { BotOnboardingManager } from './src/dashboard/bot-onboarding.js';

        // Stop at the HTTP-to-manager boundary so no test sends a registration request.
        const startedInputs = [];
        BotOnboardingManager.prototype.start = function (input) {
          startedInputs.push(input);
          return { id: 'test-job', done: Promise.resolve() };
        };
        BotOnboardingManager.prototype.get = id => ({ id, status: 'starting' });

        const botmuxDir = join(homedir(), '.botmux');
        const token = loadOrCreatePersistedToken(join(botmuxDir, '.dashboard-token'));
        await import('./src/index-dashboard.js');

        let port;
        const deadline = Date.now() + 10_000;
        while (!port && Date.now() < deadline) {
          try { port = Number(readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8')); }
          catch { await new Promise(resolve => setTimeout(resolve, 20)); }
        }
        if (!port) throw new Error('dashboard did not publish its port');

        const origin = 'http://127.0.0.1:' + port;
        const responses = [];
        for (const registrationMode of [undefined, 'sdk', 'web', 'compat', 'unknown']) {
          const response = await loopbackFetch(origin + '/api/bot-onboarding/start', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: 'botmux_dashboard_token=' + token,
              origin,
            },
            body: JSON.stringify({ cliId: 'mira', workingDir: homedir(), registrationMode }),
            signal: AbortSignal.timeout(3_000),
          });
          responses.push({ status: response.status, body: await response.json() });
        }
        for (const autoAvoidApproval of [true, false]) {
          const response = await loopbackFetch(origin + '/api/bot-onboarding/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie: 'botmux_dashboard_token=' + token, origin },
            body: JSON.stringify({ cliId: 'mira', workingDir: homedir(), registrationMode: 'web', cloneSourceAppId: 'cli_source', autoAvoidApproval }),
            signal: AbortSignal.timeout(3_000),
          });
          responses.push({ status: response.status, body: await response.json() });
        }
        const existingResponse = await loopbackFetch(origin + '/api/bot-onboarding/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: 'botmux_dashboard_token=' + token, origin },
          body: JSON.stringify({
            cliId: 'mira', workingDir: homedir(), registrationMode: 'web', sessionMode: 'qr',
            appSource: 'existing', existingAppId: 'cli_existingweb', accessMode: 'auto',
          }),
          signal: AbortSignal.timeout(3_000),
        });
        responses.push({ status: existingResponse.status, body: await existingResponse.json() });
        const invalidExistingResponse = await loopbackFetch(origin + '/api/bot-onboarding/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: 'botmux_dashboard_token=' + token, origin },
          body: JSON.stringify({ cliId: 'mira', workingDir: homedir(), appSource: 'existing' }),
          signal: AbortSignal.timeout(3_000),
        });
        responses.push({ status: invalidExistingResponse.status, body: await invalidExistingResponse.json() });
        console.log('ONBOARDING_RESULTS=' + JSON.stringify({
          startedModes: startedInputs.map(input => input.registrationMode),
          startedAutoAvoidApproval: startedInputs.map(input => input.autoAvoidApproval),
          existingInput: startedInputs.at(-1),
          responses,
        }));
        process.exit(0);
      `, {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 25_000,
        killSignal: 'SIGKILL',
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: botsPath,
          BOTMUX_DASHBOARD_PORT: String(randomInt(20_000, 40_000)),
          BOTMUX_DASHBOARD_HOST: '127.0.0.1',
          BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
        },
      });
      expect(child.error).toBeUndefined();
      expect(child.status, String(child.stderr)).toBe(0);
      const prefix = 'ONBOARDING_RESULTS=';
      const line = String(child.stdout).split('\n').find(line => line.startsWith(prefix));
      expect(line, String(child.stdout)).toBeDefined();
      const accepted = { status: 202, body: { job: { id: 'test-job' } } };
      expect(JSON.parse(line!.slice(prefix.length))).toMatchObject({
        startedModes: ['web', 'sdk', 'web', 'compat', 'web', 'web', 'web'],
        startedAutoAvoidApproval: [null, null, null, null, true, false, null],
        existingInput: {
          registrationMode: 'web', sessionMode: 'qr', appSource: 'existing',
          existingAppId: 'cli_existingweb', accessMode: 'auto',
        },
        responses: [
          accepted, accepted, accepted, accepted,
          { status: 400, body: { ok: false, error: 'invalid_registration_mode' } },
          accepted, accepted, accepted,
          { status: 400, body: { ok: false, error: 'invalid_existing_app_id' } },
        ],
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('validates manual App ID/Secret onboarding requests and fails closed on corrupt bots.json', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-onboarding-manual-route-'));
    const botmuxDir = join(home, '.botmux');
    const dataDir = join(botmuxDir, 'data');
    const botsPath = join(botmuxDir, 'bots.json');
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(botsPath, JSON.stringify([
        { larkAppId: 'cli_existing1', larkAppSecret: 's1', allowedUsers: ['first@example.com'] },
      ]));
      writeFileSync(join(botmuxDir, '.data-dir'), dataDir, { mode: 0o600 });

      const child = spawnSyncTsEvalWithRepoImports(`
        import { readFileSync, writeFileSync } from 'node:fs';
        import { homedir } from 'node:os';
        import { join } from 'node:path';
        import { loopbackFetch } from './src/core/loopback-fetch.js';
        import { loadOrCreatePersistedToken } from './src/dashboard/auth.js';
        import { BotOnboardingManager } from './src/dashboard/bot-onboarding.js';

        const startedInputs = [];
        BotOnboardingManager.prototype.start = function (input) {
          startedInputs.push({
            registrationMode: input.registrationMode,
            brand: input.brand,
            appId: input.appId,
            hasSecret: Boolean(input.appSecret),
            allowedUsers: input.allowedUsers,
          });
          return { id: 'manual-job', done: Promise.resolve() };
        };
        BotOnboardingManager.prototype.get = id => ({ id, status: 'starting', registrationMode: 'manual' });

        const botmuxDir = join(homedir(), '.botmux');
        const token = loadOrCreatePersistedToken(join(botmuxDir, '.dashboard-token'));
        await import('./src/index-dashboard.js');

        let port;
        const deadline = Date.now() + 10_000;
        while (!port && Date.now() < deadline) {
          try { port = Number(readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8')); }
          catch { await new Promise(resolve => setTimeout(resolve, 20)); }
        }
        if (!port) throw new Error('dashboard did not publish its port');

        const origin = 'http://127.0.0.1:' + port;
        const post = async (bodyStr) => {
          const r = await loopbackFetch(origin + '/api/bot-onboarding/start', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: 'botmux_dashboard_token=' + token,
              origin,
            },
            body: bodyStr,
            signal: AbortSignal.timeout(3_000),
          });
          return { status: r.status, body: await r.json() };
        };

        const results = {
          validManual: await post(JSON.stringify({
            cliId: 'mira',
            workingDir: homedir(),
            registrationMode: 'manual',
            brand: 'lark',
            appId: 'cli_newmanual99',
            appSecret: 'sec_99',
            owner: 'owner@example.com, +86 130-1111-2222',
          })),
          validSpaceMobileOnly: await post(JSON.stringify({
            cliId: 'mira',
            workingDir: homedir(),
            registrationMode: 'manual',
            appId: 'cli_newmanual93',
            appSecret: 'sec_93',
            owner: '+1 415 555 0123',
          })),
          validSpaceSplitIds: await post(JSON.stringify({
            cliId: 'mira',
            workingDir: homedir(),
            registrationMode: 'manual',
            appId: 'cli_newmanual92',
            appSecret: 'sec_92',
            owner: 'ou_alpha ou_beta',
          })),
          missingOwner: await post(JSON.stringify({
            cliId: 'mira',
            workingDir: homedir(),
            registrationMode: 'manual',
            appId: 'cli_newmanual98',
            appSecret: 'sec_98',
          })),
          badAppId: await post(JSON.stringify({
            cliId: 'mira',
            workingDir: homedir(),
            registrationMode: 'manual',
            appId: 'local_spoof',
            appSecret: 'sec_97',
            owner: 'owner@example.com',
          })),
          cloneBlocked: await post(JSON.stringify({
            cliId: 'mira',
            workingDir: homedir(),
            registrationMode: 'manual',
            cloneSourceAppId: 'cli_existing1',
            appId: 'cli_newmanual96',
            appSecret: 'sec_96',
            owner: 'owner@example.com',
          })),
          duplicateApp: await post(JSON.stringify({
            cliId: 'mira',
            workingDir: homedir(),
            registrationMode: 'manual',
            appId: 'cli_existing1',
            appSecret: 'sec_95',
            owner: 'owner@example.com',
          })),
          tooLarge: await post(JSON.stringify({ pad: 'x'.repeat(70 * 1024) })),
        };

        // Corrupt bots.json -> route must fail closed with invalid_bots_json and keep bytes intact.
        const corruptContent = '{ corrupted';
        writeFileSync(join(botmuxDir, 'bots.json'), corruptContent);
        results.corruptBotsJson = await post(JSON.stringify({
          cliId: 'mira',
          workingDir: homedir(),
          registrationMode: 'manual',
          appId: 'cli_newmanual95',
          appSecret: 'sec_94',
          owner: 'owner@example.com',
        }));
        results.corruptBytesPreserved = readFileSync(join(botmuxDir, 'bots.json'), 'utf8') === corruptContent;

        console.log('MANUAL_ROUTE_RESULTS=' + JSON.stringify({ startedInputs, results }));
        process.exit(0);
      `, {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 25_000,
        killSignal: 'SIGKILL',
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: botsPath,
          BOTMUX_DASHBOARD_PORT: String(randomInt(20_000, 40_000)),
          BOTMUX_DASHBOARD_HOST: '127.0.0.1',
          BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
        },
      });
      expect(child.error).toBeUndefined();
      expect(child.status, String(child.stderr)).toBe(0);
      const prefix = 'MANUAL_ROUTE_RESULTS=';
      const line = String(child.stdout).split('\n').find(l => l.startsWith(prefix));
      expect(line, String(child.stdout)).toBeDefined();
      const parsed = JSON.parse(line!.slice(prefix.length));
      expect(parsed.startedInputs).toEqual([
        {
          registrationMode: 'manual',
          brand: 'lark',
          appId: 'cli_newmanual99',
          hasSecret: true,
          allowedUsers: ['owner@example.com', '+86 130-1111-2222'],
        },
        {
          registrationMode: 'manual',
          brand: 'feishu',
          appId: 'cli_newmanual93',
          hasSecret: true,
          allowedUsers: ['+1 415 555 0123'],
        },
        {
          registrationMode: 'manual',
          brand: 'feishu',
          appId: 'cli_newmanual92',
          hasSecret: true,
          allowedUsers: ['ou_alpha', 'ou_beta'],
        },
      ]);
      expect(parsed.results.validManual.status).toBe(202);
      expect(parsed.results.validSpaceMobileOnly.status).toBe(202);
      expect(parsed.results.validSpaceSplitIds.status).toBe(202);
      expect(parsed.results.missingOwner).toMatchObject({ status: 400, body: { ok: false, error: 'no_owner' } });
      expect(parsed.results.badAppId).toMatchObject({ status: 400, body: { ok: false, error: 'invalid_app_id' } });
      expect(parsed.results.cloneBlocked).toMatchObject({ status: 400, body: { ok: false, error: 'manual_clone_unsupported' } });
      expect(parsed.results.duplicateApp).toMatchObject({ status: 409, body: { ok: false, error: 'duplicate_app' } });
      expect(parsed.results.tooLarge).toMatchObject({ status: 413, body: { ok: false, error: 'payload_too_large' } });
      expect(parsed.results.corruptBotsJson).toMatchObject({ status: 400, body: { ok: false, error: 'invalid_bots_json' } });
      expect(parsed.results.corruptBytesPreserved).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('supports cancellation and uses custom BOTS_CONFIG for both settings and real manual onboarding writes', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-onboarding-cancel-route-'));
    const botmuxDir = join(home, '.botmux');
    const dataDir = join(botmuxDir, 'data');
    const customBotsPath = join(home, 'custom-fleet.json');
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(customBotsPath, JSON.stringify([
        { larkAppId: 'local_custom_1', apiOnly: true, localIdentity: true, cliId: 'claude-code' },
      ]));
      writeFileSync(join(botmuxDir, '.data-dir'), dataDir, { mode: 0o600 });

      const child = spawnSyncTsEvalWithRepoImports(`
        import { existsSync, readFileSync } from 'node:fs';
        import { homedir } from 'node:os';
        import { join } from 'node:path';
        import { loopbackFetch } from './src/core/loopback-fetch.js';
        import { loadOrCreatePersistedToken } from './src/dashboard/auth.js';
        import { BotOnboardingManager } from './src/dashboard/bot-onboarding.js';

        const originalStart = BotOnboardingManager.prototype.start;
        BotOnboardingManager.prototype.start = function (input) {
          // Keep the real manager persistence path while replacing only network/live hooks.
          this.validateCredentials = async () => ({ ok: true });
          this.detectUnusableOwners = async () => [];
          this.startBotLive = async () => ({ ok: true });
          return originalStart.call(this, input);
        };

        BotOnboardingManager.prototype.cancel = function (id) {
          if (id === 'active-job') return { ok: true, job: { id, status: 'failed', error: 'cancelled' } };
          if (id === 'done-job') return { ok: false, error: 'already_completed', job: { id, status: 'completed' } };
          return { ok: false, error: 'unknown_onboarding_job' };
        };

        const botmuxDir = join(homedir(), '.botmux');
        const token = loadOrCreatePersistedToken(join(botmuxDir, '.dashboard-token'));
        await import('./src/index-dashboard.js');

        let port;
        const deadline = Date.now() + 10_000;
        while (!port && Date.now() < deadline) {
          try { port = Number(readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8')); }
          catch { await new Promise(resolve => setTimeout(resolve, 20)); }
        }
        if (!port) throw new Error('dashboard did not publish its port');

        const origin = 'http://127.0.0.1:' + port;
        const headers = { cookie: 'botmux_dashboard_token=' + token, origin };
        const settingsRes = await loopbackFetch(origin + '/api/settings', { headers, signal: AbortSignal.timeout(3_000) });
        const settingsBody = await settingsRes.json();

        const cancelCall = async (id) => {
          const r = await loopbackFetch(origin + '/api/bot-onboarding/' + id + '/cancel', {
            method: 'POST',
            headers,
            signal: AbortSignal.timeout(3_000),
          });
          return { status: r.status, body: await r.json() };
        };

        const manualStartRes = await loopbackFetch(origin + '/api/bot-onboarding/start', {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            registrationMode: 'manual',
            appId: 'cli_custommanual',
            appSecret: 'custom-secret',
            owner: 'owner@example.com',
            cliId: 'mira',
            workingDir: homedir(),
            dirMode: 'fixed',
          }),
          signal: AbortSignal.timeout(3_000),
        });
        const manualStartBody = await manualStartRes.json();
        const manualId = manualStartBody.job?.id;
        let manualJob = manualStartBody.job;
        const manualDeadline = Date.now() + 5_000;
        while (manualId && !['completed', 'failed'].includes(manualJob?.status) && Date.now() < manualDeadline) {
          await new Promise(resolve => setTimeout(resolve, 20));
          const jobRes = await loopbackFetch(origin + '/api/bot-onboarding/' + manualId, { headers, signal: AbortSignal.timeout(3_000) });
          manualJob = (await jobRes.json()).job;
        }
        const customAfter = JSON.parse(readFileSync(process.env.BOTS_CONFIG, 'utf8'));
        const settingsAfterRes = await loopbackFetch(origin + '/api/settings', { headers, signal: AbortSignal.timeout(3_000) });
        const settingsAfter = await settingsAfterRes.json();

        console.log('CANCEL_AND_SETTINGS=' + JSON.stringify({
          configuredBotCount: settingsBody.configuredBotCount,
          manualStatus: manualStartRes.status,
          manualBody: manualStartBody,
          manualJobStatus: manualJob?.status,
          customAppIds: customAfter.map(bot => bot.larkAppId),
          configuredBotCountAfter: settingsAfter.configuredBotCount,
          defaultConfigExists: existsSync(join(homedir(), '.botmux', 'bots.json')),
          cancelActive: await cancelCall('active-job'),
          cancelDone: await cancelCall('done-job'),
          cancelMissing: await cancelCall('missing-job'),
        }));
        process.exit(0);
      `, {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 25_000,
        killSignal: 'SIGKILL',
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: customBotsPath,
          BOTMUX_DASHBOARD_PORT: String(randomInt(20_000, 40_000)),
          BOTMUX_DASHBOARD_HOST: '127.0.0.1',
          BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
        },
      });
      expect(child.error).toBeUndefined();
      expect(child.status, String(child.stderr)).toBe(0);
      const prefix = 'CANCEL_AND_SETTINGS=';
      const line = String(child.stdout).split('\n').find(l => l.startsWith(prefix));
      expect(line, String(child.stdout)).toBeDefined();
      const parsed = JSON.parse(line!.slice(prefix.length));
      // Default ~/.botmux/bots.json does not exist, yet custom BOTS_CONFIG has 1 bot -> must return 1.
      expect(parsed.configuredBotCount).toBe(1);
      expect(parsed.manualStatus, JSON.stringify(parsed.manualBody)).toBe(202);
      expect(parsed.manualJobStatus).toBe('completed');
      expect(parsed.customAppIds).toEqual(['local_custom_1', 'cli_custommanual']);
      expect(parsed.configuredBotCountAfter).toBe(2);
      expect(parsed.defaultConfigExists).toBe(false);
      expect(parsed.cancelActive).toMatchObject({ status: 200, body: { ok: true, job: { id: 'active-job', error: 'cancelled' } } });
      expect(parsed.cancelDone).toMatchObject({ status: 409, body: { ok: false, error: 'already_completed' } });
      expect(parsed.cancelMissing).toMatchObject({ status: 404, body: { ok: false, error: 'unknown_onboarding_job' } });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps comma-separated card scan roots list-aware and only auto-creates the blank fixed workspace', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-onboarding-dirs-'));
    const botmuxDir = join(home, '.botmux');
    const dataDir = join(botmuxDir, 'data');
    const botsPath = join(botmuxDir, 'bots.json');
    const dirA = join(home, 'root-a');
    const dirB = join(home, 'root-b');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    writeFileSync(botsPath, '[]');
    writeFileSync(join(botmuxDir, '.data-dir'), dataDir, { mode: 0o600 });
    const missingDir = join(home, 'does-not-exist');

    try {
      const child = spawnSyncTsEvalWithRepoImports(`
        import { readFileSync } from 'node:fs';
        import { homedir } from 'node:os';
        import { join } from 'node:path';
        import { loopbackFetch } from './src/core/loopback-fetch.js';
        import { loadOrCreatePersistedToken } from './src/dashboard/auth.js';
        import { BotOnboardingManager } from './src/dashboard/bot-onboarding.js';

        const startedInputs = [];
        BotOnboardingManager.prototype.start = function (input) {
          startedInputs.push({ workingDir: input.workingDir, dirMode: input.dirMode });
          return { id: 'dir-job', done: Promise.resolve() };
        };
        BotOnboardingManager.prototype.get = () => ({ id: 'dir-job', status: 'starting' });

        const botmuxDir = join(homedir(), '.botmux');
        const token = loadOrCreatePersistedToken(join(botmuxDir, '.dashboard-token'));
        await import('./src/index-dashboard.js');

        let port;
        const deadline = Date.now() + 10_000;
        while (!port && Date.now() < deadline) {
          try { port = Number(readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8')); }
          catch { await new Promise(resolve => setTimeout(resolve, 20)); }
        }
        if (!port) throw new Error('dashboard did not publish its port');
        const origin = 'http://127.0.0.1:' + port;
        const post = body => loopbackFetch(origin + '/api/bot-onboarding/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: 'botmux_dashboard_token=' + token, origin },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(3_000),
        }).then(async r => ({ status: r.status, body: await r.json() }));

        const multiRoot = await post({ cliId: 'mira', dirMode: 'card', workingDir: ${JSON.stringify(dirA)} + ',' + ${JSON.stringify(dirB)} });
        const badRoot = await post({ cliId: 'mira', dirMode: 'card', workingDir: ${JSON.stringify(dirA)} + ',' + ${JSON.stringify(missingDir)} });
        const blankFixed = await post({ cliId: 'mira', dirMode: 'fixed' });
        const explicitMissingFixed = await post({ cliId: 'mira', dirMode: 'fixed', workingDir: ${JSON.stringify(missingDir)} });

        console.log('DIR_RESULTS=' + JSON.stringify({
          startedInputs,
          multiRootStatus: multiRoot.status,
          badRootStatus: badRoot.status,
          badRootError: badRoot.body?.error,
          blankFixedStatus: blankFixed.status,
          explicitMissingFixedStatus: explicitMissingFixed.status,
          explicitMissingFixedError: explicitMissingFixed.body?.error,
        }));
        process.exit(0);
      `, {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 25_000,
        killSignal: 'SIGKILL',
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: botsPath,
          BOTMUX_DASHBOARD_PORT: String(randomInt(20_000, 40_000)),
          BOTMUX_DASHBOARD_HOST: '127.0.0.1',
          BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
        },
      });
      expect(child.error).toBeUndefined();
      expect(child.status, String(child.stderr)).toBe(0);
      const line = String(child.stdout).split('\n').find(l => l.startsWith('DIR_RESULTS='));
      expect(line, String(child.stdout) + String(child.stderr)).toBeDefined();
      const parsed = JSON.parse(line!.slice('DIR_RESULTS='.length));
      expect(parsed.multiRootStatus).toBe(202);
      expect(parsed.startedInputs[0]).toEqual({ workingDir: `${dirA},${dirB}`, dirMode: 'card' });
      expect(parsed.badRootStatus).toBe(400);
      expect(parsed.badRootError).toBe('invalid_working_dir');
      expect(parsed.blankFixedStatus).toBe(202);
      // badRoot was rejected before start, so the blank-fixed request is the 2nd start call.
      expect(parsed.startedInputs[1]).toEqual({ workingDir: '~/botmux-workspace', dirMode: 'fixed' });
      expect(existsSync(join(home, 'botmux-workspace'))).toBe(true);
      expect(parsed.explicitMissingFixedStatus).toBe(400);
      expect(parsed.explicitMissingFixedError).toBe('invalid_working_dir');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
