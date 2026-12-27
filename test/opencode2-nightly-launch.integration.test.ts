import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import { spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';
import { killProcessTree } from './helpers/process-tree.js';
import { waitForJsonFile } from './helpers/wait-for-json-file.js';

function isolatedWorkerEnv(root: string, data: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: root,
    SESSION_DATA_DIR: data,
    XDG_CONFIG_HOME: join(root, 'xdg-config'),
    XDG_DATA_HOME: join(root, 'xdg-data'),
    XDG_STATE_HOME: join(root, 'xdg-state'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'),
    XDG_RUNTIME_DIR: join(root, 'xdg-runtime'),
    OPENCODE_CLI_CONFIG_CONTENT: undefined,
  };
}

function writeFakeOpenCode2(input: {
  cli: string;
  launched: string;
  events: string;
  serviceStarted: string;
  cliConfig?: string;
}): void {
  const configCapture = input.cliConfig
    ? `fs.writeFileSync(${JSON.stringify(input.cliConfig)}, process.env.OPENCODE_CLI_CONFIG_CONTENT ?? 'null');`
    : '';
  const source = `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] === 'service' && process.argv[3] === 'start') {
  const keys = Object.keys(process.env);
  const service = {
    args: process.argv.slice(2), hasBotmux: keys.some(k => k.startsWith('BOTMUX_')),
    hasOwner: '__OWNER_OPEN_ID' in process.env,
    hasIdentity: ['BOTMUX_IDENTITY_BIN', 'ZDOTDIR', 'BASH_ENV'].some(k => k in process.env),
    hasSession: 'OPENCODE_SESSION_ID' in process.env,
    hasCliConfig: 'OPENCODE_CLI_CONFIG_CONTENT' in process.env,
    sessionDataDir: process.env.SESSION_DATA_DIR ?? null,
    home: process.env.HOME, xdgState: process.env.XDG_STATE_HOME,
  };
  fs.writeFileSync(${JSON.stringify(input.serviceStarted)}, JSON.stringify(service));
  fs.appendFileSync(${JSON.stringify(input.events)}, 'service\\n');
  process.exit(0);
}
${configCapture}
fs.appendFileSync(${JSON.stringify(input.events)}, 'cli\\n');
fs.writeFileSync(${JSON.stringify(input.launched)}, JSON.stringify(process.argv.slice(1)));
setInterval(() => {}, 1000);
`;
  writeFileSync(input.cli, source, { mode: 0o755 });
}

it.each([
  { label: 'native', wrapped: false, disableCliBypass: false, config: undefined },
  { label: 'wrapper', wrapped: true, disableCliBypass: false, config: { animations: false } },
  { label: 'native with automatic approval disabled', wrapped: false, disableCliBypass: true, config: { highlights: true } },
])('launches an older OpenCode 2 nightly against the known executable: $label', async ({ wrapped, disableCliBypass, config }) => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-oc2-nightly-'));
  const cli = join(root, 'opencode2');
  const wrapper = join(root, 'wrapper');
  const launched = join(root, 'argv.json');
  const cliConfig = join(root, 'cli-config.json');
  const data = join(root, 'data');
  const events = join(root, 'events.jsonl');
  const serviceStarted = join(root, 'service-started.json');
  mkdirSync(data);
  const fake = { cli, launched, events, serviceStarted, cliConfig };
  writeFakeOpenCode2(fake);
  writeFakeOpenCode2({ ...fake, cli: wrapper });
  const { child, loaded } = spawnLoadedSourceWorker({
    cwd: resolve('.'), env: isolatedWorkerEnv(root, data),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  try {
    await loaded;
    child.send({
      type: 'init', sessionId: 'opencode2-nightly', chatId: 'oc_example', rootMessageId: 'om_root',
      larkAppId: 'app_example', larkAppSecret: 'fixture', workingDir: root, backendType: 'tmux',
      cliId: 'opencode2', cliVersion: '2 v0.0.0-next-16334', cliPathOverride: cli,
      env: config && { OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify(config) },
      disableCliBypass, ...(wrapped ? { wrapperCli: wrapper } : {}), prompt: '', turnId: 'om_open',
    } satisfies DaemonToWorker);
    const argv = await waitForJsonFile<string[]>(launched, { timeoutMs: 10_000 });
    expect(await waitForJsonFile(cliConfig)).toEqual({ highlights: false, ...config });
    if (wrapped) {
      expect(argv[0]).toBe(wrapper);
      expect(argv).toContain('--auto');
    } else {
      expect(argv).toEqual([cli]);
      rmSync(launched);
      child.send({ type: 'restart', reason: 'operator' } satisfies DaemonToWorker);
      expect(await waitForJsonFile<string[]>(launched, { timeoutMs: 15_000 })).toEqual([cli]);
    }
    expect(existsSync(serviceStarted)).toBe(false);
  } finally {
    await killProcessTree(child);
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);

it.skipIf(process.platform !== 'linux').each(['opencode v2.6.4', '2 v2.6.4'])
  ('starts the shared service before stable OpenCode 2 launch (%s)', async cliVersion => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-oc2-stable-service-'));
    const cli = join(root, 'opencode2');
    const launched = join(root, 'argv.json');
    const events = join(root, 'events.jsonl');
    const serviceStarted = join(root, 'service-started.json');
    const data = join(root, 'data');
    mkdirSync(data);
    writeFakeOpenCode2({ cli, launched, events, serviceStarted });
    const { child, loaded } = spawnLoadedSourceWorker({
      cwd: resolve('.'), env: isolatedWorkerEnv(root, data),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    try {
      await loaded;
      child.send({
        type: 'init', sessionId: 'opencode2-stable', chatId: 'oc_stable', rootMessageId: 'om_stable',
        larkAppId: 'app_stable', larkAppSecret: 'fixture', workingDir: root,
        backendType: 'tmux', cliId: 'opencode2', cliVersion, cliPathOverride: cli, prompt: '', turnId: 'om_open',
      } satisfies DaemonToWorker);
      const argv = await waitForJsonFile<string[]>(launched, { timeoutMs: 10_000 });
      const service = JSON.parse(readFileSync(serviceStarted, 'utf8')) as Record<string, unknown>;
      expect(readFileSync(events, 'utf8').trim().split('\n')).toEqual(['service', 'cli']);
      expect(service).toMatchObject({
        args: ['service', 'start'], hasBotmux: false, hasOwner: false, hasIdentity: false,
        hasSession: false, hasCliConfig: false, sessionDataDir: data,
        home: root, xdgState: join(root, 'xdg-state'),
      });
      expect(argv).toContain('--auto');
      expect(argv).not.toContain('--standalone');
      expect(argv).not.toContain('service');
    } finally {
      await killProcessTree(child);
      rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);
