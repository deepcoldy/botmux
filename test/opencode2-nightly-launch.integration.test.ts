import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import { spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';
import { killProcessTree } from './helpers/process-tree.js';
import { waitForJsonFile } from './helpers/wait-for-json-file.js';

it.each([
  { label: 'native', wrapped: false, disableCliBypass: false, config: undefined },
  { label: 'wrapper', wrapped: true, disableCliBypass: false, config: { animations: false } },
  { label: 'native with automatic approval disabled', wrapped: false, disableCliBypass: true, config: { highlights: true } },
])('launches OpenCode 2 against the known executable: $label', async ({ wrapped, disableCliBypass, config }) => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-oc2-nightly-'));
  const cli = join(root, 'opencode2');
  const wrapper = join(root, 'wrapper');
  const launched = join(root, 'argv.json');
  const cliConfig = join(root, 'cli-config.json');
  const data = join(root, 'data');
  mkdirSync(data);
  const capture = '#!/usr/bin/env node\n'
    + `require('node:fs').writeFileSync(${JSON.stringify(cliConfig)}, process.env.OPENCODE_CLI_CONFIG_CONTENT ?? 'null');\n`
    + `require('node:fs').writeFileSync(${JSON.stringify(launched)}, JSON.stringify(process.argv.slice(1)));\n`
    + 'setInterval(() => {}, 1000);\n';
  writeFileSync(cli, capture, { mode: 0o755 });
  writeFileSync(wrapper, capture, { mode: 0o755 });
  const { child, loaded } = spawnLoadedSourceWorker({
    cwd: resolve('.'), env: { ...process.env, HOME: root, SESSION_DATA_DIR: data, OPENCODE_CLI_CONFIG_CONTENT: undefined },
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
  } finally {
    await killProcessTree(child);
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);
