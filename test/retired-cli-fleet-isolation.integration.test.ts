import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  checkCliAvailability,
  checkCliAvailabilityAsync,
  missingCliExecutableAfterRetry,
  preliminaryCliAvailability,
} from '../src/setup/cli-availability.js';
import { retiredCliNotice } from '../src/adapters/cli/retired-cli.js';
import type { CliId } from '../src/adapters/cli/types.js';
import { resolveDashboardCompiledWikiHostDenyRoots } from '../src/services/compiled-wiki-config-store.js';
import { loadOrCreatePersistedToken } from '../src/dashboard/auth.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { releaseWecomCorePorts, reserveWecomCorePort } from './helpers/wecom-core-port.js';

const roots: string[] = [];
const children: ChildProcess[] = [];
const previousBotsConfig = process.env.BOTS_CONFIG;

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      await closed;
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = previousBotsConfig;
  await releaseWecomCorePorts();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'retired-cli-fleet-'));
  roots.push(root);
  const bots = join(root, 'bots.json');
  const healthy = { larkAppId: 'cli_healthy', larkAppSecret: 'fixture', cliId: 'claude-code' };
  const mir = { larkAppId: 'cli_legacy_mir', larkAppSecret: 'fixture', cliId: 'mir' };
  const mira = { larkAppId: 'cli_legacy_mira', larkAppSecret: 'fixture', cliId: 'mira' };
  const gemini = { larkAppId: 'cli_legacy_gemini', larkAppSecret: 'fixture', cliId: 'gemini' };
  const disabledMir = { ...mir, larkAppId: 'cli_disabled_mir', disabled: true };
  const disabledMira = { ...mira, larkAppId: 'cli_disabled_mira', disabled: true };
  const disabledGemini = { ...gemini, larkAppId: 'cli_disabled_gemini', disabled: true };
  const after = { larkAppId: 'cli_after', larkAppSecret: 'fixture', cliId: 'claude-code' };
  return { root, bots, healthy, mir, mira, gemini, disabledMir, disabledMira, disabledGemini, after };
}

async function startDashboard(root: string, bots: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const home = join(root, 'home');
  const configDir = join(home, '.botmux');
  const data = join(configDir, 'data');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(configDir, '.env'), '');
  writeFileSync(join(configDir, '.dashboard-secret'), 'retired-cli-fleet-secret', { mode: 0o600 });
  const token = loadOrCreatePersistedToken(join(configDir, '.dashboard-token'));
  const htmlFile = join(root, 'index.html');
  writeFileSync(htmlFile, '<!doctype html><html><head></head><body>retired CLI fixture</body></html>');
  const child = spawnTsScript(resolve('test/helpers/dashboard-with-fixture-index.ts'), [], {
    cwd: resolve('.'),
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      SESSION_DATA_DIR: data,
      BOTS_CONFIG: bots,
      BOTMUX_ONBOARDING_TEST_INDEX: htmlFile,
      BOTMUX_DASHBOARD_HOST: '127.0.0.1',
      BOTMUX_DASHBOARD_PORT: String(await reserveWecomCorePort()),
      BOTMUX_DASHBOARD_PUBLIC_READONLY: 'true',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let logs = '';
  child.stdout!.on('data', chunk => { logs += chunk; });
  child.stderr!.on('data', chunk => { logs += chunk; });
  const cookie = `botmux_dashboard_token=${token}`;
  let base = '';
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Dashboard exited: ${logs}`);
    try {
      const port = Number(readFileSync(join(configDir, '.dashboard-port'), 'utf8'));
      if (port) {
        base = `http://127.0.0.1:${port}`;
        if ((await fetch(`${base}/api/settings`, { headers: { cookie } })).ok) break;
      }
    } catch { /* still starting */ }
    await new Promise(done => setTimeout(done, 30));
  }
  expect(base, logs).not.toBe('');
  return { base, cookie };
}

describe('removed CLI rows stay isolated from healthy Bots', () => {
  it.each(['gemini', 'mir', 'mira'] as CliId[])('%s fails every daemon availability surface closed without retry', async cliId => {
    const reason = retiredCliNotice(cliId);
    expect(reason).toContain('botmux setup');
    expect(checkCliAvailability({ cliId })).toEqual({
      available: false,
      localExecutableRequired: false,
      reason,
    });
    expect(preliminaryCliAvailability({ cliId })).toMatchObject({
      available: false,
      status: 'unavailable',
      reason,
    });
    await expect(checkCliAvailabilityAsync({ cliId })).resolves.toMatchObject({
      available: false,
      status: 'unavailable',
      reason,
    });
    const sleep = vi.fn(async () => {});
    await expect(missingCliExecutableAfterRetry({ cliId }, { sleep })).resolves.toBe(reason);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(['gemini', 'mir', 'mira'] as CliId[])('enabled and disabled %s rows do not erase compiled-wiki planning for a healthy Bot', cliId => {
    const { root, bots, healthy, mir, mira, gemini } = fixture();
    process.env.BOTS_CONFIG = bots;
    const opts = { homeDir: root, dataDir: join(root, 'data'), loadedBotsConfigPath: bots };
    writeFileSync(bots, JSON.stringify([healthy]));
    const healthyRoots = resolveDashboardCompiledWikiHostDenyRoots(opts);
    expect(healthyRoots).toBeDefined();
    const legacy = cliId === 'mir' ? mir : cliId === 'mira' ? mira : gemini;
    writeFileSync(bots, JSON.stringify([healthy, legacy]));
    expect(resolveDashboardCompiledWikiHostDenyRoots(opts)).toEqual(healthyRoots);
    writeFileSync(bots, JSON.stringify([healthy, { ...legacy, disabled: true }]));
    expect(resolveDashboardCompiledWikiHostDenyRoots(opts)).toEqual(healthyRoots);
  });

  it('core-only Dashboard ignores an ambient pinned fleet in both APIs', async () => {
    const { root, bots, healthy, mir } = fixture();
    writeFileSync(bots, JSON.stringify([healthy, mir]));
    const { base, cookie } = await startDashboard(root, bots, {
      BOTMUX_CORE_ONLY: '1',
      BOTMUX_API_ONLY_BOT: 'local_core',
      BOTMUX_CORE_CLI: 'claude-code',
    });
    const pluginResponse = await fetch(`${base}/api/plugins`, { headers: { cookie } });
    expect(pluginResponse.status).toBe(200);
    const pluginPayload = await pluginResponse.json() as any;
    expect(pluginPayload.bots.map((bot: any) => bot.id)).toEqual(['local_core']);

    const botsResponse = await fetch(`${base}/api/bots`, { headers: { cookie } });
    expect(botsResponse.status).toBe(200);
    const botPayload = await botsResponse.json() as any;
    expect(botPayload.bots).toHaveLength(1);
    expect(botPayload.bots[0]).toMatchObject({
      larkAppId: 'local_core', apiOnly: true, cliId: 'claude-code', botIndex: 0,
    });
  }, 60_000);

  it('real Dashboard plugin and recovery APIs keep working with removed CLI rows', async () => {
    const {
      root, bots, healthy, mir, mira, gemini, disabledMir, disabledMira, disabledGemini, after,
    } = fixture();
    const configured = [healthy, mir, mira, gemini, disabledMir, disabledMira, disabledGemini, after];
    writeFileSync(bots, JSON.stringify(configured));
    const { base, cookie } = await startDashboard(root, bots);

    const pluginResponse = await fetch(`${base}/api/plugins`, { headers: { cookie } });
    expect(pluginResponse.status).toBe(200);
    const pluginPayload = await pluginResponse.json() as any;
    expect(pluginPayload.bots.map((bot: any) => bot.id)).toEqual([
      healthy.larkAppId, disabledMir.larkAppId, disabledMira.larkAppId, disabledGemini.larkAppId, after.larkAppId,
    ]);
    expect(pluginPayload.gatewayAdapters.map((adapter: any) => adapter.cliId)).toEqual(['claude-code']);

    const botsResponse = await fetch(`${base}/api/bots`, { headers: { cookie } });
    expect(botsResponse.status).toBe(200);
    const botPayload = await botsResponse.json() as any;
    expect(botPayload.bots.map((bot: any) => bot.larkAppId)).toEqual(configured.map(bot => bot.larkAppId));
    expect(botPayload.bots.map((bot: any) => bot.botIndex)).toEqual(configured.map((_, index) => index));
    const [, mirRow, miraRow, geminiRow, , , , afterRow] = botPayload.bots;
    expect(afterRow).toMatchObject({ larkAppId: after.larkAppId, botIndex: 7 });
    for (const disabledRow of botPayload.bots.slice(4, 7)) {
      expect(disabledRow.startupBlocked).toBeUndefined();
    }
    expect(mirRow).toMatchObject({
      cliId: 'mir',
      online: false,
      startupBlocked: { reason: 'retired_cli', cliId: 'mir', label: 'Mir CLI' },
    });
    expect(mirRow.startupBlocked).not.toHaveProperty('replacement');
    expect(miraRow).toMatchObject({
      cliId: 'mira',
      online: false,
      startupBlocked: { reason: 'retired_cli', cliId: 'mira', label: 'Mira App' },
    });
    expect(miraRow.startupBlocked).not.toHaveProperty('replacement');
    expect(geminiRow).toMatchObject({
      cliId: 'gemini',
      online: false,
      startupBlocked: {
        reason: 'retired_cli', cliId: 'gemini', label: 'Gemini CLI', replacement: 'antigravity',
      },
    });

    // A half-written config is an explicit read failure, never a successful empty fleet.
    writeFileSync(bots, '[{"larkAppId":');
    for (const path of ['/api/plugins', '/api/bots']) {
      const response = await fetch(`${base}${path}`, { headers: { cookie } });
      expect(response.status, path).toBe(500);
    }
    writeFileSync(bots, JSON.stringify(configured));
    for (const path of ['/api/plugins', '/api/bots']) {
      const response = await fetch(`${base}${path}`, { headers: { cookie } });
      expect(response.status, path).toBe(200);
    }

    // An explicitly pinned registry disappearing is a fault, not an empty fleet.
    rmSync(bots);
    for (const path of ['/api/plugins', '/api/bots']) {
      const response = await fetch(`${base}${path}`, { headers: { cookie } });
      expect(response.status, path).toBe(500);
    }
    writeFileSync(bots, JSON.stringify(configured));
    for (const path of ['/api/plugins', '/api/bots']) {
      const response = await fetch(`${base}${path}`, { headers: { cookie } });
      expect(response.status, path).toBe(200);
    }

    // Removing all retired rows cannot make the healthy tail disappear or duplicate.
    writeFileSync(bots, JSON.stringify([healthy, after]));
    const validResponse = await fetch(`${base}/api/bots`, { headers: { cookie } });
    expect(validResponse.status).toBe(200);
    const validPayload = await validResponse.json() as any;
    expect(validPayload.bots.map((bot: any) => bot.larkAppId)).toEqual([healthy.larkAppId, after.larkAppId]);
    expect(validPayload.bots.map((bot: any) => bot.botIndex)).toEqual([0, 1]);
  }, 60_000);
});
